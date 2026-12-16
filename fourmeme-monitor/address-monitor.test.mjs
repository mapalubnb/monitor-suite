import test from 'node:test';
import assert from 'node:assert/strict';
import { createTransactionalOutbox } from '../shared/transactional-outbox.mjs';
import { createFourmemeAddressMonitor, updateAddressHealth, observeFourmemeAddressTx, renderFourmemeAddressContent, addressLogFilters, TRANSFER, APPROVAL } from './address-monitor.mjs';
import { FOURMEME_ADDRESS_CATALOG, KNOWN_ASSETS, FOURMEME_SAFE, readFourmemeAddressConfig } from './address-catalog.mjs';
import { deliverSafeExecutionCard } from './safe-execution-delivery.mjs';
import { createKeeperTransferPrices, KEEPER_TRANSFER_LIMIT_WEI, NATIVE_BNB, WBNB } from './keeper-transfer-prices.mjs';
import { ENTRY_POINT_V07, USER_OPERATION_EVENT } from '../flap-monitor/erc4337-codec.mjs';
import { keccak_256 } from '@noble/hashes/sha3';
const A = FOURMEME_ADDRESS_CATALOG[0].address, B = FOURMEME_ADDRESS_CATALOG[1].address, X = '0x' + '33'.repeat(20);
const token = Object.keys(KNOWN_ASSETS)[0], cat = FOURMEME_ADDRESS_CATALOG.slice(0, 2);
const h = n => '0x' + BigInt(n).toString(16).padStart(64, '0'), hex = n => '0x' + n.toString(16), word = n => h(n).slice(2), topic = a => '0x' + a.slice(2).padStart(64, '0');
function fixture(initial = {}, options = {}) {
  const data = { head: 101, chain: new Map(), receipts: new Map(), logs: [], calls: [], fail: false, hang: false };
  for (let n = 0; n <= 140; n++) data.chain.set(n, { number: hex(n), hash: h(n + 1000), parentHash: h(n + 999), timestamp: hex(1795000000 + n), transactions: [] });
  let disk = structuredClone(initial), failWrite = false;
  const store = createTransactionalOutbox({ initial: structuredClone(initial), persist: value => { if (failWrite) throw Error('disk full'); disk = structuredClone(value); }, deliver: async () => 'sent' });
  const rpcBatch = async calls => {
    data.calls.push(...calls);
    if (data.hang) await new Promise(resolve => { data.release = resolve; });
    if (data.fail) throw Error('RPC offline');
    return calls.map(c => {
      if (c.method === 'eth_blockNumber') return hex(data.head);
      if (c.method === 'eth_getBlockByNumber') return structuredClone(data.chain.get(Number(c.params[0])));
      if (c.method === 'eth_getBlockReceipts') return data.chain.get(Number(c.params[0])).transactions.map(t => data.receipts.get(t.hash));
      if (c.method === 'eth_getTransactionReceipt') return structuredClone(data.receipts.get(c.params[0]));
      if (c.method === 'eth_getLogs') { const f = c.params[0]; return data.logs.filter(l => Number(l.blockNumber) >= Number(f.fromBlock) && Number(l.blockNumber) <= Number(f.toBlock) && f.topics.every((v, i) => v === null || (Array.isArray(v) ? v.includes(l.topics[i]) : v === l.topics[i]))); }
      throw Error(c.method);
    });
  };
  const opts = { store, rpcBatch, catalog: cat, confirmations: 1, timeoutMs: 50, roundTimeoutMs: 200, ...options };
  const monitor = createFourmemeAddressMonitor(opts);
  function add(n, { from = A, to = X, value = '0xde0b6b3a7640000', input = '0x', logs = [], status = '0x1' } = {}) {
    const b = data.chain.get(n), tx = { hash: h(n + 9000 + b.transactions.length), blockHash: b.hash, blockNumber: b.number, from, to, value, input };
    b.transactions.push(tx);
    const receiptLogs = logs.map((l, i) => ({ ...l, blockHash: b.hash, blockNumber: b.number, transactionHash: tx.hash, logIndex: hex(i) }));
    const r = { transactionHash: tx.hash, blockHash: b.hash, blockNumber: b.number, status, logs: receiptLogs, contractAddress: to ? null : X };
    data.receipts.set(tx.hash, r); data.logs.push(...receiptLogs); return { tx, r };
  }
  return { data, store, monitor, opts, add, get disk() { return disk; }, set failWrite(v) { failWrite = v; } };
}
test('18地址目录、归属边界、固定1秒及日志topic正确，不含Flap地址', () => {
  assert.equal(FOURMEME_ADDRESS_CATALOG.length, 18); assert.equal(new Set(FOURMEME_ADDRESS_CATALOG.map(a => a.address)).size, 18);
  assert.equal(FOURMEME_ADDRESS_CATALOG.filter(a => a.role === 'signer').length, 7);
  assert.equal(readFourmemeAddressConfig({}).intervalMs, 1000); assert.equal(readFourmemeAddressConfig({ FOURMEME_ADDRESS_MONITOR: 'false' }).enabled, false);
  for (const [sig, hash] of [['Transfer(address,address,uint256)', TRANSFER], ['Approval(address,address,uint256)', APPROVAL]]) assert.equal('0x' + Buffer.from(keccak_256(sig)).toString('hex'), hash);
  assert.equal(addressLogFilters([A], 1, 2)[0].topics[1][0], topic(A));
});

test('默认不延后区块，头块交易立即进入扫描；旧游标和去重连续保留', async () => {
  const f = fixture(); await f.monitor.poll(); f.add(101);
  const opts = { ...f.opts }; delete opts.confirmations;
  const m = createFourmemeAddressMonitor(opts); assert.equal(m.summary().confirmations, 0);
  await m.poll(); assert.equal(f.disk.fourmemeAddresses.cursor, 101); assert.equal(f.disk._notificationOutbox.length, 1);
});

test('RPC轮次初始化失败也释放任务，后续轮次可恢复', async () => {
  const f = fixture(); let first = true;
  const m = createFourmemeAddressMonitor({ ...f.opts, rpcFactory: () => { if (first) { first = false; throw Error('no eligible RPC'); } return f.opts.rpcBatch; } });
  await assert.rejects(m.poll(), /eligible RPC/); assert.equal(m.summary().activeTask, null);
  await m.poll(); assert.equal(f.disk.fourmemeAddresses.cursor, 100);
});

test('地址通知保留动作、归属、交易及区块，并区分链上与发现时间', () => {
  const text = renderFourmemeAddressContent({ result: { lines: ['直接转移 1 BNB'], touched: [A] }, catalog: cat, txHash: h(1), block: 123, observedAt: 1795000000000, chainAt: 1794999990000 });
  assert.match(text, /^💸 资金变动\n/);
  assert.match(text, /\[交易\]\(https:\/\/bscscan.com\/tx\/0x[a-f0-9]{64}\) \/ \[区块 123\]\(https:\/\/bscscan.com\/block\/123\)/);
  assert.match(text, /链上时间：2026\/11\/18 .*\n更新时间：2026\/11\/18 .*（监控发现）$/);
  assert.doesNotMatch(text, /延后|发现时间：|交易：\[0x|\*\*/);
});
test('首次只建立基线；重启去重、独立字段与AI关闭', async () => {
  const old = { chainActorMonitor: { history: { cursor: 12 } }, actorNotificationLedger: { entries: { old: true } }, githubMonitor: { gap: true }, fourmemeSafe: { old: true } };
  const f = fixture(old); f.add(100); await f.monitor.poll(); assert.equal(f.disk._notificationOutbox, undefined);
  f.add(101); f.data.head = 102; await f.monitor.poll();
  assert.equal(f.disk.fourmemeAddresses.cursor, 101); assert.equal(f.disk._notificationOutbox.length, 1);
  const p = f.disk._notificationOutbox[0].payload; assert.match(p.content, /1 BNB/); assert.equal(p.skipAi, true); assert.doesNotMatch(p.content, /\*\*|Flap/);
  for (const key of Object.keys(old)) assert.deepEqual(f.disk[key], old[key]);
  await createFourmemeAddressMonitor(f.opts).poll(); assert.equal(f.disk._notificationOutbox.length, 1);
});
test('WSS断连仍按HTTP补齐连续块，单轮受限不跳缺口', async () => {
  const f = fixture({}, { maxBlocks: 2 }); await f.monitor.poll(); f.add(104); f.data.head = 107;
  await f.monitor.poll(); assert.equal(f.disk.fourmemeAddresses.cursor, 102);
  await f.monitor.poll(); assert.equal(f.disk.fourmemeAddresses.cursor, 104); assert.equal(f.disk._notificationOutbox.length, 1);
  await f.monitor.poll(); assert.equal(f.disk.fourmemeAddresses.cursor, 106); assert.equal(f.monitor.summary().lagBlocks, 0);
});
test('被调用的EIP7702账户无需作为tx.from也被捕获，签名人标识不扩张', async () => {
  const f = fixture(); await f.monitor.poll(); f.add(101, { from: X, to: A, value: '0x0', input: '0x12345678' }); f.data.head = 102; await f.monitor.poll();
  assert.match(f.disk._notificationOutbox[0].payload.content, /未解析调用.*0x12345678/);
});

const safeSuccessTopic = '0x442e715f626346e8c54381002da614f62bee8d27386535b2521ec8540898556e';
const safeFailureTopic = '0x23428b18acfb3ea64b08dc0c1d296ea9c09702c09083ca5272e64d115b687d23';
const safeReceiptEvent = { address: FOURMEME_SAFE, topics: [safeSuccessTopic], data: h(700) + word(0) };

test('Safe 即时地址卡仅为已核验的通用执行观察附上关联键', async () => {
  const safe = FOURMEME_ADDRESS_CATALOG.find(a => a.address === FOURMEME_SAFE);
  const f = fixture({}, { catalog: [safe], mergeSafeExecutions: true });
  await f.monitor.poll();
  const call = { from: X, to: FOURMEME_SAFE, value: '0x0', input: '0x6a761202' };
  f.add(101, { ...call, logs: [safeReceiptEvent] });
  f.add(101, { ...call, logs: [safeReceiptEvent, { address: token, topics: [TRANSFER, topic(FOURMEME_SAFE), topic(X)], data: h(12) }] });
  f.add(101, { ...call, logs: [{ ...safeReceiptEvent, topics: [safeFailureTopic] }] });
  f.data.head = 102;
  await f.monitor.poll();
  const [first, funding, failed] = f.disk._notificationOutbox.map(entry => entry.payload);
  assert.equal(first.fourmemeAddress.safeExecution.safeTxHash, h(700));
  assert.equal(first.fourmemeAddress.safeExecution.executor, X);
  assert.match(first.content, /Safe 执行成功（链上回执已核验）/);
  assert.equal(funding.fourmemeAddress.safeExecution, undefined);
  assert.match(funding.content, /资产转移/);
  assert.equal(failed.fourmemeAddress.safeExecution, undefined);
});

const addressCard = {
  title: '地址首报', content: '完整首报',
  fourmemeAddress: { txHash: h(701), block: 134540147, chainAt: 1795000000000, detectedAt: 1795000000123,
    safeExecution: { blockHash: h(702), safeTxHash: h(700), executor: X } },
};
const executionCard = {
  title: 'Safe 详细执行', content: '保留完整提案和调用证据',
  fourmemeSafe: { safe: FOURMEME_SAFE, changes: [{ type: 'executed', hash: h(700), transactionHash: h(701) }] },
};

function safeDeliveryHarness() {
  let disk = {}, current, failures = 0;
  const sent = [], edits = [];
  function restart() {
    current = createTransactionalOutbox({ initial: structuredClone(disk), persist: state => { disk = structuredClone(state); },
      deliver: (payload, options) => deliverSafeExecutionCard({ store: current, payload, options,
        send: async p => { sent.push(p); return 'message-' + sent.length; },
        edit: async (id, p) => { edits.push({ id, p }); if (failures-- > 0) throw Error('edit failure'); },
        fitsSingleCard: p => !p.tooLarge,
      }),
    });
    return current;
  }
  return { sent, edits, restart, failEdits: n => { failures = n; } };
}

test('Safe 先送即时首报，跨重启在原卡补完整详情，详细先到也只发一张', async () => {
  for (const safeFirst of [false, true]) {
    const h = safeDeliveryHarness();
    let store = h.restart();
    await store.enqueue(safeFirst ? executionCard : addressCard);
    await store.drain();
    assert.equal(h.sent.length, 1);
    assert.equal(h.sent[0].title, safeFirst ? executionCard.title : addressCard.title);
    store = h.restart();
    await store.enqueue(safeFirst ? addressCard : executionCard);
    await store.drain();
    assert.equal(h.sent.length, 1);
    assert.equal(store.state._notificationOutbox.length, 0);
    if (safeFirst) assert.equal(h.edits.length, 0);
    else {
      assert.equal(h.edits[0].id, 'message-1');
      assert.match(h.edits[0].p.content, /保留完整提案和调用证据.*执行者.*134540147/s);
    }
  }
});

test('Safe 编辑失败跨重启重试并兜底，重组后新锚点与不同 SafeTxHash 都照常发送', async () => {
  const delivery = safeDeliveryHarness();
  let store = delivery.restart();
  await store.enqueue(addressCard);
  await store.drain();
  delivery.failEdits(2);
  await store.enqueue(executionCard);
  await store.drain();
  assert.equal(store.state._notificationOutbox.length, 1);
  assert.equal(delivery.sent.length, 1);
  store = delivery.restart();
  await store.drain(Date.now() + 60_000);
  assert.equal(store.state._notificationOutbox.length, 0);
  assert.deepEqual(delivery.sent.map(x => x.title), [addressCard.title, executionCard.title]);
  await store.enqueue({ ...addressCard, fourmemeAddress: { ...addressCard.fourmemeAddress,
    safeExecution: { ...addressCard.fourmemeAddress.safeExecution, blockHash: h(703) } } });
  await store.enqueue({ ...executionCard, fourmemeSafe: { ...executionCard.fourmemeSafe,
    changes: [{ ...executionCard.fourmemeSafe.changes[0], hash: h(704) }] } });
  await store.drain();
  assert.equal(delivery.sent.length, 4);
});

test('监控地址间资产转移推送；未知资产被动收入静默记录；一笔多地址仅一条', async () => {
  const f = fixture(); await f.monitor.poll();
  f.add(101, { from: X, to: X, value: '0x0', logs: [{ address: token, topics: [TRANSFER, topic(A), topic(B)], data: h(1000000000000000000n) }] });
  f.add(101, { from: X, to: X, value: '0x0', logs: [{ address: X, topics: [TRANSFER, topic(X), topic(B)], data: h(123) }] });
  f.data.head = 102; await f.monitor.poll(); assert.equal(f.disk._notificationOutbox.length, 1); assert.equal(f.disk.fourmemeAddresses.passive.length, 1);
  assert.match(f.disk._notificationOutbox[0].payload.content, /1 USDT/);
});

test('与Flap一致：纯被动代币收款无论金额只记录，重启不补发', async () => {
  const f = fixture(); await f.monitor.poll();
  for (const raw of [168714895711991n, 1000000n * 10n ** 18n]) f.add(101, { from: X, to: X, value: '0x0', logs: [{ address: token, topics: [TRANSFER, topic(X), topic(B)], data: h(raw) }] });
  f.data.head = 102; await f.monitor.poll();
  assert.equal(f.disk._notificationOutbox, undefined); assert.equal(f.disk.fourmemeAddresses.silentTransactions, 2);
  assert.equal(f.disk.fourmemeAddresses.passive[0].reason, 'passive_token_income');
  assert.equal(BigInt(f.disk.fourmemeAddresses.passive[0].events[0].rawAmount), 168714895711991n);
  await createFourmemeAddressMonitor(f.opts).poll(); assert.equal(f.disk._notificationOutbox, undefined);
  assert.equal(f.disk.fourmemeAddresses.silentTransactions, 2);
});

test('小额主动转出、被调用、授权、直接BNB与混合操作不因降噪消失', async () => {
  const f = fixture(); await f.monitor.poll();
  const income = { address: token, topics: [TRANSFER, topic(X), topic(B)], data: h(1) };
  f.add(101, { from: A, to: X, value: '0x0', input: '0x12345678', logs: [income] });
  f.add(101, { from: X, to: B, value: '0x1' });
  f.add(101, { from: X, to: X, value: '0x0', logs: [income, { address: token, topics: [APPROVAL, topic(B), topic(X)], data: h(1) }] });
  f.add(101, { from: A, to: X, value: '0x1' });
  f.data.head = 102; await f.monitor.poll(); assert.equal(f.disk._notificationOutbox.length, 4);
  assert.equal(f.disk.fourmemeAddresses.silentTransactions || 0, 0);
});
test('主动授权/转移未知资产保留精度未知；失败调用不声称生效', () => {
  const f = fixture(); const { tx, r } = f.add(101, { input: '0x12345678', status: '0x0' });
  assert.match(observeFourmemeAddressTx(tx, r, cat).lines.join('\n'), /交易失败，未生效/);
  const t = f.add(102, { value: '0x0', logs: [{ address: X, topics: [APPROVAL, topic(A), topic(B)], data: h(123) }] });
  assert.match(observeFourmemeAddressTx(t.tx, t.r, cat).lines.join('\n'), /精度未知/);
});

const keeper = FOURMEME_ADDRESS_CATALOG.find(x => x.label === 'OpenFour Rebate Keeper');
const completionTopic = '0x0b930379a90ac974f8f7af77345b7d40a967fc4ea295de11245b4045781ecdf3';
const companionTopic = '0x0226a2f5c1ae0e071aeec3d4ebafcefdc5c549be11f40ed27e76e802acccf374';
const completion = { address: keeper.address, topics: [completionTopic], data: h(100137601) };
const stock = '0x4902c5ebc598265ed2212b559b042de8a5eeec3f';
const bem = '0x5ce033b2bfca3af30b3e8c8457deaf776a8b695a';
const payout = (address, raw, to = X) => ({ address, topics: [TRANSFER, topic(keeper.address), topic(to)], data: h(raw) });
const keeperPriceOf = address => ({ [NATIVE_BNB]: 500n, [stock]: 100n, [bem]: 5n, [token]: 1n })[address];
function claim(logs, { native = 0n, ...extra } = {}) {
  const transfers = logs.filter(l => l.topics[0] === TRANSFER);
  const assets = [NATIVE_BNB, ...transfers.map(l => l.address)], count = assets.length;
  const input = '0xffb83a52' + [100137601, 160, (6 + count) * 32, 1795154819, (7 + 2 * count) * 32,
    count, ...assets, count, native, ...transfers.map(l => l.data), 1, 1].map(word).join('');
  return { from: X, to: keeper.address, value: '0x0', input, logs: [...logs, completion], ...extra };
}

test('Keeper 普通领取不估值，零额、大额、重复币种均静默，跨重启保留原始数量和旧计数', async () => {
  let quotes = 0;
  const f = fixture({}, { catalog: [keeper], keeperTransferPrices: {
    priceOf() { quotes++; }, refresh() { quotes++; },
  } });
  await f.monitor.poll();
  const first = payout(stock, 32687671412000000n);
  const companion = { ...first, topics: [companionTopic, ...first.topics.slice(1)], data: first.data + word(32687671412000000n) };
  f.add(101, claim([first, companion, payout(bem, 462n)], { native: 461360303000000n }));
  f.add(101, claim([]));
  f.add(101, claim([payout(stock, 300000000000000000n), payout(stock, 300000000000000000n)]));
  f.data.head = 102;
  await f.monitor.poll();
  assert.equal(f.disk.fourmemeAddresses.cursor, 101);
  const state = f.disk.fourmemeAddresses;
  assert.equal(state.keeperRebates, 3);
  assert.equal(quotes, 0);
  assert.deepEqual(state.passive.map(x => [x.reason, x.eventCount]), [['keeper_rebate', 2], ['keeper_rebate', 0], ['keeper_rebate', 2]]);
  assert.equal(BigInt(state.passive[0].events[0].rawAmount), 32687671412000000n);
  assert.equal(state.passive[0].keeperNativeWei, '461360303000000');
  assert.equal('keeperValueWei' in state.passive[0], false);
  assert.equal(f.disk._notificationOutbox?.length || 0, 0);
  const restarted = fixture({ ...f.disk, fourmemeAddresses: { ...state, keeperSmallRebates: 185 } }, { catalog: [keeper] });
  restarted.data.head = 102;
  await restarted.monitor.poll();
  assert.equal(restarted.monitor.summary().keeperSmallRebates, 185);
  assert.equal(restarted.monitor.summary().keeperRebates, 3);
});

test('Keeper 领取锚点或金额不匹配、不同收款方、授权和失败持续告警', () => {
  const f = fixture({}, { catalog: [keeper, ...cat] });
  const small = payout(stock, 1n);
  const samples = [
    { ...claim([small]), input: '0x12345678' + claim([small]).input.slice(10) },
    claim([small], { logs: [small, { ...completion, data: h(22) }] }),
    claim([small], { logs: [{ ...small, data: h(2) }, completion] }),
    claim([payout(stock, 1n, A)]),
    claim([small], { logs: [small] }),
    claim([small], { logs: [small, { ...completion, address: X }] }),
    claim([small], { logs: [small, { ...completion, topics: [completionTopic, h(1)] }] }),
    claim([small], { logs: [small, { address: keeper.address, topics: [h(54)], data: '0x' }, completion] }),
    claim([small], { input: claim([small]).input.slice(0, -64) }),
    claim([payout(A, 1n)]),
    claim([small], { from: B }),
    claim([small, { ...small, topics: [APPROVAL, ...small.topics.slice(1)] }]),
    claim([], { status: '0x0' }),
    claim([small], { value: '0x1' }),
    claim([payout(stock, 1n, A)], { from: A }),
  ];
  for (const sample of samples) {
    const { tx, r } = f.add(101, sample);
    const result = observeFourmemeAddressTx(tx, r, [keeper, ...cat], { keeperPriceOf });
    assert.equal(result.silentReason, undefined);
    assert.ok(result.lines.length);
  }
});

test('Keeper 直接 BNB 入账严格大于阈值才发送，其他地址独立信号照常', async () => {
  const f = fixture({}, { catalog: [keeper, ...cat] });
  await f.monitor.poll();
  for (const raw of [KEEPER_TRANSFER_LIMIT_WEI - 1n, KEEPER_TRANSFER_LIMIT_WEI, KEEPER_TRANSFER_LIMIT_WEI + 1n]) {
    f.add(101, { from: X, to: keeper.address, value: hex(raw) });
  }
  f.add(101, { from: A, to: keeper.address, value: '0x1' });
  f.data.head = 102;
  await f.monitor.poll();
  assert.equal(f.monitor.summary().keeperSmallTransfers, 2);
  assert.equal(f.disk.fourmemeAddresses.passive[1].keeperValueWei, '100000000000000000');
  assert.equal(f.disk._notificationOutbox.length, 2);
  assert.match(f.disk._notificationOutbox[0].payload.content, /0\.100000000000000001 BNB/);
});

test('Keeper 领取不因数量、币种、精度或报价影响静默，未知币原始数量可审计', () => {
  const f = fixture({}, { catalog: [keeper] });
  const unknown = '0xd721c192d612db77621df57a9fab38418033c02e';
  for (const sample of [
    claim([], { native: 10n ** 20n }),
    claim([payout(WBNB, 10n ** 20n), payout(stock, 200n), payout(bem, 100n)]),
    claim([payout(unknown, 8612574271000000n)], { native: 163882353000000n }),
  ]) {
    const { tx, r } = f.add(101, sample);
    const result = observeFourmemeAddressTx(tx, r, [keeper], { keeperPriceOf: () => assert.fail('不应估值') });
    assert.deepEqual(result.lines, []);
    assert.equal(result.silentReason, 'keeper_rebate');
    if (result.silent[0]?.token === unknown) assert.equal(BigInt(result.silent[0].rawAmount), 8612574271000000n);
  }
});

test('Keeper 仅接受紧随同一资产同方向同数量的已知伴随事件，混合交易继续推送', () => {
  const f = fixture({}, { catalog: [keeper] });
  const first = payout(stock, 11n);
  const indexed = { ...first, topics: ['0xb4b510017fa3548bf934bbeafb570ebc4f19982ace19ae88d2de59a13addebf1', ...first.topics.slice(1), h(103438278)] };
  const detail = { ...first, topics: ['0x9a8d7f00134dbeb247c794c30e4a85c26fe32a8a29dab58289e81e1aa3e66cc9', ...first.topics.slice(1)], data: h(45) + word(11) + word(0) };
  const observe = logs => {
    const { tx, r } = f.add(101, claim([first], {logs: [...logs, completion]}));
    return observeFourmemeAddressTx(tx, r, [keeper]);
  };
  for (const rows of [[first, indexed], [first, indexed, detail]]) {
    const result = observe(rows);
    assert.equal(result.silentReason, 'keeper_rebate');
    assert.equal(result.silent.length, 1);
  }
  for (const rows of [
    [indexed, first], [first, detail], [first, indexed, indexed],
    [first, { ...indexed, data: h(12) }], [first, { ...indexed, address: bem }],
    [first, indexed, { ...detail, data: h(45) + word(12) + word(0) }],
    [first, indexed, { ...first, topics: [APPROVAL, topic(stock), topic(A)] }, detail],
    [first, indexed, payout(stock, 1n, B), detail],
  ]) assert.ok(observe(rows).lines.length);
});

test('独立出账按整笔合计并向上取整，超出门槛或缺价仍告警', () => {
  const f = fixture({}, { catalog: [keeper] });
  const observe = (native, price = keeperPriceOf) => {
    const recipient = '0x701ddcf02092fa120733a7ef432005286110136d';
    const input = '0xffc3a769' + [64, 192, 3, WBNB, stock, NATIVE_BNB, 3, 30000000000000000n, 1n, native].map(word).join('');
    const {tx,r} = f.add(101, { from: X, to: keeper.address, value: '0x0', input,
      logs: [payout(WBNB, 30000000000000000n, recipient), payout(stock, 1n, recipient)] });
    return observeFourmemeAddressTx(tx, r, [keeper], {keeperPriceOf: price});
  };
  assert.equal(observe(69999999999999999n).keeperValueWei, KEEPER_TRANSFER_LIMIT_WEI.toString());
  assert.ok(observe(70000000000000000n).lines.length);
  assert.ok(observe(1n, () => undefined).lines.length);
});

test('Keeper 可核验的独立出账适用门槛，带额外授权或未识别调用仍保留', () => {
  const f = fixture({}, { catalog: [keeper] });
  const observe = sample => {
    const { tx, r } = f.add(101, { from: X, to: keeper.address, value: '0x0', ...sample });
    return observeFourmemeAddressTx(tx, r, [keeper], { keeperPriceOf });
  };
  const directNative = { input: '0xe9bb84c2' + [X, 1n].map(word).join('') };
  const directToken = { input: '0x9db5dbe4' + [X, stock, 1n].map(word).join(''), logs: [payout(stock, 1n)] };
  const batchRecipient = '0x701ddcf02092fa120733a7ef432005286110136d';
  const batch = { input: '0xffc3a769' + [64, 160, 2, stock, NATIVE_BNB, 2, 1n, 1n].map(word).join(''), logs: [payout(stock, 1n, batchRecipient)] };
  assert.equal(observe(directNative).silentReason, 'keeper_small_transfer');
  assert.equal(observe(directToken).silentReason, 'keeper_small_transfer');
  assert.equal(observe(batch).silentReason, 'keeper_small_transfer');
  const transferFrom = { to: token, input: '0x23b872dd' + [keeper.address, X, 1n].map(word).join(''), logs: [payout(token, 1n)] };
  assert.equal(observe(transferFrom).silentReason, 'keeper_small_transfer');
  assert.ok(observe({ ...directToken, input: '0xabcd1234' + directToken.input.slice(10) }).lines.length);
  assert.ok(observe({ ...directToken, logs: [...directToken.logs, { ...payout(stock, 1n), topics: [APPROVAL, topic(keeper.address), topic(X)] }] }).lines.length);
});

test('Keeper 报价合并刷新，缺价、低可信、过期和请求失败不转成零价', async () => {
  let at = 1795171226000, calls = 0, unavailable = false;
  const prices = createKeeperTransferPrices({ now: () => at, async fetchImpl(url) {
    calls++;
    if (unavailable) throw Error('offline');
    if (url.startsWith('https://api.dexscreener.com/')) return { ok: true, json: async () => [] };
    assert.match(url, /coins\.llama\.fi\/prices\/current\/coingecko:binancecoin,bsc:/);
    const quote = { price: 500, timestamp: at / 1000, confidence: 0.999 };
    return { ok: true, json: async () => ({ coins: { 'coingecko:binancecoin': quote,
      ['bsc:' + stock]: { ...quote, price: 3.37 },
      ['bsc:' + bem]: { ...quote, confidence: 0.8 },
      ['bsc:' + token]: { ...quote, timestamp: quote.timestamp - 301 } } }) };
  } });
  const refresh = prices.refresh();
  assert.equal(prices.refresh(), refresh);
  assert.equal(prices.priceOf(stock), undefined);
  await refresh;
  assert.equal(prices.priceOf(stock), 337000000n);
  assert.equal(prices.priceOf(NATIVE_BNB), 50000000000n);
  assert.equal(prices.priceOf(bem), undefined);
  assert.equal(prices.priceOf(token), undefined);
  await prices.refresh();
  assert.equal(calls, 2);
  unavailable = true;
  at += 60_000;
  await prices.refresh();
  assert.equal(prices.priceOf(stock), 337000000n);
  at += 240_001;
  assert.equal(prices.priceOf(stock), undefined);
  assert.equal(prices.priceOf(NATIVE_BNB), undefined);
});

test('Keeper 备用行情只使用合约和报价币匹配且有成交及流动性的池', async () => {
  const pair = (address, priceUsd, usd, { chainId = 'bsc', quote = token, h24 = 5000 } = {}) => ({
    baseToken: { address }, quoteToken: { address: quote }, chainId, priceUsd, liquidity: { usd }, volume: { h24 },
  });
  const prices = createKeeperTransferPrices({ async fetchImpl(url) {
    if (url.startsWith('https://coins.llama.fi/')) return { ok: false, status: 503 };
    assert.match(url, new RegExp(WBNB));
    return { ok: true, json: async () => [pair(WBNB, '575', 5000000), pair(stock, '3.37', 200000),
      pair(stock, '4', 100000), pair(stock, '900', 800000, { quote: X }),
      pair(stock, '900', 800000, { h24: 12 }), pair(stock, '900', 800000, { chainId: 'ethereum' }),
      pair(bem, '15', 24000)] };
  } });
  await prices.refresh();
  assert.equal(prices.priceOf(NATIVE_BNB), 57500000000n);
  assert.equal(prices.priceOf(stock), 337000000n);
  assert.equal(prices.priceOf(bem), undefined);
});

test('Keeper 报价未返回时区块照常提交，单笔告警无需等待报价', async () => {
  const pending = new Promise(() => {});
  let refreshes = 0;
  const f = fixture({}, { catalog: [keeper], keeperTransferPrices: {
    refresh() { refreshes++; return pending; }, priceOf: () => undefined,
  } });
  await f.monitor.poll();
  f.add(101, { from: X, to: keeper.address, value: '0x0',
    input: '0x9db5dbe4' + [X, stock, 1n].map(word).join(''), logs: [payout(stock, 1n)] });
  f.data.head = 102;
  await f.monitor.poll();
  assert.equal(f.monitor.summary().cursor, 101);
  assert.equal(f.disk._notificationOutbox.length, 1);
  assert.equal(refreshes, 1);
});

test('Keeper 纯被动代币入账不触发估值或通知', () => {
  const f = fixture({}, { catalog: [keeper] });
  const { tx, r } = f.add(101, { from: X, to: token, value: '0x0',
    input: '0xa9059cbb' + [keeper.address, 1n].map(word).join(''),
    logs: [{ address: token, topics: [TRANSFER, topic(X), topic(keeper.address)], data: h(1) }] });
  const result = observeFourmemeAddressTx(tx, r, [keeper], { keeperPriceOf: () => assert.fail('被动收款无需估值') });
  assert.equal(result.passiveIncoming, true);
  assert.equal(result.silent.length, 1);
  assert.deepEqual(result.lines, []);
});

test('已验证精度显示 BEM 的八位小数，展示资产不扩大被动监听', () => {
  const f = fixture();
  const active = f.add(101, { from: A, to: X, value: '0x0', logs: [{ address: bem, topics: [TRANSFER, topic(A), topic(X)], data: h(462) }] });
  assert.match(observeFourmemeAddressTx(active.tx, active.r, cat).lines.join('\n'), /0\.00000462 BEM/);
  const passive = f.add(101, { from: X, to: X, value: '0x0', logs: [{ address: bem, topics: [TRANSFER, topic(X), topic(A)], data: h(462) }] });
  assert.deepEqual(observeFourmemeAddressTx(passive.tx, passive.r, cat).lines, []);
});

test('部署记录与已有创建者通道去重，但新资产事件保留', () => {
  const f = fixture(); const t = f.add(101, { to: null, value: '0x0' }); const creators = [{ ...cat[0], role: 'creator' }];
  assert.match(observeFourmemeAddressTx(t.tx, t.r, creators).lines.join('\n'), /创建合约/);
  assert.equal(observeFourmemeAddressTx(t.tx, t.r, creators, { actorCovered: [A] }).lines.length, 0);
});
test('ERC4337未知入口仍保留账户事件，不能将整笔成功当作账户执行成功', () => {
  const f = fixture(); const t = f.add(101, { from: X, to: ENTRY_POINT_V07, value: '0x0', logs: [{ address: ENTRY_POINT_V07, topics: [USER_OPERATION_EVENT, h(999), topic(A), topic(X)], data: '0x' + [1, 0, 1, 1].map(word).join('') }] });
  assert.match(observeFourmemeAddressTx(t.tx, t.r, cat).lines.join('\n'), /ERC-4337.*执行失败/);
});
test('回执缺失/错链不推进游标、补齐后只报一次', async () => {
  const f = fixture(); await f.monitor.poll(); const t = f.add(101); f.data.head = 102; f.data.receipts.delete(t.tx.hash);
  await assert.rejects(f.monitor.poll(), /回执/); assert.equal(f.disk.fourmemeAddresses.cursor, 100);
  f.data.receipts.set(t.tx.hash, { ...t.r, blockHash: h(99999) }); await assert.rejects(f.monitor.poll(), /回执/);
  f.data.receipts.set(t.tx.hash, t.r); await f.monitor.poll(); assert.equal(f.disk._notificationOutbox.length, 1);
});
test('父哈希错链和提交前重组均不提交部分扫描', async () => {
  const f = fixture(); await f.monitor.poll(); f.add(101); f.data.head = 102; f.data.chain.get(101).parentHash = h(888);
  await assert.rejects(f.monitor.poll(), /父哈希/); assert.equal(f.disk.fourmemeAddresses.cursor, 100);
  f.data.chain.get(101).parentHash = h(1100);
  const rpc = f.opts.rpcBatch; const m = createFourmemeAddressMonitor({ ...f.opts, rpcBatch: async calls => {
    const result = await rpc(calls); if (calls[0].method === 'eth_getTransactionReceipt') f.data.chain.get(101).hash = h(777); return result;
  } });
  await assert.rejects(m.poll(), /提交前/); assert.equal(f.disk._notificationOutbox, undefined);
});
test('重组回滚、已发更正、新链重扫与去重', async () => {
  const f = fixture(); await f.monitor.poll(); f.add(101); f.data.head = 102; await f.monitor.poll();
  const b = f.data.chain.get(101); b.hash = h(9999); b.transactions = [];
  await f.monitor.poll(); assert.equal(f.disk.fourmemeAddresses.reorgs, 1); assert.equal(f.disk._notificationOutbox.length, 2);
  assert.match(f.disk._notificationOutbox[1].payload.title, /重组更正/); await f.monitor.poll(); assert.equal(f.disk._notificationOutbox.length, 2);
});
test('写盘失败原子回滚，不损坏旧字段或发布半份通知', async () => {
  const f = fixture(); await f.monitor.poll(); const before = f.disk; f.add(101); f.data.head = 102; f.failWrite = true;
  await assert.rejects(f.monitor.poll(), /disk full/); assert.deepEqual(f.disk, before); f.failWrite = false;
  await f.monitor.poll(); assert.equal(f.disk._notificationOutbox.length, 1);
});
test('单次强制超时释放、迟到结果隔离，不刷异常/恢复卡', async () => {
  const f = fixture({}, { timeoutMs: 20, roundTimeoutMs: 10 }); await f.monitor.poll();
  f.data.head = 102; f.add(101); f.data.hang = true; await assert.rejects(f.monitor.poll(), /超时/);
  assert.equal(f.monitor.summary().activeTask, null); assert.equal(f.disk.fourmemeAddresses.cursor, 100);
  assert.equal(f.disk._notificationOutbox, undefined);
  assert.equal(f.disk.fourmemeAddresses.health.failureKind, 'timeout');
  f.data.hang = false; await f.monitor.poll(); f.data.release(); await new Promise(r => setTimeout(r, 30));
  assert.equal(f.disk._notificationOutbox.length, 1); assert.equal(f.disk.fourmemeAddresses.cursor, 101);
});
test('持续60秒失败告警一次；重启保留事件，追上且稳定30秒恢复一次', async () => {
  let at = 1000;
  const f = fixture({}, { now: () => at }); await f.monitor.poll(); f.data.fail = true;
  for (let i = 0; i < 6; i++) await assert.rejects(f.monitor.poll());
  assert.equal(f.disk._notificationOutbox, undefined);
  at += 60001; await assert.rejects(f.monitor.poll());
  assert.equal(f.disk._notificationOutbox.length, 1);
  const restarted = createFourmemeAddressMonitor(f.opts);
  await assert.rejects(restarted.poll()); assert.equal(f.disk._notificationOutbox.length, 1);
  f.data.fail = false; await restarted.poll(); // same head must not recover
  assert.equal(f.disk.fourmemeAddresses.health.alerted, true);
  f.data.head++; await restarted.poll(); at += 15000; f.data.head++; await restarted.poll();
  assert.equal(f.disk._notificationOutbox.length, 1);
  at += 15000; f.data.head++; await restarted.poll();
  assert.equal(f.disk._notificationOutbox.length, 2);
  assert.match(f.disk._notificationOutbox[1].payload.content, /游标：103/);
  await restarted.poll(); assert.equal(f.disk._notificationOutbox.length, 2);
});

test('反复短抖动不刷卡；持续落后即使RPC成功也告警；稳定期失败重新计时', () => {
  const s = { cursor: 100, lastProgressAt: 1000, health: {} };
  const wait = Object.assign(Error('预算暂满'), { rpcBudget: true });
  for (let at = 1000; at < 200000; at += 10000) {
    assert.equal(updateAddressHealth(s, { at, head: s.cursor + 1, error: wait }), null);
    s.cursor++; s.lastProgressAt = at + 5000;
    assert.equal(updateAddressHealth(s, { at: at + 5000, head: s.cursor }), null);
  }
  assert.equal(s.health.alerted || false, false);
  updateAddressHealth(s, { at: 200000, head: s.cursor + 100 });
  s.cursor++; s.lastProgressAt = 260001;
  assert.match(updateAddressHealth(s, { at: 260001, head: s.cursor + 100 }).title, /异常/);
  s.cursor++; s.lastProgressAt = 261000;
  updateAddressHealth(s, { at: 261000, head: s.cursor });
  updateAddressHealth(s, { at: 280000, head: s.cursor, error: wait });
  s.cursor++; s.lastProgressAt = 290000;
  updateAddressHealth(s, { at: 290000, head: s.cursor });
  assert.equal(updateAddressHealth(s, { at: 300000, head: s.cursor }), null);
  assert.equal(s.health.alerted, true);
  s.cursor++; s.lastProgressAt = 320000;
  assert.match(updateAddressHealth(s, { at: 320000, head: s.cursor }).title, /恢复/);
});
test('新增地址独立生效区块，旧地址掉线期间历史仍连续补回', async () => {
  const f = fixture({}, { catalog: [cat[0]], maxBlocks: 2 }); await f.monitor.poll(); f.add(101); f.add(102, { from: B }); f.data.head = 104;
  const m = createFourmemeAddressMonitor({ ...f.opts, catalog: cat }); await m.poll();
  assert.equal(f.disk._notificationOutbox.length, 1); assert.equal(f.disk.fourmemeAddresses.catalog[1].activationBlock, 103);
});

test('长期缺失锚块恢复实时窗口，完整保留原区间和目录；写盘失败及重启安全', async () => {
  const f = fixture();
  await f.monitor.poll();
  const old = f.disk.fourmemeAddresses;
  f.data.head = 5001;
  for (let n=4980; n<=5001; n++) f.data.chain.set(n, { number: hex(n), hash: h(n+1000), parentHash: h(n+999), timestamp: hex(1795000000+n), transactions: [] });
  f.data.chain.delete(100);
  f.add(4999);
  const opts = { ...f.opts, feed: () => ({latestHeadBlock:5001}), verifyBoundary: async n => f.data.chain.get(n) };
  const monitor = createFourmemeAddressMonitor(opts);
  await assert.rejects(createFourmemeAddressMonitor({ ...opts, verifyBoundary: async n=>({...f.data.chain.get(n),hash:h(1)}) }).poll(), /边界/);
  assert.equal(f.disk.fourmemeAddresses.cursor,100);
  f.failWrite = true;
  await assert.rejects(monitor.poll(), /disk full/);
  assert.equal(f.disk.fourmemeAddresses.realtimeGaps, undefined);
  f.failWrite = false;
  await monitor.poll();
  const state=f.disk.fourmemeAddresses, gap=state.realtimeGaps[0];
  assert.deepEqual([state.cursor,gap.from,gap.to,gap.cursor], [5000,101,4980,100]);
  assert.deepEqual(gap.anchors, old.anchors);
  assert.deepEqual(gap.catalog, old.catalog);
  assert.equal(gap.endHash,h(5980));
  assert.equal(f.disk._notificationOutbox.length,1);
  const again=fixture(f.disk);
  again.data.chain=f.data.chain;
  again.data.head=5001;
  await again.monitor.poll();
  assert.deepEqual(again.disk.fourmemeAddresses.realtimeGaps,[gap]);
  assert.equal(again.disk._notificationOutbox.length,1);
});

test('旧消息持续抵达不阻止独立头块核验，超大跳变不用单个订阅值', async () => {
  const {createHeadReader}=await import('./verified-head.mjs');
  let now=100000, calls=0;
  const feed={connected:true, lastHeadAt:now,latestHeadBlock:1000, chainTime:1000};
  const latest=createHeadReader({feed:()=>feed,now:()=>now,read:async()=>{calls++;return 2200;}});
  assert.deepEqual(await Promise.all([latest(),latest()]),[2200,2200]);
  assert.equal(calls,1);
  feed.latestHeadBlock=2201;feed.chainTime=now;
  assert.equal(await latest(),2201);
  feed.latestHeadBlock=50000;
  assert.equal(await latest(),2200);
  assert.equal(calls,2);
});

test('历史独立核验两端，分批断点重启，不覆盖实时游标也不启动超大回放', async () => {
  const f = fixture();
  f.data.head = 130;
  await f.monitor.poll();
  const live = f.store.state.fourmemeAddresses;
  const g = { cursor: 100, from: 101, to: 111, endHash: h(1111), anchors: [{number: 100, hash:h(1100)}],
    catalog: live.catalog.map(a => ({ ...a, activationBlock: 100 })) };
  live.realtimeGaps = [{ ...g, to: 4000000 }, g];
  f.add(102); f.add(110);
  await f.monitor.backfill();
  assert.equal(f.disk.fourmemeAddresses.cursor,129);
  assert.equal(f.disk.fourmemeAddresses.realtimeGaps[1].cursor,108);
  f.data.head++;
  await f.monitor.poll();
  const next = fixture(f.disk);
  next.add(110);
  await next.monitor.backfill();
  assert.equal(next.disk.fourmemeAddresses.cursor,130);
  assert.equal(next.disk.fourmemeAddresses.realtimeGaps.length,1);
  assert.equal(next.disk._notificationOutbox.length,2);
  assert.equal(await next.monitor.backfill(), false);
});
test('历史地址锚点不符时保留原缺口，无通知', async () => {
  const f = fixture();
  await f.monitor.poll();
  const live = f.store.state.fourmemeAddresses;
  live.realtimeGaps = [{ cursor: 80, from: 81, to: 90, endHash:h(1), anchors:[{number:80,hash:h(1080)}], catalog:live.catalog }];
  await assert.rejects(f.monitor.backfill(), /重组/);
  assert.equal(f.disk.fourmemeAddresses.realtimeGaps[0].cursor,80);
  assert.equal(f.disk._notificationOutbox,undefined);
});

test('节点仅保留250块时立刻建立缺口，整块回执接管并覆盖间接交易，异常不推进', async () => {
  const f = fixture();
  const rpcFactory = ({ receiptsMode }) => async calls => {
    if (!receiptsMode && calls.some(c => c.method === 'eth_getLogs')) throw Error('only the latest 250 blocks are served: fromBlock must be >= 109');
    return f.opts.rpcBatch(calls);
  };
  const monitor = createFourmemeAddressMonitor({ ...f.opts, rpcFactory, receiptRecovery:true });
  await monitor.poll();
  f.data.head = 137;
  f.add(135, {from:X,to:X,value:'0x0',logs:[{address:token, topics:[TRANSFER,topic(A),topic(B)],data:h(12)}]});
  await assert.rejects(monitor.poll(),/latest/);
  await monitor.poll();
  assert.equal(f.disk.fourmemeAddresses.cursor,136);
  assert.equal(f.disk.fourmemeAddresses.realtimeGaps[0].to,133);
  assert.equal(f.disk._notificationOutbox.length,1);
  const t = f.add(101);
  f.data.receipts.delete(t.tx.hash);
  await assert.rejects(monitor.backfill(), /整块回执/);
  assert.equal(f.disk.fourmemeAddresses.realtimeGaps[0].cursor,100);
});

test('历史补查在实时扫描读块期间提交，不能复活已关闭的缺口', async () => {
  const f = fixture();
  await f.monitor.poll();
  const live=f.store.state.fourmemeAddresses;
  live.realtimeGaps=[{cursor:90,from:91,to:92,endHash:h(1092),anchors:[{number:90,hash:h(1090)}],catalog:live.catalog}];
  let release, entered;
  const paused=new Promise(r=>{entered=r;});
  const wait=new Promise(r=>{release=r;});
  const monitor=createFourmemeAddressMonitor({...f.opts, rpcFactory: ({history}) => async calls=>{
    if(!history && calls.some(c=>c.method==='eth_getLogs')) { entered(); await wait; }
    return f.opts.rpcBatch(calls);
  }});
  f.data.head++;
  const polling=monitor.poll();
  await paused;
  await monitor.backfill();
  release();
  await polling;
  assert.equal(f.disk.fourmemeAddresses.cursor,101);
  assert.equal(f.disk.fourmemeAddresses.realtimeGaps.length,0);
});

test('历史额度让行不记为业务异常，保留断点和下一轮资格', async () => {
  const f = fixture();
  await f.monitor.poll();
  const live = f.store.state.fourmemeAddresses;
  live.realtimeGaps = [{cursor:90,from:91,to:92,endHash:h(1092),anchors:[{number:90,hash:h(1090)}],catalog:live.catalog}];
  const monitor = createFourmemeAddressMonitor({ ...f.opts,
    rpcFactory: () => async () => { throw Object.assign(Error('等待'),{rpcBudget:true}); } });
  assert.equal(await monitor.backfill(),false);
  assert.equal(monitor.summary().replayYields,1);
  assert.equal(monitor.summary().gaps[0].failures,0);
  assert.equal(await f.monitor.backfill(),true);
});
