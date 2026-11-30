import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { ARTIFACT_BINDING_TOPIC, VAULT_UI_TOPICS, decodeVaultUiLog, initializeVaultUi, acceptVaultUiRange,
  removeVaultUiLog, drainVaultUi, migrateVaultUiState, auditVaultUi, vaultUiStatus } from './vault-ui-monitor.mjs';
const fixture = JSON.parse(readFileSync(new URL('./fixtures/vault-ui-binding.json', import.meta.url)));
const portal = fixture.address, factory = '0x' + fixture.topics[2].slice(-40);
const w = n => (typeof n === 'number' ? n.toString(16) : n.replace(/^0x/, '')).padStart(64, '0');
const addr = n => '0x' + n.toString(16).padStart(40, '0');
const h = n => '0x' + w(n);
const encodedText = s => w(Buffer.byteLength(s)) + Buffer.from(s).toString('hex').padEnd(Math.ceil(Buffer.byteLength(s) / 32) * 64, '0');
const bind = (block = 101, index = 1, action = 1, enabled = true, id = 'ui/v1') => ({ ...fixture,
  blockNumber: block, logIndex: index, blockHash: h(block), transactionHash: h(block * 100 + index),
  data: '0x' + w(action) + w(+enabled) + w(128) + w(9) + encodedText(id) });
const VAULT_TOKEN_TOPIC = '0x1a9fe01bcb4855c926d7757a81014e36cae596a0e3047d297d2cf88ca298a77d';
const token = (block, index, n = index) => ({ ...bind(block, index), topics: [VAULT_TOKEN_TOPIC, '0x' + w(addr(n)), '0x' + w(addr(n + 1000)), fixture.topics[2]], data: '0x' });
const init = () => { const s = {}; initializeVaultUi(s, 100); return s; };
const range = (s, logs, from = 101, to = Math.max(101, ...logs.map(l => Number(l.blockNumber)))) => acceptVaultUiRange(s, logs, from, to, { portal });
function transport(s) {
  const sent = [], patched = [];
  const options = { send: async (c, id) => { sent.push({ ...c, id }); return `message-${sent.length}`; }, patch: async (id, c) => { patched.push({ ...c, id }); } };
  return { sent, patched, options, drain: () => drainVaultUi(s, options) };
}
test('真实成功绑定日志完整解码：工厂、Artifact、状态、哈希和唯一日志位置', () => {
  const e = decodeVaultUiLog(fixture, portal);
  assert.equal(e.factory, factory); assert.equal(e.scope, 3); assert.equal(e.action, 1); assert.equal(e.enabled, true);
  assert.equal(e.artifactId, 'vaultui_flap-tcg_01M8D91XEDMCWBB45H5K9HYFZD/v20261130115259144_flap-tcg_532ed5fa61f4');
  assert.equal(e.blockNumber, 136633156); assert.equal(e.logIndex, 958);
  assert.equal(e.manifestHash, '0x8fa94d25f2ef4694d49a4aed0bf1a82369994b136ac7cfb0bc70a0e732375bed');
});
test('拒绝错合约、未知主题、越界布尔值和截断 ABI，不能推进游标', () => {
  assert.equal(decodeVaultUiLog(fixture, addr(1)), null);
  assert.equal(decodeVaultUiLog({ ...fixture, topics: [h(1)] }, portal), null);
  for (const log of [{ ...bind(), data: '0x00' }, { ...bind(), topics: [ARTIFACT_BINDING_TOPIC] }, { ...bind(), data: '0x' + w(1) + w(2) + w(128) + w(9) + encodedText('x') }]) {
    const s = init(); assert.throws(() => range(s, [log])); assert.equal(s.lastBlock, 100);
  }
});
test('首次基线忽略旧事件，重启保留激活块及原状态', async () => {
  const s = {}; initializeVaultUi(s, 102); range(s, [bind(101)], 100, 102);
  initializeVaultUi(s, 900); assert.equal(s.activationBlock, 102);
  const t = transport(s); await t.drain(); assert.equal(t.sent.length, 0);
});
test('完整范围原子保存失败回滚事件与游标', () => {
  const s = init(); assert.throws(() => acceptVaultUiRange(s, [bind()], 101, 101, { portal, persist: () => { throw Error('disk'); } }));
  assert.equal(s.lastBlock, 100); assert.deepEqual(s.events, {});
});

test('只监听绑定：忽略绑定前后代币，不保存、不发送、不查询代币', async () => {
  const s = init(), t = transport(s);
  range(s, [token(101, 1), bind(101, 2), token(101, 3), token(102, 1)]);
  assert.deepEqual(VAULT_UI_TOPICS, [ARTIFACT_BINDING_TOPIC]);
  assert.equal(decodeVaultUiLog(token(101, 1), portal), null);
  assert.equal(Object.keys(s.events).length, 1);
  await t.drain(); await t.drain(); assert.equal(t.sent.length, 1);
  const calls = [];
  await auditVaultUi(s, { rpc: async (m, p) => { calls.push(m); return { hash: h(Number(p[0])) }; } });
  assert.deepEqual(calls, ['eth_getBlockByNumber']);
  assert.doesNotMatch(t.sent[0].content, /代币|前三|前 3|历史补查|TaxInfo|Binance|GMGN/);
  assert.ok(t.sent[0].content.includes(factory)); assert.match(t.sent[0].content, /ui\/v1/);
  assert.ok(!('histories' in s)); assert.ok(!('metadata' in s));
});
test('绑定、更新、停用、启用和清除保留，乱序、重复和重启不重复推送', async () => {
  const s = init(), t = transport(s), logs = [bind(101, 1), bind(102, 1, 2, true, 'ui/v2'), bind(103, 1, 3, false), bind(104, 1, 3, true), bind(105, 1, 4, false)];
  range(s, [...logs].reverse()); range(s, logs);
  await t.drain(); await t.drain(); assert.equal(t.sent.length, 5);
  assert.match(t.sent[1].content, /ui\/v2/); assert.match(t.sent[2].content, /已停用/); assert.match(t.sent[4].content, /已清除/);
  const resumed = transport(JSON.parse(JSON.stringify(s))); await resumed.drain(); assert.equal(resumed.sent.length, 0); assert.equal(resumed.patched.length, 0);
});
test('缺口先到后段，补齐后按区块顺序发送绑定', async () => {
  const s = init(), t = transport(s); range(s, [bind(105)], 105, 105); await t.drain(); assert.equal(t.sent.length, 0);
  range(s, [bind(101)], 101, 104); await t.drain(); assert.equal(t.sent.length, 2); assert.equal(s.lastBlock, 105);
});
test('只推工厂级 UI，忽略 Token 与 Vault scope', async () => {
  const s = init(); range(s, [1, 2].map((scope, i) => ({ ...bind(101, i), topics: [ARTIFACT_BINDING_TOPIC, h(scope), fixture.topics[2], fixture.topics[3]] })));
  const t = transport(s); await t.drain(); assert.equal(t.sent.length, 0);
});
test('旧状态迁移删除代币任务和已发/待发代币卡记录，保留绑定卡 ID 与游标', async () => {
  const s = init(); range(s, [bind()]); const t = transport(s); await t.drain();
  const binding = Object.values(s.events)[0], notice = s.notices[binding.key];
  delete s.schemaVersion;
  const oldToken = { ...binding, key: 'old-token', kind: 'token', token: addr(8) };
  s.events[oldToken.key] = oldToken;
  s.histories = { [factory]: { error: 'archive unavailable', cursor: 10 } }; s.metadata = { old: { error: 'metadata error' } }; s.enrichTurn = 'history';
  s.notices['old-token'] = { messageId: 'old-token-card', plan: { event: oldToken, binding, ordinal: 1 }, error: 'token patch error' };
  s.notices.pendingToken = { plan: { event: oldToken, binding, ordinal: 2 }, error: 'token send error' };
  const retained = { activationBlock: s.activationBlock, lastBlock: s.lastBlock, ranges: s.ranges, notice: structuredClone(notice) };
  let writes = 0; migrateVaultUiState(s, () => writes++); migrateVaultUiState(s, () => writes++);
  assert.equal(writes, 1); assert.equal(s.schemaVersion, 2); assert.equal(Object.keys(s.events).length, 1); assert.equal(Object.keys(s.notices).length, 1);
  assert.deepEqual(s.notices[binding.key], retained.notice); assert.equal(s.activationBlock, retained.activationBlock); assert.equal(s.lastBlock, retained.lastBlock); assert.deepEqual(s.ranges, retained.ranges);
  assert.ok(!('histories' in s)); assert.ok(!('metadata' in s)); assert.ok(!('enrichTurn' in s));
  assert.equal(vaultUiStatus(s).error, ''); await t.drain(); assert.equal(t.sent.length, 1); assert.equal(t.patched.length, 0);
});
test('旧状态写盘失败原子回滚，自动投递前迁移不会漏发旧绑定或补发代币', async () => {
  const e = decodeVaultUiLog(bind(), portal), tok = { ...e, kind: 'token', key: 'old-token' };
  const s = { activationBlock: 100, lastBlock: 101, latestBlock: 101, events: { [e.key]: e, oldToken: tok }, notices: {}, ranges: [], histories: {}, metadata: {} };
  const before = structuredClone(s);
  assert.throws(() => migrateVaultUiState(s, () => { throw Error('disk'); })); assert.deepEqual(s, before);
  const t = transport(s); await t.drain(); assert.equal(t.sent.length, 1); assert.equal(s.schemaVersion, 2);
});
test('发送失败沿原 ID 重试，重组只编辑原绑定卡', async () => {
  const s = init(); const log = bind(); range(s, [log]); const ids = []; let time = 1, calls = 0;
  const options = { now: () => time, send: async (_c, id) => { ids.push(id); if (++calls === 1) throw Error('network'); return 'one'; }, patch: async () => { throw Error('patch'); } };
  await drainVaultUi(s, options); assert.equal(vaultUiStatus(s).pending, 1);
  time += 30001; await drainVaultUi(s, options); assert.deepEqual(ids, [ids[0], ids[0]]);
  removeVaultUiLog(s, { ...log, removed: true }, { portal }); await drainVaultUi(s, options);
  assert.equal(Object.values(s.notices)[0].messageId, 'one'); assert.match(vaultUiStatus(s).error, /patch/);
  time += 30001; let patched = 0;
  await drainVaultUi(s, { ...options, patch: async (id, card) => { assert.equal(id, 'one'); assert.match(card.content, /链重组/); patched++; } });
  assert.equal(patched, 1); assert.equal(ids.length, 2);
  range(s, [log], 101, 101); await drainVaultUi(s, options); assert.equal(ids.length, 2);
});
test('HTTP 缺失及区块哈希审计均可撤销，RPC 失败不撤销有效事件', async () => {
  const s = init(), t = transport(s); range(s, [bind()]); await t.drain(); range(s, [], 101, 101); await t.drain(); assert.equal(t.patched.length, 1);
  const s2 = init(); range(s2, [bind()]); await auditVaultUi(s2, { rpc: async () => { throw Error('429'); } });
  assert.equal(Object.values(s2.events)[0].revoked, false); assert.match(vaultUiStatus(s2).error, /429/);
  await auditVaultUi(s2, { now: () => Date.now() + 31000, rpc: async () => ({ hash: h(999) }) }); assert.equal(Object.values(s2.events)[0].revoked, true);
});
test('旧版富化绑定卡只精简原卡，代币内容与任务不再出现', async () => {
  const s = init(); range(s, [bind()]); const t = transport(s); await t.drain();
  const n = Object.values(s.notices)[0]; n.version = 'old-enriched-card'; delete s.schemaVersion;
  s.histories = {}; s.metadata = {}; await t.drain();
  assert.equal(t.sent.length, 1); assert.equal(t.patched.length, 1); assert.equal(t.patched[0].id, 'message-1');
  assert.doesNotMatch(t.patched[0].content, /代币|补查/);
});
test('生产查询与 WSS 共用的主题只保留 UI 绑定，原周期不变', async () => {
  process.env.FLAP_MONITOR_TEST = '1'; const { __testables: t } = await import('./monitor.mjs');
  const s = { registryMonitor: { lastBlock: 99 } }; let head = 100, logs = [], query;
  const options = { sendCardFn: async () => { throw Error('不应发送注册卡'); }, persistStateFn: () => {},
    rpcCallFn: async (method, params) => { if (method === 'eth_blockNumber') return '0x' + head.toString(16); query = params[0]; return logs; } };
  await t.checkFlapRegistryLogs(s, options); head = 101; logs = [bind()]; await t.checkFlapRegistryLogs(s, options);
  assert.ok(query.topics[0].includes(ARTIFACT_BINDING_TOPIC)); assert.ok(!query.topics[0].includes(VAULT_TOKEN_TOPIC));
  assert.equal(s.vaultUiMonitor.activationBlock, 100); assert.equal(s.vaultUiMonitor.lastBlock, 101);
  assert.equal(vaultUiStatus(s.vaultUiMonitor).pending, 1); assert.equal(t.CONFIG.registryMonitor.intervalMs, 1000);
});
