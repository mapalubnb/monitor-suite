import test from "node:test";

test('双语 Advanced 退出固定、发现、已批准及旧快照任务，其他路由和历史继续保留', () => {
  const old = ['https://four.meme/en/advanced', 'https://four.meme/zh-TW/advanced/?foo=1'];
  const live = 'https://four.meme/en';
  const pages = { [live]: { hash: 'keep' }, ...Object.fromEntries(old.map(url => [url, { pending: true, lastError: 'timeout' }])) };
  const state = __testables.setSnapshotForTests({
    _schemaVersion: 9, _frontendRendered: { pages, health: { alerted: true } },
    _frontendRenderSchedule: { pages: structuredClone(pages) },
    _frontendGlobalRoutes: ['/en/common', '/en/retired-only'],
    _frontendNotifyDedupe: { keep: 1 },
    _frontendRouteApprovals: Object.fromEntries(old.map(url => [url, { status: 'approved', url }])),
    frontendPages: { old: { originalUrl: old[0], routes: ['/en/common', '/en/retired-only'] },
      live: { originalUrl: live, routes: ['/en/common'] } },
  });
  try {
    for (const url of old) {
      assert.equal(__testables.isConfiguredFrontendUrl(url), false);
      assert.equal(__testables.isDiscoverableFrontendUrl(url), false);
    }
    assert.equal(__testables.getFrontendMonitorUrls().length, 24);
    assert.ok(__testables.isConfiguredFrontendUrl(live + '/advanced-tools'));
    assert.deepEqual(Object.keys(state.frontendPages), ['live']);
    assert.deepEqual(state._frontendGlobalRoutes, ['/en/common']);
    assert.deepEqual(Object.keys(state._frontendRendered.pages), [live]);
    assert.equal(state._frontendRendered.health.alerted, false);
    assert.deepEqual(Object.keys(state._frontendRenderSchedule.pages), [live]);
    assert.deepEqual(state._frontendNotifyDedupe, { keep: 1 });
  } finally { __testables.setSnapshotForTests({}); }
});

test('固定4Stock覆盖不受历史pending阻止，基础设施路由不被发现', () => {
  const url = 'https://four.meme/zh-TW/4stock';
  __testables.setSnapshotForTests({ _frontendPendingRoutes: { [url]: { status: 'pending', url } } });
  assert.ok(__testables.getFrontendMonitorUrls().includes(url));
  assert.ok(__testables.getFrontendMonitorUrls().includes('https://four.meme/en/4stock'));
  assert.equal(__testables.isDiscoverableFrontendUrl('https://four.meme/zh-TW/cdn-cgi/content'), false);
  assert.equal(__testables.isDiscoverableFrontendUrl('https://four.meme/zh-TW/images/ui-redesign'), false);
  __testables.setSnapshotForTests({});
});
import "./github-monitor.test.mjs";
import "./creator-discovery.test.mjs";
import "./contract-observation.test.mjs";
import "./safe-monitor.test.mjs";
import "./address-monitor.test.mjs";
import "./address-rpc.test.mjs";

test('addresses反复短退避仅记录等待，不进入通用恢复刷卡路径', async () => {
  const previousLog = console.log, logs = [];
  let failing = true;
  console.log = message => logs.push(message);
  try {
    const runner = __testables.createModuleRunner('addresses', async () => {
      if (failing) throw Object.assign(Error('[退避中] 日志节点冷却'), { addressFailureKind: 'cooldown' });
      return true;
    }, 1000, false);
    for (let round = 0; round < 3; round++) {
      failing = true; for (let i = 0; i < 5; i++) await runner.run();
      failing = false; await runner.run();
    }
    assert.equal(logs.filter(l => /等待重试/.test(l)).length, 1);
    assert.doesNotMatch(logs.join('\n'), /模块恢复|退避恢复|中间状态变更可能未被捕获|飞书/);
    assert.equal(runner.intervalMs, 1000);
  } finally { console.log = previousLog; }
});
import assert from "node:assert/strict";

test('地址日志RPC兼容性筛选仅影响新增模块，其他读写路由不变', () => {
  const pools = __testables.CONFIG.rpcPools, previous = pools.logs;
  try {
    pools.logs = ['https://bsc-rpc.publicnode.com', 'https://rpc.48.club'];
    const calls = [{ method: 'eth_getLogs', params: [{}] }];
    assert.deepEqual(__testables.rpcLaneUrls(calls, 'addresses'), ['https://rpc.48.club']);
    assert.deepEqual(__testables.rpcLaneUrls(calls, 'onchain'), pools.logs);
    pools.logs = ['https://bsc-rpc.publicnode.com'];
    assert.throws(() => __testables.rpcLaneUrls(calls, 'addresses'), /钱包topic/);
  } finally { pools.logs = previous; }
});
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createTransactionalOutbox } from '../shared/transactional-outbox.mjs';
import { createActorStateCoordinator } from './actor-state.mjs';

process.env.FOURMEME_MONITOR_TEST = "1";

const { __testables } = await import("./monitor.mjs");

function actorStateFixture(initial, options = {}) {
  let disk = structuredClone(initial), fail = false;
  const store = createTransactionalOutbox({ initial: structuredClone(initial),
    persist: next => { if (fail) throw Error('disk full'); disk = structuredClone(next); },
    deliver: async () => { throw Error('隔离测试禁止发送'); } });
  const coordinator = createActorStateCoordinator({ store,
    ensureLedger: __testables.ensureActorNotificationLedger,
    rememberNotifications: __testables.rememberActorNotifications,
    buildNotification: (actions, realtime) => ({ title: realtime ? 'live' : 'history', hashes: actions.map(a => a.hash) }), ...options });
  return { store, coordinator, disk: () => disk, fail: value => { fail = value; } };
}
const actorInitial = () => ({
  chainActorMonitor: { historyEndBlock: 100, realtime: { lastBlock: 3000, lastBlockHash: 'live', realtimeGaps: [{ from: 101, to: 2000 }] } },
  chainActorHistory: { lastBlock: 100, lastBlockHash: 'history', historyEndBlock: 100 },
  actorNotificationLedger: { entries: {} },
});

test('补扫接管先持久化，慢RPC期间实时持续提交且两通道游标均保留', async () => {
  const f = actorStateFixture(actorInitial());
  const history = await f.coordinator.prepare(false);
  assert.deepEqual(f.disk().chainActorMonitor.realtime.realtimeGaps, []);
  assert.equal(f.disk().chainActorHistory.historyEndBlock, 2000);
  assert.equal(f.disk().chainActorHistory.lastBlockHash, '');
  for (let i = 0; i < 5; i++) {
    const live = await f.coordinator.prepare(true);
    live.snapshot.chainActorMonitor.realtime.lastBlock++;
    await f.coordinator.commit(live);
  }
  history.snapshot.chainActorHistory.lastBlock = 180;
  await f.coordinator.commit(history);
  assert.equal(f.disk().chainActorHistory.lastBlock, 180);
  assert.equal(f.disk().chainActorMonitor.realtime.lastBlock, 3005);
});

test('实时采集中历史接管缺口，实时提交不复活旧缺口并保留新缺口', async () => {
  const f = actorStateFixture(actorInitial());
  const live = await f.coordinator.prepare(true);
  const history = await f.coordinator.prepare(false);
  live.snapshot.chainActorMonitor.realtime.lastBlock = 6000;
  live.addedGaps.push({ from: 3001, to: 5980 });
  history.snapshot.chainActorHistory.lastBlock = 180;
  await Promise.all([f.coordinator.commit(live), f.coordinator.commit(history)]);
  assert.deepEqual(f.disk().chainActorMonitor.realtime.realtimeGaps, [{ from: 3001, to: 5980 }]);
  assert.equal(f.disk().chainActorHistory.lastBlock, 180);
});

test('补扫失败和重启保留已接管区间及未处理队列，不重复接管', async () => {
  const initial = actorInitial();
  initial.chainActorMonitor.realtime.realtimeGaps.push({ from: 2101, to: 2200 });
  const f = actorStateFixture(initial);
  const work = await f.coordinator.prepare(false);
  __testables.deferActorHistory(work.snapshot.chainActorHistory, Object.assign(Error('budget'), { rpcBudget: true }), 1000);
  await f.coordinator.commit(work);
  const restarted = actorStateFixture(f.disk());
  assert.equal(await restarted.coordinator.prepare(false, 2000), null);
  const resumed = await restarted.coordinator.prepare(false, 12000);
  assert.equal(resumed.snapshot.chainActorHistory.lastBlock, 100);
  assert.equal(resumed.snapshot.chainActorHistory.historyEndBlock, 2000);
  assert.deepEqual(resumed.snapshot.chainActorMonitor.realtime.realtimeGaps, [{ from: 2101, to: 2200 }]);
});

test('实时与补扫同时发现同一交易，提交时重新去重且仅入队一次', async () => {
  const initial = actorInitial();
  initial.chainActorHistory.lastBlock = 0;
  const f = actorStateFixture(initial);
  const live = await f.coordinator.prepare(true), history = await f.coordinator.prepare(false);
  const action = { hash: actorHash(1), blockHash: actorHash(10), blockNumber: 10 };
  live.batches.push({ toBlock: 10, actions: [action] });
  history.batches.push({ toBlock: 10, actions: [action] });
  live.snapshot.chainActorMonitor.realtime.lastBlock++;
  history.snapshot.chainActorHistory.lastBlock = 10;
  await Promise.all([f.coordinator.commit(history), f.coordinator.commit(live)]);
  assert.equal(f.disk()._notificationOutbox.length, 1);
  assert.ok(`${action.hash}:${action.blockHash}` in f.disk().actorNotificationLedger.entries);
  assert.equal(f.disk().chainActorMonitor.realtime.lastBlock, 3001);
  assert.equal(f.disk().chainActorHistory.lastBlock, 10);
  const restarted = actorStateFixture(f.disk());
  const again = await restarted.coordinator.prepare(true);
  again.batches.push({ toBlock: 10, actions: [action] });
  await restarted.coordinator.commit(again);
  assert.equal(restarted.disk()._notificationOutbox.length, 1);
  const reorg = await restarted.coordinator.prepare(true);
  reorg.batches.push({ toBlock: 10, actions: [{ ...action, blockHash: actorHash(11) }] });
  await restarted.coordinator.commit(reorg);
  assert.equal(restarted.disk()._notificationOutbox.length, 2);
});

test('写盘失败时游标、去重、通知一起回滚，重试成功且不丢缺口', async () => {
  const f = actorStateFixture(actorInitial());
  const work = await f.coordinator.prepare(false), before = structuredClone(f.disk());
  const action = { hash: actorHash(1), blockHash: actorHash(150), blockNumber: 150 };
  work.snapshot.chainActorHistory.lastBlock = 180;
  work.batches.push({ toBlock: 180, actions: [action] });
  f.fail(true);
  await assert.rejects(f.coordinator.commit(work), /disk full/);
  assert.deepEqual(f.disk(), before);
  assert.equal(f.store.state.chainActorHistory.lastBlock, 100);
  f.fail(false);
  await f.coordinator.commit(work);
  assert.equal(f.disk().chainActorHistory.lastBlock, 180);
  assert.equal(f.disk()._notificationOutbox.length, 1);
});

test('过期扫描结果不能覆盖较新游标，失败提交不阻塞后续提交', async () => {
  const f = actorStateFixture(actorInitial());
  const stale = await f.coordinator.prepare(true), current = await f.coordinator.prepare(true);
  current.snapshot.chainActorMonitor.realtime.lastBlock = 3002;
  await f.coordinator.commit(current);
  stale.snapshot.chainActorMonitor.realtime.lastBlock = 3001;
  await assert.rejects(f.coordinator.commit(stale), /基线已变化/);
  const next = await f.coordinator.prepare(true);
  next.snapshot.chainActorMonitor.realtime.lastBlock = 3003;
  await f.coordinator.commit(next);
  assert.equal(f.disk().chainActorMonitor.realtime.lastBlock, 3003);
});

test('停止期间晚到RPC结果不能修改状态或入队通知', async () => {
  let stopped = false;
  const f = actorStateFixture(actorInitial(), { isStopping: () => stopped });
  const work = await f.coordinator.prepare(true), before = structuredClone(f.disk());
  work.snapshot.chainActorMonitor.realtime.lastBlock++;
  stopped = true;
  await assert.rejects(f.coordinator.commit(work), /正在停止/);
  assert.deepEqual(f.disk(), before);
});

test('缺口接管写盘失败保留原队列；接管后重启从同一区间继续', async () => {
  const initial = actorInitial(), f = actorStateFixture(initial);
  f.fail(true);
  await assert.rejects(f.coordinator.prepare(false), /disk full/);
  assert.deepEqual(f.disk(), initial);
  f.fail(false);
  await f.coordinator.prepare(false);
  const restarted = actorStateFixture(f.disk());
  const work = await restarted.coordinator.prepare(false);
  assert.equal(work.snapshot.chainActorHistory.lastBlock, 100);
  assert.equal(work.snapshot.chainActorHistory.historyEndBlock, 2000);
  assert.deepEqual(work.snapshot.chainActorMonitor.realtime.realtimeGaps, []);
});

const actorHash = n => `0x${n.toString(16).padStart(64, '0')}`;
function actorFixture() {
  const from = `0x${'1'.repeat(40)}`;
  const actor = { address: from, roles: ['creator'], labels: ['OpenFourRegistry'] };
  const context = { actors: new Map([[from, actor]]), contracts: new Map() };
  const tx = { hash: actorHash(1), from, to: null, input: '0x6080806040523461', blockNumber: '0xa', value: '0x0' };
  const block = { hash: actorHash(10), parentHash: actorHash(9), number: '0xa', timestamp: '0x6ac41944', transactions: [tx] };
  const receipt = { transactionHash: tx.hash, blockHash: block.hash, blockNumber: block.number, status: '0x1', contractAddress: `0x${'2'.repeat(40)}`, logs: [] };
  return { context, tx, block, receipt };
}

test('创建者部署使用动作提醒，字节码不作为函数选择器，权限调用仍告警', () => {
  const { context, tx } = actorFixture();
  const deployed = __testables.classifyActorTx(tx, context);
  assert.equal(deployed.risk, 'info');
  assert.equal(deployed.method, '部署新合约');
  assert.equal(deployed.selector, '');
  assert.equal(deployed.safeTarget, '');
  const upgrade = __testables.classifyActorTx({ ...tx, to: `0x${'3'.repeat(40)}`, input: '0x3659cfe6' }, context);
  assert.equal(upgrade.risk, 'high');
  assert.equal(upgrade.isDeployment, false);
  assert.equal(__testables.classifyActorTx({ ...tx, from: `0x${'4'.repeat(40)}` }, context), null);
});

test('创建者卡片明确标注历史与链上北京时间，不把失败交易显示为成功', () => {
  const { context, tx } = actorFixture();
  const action = { ...__testables.classifyActorTx(tx, context), blockTimestamp: Date.parse('2026-10-13T16:03:32Z') / 1000, status: '0x1' };
  const card = __testables.formatActorActions([action], { historical: true });
  assert.match(card, /历史补扫/);
  assert.match(card, /链上时间：2026\/10\/14 00:03:32\.000/);
  assert.match(card, /本次发现时间/);
  assert.doesNotMatch(card, /高风险|函数选择器|0x60808060|\*\*/);
  assert.match(card, /不代表新合约已经纳入 Four.meme/);
  const live = __testables.formatActorActions([{ ...action, status: '0x0' }]);
  assert.match(live, /实时监测/);
  assert.match(live, /执行失败/);
  assert.doesNotMatch(live, /历史补扫/);
});

test('创建者回执必须对应本笔区块，时间直接取已读取区块', async () => {
  const { context, block, receipt } = actorFixture();
  const rpc = async calls => calls[0].method === 'eth_getBlockByNumber' ? [block] : [receipt];
  const actions = await __testables.fetchActorBlockActions(10, 10, context, {}, rpc);
  assert.equal(actions[0].blockTimestamp, Number(block.timestamp));
  assert.equal(actions[0].blockNumber, 10);
  receipt.blockNumber = '0xb';
  await assert.rejects(__testables.fetchActorBlockActions(10, 10, context, {}, rpc), /不一致.*预期区块 10/);
  receipt.blockNumber = '0xa'; receipt.blockHash = actorHash(11);
  await assert.rejects(__testables.fetchActorBlockActions(10, 10, context, {}, rpc), /不一致/);
});

test('创建者两通道迁移及重启共用去重记录，重组新块仍保留提醒', async () => {
  const { context, block, receipt } = actorFixture();
  const target = { chainActorMonitor: { seenTxs: [actorHash(2)], realtime: { seenTxs: [`${actorHash(1)}:${block.hash}`] } }, chainActorHistory: { seenTxs: [actorHash(3)] } };
  let ledger = __testables.ensureActorNotificationLedger(target);
  assert.equal(Object.keys(ledger.entries).length, 3);
  ledger = __testables.ensureActorNotificationLedger(JSON.parse(JSON.stringify(target)));
  let receiptCalls = 0;
  const rpc = async calls => {
    if (calls[0].method === 'eth_getBlockByNumber') return [block];
    receiptCalls++; return [receipt];
  };
  assert.equal((await __testables.fetchActorBlockActions(10, 10, context, { seenTxs: Object.keys(ledger.entries) }, rpc)).length, 0);
  assert.equal(receiptCalls, 0);
  block.hash = actorHash(12); receipt.blockHash = block.hash;
  assert.equal((await __testables.fetchActorBlockActions(10, 10, context, { seenTxs: Object.keys(ledger.entries) }, rpc)).length, 1);
});

test('创建者去重保留尚未补扫的交易，越过两个游标后才清理旧记录', () => {
  const actions = Array.from({ length: 700 }, (_, i) => ({ hash: actorHash(i + 1), blockHash: actorHash(800 + i), blockNumber: i + 1 }));
  const target = { chainActorMonitor: { realtime: { lastBlock: 2000, realtimeGaps: [{ from: 1, to: 1000 }] } }, chainActorHistory: { lastBlock: 2000 } };
  __testables.rememberActorNotifications(target, actions);
  assert.equal(Object.keys(target.actorNotificationLedger.entries).length, 700);
  target.chainActorMonitor.realtime.realtimeGaps = [];
  target.chainActorHistory.lastBlock = 0;
  __testables.rememberActorNotifications(target, []);
  assert.equal(Object.keys(target.actorNotificationLedger.entries).length, 700);
  target.chainActorHistory.lastBlock = 2000;
  __testables.rememberActorNotifications(target, []);
  assert.equal(Object.keys(target.actorNotificationLedger.entries).length, 500);
});

test('创建者并发通道只提交一份通知，失败回滚及重启不会误吞或重发', async () => {
  let disk = { actorNotificationLedger: { entries: {} } };
  const store = createTransactionalOutbox({ initial: disk, persist: state => { disk = structuredClone(state); }, deliver: async () => 'test' });
  const action = { hash: actorHash(1), blockHash: actorHash(10), blockNumber: 10 };
  const key = `${action.hash}:${action.blockHash}`;
  let arrivals = 0, release;
  const gate = new Promise(resolve => { release = resolve; });
  const scan = async (wait = false) => {
    const ledger = __testables.ensureActorNotificationLedger(store.state);
    if (key in ledger.entries) return;
    if (wait) { if (++arrivals === 2) release(); await gate; }
    __testables.rememberActorNotifications(store.state, [action]);
    await store.enqueue({ title: 'actor', content: key });
  };
  await assert.rejects(store.transaction(async () => { await scan(); throw new Error('rollback'); }), /rollback/);
  assert.equal(Object.keys(disk.actorNotificationLedger.entries).length, 0);
  const results = await Promise.allSettled([store.transaction(() => scan(true)), store.transaction(() => scan(true))]);
  assert.equal(results.filter(r => r.status === 'fulfilled').length, 1);
  assert.match(results.find(r => r.status === 'rejected').reason.message, /并发快照字段冲突/);
  await store.transaction(() => scan());
  assert.equal(disk._notificationOutbox.length, 1);
  const restarted = createTransactionalOutbox({ initial: disk, persist: () => {}, deliver: async () => 'test' });
  assert.ok(key in __testables.ensureActorNotificationLedger(restarted.state).entries);
});

test('动态满池金额不触发底池告警，其他参数及新增移除保持检测', () => {
  const previous = { networkCode: 'BSC', symbol: 'USD1', symbolAddress: '0x' + '1'.repeat(40),
    status: 'PUBLISH', totalBAmount: '10013.3', b0Amount: '4000', buyFee: '0.01' };
  const current = { ...previous, totalBAmount: '10013.4' };
  assert.deepEqual(__testables.diffPoolConfigs([previous], [current]), []);
  const mixed = __testables.diffPoolConfigs([previous], [{ ...current, buyFee: '0.02', b0Amount: '5000', status: 'HIDE' }]);
  assert.equal(mixed.length, 1);
  assert.equal(mixed[0].fieldChanges.length, 3);
  assert.ok(mixed[0].fieldChanges.every(line => !line.startsWith('totalBAmount:')));
  assert.equal(__testables.diffPoolConfigs([], [current])[0].type, '新增底池');
  assert.equal(__testables.diffPoolConfigs([previous], [])[0].type, '移除底池');
  assert.equal(current.totalBAmount, '10013.4');
});

test('底池生产入口首报即时，回摆跨重启去重，持续回退确认一次', async () => {
  const { CONFIG, createModuleRunner, runPoolCheck, setSnapshotForTests, loadSnapshot } = __testables;
  const dir = mkdtempSync(join(tmpdir(), 'fourmeme-pool-status-'));
  const originalPath = CONFIG.snapshotFile;
  const asset = { networkCode: 'BSC', symbol: 'GEVB', symbolAddress: '0x' + '2'.repeat(40), buyFee: '0.01' };
  let sample, timestamp;
  const runner = createModuleRunner('pool', () => runPoolCheck({
    fetchConfig: async () => sample, now: () => timestamp, history: () => {},
  }), CONFIG.intervals.pool);
  const scan = async (seconds, status, fields = {}) => {
    timestamp = 1_800_000_000_000 + seconds * 1000;
    sample = [{ ...asset, ...fields, status }];
    await runner.run();
    return loadSnapshot();
  };
  try {
    CONFIG.snapshotFile = join(dir, 'snapshot.json');
    setSnapshotForTests({ poolConfig: [] });
    const added = await scan(0, 'INIT');
    assert.match(added._notificationOutbox[0].payload.content, /新增底池/);
    const launched = await scan(1, 'PUBLISH');
    assert.equal(launched._notificationOutbox.length, 2);
    assert.match(launched._notificationOutbox[1].payload.content, /status.*INIT.*PUBLISH/);
    assert.equal((await scan(2, 'INIT'))._notificationOutbox.length, 2);
    const withFee = await scan(3, 'INIT', { buyFee: '0.02' });
    assert.equal(withFee._notificationOutbox.length, 3);
    assert.match(withFee._notificationOutbox[2].payload.content, /buyFee/);
    assert.doesNotMatch(withFee._notificationOutbox[2].payload.content, /status/);
    assert.equal(withFee.poolConfig[0].status, 'INIT');
    assert.equal(withFee._poolPublishGuards['pool:' + asset.symbolAddress].rollback.samples, 2);
    setSnapshotForTests(withFee);
    assert.equal((await scan(4, 'PUBLISH', { buyFee: '0.02' }))._notificationOutbox.length, 3);
    for (const time of [5, 6, 15, 17, 19, 21, 23]) {
      assert.equal((await scan(time, 'INIT', { buyFee: '0.02' }))._notificationOutbox.length, 3);
    }
    const confirmed = await scan(25, 'INIT', { buyFee: '0.02' });
    assert.equal(confirmed._notificationOutbox.length, 4);
    assert.match(confirmed._notificationOutbox[3].payload.content, /status.*PUBLISH.*INIT/);
    assert.equal((await scan(26, 'INIT', { buyFee: '0.02' }))._notificationOutbox.length, 4);
    assert.equal((await scan(27, 'PUBLISH', { buyFee: '0.02' }))._notificationOutbox.length, 5);
    assert.equal((await scan(58, 'INIT', { buyFee: '0.02' }))._notificationOutbox.length, 6);
  } finally {
    CONFIG.snapshotFile = originalPath;
    setSnapshotForTests({});
    rmSync(dir, { recursive: true, force: true });
  }
});

test('底池缺失中断状态确认，重现沿用原基线且 HIDE 及时推送', () => {
  const asset = { networkCode: 'BSC', symbol: 'SKUUB', symbolAddress: '0x' + '3'.repeat(40) };
  const { diffPoolConfigs } = __testables;
  const state = {};
  const t = 1_800_000_000_000;
  const published = [{ ...asset, status: 'PUBLISH' }];
  const init = [{ ...asset, status: 'INIT' }];
  const hidden = [{ ...asset, status: 'HIDE' }];
  assert.equal(diffPoolConfigs([], published, { state, now: t })[0].type, '新增底池');
  assert.deepEqual(diffPoolConfigs(published, init, { state, now: t + 5000 }), []);
  assert.deepEqual(diffPoolConfigs(init, [], { state, now: t + 6000 }), []);
  assert.equal(state._pendingPoolRemovals[asset.symbolAddress].expireAt, t + 606000);
  assert.deepEqual(diffPoolConfigs([], init, { state, now: t + 14000 }), []);
  assert.equal(state._poolPublishGuards['pool:' + asset.symbolAddress].rollback.samples, 1);
  assert.deepEqual(diffPoolConfigs(init, published, { state, now: t + 15000 }), []);
  assert.deepEqual(diffPoolConfigs(published, hidden, { state, now: t + 16000 })[0].fieldChanges, ['status: "PUBLISH" → "HIDE"']);
  assert.deepEqual(state._pendingPoolRemovals, {});
});

test('API 生产入口仅确认 public/config 列表长度，其他字段和结构即时推送', async () => {
  const { CONFIG, createModuleRunner, runApiCheck, setSnapshotForTests, loadSnapshot } = __testables;
  const dir = mkdtempSync(join(tmpdir(), 'fourmeme-config-count-'));
  const originalPath = CONFIG.snapshotFile;
  const key = 'data[].length';
  let observed, timestamp;
  const runner = createModuleRunner('api', () => runApiCheck({
    fetchData: async () => observed, now: () => timestamp, history: () => {},
  }), CONFIG.intervals.api);
  const scan = async (seconds, count, updated = true) => {
    timestamp = 1_800_000_000_000 + seconds * 1000;
    observed = count === null ? { structures: {}, values: {} } : {
      structures: { public_config: { 'data[]': 'array', ...(updated ? { newFlag: 'boolean' } : {}) } },
      values: { public_config: { [key]: count, fee: updated ? 2 : 1, ...(updated ? { newFlag: false } : {}) } },
    };
    await runner.run();
    return loadSnapshot();
  };
  try {
    CONFIG.snapshotFile = join(dir, 'snapshot.json');
    setSnapshotForTests({ apiStructure: { public_config: { 'data[]': 'array' } }, apiValues: { public_config: { [key]: 164, fee: 1 } } });
    const first = await scan(0, 163);
    assert.equal(first._notificationOutbox.length, 1);
    assert.match(first._notificationOutbox[0].payload.content, /newFlag/);
    assert.match(first._notificationOutbox[0].payload.content, /fee/);
    assert.match(first._notificationOutbox[0].payload.content, /data\[\]\.length: 164/);
    assert.doesNotMatch(first._notificationOutbox[0].payload.content, /data\[\]\.length：/);
    assert.equal(first.apiValues.public_config[key], 164);
    assert.equal((await scan(8, 164))._publicConfigLengthCandidate, undefined);
    assert.equal((await scan(16, 165))._notificationOutbox.length, 1);
    assert.equal((await scan(24, null))._publicConfigLengthCandidate, undefined);
    const candidate = await scan(32, 165);
    setSnapshotForTests(candidate);
    const second = await scan(40, 165);
    assert.equal(second._notificationOutbox.length, 1);
    assert.equal(second._publicConfigLengthCandidate.samples, 2);
    const confirmed = await scan(48, 165);
    assert.equal(confirmed._notificationOutbox.length, 2);
    assert.match(confirmed._notificationOutbox[1].payload.content, /data\[\]\.length.*164.*165/);
    assert.equal(confirmed.apiValues.public_config[key], 165);
    assert.equal(confirmed._publicConfigLengthCandidate, undefined);
  } finally {
    CONFIG.snapshotFile = originalPath;
    setSnapshotForTests({});
    rmSync(dir, { recursive: true, force: true });
  }
});

test('API 可选 filterId 进出前十条样本不会误报，保留最近类型基线', () => {
  const { normalizeApiPayload, extractStructure, stabilizeApiListTypes, diffApiStructures } = __testables;
  for (const endpoint of ['token_search_new', 'token_search_cap', 'token_ranking_cap', 'token_ranking_binance']) {
    const rows = Array.from({ length: 20 }, (_, i) => ({ tokenId: i, name: 'token' }));
    rows[10].filterId = '1778027615733';
    const extract = data => ({ [endpoint]: extractStructure(normalizeApiPayload({ data }, 0, 10), '', endpoint) });
    const absent = extract(rows);
    const present = extract([rows[10], ...rows.slice(0, 10)]);
    assert.equal(absent[endpoint]['data[0].filterId'], undefined);
    assert.equal(present[endpoint]['data[0].filterId'], 'number');
    assert.deepEqual(diffApiStructures(absent, present), []);
    assert.deepEqual(diffApiStructures(present, absent), []);
    const pending = new Map();
    let baseline = absent;
    for (const sample of [present, absent, present, absent]) {
      const next = stabilizeApiListTypes(baseline, sample, pending);
      assert.deepEqual(diffApiStructures(baseline, next), []);
      assert.equal(next[endpoint]['data[0].filterId'], 'number');
      baseline = next;
    }
  }
});

test('API 可选 filterId 类型变化仍需三轮确认，缺失中断确认且不清除基线', () => {
  const { extractStructure, stabilizeApiListTypes, diffApiStructures } = __testables;
  const extract = row => ({ token_search_new: extractStructure({ data: [row] }, '', 'token_search_new') });
  let baseline = extract({ tokenId: 1, filterId: 123 });
  const pending = new Map();
  const changed = extract({ tokenId: 1, filterId: 'unexpected' });
  for (let i = 0; i < 2; i++) baseline = stabilizeApiListTypes(baseline, changed, pending);
  baseline = stabilizeApiListTypes(baseline, extract({ tokenId: 2 }), pending);
  assert.equal(pending.size, 0);
  assert.equal(baseline.token_search_new['data[0].filterId'], 'number');
  for (let i = 0; i < 2; i++) {
    const next = stabilizeApiListTypes(baseline, changed, pending);
    assert.deepEqual(diffApiStructures(baseline, next), []);
    baseline = next;
  }
  const confirmed = stabilizeApiListTypes(baseline, changed, pending);
  assert.deepEqual(diffApiStructures(baseline, confirmed)[0].changed, ['data[0].filterId: number → string']);
});

test('API filterId 降噪不屏蔽其他字段及非代币列表同名字段', () => {
  const { diffApiStructures } = __testables;
  const before = { token_search_new: { 'data[0].tokenId': 'number', 'data[0].filterId': 'number' } };
  const after = { token_search_new: { 'data[0].newFeature': 'boolean' } };
  const changes = diffApiStructures(before, after);
  assert.deepEqual(changes[0].removed, ['data[0].tokenId']);
  assert.deepEqual(changes[0].added, ['data[0].newFeature (boolean)']);
  const config = { public_config: { 'data[0].filterId': 'number' } };
  assert.deepEqual(diffApiStructures(config, { public_config: {} })[0].removed, ['data[0].filterId']);
  assert.deepEqual(diffApiStructures({ public_config: {} }, config)[0].added, ['data[0].filterId (number)']);
});

test('API 混合名称样本与排序变化不会生成新增删除告警', () => {
  const { extractStructure, stabilizeApiListTypes, diffApiStructures } = __testables;
  const extract = rows => ({ token_search_new: extractStructure({data: rows}, '', 'token_search_new') });
  const baseline = extract([{name: 'normal'}]);
  const mixed = extract([{name: []}, {name: 'normal'}]);
  assert.deepEqual(mixed, extract([{name: 'normal'}, {name: []}]));
  const next = stabilizeApiListTypes(baseline, mixed, new Map());
  assert.deepEqual(diffApiStructures(baseline, next), []);
  assert.deepEqual(diffApiStructures(next, baseline), []);
  const legacy = structuredClone(baseline);
  legacy.token_search_new['data[0].name[]'] = 'array';
  assert.deepEqual(diffApiStructures(legacy, baseline), []);
});

test('API 稳定类型变更需三轮确认，失败和混合样本中断确认', () => {
  const { extractStructure, stabilizeApiListTypes, diffApiStructures } = __testables;
  const extract = name => ({ token_search_new: extractStructure({data: [{name}]}, '', 'token_search_new') });
  let baseline = extract('normal');
  const pending = new Map();
  const array = extract([]);
  assert.deepEqual(diffApiStructures(baseline, stabilizeApiListTypes(baseline, array, pending)), []);
  stabilizeApiListTypes(baseline, {}, pending);
  assert.equal(pending.size, 0);
  const mixed = {token_search_new: {'data[0].name': 'array|string'}};
  stabilizeApiListTypes(baseline, array, pending);
  stabilizeApiListTypes(baseline, mixed, pending);
  assert.equal(pending.size, 0);
  for (let i = 0; i < 2; i++) {
    const next = stabilizeApiListTypes(baseline, array, pending);
    assert.deepEqual(diffApiStructures(baseline, next), []);
    baseline = next;
  }
  const confirmed = stabilizeApiListTypes(baseline, array, pending);
  assert.deepEqual(diffApiStructures(baseline, confirmed)[0].changed, ['data[0].name: string → array']);
  assert.deepEqual(diffApiStructures(confirmed, stabilizeApiListTypes(confirmed, array, pending)), []);
});

test('API 真正新增数组字段与非列表类型变更仍立即报告', () => {
  const { stabilizeApiListTypes, diffApiStructures } = __testables;
  const before = {token_search_new: {code: 'number'}, public_config: {flag: 'boolean'}};
  const after = {token_search_new: {code: 'number', 'data[0].features': 'array', 'data[0].features[]': 'array'}, public_config: {flag: 'string'}};
  const changes = diffApiStructures(before, stabilizeApiListTypes(before, after, new Map()));
  assert.deepEqual(changes[0].added, ['data[0].features (array)']);
  assert.deepEqual(changes[1].changed, ['flag: boolean → string']);
});

test('first scan completion does not wait for the queued WSS follow-up scan', async () => {
  let releaseFirst, releaseSecond;
  const firstGate = new Promise(resolve => { releaseFirst = resolve; });
  const secondGate = new Promise(resolve => { releaseSecond = resolve; });
  let count = 0, idle = false;
  const runner = __testables.createModuleRunner('startup-test', async () => {
    if (++count === 1) await firstGate;
    else await secondGate;
  }, 1000);
  const running = runner.run().then(() => { idle = true; });
  await runner.run();
  releaseFirst();
  assert.equal(await runner.firstRun, 'complete');
  assert.equal(idle, false);
  assert.equal(count, 2);
  releaseSecond();
  await running;
});

test('failed first scan settles startup progress without claiming success', async () => {
  const runner = __testables.createModuleRunner('startup-failure', async () => {
    throw new Error('simulated source unavailable');
  }, 1000);
  await runner.run();
  assert.equal(await runner.firstRun, 'failed');
  assert.equal(runner.firstRunStatus, 'failed');
});

test('GitHub 网络错误合并重复日志，冷却与恢复不误标为风控', async () => {
  const previousLog = console.log;
  const logs = [];
  let mode = 'failure';
  console.log = message => logs.push(message);
  try {
    const runner = __testables.createModuleRunner('github', async () => {
      if (mode === 'failure') throw Object.assign(new Error('网络超时'), { code: 'GITHUB_REQUEST_FAILED', kind: 'timeout' });
      if (mode === 'cooldown') throw Object.assign(new Error('[退避中] 网络恢复等待'), { code: 'GITHUB_COOLDOWN' });
      return { checked: mode === 'success' ? 8 : 0, failed: 0 };
    }, 2000, false);
    await runner.run();
    await runner.run();
    mode = 'cooldown';
    for (let index = 0; index < 4; index++) await runner.run();
    mode = 'isolated';
    await runner.run();
    assert.doesNotMatch(logs.join('\n'), /请求恢复/);
    mode = 'success';
    await runner.run();
    assert.equal(runner.intervalMs, 2000);
    assert.equal(logs.filter(message => message.includes('异常：')).length, 1);
    assert.equal(logs.filter(message => message.includes('[退避中]')).length, 1);
    assert.match(logs.join('\n'), /请求恢复.*timeout.*2 次/);
    assert.doesNotMatch(logs.join('\n'), /因风控|全量比对|退避结束/);
  } finally {
    console.log = previousLog;
  }
});

test('production snapshot loading retires GitHub diff work and preserves other queued cards', () => {
  const dir = mkdtempSync(join(tmpdir(), 'fourmeme-github-retirement-'));
  const config = __testables.CONFIG;
  const originalPath = config.snapshotFile;
  const head = { id: 'head', parts: ['sent-part'], cardParts: [{ content: '默认分支变化 / 文件 diff 待补' }, { content: '提交链接' }], payload: { title: 'GitHub 代码更新', content: '默认分支变化 / 文件 diff 待补\n提交链接', github: { kind: 'head' } } };
  const discovery = { id: 'repo', payload: { title: 'GitHub 新增监控仓库', content: '已纳入默认分支与文件 diff 监控' } };
  const frontend = { id: 'frontend', payload: { title: '前端变更', content: '保留差异', diffFilePath: '/old/frontend.diff' } };
  const pendingDetails = [
    { title: 'GitHub 文件 diff：example/repo', github: { kind: 'detail' } },
    { title: 'GitHub 文件 diff 补全受阻' }, { title: 'GitHub 分支更新详情' },
    { title: 'GitHub 详情通道停滞' }, { title: 'GitHub 详情通道恢复' },
    { title: 'GitHub 新提交（3个）', diffFilePath: '/old/github.diff' },
  ];
  const heads = { 'example/repo': { head: 'original', branch: 'main' } };
  const healthy = { heads: { active: false }, discovery: { active: true } };
  try {
    config.snapshotFile = join(dir, 'snapshot.json');
    writeFileSync(config.snapshotFile, JSON.stringify({
      _atomicNotifications: true,
      githubSha: 'original',
      githubMonitor: { repos: heads, jobs: [{ id: '404' }], lastDetailAt: 1, health: { ...healthy, details: { active: true } } },
      moduleErrors: { githubDetails: 'old', safe: 'preserve' },
      _notificationOutbox: [head, ...pendingDetails.map((payload, index) => ({ id: String(index), payload })), frontend, discovery],
    }));
    const state = __testables.loadSnapshot();
    assert.equal(state.githubSha, 'original');
    assert.deepEqual(state.githubMonitor, { repos: heads, health: healthy });
    assert.deepEqual(state.moduleErrors, { safe: 'preserve' });
    assert.deepEqual(state._notificationOutbox.map(item => item.id), ['head', 'frontend', 'repo']);
    const [survivingHead, survivingFrontend, survivingDiscovery] = state._notificationOutbox;
    assert.deepEqual(survivingHead.parts, head.parts);
    assert.deepEqual(survivingHead.cardParts, [{ content: '默认分支变化' }, { content: '提交链接' }]);
    assert.equal(survivingHead.payload.content, '默认分支变化\n提交链接');
    assert.deepEqual(survivingFrontend, frontend);
    assert.equal(survivingDiscovery.payload.content, '已纳入默认分支监控');
  } finally {
    config.snapshotFile = originalPath;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('real module runner atomically persists its state and notification and rolls back failed scans', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'fourmeme-transaction-'));
  const config = __testables.CONFIG;
  const originalPath = config.snapshotFile;
  try {
    config.snapshotFile = join(dir, 'snapshot.json');
    const state = __testables.setSnapshotForTests({ poolConfig: { revision: 1 } });
    await __testables.saveSnapshot();
    const read = () => JSON.parse(readFileSync(config.snapshotFile, 'utf8'));
    const runner = __testables.createModuleRunner('pool', async () => {
      state.poolConfig.revision = 2;
      await __testables.saveSnapshot();
      assert.equal(read().poolConfig.revision, 1);
      await __testables.enqueueNotification({ title: 'pool update', content: 'test', skipAi: true });
    }, 2000);
    await runner.run();
    assert.equal(read().poolConfig.revision, 2);
    assert.equal(read()._notificationOutbox.length, 1);
    assert.equal(read()._atomicNotifications, true);
    await __testables.createModuleRunner('pool', async () => {
      state.poolConfig.revision = 3;
      await __testables.saveSnapshot();
      throw new Error('simulated read failure');
    }, 2000).run();
    assert.equal(read().poolConfig.revision, 2);
    assert.equal(state.poolConfig.revision, 2);
  } finally {
    config.snapshotFile = originalPath;
    __testables.setSnapshotForTests({});
    rmSync(dir, { recursive: true, force: true });
  }
});

test('atomic snapshot migration ignores stale actor checkpoint and rejects corrupt snapshots', () => {
  const dir = mkdtempSync(join(tmpdir(), 'fourmeme-snapshot-'));
  const config = __testables.CONFIG;
  const previous = { snapshotFile: config.snapshotFile, actorStateFile: config.actorStateFile };
  try {
    config.snapshotFile = join(dir, 'snapshot.json');
    config.actorStateFile = join(dir, 'actor-state.json');
    writeFileSync(config.snapshotFile, JSON.stringify({ _atomicNotifications: true, chainActorMonitor: { lastBlock: 200 } }));
    writeFileSync(config.actorStateFile, JSON.stringify({ chainActorMonitor: { lastBlock: 100 } }));
    assert.equal(__testables.loadSnapshot().chainActorMonitor.lastBlock, 200);
    writeFileSync(config.snapshotFile, '{broken');
    assert.throws(() => __testables.loadSnapshot(), /快照读取失败/);
  } finally {
    Object.assign(config, previous);
    rmSync(dir, { recursive: true, force: true });
  }
});

test("missing actor blocks and mixed forks cannot advance a scan", async () => {
  await assert.rejects(__testables.fetchActorBlockActions(1, 1, { actors: new Map() }, { seenTxs: [] }, async () => [null]), /不完整/);
  const hash = `0x${'1'.repeat(64)}`;
  const calls = [1, 2].map(n => ({ params: [`0x${n}`, true] }));
  assert.throws(() => __testables.validateActorBlocks(calls, [
    { number: '0x1', hash, transactions: [] },
    { number: '0x2', hash, parentHash: 'wrong', transactions: [] },
  ]), /分叉/);
  await assert.rejects(__testables.fetchValidatedActorBlocks(
    calls.slice(0, 1), ['0x1111111111111111111111111111111111111111'],
    async (_, __, options) => options.parseResponse({ text: async () => '[{"id":1,"result":null}]' }),
    async () => [null],
  ), /不完整/);
});

test('large actor reads split before transport and validate across batch boundaries', async () => {
  const calls = Array.from({ length: 45 }, (_, i) => ({ method: 'eth_getBlockByNumber', params: ['0x' + (i + 1).toString(16), true] }));
  const sizes = [], hash = n => '0x' + n.toString(16).padStart(64, '0');
  let fork = false;
  const request = async (payload, _, options) => {
    sizes.push(payload.length);
    const data = payload.map(item => { const n = Number(item.params[0]); return { id: item.id, result: { number: item.params[0], hash: hash(n), parentHash: hash(fork && n === 17 ? 0 : n - 1), transactions: [] } }; });
    return options.parseResponse({ text: async () => JSON.stringify(data) });
  };
  assert.equal((await __testables.fetchValidatedActorBlocks(calls, ['actor'], request)).length, 45);
  assert.deepEqual(sizes, [8, 8, 8, 8, 8, 5]); fork = true;
  await assert.rejects(__testables.fetchValidatedActorBlocks(calls, ['actor'], request), /分叉/);
});

test("OpenFour failed count and truncated preset pages never become removals", async () => {
  await assert.rejects(__testables.fetchOpenFourPresetIds(async () => [null]), /数量读取失败/);
  let calls = 0;
  await assert.rejects(__testables.fetchOpenFourPresetIds(async () => ++calls === 1 ? [`0x${'1'.padStart(64, '0')}`] : [null]), /列表读取失败/);
});

test("HTTP timeout includes stalled response body after headers", async () => {
  // Isolate the body deadline from localhost connection startup and CI scheduling.
  const original = globalThis.fetch; let headersSent = false, bodyRead = false;
  globalThis.fetch = async (_url, { signal }) => {
    headersSent = true;
    return { body: true, arrayBuffer: () => {
      bodyRead = true;
      return new Promise((_resolve, reject) => {
        if (signal.aborted) reject(signal.reason);
        else signal.addEventListener('abort', () => reject(signal.reason), { once: true });
      });
    } };
  };
  try {
    await assert.rejects(__testables.fetchWithTimeout('https://body-deadline.test/', {}, 30), /abort/i);
    assert.equal(headersSent, true); assert.equal(bodyRead, true);
  } finally { globalThis.fetch = original; }
});

test("contract code cache preserves fast slot checks and expires for periodic audit", async () => {
  const cache = new Map();
  const calls = [{ method: 'eth_getStorageAt', params: ['0x1'] }, { method: 'eth_getCode', params: ['0x1'] }];
  const batches = [];
  const rpc = async batch => { batches.push(batch.map(c => c.method)); return batch.map(c => c.method === 'eth_getCode' ? '0x6000' : `0x${'0'.repeat(64)}`); };
  await __testables.cachedContractBatch(calls, rpc, cache, 1);
  await __testables.cachedContractBatch(calls, rpc, cache, 2);
  await __testables.cachedContractBatch(calls, rpc, cache, 600_001);
  assert.deepEqual(batches, [['eth_getStorageAt', 'eth_getCode'], ['eth_getStorageAt'], ['eth_getStorageAt', 'eth_getCode']]);
});

test("default fourmeme frontend and api cadences are fast but bounded", () => {
  assert.equal(__testables.CONFIG.intervals.pool, 2_000);
  assert.equal(__testables.CONFIG.intervals.frontend, 7_000);
  assert.equal(__testables.CONFIG.intervals.api, 10_000);
  assert.equal(__testables.CONFIG.intervals.openfourTemplates, 2_000);
  assert.equal(__testables.CONFIG.intervals.contract, 2_000);
  assert.equal(__testables.CONFIG.intervals.onchain, 2_000);
  assert.equal(__testables.CONFIG.actorMonitor.httpFallbackMs, 8_000);
  assert.equal(__testables.CONFIG.openFourRegistryLogMonitor.discoveryDebounceMs, 1_000);
  assert.equal(__testables.CONFIG.jitterMs, 100);
  assert.equal(__testables.CONFIG.apiProbeStaggerMs, 150);
  assert.equal(__testables.CONFIG.hostRequestMinDelayMs, 60);
  assert.equal(__testables.CONFIG.frontendRouteRemovalConfirmRuns, 2);
  assert.deepEqual(__testables.CONFIG.bscRpcUrls, [
    "https://bsc.rpc.blxrbdn.com",
    "https://rpc.48.club",
    "https://bnb-mainnet.g.alchemy.com/public",
    "https://bsc-rpc.publicnode.com",
  ]);
  assert.equal(__testables.nextUA(), __testables.nextUA());
});

test("RPC endpoint pool rotates healthy nodes and favors lower in-flight", () => {
  let now = 100;
  const pool = __testables.createRpcEndpointPool([
    "https://rpc-1.test",
    "https://rpc-2.test",
    "https://rpc-3.test",
  ], { now: () => now++, isBackedOff: () => false });
  const first = pool.acquire();
  const second = pool.acquire();
  assert.equal(first.endpoint.url, "https://rpc-1.test");
  assert.equal(second.endpoint.url, "https://rpc-2.test");
  pool.succeed(first);
  pool.succeed(second);
  assert.equal(pool.acquire().endpoint.url, "https://rpc-3.test");
});

test("RPC endpoint pool prefers shared budget capacity and defers without blaming provider", () => {
  const pool = __testables.createRpcEndpointPool(["https://busy.test", "https://free.test"], { isBackedOff: () => false });
  const lease = pool.acquire(new Set(), { pressure: url => url.includes("busy") ? 2 : 0 });
  assert.equal(lease.endpoint.url, "https://free.test");
  pool.defer(lease);
  assert.equal(pool.snapshot()[1].inFlight, 0);
  assert.equal(pool.snapshot()[1].failureCount, 0);
  assert.equal(pool.snapshot()[1].successCount, 0);
  const remaining = pool.acquire(new Set(), { available: url => url.includes("busy") });
  assert.equal(remaining.endpoint.url, "https://busy.test");
  pool.succeed(remaining);
});

test("contract RPC uses critical reserve while ordinary reads retain normal priority", async () => {
  for (const methods of [["eth_getStorageAt", "eth_getCode"], ["eth_call"], ["eth_getBlockByNumber"]]) {
    const seen = [];
    const pool = __testables.createRpcEndpointPool(["https://busy.test", "https://free.test"], { isBackedOff: () => false });
    const control = {
      pressure: url => url.includes("busy") ? 2 : 0,
      cooldown: () => null,
      failure: () => {},
      withEndpoint: async (url, operation, signal, options) => { seen.push({ url, options }); return operation(); },
    };
    const payload = methods.map((method, id) => ({ jsonrpc: "2.0", id, method, params: [] }));
    await __testables.requestBscRpcPayload(payload, 1000, { pool, control, inflight: new Map(),
      fetchFn: async () => ({ ok: true, json: async () => payload.map(item => ({ id: item.id, result: "0x1" })) }) });
    assert.equal(seen[0].url, "https://free.test");
    assert.equal(seen[0].options.critical, methods[0] === "eth_getStorageAt");
    assert.equal(seen[0].options.cost, methods.length);
  }
});

test("local budget exhaustion switches nodes without marking the provider failed", async () => {
  const pool = __testables.createRpcEndpointPool(["https://busy.test", "https://free.test"], { isBackedOff: () => false });
  const control = { pressure: () => 0, cooldown: () => null, failure: () => {},
    withEndpoint: async (url, operation) => {
      if (url.includes("busy")) throw Object.assign(new Error("budget busy"), { rpcBudget: true });
      return operation();
    } };
  const result = await __testables.requestBscRpcPayload({ method: "eth_getStorageAt", params: [] }, 1000, {
    pool, control, inflight: new Map(), fetchFn: async () => ({ ok: true, json: async () => ({ result: "0x1" }) }),
  });
  assert.equal(result.result, "0x1");
  assert.equal(pool.snapshot()[0].failureCount, 0);
  assert.equal(pool.snapshot()[0].inFlight, 0);
  assert.equal(pool.snapshot()[1].successCount, 1);
});

test("RPC endpoint pool skips a backed-off node", () => {
  const pool = __testables.createRpcEndpointPool([
    "https://limited.test",
    "https://healthy.test",
  ], { isBackedOff: url => url.includes("limited") });
  assert.equal(pool.acquire().endpoint.url, "https://healthy.test");
});

test("RPC request immediately switches nodes after one endpoint is rate limited", async () => {
  const pool = __testables.createRpcEndpointPool([
    "https://limited.test",
    "https://healthy.test",
  ], { isBackedOff: () => false });
  const requestedUrls = [];
  const result = await __testables.requestBscRpcPayload(
    { jsonrpc: "2.0", id: 1, method: "eth_blockNumber", params: [] },
    8_000,
    {
      pool,
      inflight: new Map(),
      fetchFn: async url => {
        requestedUrls.push(url);
        if (url.includes("limited")) throw new Error("HTTP 429 (风控)");
        return { json: async () => ({ jsonrpc: "2.0", id: 1, result: "0x2" }) };
      },
    },
  );
  assert.equal(result.result, "0x2");
  assert.deepEqual(requestedUrls, ["https://limited.test", "https://healthy.test"]);
});

test("identical concurrent RPC payloads share one HTTP request", async () => {
  const pool = __testables.createRpcEndpointPool(["https://rpc.test"], { isBackedOff: () => false });
  const inflight = new Map();
  let requests = 0;
  let resolveRequest;
  const fetchFn = async () => {
    requests++;
    await new Promise(resolve => { resolveRequest = resolve; });
    return { json: async () => ({ jsonrpc: "2.0", id: 1, result: "0x1" }) };
  };
  const payload = { jsonrpc: "2.0", id: 1, method: "eth_blockNumber", params: [] };
  const first = __testables.requestBscRpcPayload(payload, 8_000, { pool, inflight, fetchFn });
  const second = __testables.requestBscRpcPayload(payload, 8_000, { pool, inflight, fetchFn });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(requests, 1);
  resolveRequest();
  assert.deepEqual(await Promise.all([first, second]), [
    { jsonrpc: "2.0", id: 1, result: "0x1" },
    { jsonrpc: "2.0", id: 1, result: "0x1" },
  ]);
  assert.equal(inflight.size, 0);
});

test("RPC request fails fast once every endpoint is backed off", async () => {
  const pool = __testables.createRpcEndpointPool([
    "https://rpc-1.test",
    "https://rpc-2.test",
  ], { isBackedOff: () => true });
  let requests = 0;
  await assert.rejects(
    __testables.requestBscRpcPayload(
      { jsonrpc: "2.0", id: 1, method: "eth_blockNumber", params: [] },
      8_000,
      { pool, inflight: new Map(), fetchFn: async () => { requests++; } },
    ),
    error => error.code === "BSC_RPC_ALL_BACKED_OFF",
  );
  assert.equal(requests, 0);
});

test("batch RPC responses are restored to request id order", () => {
  const calls = [
    { method: "eth_blockNumber", params: [] },
    { method: "eth_getCode", params: ["0x1", "latest"] },
  ];
  assert.deepEqual(__testables.normalizeBscRpcBatchResults(calls, [
    { jsonrpc: "2.0", id: 2, result: "0xcode" },
    { jsonrpc: "2.0", id: 1, result: "0xblock" },
  ]), ["0xblock", "0xcode"]);
});

test("actor raw prefilter does not retry through batch when all RPC nodes back off", async () => {
  const error = new Error("all backed off");
  error.code = "BSC_RPC_ALL_BACKED_OFF";
  let fallbackCalls = 0;
  await assert.rejects(
    __testables.fetchValidatedActorBlocks(
      [{ method: "eth_getBlockByNumber", params: ["latest", true] }],
      ["0x1111111111111111111111111111111111111111"],
      async () => { throw error; },
      async () => { fallbackCalls++; return []; },
    ),
    candidate => candidate === error,
  );
  assert.equal(fallbackCalls, 0);
});

test("contract fingerprints use storage and code without eth_getProof", async () => {
  const address = "0x1111111111111111111111111111111111111111";
  const implementation = "0x2222222222222222222222222222222222222222";
  const slot = `0x${"0".repeat(24)}${implementation.slice(2)}`;
  const batches = [];
  const result = await __testables.fetchContractFingerprintsForTargets([
    { label: "Proxy", addr: address, source: "test", networkCode: "BSC" },
  ], async calls => {
    batches.push(calls);
    assert.equal(calls.some(call => call.method === "eth_getProof"), false);
    if (batches.length === 1) {
      assert.deepEqual(calls.map(call => call.method), ["eth_getStorageAt", "eth_getCode"]);
      return [slot, "0x63a9059cbb00"];
    }
    assert.deepEqual(calls, [{ method: "eth_getCode", params: [implementation, "latest"] }]);
    return ["0x635c60da1b00"];
  });
  assert.equal(batches.length, 2);
  assert.equal(result.Proxy.address, address);
  assert.equal(result.Proxy.implAddress, implementation);
  assert.equal(result.Proxy.codeSize, 6);
  assert.equal(result.Proxy.implCodeSize, 6);
  assert.deepEqual(result.Proxy.selectors, ["0xa9059cbb"]);
  assert.deepEqual(result.Proxy.implSelectors, ["0x5c60da1b"]);
  assert.equal("rpcCodeHash" in result.Proxy, false);
  assert.equal("implRpcCodeHash" in result.Proxy, false);
});

test("contract fingerprint RPC failure cannot become empty bytecode", async () => {
  const zeroSlot = `0x${"0".repeat(64)}`;
  await assert.rejects(
    __testables.fetchContractFingerprintsForTargets([
      { label: "TokenManager", addr: "0x3333333333333333333333333333333333333333", source: "test" },
    ], async calls => {
      assert.deepEqual(calls.map(call => call.method), ["eth_getStorageAt", "eth_getCode"]);
      return [zeroSlot, null];
    }),
    /字节码读取失败，保留上一轮快照/,
  );
});

test("restart card reports process and baseline separately within one card", () => {
  const card = __testables.buildFourmemeRestartCard();
  assert.equal(card.title, "Four.meme 监控已启动");
  assert.match(card.content, /进程已启动/);
  assert.match(card.content, /前端：每 7 秒｜API：每 10 秒/);
  assert.match(card.content, /首轮检查：完成 0\/16/);
  assert.doesNotMatch(card.content, /全部模块首轮检查完成|监控启动中/);
  assert.ok(card.content.length < 460);
});

test("canonicalFrontendUrl normalizes tracking params, hash, query order, and trailing slash", () => {
  assert.equal(
    __testables.canonicalFrontendUrl("https://four.meme/zh-TW/create-token/?b=2&utm_source=x&a=1#top"),
    "https://four.meme/zh-TW/create-token?a=1&b=2",
  );
});

test("configured URL validation is looser than discoverable route validation but honors removal list", () => {
  assert.equal(__testables.isConfiguredFrontendUrl("https://four.meme/zh-TW/custom-campaign"), true);
  assert.equal(__testables.isDiscoverableFrontendUrl("https://four.meme/zh-TW/custom-campaign"), true);
  assert.equal(__testables.isConfiguredFrontendUrl("https://four.meme/en"), true);
  assert.equal(__testables.isConfiguredFrontendUrl("https://four.meme/zh-TW/create-token?entry=X-mode"), false);
  assert.equal(__testables.isDiscoverableFrontendUrl("https://example.org/en/ranking"), false);
});

test("presale detail routes are discoverable from homepage links", () => {
  __testables.setSnapshotForTests({});
  assert.equal(__testables.isDiscoverableFrontendUrl("https://four.meme/en/presale/102364633"), true);
  const signals = __testables.extractRouteSignals(
    `<a href="https://four.meme/en/presale/102364633"></a>`,
    null,
    null,
  );
  assert.deepEqual(signals.routes, ["/en/presale/102364633"]);
  const discovered = __testables.discoverFrontendUrlsFromPages({
    home: { routes: signals.routes },
  }, ["https://four.meme/en"]);
  assert.deepEqual(discovered, ["https://four.meme/en/presale/102364633"]);
});

test("new frontend route notification asks for confirmation before monitoring enrollment", () => {
  const notification = __testables.buildFrontendNewPageNotification({
    originalUrl: "https://four.meme/en/presale/102364633",
    assetFiles: ["/_next/static/a.js"],
    textContent: "Mame Inu Description Rule Details",
    i18nStrings: { a: "b" },
    routes: ["/en/presale/102364633"],
  });
  assert.equal(notification.title, "前端新路由发现：/en/presale/102364633");
  assert.match(notification.content, /尚未加入前端监控池/);
  assert.equal(notification.aiInput, undefined);
  assert.equal(notification.cardOpts, undefined);
  assert.doesNotMatch(notification.content, /卡片下方|加入监控”或“忽略/);
  assert.equal(notification.dedupeKey, "frontend:new-page:https://four.meme/en/presale/102364633");
});

test("pending or ignored frontend routes are not rediscovered until approved", () => {
  const url = "https://four.meme/en/presale/102364633";
  const route = "/en/presale/102364633";
  __testables.setSnapshotForTests({
    _frontendPendingRoutes: { [url]: { url, status: "pending", updatedAt: Date.now() } },
  });
  assert.equal(__testables.getFrontendRouteDecision(url), "pending");
  assert.deepEqual(__testables.discoverFrontendUrlsFromPages({ home: { routes: [route] } }, []), []);

  __testables.setSnapshotForTests({
    _frontendIgnoredRoutes: { [url]: { url, status: "ignored", updatedAt: Date.now() } },
  });
  assert.equal(__testables.getFrontendRouteDecision(url), "ignored");
  assert.deepEqual(__testables.discoverFrontendUrlsFromPages({ home: { routes: [route] } }, []), []);
});

test("approved frontend routes are included in monitor URL pool", () => {
  const url = "https://four.meme/en/presale/102364633";
  __testables.setSnapshotForTests({
    frontendPages: {},
    _frontendRouteApprovals: { [url]: { url, status: "approved", updatedAt: Date.now() } },
  });
  assert.ok(__testables.getFrontendMonitorUrls().includes(url));
});

test("frontend fetch failures are grouped by domain and skip AI", () => {
  const snap = {
    _frontendFailCounts: {
      [__testables.urlToKey("https://four.meme/en/announcement")]: {
        count: 18,
        reason: "backoff",
        message: "[退避中] four.meme，剩余 80s，上次状态: 403",
      },
      [__testables.urlToKey("https://four.meme/en/campaign")]: {
        count: 18,
        reason: "backoff",
        message: "[退避中] four.meme，剩余 80s，上次状态: 403",
      },
    },
  };
  const notifications = __testables.buildFrontendFailureNotifications([
    "https://four.meme/en/announcement",
    "https://four.meme/en/campaign",
  ], snap);
  assert.equal(notifications.length, 1);
  assert.equal(notifications[0].title, "⚠️ 前端抓取受限：four.meme");
  assert.equal(notifications[0].skipAi, true);
  assert.match(notifications[0].content, /影响 2 个页面/);
  assert.match(notifications[0].content, /\/en\/announcement/);
  assert.match(notifications[0].content, /\/en\/campaign/);
});

test('Four.meme 直接投递业务原文，旧待发的 AI 参数不再触发分析', async () => {
  const sent = [];
  const id = await __testables.deliverNotification({ title:'合约升级', content:'原始内容', aiInput:'旧请求', cardOpts:{deliveryId:'stable'} },
    async (...args)=>{ sent.push(args); return 'message'; });
  assert.equal(id,'message'); assert.equal(sent.length,1);
  assert.equal(sent[0][1],'原始内容'); assert.equal(sent[0][5].deliveryId,'stable');
});

test("long Four.meme cards are kept as complete chunks instead of one-card patches", () => {
  assert.equal(__testables.isTooLongForSingleCard("短内容"), false);
  assert.equal(__testables.isTooLongForSingleCard("完整内容".repeat(25_000)), true);
});

test("token list optional sample fields do not trigger API structure noise", () => {
  const oldStruct = {
    token_search_new: {
      code: "number",
      msg: "string",
      data: "array",
      "data[]": "array",
      "data[0].tokenAddress": "string",
      "data[0].symbol": "string",
      "data[0].templateId": "string",
      "data[0].hold": "number",
    },
    token_search_cap: {
      code: "number",
      msg: "string",
      data: "array",
      "data[]": "array",
      "data[0].tokenAddress": "string",
      "data[0].symbol": "string",
      "data[0].taxFee": "number",
      "data[0].feeBurn": "number",
    },
    token_ranking_cap: {
      code: "number",
      msg: "string",
      data: "array",
      "data[]": "array",
      "data[0].tokenAddress": "string",
      "data[0].shortName": "string",
      "data[0].min30Increase": "number",
    },
  };
  const newStruct = {
    token_search_new: {
      code: "number",
      msg: "string",
      data: "array",
      "data[]": "array",
      "data[0].tokenAddress": "string",
      "data[0].symbol": "string",
    },
    token_search_cap: {
      code: "number",
      msg: "string",
      data: "array",
      "data[]": "array",
      "data[0].tokenAddress": "string",
      "data[0].symbol": "string",
    },
    token_ranking_cap: {
      code: "number",
      msg: "string",
      data: "array",
      "data[]": "array",
      "data[0].tokenAddress": "string",
    },
  };

  assert.deepEqual(__testables.diffApiStructures(oldStruct, newStruct), []);

  newStruct.token_search_new["data[0].tokenAddress"] = "number";
  const changes = __testables.diffApiStructures(oldStruct, newStruct);
  assert.equal(changes.length, 1);
  assert.deepEqual(changes[0].changed, ["data[0].tokenAddress: string → number"]);
});

test("extractTextContent ignores script content and handles greater-than in attributes", () => {
  const html = `<main data-x="a > b"><h1>Create Token</h1><script>throw new Error("<bad>")</script><p>Tax Fee</p></main>`;
  assert.equal(__testables.extractTextContent(html), "Create Token Tax Fee");
});

test("extractNextData returns stable objects with sorted hash independent of key order", () => {
  const a = `<script id="__NEXT_DATA__">{"props":{"b":2,"a":1},"page":"/x","query":{"z":1,"a":2}}</script>`;
  const b = `<script id="__NEXT_DATA__">{"query":{"a":2,"z":1},"page":"/x","props":{"a":1,"b":2}}</script>`;
  const nextA = __testables.extractNextData(a);
  const nextB = __testables.extractNextData(b);
  assert.deepEqual(nextA, nextB);
  assert.equal(__testables.stableJsonHash(nextA), __testables.stableJsonHash(nextB));
});

test("extractI18nFromStreamingHtml parses resources with braces inside strings", () => {
  const resources = {
    common: Object.fromEntries(Array.from({ length: 25 }, (_, i) => [`key${i}`, `值 ${i} {keep}`])),
  };
  const payload = [1, `x\\"resources\\":${JSON.stringify(resources)} y`];
  const html = `<script>self.__next_f.push(${JSON.stringify(payload)})</script>`;
  const result = __testables.extractI18nFromStreamingHtml(html);
  assert.ok(result);
  assert.equal(result.i18nStrings["common.key0"], "值 0 {keep}");
});

test("extractI18nFromStreamingHtml does not truncate push payloads containing closing brackets in strings", () => {
  const resources = {
    common: Object.fromEntries(Array.from({ length: 25 }, (_, i) => [`key${i}`, `value ${i} ] keep`]))
  };
  const payload = [1, `x\\"resources\\":${JSON.stringify(resources)} y`];
  const html = `<script>self.__next_f.push(${JSON.stringify(payload)})</script>`;
  const result = __testables.extractI18nFromStreamingHtml(html);
  assert.ok(result);
  assert.equal(result.i18nStrings["common.key0"], "value 0 ] keep");
});

test("extractI18nFromStreamingHtml preserves escaped quotes inside parsed flight resources", () => {
  const resources = {
    common: Object.fromEntries(Array.from({ length: 25 }, (_, i) => [`key${i}`, `value ${i}`])),
    contract: {
      editModal: {
        warning: `The audit status will reset to "Pending".`
      }
    }
  };
  const payload = [1, `x"resources":${JSON.stringify(resources)},"children":"$L20" y`];
  const html = `<script>self.__next_f.push(${JSON.stringify(payload)})</script>`;
  const result = __testables.extractI18nFromStreamingHtml(html);
  assert.ok(result);
  assert.equal(result.i18nStrings["contract.editModal.warning"], `The audit status will reset to "Pending".`);
});

test("extractI18nFromStreamingHtml chooses the largest streaming resources block", () => {
  const small = {
    common: Object.fromEntries(Array.from({ length: 25 }, (_, i) => [`key${i}`, `small ${i}`])),
  };
  const large = {
    common: Object.fromEntries(Array.from({ length: 35 }, (_, i) => [`key${i}`, `large ${i}`])),
    presale: { "Token contract": "代幣合約" },
  };
  const smallPayload = [1, `x"resources":${JSON.stringify(small)} y`];
  const largePayload = [1, `x"resources":${JSON.stringify(large)} y`];
  const html = [
    `<script>self.__next_f.push(${JSON.stringify(smallPayload)})</script>`,
    `<script>self.__next_f.push(${JSON.stringify(largePayload)})</script>`,
  ].join("");
  const result = __testables.extractI18nFromStreamingHtml(html);
  assert.ok(result);
  assert.equal(Object.keys(result.i18nStrings).length, 36);
  assert.equal(result.i18nStrings["presale.Token contract"], "代幣合約");
});

test("unchanged i18n extraction stays quiet after baseline", () => {
  const i18nResult = { i18nHash: "same-hash", i18nStrings: { a: "b" } };
  assert.equal(__testables.shouldLogI18nExtraction(null, i18nResult), true);
  assert.equal(__testables.shouldLogI18nExtraction({ i18nHash: "old-hash" }, i18nResult), true);
  assert.equal(__testables.shouldLogI18nExtraction({ i18nHash: "same-hash" }, i18nResult), false);
});

test("i18n changes are attributed to visible page text only", () => {
  const changes = [
    { type: "added", key: "launch.notEligibleForPresale", value: "You are not eligible for this presale" },
    { type: "added", key: "launch.visible", value: "Visible launch copy" },
    { type: "modified", key: "launch.button", oldValue: "Old Button", newValue: "New Button" },
  ];
  const partitioned = __testables.partitionI18nChangesByPageVisibility(
    changes,
    "Old Button",
    "Create Token Visible launch copy New Button",
  );
  assert.deepEqual(partitioned.visible.map(c => c.key), ["launch.visible", "launch.button"]);
  assert.deepEqual(partitioned.resourceOnly.map(c => c.key), ["launch.notEligibleForPresale"]);
});

test("full frontend diff includes i18n details for pure i18n changes", () => {
  const diffText = __testables.buildFullDiffText(
    "/en/create-token",
    null,
    null,
    null,
    null,
    [],
    null,
    null,
    "https://four.meme/en/create-token",
    [{ type: "added", key: "launch.notEligibleForPresale", value: "You are not eligible for this presale" }],
  );
  assert.match(diffText, /i18n 国际化字符串变更/);
  assert.match(diffText, /launch\.notEligibleForPresale/);
  assert.match(diffText, /You are not eligible for this presale/);
  assert.equal(__testables.hasMeaningfulFrontendDiffBody(diffText), true);
});

test("header-only frontend diff is not considered meaningful", () => {
  const diffText = [
    "============================================================",
    "前端变更详细 Diff — /zh-TW/agentic",
    "时间: 2026/6/22 09:59:54",
    "============================================================",
    "",
    "============================================================",
  ].join("\n");
  assert.equal(__testables.hasMeaningfulFrontendDiffBody(diffText), false);
});

test('同秒同标题的前端差异附件不会互相覆盖', () => {
  const dir = mkdtempSync(join(tmpdir(), 'fourmeme-same-title-diff-'));
  try {
    const en = '新增 3 个独立英文 i18n 键\n'.repeat(8);
    const zh = '新增 7 个独立繁中 i18n 键\n'.repeat(8);
    const name = '前端功能上线确认：common';
    const first = __testables.saveDiffLocally(name, en, dir);
    const second = __testables.saveDiffLocally(name, zh, dir);
    assert.match(first, /_[a-f0-9]{16}\.txt$/);
    assert.notEqual(first, second);
    assert.equal(readFileSync(first, 'utf8'), en);
    assert.equal(readFileSync(second, 'utf8'), zh);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("frontend notification dedupe key ignores full diff timestamps", () => {
  const base = {
    title: "前端 i18n 资源变更（影响 2 页）",
    url: "https://four.meme",
    content: "**类型：全局 i18n 资源变更**\n+ common.presale.Token contract: 代幣合約",
  };
  const first = __testables.frontendNotificationDedupeKey({
    ...base,
    fullDiff: "时间: 2026/6/22 13:00:07\n+ common.presale.Token contract: 代幣合約",
  });
  const second = __testables.frontendNotificationDedupeKey({
    ...base,
    fullDiff: "时间: 2026/6/22 13:00:28\n+ common.presale.Token contract: 代幣合約",
  });
  assert.equal(first, second);
});

test("single-page frontend merged card does not repeat URL in body", () => {
  const card = __testables.buildMergedFrontendAssetNotification({
    pages: [{ label: "/en/announcement", url: "https://four.meme/en/announcement" }],
    items: [{
      pageLabel: "/en/announcement",
      url: "https://four.meme/en/announcement",
      pageContent: "**📝 页面文案变更：**\n\n**新增：**\n- Live feed",
    }],
    assetContent: "",
    fullDiffs: [],
    template: "orange",
    signature: "announcement-copy",
  });

  assert.equal(card.title, "前端变更：/en/announcement");
  assert.equal(card.url, "https://four.meme/en/announcement");
  assert.doesNotMatch(card.content, /URL:/);
  assert.equal((card.content.match(/https:\/\/four\.meme\/en\/announcement/g) || []).length, 0);
  assert.doesNotMatch(card.content, /\/en\/announcement|页面级附加/);
  assert.match(card.content, /Live feed/);
});

test("frontend text change card content is readable without code block scrolling", () => {
  const content = __testables.formatFrontendTextChanges([
    { type: "added", text: "Create Token Loading FOUR MEME Announcement Live feed Disclaimer: Digital assets are highly speculative and involve significant risk of loss." },
    { type: "removed", text: "Create Token Loading FOUR MEME Announcement Latest < header class= max-w-3xl 2026.02.02 FOUR.MEME Tax Mode is Live Learn more 2025.12.09" },
    { type: "modified", oldText: "Latest announcements", newText: "Live feed" },
  ]);

  assert.doesNotMatch(content, /```/);
  assert.match(content, /🟢 新增 1/);
  assert.match(content, /🔴 移除 1/);
  assert.match(content, /原：<font color="red">Latest announcements<\/font>/);
  assert.match(content, /新：<font color="green">Live feed<\/font>/);
  assert.match(content, /<font color="green">Create Token Loading/);
  assert.match(content, /<font color="red">Create Token Loading/);
  assert.match(content, /&lt; header/);
});

test("fourmeme diff cards use inline red-green highlights without scroll blocks", () => {
  const samples = [
    __testables.formatPoolChanges([
      {
        type: "参数变更",
        symbol: "BNB",
        fieldChanges: ['buyFee: "1" → "2"'],
      },
    ]),
    __testables.formatFrontendSignalChanges({
      added: ["文案: Live feed"],
      removed: ["文案: Latest announcements"],
    }),
    __testables.formatI18nChanges([
      { type: "added", key: "announcement.liveFeed", value: "Live feed" },
      { type: "modified", key: "announcement.title", oldValue: "Latest", newValue: "Live" },
      { type: "removed", key: "announcement.old", value: "Old announcement" },
    ]),
    __testables.buildGlobalFrontendRouteNotification({
      added: ["/en/live"],
      removed: ["/en/latest"],
    }).content,
    __testables.formatApiChanges([
      { type: "结构变更", endpoint: "public_config", added: ["data.newField (string)"], removed: ["data.oldField"], changed: ["data.flag: boolean → string"] },
    ], {}),
    __testables.formatApiValueChanges([
      { type: "值变更", endpoint: "public_config", fieldChanges: [
        { action: "added", key: "data.new", value: "yes" },
        { action: "removed", key: "data.old", value: "no" },
        { action: "changed", key: "data.flag", old: false, new: true },
      ] },
    ]),
    __testables.formatOpenFourTemplateChanges({
      added: [{ id: "1", name: "Gift", status: "PUBLISHED", tag: "vault" }],
      statusChanged: [{ item: { id: "2", name: "Agent", status: "PUBLISHED" }, oldStatus: "DRAFT", newStatus: "PUBLISHED" }],
    }),
    __testables.formatContractChanges([
      { type: "合约地址变化", label: "TokenManager", oldAddress: "0xold", address: "0xnew", oldHash: "hashOld", newHash: "hashNew" },
    ]),
    __testables.formatOnchainChanges([
      { type: "Agent NFT 数量变更", old: 1, new: 2 },
      { type: "新增 Agent NFT 合约", addresses: ["0x0000000000000000000000000000000000000001"] },
      { type: "移除 Agent NFT 合约", addresses: ["0x0000000000000000000000000000000000000002"] },
    ]),
  ];

  for (const content of samples) {
    assert.doesNotMatch(content, /```/);
  }
  assert(samples.some(content => content.includes('<font color="green">')));
  assert(samples.some(content => content.includes('<font color="red">')));
});

test("fourmeme cards render complete urls, addresses and transaction hashes", () => {
  const failure = __testables.buildFrontendFailureNotifications([
    "https://four.meme/en/announcement",
  ], {
    _frontendFailCounts: {
      [__testables.urlToKey("https://four.meme/en/announcement")]: {
        count: 3,
        reason: "http_500",
        message: "HTTP 500",
      },
    },
  })[0];
  assert.match(failure.content, /\[https:\/\/four\.meme\/en\/announcement\]\(https:\/\/four\.meme\/en\/announcement\)/);

  const moduleCard = __testables.formatOpenFourNewModules([
    { address: "0x0000000000000000000000000000000000000001", roles: ["swap"], presetIds: ["1"] },
  ], { blockNumber: 123, txHash: "0xabcdef" });
  assert.match(moduleCard, /\[0x0000000000000000000000000000000000000001\]\(https:\/\/bscscan\.com\/address\/0x0000000000000000000000000000000000000001\)/);

  const contractCard = __testables.formatContractChanges([
    {
      type: "合约地址变化",
      label: "TokenManager",
      oldAddress: "0x0000000000000000000000000000000000000001",
      address: "0x0000000000000000000000000000000000000002",
      oldImpl: "0x0000000000000000000000000000000000000003",
      newImpl: "0x0000000000000000000000000000000000000004",
    },
  ]);
  assert.match(contractCard, /\[旧地址\]\(https:\/\/bscscan\.com\/address\/0x0000000000000000000000000000000000000001\)/);
  assert.match(contractCard, /\[新地址\]\(https:\/\/bscscan\.com\/address\/0x0000000000000000000000000000000000000002\)/);

  const actorCard = __testables.formatActorActions([
    {
      risk: "high",
      method: "create",
      blockNumber: 123,
      from: "0x0000000000000000000000000000000000000001",
      to: "0x0000000000000000000000000000000000000002",
      contractAddress: "0x0000000000000000000000000000000000000003",
      status: "0x1",
      reason: "test",
      hash: "0xabc",
    },
  ]);
  assert.match(actorCard, /\[0x0000000000000000000000000000000000000001\]\(https:\/\/bscscan\.com\/address\/0x0000000000000000000000000000000000000001\)/);
  assert.match(actorCard, /\[查看交易 0xabc\]\(https:\/\/bscscan\.com\/tx\/0xabc\)/);
});

test("fourmeme cards keep all readable copy and i18n values without truncation", () => {
  const longOld = `旧文案-${"完整内容".repeat(80)}`;
  const longNew = `新文案-${"完整内容".repeat(80)}`;
  const textChanges = Array.from({ length: 25 }, (_, i) => ({
    type: "modified",
    oldText: `${longOld}-${i}`,
    newText: `${longNew}-${i}`,
  }));
  const textContent = __testables.formatFrontendTextChanges(textChanges);
  assert.match(textContent, new RegExp(`${longOld}-24`));
  assert.match(textContent, new RegExp(`${longNew}-24`));
  assert.doesNotMatch(textContent, /完整内容\.\.\.|完整内容…|见 Diff 详情/);

  const i18nChanges = Array.from({ length: 25 }, (_, i) => ({
    type: "added",
    key: `full.namespace.copy_${i}`,
    value: `${longNew}-${i}`,
  }));
  const i18nContent = __testables.formatI18nChanges(i18nChanges);
  assert.match(i18nContent, /full\.namespace\.copy_24/);
  assert.match(i18nContent, new RegExp(`${longNew}-24`));
  assert.doesNotMatch(i18nContent, /还有 \d+ 条|完整内容…/);
});

test("openfour presetIds monitor reports on-chain registrations directly", () => {
  const diff = __testables.diffOpenFourPresetIds(
    { presetIds: ["1778027615725"] },
    { presetIds: ["1778027615725", "1778027615730"] }
  );
  assert.deepEqual(diff.added, ["1778027615730"]);
  assert.deepEqual(diff.removed, []);

  const content = __testables.formatOpenFourPresetIdChanges(diff, {
    presetIds: ["1778027615725", "1778027615730"],
    blockNumber: 123,
    txHash: "0xabc",
  });
  assert.match(content, /新增 presetIds/);
  assert.match(content, /presetId/);
  assert.match(content, /1778027615730/);
  assert.doesNotMatch(content, /未识别 schema/);
  assert.doesNotMatch(content, /OpenFourTools/);
});

test("openfour new module card includes current presetIds", () => {
  const content = __testables.formatOpenFourNewModules([
    { address: "0x0000000000000000000000000000000000000001", roles: ["swap"], presetIds: ["1778027615730"] },
  ], {
    presetIds: ["1778027615725", "1778027615730"],
  });
  assert.match(content, /本轮链上 presetIds：1778027615725 \/ 1778027615730/);
  assert.match(content, /presetIds/);
  assert.match(content, /1778027615730/);
  assert.doesNotMatch(content, /unknown/);
});

test("small i18n remove-only changes require consecutive confirmation", () => {
  const oldStrings = Object.fromEntries(Array.from({ length: 1102 }, (_, i) => [`k${i}`, `v${i}`]));
  const newStrings = { ...oldStrings };
  delete newStrings.k1;
  const changes = __testables.diffI18nStrings(oldStrings, newStrings);
  const state = {};
  assert.deepEqual(__testables.i18nChangeTypeCounts(changes), { added: 0, modified: 0, removed: 1 });
  assert.equal(__testables.shouldConfirmI18nRemoval(state, "page", changes, oldStrings, newStrings), false);
  assert.equal(__testables.shouldConfirmI18nRemoval(state, "page", changes, oldStrings, newStrings), false);
  assert.equal(__testables.shouldConfirmI18nRemoval(state, "page", changes, oldStrings, newStrings), true);
});

test("failed discovered frontend URLs are suppressed during cooldown", () => {
  const route = `/codex-suppressed-${Date.now()}`;
  const url = `https://four.meme/zh-TW${route}`;
  assert.equal(__testables.recordFailedDiscoveredFrontendUrls([url], [{ url, reason: "http_404", message: "HTTP 404 Not Found", status: 404 }]), true);
  assert.equal(__testables.isSuppressedDiscoveredFrontendUrl(url), true);
  const discovered = __testables.discoverFrontendUrlsFromPages({
    page: { routes: [route] }
  }, []);
  assert.deepEqual(discovered, []);
});

test("failed discovered frontend URL state wins over older discovery history", () => {
  const url = `https://four.meme/zh-TW/codex-stale-history-${Date.now()}`;
  const target = {
    [url]: { url, firstSeenAt: 1000, lastSeenAt: 1000 },
  };
  const source = {
    [url]: { url, firstSeenAt: 1000, lastSeenAt: 2000, failedDiscoveryAt: 5000, lastFailureStatus: 404 },
  };
  assert.equal(__testables.mergeRouteDecisionMap(target, source), true);
  assert.equal(target[url].failedDiscoveryAt, 5000);
  assert.equal(target[url].lastFailureStatus, 404);
});

test("unchanged frontend route state is not reported as a merged change", () => {
  const url = `https://four.meme/zh-TW/codex-unchanged-route-${Date.now()}`;
  const target = {
    [url]: { url, firstSeenAt: 1000, lastSeenAt: 2000, failedDiscoveryAt: 5000, lastFailureStatus: 404 },
  };
  const before = structuredClone(target);
  const source = {
    [url]: { ...target[url] },
  };
  assert.equal(__testables.mergeRouteDecisionMap(target, source), false);
  assert.deepEqual(target, before);
});

test("全站路由忽略单轮 SSR 引用缺失", () => {
  const old = { page: { routes: ["/zh-TW/create-token", "/zh-TW/advanced"] } };
  const diff = __testables.reconcileGlobalFrontendRoutes({}, old, { page: { routes: ["/zh-TW/create-token"] } });
  assert.deepEqual(diff.added, []);
  assert.deepEqual(diff.removed, []);
});

test("global route inventory ignores per-page deployment skew and confirms real removals", () => {
  const route = "/v1/public/token/search";
  const oldPages = {
    a: { originalUrl: "https://four.meme/en/create-token", routes: [route] },
    b: { originalUrl: "https://four.meme/en/advanced", routes: [route] },
  };
  const state = {
    _frontendGlobalRoutes: [route],
    _frontendGlobalRoutePendingRemovals: {},
  };

  const partial = __testables.reconcileGlobalFrontendRoutes(state, oldPages, {
    a: { originalUrl: "https://four.meme/en/create-token", routes: [] },
    b: oldPages.b,
  });
  assert.deepEqual(partial.added, []);
  assert.deepEqual(partial.removed, []);
  assert.deepEqual(state._frontendGlobalRoutePendingRemovals, {});

  const absentPages = {
    a: { originalUrl: "https://four.meme/en/create-token", routes: [] },
    b: { originalUrl: "https://four.meme/en/advanced", routes: [] },
  };
  const firstMissing = __testables.reconcileGlobalFrontendRoutes(state, oldPages, absentPages);
  assert.deepEqual(firstMissing.removed, []);
  assert.equal(state._frontendGlobalRoutePendingRemovals[route].count, 1);

  const confirmed = __testables.reconcileGlobalFrontendRoutes(state, absentPages, absentPages);
  assert.deepEqual(confirmed.removed, [route]);
  assert.deepEqual(state._frontendGlobalRoutes, []);
  assert.deepEqual(confirmed.removedPages.map(page => page.label), ["/en/create-token", "/en/advanced"]);
});

test("global route additions notify immediately and use evidence-safe copy without AI", () => {
  const route = "/v1/public/token/search";
  const state = { _frontendGlobalRoutes: [], _frontendGlobalRoutePendingRemovals: {} };
  const change = __testables.reconcileGlobalFrontendRoutes(state, {}, {
    page: { originalUrl: "https://four.meme/en/create-token", routes: [route] },
  });
  assert.deepEqual(change.added, [route]);
  const notification = __testables.buildGlobalFrontendRouteNotification(change);
  assert.equal(notification.skipAi, true);
  assert.match(notification.content, /API 引用新增：\/v1\/public\/token\/search/);
  assert.match(notification.content, /不代表对应功能或 API 已下线/);
  assert.doesNotMatch(notification.content, /功能失效|接口下线/);
});

test("extractRouteSignals separates frontend pages from API endpoints", () => {
  const signals = __testables.extractRouteSignals(
    `<a href="/zh-TW/create-token">Create</a>`,
    { "chunk.js": { strings: ["/meme-api/v1/public/config", "/zh-TW/advanced"] } },
    null,
  );
  assert.deepEqual(signals.routes, ["/zh-TW/advanced", "/zh-TW/create-token"]);
  assert.deepEqual(signals.endpoints, ["/meme-api/v1/public/config"]);
});

test("extractRouteSignals filters resource links and placeholder dynamic routes", () => {
  const signals = __testables.extractRouteSignals(
    `<link rel="preload" href="/_next/static/chunks/app.js">
     <a href="/zh-TW/null">bad null</a>
     <a href="/zh-TW/token/undefined">bad token</a>
     <a href="/zh-TW/contract/1778027615723">dynamic contract</a>
     <a href="/zh-TW/contract/create">create contract</a>`,
    null,
    null,
  );
  assert.deepEqual(signals.routes, ["/zh-TW/contract/create"]);
});

test("classifyFetchFailure distinguishes backoff and rate limits", () => {
  assert.equal(__testables.classifyFetchFailure(new Error("[退避中] four.meme")), "backoff");
  assert.equal(__testables.classifyFetchFailure(new Error("HTTP 429 (风控)")), "rate_limited");
});

test('前端冷却跳过不累计请求失败，同次故障持久化合并，持续成功才恢复', () => {
  const t = __testables, url = 'https://four.meme/en/create-token', key = t.urlToKey(url);
  let s = {};
  const failed = [{ url, reason: 'backoff', message: '[退避中] pages' }];
  t.updateFrontendFetchHealth(s, failed, {}, 1000);
  t.updateFrontendFetchHealth(s, failed, {}, 31000);
  assert.equal(s._frontendFailCounts[key].count, 0);
  assert.equal(s._frontendFailCounts[key].skipped, 2);
  assert.equal(t.buildFrontendFailureNotifications([url], s, 31000).length, 1);
  s = JSON.parse(JSON.stringify(s));
  t.updateFrontendFetchHealth(s, [{ url, reason: 'rate_limited', message: 'HTTP 403' }], {}, 35000);
  assert.equal(s._frontendFailCounts[key].count, 1);
  assert.deepEqual(t.buildFrontendFailureNotifications([url], s, 35000), []);
  const pages = { [key]: { originalUrl: url } };
  t.updateFrontendFetchHealth(s, [], pages, 40000);
  assert.deepEqual(t.buildFrontendFailureNotifications([], s, 99999), []);
  t.updateFrontendFetchHealth(s, failed, {}, 99999);
  t.updateFrontendFetchHealth(s, [], pages, 100000);
  assert.deepEqual(t.buildFrontendFailureNotifications([], s, 100001), []);
  t.updateFrontendFetchHealth(s, [], pages, 160000);
  assert.match(t.buildFrontendFailureNotifications([], s, 160000)[0].title, /恢复/);
  assert.deepEqual(t.buildFrontendFailureNotifications([], s, 160001), []);
});

test('host limiter bounds active requests while preserving queued work', async () => {
  const limiter = __testables.createHostLimiter({ maxConcurrent: 2 });
  let active = 0, peak = 0, calls = 0;
  await Promise.all(Array.from({ length: 12 }, () => limiter.schedule('https://four.meme/test', async () => {
    active++; peak = Math.max(peak, active); calls++;
    await new Promise(resolve => setTimeout(resolve, 2)); active--;
  })));
  assert.equal(peak, 2); assert.equal(calls, 12);
});

test('HTTP wrapper preserves 304 and separates denied API from page requests', async () => {
  const originalFetch = globalThis.fetch;
  const seen = [];
  globalThis.fetch = async url => {
    seen.push(url);
    return url.includes('/meme-api/') ? new Response('Forbidden', { status: 403 }) : new Response(null, { status: 304 });
  };
  try {
    const api = 'https://wrapper-test.four.meme/meme-api/config';
    await assert.rejects(__testables.fetchWithTimeout(api, {}, 1000), /HTTP 403/);
    await assert.rejects(__testables.fetchWithTimeout(api, {}, 1000), /退避中/);
    const page = await __testables.fetchWithTimeout('https://wrapper-test.four.meme/en', {}, 1000);
    assert.equal(page.status, 304);
    assert.equal(seen.length, 2);
  } finally { globalThis.fetch = originalFetch; }
});

test("transient fetch failures expose their network cause", () => {
  const err = new TypeError("fetch failed", {
    cause: Object.assign(new Error("Connect Timeout Error"), {
      code: "UND_ERR_CONNECT_TIMEOUT",
      address: "140.82.112.6",
      port: 443,
    }),
  });
  assert.equal(__testables.isTransientNetworkError(err), true);
  assert.match(__testables.formatNetworkError(err), /UND_ERR_CONNECT_TIMEOUT/);
  assert.match(__testables.formatNetworkError(err), /140\.82\.112\.6:443/);
  assert.match(__testables.formatNetworkError(err), /Connect Timeout Error/);
});

test("fetchSafe retries transient network errors and returns the recovered response", async () => {
  let attempts = 0;
  const delays = [];
  const response = { ok: true, status: 200 };
  const result = await __testables.fetchSafe(
    "https://api.github.com/repos/four-meme-community/four-meme-ai/commits",
    {},
    1_000,
    async () => {
      attempts++;
      if (attempts < 3) {
        throw new TypeError("fetch failed", {
          cause: Object.assign(new Error("socket disconnected"), { code: "ECONNRESET" }),
        });
      }
      return response;
    },
    async delayMs => { delays.push(delayMs); },
  );
  assert.equal(result, response);
  assert.equal(attempts, 3);
  assert.deepEqual(delays, [1_000, 2_000]);
});

test("frontend asset refresh reuses 45 unchanged resources and downloads only 2 new resources", () => {
  const current = new Map();
  const oldContents = {};
  for (let i = 0; i < 47; i++) {
    const key = `chunk-${i}.js`;
    const url = `https://four.meme/_next/${key}`;
    current.set(key, url);
    if (i < 45) oldContents[key] = { url, contentHash: `old-${i}`, size: 10, strings: [], ext: "js" };
  }
  const plan = __testables.planFrontendAssetRefresh(current, { assetContents: oldContents });
  assert.equal(Object.keys(plan.reusable).length, 45);
  assert.deepEqual([...plan.downloads.keys()], ["chunk-45.js", "chunk-46.js"]);
  const complete = {
    ...plan.reusable,
    "chunk-45.js": { url: current.get("chunk-45.js") },
    "chunk-46.js": { url: current.get("chunk-46.js") },
  };
  assert.equal(__testables.isAssetDownloadComplete(current, complete), true);
});

test("current Turbopack HTML keeps the real dpl asset URL while using the path as identity", () => {
  const html = `<!doctype html><html><head>
    <link rel="stylesheet" href="/_next/static/chunks/layout.css?dpl=1019">
    <script src="/_next/static/chunks/turbopack-runtime.js?dpl=1019"></script>
  </head><body><script>self.__next_f.push([1,"route"])</script></body></html>`;
  const features = __testables.extractPageFeatures(html, "https://four.meme/en/advanced");
  assert.deepEqual(features.assetFiles, [
    "/_next/static/chunks/layout.css",
    "/_next/static/chunks/turbopack-runtime.js",
  ]);
  assert.equal(
    features.assetUrlMap.get("/_next/static/chunks/turbopack-runtime.js"),
    "https://four.meme/_next/static/chunks/turbopack-runtime.js?dpl=1019",
  );
});

test("static asset headers match browser subresource semantics", () => {
  const userAgent = "Mozilla/5.0 Chrome/150.0.0.0 Safari/537.36";
  const scriptHeaders = __testables.staticAssetHeaders(
    "https://four.meme/_next/static/chunks/app.js?dpl=1019",
    "https://four.meme/en/advanced",
    userAgent,
  );
  assert.equal(scriptHeaders["User-Agent"], userAgent);
  assert.equal(scriptHeaders.Referer, "https://four.meme/en/advanced");
  assert.equal(scriptHeaders["Sec-Fetch-Dest"], "script");
  assert.equal(scriptHeaders["Sec-Fetch-Mode"], "no-cors");
  assert.equal(scriptHeaders["Sec-Fetch-Site"], "same-origin");
  assert.equal("Sec-Fetch-User" in scriptHeaders, false);
  assert.equal("Upgrade-Insecure-Requests" in scriptHeaders, false);
  assert.equal(
    __testables.staticAssetHeaders("https://four.meme/_next/static/chunks/app.css")["Sec-Fetch-Dest"],
    "style",
  );
});

test("dpl-only URL changes migrate cached assets without downloading all chunks again", () => {
  const key = "/_next/static/chunks/app.js";
  const oldUrl = `https://four.meme${key}?dpl=1018`;
  const newUrl = `https://four.meme${key}?dpl=1019`;
  const oldFeatures = {
    assetHash: "same-paths",
    assetContents: { [key]: { url: oldUrl, contentHash: "old", size: 10, strings: [], ext: "js" } },
  };
  const features = { assetHash: "same-paths", assetUrlMap: new Map([[key, newUrl]]) };
  assert.equal(__testables.shouldReuseFrontendAssetContents("https://four.meme/en/advanced", oldFeatures, features), false);
  const plan = __testables.planFrontendAssetRefresh(features.assetUrlMap, oldFeatures, {
    referer: "https://four.meme/en/advanced",
    userAgent: "Chrome/150",
  });
  assert.equal(plan.downloads.size, 0);
  assert.equal(plan.reusable[key].url, newUrl);
  assert.equal(__testables.isAssetDownloadComplete(features.assetUrlMap, plan.reusable), true);
});

test("a changed chunk path is downloaded with the current page request context", () => {
  const oldKey = "/_next/static/chunks/app-old.js";
  const newKey = "/_next/static/chunks/app-new.js";
  const current = new Map([[newKey, `https://four.meme${newKey}?dpl=1019`]]);
  const plan = __testables.planFrontendAssetRefresh(current, {
    assetContents: {
      [oldKey]: { url: `https://four.meme${oldKey}?dpl=1018`, contentHash: "old" },
    },
  }, {
    referer: "https://four.meme/en/advanced",
    userAgent: "Chrome/150",
  });
  assert.deepEqual([...plan.downloads.keys()], [newKey]);
  assert.equal(plan.downloads.get(newKey).referer, "https://four.meme/en/advanced");
});

test("failed new frontend asset remains pending and only the failed item is retried next round", async () => {
  __testables.resetFrontendAssetRetriesForTests();
  const current = new Map();
  const oldContents = {};
  for (let i = 0; i < 47; i++) {
    const key = `chunk-${i}.js`;
    const url = `https://four.meme/_next/${key}`;
    current.set(key, url);
    if (i < 45) oldContents[key] = { url, contentHash: `old-${i}`, size: 10, strings: [], ext: "js" };
  }
  const firstPlan = __testables.planFrontendAssetRefresh(current, { assetContents: oldContents });
  const first = await __testables.downloadAssetContents(firstPlan.downloads, null, {
    diagnostics: true,
    fetchFn: async url => url.endsWith("chunk-46.js")
      ? { ok: false, status: 403, headers: { get: () => null }, text: async () => "" }
      : { ok: true, status: 200, headers: { get: () => null }, text: async () => "fresh chunk" },
  });
  assert.deepEqual(Object.keys(first.contents), ["chunk-45.js"]);
  assert.equal(first.failures[0].reason, "HTTP 403");
  assert.ok(__testables.currentFrontendAssetRetry(current.get("chunk-46.js")));
  __testables.clearFrontendAssetFailure(current.get("chunk-46.js"));

  const secondPlan = __testables.planFrontendAssetRefresh(current, {
    assetContents: oldContents,
    assetDownloadPending: first.contents,
  });
  assert.deepEqual([...secondPlan.downloads.keys()], ["chunk-46.js"]);
  const second = await __testables.downloadAssetContents(secondPlan.downloads, null, {
    diagnostics: true,
    fetchFn: async () => ({ ok: true, status: 200, headers: { get: () => null }, text: async () => "recovered chunk" }),
  });
  const merged = { ...secondPlan.reusable, ...second.contents };
  assert.equal(second.failures.length, 0);
  assert.equal(Object.keys(merged).length, 47);
  assert.equal(__testables.isAssetDownloadComplete(current, merged), true);
});

test("frontend asset retry state backs off across rounds and clears immediately after recovery", async () => {
  __testables.resetFrontendAssetRetriesForTests();
  const key = "/_next/static/chunks/new.js";
  const url = `https://four.meme${key}?dpl=1019`;
  const failedAt = Date.now();
  const state = __testables.recordFrontendAssetFailure(url, {
    filename: key,
    reason: "网络错误",
    message: "ECONNRESET",
    referer: "https://four.meme/en/advanced",
  }, failedAt);
  assert.equal(state.failCount, 1);
  assert.equal(state.nextRetryAt, failedAt + 30_000);
  assert.match(__testables.currentFrontendAssetRetry(url, failedAt + 1).message, /ECONNRESET/);
  assert.equal(__testables.currentFrontendAssetRetry(url, failedAt + 30_000), null);
  __testables.clearFrontendAssetFailure(url);
  __testables.recordFrontendAssetFailure(url, {
    filename: key,
    reason: "网络错误",
    message: "ECONNRESET",
  }, Date.now() - 30_001);

  const result = await __testables.downloadAssetContents(new Map([[key, {
    url,
    referer: "https://four.meme/en/advanced",
  }]]), null, {
    diagnostics: true,
    fetchFn: async () => ({
      ok: true,
      status: 200,
      headers: { get: () => null },
      text: async () => "recovered chunk",
    }),
  });
  assert.equal(result.failures.length, 0);
  assert.equal(__testables.currentFrontendAssetRetry(url), null);
});

test("downloaded frontend chunks with readable strings are parsed without a local analysis failure", async () => {
  __testables.resetFrontendAssetRetriesForTests();
  const key = "/_next/static/chunks/readable.js";
  const url = `https://four.meme${key}?dpl=1019`;
  const result = await __testables.downloadAssetContents(new Map([[key, { url }]]), null, {
    diagnostics: true,
    fetchFn: async () => ({
      ok: true,
      status: 200,
      headers: { get: () => null },
      text: async () => `"Create Token";"Enable Tax";"Launch your token now"`,
    }),
  });
  assert.equal(result.failures.length, 0);
  assert.deepEqual(result.contents[key].strings, ["Create Token", "Enable Tax", "Launch your token now"]);
});

test("frontend pages share one asset backoff and do not repeat a blocked request", async () => {
  __testables.resetFrontendAssetRetriesForTests();
  const key = "/_next/static/chunks/shared.js";
  const url = `https://four.meme${key}?dpl=1019`;
  __testables.recordFrontendAssetFailure(url, {
    filename: key,
    reason: "网络错误",
    message: "ETIMEDOUT",
  });
  const sharedCache = new Map();
  let requests = 0;
  const fetchFn = async () => {
    requests++;
    throw new Error("should not run during backoff");
  };
  const first = await __testables.downloadAssetContents(new Map([[key, { url, referer: "https://four.meme/en/advanced" }]]), sharedCache, { diagnostics: true, fetchFn });
  const second = await __testables.downloadAssetContents(new Map([[key, { url, referer: "https://four.meme/zh-TW/advanced" }]]), sharedCache, { diagnostics: true, fetchFn });
  assert.equal(requests, 0);
  assert.equal(first.failures[0].reason, "退避");
  assert.equal(second.failures[0].reason, "退避");
  assert.match(second.failures[0].message, /ETIMEDOUT/);
});

test("static asset HTTP failures do not enter the page and API domain backoff path", async () => {
  let requests = 0;
  const response = await __testables.fetchStaticAssetSafe(
    "https://four.meme/_next/static/chunk.js",
    {},
    1_000,
    async () => {
      requests++;
      return { ok: false, status: 403, text: async () => "Forbidden" };
    },
    async () => {},
  );
  assert.equal(response.status, 403);
  assert.equal(requests, 1);
});

test("frontend asset failure logs are aggregated and rate limited for 10 minutes", () => {
  __testables.resetFrontendAssetWarningsForTests();
  const lines = [];
  const details = {
    requested: 2,
    expected: 47,
    available: 45,
    failures: [
      { reason: "HTTP 403" },
      { reason: "HTTP 403" },
    ],
  };
  assert.equal(__testables.logFrontendAssetWarning("https://four.meme/en/advanced", details, 1_000, line => lines.push(line)), true);
  assert.equal(__testables.logFrontendAssetWarning("https://four.meme/en/advanced", details, 2_000, line => lines.push(line)), false);
  assert.equal(lines.length, 1);
  assert.match(lines[0], /新资源下载未完成 0\/2/);
  assert.match(lines[0], /HTTP 403 2 个/);
  assert.match(lines[0], /首项/);
  assert.equal(__testables.logFrontendAssetWarning("https://four.meme/en/advanced", details, 601_001, line => lines.push(line)), true);
  assert.equal(lines.length, 2);
});

test("unchanged create-token assets reuse previous asset contents", () => {
  const url = "https://four.meme/_next/main.js?dpl=1019";
  const oldFeatures = {
    assetHash: "same-assets",
    assetContents: {
      "main.js": { url, contentHash: "old", size: 100, strings: ["Create Token", "buyFee"], ext: "js" },
    },
  };
  const features = { assetHash: "same-assets", assetUrlMap: new Map([["main.js", url]]) };
  assert.equal(
    __testables.shouldReuseFrontendAssetContents("https://four.meme/en/create-token", oldFeatures, features),
    true,
  );
});

test("frontend asset store stores shared asset summaries once", () => {
  const store = {};
  const first = {
    "a.js": { url: "https://four.meme/_next/a.js", contentHash: "h1", size: 10, strings: ["Create"], ext: "js" },
    "b.js": { url: "https://four.meme/_next/b.js", contentHash: "h2", size: 20, strings: ["Launch"], ext: "js" },
  };
  const second = {
    "a.js": { url: "https://four.meme/_next/a.js", contentHash: "h1", size: 10, strings: ["Create"], ext: "js" },
  };
  const firstRefs = __testables.compactFrontendAssetContents(first, store);
  const secondRefs = __testables.compactFrontendAssetContents(second, store);
  assert.deepEqual(firstRefs, { "a.js": "h1", "b.js": "h2" });
  assert.deepEqual(secondRefs, { "a.js": "h1" });
  assert.deepEqual(Object.keys(store).sort(), ["h1", "h2"]);
  assert.deepEqual(__testables.hydrateFrontendAssetContents(secondRefs, store), {
    "a.js": { contentHash: "h1", size: 10, strings: ["Create"], ext: "js", url: "https://four.meme/_next/a.js" },
  });
});

test("global i18n resource watch notifies resource once and confirmation once", () => {
  const state = {};
  const group = {
    signature: "sig-community",
    changes: [
      { type: "added", key: "community.topMembers", value: "Top members" },
      { type: "added", key: "community.shareCommunity", value: "Share Community" },
    ],
    pages: [
      { key: "https://four.meme/en/create-token", label: "/en/create-token", url: "https://four.meme/en/create-token" },
    ],
  };

  const first = __testables.registerGlobalI18nResourceWatch(state, group);
  assert.equal(first.isNew, true);
  assert.equal(first.item.primaryNamespace, "community");
  const resourceNotice = __testables.buildGlobalI18nResourceNotification(first.item);
  assert.equal(resourceNotice.dedupeKey, "frontend:i18n-resource:sig-community");
  assert.match(resourceNotice.content, /上线确认队列/);

  const second = __testables.registerGlobalI18nResourceWatch(state, group);
  assert.equal(second.isNew, false);

  const pending = __testables.confirmGlobalI18nResourceWatches(state, {
    create: {
      originalUrl: "https://four.meme/en/create-token",
      textContent: "Create Token",
      routes: [],
      assetContents: {
        "community.js": {
          strings: ["community.topMembers", "Top members", "community"],
        },
      },
    },
  });
  assert.equal(pending.notifications.length, 0);
  assert.equal(state._globalI18nResourceWatch[first.item.key].status, "pending");

  const confirmed = __testables.confirmGlobalI18nResourceWatches(state, {
    community: {
      originalUrl: "https://four.meme/en/community",
      textContent: "Top members Share Community",
      routes: ["/en/community"],
      assetContents: {},
    },
  });
  assert.equal(confirmed.notifications.length, 1);
  assert.equal(state._globalI18nResourceWatch[first.item.key].status, "confirmed");
  assert.equal(confirmed.notifications[0].dedupeKey, `frontend:i18n-resource-confirmed:${first.item.key}`);

  const repeated = __testables.confirmGlobalI18nResourceWatches(state, {
    community: {
      originalUrl: "https://four.meme/en/community",
      textContent: "Top members Share Community",
      routes: ["/en/community"],
      assetContents: {},
    },
  });
  assert.equal(repeated.notifications.length, 0);
});

test("global i18n resource watch confirms from static assets without probing guessed pages", () => {
  const state = {};
  const group = {
    signature: "sig-community-static",
    changes: [
      { type: "added", key: "community.topMembers", value: "Top members" },
      { type: "added", key: "community.members", value: "Members" },
    ],
    pages: [
      { key: "https://four.meme/en/create-token", label: "/en/create-token", url: "https://four.meme/en/create-token" },
    ],
  };
  const { item } = __testables.registerGlobalI18nResourceWatch(state, group);

  const extracted = __testables.extractStaticAssetPathsFromText(
    `self.__BUILD_MANIFEST={"app/community/page":["static/chunks/app/community/page-abc123.js"]}`,
  );
  assert.deepEqual(extracted, ["/_next/static/chunks/app/community/page-abc123.js"]);

  assert.equal(__testables.mergeStaticAssetIndexFromPages(state, {
    staticPage: {
      originalUrl: "https://four.meme/en/create-token",
      assetFiles: ["/_next/static/chunks/app/community/page-abc123.js"],
      assetContents: {
        "/_next/static/chunks/app/community/page-abc123.js": {
          url: "https://four.meme/_next/static/chunks/app/community/page-abc123.js",
          contentHash: "h-community",
          size: 1200,
          strings: ["/en/community", "community.topMembers", "Top members", "community.members", "Members"],
          ext: "js",
        },
      },
    },
  }), true);

  const evidence = __testables.detectGlobalI18nStaticEvidence(item, state);
  assert(evidence.some(e => e.type === "static_route"));
  const confirmed = __testables.confirmGlobalI18nResourceWatches(state, {
    create: {
      originalUrl: "https://four.meme/en/create-token",
      textContent: "Create Token",
      routes: [],
      assetContents: {},
    }
  });
  assert.equal(confirmed.notifications.length, 1);
  assert.equal(state._globalI18nResourceWatch[item.key].status, "confirmed");
  assert.match(confirmed.notifications[0].content, /静态资源路由信号/);
});

test('i18n 只抵消同语言相同值的短时往返，通用路由不确认，独立变化保留', () => {
  const state = {};
  const { registerGlobalI18nResourceWatch: register, confirmGlobalI18nResourceWatches: confirm } = __testables;
  const at = Date.now(), en = 'https://four.meme/en/contract', zh = 'https://four.meme/zh-TW/contract';
  const target = 'contract.ui_mechanics.allTokens', independent = 'contract.independent';
  const add = (locale, url, changes) => register(state, { locale, pages: [{ url }], changes }).item;
  const zhAdded = add('zh-TW', zh, [{ type: 'added', key: target, value: '所有代幣' },
    { type: 'added', key: independent, value: '獨立真實標題' }]);
  const zhRemoved = add('zh-TW', zh, [{ type: 'removed', key: target, value: '所有代幣' }]);
  const english = add('en', en, [{ type: 'added', key: target, value: '所有代幣' }]);
  zhAdded.firstSeenAt = at;
  zhRemoved.firstSeenAt = at + 36_000;
  english.firstSeenAt = at;
  const genericPages = { en: { originalUrl: en, routes: ['/en/contract'], textContent: '' },
    zh: { originalUrl: zh, routes: ['/zh-TW/contract'], textContent: '' } };
  assert.deepEqual(confirm(state, genericPages, { at: at + 50_000 }).notifications, []);
  assert.equal(zhRemoved.status, 'reverted');
  assert.deepEqual(zhAdded.revertedKeys, [target]);
  assert.deepEqual(confirm(state, genericPages, { at: at + 90_000 }).notifications, []);
  assert.equal(english.status, 'pending');
  assert.ok(english.evidence.every(e => e.strength === 'medium'));
  genericPages.en.textContent = '所有代幣';
  genericPages.zh.textContent = '獨立真實標題';
  const result = confirm(state, genericPages, { at: at + 120_000 }).notifications;
  assert.equal(result.length, 2);
  const zhCard = result.find(n => n.content.includes('语言：繁中'));
  assert.ok(zhCard.fullDiff.includes(independent));
  assert.doesNotMatch(zhCard.fullDiff, /allTokens/);
  assert.ok(result.find(n => n.content.includes('语言：英文')).fullDiff.includes(target));
});

test('i18n 真实移除需来源页当前资源证据，旧静态字符串不冒充移除确认', () => {
  const state = {};
  const url = 'https://four.meme/zh-TW/contract';
  const { item } = __testables.registerGlobalI18nResourceWatch(state, {
    locale: 'zh-TW', pages: [{ url }], changes: [{ type: 'removed', key: 'contract.label', value: '原本功能標題' }],
  });
  const pages = { page: { originalUrl: url, textContent: '', routes: ['/zh-TW/contract'], i18nHash: 'good', i18nStrings: { 'contract.label': '原本功能標題' } } };
  const at = item.firstSeenAt + 90_000;
  assert.equal(__testables.confirmGlobalI18nResourceWatches(state, pages, { at }).notifications.length, 0);
  pages.page.i18nStrings = { 'contract.other': '正常剩餘功能' };
  const { notifications } = __testables.confirmGlobalI18nResourceWatches(state, pages, { at: at + 30_000 });
  assert.equal(notifications.length, 1);
  assert.match(notifications[0].content, /资源键已移除/);
  assert.match(notifications[0].fullDiff, /移除|删除/);
});

test('i18n 历史批次因单键缺失误确认后安全重开，混合批次要求逐键缺失和积极证据', () => {
  const state = {};
  const url = 'https://four.meme/zh-TW/contract';
  const { item } = __testables.registerGlobalI18nResourceWatch(state, {
    locale: 'zh-TW', pages: [{ url }], changes: [
      { type: 'added', key: 'contract.new', value: '全新功能標題' },
      { type: 'removed', key: 'contract.removed.one', value: '功能一' },
      { type: 'removed', key: 'contract.removed.two', value: '功能二' },
    ],
  });
  const at = item.firstSeenAt + 90_000;
  const page = { originalUrl: url, textContent: '', i18nHash: 'valid', i18nStrings: { 'contract.removed.two': '功能二' } };
  const notify = time => __testables.confirmGlobalI18nResourceWatches(state, { page }, { at: time }).notifications;
  Object.assign(item, { lastSeenAt: at - 86400_000, status: 'confirmed', confirmedAt: at, confirmationNotifiedAt: at,
    evidence: [{ type: 'resource_absent', detail: 'contract.removed.one', strength: 'strong' }] });
  assert.deepEqual(notify(at + 1), []);
  assert.equal(item.status, 'pending');
  assert.equal(item.confirmationNotifiedAt, 0);
  item.lastSeenAt = at;
  assert.deepEqual(notify(at + 2), []);
  page.i18nStrings = { 'contract.other': '剩餘功能' };
  assert.deepEqual(notify(at + 3), []);
  page.textContent = '全新功能標題';
  assert.equal(notify(at + 4).length, 1);
  item.lastSeenAt = at + 10_000;
  assert.deepEqual(notify(at + 10_001), []);
  assert.equal(item.status, 'confirmed');
});

test("failed static asset expansion candidates are cooled down", () => {
  const state = {
    _frontendStaticIndex: {
      assets: {
        "/_next/static/chunks/app/layout-a.js": {
          path: "/_next/static/chunks/app/layout-a.js",
          strings: [],
        },
      },
    },
  };
  const pages = {
    create: {
      originalUrl: "https://four.meme/en/create-token",
      assetFiles: ["/_next/static/chunks/app/layout-a.js"],
      assetContents: {
        "/_next/static/chunks/app/layout-a.js": {
          strings: ['"/_next/static/build123/_buildManifest.js"', '"/_next/static/build123/_ssgManifest.js"'],
        },
      },
    },
  };

  const first = __testables.collectStaticAssetExpansionPaths(state, pages);
  assert.deepEqual(first, [
    "/_next/static/build123/_buildManifest.js",
    "/_next/static/build123/_ssgManifest.js",
  ]);

  assert.equal(__testables.recordStaticAssetExpansionResults(state, first, {}), true);
  assert.equal(Object.keys(state._frontendStaticIndex.failedAssets).length, 2);
  assert.deepEqual(__testables.collectStaticAssetExpansionPaths(state, pages), []);

  assert.equal(__testables.recordStaticAssetExpansionResults(state, [first[0]], {
    [first[0]]: { contentHash: "ok", size: 10, strings: [] },
  }), true);
  assert.equal(state._frontendStaticIndex.failedAssets[first[0]], undefined);
});

test("module metrics keep bounded duration history and totals", () => {
  const metrics = __testables.createModuleMetricsState();
  __testables.recordModuleMetric(metrics, "frontend", { durationMs: 10, requestCount: 3, backoffCount: 1, errorCount: 0 });
  __testables.recordModuleMetric(metrics, "frontend", { durationMs: 30, requestCount: 2, backoffCount: 0, errorCount: 1 });
  const summary = __testables.summarizeModuleMetrics(metrics, "frontend");
  assert.equal(summary.runs, 2);
  assert.equal(summary.lastDurationMs, 30);
  assert.equal(summary.avgDurationMs, 20);
  assert.equal(summary.requestCount, 5);
  assert.equal(summary.backoffCount, 1);
  assert.equal(summary.errorCount, 1);
});

test("host limiter spaces same-host tasks without changing caller order", async () => {
  let now = 0;
  const waits = [];
  const limiter = __testables.createHostLimiter({
    minDelayMs: 100,
    now: () => now,
    sleepFn: async (ms) => { waits.push(ms); now += ms; },
  });
  await limiter.schedule("https://four.meme/a", async () => "first");
  const second = await limiter.schedule("https://four.meme/b", async () => "second");
  assert.equal(second, "second");
  assert.deepEqual(waits, [100]);
});

test("host limiter spaces request starts without waiting for the previous response", async () => {
  let now = 0;
  let releaseFirst;
  const events = [];
  const firstBlocked = new Promise(resolve => { releaseFirst = resolve; });
  const limiter = __testables.createHostLimiter({
    minDelayMs: 100,
    now: () => now,
    sleepFn: async ms => { now += ms; },
  });
  const first = limiter.schedule("https://four.meme/a", async () => {
    events.push("first-start");
    await firstBlocked;
    events.push("first-end");
  });
  const second = limiter.schedule("https://four.meme/b", async () => {
    events.push("second-start");
    return "second";
  });

  assert.equal(await second, "second");
  assert.deepEqual(events, ["first-start", "second-start"]);
  releaseFirst();
  await first;
  assert.deepEqual(events, ["first-start", "second-start", "first-end"]);
});

test("overdue module scheduling skips expired ticks without changing the configured interval", () => {
  assert.equal(__testables.calculateNextModuleDueAt(1_000, 2_000, 2_500), 3_000);
  assert.equal(__testables.calculateNextModuleDueAt(1_000, 2_000, 7_500), 9_000);
});

test('background i18n confirmation rotates bounded work without dropping pending items', async () => {
  const state = { _globalI18nResourceWatch: Object.fromEntries(Array.from({length: 9}, (_, i) => [String(i), { status: 'pending', changes: [{type: 'added', key: 'common.new'+i, value: 'unreleased '+i}], namespaces: ['common'] }])) };
  const first = await __testables.confirmGlobalI18nResourceWatchesAsync(state, {}, { maxItems: 4 });
  assert.equal(first.notifications.length, 0);
  assert.equal(Object.values(state._globalI18nResourceWatch).filter(x => x.lastCheckedAt).length, 4);
  await __testables.confirmGlobalI18nResourceWatchesAsync(state, {}, { maxItems: 4 });
  await __testables.confirmGlobalI18nResourceWatchesAsync(state, {}, { maxItems: 4 });
  assert.equal(Object.values(state._globalI18nResourceWatch).filter(x => x.lastCheckedAt).length, 9);
});

test('snapshot serialization reuses stable frontend sections and includes new transactional revisions', async t => {
  const { createSnapshotStore } = await import('../shared/snapshot-store.cjs');
  const dir = mkdtempSync(join(tmpdir(), 'four-snapshot-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const store = createSnapshotStore(join(dir, 'snapshot.json'), { threshold: 10 });
  const roundtrip = data => { store.write(data, __testables.encodeSnapshotField); return store.read(); };
  const first = { frontendPages: { page: { text: 'old' } }, chainActorMonitor: { cursor: 1 }, skipped: undefined };
  assert.deepEqual(roundtrip(first), JSON.parse(JSON.stringify(first)));
  const next = { ...first, chainActorMonitor: { cursor: 2 } };
  assert.equal(roundtrip(next).chainActorMonitor.cursor, 2);
  next.frontendPages = { page: { text: 'new' } };
  assert.equal(roundtrip(next).frontendPages.page.text, 'new');
});


test('creator discovery streams bounded blocks and reads only deployment receipts', async () => {
  const address = '0x' + 'ab'.repeat(20), creator = '0x' + 'cd'.repeat(20), txHash = '0x' + 'ef'.repeat(32);
  const requests = [];
  const rpc = async calls => {
    requests.push(calls);
    return calls.map(call => call.method === 'eth_getBlockByNumber'
      ? { number: call.params[0], transactions: Number(call.params[0]) === 12 ? [{ to: null, from: creator, hash: txHash }] : [{ to: address, from: creator, hash: txHash }] }
      : { contractAddress: address });
  };
  const found = await __testables.findCreatorsInRange(1, 30, [address], rpc);
  assert.equal(found[address].creator, creator);
  assert.ok(requests.every(batch => batch.length <= 8));
  assert.equal(requests.flat().filter(call => call.method === 'eth_getTransactionReceipt').length, 1);
  assert.equal(requests.flat().some(call => call.method === 'eth_getBlockReceipts'), false);
  await assert.rejects(__testables.findCreatorsInRange(1, 2, [address], async () => [null, null]), /保留历史游标/);
});


test('actor history shares low priority and excludes null-history provider only from history defaults', () => {
  const payload = [{ method: 'eth_getBlockByNumber', params: ['0x10', true] }];
  assert.equal(__testables.rpcRequestPolicy(payload, 'actorHistory').history, true);
  assert.equal(__testables.rpcRequestPolicy(payload, 'creatorDiscovery').history, true);
  assert.equal(__testables.rpcRequestPolicy(payload, 'actor').history, false);
  const pools = __testables.CONFIG.rpcPools, previous = { ...pools };
  try {
    pools.block = ['https://bsc.rpc.blxrbdn.com', 'https://history.test']; pools.historyblock = [];
    assert.deepEqual(__testables.rpcLaneUrls(payload, 'actorHistory'), ['https://history.test']);
    assert.deepEqual(__testables.rpcLaneUrls(payload, 'actor'), pools.block);
    pools.historyblock = ['https://explicit.test'];
    assert.deepEqual(__testables.rpcLaneUrls(payload, 'actorHistory'), pools.historyblock);
  } finally { Object.assign(pools, previous); }
});

test('actor local budget failure never repeats the exhausted batch through a permissive fallback', async () => {
  let fallbacks = 0; const error = Object.assign(Error('budget'), { rpcBudget: true });
  await assert.rejects(__testables.fetchValidatedActorBlocks([{ method: 'eth_getBlockByNumber', params: ['0x10', true] }], ['actor'],
    async () => { throw error; }, async () => { fallbacks++; return []; }), e => e === error);
  assert.equal(fallbacks, 0);
});


test('validated actor reader switches away from HTTP 200 null blocks before acknowledging a window', async () => {
  const calls = [10, 11].map(n => ({ method: 'eth_getBlockByNumber', params: ['0x' + n.toString(16), true] }));
  const block = n => ({ number: '0x' + n.toString(16), hash: '0x' + String(n).padStart(64, '0'),
    parentHash: '0x' + String(n - 1).padStart(64, '0'), transactions: [] });
  const seen = [];
  const pool = __testables.createRpcEndpointPool(['https://null.test', 'https://complete.test'], { isBackedOff: () => false });
  const control = { pressure: () => 0, cooldown: () => null, failure: () => {}, withEndpoint: async (_u, op) => op() };
  const request = (payload, timeout, options) => __testables.requestBscRpcPayload(payload, timeout, { ...options, pool, control, inflight: new Map(),
    fetchFn: async url => { seen.push(url); return { ok: true, text: async () => JSON.stringify(calls.map((_, i) => ({ id: i + 1, result: url.includes('null') ? null : block(i + 10) }))) }; } });
  const result = await __testables.fetchValidatedActorBlocks(calls, ['actor'], request, async () => { throw Error('unexpected permissive fallback'); });
  assert.equal(result.length, 2); assert.deepEqual(seen, ['https://null.test', 'https://complete.test']);
});


test('historical budget waits retry on the unchanged cadence and never clear errors or advance cursors', () => {
  const history = { lastBlock: 100, historyEndBlock: 200, seenTxs: ['old'], historyNextAt: 0 };
  __testables.deferActorHistory(history, Object.assign(Error('budget full'), { rpcBudget: true }), 1000);
  assert.equal(history.historyNextAt, 11000); assert.match(history.historyError, /本地 RPC 预算等待/);
  assert.equal(history.lastBlock, 100); assert.deepEqual(history.seenTxs, ['old']);
  __testables.deferActorHistory(history, Error('invalid block'), 1000);
  assert.equal(history.historyNextAt, 61000); assert.equal(history.lastBlock, 100);
  __testables.deferActorHistory(history, Object.assign(Error('HTTP 429'), { retryAfterMs: 120000 }), 1000);
  assert.equal(history.historyNextAt, 121000);
});

test('请求及响应体忽略abort也会到期，随后请求正常', async () => {
  const old = globalThis.fetch;
  try {
    for (const body of [false, true]) {
      globalThis.fetch = async () => body ? { body: true, arrayBuffer: () => new Promise(() => {}) } : new Promise(() => {});
      await assert.rejects(__testables.fetchWithTimeout('https://noncooperative.test/', {}, 20), /超时/);
    }
    globalThis.fetch = async () => new Response('ok');
    assert.equal(await (await __testables.fetchWithTimeout('https://noncooperative.test/', {}, 1000)).text(), 'ok');
  } finally { globalThis.fetch = old; }
});

test('host排队取消移除等待者，挂起占位取消后释放，不执行已取消任务', async () => {
  const limiter = __testables.createHostLimiter({ maxConcurrent: 1 });
  const one = new AbortController(), two = new AbortController();
  const a = limiter.schedule('https://queue.test/a', () => new Promise(() => {}), one.signal);
  const b = limiter.schedule('https://queue.test/b', () => assert.fail('cancelled queue ran'), two.signal);
  const ar = assert.rejects(a, /one/), br = assert.rejects(b, /two/);
  const c = limiter.schedule('https://queue.test/c', async () => 'third');
  two.abort(Error('two')); one.abort(Error('one'));
  await Promise.all([ar, br]); assert.equal(await c, 'third');
});

test('无取消的同URL请求继续复用，调用方取消不影响另一模块请求', async () => {
  const old = globalThis.fetch; let calls = 0, release, bothStarted;
  const gate = new Promise(r => { release = r; }), started = new Promise(r => { bothStarted = r; });
  globalThis.fetch = async () => { if (++calls === 2) bothStarted(); await gate; return new Response('ok'); };
  try {
    const url = 'https://dedupe-deadline.four.meme/en';
    const a = __testables.fetchWithTimeout(url, {}, 1000), b = __testables.fetchWithTimeout(url, {}, 1000);
    const ctrl = new AbortController();
    const c = __testables.fetchWithTimeout(url, { signal: ctrl.signal }, 1000);
    const cancelled = assert.rejects(c, /cancelled/); await started; ctrl.abort(Error('cancelled'));
    release();
    await cancelled;
    assert.equal(await (await a).text(), 'ok'); assert.equal(await (await b).text(), 'ok');
    assert.equal(calls, 2);
  } finally { globalThis.fetch = old; }
});

test('前端runner超时结束firstRun并可继续下一轮，迟到事务被隔离', async () => {
  let release, calls = 0;
  const gate = new Promise(r => { release = r; });
  const state = __testables.setSnapshotForTests({ probe: 1 });
  const runner = __testables.createModuleRunner('frontend', async () => {
    if (++calls === 1) { state.probe = 2; await gate; state.probe = 99; }
    else state.probe = 3;
  }, 5000, true, { timeoutMs: 20, notify: () => {} });
  await runner.run();
  assert.equal(await runner.firstRun, 'failed'); assert.equal(state.probe, 1);
  await runner.run(); assert.equal(state.probe, 3);
  release(); await new Promise(r => setImmediate(r)); assert.equal(state.probe, 3);
  assert.equal(runner.health().running, false);
  __testables.setSnapshotForTests({});
});

test('前端取消后迟到资源不写缓存，下一轮可正常读取同一资源', async () => {
  const { createFrontendGuard } = await import('./frontend-lifecycle.mjs');
  const guard = createFrontendGuard({ timeoutMs: 20 });
  let release, finish;
  const gate = new Promise(r => { release = r; }), done = new Promise(r => { finish = r; });
  const url = 'https://static.four.meme/_next/static/chunks/cancel-late.js';
  const assets = new Map([['cancel-late.js', url]]);
  let rejected;
  const run = guard.run(async () => {
    try { await __testables.downloadAssetContents(assets, new Map(), { fetchFn: async () => { await gate; return new Response('const x="Late resource"'); } }); }
    catch (e) { rejected = e; throw e; }
    finally { finish(); }
  });
  await assert.rejects(run, /截止时间/);
  release(); await done; assert.match(rejected.message, /截止时间/);
  const result = await __testables.downloadAssetContents(assets, new Map(), { fetchFn: async () => new Response('const x="Fresh resource"') });
  assert(result['cancel-late.js']);
});

test('前端轮次内的显式取消信号仍生效', async () => {
  const { createFrontendGuard } = await import('./frontend-lifecycle.mjs');
  const guard = createFrontendGuard({ timeoutMs: 1000 });
  const ctrl = new AbortController(); const old = globalThis.fetch;
  globalThis.fetch = async () => { ctrl.abort(Error('explicit cancellation')); return new Promise(() => {}); };
  try {
    await assert.rejects(guard.run(() => __testables.fetchWithTimeout('https://explicit.test/', { signal: ctrl.signal }, 1000)), /explicit cancellation/);
    assert.equal(guard.snapshot().timeouts, 0);
  } finally { globalThis.fetch = old; }
});

test('后台指标回调脱离已取消前端事务，仍可读取有效快照', async () => {
  let release, finish;
  const gate = new Promise(r => { release = r; }), done = new Promise(r => { finish = r; });
  const state = __testables.setSnapshotForTests({ probe: 7 });
  let read;
  const runner = __testables.createModuleRunner('frontend', async () => {
    state.probe = 99;
    await gate;
    try {
      assert.throws(() => state.probe, /截止时间/);
      read = __testables.runInMonitorRootContext(() => state.probe);
    } finally { finish(); }
  }, 5000, true, { timeoutMs: 20, notify: () => {} });
  await runner.run();
  release(); await done;
  assert.equal(read, 7);
  __testables.setSnapshotForTests({});
});

test('公开模板通知直达详情，多模板与未公开模板链接目录', () => {
  const item = { id: '1778027615733', name: '4STOCK', status: 'PUBLISHED' };
  const detail = 'https://four.meme/zh-TW/contract/1778027615733';
  const directory = 'https://four.meme/zh-TW/contract';
  const one = { added: [item], statusChanged: [] };
  assert.equal(__testables.openFourTemplateNoticeUrl(one), detail);
  assert.ok(__testables.formatOpenFourTemplateChanges(one).includes(detail));
  assert.equal(__testables.openFourTemplateNoticeUrl({ added: [item, { ...item, id: '5' }], statusChanged: [] }), directory);
  assert.equal(__testables.openFourTemplateNoticeUrl({ added: [{ ...item, status: 'DRAFT' }], statusChanged: [] }), directory);
});

test('同预售的双语待确认通知合并，两种页面审批命令保留', () => {
  const zh = 'https://four.meme/zh-TW/presale/102364633';
  const en = 'https://four.meme/en/presale/102364633';
  const other = 'https://four.meme/zh-TW/presale/101549127';
  const result = __testables.groupActivityRouteNotifications([zh, en, other].map(url => ({ url, content: `route add ${url}` })));
  assert.equal(result.length, 2);
  assert.equal(result[0].url, zh);
  assert.ok(result[0].content.includes(`route add ${zh}`));
  assert.ok(result[0].content.includes(`route add ${en}`));
  assert.equal(result[1].url, other);
});

test('已有页面直达入口的卡不重复显示通用链接，其余卡沿用通用入口', () => {
  const url = 'https://four.meme/en/advanced';
  assert.equal(__testables.notificationUrlLine(url, { showDetailLink: false }), '');
  assert.equal(__testables.notificationUrlLine(url), `🔗 [查看详情](${url})\n\n`);
});

test('静态单页卡只精简标题中已有的第一行页名，保留技术差异和多页内容', () => {
  const pageLabel = '/en/advanced';
  const evidence = '**文案变更：**\n+ New option\n---\n**页面级附加变更：**\n更多资料';
  for (const heading of [`**页面：${pageLabel}**`, `**📄 ${pageLabel}**`]) {
    const input = { title: `前端文案变更：${pageLabel}`, pageLabel, content: `${heading}\n\n${evidence}` };
    assert.equal(__testables.compactFrontendPageCard(input), evidence);
    assert.equal(__testables.compactFrontendPageCard({ ...input, title: '前端变更（影响 2 页）' }), input.content);
  }
});

test('同一 API 的结构和值用同一个入口，保留字段类型与 falsy 值', () => {
  const content = __testables.formatApiCard(
    [{ endpoint: 'public_config', type: '结构变更', changed: ['data.flag: number → boolean'] }],
    [{ endpoint: 'public_config', fieldChanges: [{ action: 'changed', key: 'data.flag', old: 0, new: false },
      { action: 'added', key: 'data.optional', value: null }] }],
    {},
  );
  assert.equal((content.match(/^## 📡/gm) || []).length, 1);
  assert.equal((content.match(/https:\/\//g) || []).length, 1);
  assert.match(content, /结构 \/ 结构变更/);
  assert.match(content, /响应值变更/);
  for (const evidence of ['data.flag', 'number', 'boolean', '>0<', '>false<', '>null<']) assert.ok(content.includes(evidence), evidence);
});

test('前端标题保留覆盖范围、恢复和上线确认的语义', () => {
  const page = 'https://four.meme/en/advanced';
  for (const title of ['前端变更（影响 2 页）', '前端功能上线确认：community', '前端抓取恢复：four.meme']) {
    assert.equal(__testables.normalizeFrontendNotificationTitle(title, page), title);
  }
});

test('双语待确认卡保留真实页面链接、审批命令和旧去重身份', () => {
  const urls = ['https://four.meme/zh-TW/presale/102364633', 'https://four.meme/en/presale/102364633'];
  const notices = urls.map(originalUrl => __testables.buildFrontendNewPageNotification({ originalUrl }));
  const [merged] = __testables.groupActivityRouteNotifications(notices);
  assert.equal(merged.dedupeKey, notices[0].dedupeKey);
  for (const url of urls) {
    assert.match(merged.compactContent, /尚未加入前端监控池/);
    assert.ok(merged.compactContent.includes(`route add ${url}`));
    assert.ok(merged.compactContent.includes(`route ignore ${url}`));
    assert.ok(merged.compactContent.includes(`](${url})`));
  }
});

test('双语固定入口与历史忽略分开，主页不被快照迁移清掉', () => {
  const home = 'https://four.meme/en', skip = home + '/campaign';
  const state = { _schemaVersion: 9, frontendPages: { [__testables.urlToKey(home)]: { originalUrl: home } },
    _frontendIgnoredRoutes: { [skip]: { status: 'ignored' } } };
  __testables.setSnapshotForTests(state);
  const urls = __testables.getFrontendMonitorUrls();
  assert.ok(urls.includes(home) && urls.includes(home + '/ranking') && urls.includes('https://four.meme/zh-TW/ranking'));
  assert.ok(!urls.includes(skip));
  assert.equal(Object.keys(state.frontendPages).length, 1);
  __testables.setSnapshotForTests({});
});

test('资源信号跨页面保留费用与新增配置，短名称和未命中关键词的新文案均可推送', () => {
  const t = __testables;
  const bundle = code => ({ 'chunk.js': { contentHash: code, strings: t.prioritizeFrontendStrings(t.extractStrings(code, 'js')) } });
  const old = bundle('let c={buyFee:1,feeRate:2};"Previous rule"');
  const next = bundle('let c={buyFee:5,feeRate:8,staking:true};"Quest";"Enter another world";"\\u6316\\u77ff"');
  const diff = t.diffFrontendAssets(old, next), summary = t.analyzeFrontendAssetDiff(diff, old, next);
  assert.deepEqual(summary.configDiffs.map(x => x.field).sort(), ['buyFee','feeRate','staking']);
  const text = t.formatFrontendAssetBrief(summary);
  for (const s of ['Quest', 'Enter another world', 'Previous rule', '挖矿', 'buyFee', 'staking']) assert.ok(text.includes(s), s);
  const changed = t.frontendSemanticChangeSignature({ assetSummary: summary });
  assert.notEqual(changed, t.frontendSemanticChangeSignature({ assetSummary: { ...summary, added: ['Test'] } }));
  const moved = { 'other.js': next['chunk.js'] };
  assert.equal(t.formatFrontendAssetBrief(t.analyzeFrontendAssetDiff(t.diffFrontendAssets(next, moved), next, moved)), '');
  const logicOnly = { 'chunk.js': { ...next['chunk.js'], contentHash: 'different-logic' } };
  assert.match(t.formatFrontendAssetBrief(t.analyzeFrontendAssetDiff(t.diffFrontendAssets(next, logicOnly), next, logicOnly)), /脚本内容/);
});

test('长页面同段数替换和重复文本减少保留具体差异，附件保留未展示的项', () => {
  const t = __testables, base = 'Same. '.repeat(121);
  const delta = t.diffTextContent(base + 'Alpha.', base + 'Beta.');
  assert.deepEqual(delta.changes.map(x => x.text).sort(), ['Alpha.', 'Beta.']);
  assert.equal(t.diffTextContent(base, base + 'Same.').changes.length, 1);
  const old = { a: { contentHash: 'old', strings: [] } };
  const next = { b: { contentHash: 'new', strings: Array.from({ length: 17 }, (_, i) => 'New capability ' + i) } };
  const diff = t.diffFrontendAssets(old, next), summary = t.analyzeFrontendAssetDiff(diff, old, next);
  assert.match(t.formatFrontendAssetBrief(summary), /另有 7 项/);
  const full = t.buildFullDiffText('/en', diff, null, null, null, [], old, next);
  for (const text of summary.added) assert.ok(full.includes(text));
});

test('版本参数变化重新下载，CSS更新独立触发，共享资源合并后不吞掉其他页面', () => {
  const t = __testables, url = 'https://four.meme/_next/static/theme.css?v=';
  const old = { 'theme.css': { url: url + '1', contentHash: 'old' } };
  const next = { 'theme.css': { url: url + '2', contentHash: 'new' } };
  assert.equal(t.planFrontendAssetRefresh(new Map([['theme.css', url + '2']]), { assetContents: old }).downloads.size, 1);
  const diff = t.diffFrontendAssets(old, next);
  assert.match(t.formatFrontendAssetBrief(t.analyzeFrontendAssetDiff(diff, old, next)), /样式表/);
  const notice = path => ({ url: 'https://four.meme/en/' + path, pageLabel: path, assetSignature: 'same', assetContent: 'Demo', pageContent: 'Feature' });
  const state = {}, pair = t.mergeFrontendNotifications([notice('contract'), notice('ranking')]);
  assert.equal(pair.length, 1);
  assert.equal(pair[0].content.match(/Feature/g).length, 1);
  assert.equal(t.filterFrontendDedupe(pair, state).length, 1);
  assert.equal(t.filterFrontendDedupe(pair, state).length, 0);
  assert.equal(t.filterFrontendDedupe(t.mergeFrontendNotifications([notice('agentic')]), state).length, 1);
});

test('活动开始从匿名页面到飞书卡片，首次发送失败后跨重启交付，重复采样不重发', async () => {
  const { createFrontendRenderMonitor, collectRenderedDom } = await import('./frontend-render.mjs');
  const { createTransactionalOutbox } = await import('../shared/transactional-outbox.mjs');
  const { parseHTML } = await import('linkedom');
  const { runInNewContext } = await import('node:vm');
  const { buildCardJson } = await import('../shared/feishu-client.mjs');
  const target = 'https://four.meme/en/campaign';
  let status = 'UPCOMING', disk = {}, attempts = 0;
  const cards = [];
  const capture = () => {
    const { document } = parseHTML('<main><a href="/competition/SKYAI">' + status + ' Sky Rewards</a></main>');
    return runInNewContext('(' + collectRenderedDom.toString() + ')()', { document, location: { href: target } });
  };
  const client = { scan: async () => [{ url: target, data: capture() }] };
  const open = () => createTransactionalOutbox({ initial: structuredClone(disk), persist: data => { disk = structuredClone(data); },
    deliver: (payload, opts) => __testables.deliverNotification({ ...payload, cardOpts: { ...payload.cardOpts, ...opts } },
      async (title, content, template, file, retries, options) => {
        if (++attempts === 1) throw Error('mock 503');
        cards.push(JSON.parse(buildCardJson(title, content, template, options)));
        return 'mock-receipt';
      }) });
  const worker = store => createFrontendRenderMonitor({ store, client, urls: [], optionalUrls: [target] });
  const store = open(), first = worker(store);
  await first.poll([target]); status = 'LIVE';
  await first.poll([target]); await first.poll([target]);
  await store.drain();
  assert.equal(attempts, 1);
  assert.equal(store.state._notificationOutbox.length, 1);
  const recovered = open();
  await worker(recovered).poll([target]);
  await recovered.drain(Date.now() + 60000);
  await recovered.drain(Date.now() + 61000);
  assert.equal(cards.length, 1);
  assert.equal(recovered.state._notificationOutbox.length, 0);
  const body = JSON.stringify(cards[0].body);
  assert.match(body, /修改 1[\s\S]*即将开始 → 进行中/);
  assert.equal(body.match(/Sky Rewards/g).length, 1);
  assert.match(body, /competition\/SKYAI/);
  assert.doesNotMatch(body, /查看详情|\*\*/);
});

test('排行榜流式双布局排除行情，保留同页新入口及规则文案', () => {
  const sample = (price, title) => '<html><body><main></main><div hidden><button>' + title + '</button><p>Fee 3%</p>' +
    ('<div class="group relative"><a class="absolute inset-0" href="/en/token/0x' + 'a'.repeat(40) + '"></a><span>SKYAI $' + price + '</span></div>').repeat(80) + '</div></body></html>';
  const url = 'https://four.meme/en/ranking';
  const a = __testables.extractPageFeatures(sample(55, 'Rank'), url);
  assert.equal(a.textContent, 'Rank Fee 3%');
  assert.equal(a.contentHash, __testables.extractPageFeatures(sample(77, 'Rank'), url).contentHash);
  assert.notEqual(a.contentHash, __testables.extractPageFeatures(sample(77, 'New Ranking'), url).contentHash);
  assert.match(__testables.extractPageFeatures(sample(77, 'Rank'), 'https://four.meme/en/contract').textContent, /SKYAI/);
});

test('复用飞行数据以外的相同文档，独立检查新字典、文案、链接和同名脚本', () => {
  const t = __testables, url = 'https://four.meme/en';
  const document = (value, link = 'alpha') => {
    const common = Object.fromEntries(Array.from({ length: 25 }, (_, i) => ['key' + i, value]));
    return '<html><body><a href="/' + link + '">' + link + '</a><script>self.__next_f.push(' +
      JSON.stringify([1, JSON.stringify({ resources: { common } })]) + ')</script></body></html>';
  };
  const a = t.extractPageFeatures(document('old'), url);
  const b = t.extractPageFeatures(document('new'), url);
  assert.equal(a.contentHash, b.contentHash);
  assert.notEqual(a.htmlHash, b.htmlHash);
  assert.notEqual(t.extractI18nFromStreamingHtml(a.html).i18nHash, t.extractI18nFromStreamingHtml(b.html).i18nHash);
  assert.equal(t.extractI18nFromStreamingHtml(b.html).i18nStrings['common.key0'], 'new');
  b.hrefs.push('invalid');
  assert.deepEqual(t.extractPageFeatures(document('new'), url).hrefs, ['/alpha']);
  const c = t.extractPageFeatures(document('new', 'beta'), url);
  assert.notEqual(b.contentHash, c.contentHash);
  const scan = id => t.extractRouteSignals(c.html, { 'file.js': { contentHash: 'test-' + id, strings: ['/api/' + id] } }, null, c.hrefs);
  assert.deepEqual(scan('a').endpoints, ['/api/a']);
  assert.deepEqual(scan('a'), scan('a'));
  assert.deepEqual(scan('b').endpoints, ['/api/b']);
});

test('详情依赖模板 ID、目录证据及部署，同页其他模板变化仍由静态通道检测', () => {
  const fp = __testables.renderStaticFingerprint;
  const a = 'https://four.meme/en/contract/123', b = 'https://four.meme/en/contract/1234';
  const page = { assetContentHash: 'js', contentHash: 'base', i18nHash: 'v1',
    i18nStrings: Object.freeze({ 'common.ui_mechanism.1234.name': 'old' }) };
  const next = { ...page, i18nHash: 'v2', i18nStrings: { 'common.ui_mechanism.1234.name': 'new' } };
  assert.notEqual(fp(page), fp(next));
  assert.equal(fp(page, a), fp(next, a));
  assert.notEqual(fp(page, b), fp(next, b));
  assert.notEqual(fp(page, a), fp(next, a, { signalUrls: { newLabel: a } }));
  assert.notEqual(fp(page, a), fp({ ...next, assetContentHash: 'js2' }, a));
  const token = 'https://four.meme/en/token/0x' + 'a'.repeat(40);
  assert.notEqual(fp(page, token), fp({ ...page, i18nStrings: { 'trade.buy': 'Buy' } }, token));
});

test('页面事务按引用共享旧基线，失败回滚，缓存与分片重读保留缺口及去重', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'fm-perf-')), config = __testables.CONFIG, old = config.snapshotFile;
  t.after(() => { config.snapshotFile = old; __testables.setSnapshotForTests({}); rmSync(dir, { recursive: true, force: true }); });
  config.snapshotFile = join(dir, 'snapshot.json');
  const originalUrl = 'https://four.meme/en', key = __testables.urlToKey(originalUrl);
  const state = __testables.setSnapshotForTests({ frontendPages: { [key]: { originalUrl, textContent: 'old'.repeat(4000) } },
    testHistory: { gaps: [3], dedupe: ['old'] } });
  await __testables.saveSnapshot();
  const before = state.frontendPages;
  assert.throws(() => { before[key].textContent = 'bad'; }, TypeError);
  let same;
  const run = fail => __testables.createModuleRunner('sample', async () => {
    same = before === state.frontendPages;
    state.frontendPages = { ...before, [key]: { ...before[key], textContent: 'new'.repeat(4000) } };
    await __testables.enqueueNotification({ title: 'update', content: 'test', skipAi: true });
    if (fail) throw Error('rollback');
  }, 5000).run();
  await run(true);
  assert.ok(same);
  assert.equal(state.frontendPages, before);
  assert.equal(__testables.loadSnapshot().frontendPages[key].textContent, 'old'.repeat(4000));
  await run(false);
  const disk = __testables.loadSnapshot();
  assert.equal(disk.frontendPages[key].textContent, 'new'.repeat(4000));
  assert.equal(disk._notificationOutbox.length, 1);
  assert.deepEqual(disk.testHistory, { gaps: [3], dedupe: ['old'] });
});

test('仅共享同高度实时完整区块，补扫和头部核验独立，重组及失败不缓存', async () => {
  const heights = [], hash = n => '0x' + n.toString(16).padStart(64, '0');
  let reused = 0;
  const join = __testables.createLiveBlockReader(n => { reused += n; });
  const calls = (...ns) => ns.map(n => ({ method: 'eth_getBlockByNumber', params: ['0x' + n.toString(16), true] }));
  const read = async group => group.map(({ params: [number] }) => {
    const n = Number(number); heights.push(n);
    return { number, hash: hash(n), parentHash: hash(n - 1), transactions: [] };
  });
  const [, rows] = await Promise.all([join(calls(2), read), join(calls(1, 2, 3), read), join(calls(2), read, true),
    join([{ method: 'eth_getBlockByNumber', params: ['0x2', false] }], read)]);
  assert.deepEqual(rows.map(x => x.number), ['0x1', '0x2', '0x3']);
  assert.equal(heights.length, 5);
  assert.equal(reused, 1);
  await assert.rejects(join(calls(2), async () => [null]), /不完整/);
  await join(calls(2), read);
  assert.equal(heights.length, 6);
  const fork = async group => (await read(group)).map(b => ({ ...b, parentHash: hash(7) }));
  const result = await Promise.allSettled([join(calls(3), fork), join(calls(2, 3), read)]);
  assert.match(result[1].reason.message, /分叉/);
});

test('高频定时器错峰启动，保留后续固定周期', () => {
  const names = ['actor', 'addresses', 'pool', 'contract', 'github', 'onchain', 'openfourTemplates', 'frontendRender', 'frontend', 'safe'];
  const offsets = names.map(name => __testables.modulePhase(name, 1000, () => 0.5));
  assert.equal(new Set(offsets).size, names.length);
  for (const offset of offsets) {
    assert.ok(offset >= 0 && offset < 1000);
    assert.equal(__testables.calculateNextModuleDueAt(offset, 1000, 0), offset + 1000);
  }
});

test('动态追踪头和隐藏挑战链接可复用 DOM，读取当前链接、脚本及可见内容', () => {
  const sample = (v, label) => '<html><head><meta name="sentry-trace" content="' + v + '"></head><body><a href="https://four.meme/cdn-cgi/content?id=' + v +
    '" aria-hidden="true"></a><script src="/_next/static/' + v + '.js"></script><a href="/visible">' + label + '</a></body></html>';
  const url = 'https://four.meme/en/contract';
  const first = __testables.extractPageFeatures(sample('first', 'Module'), url);
  const count = __testables.reuseMetrics.documents;
  const next = __testables.extractPageFeatures(sample('next', 'Module'), url);
  assert.equal(__testables.reuseMetrics.documents, count + 1);
  assert.notEqual(next.assetHash, first.assetHash);
  assert.deepEqual(next.hrefs, ['https://four.meme/cdn-cgi/content?id=next', '/visible']);
  assert.notEqual(next.contentHash, __testables.extractPageFeatures(sample('next', 'New module'), url).contentHash);
});

test('只更新抓取元数据时复用页面分片，重启还原最新校验值，实际文案变化另写分片', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'fm-validators-')), config = __testables.CONFIG, previous = config.snapshotFile;
  t.after(() => { config.snapshotFile = previous; __testables.setSnapshotForTests({}); rmSync(dir, { recursive: true, force: true }); });
  config.snapshotFile = join(dir, 'snapshot.json');
  const originalUrl = 'https://four.meme/en', key = __testables.urlToKey(originalUrl);
  const state = __testables.setSnapshotForTests({ frontendPages: { [key]: { originalUrl, htmlHash: 'first', htmlEtag: 'etag',
    textContent: 'text'.repeat(4000), fetchMeta: { durationMs: 11 } } } });
  const digest = () => JSON.parse(readFileSync(config.snapshotFile, 'utf8'))._snapshotFields.frontendPages;
  await __testables.saveSnapshot();
  const first = digest();
  state.frontendPages = { [key]: { ...state.frontendPages[key], htmlHash: 'next', fetchMeta: { durationMs: 88 } } };
  await __testables.saveSnapshot();
  assert.ok(first);
  assert.equal(digest(), first);
  assert.deepEqual(__testables.loadSnapshot().frontendPages[key], state.frontendPages[key]);
  state.frontendPages = { [key]: { ...state.frontendPages[key], textContent: 'new'.repeat(4000) } };
  await __testables.saveSnapshot();
  assert.notEqual(digest(), first);
});

test('排行榜专属指纹区分未知翻译、部署和页面变化，详情与静态通道仍保留原始差异', () => {
  const { renderRouteFingerprint: route, renderStaticFingerprint: raw } = __testables;
  const url = 'https://four.meme/en/ranking', catalog = 'https://four.meme/en/contract';
  const a = { assetHash: 'build1', contentHash: 'page', i18nHash: 'a', i18nStrings: { 'ranking.more': 'More' } };
  const b = { ...a, i18nHash: 'b', i18nStrings: { ...a.i18nStrings, 'agent.legalNoticeContent': 'Terms', 'common.ui_mechanism.123.purchaseGuide': 'New' } };
  assert.equal(route(a, url), route(b, url));
  assert.notEqual(raw(a), raw(b));
  assert.notEqual(route(a, catalog), route(b, catalog));
  assert.notEqual(route(a, url), route({ ...a, assetHash: 'build2' }, url));
  assert.notEqual(route(a, url), route({ ...a, i18nStrings: { 'unknown.launch': 'New' } }, url));
  assert.equal(route(a, 'https://four.meme/en'), '');
});
