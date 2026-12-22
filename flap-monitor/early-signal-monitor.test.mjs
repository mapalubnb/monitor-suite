import './safe-4337.test.mjs';
import test from "node:test";
import { classifyTransferNoise, POISON_TRANSFER_TOKENS } from './transfer-noise.mjs';
import assert from "node:assert/strict";
import { readFileSync, writeFileSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createEarlySignalState, decodeEarlyReceipt, ingestCowOrders, earlyAssetStage, syncEarlyProposals, applyEarlyHistoryPolicy,
  rewindEarlySignals, scanEarlyChain, refreshEarlyAssets, buildEarlySignalContent, loadEarlySignalState,
  saveEarlySignalState, acknowledgeEarlySignals, runEarlySignalScan, earlyLogFilters, recoverEarlyTokenCapacity,
  processEarlyReceiptHints, shouldPrioritizeEarlyLog, scanAddressDiscovery } from "./early-signal-monitor.mjs";
import { extractFlapProposalActions, DEFAULT_FLAP_ADMIN_SAFES } from "./safe-proposal-monitor.mjs";
import { ENTRY_POINT_V07 } from './erc4337-codec.mjs';
import { DEX, COW_SETTLEMENT, EXECUTION_WALLETS, CORE_SAFES, ALLOWANCE_MODULE } from "./early-signal-catalog.mjs";
import { TOPICS } from "./early-signal-topics.mjs";
import { decodeOperationalCall } from "./operational-call-codec.mjs";
import { planCardParts } from '../shared/feishu-client.mjs';
import { safeReceiptPayment, summarizeEarlyOperations } from './early-operation-summary.mjs';
import { earlyNotificationPriority } from './early-signal-notifications.mjs';
import { observationAddresses, OBSERVATION_WALLETS, RELATED_SAFES } from './early-signal-catalog.mjs';
import { establishObservationCoverage, observeAddressTransaction } from './address-observation.mjs';
import { readEarlySignalSnapshot } from './early-signal-storage.mjs';

test('提前信号旧状态原子分片，游标增量保留未变事件及原插入顺序', () => {
  const dir = mkdtempSync(join(tmpdir(), 'early-state-shards-')), file = join(dir, 'early-signal-state.json');
  try {
    const state = createEarlySignalState();
    state.events = Object.fromEntries(Array.from({ length: 280 }, (_, i) => [`e${i}`, { id: `e${i}`, detail: '原始证据'.repeat(200), blockNumber: i }]));
    state.pendingChanges = [state.events.e279];
    state.cursor = 10;
    writeFileSync(file, JSON.stringify(state));
    saveEarlySignalState(file, state);
    const first = JSON.parse(readFileSync(file, 'utf8'));
    assert.equal(first._earlyEventChunks, 3);
    assert.ok(first._snapshotFields._earlyEventChunk_0);
    assert.deepEqual(readEarlySignalSnapshot(file), state);
    delete state.events.e0;
    state.events.e279 = { ...state.events.e279, detail: '同一事件的已确认更新' };
    state.cursor = 11;
    mkdirSync(file + '.tmp');
    assert.throws(() => saveEarlySignalState(file, state));
    assert.equal(readEarlySignalSnapshot(file).cursor, 10);
    rmSync(file + '.tmp', { recursive: true });
    saveEarlySignalState(file, state);
    const second = JSON.parse(readFileSync(file, 'utf8'));
    assert.equal(second._snapshotFields._earlyEventChunk_1, first._snapshotFields._earlyEventChunk_1);
    const reloaded = readEarlySignalSnapshot(file);
    assert.deepEqual(Object.keys(reloaded.events), Object.keys(state.events));
    assert.deepEqual(reloaded, state);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('重组使归档中的孤块公共池事件失效并保留原证据', () => {
  const state = createEarlySignalState();
  const stable = { id: 'stable', kind: 'poolCreated', blockNumber: 99 };
  const orphan = { id: 'orphan', kind: 'liquidityAdded', blockNumber: 100 };
  state.cursor = 110;
  state.realtimeCursor = 111;
  state.events = { stable };
  state.publicPoolArchive = { archivedAt: new Date(1000).toISOString(), events: { stable, orphan } };
  rewindEarlySignals(state, 100, 2000);
  assert.deepEqual(state.publicPoolArchive.events.stable, stable);
  assert.equal(state.publicPoolArchive.events.orphan.revertedAt, new Date(2000).toISOString());
  assert.equal(state.publicPoolArchive.events.orphan.blockNumber, 100);
  assert.equal(state.cursor, 99);
  assert.equal(state.realtimeCursor, 99);
  assert.match(state.pendingChanges[0].detail, /撤回 1 条/);
});

const coverageFixture = JSON.parse(readFileSync(new URL('./fixtures/address-coverage-20261017.json', import.meta.url)));
test('关联覆盖：所有者与资金观察地址有效，真实 Safe 调拨不提升官方准备状态', () => {
  assert.equal(new Set(OBSERVATION_WALLETS.map(x => x.toLowerCase())).size, 26);
  assert.equal(observationAddresses().length, 28);
  const sample = coverageFixture.samples[0], state = createEarlySignalState();
  const originalCursor = state.cursor;
  establishObservationCoverage(state, {}, Number(sample.receipt.blockNumber));
  const events = decodeEarlyReceipt(sample.receipt, state, { transaction: sample.transaction });
  assert.equal(events.filter(e => e.kind === 'addressObservation').length, 1);
  assert.match(events[0].detail, /3.1 BNB/);
  assert.match(events[0].detail, /24160dfca52f12017338932dece5c85c4f971aeb/);
  assert.doesNotMatch(buildEarlySignalContent(events, state), /\[\[0x/);
  assert.equal(Object.keys(state.stages).length, 0);
  assert.equal(Object.keys(state.positions).length, 0);
  assert.equal(state.cursor, originalCursor);
  assert.equal(decodeEarlyReceipt(sample.receipt, state, { transaction: sample.transaction }).length, 0);
  assert.ok(JSON.stringify(earlyLogFilters(state, {})).includes(RELATED_SAFES[0].toLowerCase()));
});
test('观察层新增起点持久化，不回放旧交易，不改历史放弃记录', () => {
  const sample = coverageFixture.samples[0], state = createEarlySignalState();
  state.abandonedHistory = [{ from: 1, to: 100 }];
  const head = Number(sample.receipt.blockNumber) + 1;
  establishObservationCoverage(state, {}, head);
  const restored = JSON.parse(JSON.stringify(state));
  establishObservationCoverage(restored, {}, head + 100);
  assert.equal(restored.observationCoverage[RELATED_SAFES[0].toLowerCase()], head);
  assert.deepEqual(observeAddressTransaction(sample.receipt, sample.transaction, restored, {}, new Set()), []);
  assert.deepEqual(restored.abandonedHistory, state.abandonedHistory);
});
test('真实投毒日志不能冒充签名者主动交易，回执身份不匹配不采纳', () => {
  const sample = coverageFixture.samples[3], state = createEarlySignalState();
  establishObservationCoverage(state, {}, 0);
  assert.deepEqual(observeAddressTransaction(sample.receipt, sample.transaction, state, {}, new Set()), []);
  const valid = coverageFixture.samples[0];
  assert.deepEqual(observeAddressTransaction(valid.receipt, { ...valid.transaction, blockHash: '0x' + 'ab'.repeat(32) }, state, {}, new Set()), []);
});
test('真实新增 Safe owner 进入待核验候选，不自动成为执行钱包', () => {
  const sample = coverageFixture.samples[1], state = createEarlySignalState();
  const events = decodeEarlyReceipt(sample.receipt, state, { transaction: sample.transaction,
    config: { safes: CORE_SAFES.map(([a]) => a) } });
  assert.ok(events.some(e => e.kind === 'safeOperation'));
  assert.ok(state.candidates['0x01be21a32c281e98ef239b89ce9e7b1baba2abcd']);
  assert.equal(Object.keys(state.positions).length, 0);
});

const history = JSON.parse(readFileSync(new URL("./fixtures/early-signal-history.json", import.meta.url)));
const TOKEN = "0x4ebf5fd25b02022afad96e2fa25da54a246fded0";
const OWNER = EXECUTION_WALLETS[0].toLowerCase();
const POOL = "0x8ac8737d04a8cbcb7e86b98235778b6c0906950c";
const nowMs = Date.parse("2026-09-25T02:08:00Z");
const word = x => (typeof x === "string" ? x.replace(/^0x/, "") : BigInt(x).toString(16)).padStart(64, "0");
const topic = x => "0x" + word(x);
const BH = "0x" + "ab".repeat(32);
const TX = "0x" + "cd".repeat(32);
const log = (address, topics, data, index = 0) => ({ address, topics, data, blockNumber: "0x64", blockHash: BH, transactionHash: TX, logIndex: `0x${index.toString(16)}` });
const receipt = logs => ({ status: "0x1", from: OWNER, blockNumber: "0x64", blockHash: BH, transactionHash: TX, logs });

const ewyb = JSON.parse(readFileSync(new URL('./fixtures/ewyb-executor.json', import.meta.url)));
test('EWYB 真实业务链路：收币与授权准备、加池及 LP NFT 纳入即时监控', () => {
  const state = createEarlySignalState(); state.tokens[ewyb.token] = { effectiveEnabled: false };
  for (const [i, r] of ewyb.receipts.entries()) {
    const changes = decodeEarlyReceipt(r, state, { nowMs });
    assert.equal(earlyNotificationPriority(changes, state, nowMs), 'immediate');
    if (i < 2) {
      assert.ok(changes.some(e => e.liquidityPreparation === (i === 0 ? 'funding' : 'approval')));
      assert.match(buildEarlySignalContent(changes, state), /准备.*｜/);
      assert.match(buildEarlySignalContent(changes, state), /不代表已加池或已开放/);
    } else {
      assert.ok(changes.some(e => e.kind === 'liquidityAdded' && e.poolRelevance === 'related'));
      assert.equal(state.positions[`${DEX.v3Positions}:7668265`].owner, ewyb.wallet);
      assert.equal(state.pools['0xc60ed5b770e8a3abd60ee9ed10faa0aee577a66b'].officialOperation, true);
      assert.match(buildEarlySignalContent(changes, state), /增加流动性/);
    }
  }
  const filters = JSON.stringify(earlyLogFilters(state, { subscriptionMode: true }));
  assert.ok(filters.includes(ewyb.wallet.slice(2)));
  assert.ok(filters.includes(word(7668265)));
});

test('未加入执行钱包时仍归公共池，未知收币与已开放资产不误标准备', () => {
  const state = createEarlySignalState(); state.tokens[ewyb.token] = { effectiveEnabled: false };
  const oldConfig = { wallets: [EXECUTION_WALLETS[0]] };
  const changes = decodeEarlyReceipt(ewyb.receipts[2], state, { config: oldConfig, nowMs });
  assert.equal(earlyNotificationPriority(changes, state, nowMs), 'public');
  const funding = decodeEarlyReceipt(ewyb.receipts[0], state, { config: oldConfig, nowMs });
  assert.ok(funding.every(e => !e.liquidityPreparation));
  const opened = createEarlySignalState(); opened.tokens[ewyb.token] = { effectiveEnabled: true };
  for (const r of ewyb.receipts.slice(0, 2)) assert.ok(decodeEarlyReceipt(r, opened, { nowMs }).every(e => !e.liquidityPreparation));
  const revoked = structuredClone(ewyb.receipts[1]);
  for (const l of revoked.logs) if (l.topics[0] === TOPICS.Approval) l.data = topic(0);
  const fresh = createEarlySignalState();
  assert.ok(decodeEarlyReceipt(revoked, fresh, { nowMs }).every(e => !e.liquidityPreparation));
});

test('已核验回执可静默补齐持有仓位与池订阅，不重新推送历史加池', () => {
  const state = createEarlySignalState(); state.tokens[ewyb.token] = { effectiveEnabled: false };
  decodeEarlyReceipt(ewyb.receipts[2], state, { config: { wallets: [EXECUTION_WALLETS[0]] }, nowMs });
  acknowledgeEarlySignals(state, state.pendingChanges.map(e => e.id));
  decodeEarlyReceipt(ewyb.receipts[2], state, { nowMs, silent: true });
  assert.equal(state.pendingChanges.length, 0);
  assert.equal(state.positions[`${DEX.v3Positions}:7668265`].owner, ewyb.wallet);
  assert.equal(state.pools['0xc60ed5b770e8a3abd60ee9ed10faa0aee577a66b'].officialOperation, true);
});

const batchFixture = JSON.parse(readFileSync(new URL('./fixtures/early-batch-fxion.json', import.meta.url)));
test('真实 FXIon 批量操作回放：三笔交易各一张卡，全部原始事件保持不变', () => {
  const groups = Map.groupBy(batchFixture.events, e => e.transactionHash);
  assert.deepEqual([...groups.values()].map(v => v.length), [40, 92, 88]);
  for (const events of groups.values()) {
    const state = { ...createEarlySignalState(), tokens: batchFixture.tokens, pendingChanges: events };
    const before = JSON.stringify(state);
    const body = buildEarlySignalContent(events, state);
    assert.match(body, /批量临时授权与转账/);
    assert.match(body, /授权后额度归零/);
    assert.doesNotMatch(body, /SafeReceived|｜参数|授权对象：/);
    assert.ok(body.includes(events[0].transactionHash));
    assert.equal(planCardParts('Flap 底池提前信号', body, 'orange').length, 1);
    assert.equal(JSON.stringify(state), before);
    if (events.length === 88) {
      assert.match(body, /22 个对象/);
      assert.match(body, /0\.0000000000000202/);
      assert.match(body, /0\.000000000000000928 BNB/);
    }
  }
});

test('混合权限、未知操作和持续授权不被批量摘要吞掉', () => {
  const base = batchFixture.events.filter(e => e.transactionHash === batchFixture.events.at(-1).transactionHash);
  const extras = [
    { ...base[0], id: 'permission', kind: 'authority', detail: '管理员角色变更，必须保留' },
    { ...base[0], id: 'unknown', kind: 'unknown', detail: '未解析 Portal 调用，必须保留' },
    { ...base[0], id: 'new-grant', logIndex: 9999, amount: '99999' },
  ];
  const state = { ...createEarlySignalState(), tokens: batchFixture.tokens };
  const body = buildEarlySignalContent([...base, ...extras], state);
  assert.match(body, /管理员角色变更，必须保留/);
  assert.match(body, /未解析 Portal 调用，必须保留/);
  assert.match(body, /授权对象：/);
  const result = summarizeEarlyOperations([...base, ...extras], state, x => x);
  assert.ok(extras.every(e => result.remaining.includes(e)));
});

test('缺少回款、精度、金额不匹配和日志乱序保留逐项明细，不跨交易合并', () => {
  const base = batchFixture.events.filter(e => e.transactionHash === batchFixture.events[0].transactionHash);
  for (const mode of ['no-return', 'bad-raw', 'no-decimals', 'amount', 'order', 'other-tx']) {
    const rows = structuredClone(base), state = { tokens: structuredClone(batchFixture.tokens) };
    for (const e of rows) {
      if (mode === 'no-return' && e.kind === 'safeOperation') e.kind = 'unknown';
      if (mode === 'bad-raw' && e.raw) e.raw.topics[0] = TOPICS.ChangedThreshold;
      if (mode === 'no-decimals' && e.token) delete state.tokens[e.token].decimals;
      if (mode === 'amount' && e.kind === 'transfer') e.amount = '2000';
      if (mode === 'order' && e.kind === 'transfer') e.logIndex = -1;
      if (mode === 'other-tx' && e.kind === 'transfer') e.transactionHash = TX;
    }
    const result = summarizeEarlyOperations(rows, state, x => x);
    assert.equal(result.summaries.length, 0, mode);
    assert.equal(result.remaining.length, rows.length, mode);
  }
});

test('单独 Safe 收款显示精确 BNB 数量，畸形事件保持待核验原文', () => {
  const event = batchFixture.events.find(e => e.kind === 'safeOperation');
  assert.equal(safeReceiptPayment(event).amount, 46n);
  const body = buildEarlySignalContent([event], createEarlySignalState());
  assert.match(body, /Safe 收款/); assert.match(body, /0\.000000000000000046 BNB/);
  assert.doesNotMatch(body, /SafeReceived|｜参数/);
  assert.equal(safeReceiptPayment({ ...event, raw: { ...event.raw, data: '0x01' } }), null);
});

test('同一对象收到多个资产时不重复归入一笔 BNB 回款', () => {
  const rows = batchFixture.events.filter(e => e.transactionHash === batchFixture.events[0].transactionHash);
  const receiver = rows[0].to;
  const extra = rows.filter(e => e.to === receiver).map(e => ({ ...e, token: TOKEN, id: 'other-' + e.id }));
  const result = summarizeEarlyOperations([...rows, ...extra], { tokens: { ...batchFixture.tokens, [TOKEN]: { decimals: 18 } } }, x => x);
  assert.ok(extra.every(e => result.remaining.includes(e)));
  const payment = rows.find(e => safeReceiptPayment(e)?.from === receiver);
  assert.ok(result.remaining.includes(payment));
  assert.ok(rows.filter(e => e.to === receiver).every(e => result.remaining.includes(e)));
});

test('discovery resumes after a failed address without repeating completed requests', async () => {
  const state = createEarlySignalState(), seen = []; let fail = true;
  const fetchFn = async url => {
    seen.push(url);
    if (fail && seen.length === 3) return { ok: false, status: 429, headers: new Headers() };
    const address = url.match(/\/safes\/(0x[0-9a-fA-F]+)\//)?.[1];
    return { ok: true, json: async () => address ? { address, owners: [], modules: [], threshold: 1 } : { safes: [] } };
  };
  await assert.rejects(scanAddressDiscovery(state, {}, fetchFn, nowMs), /429/);
  const completed = seen.slice(0, 2); fail = false;
  await scanAddressDiscovery(state, {}, fetchFn, nowMs + 60_000);
  for (const url of completed) assert.equal(seen.filter(value => value === url).length, 1);
  assert.equal(state.discoveryProgress, undefined);
  assert.equal(state.lastDiscoveryAt, nowMs + 60_000);
});

test('CoW hung body does not block the next address or accept a late order', async () => {
  const state = createEarlySignalState(); let late;
  const other = '0x' + '12'.repeat(20);
  const config = { mode: 'external', sources: ['cow'], scheduledSource: true, wallets: [OWNER, other], safes: [], timeoutMs: 20 };
  const fetchFn = async url => ({ ok: true, json: () => url.includes(OWNER)
    ? new Promise(resolve => { late = resolve; }) : Promise.resolve([]) });
  await runEarlySignalScan({ state, config, fetchFn, rpcBatch: async () => [], nowMs });
  assert.match(state.health['cow:' + OWNER].lastError, /超时/);
  assert.ok(state.health['cow:' + other].lastSuccessMs >= nowMs);
  late([{ uid: '0x' + 'ab'.repeat(56), owner: OWNER, buyToken: TOKEN, status: 'open', validTo: nowMs / 1000 + 600 }]);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(Object.keys(state.orders).length, 0);
  await runEarlySignalScan({ state, config, fetchFn: async () => ({ ok: true, json: async () => [] }), rpcBatch: async () => [], nowMs: nowMs + 10000 });
  assert.equal(state.health['cow:' + OWNER].lastError, '');
});

test('chain commit preserves in-progress discovery pagination for retry', async () => {
  const state = createEarlySignalState(); let resume, count = 0;
  const discovery = scanAddressDiscovery(state, { timeoutMs: 1000 }, async url => {
    if (++count === 1) await new Promise(resolve => { resume = resolve; });
    if (count === 2) throw new Error('temporary failure');
    const address = url.match(/\/safes\/(0x[0-9a-fA-F]+)\//)?.[1];
    return { ok: true, json: async () => ({ address, owners: [], modules: [], threshold: 1 }) };
  }, nowMs);
  while (!resume) await new Promise(resolve => setImmediate(resolve));
  const progress = state.discoveryProgress;
  const rpc = async calls => calls.map(c => ({ eth_chainId: '0x38', eth_blockNumber: '0x65', eth_getBlockByNumber: { hash: BH, transactions: [] }, eth_getLogs: [] })[c.method]);
  await scanEarlyChain(state, { realtime: true, nativeTransactions: false }, rpc, nowMs);
  assert.equal(state.discoveryProgress, progress);
  resume(); await assert.rejects(discovery, /temporary failure/);
  assert.equal(state.discoveryProgress.safes.length, 1);
});

test('a later chain commit cannot overwrite pool evidence learned during RPC awaits', async () => {
  const state = createEarlySignalState(); state.cursor = 99;
  state.pools[POOL] = { address: POOL, tokens: [TOKEN, OWNER], officialOperation: false };
  let blockReads = 0;
  const rpc = async calls => calls.map(c => {
    if (c.method === 'eth_getBlockByNumber' && ++blockReads === 2) state.pools[POOL].officialOperation = true;
    return { eth_chainId: '0x38', eth_blockNumber: '0x65', eth_getBlockByNumber: { hash: BH, transactions: [] }, eth_getLogs: [] }[c.method];
  });
  await scanEarlyChain(state, { confirmations: 1, nativeTransactions: false }, rpc, nowMs);
  assert.equal(state.pools[POOL].officialOperation, true);
});

test('replayed pool creation retains verified official liquidity evidence', () => {
  const state = createEarlySignalState();
  state.pools[POOL] = { address: POOL, tokens: [TOKEN, OWNER], officialOperation: true, verified: true };
  const pair = log(DEX.v2Factory, [TOPICS.PairCreated, topic(TOKEN), topic(OWNER)], '0x' + word(POOL) + word(1));
  decodeEarlyReceipt({ ...receipt([pair]), from: '0x' + '12'.repeat(20) }, state, { nowMs });
  assert.equal(state.pools[POOL].officialOperation, true);
  assert.equal(state.pools[POOL].verified, true);
});

test('outbox capacity must fail an incoming transfer scan instead of silently skipping it', () => {
  const state = createEarlySignalState();
  state.pendingChanges = Array.from({ length: 2000 }, (_, id) => ({ id: String(id) }));
  const stranger = '0x' + '12'.repeat(20);
  const transfer = log(TOKEN, [TOPICS.Transfer, topic(stranger), topic(OWNER)], '0x' + word(1));
  assert.throws(() => decodeEarlyReceipt({ ...receipt([transfer]), from: stranger }, state, { nowMs }), /通知积压/);
  assert.equal(Object.keys(state.events).length, 0);
});

test('discovery uses the credential pool and shares account cooldowns with proposals', async () => {
  const state = createEarlySignalState(), safeState = {}, headers = [];
  const fetchFn = async (_url, options) => {
    headers.push(new Headers(options.headers).get('Authorization'));
    if (headers.length === 1) return { ok: false, status: 429, headers: new Headers({ 'retry-after': '60' }) };
    return { ok: true, status: 200, headers: new Headers(), json: async () => ({ address: 'invalid' }) };
  };
  await runEarlySignalScan({ state, safeState, config: { mode: 'external', sources: ['discovery'], safeApiKeys: ['first', 'second'] }, rpcBatch: async () => [], fetchFn });
  assert.deepEqual(headers, ['Bearer first', 'Bearer second']);
  assert.equal(Object.keys(safeState.apiAccounts).length, 2);
  assert.ok(Object.values(safeState.apiAccounts).some(account => account.apiNextAttemptAtMs > Date.now()));
});

test("fast receipt lane waits for confirmations, deduplicates replay and never advances scan cursor", async () => {
  const state = createEarlySignalState(), r = history.liquidityReceipt;
  const block = Number(r.blockNumber);
  state.cursor = block - 1; state.chainBaselineAt = new Date(nowMs).toISOString();
  const hints = [{ transactionHash: r.transactionHash, blockNumber: r.blockNumber }];
  let latest = block;
  const rpc = async calls => calls.map(c => ({ eth_chainId: "0x38", eth_blockNumber: `0x${latest.toString(16)}`,
    eth_getTransactionReceipt: r, eth_getBlockByNumber: { hash: r.blockHash }, eth_call: "0x", eth_getLogs: r.logs })[c.method]);
  const waiting = await processEarlyReceiptHints(state, hints, { confirmations: 1 }, rpc, nowMs);
  assert.equal(waiting.processed.length, 0);
  assert.equal(state.pendingChanges.length, 0);
  latest++;
  const result = await processEarlyReceiptHints(state, hints, { confirmations: 1 }, rpc, nowMs);
  assert.equal(result.processed.length, 1);
  assert.ok(result.tokens.includes(TOKEN));
  assert.equal(state.cursor, block - 1);
  assert.equal(state.fastBlocks[block], r.blockHash.toLowerCase());
  const count = state.pendingChanges.length;
  await processEarlyReceiptHints(state, hints, { confirmations: 1 }, rpc, nowMs);
  await scanEarlyChain(state, { confirmations: 1, nativeTransactions: false }, rpc, nowMs);
  assert.equal(state.pendingChanges.length, count);
  assert.equal(state.cursor, block);
  assert.equal(Object.keys(state.fastBlocks).length, 0);
});

test("out-of-order HTTP backfill cannot overwrite the latest fast-lane liquidity stage", () => {
  const state = createEarlySignalState();
  state.events.new = { kind: "liquidityRemoved", token: TOKEN, blockNumber: 102, logIndex: 1 };
  state.events.old = { kind: "liquidityAdded", token: TOKEN, blockNumber: 101, logIndex: 3 };
  assert.equal(earlyAssetStage(state, TOKEN), "observation");
});

test("fast receipt anchors detect reorg before HTTP cursor reaches that block", async () => {
  const state = createEarlySignalState(), r = history.liquidityReceipt;
  const block = Number(r.blockNumber);
  state.cursor = block - 1; state.chainBaselineAt = new Date(nowMs).toISOString();
  state.fastBlocks[block] = r.blockHash.toLowerCase();
  decodeEarlyReceipt(r, state, { nowMs });
  const rpc = async calls => calls.map(c => ({ eth_chainId: "0x38", eth_blockNumber: `0x${(block + 1).toString(16)}`,
    eth_getBlockByNumber: { hash: BH } })[c.method]);
  await processEarlyReceiptHints(state, [], { confirmations: 1 }, rpc, nowMs);
  assert.equal(Object.keys(state.fastBlocks).length, 0);
  assert.ok(state.pendingChanges.some(e => e.kind === "reorg"));
  assert.equal(state.pendingChanges.some(e => e.kind === "liquidityAdded"), false);
  assert.equal(state.cursor, block - 129);
});

test("unrelated global pool logs stay off the fast lane until a token becomes relevant", () => {
  const state = createEarlySignalState();
  const event = { topics: [TOPICS.PoolCreated, topic(TOKEN), topic(OWNER)] };
  assert.equal(shouldPrioritizeEarlyLog(event, state), false);
  state.tokens[TOKEN] = {};
  assert.equal(shouldPrioritizeEarlyLog(event, state), true);
  assert.equal(shouldPrioritizeEarlyLog({ topics: [TOPICS.Transfer] }, state), true);
});

test("asset-only external pass never calls the slow CoW or discovery endpoints", async () => {
  const state = createEarlySignalState();
  await runEarlySignalScan({ state, config: { mode: "external", sources: ["assets"] }, nowMs,
    rpcBatch: async () => { throw new Error("no assets need RPC"); },
    fetchFn: async () => { throw new Error("unexpected external request"); } });
  assert.equal(state.health.assets.lastError, "");
  assert.equal(state.health.discovery, undefined);
});

test("unrelated pool discovery never expands recurring log filters", () => {
  const state = createEarlySignalState();
  state.pools[POOL] = { address: POOL, tokens: [TOKEN] };
  assert.equal(earlyLogFilters(state).some(f => Array.isArray(f.address) && f.address.includes(POOL)), false);
  state.tokens[TOKEN] = { address: TOKEN };
  assert.equal(earlyLogFilters(state).some(f => Array.isArray(f.address) && f.address.includes(POOL)), true);
});

test("failed initial chain scan retains null bootstrap cursor", async () => {
  const state = createEarlySignalState();
  const rpc = async calls => {
    if (calls.some(c => c.method === "eth_getLogs")) throw new Error("timeout");
    return calls.map(c => ({ eth_chainId: "0x38", eth_blockNumber: "0x65", eth_getBlockByNumber: { hash: BH, transactions: [] } })[c.method]);
  };
  await assert.rejects(scanEarlyChain(state, { confirmations: 1, nativeTransactions: false }, rpc, nowMs), /timeout/);
  assert.equal(state.cursor, null);
  assert.equal(state.pendingChanges.length, 0);
});

test("candidate discovery continues past 500 while the RPC pass stays bounded", async () => {
  const state = createEarlySignalState();
  for (let i = 1; i <= 500; i++) state.tokens['0x' + i.toString(16).padStart(40, '0')] = { address: i };
  decodeEarlyReceipt(history.liquidityReceipt, state, { nowMs, transaction: history.liquidityTransaction });
  assert.ok(Object.keys(state.tokens).length > 500);
  assert.ok(state.tokens[TOKEN]);
  assert.ok(state.pendingChanges.some(e => e.token === TOKEN));
  assert.equal(state.health.capacity, undefined);
  let batches = 0;
  await refreshEarlyAssets(state, {}, async calls => {
    batches++; assert.equal(calls.length, 3);
    return ['0x', '0x' + '0'.repeat(320), '0x' + '0'.repeat(64)];
  }, nowMs);
  assert.equal(batches, 10);
  assert.equal(state.assetCursor, 10);
});

test('capacity recovery uses eligible retained evidence, preserving history, timestamps and outbox', () => {
  const state = createEarlySignalState();
  const address = n => '0x' + n.toString(16).padStart(40, '0');
  state.health.capacity = { lastError: '候选资产达到 500 个，新资产仅保留事件，需审查名单' };
  state.cursor = 100; state.historyEndBlock = 100;
  state.tokens[address(1)] = { firstSeenAt: 'old', effectiveEnabled: true };
  const e = { kind: 'transfer', token: address(2), from: CORE_SAFES[0][0], to: address(99), source: 'chain', observedAt: new Date(nowMs).toISOString() };
  state.events = { old: { ...e, token: address(1) }, valid: e,
    later: { ...e, observedAt: new Date(nowMs + 10).toISOString() },
    passive: { ...e, token: address(3), from: address(98), to: CORE_SAFES[0][0], passiveIncoming: true },
    observation: { ...e, token: address(4), observationOnly: true },
    reverted: { ...e, token: address(5), revertedAt: e.observedAt },
    public: { ...e, token: address(6), kind: 'poolCreated', poolRelevance: 'public' },
    cow: { ...e, token: address(7), buyToken: address(7), kind: 'order', source: 'cow' },
    vault: { ...e, token: address(8), kind: 'wrap' } };
  state.publicPoolArchive = { events: { archived: { ...e, token: address(9), poolRelevance: 'related' } } };
  state.pendingChanges = [e]; state.proposalVersions = { p: 'original' };
  const before = structuredClone(state);
  assert.equal(recoverEarlyTokenCapacity(state, nowMs), 3);
  assert.equal(recoverEarlyTokenCapacity(state, nowMs + 1), 0);
  assert.deepEqual(state.tokens[address(1)], before.tokens[address(1)]);
  assert.equal(state.tokens[address(2)].firstSeenAt, e.observedAt);
  assert.equal(state.tokens[address(2)].lastSeenAt, new Date(nowMs + 10).toISOString());
  for (const n of [3,4,5,6,9]) assert.equal(state.tokens[address(n)], undefined);
  for (const key of ['events','publicPoolArchive','pendingChanges','proposalVersions','cursor','historyEndBlock']) assert.deepEqual(state[key], before[key]);
  assert.equal(state.health.capacity, undefined);
});

test('unchanged Safe proposal restores a capacity-dropped asset without replay', () => {
  const state = createEarlySignalState();
  const safeState = { proposals: { p: { key: 'p', status: 'pending', actions: [{ quoteToken: TOKEN }] } } };
  syncEarlyProposals(state, safeState, nowMs);
  const versions = structuredClone(state.proposalVersions);
  delete state.tokens[TOKEN];
  syncEarlyProposals(state, safeState, nowMs + 1);
  assert.ok(state.tokens[TOKEN]);
  assert.deepEqual(state.proposalVersions, versions);
  assert.equal(state.pendingChanges.length, 0);
});

test("CoW cancellation, reopening and expiry each retain their lifecycle event", () => {
  const original = history.orders.find(o => o.creationDate.startsWith("2026-09-25T01:33"));
  const state = createEarlySignalState();
  const order = { ...original, status: "open", validTo: nowMs / 1000 + 600 };
  ingestCowOrders(state, OWNER, [order], { nowMs });
  ingestCowOrders(state, OWNER, [{ ...order, status: "cancelled" }], { nowMs: nowMs + 1 });
  ingestCowOrders(state, OWNER, [order], { nowMs: nowMs + 2 });
  assert.equal(state.pendingChanges.length, 3);
  ingestCowOrders(state, OWNER, [order], { nowMs: nowMs + 601000 });
  assert.equal(state.orders[order.uid].status, "expired");
  assert.equal(earlyAssetStage(state, order.buyToken), "observation");
});

test("real wPOPMTx pool creation/mint is preparation, not opening; replay is idempotent", () => {
  const state = createEarlySignalState();
  decodeEarlyReceipt(history.liquidityReceipt, state, { nowMs, transaction: history.liquidityTransaction });
  assert.deepEqual(state.pools[POOL].tokens, [TOKEN, "0x55d398326f99059ff775485246999027b3197955"]);
  assert.equal(earlyAssetStage(state, TOKEN), "prepared");
  assert.ok(state.pendingChanges.some(x => x.kind === "liquidityAdded" && x.token === TOKEN));
  const count = state.pendingChanges.length;
  decodeEarlyReceipt(history.liquidityReceipt, state, { nowMs });
  assert.equal(state.pendingChanges.length, count);
  assert.match(buildEarlySignalContent(state.pendingChanges, state), /开放未确认/);
});

test("historical LP batch exposes all 58 transfers and allowance proposal identifies delegate", () => {
  const lp = history.proposals.find(x => x.nonce === 73);
  const actions = extractFlapProposalActions(lp, { includeOperations: true });
  assert.equal(actions.filter(x => x.kind === "positionTransfer").length, 58);
  assert.ok(actions.every(x => x.recipient === OWNER));
  const allowance = extractFlapProposalActions(history.proposals.find(x => x.nonce === 147), { includeOperations: true });
  assert.ok(allowance.some(x => x.kind === "module"));
  assert.ok(allowance.some(x => x.kind === "allowance" && x.amount === "200000000000000000000"));
  assert.equal(DEFAULT_FLAP_ADMIN_SAFES.length, 8);
});

test("real CoW order lifecycle discovers buying target before opening without replaying bootstrap history", () => {
  const order = history.orders.find(o => o.creationDate.startsWith("2026-09-25T01:33"));
  const state = createEarlySignalState();
  ingestCowOrders(state, OWNER, [order], { nowMs, bootstrap: true });
  assert.equal(state.pendingChanges.length, 0);
  const active = { ...order, status: "open", executedSellAmount: "0", executedBuyAmount: "0", validTo: nowMs / 1000 + 600 };
  ingestCowOrders(state, OWNER, [active], { nowMs });
  assert.equal(earlyAssetStage(state, active.buyToken), "stocking");
  ingestCowOrders(state, OWNER, [{ ...active, status: "cancelled" }], { nowMs: nowMs + 1 });
  assert.equal(earlyAssetStage(state, active.buyToken), "observation");
  assert.throws(() => ingestCowOrders(state, OWNER, [{ ...active, owner: TOKEN }], { nowMs }), /owner/);
});

test("route alone never signals proposed opening; replacement removes opening expectation", () => {
  const state = createEarlySignalState();
  const p = { key: "p", quoteToken: TOKEN, actions: [{ kind: "route", quoteToken: TOKEN }], status: "ready", confirmations: 2, required: 2, safeTxHash: TX };
  syncEarlyProposals(state, { proposals: { p } }, nowMs);
  assert.equal(earlyAssetStage(state, TOKEN), "observation");
  p.actions.push({ kind: "configuration", quoteToken: TOKEN, config: { enabled: 1 } });
  p.confirmations = 3;
  syncEarlyProposals(state, { proposals: { p } }, nowMs + 1);
  assert.equal(earlyAssetStage(state, TOKEN), "signed");
  p.status = "invalidated";
  syncEarlyProposals(state, { proposals: { p } }, nowMs + 2);
  assert.equal(earlyAssetStage(state, TOKEN), "observation");
});

test("malformed and delegatecall operations retain raw calldata rather than guessing", () => {
  const a = decodeOperationalCall({ to: TOKEN, data: "0xa9059cbb", operation: 1 });
  assert.equal(a.kind, "unknown");
  assert.equal(a.rawData, "0xa9059cbb");
  assert.equal(decodeOperationalCall({ to: TOKEN, data: "0xa9059cbb" }).kind, "unknown");
});

test("V4 and Infinity track poolId and signed removal; arbitrary manager spoof cannot promote", () => {
  for (const [manager, init, initData] of [[DEX.v4Manager, TOPICS.V4Initialize, [3000, 60, 0, 1, 0]], [DEX.clManager, TOPICS.CLInitialize, [0, 3000, 0, 1, 0]]]) {
    const state = createEarlySignalState();
    const logs = [log(manager, [init, TX, topic(TOKEN), topic("0x55d398326f99059ff775485246999027b3197955")], "0x" + initData.map(word).join("")),
      log(manager, [TOPICS.ModifyLiquidity, TX, topic(OWNER)], "0x" + [0, 1, 50, 0].map(word).join(""), 1)];
    decodeEarlyReceipt(receipt(logs), state, { nowMs });
    assert.equal(earlyAssetStage(state, TOKEN), "prepared");
    const burn = log(manager, [TOPICS.ModifyLiquidity, TX, topic(OWNER)], "0x" + [word(0), word(1), "f".repeat(64), word(0)].join(""), 2);
    decodeEarlyReceipt(receipt([burn]), state, { nowMs });
    assert.equal(earlyAssetStage(state, TOKEN), "observation");
    assert.equal(Object.keys(state.pools).length, 1);
  }
  const state = createEarlySignalState();
  decodeEarlyReceipt(receipt([log(TOKEN, [TOPICS.V4Initialize, TX, topic(TOKEN), topic(OWNER)], "0x" + [3000, 60, 0, 1, 0].map(word).join(""))]), state, { nowMs });
  assert.equal(Object.keys(state.pools).length, 0);
});

test("ERC4626 Deposit requires successful asset mapping before stocking classification", async () => {
  const state = createEarlySignalState();
  decodeEarlyReceipt(history.wrapReceipt, state, { nowMs });
  assert.equal(earlyAssetStage(state, TOKEN), "observation");
  const underlying = "0x3a0a47a9c2713a7049d1052cc8ebd39c41570580";
  const rpcBatch = async () => [topic(underlying), "0x" + [0,0,0,0,0].map(word).join(""), topic(0)];
  await refreshEarlyAssets(state, {}, rpcBatch, nowMs);
  assert.equal(state.tokens[TOKEN].underlying, underlying);
  assert.equal(earlyAssetStage(state, TOKEN), "stocking");
  const enabledRpc = async () => [null, "0x" + [1,89,89,7,0].map(word).join(""), topic(0)];
  await refreshEarlyAssets(state, {}, enabledRpc, nowMs + 1);
  assert.equal(earlyAssetStage(state, TOKEN), "opened");
  await assert.rejects(refreshEarlyAssets(state, {}, async () => [null, null, null], nowMs + 2), /配置读取失败/);
  assert.equal(earlyAssetStage(state, TOKEN), "opened");
});

test("module execution captured without a Safe proposal, unrelated module events filtered", () => {
  const state = createEarlySignalState();
  const safe = CORE_SAFES[0][0].toLowerCase();
  decodeEarlyReceipt(receipt([log(safe, [TOPICS.ModuleSuccess, topic(ALLOWANCE_MODULE)], "0x")]), state, { nowMs });
  assert.ok(state.pendingChanges.some(e => e.kind === "safeOperation"));
  assert.ok(earlyLogFilters(state).some(f => f.address === ALLOWANCE_MODULE));
});

test("reorg retracts local signals, pending messages and derived preparation", () => {
  const state = createEarlySignalState();
  decodeEarlyReceipt(history.liquidityReceipt, state, { nowMs });
  const b = Number(history.liquidityReceipt.blockNumber);
  state.cursor = b;
  state.cursorHash = BH;
  rewindEarlySignals(state, b, nowMs);
  assert.equal(earlyAssetStage(state, TOKEN), "observation");
  assert.equal(state.pools[POOL], undefined);
  assert.deepEqual(state.pendingChanges.map(x => x.kind), ["reorg"]);
});

test("failed receipt cannot produce transfers or liquidity preparation", () => {
  const state = createEarlySignalState();
  decodeEarlyReceipt({ ...history.liquidityReceipt, status: "0x0" }, state, { nowMs });
  assert.equal(Object.keys(state.events).length, 0);
});

test("scan commits only complete canonical windows and respects RPC chain identity", async () => {
  const state = createEarlySignalState();
  const rpc = async calls => calls.map(c => ({ eth_chainId: "0x38", eth_blockNumber: "0x65", eth_getBlockByNumber: { hash: BH, transactions: [] }, eth_getLogs: [] })[c.method]);
  await scanEarlyChain(state, { confirmations: 1, nativeTransactions: false }, rpc, nowMs);
  assert.equal(state.cursor, 100);
  const cursor = state.cursor;
  await assert.rejects(scanEarlyChain(state, {}, async calls => calls.map(c => c.method === "eth_chainId" ? "0x1" : null), nowMs), /不是 BSC/);
  assert.equal(state.cursor, cursor);
  const failedRpc = async calls => { if (calls.some(c => c.method === "eth_getLogs")) throw new Error("timeout"); return calls.map(c => ({ eth_chainId: "0x38", eth_blockNumber: "0x66", eth_getBlockByNumber: { hash: BH } })[c.method]); };
  await assert.rejects(scanEarlyChain(state, {}, failedRpc, nowMs), /timeout/);
  assert.equal(state.cursor, cursor);
});

test("source failures retain queued alerts and independent health with backoff", async () => {
  const state = createEarlySignalState();
  await runEarlySignalScan({ state, config: { mode: "chain" }, nowMs,
    rpcBatch: async () => { throw new Error("node unavailable"); } });
  assert.match(state.health.chain.lastError, /node unavailable/);
  assert.ok(state.health.chain.nextAttemptAtMs > nowMs);
  let called = false;
  await runEarlySignalScan({ state, config: { mode: "chain" }, nowMs: nowMs + 1, rpcBatch: async () => { called = true; } });
  assert.equal(called, false);
});

test("persisted outbox survives restart and acknowledgement is selective", () => {
  const dir = mkdtempSync(join(tmpdir(), "flap-early-test-"));
  try {
    const file = join(dir, "state.json"), state = createEarlySignalState();
    decodeEarlyReceipt(history.liquidityReceipt, state, { nowMs });
    saveEarlySignalState(file, state);
    const loaded = loadEarlySignalState(file), count = loaded.pendingChanges.length;
    acknowledgeEarlySignals(loaded, [loaded.pendingChanges[0].id]);
    assert.equal(loaded.pendingChanges.length, count - 1);
    assert.equal(earlyAssetStage(loaded, TOKEN), "prepared");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("public Flap pair cannot promote its new token or alert for an opened quote", () => {
  const state = createEarlySignalState();
  const quote = '0x205812cdbed920aff76c6580abd681a46d11efc7';
  const meme = '0x418257fbbc9832793d1a043c4311cd4afe407777';
  state.tokens[quote] = { reason: 'Safe 配置提案', effectiveEnabled: true };
  const logs = [log(DEX.v2Factory, [TOPICS.PairCreated, topic(quote), topic(meme)], '0x' + word(POOL) + word(1)),
    log(POOL, [TOPICS.V2Mint, topic(meme)], '0x' + word(10) + word(10), 1)];
  const publicReceipt = { ...receipt(logs), from: meme };
  decodeEarlyReceipt(publicReceipt, state, { nowMs });
  assert.equal(state.tokens[meme], undefined);
  assert.equal(state.pendingChanges.length, 0);
  assert.equal(shouldPrioritizeEarlyLog(logs[0], state), false);
  assert.equal(earlyLogFilters(state).some(f => Array.isArray(f.address) && f.address.includes(POOL)), false);
  state.tokens[quote].effectiveEnabled = false;
  decodeEarlyReceipt(publicReceipt, state, { nowMs });
  assert.ok(state.pendingChanges.length > 0);
  assert.ok(state.pendingChanges.every(e => e.token === quote));
  assert.equal(state.tokens[meme], undefined);
});

test("incoming dust to an executor does not turn a public pool into official preparation", () => {
  const state = createEarlySignalState();
  const stranger = '0x418257fbbc9832793d1a043c4311cd4afe407777';
  const logs = [log(DEX.v2Factory, [TOPICS.PairCreated, topic(TOKEN), topic(stranger)], '0x' + word(POOL) + word(1)),
    log(TOKEN, [TOPICS.Transfer, topic(stranger), topic(OWNER)], '0x' + word(1), 1)];
  decodeEarlyReceipt({ ...receipt(logs), from: stranger }, state, { nowMs });
  assert.equal(state.pendingChanges.some(e => e.kind === 'poolCreated'), false);
  assert.equal(state.tokens[stranger], undefined);
});

test("legacy pool-only candidates and queued alerts are removed without deleting independent evidence", () => {
  const dir = mkdtempSync(join(tmpdir(), 'flap-filter-test-'));
  try {
    const file = join(dir, 'state.json'), state = createEarlySignalState();
    state.schemaVersion = 1;
    state.tokens[TOKEN] = { reason: '已核验 DEX 建池' };
    state.tokens[OWNER] = { reason: 'CoW 采购目标' };
    state.events.pool = { id: 'pool', kind: 'poolCreated', token: TOKEN };
    state.events.config = { id: 'config', kind: 'configuration', token: TOKEN };
    state.events.order = { id: 'order', kind: 'order', token: OWNER };
    state.pendingChanges = Object.values(state.events);
    saveEarlySignalState(file, state);
    const loaded = loadEarlySignalState(file);
    assert.equal(loaded.tokens[TOKEN], undefined);
    assert.ok(loaded.tokens[OWNER]);
    assert.deepEqual(loaded.pendingChanges.map(e => e.id), ['order']);
    assert.equal(loaded.schemaVersion, 2);
    saveEarlySignalState(file, loaded);
    assert.deepEqual(loadEarlySignalState(file), loaded);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("early card omits boilerplate and misleading liquidity absence text", () => {
  const state = createEarlySignalState();
  decodeEarlyReceipt(history.liquidityReceipt, state, { nowMs });
  const content = buildEarlySignalContent(state.pendingChanges, state);
  assert.doesNotMatch(content, /准备动作不等于开放|尚未确认有流动性|不代表 Factory 开放/);
});

test('real-time lane advances independently while historical scan remains backed off', async () => {
  const state = createEarlySignalState(); state.cursor = 100; state.cursorHash = BH;
  state.health.chain = { nextAttemptAtMs: nowMs + 60_000, lastError: 'archive unavailable' };
  const rpc = async calls => calls.map(c => ({ eth_chainId: '0x38', eth_blockNumber: '0x3e8', eth_getBlockByNumber: { hash: BH, transactions: [] }, eth_getLogs: [] })[c.method]);
  await runEarlySignalScan({ state, config: { mode: 'chain', confirmations: 1, realtime: true, nativeTransactions: false }, rpcBatch: rpc, nowMs });
  assert.equal(state.realtimeCursor, 999);
  assert.equal(state.cursor, 100);
  assert.equal(state.historyEndBlock, 997);
  assert.equal(state.health.realtime.lastError, '');
  await runEarlySignalScan({ state, config: { mode: 'chain', nativeTransactions: false }, rpcBatch: rpc, nowMs });
  assert.equal(state.cursor, 100);
  rewindEarlySignals(state, 990, nowMs);
  assert.equal(state.cursor, 100, 'reorg must not skip the historical gap');
  assert.equal(state.realtimeCursor, 989);
});

test('historical lane stops at the saved realtime boundary without rescanning live events', async () => {
  const state = createEarlySignalState(); state.cursor = 97; state.historyEndBlock = 99; state.realtimeCursor = 999;
  const rpc = async calls => calls.map(c => ({ eth_chainId: '0x38', eth_blockNumber: '0x3e8', eth_getBlockByNumber: { hash: BH, transactions: [] }, eth_getLogs: [] })[c.method]);
  await scanEarlyChain(state, { confirmations: 1, nativeTransactions: false }, rpc, nowMs);
  assert.equal(state.cursor, 99);
  assert.equal(state.realtimeCursor, 999);
});

test('stalled early live scan recovers near head and persists its unscanned range', async () => {
  const state = createEarlySignalState(); state.cursor = 50; state.historyEndBlock = 90;
  state.realtimeCursor = 100; state.realtimeCursorHash = BH;
  const rpc = async calls => calls.map(c => ({eth_chainId: '0x38', eth_blockNumber: '0x2710', eth_getBlockByNumber: {hash: BH, transactions: []}, eth_getLogs: []})[c.method]);
  await scanEarlyChain(state, {confirmations: 1, realtime: true, nativeTransactions: false, maxBlocksPerRun: 50}, rpc, nowMs);
  assert.equal(state.realtimeCursor, 9999);
  assert.equal(state.cursor, 50);
  assert.deepEqual(state.realtimeGaps, [{from: 101, to: 9979}]);
});

test('unrelated public pair discovery does not download transaction receipts', async () => {
  const state = createEarlySignalState(); state.cursor = 99;
  const pair = log(DEX.v2Factory, [TOPICS.PairCreated, topic(TOKEN), topic(OWNER)], '0x' + word(POOL) + word(1));
  const rpc = async calls => calls.map(c => {
    assert.notEqual(c.method, 'eth_getTransactionReceipt');
    return { eth_chainId: '0x38', eth_blockNumber: '0x65', eth_getBlockByNumber: {hash: BH, transactions: []}, eth_getLogs: [pair] }[c.method];
  });
  await scanEarlyChain(state, { confirmations: 1, nativeTransactions: false }, rpc, nowMs);
  assert.equal(state.cursor, 100);
  assert.equal(state.pendingChanges.length, 0);
});


test('fast-lane reorg preserves old history and does not drag realtime back to historical cursor', async () => {
  const state = createEarlySignalState();
  state.cursor = 100; state.historyEndBlock = 900; state.realtimeCursor = 999;
  state.chainBaselineAt = new Date(nowMs).toISOString(); state.fastBlocks[1000] = BH;
  state.events.older = { id: 'older', blockNumber: 500, kind: 'observation' };
  state.events.recent = { id: 'recent', blockNumber: 999, kind: 'observation' };
  const rpc = async calls => calls.map(c => ({ eth_chainId: '0x38', eth_blockNumber: '0x3ea', eth_getBlockByNumber: { hash: '0x' + 'ee'.repeat(32) } })[c.method]);
  await processEarlyReceiptHints(state, [], { confirmations: 1 }, rpc, nowMs);
  assert.equal(state.cursor, 100);
  assert.equal(state.realtimeCursor, 871);
  assert.ok(state.events.older);
  assert.equal(state.events.recent, undefined);
});


test('early asset names retain the contract link and escape API-provided formatting', () => {
  const state=createEarlySignalState();
  state.tokens[TOKEN]={name:'Name <tag> [link]*'};
  const content=buildEarlySignalContent([{token:TOKEN,kind:'observation',detail:'原始证据',observedAt:'2026-09-26'}],state);
  assert.match(content,/资产：\[Name &lt;tag&gt;/);
  assert.ok(content.includes('\\[link\\]\\*'));
  assert.ok(content.includes('](https://bscscan.com/address/'+TOKEN+')'));
  assert.match(content,/原始证据/);
});

test('full-block reuse revalidates canonical headers and refetches on reorg',async()=>{
 const {readEarlyFullBlocks}=await import('./early-signal-monitor.mjs');const state={};let hash='0x'+'a'.repeat(64),full=0,headers=0;
 const rpc=async calls=>calls.map(call=>{if(call.params[1])full++;else headers++;return {number:call.params[0],hash,transactions:call.params[1]?[{hash:'tx'}]:['tx']};});
 const one=await readEarlyFullBlocks(state,[10,11],rpc);one[0].transactions.length=0;
 const two=await readEarlyFullBlocks(state,[10,11],rpc);assert.equal(two[0].transactions.length,1);assert.equal(full,2);assert.equal(headers,2);
 hash='0x'+'b'.repeat(64);const three=await readEarlyFullBlocks(state,[10,11],rpc);assert.equal(full,4);assert.equal(three[0].hash,hash);
});

test('full block cache evicts by bytes and never retains oversized blocks',async()=>{
 const {readEarlyFullBlocks}=await import('./early-signal-monitor.mjs');const state={};let full=0;
 const rpc=async calls=>calls.map(c=>{if(c.params[1])full++;return {number:c.params[0],hash:'0x'+'a'.repeat(64),transactions:c.params[1]?[{input:'x'.repeat(1000)}]:[]};});
 await readEarlyFullBlocks(state,[10,11],rpc,1500);
 await readEarlyFullBlocks(state,[11],rpc,1500);assert.equal(full,2);
 await readEarlyFullBlocks(state,[10],rpc,1500);assert.equal(full,3);
 const small={};await readEarlyFullBlocks(small,[20],rpc,100);await readEarlyFullBlocks(small,[20],rpc,100);assert.equal(full,5);
});
test('RPC source failures recover within a minute instead of API half-hour backoff',async()=>{
 const state=createEarlySignalState();state.health.balances={failures:10};
 await runEarlySignalScan({state,config:{mode:'external',sources:['balances'],scheduledSource:true},rpcBatch:async()=>{throw new Error('RPC 本地队列已满');},nowMs});
 assert.equal(state.health.balances.nextAttemptAtMs,nowMs+60000);
 assert.match(state.health.balances.lastError,/本地队列/);
});

test('restart bounds local RPC backoff without changing API backoff or clearing errors',()=>{
 const dir=mkdtempSync(join(tmpdir(),'early-retry-'));try{
 const file=join(dir,'state.json'),state=createEarlySignalState(),future=Date.now()+1800000;
 state.health.assets={nextAttemptAtMs:future,lastError:'RPC 本地队列已满'};
 state.health.discovery={nextAttemptAtMs:future,lastError:'HTTP 429'};
 saveEarlySignalState(file,state);const loaded=loadEarlySignalState(file);
 assert.ok(loaded.health.assets.nextAttemptAtMs<=Date.now()+10000);
 assert.equal(loaded.health.assets.lastError,'RPC 本地队列已满');
 assert.equal(loaded.health.discovery.nextAttemptAtMs,future);
 }finally{rmSync(dir,{recursive:true,force:true});}
});


test('zero-confirmation fast lane uses fresh WSS head, one canonical check and complete receipt', async () => {
  const state = createEarlySignalState(), r = history.liquidityReceipt, block = Number(r.blockNumber);
  state.cursor = block - 1; state.chainBaselineAt = new Date(nowMs).toISOString();
  const fastRuntime = { head: { number: block, receivedAt: nowMs }, chainVerifiedAt: nowMs, deferAnchorAudit: true };
  const methods = [];
  const rpc = async calls => calls.map(c => { methods.push(c.method); return { eth_getTransactionReceipt: r, eth_getBlockByNumber: { hash: r.blockHash }, eth_call: '0x' }[c.method]; });
  const result = await processEarlyReceiptHints(state, [{ transactionHash: r.transactionHash, blockNumber: block, blockHash: r.blockHash }], { fastRuntime }, rpc, nowMs);
  assert.equal(result.processed.length, 1);
  assert.ok(state.pendingChanges.some(event => event.kind === 'liquidityAdded'));
  assert.equal(methods.includes('eth_blockNumber'), false);
  assert.equal(methods.includes('eth_chainId'), false);
  assert.equal(methods.filter(method => method === 'eth_getBlockByNumber').length, 1);
  assert.equal(state.cursor, block - 1);
});

test('stale WSS head falls back to HTTP and a removed receipt cannot commit mid-flight', async () => {
  const state = createEarlySignalState(), r = history.liquidityReceipt, block = Number(r.blockNumber);
  state.cursor = block - 1; state.chainBaselineAt = new Date(nowMs).toISOString();
  const methods = [];
  const rpc = async calls => calls.map(c => {
    methods.push(c.method);
    if (c.method === 'eth_getBlockByNumber') state.reorgRevision = (state.reorgRevision || 0) + 1;
    return { eth_chainId: '0x38', eth_blockNumber: r.blockNumber, eth_getTransactionReceipt: r, eth_getBlockByNumber: { hash: r.blockHash }, eth_call: '0x' }[c.method];
  });
  const result = await processEarlyReceiptHints(state, [{ transactionHash: r.transactionHash, blockNumber: block }], { fastRuntime: { head: { number: block - 1, receivedAt: nowMs - 6000 } } }, rpc, nowMs);
  assert.equal(result.processed.length, 0);
  assert.ok(methods.includes('eth_blockNumber'));
  assert.equal(state.pendingChanges.length, 0);
});


test('fast lane commits the first receipt before waiting for a later receipt', async () => {
  const state = createEarlySignalState(), r = history.liquidityReceipt, block = Number(r.blockNumber);
  state.cursor = block - 1; state.chainBaselineAt = new Date(nowMs).toISOString();
  let commits = 0;
  const rpc = async calls => calls.map(c => {
    if (c.method === 'eth_getTransactionReceipt' && c.params[0] !== r.transactionHash) {
      assert.equal(commits, 1);
      throw new Error('later receipt unavailable');
    }
    return { eth_chainId: '0x38', eth_blockNumber: r.blockNumber, eth_getTransactionReceipt: r, eth_getBlockByNumber: { hash: r.blockHash }, eth_call: '0x' }[c.method];
  });
  await assert.rejects(processEarlyReceiptHints(state, [{ transactionHash: r.transactionHash, blockNumber: block },
    { transactionHash: '0x' + 'ef'.repeat(32), blockNumber: block }], { onReceiptCommitted: () => { commits++; } }, rpc, nowMs), /later receipt/);
  assert.equal(commits, 1);
  assert.ok(state.pendingChanges.some(event => event.kind === 'liquidityAdded'));
});


test('EthFlow retains settlement owner and trader, uses user expiry, and commits atomically', () => {
  const sample = history.orders[0], contract = '0xba3cb449bd2b4adddbc894d8697f5170800eadec';
  const flow = { ...sample, uid: '0x' + 'ab'.repeat(32) + contract.slice(2) + 'ffffffff', owner: contract,
    onchainUser: OWNER, receiver: OWNER, ethflowData: { userValidTo: nowMs / 1000 + 60 }, validTo: 4294967295, status: 'open' };
  const state = createEarlySignalState();
  ingestCowOrders(state, OWNER, [flow], { nowMs });
  assert.equal(state.orders[flow.uid].owner, contract);
  assert.equal(state.orders[flow.uid].trader, OWNER);
  assert.equal(state.orders[flow.uid].validTo, flow.ethflowData.userValidTo);
  const resumed = JSON.parse(JSON.stringify(state));
  ingestCowOrders(resumed, OWNER, [flow], { nowMs: nowMs + 1 });
  assert.equal(resumed.pendingChanges.length, 1);
  ingestCowOrders(resumed, OWNER, [flow], { nowMs: nowMs + 61000 });
  assert.equal(resumed.orders[flow.uid].status, 'expired');
  assert.equal(resumed.pendingChanges.length, 2);
  const before = JSON.stringify(state);
  assert.throws(() => ingestCowOrders(state, OWNER, [{ ...flow, status: 'fulfilled' }, { ...flow, onchainUser: TOKEN }], { nowMs }), /owner/);
  assert.equal(JSON.stringify(state), before);
  assert.throws(() => ingestCowOrders(state, OWNER, [{ ...flow, uid: '0x' + 'aa'.repeat(56) }], { nowMs }), /UID/);
  const full = createEarlySignalState(); full.pendingChanges = Array(2000).fill({ id: 'existing' });
  const saved = JSON.stringify(full);
  assert.throws(() => ingestCowOrders(full, OWNER, [flow], { nowMs }), /积压/);
  assert.equal(JSON.stringify(full), saved);
});

test('CoW malformed record is quarantined without blocking valid account orders', async () => {
  const state = createEarlySignalState(), sample = history.orders[0];
  const flow = { ...sample, uid: '0x' + 'ab'.repeat(32) + 'ba3cb449bd2b4adddbc894d8697f5170800eadec' + 'ffffffff',
    owner: '0xba3cb449bd2b4adddbc894d8697f5170800eadec', onchainUser: OWNER, receiver: OWNER,
    ethflowData: { userValidTo: nowMs / 1000 - 60 }, status: 'fulfilled' };
  const config = { mode: 'external', sources: ['cow'], scheduledSource: true, wallets: [OWNER], safes: [] };
  const fetchFn = async () => ({ ok: true, json: async () => [flow, { ...flow, uid: 'invalid' }] });
  await runEarlySignalScan({ state, config, fetchFn, nowMs, rpcBatch: async () => [] });
  assert.equal(state.health['cow:' + OWNER].lastError, '');
  assert.equal(state.health['cowValidation:' + OWNER].rejected.length, 1);
  assert.equal(state.pendingChanges.length, 0);
  assert.equal(Object.keys(state.orders).length, 1);
});

test('early log scan caps all filters to available height and catches tail without cursor regression', async () => {
  const state = createEarlySignalState(); state.realtimeCursor = 100;
  let logHead = 102; const ranges = [];
  const rpc = async calls => Promise.all(calls.map(async ({ method, params }) => {
    if (method === 'eth_chainId') return '0x38';
    if (method === 'eth_blockNumber') return '0x69';
    if (method === 'eth_getBlockByNumber') return { number: params[0], hash: '0x' + Number(params[0]).toString(16).padStart(64, '0'), transactions: [] };
    if (method === 'eth_getLogs') { const end = Number(params[0].toBlock); ranges.push(end);
      if (end > logHead) throw Object.assign(new Error('head lag'), { rpcHeadLag: true, availableHead: logHead });
      return []; }
    throw Error(method);
  }));
  const config = { realtime: true, nativeTransactions: false, wallets: [], safes: [], observationWallets: [] };
  await scanEarlyChain(state, config, rpc, nowMs);
  assert.equal(state.realtimeCursor, 102);
  assert.ok(ranges.includes(105) && ranges.includes(102));
  logHead = 105; await scanEarlyChain(state, config, rpc, nowMs + 1000);
  assert.equal(state.realtimeCursor, 105);
  logHead = 103;
  await assert.rejects(scanEarlyChain(state, config, rpc, nowMs + 2000), /head lag/);
  assert.equal(state.realtimeCursor, 105);
});

const poisonWallet = '0x81459cd6b1bdf55d01a824350a79a0c201530992';
const poisonLookalike = '0x89712e9060ae63e33eb571ae8da468c743b646ef';
function poisonSample(token, count = 100) {
 const logs = Array.from({length: count}, (_, i) => ({address: token, topics: [TOPICS.Transfer,
 '0x'+(i===0?poisonWallet.slice(2):BigInt(i).toString(16)).padStart(64,'0'),
 '0x'+poisonLookalike.slice(2).padStart(64,'0')], data:'0x'+(300000n*10n**18n).toString(16).padStart(64,'0'),logIndex:i}));
 return {status:1,blockNumber:100,blockHash:'0x'+'a'.repeat(64),transactionHash:'0x'+'b'.repeat(64),
 from:'0x'+'c'.repeat(40),to:token,logs};
}
test('已确认投毒资产只留审计，不通知、不新增候选；重启重放幂等', () => {
 for(const token of POISON_TRANSFER_TOKENS){
 const state=createEarlySignalState(), receipt=poisonSample(token);
 assert.deepEqual(decodeEarlyReceipt(receipt,state),[]);
 assert.equal(state.pendingChanges.length,0);assert.equal(state.tokens[token],undefined);
 assert.equal(state.candidates[poisonLookalike],undefined);
 assert.equal(Object.values(state.events).length,1);
 assert.equal(Object.values(state.events)[0].reason,'confirmed-poison-token');
 assert.deepEqual(decodeEarlyReceipt(receipt,state),[]);
 assert.equal(Object.values(state.events).length,1);
 }
});
test('新资产外部多发送方批量日志与仿冒收款地址同时命中才静默', () => {
 const receipt=poisonSample('0x'+'d'.repeat(40)),state=createEarlySignalState();
 assert.deepEqual(decodeEarlyReceipt(receipt,state),[]);
 assert.equal(Object.values(state.events)[0].reason,'external-batch-lookalike-recipient');
 assert.equal(state.tokens[receipt.to],undefined);
});
test('正常主动、代扣、Safe、DEX、已开放资产、缺失发起方及普通批量不误屏蔽', () => {
 const token='0x'+'d'.repeat(40),known=[poisonWallet,...observationAddresses()];
 const cases=[
 r=>({...r,from:poisonWallet}),
 r=>({...r,logs:r.logs.slice(0,1)}),
 r=>({...r,logs:[...r.logs,{address:CORE_SAFES[0][0],topics:[TOPICS.ExecutionSuccess],data:'0x'}]}),
 r=>({...r,to:DEX.v3Positions}),
 r=>({...r,from:undefined}),
 r=>({...r,logs:r.logs.map(l=>({...l,topics:[l.topics[0],l.topics[1],'0x'+'e'.repeat(40).padStart(64,'0')]}))}),
 r=>({...r,logs:r.logs.map(l=>({...l,topics:[l.topics[0],r.logs[0].topics[1],l.topics[2]]}))}),
 ];
 for(const change of cases)assert.equal(classifyTransferNoise(change(poisonSample(token)),null,known,{}).size,0);
 assert.equal(classifyTransferNoise(poisonSample(token),null,known,{tokens:{[token]:{effectiveEnabled:true}}}).size,0);
 const state=createEarlySignalState(),single=poisonSample(token,1);
 assert.equal(decodeEarlyReceipt(single,state).filter(e=>e.kind==='transfer').length,1);
});
test('投毒混合正常转账只静默投毒部分，其他金额和通知保留',()=>{
 const bad=[...POISON_TRANSFER_TOKENS][0],good='0x'+'d'.repeat(40),r=poisonSample(bad,1);
 r.logs.push({...r.logs[0],address:good,logIndex:1});const s=createEarlySignalState();
 const events=decodeEarlyReceipt(r,s);assert.equal(events.length,1);assert.equal(events[0].token,good);
 assert.equal(s.pendingChanges.length,1);assert.equal(Object.values(s.events).length,2);
});

const baseUsdc = '0x8ac76a51cc950d9822d68b83fe1ad97b32cd580d';
const previousPayee = '0x897168c207f09c7c2d084c5e2e2cfcb236e346ef';
const imitation = '0x89711d1138315696f60d06354d29726d242546ef';
const freshToken = '0x' + 'd'.repeat(40);
const copiedAmount = 1835978139511440010938n;
function copiedPayment(count = 3, payee = previousPayee) {
  const state = createEarlySignalState(), batch = poisonSample(freshToken, count);
  const payment = { ...poisonSample(baseUsdc, 1), blockNumber: 90, transactionHash: topic(99), from: poisonWallet };
  payment.logs[0].topics[2] = topic(payee);
  payment.logs[0].data = topic(copiedAmount);
  batch.logs[0].topics[2] = topic(imitation);
  batch.logs[0].data = topic(copiedAmount);
  for (const r of [payment, batch]) {
    r.blockHash = topic(r.blockNumber);
    for (const log of r.logs) Object.assign(log, { blockHash: r.blockHash, transactionHash: r.transactionHash, blockNumber: r.blockNumber });
  }
  const [original] = decodeEarlyReceipt(payment, state);
  assert.equal(original.kind, 'transfer');
  assert.equal(state.pendingChanges.length, 1);
  acknowledgeEarlySignals(state, [original.id]);
  return { state, batch, original };
}

test('更换合约的 31 人投毒批次匹配原付款，静默记录可溯源，重播不重复计数或加入候选', () => {
  const { state, batch, original } = copiedPayment(31);
  assert.deepEqual(decodeEarlyReceipt(batch, state), []);
  const audit = Object.values(state.events).find(e => e.kind === 'transferNoise');
  assert.equal(audit.reason, 'external-batch-copied-payment');
  assert.equal(audit.referenceTransactionHash, original.transactionHash);
  assert.equal(audit.amount, String(copiedAmount));
  assert.equal(audit.raw.logIndex, 0);
  assert.equal(audit.transactionFrom, batch.from);
  assert.equal(audit.notificationDisposition, 'silent');
  const restored = JSON.parse(JSON.stringify(state));
  delete restored.events[original.id];
  assert.deepEqual(decodeEarlyReceipt(batch, restored), []);
  assert.deepEqual(restored.notificationStats.transferNoiseByReason, { 'external-batch-copied-payment': 1 });
  assert.equal(restored.tokens[freshToken], undefined);
  assert.equal(restored.candidates[imitation], undefined);
  assert.equal(restored.pendingChanges.length, 0);
});

test('回执包含多币种时只过滤匹配历史付款的日志，正常转账与授权继续通知', () => {
  const { state, batch } = copiedPayment(11, '0x897a' + '7'.repeat(32) + '46ef');
  const good = '0x' + 'e'.repeat(40);
  batch.logs.push({ ...batch.logs[0], address: good, logIndex: 11, data: topic(77) },
    { ...batch.logs[0], address: good, logIndex: 12, topics: [TOPICS.Approval, topic(poisonWallet), topic(DEX.v3Positions)] });
  const events = decodeEarlyReceipt(batch, state);
  assert.deepEqual(events.map(e => e.kind), ['transfer', 'approval']);
  assert.equal(events[0].amount, '77');
  assert.equal(state.pendingChanges.length, 2);
  assert.equal(state.tokens[freshToken], undefined);
  assert.ok(state.tokens[good]);
  assert.equal(earlyNotificationPriority(state.pendingChanges, state, Date.now()), 'immediate');
});

test('仅有两个发送方时须同时匹配历史和缓存的仿冒标签，单笔及仅名称相似不拦截', () => {
  for (const symbol of ['U5ᎠᏣ', 'U\u200bЅ\u200dᎠС', 'Ｕ５ＤＴ', 'USDT', 'U S DΤ']) {
    const { state, batch, original } = copiedPayment(2);
    const classify = () => classifyTransferNoise(batch, null, [poisonWallet], state);
    assert.equal(classify().size, 0);
    state.tokens[freshToken] = { symbol };
    assert.equal(classify().size, 1);
    delete state.events[original.id];
    assert.equal(classify().size, 0);
  }
  const { state, batch } = copiedPayment(1);
  state.tokens[freshToken] = { symbol: 'U5DT' };
  assert.equal(decodeEarlyReceipt(batch, state)[0].kind, 'transfer');
});

const dec22Token = '0xf3c8c1cf25f5dc5de7132c478e46b3f0d15fe1b3';
const dec22Recipient = '0x816aebcd7bd0114adb17e4cb89e45117d11d159c';
const dec17Recipient = '0x816acbe04f6d8f06bda32f4613737df08cda159c';
// Reproduce the watched log, with synthetic unrelated payers/recipients.
function delayedBatch(count = 300, token = freshToken) {
  const { state, original } = copiedPayment(3, dec17Recipient);
  const payment = state.events[original.id];
  payment.blockNumber = 139875032;
  payment.amount = '99990000000000000000000';
  payment.token = '0x55d398326f99059ff775485246999027b3197955';
  payment.transactionHash = '0x25a6e73d06b9a41323e12fbc47770736f97261d9a9ee2d820e539d8bf6b28963';
  const batch = poisonSample(token, count);
  batch.blockNumber = 140835165;
  batch.transactionHash = '0x39e627ebe0985820d74519801e279b22247ed8423e63126886c343ba85c64722';
  batch.from = '0x396470dcd09eaf4bb0eb78ea5c73b30207e91ebb';
  batch.logs.forEach((log, i) => {
    log.topics[2] = topic(i ? i + 10_000 : dec22Recipient);
    Object.assign(log, { blockHash: batch.blockHash, blockNumber: batch.blockNumber,
      transactionHash: batch.transactionHash, logIndex: 887 + i });
  });
  batch.logs[0].data = topic(BigInt(payment.amount));
  return { state, batch, payment };
}

test('12 月 22 日仿冒合约与更换地址的同批次均静默，重播不增加候选', () => {
  for (const token of [dec22Token, freshToken]) {
    const { state, batch, payment } = delayedBatch(300, token);
    if (token === dec22Token) delete state.events[payment.id];
    assert.deepEqual(decodeEarlyReceipt(batch, state), []);
    const audit = Object.values(state.events).find(e => e.kind === 'transferNoise');
    assert.equal(audit.logIndex, 887);
    assert.equal(audit.reason, token === dec22Token ? 'confirmed-poison-token' : 'external-batch-copied-payment');
    if (token === freshToken) assert.equal(audit.referenceTransactionHash, payment.transactionHash);
    assert.equal(state.pendingChanges.length, 0);
    assert.equal(state.candidates[dec22Recipient], undefined);
    assert.equal(state.tokens[token], undefined);
    const restored = structuredClone(state);
    delete restored.events[payment.id];
    assert.deepEqual(decodeEarlyReceipt(batch, restored), []);
    assert.equal(restored.notificationStats.transferNoiseByReason[audit.reason], 1);
  }
});

test('远期付款只对同币种多对多批次有效，真实收款人、不同金额及无凭据均保留', () => {
  for (const change of [
    (r) => r.logs.pop(),
    (r) => { r.logs[1].topics[1] = r.logs[2].topics[1]; },
    (r) => { r.logs[1].topics[2] = r.logs[2].topics[2]; },
    (r) => { r.logs[1].data = topic(0); },
    (r) => { r.logs[1].address = baseUsdc; },
    (r) => { r.logs[0].topics[2] = topic(dec17Recipient); },
    (r) => { r.logs[0].data = topic(9999); },
    (r) => { r.from = poisonWallet; },
    (r, s, e) => { delete s.events[e.id]; },
    (r, s, e) => { e.revertedAt = 'reorg'; },
    (r, s, e) => { s.events.real = { ...e, amount: '1', to: dec22Recipient }; },
    (r, s) => { s.tokens[freshToken] = { effectiveEnabled: true }; },
  ]) {
    const { state, batch, payment } = delayedBatch(20);
    change(batch, state, payment);
    assert.equal(classifyTransferNoise(batch, null, [poisonWallet], state).size, 0, String(change));
  }
  const { state, batch } = delayedBatch(20);
  assert.equal(classifyTransferNoise(batch, null, [poisonWallet], state).size, 1);
  rewindEarlySignals(state, 139875032);
  assert.equal(classifyTransferNoise(batch, null, [poisonWallet], state).size, 0);
});

test('相同收款人、真实曾用地址、金额不同、过期或非可信记录均不作投毒依据', () => {
  for (const change of [
    (e, r) => { r.logs[0].topics[2] = topic(previousPayee); },
    (e, r) => { r.logs[0].topics[2] = topic('0x' + '9'.repeat(40)); },
    (e, r) => { r.logs[0].data = topic(copiedAmount + 1n); },
    (e, r) => { r.blockNumber = e.blockNumber + 200001; },
    e => { e.blockNumber = 100; }, e => { e.token = freshToken; },
    e => { e.revertedAt = 'reorg'; }, e => { e.chainId = 1; },
    e => { e.from = previousPayee; }, e => { e.kind = 'transferNoise'; },
    e => { e.observationOnly = true; }, e => { e.passiveIncoming = true; },
    (e, r, s) => { s.events.prior = { ...e, id: 'prior', to: imitation }; },
  ]) {
    const { state, batch, original } = copiedPayment();
    change(state.events[original.id], batch, state);
    assert.equal(decodeEarlyReceipt(batch, state)[0].kind, 'transfer', String(change));
  }
});

test('历史金额匹配时仍保护直接操作、Safe、已开放资产、授权、DEX、CoW 和账户抽象', () => {
  for (const change of [
    r => { r.from = poisonWallet; }, r => { r.to = CORE_SAFES[0][0]; },
    r => { r.to = DEX.v3Positions; }, r => { r.to = COW_SETTLEMENT; }, r => { r.to = ENTRY_POINT_V07; },
    r => { r.from = ''; }, r => { r.to = ''; },
    r => { r.logs[0].address = baseUsdc; },
    r => { r.logs.push({ ...r.logs[0], topics: [TOPICS.Approval, topic(poisonWallet), topic(imitation)], logIndex: 3 }); },
    (r, s) => { s.tokens[freshToken] = { effectiveEnabled: true }; },
  ]) {
    const { state, batch } = copiedPayment();
    change(batch, state);
    assert.ok(decodeEarlyReceipt(batch, state).some(e => e.kind === 'transfer'), String(change));
  }
});

test('重组撤回付款和静默证据，新链同形交易在缺少依据时继续提醒', () => {
  const { state, batch } = copiedPayment();
  assert.deepEqual(decodeEarlyReceipt(batch, state), []);
  rewindEarlySignals(state, 90);
  assert.equal(Object.values(state.events).some(e => e.kind === 'transferNoise'), false);
  batch.blockHash = topic(555);
  for (const log of batch.logs) log.blockHash = batch.blockHash;
  assert.equal(decodeEarlyReceipt(batch, state)[0].kind, 'transfer');
});

test('已确认仿冒合约的被动收款在观察层仅保留静默审计，不连带拦截 NFT 和授权', () => {
  const state = createEarlySignalState(), token = '0x0d41911327ba84ddd6fa6e3418e07b6a4eb15068';
  const batch = poisonSample(token, 1);
  batch.logs[0].topics[2] = topic(previousPayee);
  batch.logs.push({ ...batch.logs[0], topics: [...batch.logs[0].topics, topic(8)], data: '0x', logIndex: 1 },
    { ...batch.logs[0], topics: [TOPICS.Approval, topic(poisonWallet), topic(imitation)], logIndex: 2 });
  state.observationCoverage = { [previousPayee]: 1 };
  const events = decodeEarlyReceipt(batch, state, { transaction: { from: batch.from, to: token, input: '0x' } });
  assert.deepEqual(events.map(e => e.kind), ['nftTransfer', 'approval']);
  assert.equal(Object.values(state.events).filter(e => e.kind === 'transferNoise').length, 1);
});

test('用户停用历史不移动断点或删除证据，实时仍发起扫描', async () => {
  const state = createEarlySignalState();
  state.cursor = 100; state.historyEndBlock = 200; state.realtimeCursor = 250;
  state.realtimeGaps = [{ from: 201, to: 220 }];
  state.health.chain = { lastError: 'old RPC failure', lastSuccessAt: 'old', failures: 5 };
  const initial = structuredClone(state);
  assert.equal(applyEarlyHistoryPolicy(state, { historyEnabled: false }, 1000), true);
  assert.equal(applyEarlyHistoryPolicy(state, { historyEnabled: false }, 2000), false);
  assert.equal(state.historyPolicy.previousHealth.lastError, initial.health.chain.lastError);
  assert.equal(state.health.chain.lastSuccessAt, 'old');
  await runEarlySignalScan({ state, config: { mode: 'chain', historyEnabled: false }, rpcBatch: async () => assert.fail('已停用历史不得发 RPC') });
  assert.equal(state.cursor, 100); assert.equal(state.historyEndBlock, 200); assert.equal(state.realtimeCursor, 250);
  assert.deepEqual(state.realtimeGaps, initial.realtimeGaps);
  let calls = 0;
  await runEarlySignalScan({ state, config: { mode: 'chain', historyEnabled: false, realtime: true }, rpcBatch: async () => { calls++; throw Error('realtime attempted'); } });
  assert(calls > 0); assert.match(state.health.realtime.lastError, /realtime attempted/);
});

test('CoW 429 全局退避遵守 Retry-After，下一轮不继续轮询其他账户', async () => {
  const { scanCowOrders } = await import('./early-signal-monitor.mjs');
  const state = createEarlySignalState(); let calls = 0;
  const config = { wallets: [OWNER, '0x' + '34'.repeat(20)], safes: [], scheduledSource: true, cowClock: () => 1000, cowSleep: async () => {} };
  await scanCowOrders(state, config, async () => { calls++; return new Response('{}', { status: 429, headers: { 'retry-after': '60' } }); }, 1000);
  assert.equal(calls, 1); assert.equal(state.cowTransport.nextAttemptAtMs, 61000);
  await scanCowOrders(state, config, async () => assert.fail('全局退避中不得继续查询'), 11000);
  await scanCowOrders(state, config, async () => { calls++; return new Response('[]', { status: 200 }); }, 62000);
  assert.equal(state.cowTransport.failures, 0); assert.equal(state.cowTransport.lastError, ''); assert.equal(calls, 3);
});

test('历史停用后沿实时重组窗口执行既有留存上限，保护待发事件', async () => {
  const state = createEarlySignalState(); state.cursor = 10; state.historyEndBlock = 20; state.realtimeCursor = 10000;
  state.events = Object.fromEntries(Array.from({ length: 12002 }, (_, i) => [String(i), { id: String(i), kind: 'transfer', blockNumber: 100 }]));
  state.pendingChanges = [state.events['0']];
  await runEarlySignalScan({ state, config: { mode: 'chain', historyEnabled: false }, rpcBatch: async () => assert.fail('禁止历史 RPC') });
  assert.equal(Object.keys(state.events).length, 12000); assert(state.events['0']); assert.equal(state.cursor, 10);
});
