import { createHash } from 'node:crypto';
import { cardStatus, cardTime } from './card-style.mjs';
import { RENDER_URLS, renderDetails, publicDetail } from './frontend-render.mjs';
import { unresolved } from './frontend-render-health.mjs';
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
  staticFingerprint = () => '', routeFingerprint = () => '', overlapSettle = false, optionalUrls = [], optionalFallbackUrls = [], secondaryFallbackMs = 300000, autoRun = true }) {
  const activeTargets = () => [...new Set([...urls, ...optionalUrls, ...renderDetails(store.state._frontendRendered?.pages, optionalUrls)])];
  // A successful static fetch may confirm the last known build once. On a
  // different build or representation, retain the independent source probe.
  const confirmations = new Map();
  // Learn only successfully verified dictionary variants. Never infer equality
  // from an in-flight check, a partial capture, or an earlier deployment.
  const verified = new Map();
  const totals = { merged: 0, verifiedRepeats: 0, completed: 0, failures: 0 };
  function remember(url, item, dom) {
    if (!item.routeHash || !item.staticHash || unresolved(dom).length || dom.signalCandidates?.length || dom.needsConfirmation
        || dom.lastError) return verified.delete(url);
    const key = [item.routeHash, item.fingerprint, dom.hash].join(':');
    const cache = verified.get(url);
    const variants = cache?.key === key ? cache.variants : new Map();
    variants.set(item.staticHash, now());
    if (variants.size > 4) variants.delete(variants.keys().next().value);
    verified.set(url, { key, variants });
  }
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
  let checking = false, closed = false, writes = Promise.resolve();
  let lastCheckAt = 0, lastCheckDurationMs = 0, checkCount = 0, lastError = '';
  const recentChecks = [];
  const lane = { active: new Set(), nextStartAt: 0, consecutiveChanges: 0 };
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
  let confirmTimer;
  const waitingForSample = dom => !dom?.lastError && !!dom?.signalCandidates?.length;
  // Wake on the existing page deadline, even when a source probe is slow.
  // No extra observation between polls and no tight loop for utility signals.
  function armConfirmation() {
    clearTimeout(confirmTimer);
    if (!autoRun || closed || stopped()) return;
    const due = activeTargets().flatMap(url => {
      const p = read().pages[url];
      return !p?.pending && p?.nextAuditAt && waitingForSample(store.state._frontendRendered?.pages[url])
        ? [p.nextAuditAt] : [];
    });
    if (!due.length) return;
    confirmTimer = setTimeout(() => {
      void mutate(state => {
        for (const url of activeTargets()) {
          const p = state.pages[url];
          if (!p || p.pending || !(p.nextAuditAt <= now()) || !waitingForSample(store.state._frontendRendered?.pages[url])) continue;
          p.pending = true; p.reason = 'confirm-signal'; p.queuedAt = p.nextAuditAt;
          p.revision = (p.revision || 0) + 1;
        }
      }).then(() => { arm(); armConfirmation(); }, error => log('[前端确认调度] ' + error.message));
    }, Math.min(2147483647, Math.max(0, Math.min(...due) - now())));
    confirmTimer.unref?.();
  }
  const arm = () => {
    if (!autoRun || closed || stopped() || lane.active.size) return;
    const pending = activeTargets().map(url => read().pages[url]).filter(item => item?.pending);
    if (!pending.length) return;
    const due = Math.max(lane.nextStartAt, Math.min(...pending.map(item => item.retryAt || 0)));
    if (lane.timer && lane.armedAt <= due) return;
    clearTimeout(lane.timer);
    lane.armedAt = due;
    lane.timer = setTimeout(() => {
      lane.timer = null;
      void runNext().catch(e => { lastError = e.message; log('[前端渲染队列] ' + e.message); });
    }, Math.max(0, due - now()));
    lane.timer.unref?.();
  };
  async function poll() {
    if (checking || closed || stopped()) return false;
    checking = true; const start = now();
    try {
      if (renderer.checkHealth) await renderer.checkHealth();
      if (closed || stopped()) return false;
      const results = await Promise.all(urls.map(async url => {
        let result, error;
        try { result = await probePage(url); }
        catch (e) { error = e.message; }
        return { url, result, error };
      }));
      for (const entry of results) entry.staticHash = staticFingerprint(entry.url);
      for (const url of activeTargets()) {
        if (core.has(url)) continue;
        // Template pages share the catalogue build, token pages the ranking
        // entry point. Trigger their audit on deployment without another GET.
        const source = publicDetail.test(url) ? url.replace(/\/contract\/\d+$/, '/contract').replace(/\/token\/0x[\da-f]+$/i, '/ranking') : url;
        const staticHash = staticFingerprint(source, url);
        results.push({ url, staticHash });
      }
      for (const entry of results) entry.routeHash = routeFingerprint(entry.url);
      if (closed || stopped()) return false;
      await mutate(async state => {
        for (const { url, result, error, staticHash, routeHash } of results) {
          const old = state.pages[url] || {};
          const dom = store.state._frontendRendered?.pages[url];
          const cache = verified.get(url);
          const verifiedAt = cache?.variants.get(staticHash);
          const repeat = !!(routeHash && routeHash === old.routeHash && !error && !old.probeError
            && !old.pending && !dom?.lastError && !unresolved(dom).length && !waitingForSample(dom) && !dom?.needsConfirmation
            && cache?.key === [routeHash, old.fingerprint, dom?.hash].join(':')
            && verifiedAt != null && start - verifiedAt < auditDelay(url));
          const changedStatic = old.staticHash && staticHash && old.staticHash !== staticHash;
          if (changedStatic && repeat) totals.verifiedRepeats++;
          if (error || (old.routeHash && routeHash !== old.routeHash)) verified.delete(url);
          // Static evidence must survive a simultaneous probe timeout.
          const sourceChanged = (changedStatic && !repeat) || (result && old.fingerprint && old.fingerprint !== result.fingerprint);
          // Startup audit is staggered; retained DOM baselines are never reset.
          const nextAuditAt = old.nextAuditAt ?? (dom?.hash && core.has(url) ? start + urls.indexOf(url) * fallbackMs / urls.length : start);
          const due = !dom?.hash || dom.candidateHash || dom.needsConfirmation || dom.lastError || start >= nextAuditAt;
          const item = { ...old, routeHash, ...(result || {}), staticHash: staticHash || old.staticHash || '', nextAuditAt, probeError: error || '', probeFailureAt: error ? old.probeFailureAt || start : 0 };
          if (sourceChanged || (due && !old.pending)) {
            if (sourceChanged && old.pending) totals.merged++;
            item.revision = (old.revision || 0) + 1;
            item.pending = true; item.reason = sourceChanged ? 'source-change' : dom?.lastError ? 'retry' : dom?.candidateHash || dom?.needsConfirmation ? 'confirm-removal' : waitingForSample(dom) ? 'confirm-signal' : 'audit';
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
      wake(); arm(); armConfirmation(); return true;
    } finally { checking = false; }
  }
  async function runNext() {
    if (lane.active.size || closed || stopped()) return false;
    if (now() < lane.nextStartAt) { arm(); return false; }
    const targets = activeTargets();
    const at = now();
    const overdue = p => at - p.queuedAt >= fallbackMs;
    const priority = (url, p) => {
      if (p.reason === 'source-change') return publicDetail.test(url) ? 1 : 0;
      if (p.reason === 'confirm-removal' || p.reason === 'confirm-signal') return 1;
      if (p.reason === 'retry') return 2;
      if (overdue(p)) return 3;
      if (publicDetail.test(url)) return 5;
      return core.has(url) ? 3 : 4;
    };
    const available = Object.entries(read().pages).filter(([url, p]) => targets.includes(url) && p.pending && !(p.retryAt > at))
      .sort((a, b) => priority(...a) - priority(...b) || a[1].queuedAt - b[1].queuedAt);
    // Reserve a catch-up slot after three urgent jobs, including retries.
    // Prefer an eligible retry during a change burst; do not starve audits
    // during a persistent outage.
    const catchUp = lane.consecutiveChanges >= 3 && available
      .filter(([, p]) => p.reason !== 'source-change' && (overdue(p) || p.reason === 'retry'))
      .sort((a, b) => a[1].queuedAt - b[1].queuedAt)[0];
    const job = catchUp || available[0];
    if (!job) { arm(); return false; }
    lane.consecutiveChanges = !catchUp && priority(...job) <= 2 ? lane.consecutiveChanges + 1 : 0;
    const [url, request] = job;
    const otherLocale = url.replace(/\/(en|zh-TW)(?=\/|$)/, (_, locale) => locale === 'en' ? '/zh-TW' : '/en');
    // Collect a peer only when both change checks are already queued. Routine
    // audits of existing pages keep their previous independent cadence.
    const peer = available.find(([target, item]) => target !== url && target === otherLocale
      && item.reason === request.reason && (item.reason !== 'audit' || !core.has(url)));
    const batch = peer ? [job, peer] : [job];
    lane.active = new Set(batch.map(([target]) => target));
    const startedAt = now();
    const errors = [];
    let completed = false;
    try {
      const accepted = await renderer.poll([...lane.active]);
      if (accepted === false && !closed && !stopped()) throw Error('渲染任务未被接收');
      if (closed || stopped()) return false;
      await mutate(state => {
        for (const [target, scheduled] of batch) {
          const item = state.pages[target];
          const dom = store.state._frontendRendered?.pages[target];
          const attempt = Math.max(startedAt, dom?.lastAttemptAt ?? startedAt);
          const finished = dom?.finishedAt >= attempt ? dom.finishedAt : now();
          item.lastQueueDelayMs = attempt - scheduled.queuedAt;
          item.lastRenderDurationMs = finished - attempt;
          if (!dom?.hash || dom.lastError) {
            item.lastError = dom?.lastError || '渲染未产生有效结果';
            if (item.revision === scheduled.revision) {
              item.reason = 'retry'; item.queuedAt = finished;
              item.retryAt = finished + (core.has(target) ? 10000 : fallbackMs);
            }
            errors.push([target, item.lastError]);
            continue;
          }
          item.lastRenderAt = finished;
          item.lastObservationDelayMs = Math.max(0, (dom.observedAt || now()) - scheduled.queuedAt);
          item.lastError = '';
          item.nextAuditAt = (dom.observedAt || now()) + auditDelay(target);
          item.lastCompletedRevision = scheduled.revision;
          item.lastCompletedReason = scheduled.reason;
          // An observation made during this render must survive its completion.
          if (item.revision === scheduled.revision) {
            if (scheduled.reason === 'source-change' && scheduled.firstChangeAt) {
              item.lastChangeQueueMs = Math.max(0, attempt - scheduled.firstChangeAt);
              item.lastChangeToRenderMs = Math.max(0, item.lastRenderAt - scheduled.firstChangeAt);
            }
            item.pending = !!(dom.candidateHash || dom.needsConfirmation); item.retryAt = 0;
            if (item.pending) { item.reason = 'confirm-removal'; item.queuedAt = now(); }
            else if (unresolved(dom).length && scheduled.reason !== 'retry') {
              // One early repair attempt. A persistently unknown component
              // then follows the normal audit cadence, without a retry loop.
              item.pending = true; item.reason = 'retry'; item.queuedAt = finished;
              item.retryAt = Math.min(item.nextAuditAt, finished + (core.has(target) ? 10000 : fallbackMs));
            }
          }
        }
      });
      for (const [target, scheduled] of batch) {
        const dom = store.state._frontendRendered?.pages[target];
        if (dom?.hash && !dom.lastError && read().pages[target]?.revision === scheduled.revision) remember(target, scheduled, dom);
        else verified.delete(target);
      }
      completed = true;
      totals.completed += batch.length - errors.length;
      totals.failures += errors.length;
      for (const [target, error] of errors) log(`[前端渲染队列] ${new URL(target).pathname}：${error}`);
      return errors.length < batch.length;
    } catch (error) {
      totals.failures += batch.length;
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
      lane.active.clear();
      // On the live serial lane count the DOM settle period toward pacing.
      // Failed jobs still cool down, and no two local scans overlap.
      lane.nextStartAt = overlapSettle && completed && !errors.length ? Math.max(now() + 100, startedAt + minGapMs) : now() + minGapMs;
      armConfirmation();
      arm();
    }
  }
  return { poll, runNext, confirmSource, close() { closed = true; clearTimeout(confirmTimer); clearTimeout(lane.timer); renderer.close(); },
    summary() {
      const pages = urls.map(url => read().pages[url]).filter(Boolean);
      const targets = activeTargets();
      const optional = targets.filter(url => !core.has(url)).map(url => read().pages[url]).filter(Boolean);
      const rendered = renderer.summary();
      return { ...rendered, renderTotals: { ...totals }, running: !!lane.active.size, checking, mode: 'on-demand', fallbackMs, minGapMs, lastCheckAt, lastCheckDurationMs, checkCount, recentChecks: [...recentChecks],
        probeError: lastError, pendingPages: pages.filter(p => p.pending).length,
        oldestQueuedAt: pages.some(p => p.pending) ? Math.min(...pages.filter(p => p.pending).map(p => p.queuedAt)) : 0,
        maxQueueDelayMs: Math.max(0, ...pages.map(p => p.lastQueueDelayMs || 0)),
        optionalPages: targets.length - core.size, optionalPendingPages: optional.filter(p => p.pending).length,
        pages: Object.fromEntries(targets.map(url => [url, { ...rendered.pages[url], ...read().pages[url] }])) };
    } };
}
