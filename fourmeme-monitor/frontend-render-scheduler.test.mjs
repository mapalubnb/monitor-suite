import test from 'node:test';
import assert from 'node:assert/strict';
import { createRenderScheduler, renderSourceFingerprint, probeRenderSource } from './frontend-render-scheduler.mjs';
import { createTransactionalOutbox } from '../shared/transactional-outbox.mjs';
import { createFrontendRenderMonitor } from './frontend-render.mjs';

const urls = ['https://four.meme/en/create-token', 'https://four.meme/en/4stock'];
const html = '<script src="/_next/static/a.js"></script><link rel="stylesheet" href="/b.css">';
test('轻量指纹忽略行情、nonce和资源顺序，但捕获部署资源变化', () => {
  const a = renderSourceFingerprint(html + '<p>price 1</p>', urls[0]);
  assert.equal(a, renderSourceFingerprint('<p nonce="123">price 999</p>' + html, urls[0]));
  assert.equal(a, renderSourceFingerprint(html + '<script>const translations={BasicAccessControlDenied:"Access denied"}</script>', urls[0]));
  assert.throws(() => renderSourceFingerprint('<title>Access denied</title>' + html, urls[0]));
  assert.notEqual(a, renderSourceFingerprint(html.replace('a.js', 'c.js'), urls[0]));
  assert.throws(() => renderSourceFingerprint('Access denied', urls[0]));
  assert.throws(() => renderSourceFingerprint('<html>Loading</html>', urls[0]));
});
test('轻量请求支持条件304，HTTP错误和超大响应不能确认新基线', async () => {
  const old = { fingerprint: 'old', etag: 'tag' };
  const result = await probeRenderSource(urls[0], old, { fetchFn: async (_, o) => {
    assert.equal(o.headers['If-None-Match'], 'tag'); return new Response(null, { status: 304 });
  } });
  assert.equal(result.fingerprint, 'old');
  await assert.rejects(probeRenderSource(urls[0], old, { fetchFn: async () => new Response('bad', { status: 503 }) }), /503/);
  await assert.rejects(probeRenderSource(urls[0], old, { fetchFn: async () => new Response('x'.repeat(2097153)) }), /2MiB/);
  const good = await probeRenderSource(urls[0], {}, { fetchFn: async () => new Response(html, { headers: { etag: 'new' } }) });
  assert.equal(good.etag, 'new'); assert.ok(good.fingerprint);
});
function harness() {
  let time = 1000, failure = '', hash = 'a', staticHash = 's', diskFail = false;
  const pages = Object.fromEntries(urls.map(url => [url, { hash: 'dom', lastSuccessAt: time }]));
  const store = createTransactionalOutbox({ initial: { _frontendRendered: { pages }, history: { gaps: [1], dedupe: ['old'] } }, persist() { if (diskFail) throw Error('disk'); }, deliver: async () => 'message' });
  const calls = [];
  const renderer = { async poll(targets) { calls.push(targets); await store.transaction(() => { for (const url of targets) store.state._frontendRendered.pages[url] = { hash: 'dom', lastSuccessAt: time, lastError: failure }; }); }, close() {}, summary() { return { pages: store.state._frontendRendered.pages }; } };
  const options = { store, renderer, urls, now: () => time, autoRun: false, minGapMs: 0, staticFingerprint: () => staticHash, probe: async () => ({ fingerprint: hash }) };
  const scheduler = createRenderScheduler(options);
  return { store, renderer, scheduler, options, calls, time: t => time = t, hash: h => hash = h, static: h => staticHash = h, failure: s => failure = s, disk: b => diskFail = b };
}
test('响应体不响应取消时释放探测，保留旧指纹并在下轮继续', { timeout: 1500 }, async () => {
  const h = harness();
  let stall = false, cancelled = false;
  const s = createRenderScheduler({ ...h.options, urls: [urls[0]], probe: (url, old) =>
    probeRenderSource(url, old, { timeoutMs: 30, fetchFn: async () => stall
      ? new Response(new ReadableStream({ cancel() { cancelled = true; return new Promise(() => {}); } }))
      : new Response(html) }) });
  await s.poll();
  const before = h.store.state._frontendRenderSchedule.pages[urls[0]].fingerprint;
  stall = true;
  await s.poll();
  assert.equal(s.summary().checking, false);
  assert.equal(cancelled, true);
  assert.match(s.summary().probeError, /轻量探测超时/);
  assert.equal(h.store.state._frontendRenderSchedule.pages[urls[0]].fingerprint, before);

  stall = false;
  await s.poll();
  assert.equal(s.summary().checkCount, 3);
  assert.equal(s.summary().probeError, '');
  assert.equal(h.store.state._frontendRenderSchedule.pages[urls[0]].fingerprint, before);
});
test('5秒未变化探测不重复渲染，60秒兜底按页面错开', async () => {
  const h = harness(); await h.scheduler.poll(); await h.scheduler.runNext();
  assert.deepEqual(h.calls, [[urls[0]]]);
  for (const t of [6000, 11000, 16000, 21000, 26000]) { h.time(t); await h.scheduler.poll(); await h.scheduler.runNext(); }
  assert.equal(h.calls.length, 1);
  assert.deepEqual(h.scheduler.summary().recentChecks.map(p => p.startedAt), [1000, 6000, 11000, 16000, 21000, 26000]);
  h.time(31000); await h.scheduler.poll(); await h.scheduler.runNext(); assert.deepEqual(h.calls[1], [urls[1]]);
  h.time(61000); await h.scheduler.poll(); await h.scheduler.runNext(); assert.deepEqual(h.calls[2], [urls[0]]);
  assert.deepEqual(h.store.state.history, { gaps: [1], dedupe: ['old'] });
});
test('静态资源内容变化触发优先核验，多次相同探测合并为一个任务', async () => {
  const h = harness(); await h.scheduler.poll(); await h.scheduler.runNext(); h.static('new');
  await h.scheduler.poll(); await h.scheduler.poll(); await h.scheduler.poll();
  assert.equal(h.scheduler.summary().pendingPages, 2);
  await h.scheduler.runNext(); await h.scheduler.runNext(); assert.equal(h.scheduler.summary().pendingPages, 0);
  assert.equal(h.calls.length, 3);
});
test('单页资源变化只调度受影响页面', async () => {
  const h = harness(); let version = 'a';
  const s = createRenderScheduler({ ...h.options, probe: async url => ({ fingerprint: url === urls[0] ? version : 'a' }) });
  await s.poll(); await s.runNext(); version = 'b'; await s.poll(); await s.runNext();
  assert.deepEqual(h.calls, [[urls[0]], [urls[0]]]);
});

test('补充公开页面复用静态指纹，核心页面优先，活动到期复核', async () => {
  const h = harness();
  const campaign = 'https://four.meme/en/campaign', bridge = 'https://four.meme/en/bridge';
  const core = urls[0];
  const probes = [];
  let version = 'first';
  const s = createRenderScheduler({ ...h.options, urls: [core], optionalUrls: [campaign, bridge], optionalFallbackUrls: [campaign],
    probe: async url => { probes.push(url); return { fingerprint: 'core' }; },
    staticFingerprint: url => url === bridge ? version : 'first' });
  await s.poll();
  await s.runNext();
  await s.runNext();
  await s.runNext();
  assert.deepEqual(h.calls, [[core], [campaign], [bridge]]);
  h.time(61000); await s.poll(); await s.runNext(); await s.runNext();
  assert.deepEqual(h.calls.slice(3), [[core], [campaign]]);
  assert.deepEqual(probes, [core, core]);
  version = 'second'; await s.poll(); await s.runNext();
  assert.deepEqual(h.calls.at(-1), [bridge]);
  assert.equal(s.summary().optionalPendingPages, 0);
});

test('已经同时排队的双语资源变更同批验证，一页失败只保留该页任务', async () => {
  const h = harness();
  const zh = 'https://four.meme/zh-TW/create-token', en = urls[0];
  h.store.state._frontendRendered.pages[zh] = { hash: 'dom', lastSuccessAt: 1000 };
  const s = createRenderScheduler({ ...h.options, urls: [en, zh] });
  const poll = h.renderer.poll;
  h.renderer.poll = async targets => {
    await poll(targets);
    if (targets.length === 2) h.store.state._frontendRendered.pages[zh].lastError = 'offline';
  };
  await s.poll(); await s.runNext();
  h.hash('new');
  await s.poll(); await s.runNext();
  assert.deepEqual(h.calls.at(-1), [en, zh]);
  assert.equal(s.summary().pages[en].pending, false);
  assert.equal(s.summary().pages[zh].pending, true);
});
test('渲染中继续轻量探测，新版本不能被旧任务完成确认', async () => {
  const h = harness(); let release;
  const original = h.renderer.poll;
  h.renderer.poll = async targets => { await new Promise(r => release = r); return original(targets); };
  await h.scheduler.poll(); const active = h.scheduler.runNext();
  h.hash('b'); h.time(6000); await h.scheduler.poll();
  assert.equal(await h.scheduler.runNext(), false);
  release(); await active;
  assert.equal(h.store.state._frontendRenderSchedule.pages[urls[0]].pending, true);
  h.renderer.poll = original; await h.scheduler.runNext();
  assert.equal(h.store.state._frontendRenderSchedule.pages[urls[0]].pending, false);
});
test('失败任务持久保留，重启重试不清历史，落盘失败不确认任务', async () => {
  const h = harness(); h.failure('timeout'); await h.scheduler.poll(); await h.scheduler.runNext();
  assert.equal(h.store.state._frontendRenderSchedule.pages[urls[0]].pending, true);
  const s = createRenderScheduler(h.options); assert.equal(await s.runNext(), false);
  h.time(12000); h.failure(''); await s.runNext(); assert.equal(s.summary().pendingPages, 0);
  h.disk(true); h.hash('new'); await assert.rejects(s.poll(), /disk/);
  assert.equal(h.store.state._frontendRenderSchedule.pages[urls[0]].fingerprint, 'a');
});
test('资源预算不允许并发，完成后必须留出最小空闲窗口', async () => {
  const h = harness(); const s = createRenderScheduler({ ...h.options, minGapMs: 1500 });
  await s.poll(); await s.runNext(); h.hash('b'); await s.poll();
  assert.equal(await s.runNext(), false); h.time(2500); assert.equal(await s.runNext(), true);
});
test('单页核验不错误恢复其他失败页面', async () => {
  const h = harness(); h.store.state._frontendRendered.pages[urls[1]].lastError = 'offline';
  const raw = { url: urls[0], mainText: 'Token Name Enable Tax', headings: ['Create'], tabs: ['Classic'], labels: ['Name'], buttons: ['Create'], fields: ['a', 'b', 'c'], switches: 1, navigation: [] };
  h.store.state._frontendRendered.pages[urls[0]].signals = [];
  const m = createFrontendRenderMonitor({ store: h.store, urls, client: { scan: async () => [{ url: urls[0], data: raw }], close() {} } });
  await m.poll([urls[0]]); assert.equal(m.summary().failedPages, 1); assert.match(m.summary().lastError, /offline/);
});
test('停机后迟到探测不得创建队列', async () => {
  const h = harness(); let release;
  const s = createRenderScheduler({ ...h.options, urls: [urls[0]], probe: () => new Promise(r => release = r) });
  const p = s.poll(); s.close(); release({ fingerprint: 'late' }); await p;
  assert.equal(h.store.state._frontendRenderSchedule, undefined);
});
test('轻量异常持续60秒只告警一次，重启保留事件且稳定恢复后通知', async () => {
  const h = harness(); let broken = true;
  const options = { ...h.options, probe: async () => { if (broken) throw Error('503'); return { fingerprint: 'a' }; } };
  const s = createRenderScheduler(options); await s.poll(); h.time(61001); await s.poll(); await s.poll();
  assert.equal(h.store.state._notificationOutbox.length, 1);
  const restarted = createRenderScheduler(options); await restarted.poll();
  assert.equal(h.store.state._notificationOutbox.length, 1);
  broken = false; h.time(62000); await restarted.poll(); h.time(92001); await restarted.poll();
  assert.equal(h.store.state._notificationOutbox.length, 2);
  assert.equal(h.store.state._notificationOutbox[1].payload.skipAi, true);
});

test('静态成功页只确认一次刚观察到的同版资源，过期、跳转、变化都重新探测', async () => {
  const h = harness(), url = urls[0], fingerprint = renderSourceFingerprint(html, url);
  let calls = 0;
  const scheduler = createRenderScheduler({ ...h.options, urls: [url], probe: async () => {
    calls++; return { fingerprint, etag: 'probe-tag' };
  } });
  const response = { status: 200, url, headers: new Headers() };
  await scheduler.poll();
  scheduler.confirmSource(url, html, response);
  await scheduler.poll();
  assert.equal(calls, 1);
  assert.equal(h.store.state._frontendRenderSchedule.pages[url].etag, 'probe-tag');
  await scheduler.poll();
  scheduler.confirmSource(url, html, response);
  h.time(2001);
  await scheduler.poll();
  scheduler.confirmSource(url, html.replace('a.js', 'b.js'), response);
  await scheduler.poll();
  scheduler.confirmSource(url, html, { ...response, redirected: true });
  await scheduler.poll();
  assert.equal(calls, 5);
  scheduler.close();
});

test('补充页无静态数据仍可五分钟兜底，保留原有活动和核心周期', async () => {
  const h = harness();
  const u = 'https://four.meme/en/bridge';
  const s = createRenderScheduler({ ...h.options, urls: [], optionalUrls: [u], staticFingerprint: () => '' });
  await s.poll(); await s.runNext();
  h.time(61000); await s.poll(); await s.runNext();
  assert.deepEqual(h.calls, [[u]]);
  h.time(301000); await s.poll(); await s.runNext();
  assert.deepEqual(h.calls, [[u], [u]]);
});

test('新控件需复查时优先调度，确认后停止重复入队', async () => {
  const h = harness(), u = urls[0];
  const s = createRenderScheduler({ ...h.options, urls: [u] });
  await h.store.transaction(() => { h.store.state._frontendRendered.pages[u].needsConfirmation = true; });
  await s.poll(); await s.runNext(); await s.poll(); await s.runNext();
  assert.deepEqual(h.calls, [[u]]);
  h.time(5000);
  await h.store.transaction(() => { h.store.state._frontendRendered.pages[u].needsConfirmation = true; });
  await s.poll(); await s.runNext(); await s.poll(); await s.runNext();
  assert.deepEqual(h.calls, [[u], [u]]);
});

test('失败页面重试让位给已有任务，避免慢页面反复抢占队列', async () => {
  const h = harness();
  const s = createRenderScheduler({ ...h.options, renderer: {
    ...h.renderer, async poll(targets) { h.time(23000); await h.renderer.poll(targets); }
  } });
  h.failure('slow');
  h.time(1000); await s.poll();
  h.time(11000); h.hash('updated'); await s.poll(); await s.runNext();
  h.failure(''); h.time(35000); await s.runNext();
  assert.deepEqual(h.calls, [[urls[0]], [urls[1]]]);
});

test('轻量探测失败仍保留独立静态变化，正常后无需重复排队', async () => {
  const h = harness(), url = urls[0];
  let broken = false;
  const s = createRenderScheduler({ ...h.options, urls: [url], probe: async () => {
    if (broken) throw Error('HTTP 403');
    return { fingerprint: 'same' };
  } });
  await s.poll(); await s.runNext(); h.calls.length = 0;
  h.static('new'); broken = true; await s.poll();
  assert.equal(s.summary().pages[url].reason, 'source-change');
  await s.runNext(); broken = false; await s.poll(); await s.runNext();
  assert.deepEqual(h.calls, [[url]]);
});

test('动态详情仅取同语言站内数字模板，目录撤下后不再执行旧任务', async () => {
  const h = harness(), catalog = 'https://four.meme/en/contract', detail = catalog + '/123';
  const pages = h.store.state._frontendRendered.pages;
  pages[catalog] = { hash: 'd', signalUrls: { a: detail, b: detail + '?next=x', c: detail.replace('/en/', '/zh-TW/'), d: 'https://other.com/en/contract/123' } };
  const s = createRenderScheduler({ ...h.options, urls: [], optionalUrls: [catalog] });
  await s.poll();
  assert.deepEqual(Object.keys(s.summary().pages), [catalog, detail]);
  await s.runNext();
  assert.equal(await s.runNext(), false);
  assert.deepEqual(h.calls, [[catalog]]);
});

test('详情页到期重试不再等待五分钟，未到期时让位给其他巡检', async () => {
  const h = harness(), catalog = 'https://four.meme/en/contract', detail = catalog + '/123';
  const pages = h.store.state._frontendRendered.pages;
  pages[catalog] = { hash: 'entry', signalUrls: { label: detail } };
  const other = 'https://four.meme/en/announcement';
  const s = createRenderScheduler({ ...h.options, urls: [], optionalUrls: [catalog, other] });
  h.store.state._frontendRenderSchedule = { pages: {
    [detail]: { pending: true, reason: 'retry', queuedAt: 1000, retryAt: 61000 },
    [other]: { pending: true, reason: 'audit', queuedAt: 59000 }
  } };
  h.time(60000); await s.runNext();
  h.store.state._frontendRenderSchedule.pages[other].pending = true;
  h.time(61000); await s.runNext();
  assert.deepEqual(h.calls, [[other], [detail]]);
});

test('模板变更优先于久候巡检，合并后从首次变更计时，连续变更仍给逾期巡检留位', async () => {
  const h = harness(), catalog = 'https://four.meme/en/contract', detail = catalog + '/123';
  const audit = 'https://four.meme/en/campaign', pages = h.store.state._frontendRendered.pages;
  pages[catalog] = { hash: 'd', signalUrls: { visible: detail } };
  pages[detail] = { hash: 'd' };
  pages[audit] = { hash: 'd' };
  let version = 0;
  const s = createRenderScheduler({ ...h.options, urls: [], optionalUrls: [catalog, audit],
    staticFingerprint: (source, target) => target === detail ? String(version) : 'base' });
  h.store.state._frontendRenderSchedule = { pages: {
    [audit]: { reason: 'audit', pending: true, queuedAt: 1000 },
    [detail]: { staticHash: '0', reason: 'audit', pending: true, queuedAt: 3000 },
    [catalog]: { nextAuditAt: 500000 }
  } };
  h.time(145000); version++; await s.poll();
  h.time(150000); version++; await s.poll();
  h.time(151000); await s.runNext();
  assert.deepEqual(h.calls, [[detail]]);
  assert.equal(s.summary().pages[detail].lastQueueDelayMs, 148000);
  assert.equal(s.summary().pages[detail].lastChangeQueueMs, 6000);
  assert.equal(s.summary().pages[detail].lastChangeToRenderMs, 6000);
  for (const time of [155000, 160000, 165000]) {
    h.time(time); version++; await s.poll(); await s.runNext();
  }
  assert.deepEqual(h.calls, [[detail], [detail], [detail], [audit]]);
  await s.runNext();
  assert.deepEqual(h.calls.at(-1), [detail]);
  assert.equal(s.summary().pages[detail].pending, false);
});

test('仅合并已在同一功能基线核验过的无关字典版本，保留新版本、未知键和原巡检', async () => {
  const h = harness(), url = urls[0];
  let route = 'a';
  const s = createRenderScheduler({ ...h.options, urls: [url], routeFingerprint: () => route });
  const run = async hash => { h.static(hash); await s.poll(); return s.runNext(); };
  assert.equal(await run('v1'), true);
  assert.equal(await run('v2'), true);
  assert.equal(await run('v1'), false);
  assert.equal(s.summary().renderTotals.verifiedRepeats, 1);
  route = 'new-key';
  assert.equal(await run('v2'), true);
  assert.equal(await run('v1'), true);
  h.hash('build2');
  assert.equal(await run('v2'), true);
  h.time(61000);
  assert.equal(await run('v2'), true);
  assert.deepEqual(h.store.state.history, { gaps: [1], dedupe: ['old'] });
});

test('工具控件候选仅在原周期到期提权，重启和其他页面积压不改变采样次数', async () => {
  const h = harness(), [url, other] = urls;
  const pages = h.store.state._frontendRendered.pages;
  pages[url].signalCandidates = [{ since: 1000, samples: 1, signal: '页面控件：Search', visible: true }];
  h.store.state._frontendRenderSchedule = { pages: {
    [url]: { nextAuditAt: 61000 }, [other]: { reason: 'audit', pending: true, queuedAt: 2000 }
  } };
  h.time(60000); await h.scheduler.poll();
  assert.equal(!!h.scheduler.summary().pages[url].pending, false);
  const s = createRenderScheduler(h.options);
  h.time(61000); await s.poll();
  assert.equal(s.summary().pages[url].reason, 'confirm-signal');
  await s.runNext();
  assert.deepEqual(h.calls, [[url]]);
  assert.equal(s.summary().pages[url].nextAuditAt, 121000);
});

test('串行通道仅抵扣实际稳定等待，保留启动间隔及失败冷却', async () => {
  const h = harness();
  const s = createRenderScheduler({ ...h.options, overlapSettle: true, minGapMs: 1500 });
  await s.poll(); await s.runNext(); h.hash('b'); await s.poll();
  h.time(2400); assert.equal(await s.runNext(), false);
  h.time(2500); h.failure('timeout'); await s.runNext();
  h.time(3999); assert.equal(await s.runNext(), false);
  h.time(4000); h.failure(''); assert.equal(await s.runNext(), true);
});

test('候选到期无需等待下一次轻量探测，关闭后不再重复调度', async t => {
  const h = harness(), u = urls[0], at = Date.now();
  h.store.state._frontendRendered.pages[u].signalCandidates = [{ signal: '页面控件：Search', since: at, samples: 1 }];
  h.store.state._frontendRenderSchedule = { pages: { [u]: { nextAuditAt: at + 50 } } };
  const s = createRenderScheduler({ ...h.options, urls: [u], autoRun: true, now: Date.now });
  t.after(() => s.close());
  await s.poll();
  const limit = at + 2000;
  while (!h.calls.length && Date.now() < limit) await new Promise(resolve => setTimeout(resolve, 20));
  assert.deepEqual(h.calls, [[u]]);
  assert.equal(s.summary().pages[u].lastCompletedReason, 'confirm-signal');
  assert.ok(s.summary().pages[u].lastRenderAt >= at + 50);
});

test('到期重试优先于积压巡检，真实变更和确认仍先行', async () => {
  const h = harness();
  const a = urls[0], b = urls[1], c = 'https://four.meme/en', d = 'https://four.meme/zh-TW';
  const s = createRenderScheduler({ ...h.options, urls: [a, b, c, d] });
  h.store.state._frontendRenderSchedule = { pages: {
    [a]: { pending: true, reason: 'audit', queuedAt: 1 },
    [b]: { pending: true, reason: 'retry', queuedAt: 500, retryAt: 1000 },
    [c]: { pending: true, reason: 'source-change', queuedAt: 900 },
    [d]: { pending: true, reason: 'confirm-signal', queuedAt: 800 },
  } };
  for (let count = 0; count < 4; count++) await s.runNext();
  assert.deepEqual(h.calls, [[c], [d], [b], [a]]);
});

test('部分核验保留首次补采，冷却前不启动，持续未知不紧密重试', async () => {
  const h = harness(), u = urls[0];
  const renderer = { ...h.renderer, async poll(targets) {
    await h.renderer.poll(targets);
    h.store.state._frontendRendered.pages[u].components = { states: { panel: 'UNKNOWN' } };
  } };
  const s = createRenderScheduler({ ...h.options, renderer, urls: [u] });
  await s.poll(); await s.runNext();
  assert.equal(s.summary().pages[u].reason, 'retry');
  h.time(10999); assert.equal(await s.runNext(), false);
  h.time(11000); assert.equal(await s.runNext(), true);
  assert.equal(s.summary().pendingPages, 0);
  assert.deepEqual(h.calls, [[u], [u]]);
});

test('单独等待的重试到期时自动唤醒，不依赖轻量探测', async t => {
  const h = harness(), u = urls[0];
  const s = createRenderScheduler({ ...h.options, urls: [u], now: Date.now, autoRun: true });
  t.after(() => s.close());
  h.store.state._frontendRenderSchedule = { pages: {
    [u]: { pending: true, reason: 'retry', retryAt: Date.now() + 80, queuedAt: Date.now() },
  } };
  await s.poll();
  for (let i = 0; i < 50 && !h.calls.length; i++) await new Promise(resolve => setTimeout(resolve, 20));
  assert.deepEqual(h.calls, [[u]]);
  assert.equal(s.summary().checkCount, 1);
});
