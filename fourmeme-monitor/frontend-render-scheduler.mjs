import { createHash } from 'node:crypto';
import { cardStatus, cardTime } from './card-style.mjs';
import { RENDER_URLS, renderDetails, publicDetail } from './frontend-render.mjs';
import { withDeadline } from '../shared/request-deadline.mjs';

// Resource URLs identify a deployed frontend build without hashing volatile
// market data, CSP nonces or hydration payloads. Same-URL content changes are
// also covered by the existing static channel and the periodic DOM audit.
export function renderSourceFingerprint(html, url) {
  // English hydration dictionaries legitimately contain "Access denied".
  // Inspect document headings, not application strings embedded in scripts.
  if (/<(?:title|h1)\b[^>]*>[^<]*(?:verify you are human|access denied|captcha)/i.test(html)) throw Error('轻量探测被源站拦截');
  const resources = [];
  for (const match of html.matchAll(/<(?:script|link)\b[^>]*>/gi)) {
    const tag = match[0];
    if (/^<link/i.test(tag) && !/\brel\s*=\s*["'](?:stylesheet|modulepreload|preload)["']/i.test(tag)) continue;
    const value = tag.match(/\b(?:src|href)\s*=\s*["']([^"']+)["']/i)?.[1];
    if (!value) continue;
    const target = new URL(value.replaceAll('&amp;', '&'), url);
    if (target.origin === 'https://four.meme' && /\.(?:js|css)(?:$|\?)/i.test(target.pathname + target.search) && !target.pathname.startsWith('/cdn-cgi/')) resources.push(target.href);
  }
  if (!resources.some(v => /\.js(?:$|\?)/.test(v))) throw Error('轻量探测缺少前端脚本，保留旧指纹');
  return createHash('sha256').update([...new Set(resources)].sort().join('\n')).digest('hex');
}

export async function probeRenderSource(url, previous = {}, { fetchFn = fetch, timeoutMs = 3500 } = {}) {
  return withDeadline(async signal => {
    const headers = { 'User-Agent': 'FourMeme-Monitor/1.0', Accept: 'text/html' };
    if (previous.etag) headers['If-None-Match'] = previous.etag;
    if (previous.modified) headers['If-Modified-Since'] = previous.modified;
    const response = await fetchFn(url, { headers, signal, redirect: 'error' });
    if (signal.aborted) {
      void response.body?.cancel().catch(() => {});
      signal.throwIfAborted();
    }
    if (response.status === 304 && previous.fingerprint) { await response.body?.cancel(); return { fingerprint: previous.fingerprint, etag: previous.etag, modified: previous.modified }; }
    if (!response.ok) { await response.body?.cancel(); throw Error(`前端轻量HTTP ${response.status}`); }
    const reader = response.body.getReader();
    const cancelBody = () => { void reader.cancel().catch(() => {}); };
    signal.addEventListener('abort', cancelBody, { once: true });
    let bytes = 0; const chunks = [];
    try {
      for (;;) {
        const { value: chunk, done } = await reader.read();
        if (done) break;
        bytes += chunk.length;
        if (bytes > 2 * 1024 * 1024) {
          cancelBody();
          throw Error('前端轻量HTML超过2MiB');
        }
        chunks.push(chunk);
      }
      signal.throwIfAborted();
    } finally {
      signal.removeEventListener('abort', cancelBody);
      reader.releaseLock();
    }
    return { fingerprint: renderSourceFingerprint(Buffer.concat(chunks).toString('utf8'), url), etag: response.headers.get('etag') || '', modified: response.headers.get('last-modified') || '' };
  }, timeoutMs, undefined, '前端轻量探测超时');
}

// Owns only _frontendRenderSchedule; the renderer owns _frontendRendered.
// All queue mutations are short serialized transactions, never spanning I/O.
export function createRenderScheduler({ store, renderer, urls = RENDER_URLS, probe = probeRenderSource,
  now = Date.now, fallbackMs = 60000, minGapMs = 1500, stopped = () => false, log = () => {}, wake = () => {},
  staticFingerprint = () => '', optionalUrls = [], optionalFallbackUrls = [], secondaryFallbackMs = 300000, autoRun = true }) {
  const activeTargets = () => [...new Set([...urls, ...optionalUrls, ...renderDetails(store.state._frontendRendered?.pages, optionalUrls)])];
  // A successful static fetch may confirm the last known build once. On a
  // different build or representation, retain the independent source probe.
  const confirmations = new Map();
  function confirmSource(url, html, response) {
    if (!core.has(url)) return;
    confirmations.delete(url);
    if (closed || response.status !== 200 || response.redirected || response.url !== url
        || Buffer.byteLength(html) > 2 * 1024 * 1024
        || /user-agent|cookie|accept(?:-language)?(?:,|$)|\*/i.test(response.headers.get('vary') || '')) return;
    const fingerprint = read().pages[url]?.fingerprint;
    if (!fingerprint) return;
    try {
      if (renderSourceFingerprint(html, url) === fingerprint) confirmations.set(url, { at: now(), fingerprint });
    } catch { /* Missing scripts and challenge pages require the normal probe. */ }
  }
  function probePage(url) {
    const previous = read().pages[url] || {};
    const proof = confirmations.get(url);
    confirmations.delete(url);
    const age = proof && now() - proof.at;
    if (!previous.probeError && age >= 0 && age < 1000 && proof.fingerprint === previous.fingerprint) {
      const { fingerprint, etag, modified } = previous;
      return { fingerprint, etag, modified };
    }
    return probe(url, previous);
  }
  const core = new Set(urls);
  const periodic = new Set([...urls, ...optionalFallbackUrls]);
  const auditDelay = url => periodic.has(url) ? fallbackMs : secondaryFallbackMs;
  let checking = false, running = false, closed = false, timer, writes = Promise.resolve();
  let lastCheckAt = 0, lastCheckDurationMs = 0, checkCount = 0, lastError = '', nextStartAt = 0;
  const recentChecks = [];
  let consecutiveChanges = 0;
  const read = () => store.state._frontendRenderSchedule || { pages: {} };
  const mutate = fn => {
    const work = writes.then(() => store.transaction(async () => {
      if (closed || stopped()) return;
      const before = read();
      const state = structuredClone(before); state.pages ||= {}; await fn(state);
      if (JSON.stringify(before) !== JSON.stringify(state)) store.state._frontendRenderSchedule = state;
    }));
    writes = work.catch(() => {}); return work;
  };
  const arm = () => {
    if (!autoRun || closed || stopped() || timer || running) return;
    timer = setTimeout(() => { timer = null; void runNext().catch(e => { lastError = e.message; log(`[前端渲染队列] ${e.message}`); }); }, Math.max(0, nextStartAt - now()));
    timer.unref?.();
  };
  async function poll() {
    if (checking || closed || stopped()) return false;
    checking = true; const start = now();
    try {
      const results = await Promise.all(urls.map(async url => {
        let result, error;
        try { result = await probePage(url); }
        catch (e) { error = e.message; }
        return { url, result, error, staticHash: staticFingerprint(url) };
      }));
      for (const url of activeTargets()) {
        if (core.has(url)) continue;
        // Template pages share the catalogue build, token pages the ranking
        // entry point. Trigger their audit on deployment without another GET.
        const source = publicDetail.test(url) ? url.replace(/\/contract\/\d+$/, '/contract').replace(/\/token\/0x[\da-f]+$/i, '/ranking') : url;
        const staticHash = staticFingerprint(source, url);
        results.push({ url, staticHash });
      }
      if (closed || stopped()) return false;
      await mutate(async state => {
        for (const { url, result, error, staticHash } of results) {
          const old = state.pages[url] || {};
          const dom = store.state._frontendRendered?.pages[url];
          const changedStatic = old.staticHash && staticHash && old.staticHash !== staticHash;
          // Static evidence must survive a simultaneous probe timeout.
          const sourceChanged = changedStatic || (result && old.fingerprint && old.fingerprint !== result.fingerprint);
          // Startup audit is staggered; retained DOM baselines are never reset.
          const nextAuditAt = old.nextAuditAt ?? (dom?.hash && core.has(url) ? start + urls.indexOf(url) * fallbackMs / urls.length : start);
          const due = !dom?.hash || dom.candidateHash || dom.needsConfirmation || dom.lastError || start >= nextAuditAt;
          const item = { ...old, ...(result || {}), staticHash: staticHash || old.staticHash || '', nextAuditAt, probeError: error || '', probeFailureAt: error ? old.probeFailureAt || start : 0 };
          if (sourceChanged || (due && !old.pending)) {
            item.revision = (old.revision || 0) + 1;
            item.pending = true; item.reason = sourceChanged ? 'source-change' : dom?.lastError ? 'retry' : dom?.candidateHash || dom?.needsConfirmation ? 'confirm-removal' : 'audit';
            item.queuedAt = old.pending ? old.queuedAt : start;
            item.detectedAt = sourceChanged ? start : old.detectedAt || 0;
            if (sourceChanged) {
              // An audit may have been waiting for minutes before this signal.
              // Keep both timestamps and retain the first unconfirmed change.
              item.firstChangeAt = old.pending && old.reason === 'source-change'
                ? old.firstChangeAt || old.detectedAt || start : start;
              item.retryAt = 0;
            }
          }
          state.pages[url] = item;
        }
        const errors = Object.entries(state.pages).filter(([url, p]) => core.has(url) && p.probeError);
        state.health ||= {};
        const health = state.health;
        let title = '';
        if (errors.length) {
          health.healthySince = 0;
          if (!health.alerted && errors.some(([, p]) => now() - p.probeFailureAt >= 60000)) {
            health.alerted = true; title = 'Four.meme 前端轻量检测异常';
          }
        } else if (health.alerted) {
          health.healthySince ||= now();
          if (now() - health.healthySince >= 30000) { health.alerted = false; title = 'Four.meme 前端轻量检测恢复'; }
        }
        if (title) {
          const content = errors.length
            ? [cardStatus('warning', `轻量检测异常 / 影响 ${errors.length} 页`),
              ...errors.map(([url, p]) => `[${new URL(url).pathname}](${url})：${p.probeError}`),
              '旧基线和待核验任务保留，独立渲染兜底继续。']
            : [cardStatus('healthy', '轻量检测已连续正常30秒'), '按需核验继续。'];
          await store.enqueue({ title, content: [...content, cardTime(now())].join('\n'),
            template: errors.length ? 'yellow' : 'green', skipAi: true, moduleContext: 'Four.meme 前端轻量检测' });
        }
      });
      lastCheckAt = now(); lastCheckDurationMs = now() - start; checkCount++;
      recentChecks.push({ startedAt: start, finishedAt: lastCheckAt, durationMs: lastCheckDurationMs });
      if (recentChecks.length > 120) recentChecks.shift();
      lastError = results.filter(x => x.error).map(x => `${new URL(x.url).pathname}: ${x.error}`).join('；');
      wake(); arm(); return true;
    } finally { checking = false; }
  }
  async function runNext() {
    if (running || closed || stopped() || now() < nextStartAt) return false;
    const targets = activeTargets();
    const at = now();
    const overdue = p => p.reason === 'retry' || at - p.queuedAt >= fallbackMs;
    const priority = (url, p) => {
      if (p.reason === 'source-change') return publicDetail.test(url) ? 1 : 0;
      if (p.reason === 'confirm-removal') return 1;
      if (overdue(p)) return 2;
      if (publicDetail.test(url)) return 4;
      return core.has(url) ? 2 : 3;
    };
    const available = Object.entries(read().pages).filter(([url, p]) => targets.includes(url) && p.pending && !(p.retryAt > at))
      .sort((a, b) => priority(...a) - priority(...b) || a[1].queuedAt - b[1].queuedAt);
    // A deployment can enqueue every page. Give an overdue audit or eligible
    // retry a slot after three change batches, even during sustained churn.
    const catchUp = consecutiveChanges >= 3 && available.find(([, p]) =>
      (p.reason === 'audit' || p.reason === 'retry') && overdue(p));
    const job = catchUp || available[0];
    if (!job) return false;
    consecutiveChanges = priority(...job) < 2 ? consecutiveChanges + 1 : 0;
    const [url, request] = job;
    const otherLocale = url.replace(/\/(en|zh-TW)(?=\/|$)/, (_, locale) => locale === 'en' ? '/zh-TW' : '/en');
    // Collect a peer only when both change checks are already queued. Routine
    // audits of existing pages keep their previous independent cadence.
    const peer = !url.endsWith('/advanced') && available.find(([target, item]) => target !== url && target === otherLocale
      && item.reason === request.reason && (item.reason !== 'audit' || !core.has(url)));
    const batch = peer ? [job, peer] : [job];
    running = true; const startedAt = now();
    const errors = [];
    try {
      await renderer.poll(batch.map(([target]) => target));
      if (closed || stopped()) return false;
      await mutate(state => {
        for (const [target, scheduled] of batch) {
          const item = state.pages[target];
          const dom = store.state._frontendRendered?.pages[target];
          if (!dom?.hash || dom.lastError) {
            item.lastError = dom?.lastError || '渲染未产生有效结果';
            if (item.revision === scheduled.revision) {
              item.reason = 'retry'; item.queuedAt = now();
              item.retryAt = now() + (core.has(target) ? 10000 : fallbackMs);
            }
            errors.push([target, item.lastError]);
            continue;
          }
          item.lastRenderAt = now(); item.lastQueueDelayMs = startedAt - scheduled.queuedAt;
          item.lastRenderDurationMs = now() - startedAt; item.lastError = '';
          item.nextAuditAt = now() + auditDelay(target);
          // An observation made during this render must survive its completion.
          if (item.revision === scheduled.revision) {
            if (scheduled.reason === 'source-change' && scheduled.firstChangeAt) {
              item.lastChangeQueueMs = Math.max(0, startedAt - scheduled.firstChangeAt);
              item.lastChangeToRenderMs = Math.max(0, item.lastRenderAt - scheduled.firstChangeAt);
            }
            item.pending = !!(dom.candidateHash || dom.needsConfirmation); item.retryAt = 0;
            if (item.pending) { item.reason = 'confirm-removal'; item.queuedAt = now(); }
          }
        }
      });
      for (const [target, error] of errors) log(`[前端渲染队列] ${new URL(target).pathname}：${error}`);
      return errors.length < batch.length;
    } catch (error) {
      await mutate(state => {
        for (const [target, scheduled] of batch) {
          const item = state.pages[target];
          item.lastError = error.message;
          if (item.revision === scheduled.revision) {
            item.reason = 'retry'; item.queuedAt = now();
            item.retryAt = now() + (core.has(target) ? 10000 : fallbackMs);
          }
        }
      });
      log(`[前端渲染队列] ${new URL(url).pathname}：${error.message}`);
      return false;
    } finally {
      running = false; nextStartAt = now() + minGapMs;
      if (activeTargets().some(url => read().pages[url]?.pending && !(read().pages[url].retryAt > now()))) arm();
    }
  }
  return { poll, runNext, confirmSource, close() { closed = true; clearTimeout(timer); renderer.close(); },
    summary() {
      const pages = urls.map(url => read().pages[url]).filter(Boolean);
      const targets = activeTargets();
      const optional = targets.filter(url => !core.has(url)).map(url => read().pages[url]).filter(Boolean);
      const rendered = renderer.summary();
      return { ...rendered, running, checking, mode: 'on-demand', fallbackMs, minGapMs, lastCheckAt, lastCheckDurationMs, checkCount, recentChecks: [...recentChecks],
        probeError: lastError, pendingPages: pages.filter(p => p.pending).length,
        oldestQueuedAt: pages.some(p => p.pending) ? Math.min(...pages.filter(p => p.pending).map(p => p.queuedAt)) : 0,
        maxQueueDelayMs: Math.max(0, ...pages.map(p => p.lastQueueDelayMs || 0)),
        optionalPages: targets.length - core.size, optionalPendingPages: optional.filter(p => p.pending).length,
        pages: Object.fromEntries(targets.map(url => [url, { ...rendered.pages[url], ...read().pages[url] }])) };
    } };
}
