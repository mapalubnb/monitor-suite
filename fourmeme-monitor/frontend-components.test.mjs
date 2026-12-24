import test from 'node:test';
import assert from 'node:assert/strict';
import { captureComponents, componentOf, reconcileComponents, waitForComponent } from './frontend-components.mjs';
import { normalizeRenderedDom, createFrontendRenderMonitor } from './frontend-render.mjs';
import { createTransactionalOutbox } from '../shared/transactional-outbox.mjs';
import { parseHTML } from 'linkedom';
import vm from 'node:vm';

const home = 'https://four.meme/en';
const nav = ['4stock', 'contract', 'advanced', 'agentic'].map(text => ({ text, href: '/en/' + text }));
function sample(ready, extra = []) {
  return { url: home, homeReady: true, mainText: 'Market', navigation: nav, buttons: ['All Tokens'],
    homeControls: ['All Tokens', ...(ready ? ['Search'] : []), ...extra],
    componentHints: { expected: ['search'], searchInput: ready } };
}
const labels = raw => normalizeRenderedDom(raw, raw.url);
async function capture(fn, baseline = [], normalize = labels) {
  let t = 0;
  return captureComponents(() => fn(t), normalize, baseline, { now: () => t, sleep: ms => { t += ms; } });
}
const search = '页面控件：Search';
test('共享页面截止时间停止延长等待，仅采纳已稳定区域', async () => {
  let time = 0;
  const raw = await captureComponents(() => sample(false, ['Open Four']), labels, [search],
    { deadline: 2600, now: () => time, sleep: ms => { time += ms; } });
  assert.ok(time < 2600);
  assert.equal(raw.componentCheck.states.search, 'UNKNOWN');
  assert.equal(raw.componentCheck.states.categories, 'PRESENT');
});

test('快速首页不增加固定等待，慢机先出现工具栏、后出现搜索时不提前判缺失', async () => {
  const fast = await capture(() => sample(true), [search]);
  assert.equal(fast.componentCheck.elapsedMs, 1500);
  assert.equal(fast.componentCheck.waitMs, 0);
  for (const ms of [2000, 4700, 7400]) {
    const late = await capture(t => sample(t >= ms), [search]);
    assert.ok(late.componentCheck.firstSeen.search >= ms);
    assert.equal(late.componentCheck.states.search, 'PRESENT');
    assert.ok(late.componentCheck.elapsedMs <= 9250);
  }
});

test('完整缺失有界进入确认，未就绪保留基线，不吞其他区域真实新增', async () => {
  const before = labels(sample(true));
  const missing = await capture(() => sample(false), before.signals);
  assert.equal(missing.componentCheck.states.search, 'ABSENT');
  assert.equal(missing.componentCheck.elapsedMs, 9000);
  const stalled = await capture(() => {
    const a = sample(false, ['Open Four']); a.componentHints.loading = true;
    return a;
  }, before.signals);
  assert.equal(stalled.componentCheck.states.search, 'UNKNOWN');
  const data = labels(stalled);
  reconcileComponents(before, data, stalled.componentCheck);
  assert.ok(data.signals.includes(search));
  assert.ok(data.signals.includes('页面控件：Open Four'));
});

test('每种页面都独立识别组件，缺失时不误删旧信号，恢复完整后可移除', async () => {
  const cases = {
    home: ['页面控件：Filters', 'filters'], stock: ['面板字段：Amount', 'panel'],
    advanced: ['筛选字段：Hot / Fee', 'filter:Hot'], create: ['表单字段：Classic Mode / Tax', 'form'],
    upload: ['表单字段：Chain', 'form'], contract: ['模板：A · #1', 'catalogue'],
    campaign: ['活动：First · /presale/a', 'events'], announcement: ['公告：Maintenance', 'articles'],
    agentic: ['说明：Agent Skills', 'description'], bridge: ['嵌入服务：https://example.com', 'embed'],
    ranking: ['功能：Rank', 'actions'], token: ['功能：Buy', 'trade'], template: ['说明：Allocation', 'description'],
  };
  for (const [kind, [label, id]] of Object.entries(cases)) {
    assert.equal(componentOf(label, kind), id);
    const base = { kind, signals: [label], signalUrls: { [label]: home } };
    for (const loading of [false, true]) {
      const a = await capture(() => ({ componentHints: { loading } }), base.signals,
        () => ({ kind, signals: ['导航：Next'] }));
      const next = { kind, signals: ['导航：Next'] };
      assert.equal(a.componentCheck.states[id], loading ? 'UNKNOWN' : 'ABSENT', kind);
      reconcileComponents(base, next, a.componentCheck);
      assert.equal(next.signals.includes(label), loading);
      assert.equal(next.signalUrls?.[label], loading ? home : undefined);
    }
  }
});

test('活动占位标题与新活动并存时保留旧链接，空列表只接受明确空态', async () => {
  const url = home + '/campaign';
  const raw = () => ({ url, mainText: 'Events', buttons: ['Credits'], componentHints: { unknown: [] },
    links: [{ href: '/competition/old', text: 'ENDED' }, { href: '/competition/new', text: 'LIVE New' }] });
  const old = labels({ ...raw(), links: [{ href: '/competition/old', text: 'LIVE Old' }] });
  const a = await capture(raw, old.signals);
  const after = labels(a);
  reconcileComponents(old, after, a.componentCheck);
  assert.equal(a.componentCheck.states.events, 'UNKNOWN');
  assert.equal(Object.keys(after.signalUrls).length, 2);
  const empty = { ...raw(), links: [] };
  assert.throws(() => labels(empty), /未完成/);
  empty.componentHints.empty = true;
  const result = await capture(() => empty, old.signals);
  assert.equal(result.componentCheck.states.events, 'ABSENT');
});

test('单个抖动组件不能覆盖旧快照或遮挡其他控件，超时后停止读取', async () => {
  let flip = false;
  const a = await capture(() => sample(flip = !flip, ['Open Four']), [search]);
  assert.equal(a.componentCheck.states.search, 'UNKNOWN');
  assert.equal(a.componentCheck.states.categories, 'PRESENT');
  assert.ok(a.componentCheck.elapsedMs < 9500);
  const next = labels(a);
  reconcileComponents({ signals: [search] }, next, a.componentCheck);
  assert.ok(next.signals.includes(search));
  assert.ok(next.signals.includes('页面控件：Open Four'));
  await assert.rejects(capture(() => ({ url: home, mainText: 'Access Denied' })), /拦截/);
});

test('新旧进程间只传信号，部分样本中断移除计数，恢复后真实删除只推一次', async () => {
  let now = 0, raw = sample(true, ['Open Four']);
  const store = createTransactionalOutbox({ initial: { saved: { gaps: [10], dedupe: ['old'] } }, persist() {}, deliver: async () => 'local' });
  const client = { scan: async ([url], previous) => {
    assert.ok(Array.isArray(previous[url]));
    assert.deepEqual(Object.keys(previous), [home]);
    return [{ url, data: await capture(() => structuredClone(raw), previous[url]) }];
  } };
  const build = () => createFrontendRenderMonitor({ store, client, urls: [home], now: () => now });
  let monitor = build();
  const poll = async () => { now += 61000; await monitor.poll(); };
  await poll(); raw = sample(true); await poll();
  raw.componentHints.loading = true; await poll();
  const page = () => store.state._frontendRendered.pages[home];
  assert.ok(page().signals.includes('页面控件：Open Four'));
  assert.equal(page().signalCandidates, undefined);
  monitor = build();
  raw.componentHints.loading = false; await poll();
  assert.equal(store.state._notificationOutbox.length, 1);
  await poll(); await poll();
  assert.equal(store.state._notificationOutbox.length, 2);
  assert.match(store.state._notificationOutbox[1].payload.content, /移除 1[\s\S]*Open Four/);
  assert.deepEqual(store.state.saved, { gaps: [10], dedupe: ['old'] });
});

test('组件观察器随搜索挂载提前唤醒并释放，完全无变化也会按时返回', async () => {
  const { document, window } = parseHTML('<html><body><main></main></body></html>');
  const run = ms => vm.runInNewContext('(' + waitForComponent.toString() + ')({ms,search:true})',
    { document, MutationObserver: window.MutationObserver, ms, setTimeout, clearTimeout });
  await run(10);
  const start = Date.now(), work = run(2000);
  const input = document.createElement('input'); input.placeholder = 'Search Token';
  document.querySelector('main').appendChild(input);
  await work;
  assert.ok(Date.now() - start < 1500);
});

test('局部表单缺失时其他按钮仍可见，不把残缺表单提交为新字段', async () => {
  const url = home + '/contract/create';
  const initial = { url, mainText: 'Upload', headings: ['Launch'], buttons: ['Next'],
    detailFields: [{ name: 'Network', type: 'text' }] };
  const previous = labels(initial);
  const result = await capture(() => ({ ...initial, detailFields: [], componentHints: { unknown: [] }, buttons: ['Next', 'Publish'] }), previous.signals);
  const next = labels(result);
  reconcileComponents(previous, next, result.componentCheck);
  assert.equal(next.components.states.form, 'UNKNOWN');
  assert.ok(next.signals.some(x => x.includes('Network')));
  assert.ok(next.signals.includes('按钮：Publish'));
  assert.equal(next.components.unresolvedRounds.form, 1);
});

test('动态目录未确定时不能撤销详情，临时标题不产生幽灵任务', async () => {
  const page = { kind: 'contract', signals: ['模板：Old · #1'], signalUrls: { '模板：Old · #1': home + '/contract/1' } };
  const next = { kind: 'contract', signals: ['模板：New · #2'], signalUrls: { '模板：New · #2': home + '/contract/2' } };
  reconcileComponents(page, next, { states: { catalogue: 'UNKNOWN' }, unstable: ['catalogue'] });
  assert.deepEqual(next.signalUrls, page.signalUrls);
  assert.deepEqual(next.signals, page.signals);
});

test('首页 Search 稳定增删通过组件核验后仍全程静默', async () => {
  let present = false, now = 1000;
  const store = createTransactionalOutbox({ initial: {}, persist() {}, deliver: async () => 'local' });
  const client = { scan: async ([url], previous) => [{ url, data: await capture(() => sample(present), previous[url]) }] };
  const monitor = createFrontendRenderMonitor({ store, client, urls: [home], now: () => now });
  await monitor.poll();
  for (const state of [true, false, true, false]) {
    present = state;
    for (let i = 0; i < 3; i++) { now += 61000; await monitor.poll(); }
    assert.equal(store.state._frontendRendered.pages[home].signals.includes(search), state);
    assert.equal(store.state._notificationOutbox.length, 1);
  }
});
