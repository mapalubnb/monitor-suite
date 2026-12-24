import test from 'node:test';
import assert from 'node:assert/strict';
import { resourceChange, resourceEvents } from './frontend-resource-events.mjs';
import { createTransactionalOutbox } from '../shared/transactional-outbox.mjs';
import { buildCardJson } from '../shared/feishu-client.mjs';

process.env.FOURMEME_MONITOR_TEST = '1';
const { __testables: api } = await import('./monitor.mjs');
const url = key => 'https://four.meme/en/' + key;
const assets = (hash, ext = 'js', strings = []) => hash ? {
  ['/_next/static/chunks/' + hash + '.' + ext]: { contentHash: hash, strings, size: hash === 'A' ? 48707 : 48722 },
} : {};
const page = (hash, ext) => ({ assetContents: assets(hash, ext) });
function notice(key, from = 'A', to = 'B', ext = 'js', copy = [], body = []) {
  const a = assets(from, ext), b = assets(to, ext, copy);
  const summary = api.analyzeFrontendAssetDiff(api.diffFrontendAssets(a, b), a, b);
  return { url: url(key), pageKey: key, pageLabel: key, fullDiff: from + ' → ' + to + ' ' + key,
    resource: resourceChange(summary, a, b, body),
    assetSignature: api.frontendSemanticChangeSignature({ assetSummary: summary }),
    assetContent: api.formatFrontendAssetBrief(summary), pageContent: body.join('\n') };
}

// 2026/12/24 14:49:16–14:51:18. Anonymised page columns, one entry per
// production round. A/B are the actual directions, dots retain the last sample.
const rollout = [
  [0, '...............B.....B..'],
  [5000, '.B.BBB..BBBB.B..BB.BB.BB'],
  [11000, 'B.....BB....BAB...B....A'],
  [15000, '..B..........B.AAA.....B'],
  [20000, '.......A...A...BBB...A..'],
  [23000, '.A...AAB...B...AA...AB..'],
  [26000, '.B..ABB......A.BB...B..A'],
  [31000, '....B...A.A.AB.A....A.A.'],
  [37000, '....A...BA..B..B...A...B'],
  [44000, '....B....BB....A...BB.B.'],
  [47000, '...AA..........B.AA....A'],
  [51000, '..AB.............BB....B'],
  [56000, 'A.B.B.....A...A....A....'],
  [62000, '.....AA....A..BA..AB....'],
  [66000, 'BA...BB....B...B..B....A'],
  [71000, '..........B.....A....A..'],
  [78000, '.BA..A..A....A.AB...AB..'],
  [81000, '..B..BAAB.A..B.BAA..BA.B'],
  [86000, '.A....BB..B..A..B.A..B..'],
  [91000, 'AB...........B.A..BA.A.A'],
  [96000, 'B...A..........BAB...BAB'],
  [102000, '.A.ABA.......A..B..B..B.'],
  [107000, '.B.BAB...........A......'],
  [113000, '.A..B....A..AB..A...A...'],
  [117000, '.........B..B...BB..B...'],
  [122000, '.B......................'],
];

test('回放 184 次切换，旧版 47 张，新版首轮 1 张，其余差异全部归档', () => {
  let state = {};
  const old = {}, versions = Array(24).fill('A');
  let legacy = 0, sent = 0, archive = 0, count = 0;
  for (const [at, changes] of rollout) {
    const items = [];
    for (const [i, version] of [...changes].entries()) {
      if (version === '.') continue;
      assert.notEqual(versions[i], version);
      items.push(notice(String(i), versions[i], version));
      versions[i] = version;
    }
    count += items.length;
    legacy += api.filterFrontendDedupe(api.mergeFrontendNotifications(items), old).length;
    const { outgoing, archived } = api.collectFrontendNotices(items, state, versions.map(v => page(v)), at);
    sent += outgoing.length;
    archive += archived.length;
    if (!at) {
      assert.equal(outgoing.length, 1);
      const n = outgoing[0];
      assert.equal(api.normalizeFrontendNotificationTitle(n.title), n.title);
      assert.match(n.content, /首次影响 · 2 页/);
      assert.match(n.content, /48707 → 48722/);
      assert.match(n.fullDiff, /15[\s\S]+21/);
      assert.doesNotMatch(n.content, /\*\*/);
      assert.ok(JSON.parse(buildCardJson(n.title, n.content, n.template, n.cardOpts)).body.elements.length);
    }
    state = JSON.parse(JSON.stringify(state));
  }
  assert.deepEqual([count, legacy, sent, archive], [184, 47, 1, 182]);
  assert.ok(versions.every(v => v === 'B'));
  assert.equal(Object.keys(Object.values(state._frontendResourceEvents)[0].pages).length, 24);
});

test('同轮高价值信号、地址、配置和页面变化独立于资源事件，旧去重和跨页通知仍生效', () => {
  const state = {}, pages = { a: page('B'), b: page('B') };
  const collect = items => api.collectFrontendNotices(items, state, pages, 5000).outgoing;
  assert.equal(collect([notice('a')]).length, 1);
  const address = '0x' + 'a'.repeat(40);
  for (const text of [address, 'Launch Token', 'taxFee:5']) {
    const n = notice('a','A','B','js',[text]);
    assert.ok(!n.resource, text);
    assert.equal(collect([notice('b'), n]).length, 1);
  }
  const body = key => notice(key,'A','B','js',[],['新增模板']);
  const route = { title: '前端全站路由/API 引用变更', content: '/api/new', url: url('a') };
  assert.equal(collect([notice('a'), body('b'), route]).length, 2);
  assert.equal(collect([body('b'), route]).length, 0);
  assert.equal(collect([body('a')]).length, 1);
  assert.equal(collect([notice('b','B','C')]).length, 1);
  assert.equal(collect([notice('b','A','B','css')]).length, 1);
});

test('连续稳定后仅在全部涉及页面持续退回时通知，复发立即通知', () => {
  const state = {};
  const run = (at, pages, items = []) => resourceEvents(state, items, pages, at).notices;
  const fresh = { a: page('B'), b: page('B') }, old = { a: page('A'), b: page('A') };
  assert.equal(run(0, fresh, [notice('a'), notice('b')]).length, 1);
  for (const t of [10000,20000,30000]) assert.equal(run(t, fresh).length, 0);
  assert.equal(run(35000, { ...old, b: page('B') }, [notice('a','B','A')]).length, 0);
  assert.equal(run(40000, old, [notice('b','B','A')]).length, 0);
  assert.equal(run(50000, old).length, 0);
  assert.equal(run(60000, { ...old, a: { ...page('A'), assetDownloadPending: {} } }).length, 0);
  for (const t of [70000,80000,90000]) assert.equal(run(t, old).length, 0);
  assert.equal(run(100000, { a: old.a }).length, 0);
  for (const t of [110000,140000,150000,160000]) assert.equal(run(t, old).length, 0);
  const [rollback] = run(170000, old);
  assert.match(rollback.title, /回滚/);
  assert.match(rollback.content, /48722 → 48707/);
  assert.equal(run(175000, old).length, 0);
  assert.equal(run(180000, fresh, [notice('a')]).length, 1);
});

test('独立新增、删除和样式切换按类型隔离，过期后不压制真实新更新', () => {
  const state = {};
  const run = (at, from, to) => resourceEvents(state, [notice('a',from,to)], { a: page(to) }, at);
  assert.equal(run(0,'','B').notices.length, 1);
  assert.equal(run(5000,'B','').notices.length, 0);
  assert.equal(run(10000,'','C').notices.length, 1);
  assert.equal(run(1900000,'','B').notices.length, 1);
  assert.equal(Object.keys(state._frontendResourceEvents).length, 1);
});

test('资源版本与发件箱共同提交，写盘失败后可以重新捕获，重启不重发', async () => {
  let fail = true;
  const store = createTransactionalOutbox({ initial: {}, persist() { if (fail) throw Error('disk'); } });
  const run = async () => store.transaction(async () => {
    const { notices } = resourceEvents(store.state, [notice('a')], { a: page('B') }, 1);
    for (const n of notices) await store.enqueue(n);
  });
  await assert.rejects(run(), /disk/);
  assert.equal(store.state._frontendResourceEvents, undefined);
  fail = false;
  await run(); await run();
  assert.equal(store.state._notificationOutbox.length, 1);
});
