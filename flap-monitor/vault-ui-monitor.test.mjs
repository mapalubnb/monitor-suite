import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { ARTIFACT_BINDING_TOPIC, VAULT_TOKEN_TOPIC, decodeVaultUiLog, initializeVaultUi, acceptVaultUiRange,
  removeVaultUiLog, drainVaultUi, enrichVaultUi, auditVaultUi, vaultUiStatus, buildVaultUiCard } from './vault-ui-monitor.mjs';
const fixture = JSON.parse(readFileSync(new URL('./fixtures/vault-ui-binding.json', import.meta.url)));
const portal = fixture.address, factory = '0x' + fixture.topics[2].slice(-40);
const w = n => (typeof n === 'number' ? n.toString(16) : n.replace(/^0x/, '')).padStart(64, '0');
const addr = n => '0x' + n.toString(16).padStart(40, '0');
const h = n => '0x' + w(n);
const encodedText = s => w(Buffer.byteLength(s)) + Buffer.from(s).toString('hex').padEnd(Math.ceil(Buffer.byteLength(s) / 32) * 64, '0');
const bind = (block = 101, index = 1, action = 1, enabled = true, id = 'ui/v1') => ({ ...fixture,
  blockNumber: block, logIndex: index, blockHash: h(block), transactionHash: h(block * 100 + index),
  data: '0x' + w(action) + w(+enabled) + w(128) + w(9) + encodedText(id) });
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
test('同块乱序、HTTP/WSS 重复与重启只送一份，UI 更新不重置前三名', async () => {
  let s = init(); const logs = [token(101, 5), token(101, 3), bind(), token(101, 2), token(101, 4)];
  range(s, logs); range(s, logs);
  let t = transport(s); await t.drain(); await t.drain();
  assert.equal(t.sent.length, 4); assert.equal(t.sent.filter(c => c.title.includes('新代币')).length, 3);
  assert.ok(t.sent[1].content.includes(addr(2))); assert.ok(t.sent[3].content.includes(addr(4)));
  s = JSON.parse(JSON.stringify(s)); t = transport(s); await t.drain(); assert.equal(t.sent.length, 0);
  range(s, [bind(102, 1, 2), token(102, 2, 20)], 102, 102); await t.drain();
  assert.equal(t.sent.length, 1); assert.ok(t.sent[0].title.includes('绑定更新'));
});
test('重连先收到后段时等待缺口补齐，不能把第四个当第一个', async () => {
  const s = init(), t = transport(s);
  range(s, [bind(105), token(105, 3)], 105, 105); await t.drain(); assert.equal(t.sent.length, 0);
  range(s, [bind(101), token(101, 2), token(102, 2, 3), token(103, 2, 4)], 101, 104);
  await t.drain(); await t.drain(); assert.equal(s.lastBlock, 105); assert.equal(t.sent.filter(c => c.title.includes('新代币')).length, 3);
});
test('停用和清除不占新代币名额，恢复后继续原名额', async () => {
  const s = init(), t = transport(s);
  range(s, [bind(), token(101, 2), bind(102, 1, 3, false), token(102, 2, 2), bind(103, 1, 4, false), token(103, 2, 3), bind(104, 1, 3, true), token(104, 2, 4)]);
  await t.drain(); await t.drain(); await t.drain();
  const cards = t.sent.filter(c => c.title.includes('新代币'));
  assert.equal(cards.length, 2); assert.match(cards[1].content, /第 2\/3/); assert.ok(cards[1].content.includes(addr(4)));
});
test('只推工厂级 UI；代币和金库级绑定不误当工厂', async () => {
  const s = init(); range(s, [1, 2].map((scope, i) => ({ ...bind(101, i), topics: [ARTIFACT_BINDING_TOPIC, h(scope), fixture.topics[2], fixture.topics[3]] })));
  const t = transport(s); await t.drain(); assert.equal(t.sent.length, 0);
});
test('发送失败保留同一投递 ID，编辑失败重试原卡、不新建', async () => {
  const s = init(); range(s, [bind()]); const ids = []; let time = 1, calls = 0;
  const options = { now: () => time, send: async (_c, id) => { ids.push(id); if (++calls === 1) throw Error('network'); return 'one'; }, patch: async () => { throw Error('patch'); } };
  await drainVaultUi(s, options); assert.equal(vaultUiStatus(s).pending, 1);
  time += 30001; await drainVaultUi(s, options); assert.deepEqual(ids, [ids[0], ids[0]]);
  s.histories[factory].complete = true; await drainVaultUi(s, options); assert.equal(ids.length, 2);
  assert.equal(Object.values(s.notices)[0].messageId, 'one'); assert.match(vaultUiStatus(s).error, /patch/);
  time += 30001; let patched = 0; await drainVaultUi(s, { ...options, patch: async id => { assert.equal(id, 'one'); patched++; } });
  assert.equal(patched, 1); assert.equal(vaultUiStatus(s).error, '');
});
test('removed 撤销原卡、恢复名额；迟到重复日志不会复活孤块', async () => {
  const s = init(), t = transport(s), b = bind(); range(s, [b, token(102, 1)]); await t.drain();
  removeVaultUiLog(s, { ...b, removed: true }, { portal }); await t.drain(); assert.equal(t.patched.length, 2);
  assert.ok(t.patched.every(c => c.content.includes('链重组')));
  range(s, [b], 101, 101); await t.drain(); assert.equal(t.sent.length, 2);
});
test('HTTP 回扫发现缺失及区块哈希审计均可撤销事件', async () => {
  const s = init(), t = transport(s); range(s, [bind()]); await t.drain(); range(s, [], 101, 101); await t.drain(); assert.equal(t.patched.length, 1);
  const s2 = init(); range(s2, [bind()]); await auditVaultUi(s2, { rpc: async () => ({ hash: h(999) }) });
  assert.equal(Object.values(s2.events)[0].revoked, true);
});
test('审计 RPC 失败只显示异常，不撤销有效绑定', async () => {
  const s = init(); range(s, [bind()]); await auditVaultUi(s, { rpc: async () => { throw Error('429'); } });
  assert.equal(Object.values(s.events)[0].revoked, false); assert.match(vaultUiStatus(s).error, /429/);
});
test('历史补查查工厂创建边界后分页，旧代币不触发新币卡，后台补充原卡', async () => {
  const s = init(), t = transport(s); range(s, [bind()]); await t.drain();
  const old = token(99, 1, 8), requests = [];
  const rpc = async (method, params) => {
    requests.push([method, params]);
    if (method === 'eth_getCode') return Number(params[1]) < 98 ? '0x' : '0x01';
    if (method === 'eth_getLogs') return [old];
    throw Error('no metadata in history test');
  };
  for (let i = 0; i < 15 && !s.histories[factory].complete; i++) await enrichVaultUi(s, { rpc, portal });
  assert.equal(s.histories[factory].complete, true);
  const filter = requests.find(([m]) => m === 'eth_getLogs')[1][0]; assert.equal(filter.fromBlock, '0x62');
  assert.deepEqual(filter.topics, [VAULT_TOKEN_TOPIC, null, null, fixture.topics[2]]);
  await t.drain(); assert.equal(t.sent.length, 1); assert.equal(t.patched.length, 1); assert.match(t.patched[0].content, /已查到 1 个/);
  assert.ok(t.patched[0].content.includes(addr(8)));
});
test('历史节点不支持 archive 时不假报零代币，重启仍保留补查进度', async () => {
  const s = init(); range(s, [bind()]); await enrichVaultUi(s, { portal, rpc: async () => { throw Error('archive unavailable'); } });
  const copy = JSON.parse(JSON.stringify(s)); assert.equal(copy.histories[factory].phase, 'recent');
  const t = transport(copy); await t.drain(); assert.match(t.sent[0].content, /非完整数量/); assert.match(t.sent[0].content, /恢复后补充原卡/);
});
test('历史截断或错工厂响应不推进分页', async () => {
  const s = init(); range(s, [bind()]); Object.assign(s.histories[factory], { phase: 'logs', cursor: 90 });
  await enrichVaultUi(s, { portal, rpc: async () => [{ ...token(99, 2), topics: [VAULT_TOKEN_TOPIC, h(1), h(2), h(3)] }] });
  assert.equal(s.histories[factory].cursor, 90); assert.match(s.histories[factory].error, /范围不一致/);
});
test('历史列表 <=10 全部、>10 最近3，完整地址、清理富文本注入', () => {
  const s = init(); range(s, [bind(120)], 101, 120); const b = Object.values(s.events)[0];
  for (let n = 1; n <= 11; n++) { const e = decodeVaultUiLog(token(100 + n, 2, n), portal); s.events[e.key] = e; }
  s.histories[factory].complete = true;
  let card = buildVaultUiCard(s, { event: b, binding: b }); assert.match(card.content, /已查到 11 个/);
  assert.ok(card.content.includes(addr(11))); assert.ok(!card.content.includes(`\n${addr(8)}\n`)); assert.equal((card.content.match(/TaxInfo/g) || []).length, 3);
  const first = Object.values(s.events).find(e => e.token === addr(11)); delete s.events[first.key];
  card = buildVaultUiCard(s, { event: b, binding: b }); assert.equal((card.content.match(/TaxInfo/g) || []).length, 10);
  s.metadata[`${addr(10)}:${b.key}`] = { name: '<at id=all>**injected**', symbol: 'T', scope: 1 };
  card = buildVaultUiCard(s, { event: b, binding: b }); assert.ok(!card.content.includes('<at')); assert.ok(!card.content.includes('**')); assert.match(card.content, /专属 UI 覆盖/);
});
test('名称和有效 UI 来自只读解析，覆盖优先级准确，重复调度单飞', async () => {
  const s = init(); range(s, [bind(), token(101, 2)]); s.histories[factory].complete = true;
  let calls = 0;
  const rpc = async (_method, params) => { calls++; const data = params[0].data;
    if (data === '0x06fdde03' || data === '0x95d89b41') return '0x' + w(32) + encodedText('test');
    return '0x' + w(96) + w(2) + w(addr(1002)) + w(1) + w(1) + w(128) + w(99) + encodedText('private-ui');
  };
  await Promise.all([enrichVaultUi(s, { rpc, portal }), enrichVaultUi(s, { rpc, portal })]);
  assert.equal(calls, 3); const t = transport(s); await t.drain(); assert.match(t.sent[1].content, /专属 UI 覆盖工厂 UI/);
});

test('archive 失败改用近期分段日志；部分结果不冒充完整，达到边界后退避', async () => {
  const s = {}; initializeVaultUi(s, 300000); range(s, [bind(300001)], 300001, 300001);
  let requests = 0;
  await enrichVaultUi(s, { portal, rpc: async () => { throw Error('missing trie node'); } });
  assert.equal(s.histories[factory].phase, 'recent');
  await enrichVaultUi(s, { portal, rpc: async (method, [filter]) => {
    requests++; assert.equal(method, 'eth_getLogs'); assert.ok(Number(filter.toBlock) - Number(filter.fromBlock) < 3000);
    return [token(300000, 2, 22)];
  } });
  assert.equal(requests, 1); assert.equal(s.histories[factory].complete, undefined);
  const t = transport(s); await t.drain(); assert.match(t.sent[0].content, /已查到 1 个（历史补查中/); assert.match(t.sent[0].content, /查询暂时受限/);
  const h = s.histories[factory]; h.recentCursor = h.recentFloor; s.enrichTurn = 'history';
  await enrichVaultUi(s, { portal, now: () => 100, rpc: async () => [] });
  assert.equal(h.complete, undefined); assert.equal(s.histories[factory].phase, 'verify'); assert.equal(s.histories[factory].nextAt, 3600100);
});
test('可验证的部署边界只查一次，不依赖 archive 状态', async () => {
  const s = init(); range(s, [bind()]); let fetches = 0, calls = 0;
  const options = { portal, fetchDeployment: async () => { fetches++; return { block: 98, source: 'fixture' }; },
    rpc: async (method, [filter]) => { calls++; assert.equal(method, 'eth_getLogs'); assert.equal(filter.fromBlock, '0x62'); return []; } };
  await enrichVaultUi(s, options); await enrichVaultUi(s, options);
  assert.equal(fetches, 1); assert.equal(calls, 1); assert.equal(s.histories[factory].complete, true);
});
test('名称失败不会遮蔽成功的 UI 优先级核验', async () => {
  const s = init(); range(s, [bind(), token(101, 2)]); s.histories[factory].complete = true;
  await enrichVaultUi(s, { portal, rpc: async (_m, [call]) => {
    if (call.data === '0x06fdde03') throw Error('no name');
    if (call.data === '0x95d89b41') return '0x' + w(32) + encodedText('T');
    return '0x' + w(96) + w(3) + w(factory) + w(1) + w(1) + w(128) + w(9) + encodedText('ui/v1');
  } });
  const t = transport(s); await t.drain(); assert.match(t.sent[1].content, /本次工厂 UI/); assert.match(vaultUiStatus(s).error, /no name/);
});
test('生产扫描接线：原查询复用新增主题，激活后事件进入独立队列', async () => {
  process.env.FLAP_MONITOR_TEST = '1';
  const { __testables: t } = await import('./monitor.mjs');
  const s = { registryMonitor: { lastBlock: 99 } }; let head = 100, logs = [], query;
  const options = { sendCardFn: async () => { throw Error('不应发送注册卡'); }, persistStateFn: () => {},
    rpcCallFn: async (method, params) => { if (method === 'eth_blockNumber') return '0x' + head.toString(16); query = params[0]; return logs; } };
  await t.checkFlapRegistryLogs(s, options);
  head = 101; logs = [bind()]; await t.checkFlapRegistryLogs(s, options);
  assert.ok(query.topics[0].includes(ARTIFACT_BINDING_TOPIC)); assert.ok(query.topics[0].includes(VAULT_TOKEN_TOPIC));
  assert.equal(s.vaultUiMonitor.activationBlock, 100); assert.equal(s.vaultUiMonitor.lastBlock, 101);
  assert.equal(vaultUiStatus(s.vaultUiMonitor).pending, 1);
  assert.equal(s.registryMonitor.lastBlock, 101); assert.equal(t.CONFIG.registryMonitor.intervalMs, 1000);
});
