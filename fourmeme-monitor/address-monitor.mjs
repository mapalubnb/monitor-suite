import { sample } from '../shared/runtime-health.mjs';
import { withDeadline, withAbortSignal, createDeadlineSignal } from '../shared/request-deadline.mjs';
import { decodeOperationalCall, describeOperationalAction } from '../flap-monitor/operational-call-codec.mjs';
import { USER_OPERATION_EVENT, receiptUserOperations, userOperationResult } from '../flap-monitor/erc4337-codec.mjs';
import { FOURMEME_ADDRESS_CATALOG, KNOWN_ASSETS, VERIFIED_ASSET_DISPLAY } from './address-catalog.mjs';
import { formatBeijingTime } from '../shared/display-format.cjs';
import { addressRpcFailure } from './address-rpc.mjs';
import { cardStatus, cardTime } from './card-style.mjs';
import { observedSafeExecution } from './safe-execution-delivery.mjs';
import { KEEPER_TRANSFER_LIMIT_WEI, NATIVE_BNB, keeperTransferValueWei } from './keeper-transfer-prices.mjs';

export const TRANSFER = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';
export const APPROVAL = '0x8c5be1e5ebec7d5bd14f71427d1e84f3dd0314c0f7b2291e5b200ac8c7c3b925';
const lower = x => String(x || '').toLowerCase();
const hashOK = x => /^0x[a-f0-9]{64}$/i.test(x || '');
const addressOK = x => /^0x[a-f0-9]{40}$/i.test(x || '');
const hex = n => '0x' + n.toString(16);
const num = x => { if (!/^0x[0-9a-f]+$/i.test(x || '')) throw Error('地址监控 RPC 数量无效'); const n = Number(BigInt(x)); if (!Number.isSafeInteger(n)) throw Error('RPC 数量越界'); return n; };
const topicAddress = t => /^0x0{24}[a-f0-9]{40}$/i.test(t || '') ? lower('0x' + t.slice(-40)) : '';
const link = a => `[${a}](https://bscscan.com/address/${a})`;
const amount = (n, decimals) => { const v = BigInt(n).toString().padStart(decimals + 1, '0'); return decimals ? (v.slice(0, -decimals) + '.' + v.slice(-decimals)).replace(/\.?0+$/, '') : v; };
const REBATE_KEEPER = '0xee5617402708bc9560772f753213ddae852c38ed';
const REBATE_SELECTOR = '0xffb83a52';
const REBATE_COMPLETION = '0x0b930379a90ac974f8f7af77345b7d40a967fc4ea295de11245b4045781ecdf3';
const REBATE_TRANSFER_COMPANION = '0x0226a2f5c1ae0e071aeec3d4ebafcefdc5c549be11f40ed27e76e802acccf374';
// Additional token-side evidence observed in verified claims. These logs must
// immediately follow the matching ERC-20 payout and never count as a second payout.
const REBATE_INDEXED_TRANSFER = '0xb4b510017fa3548bf934bbeafb570ebc4f19982ace19ae88d2de59a13addebf1';
const REBATE_TRANSFER_DETAIL = '0x9a8d7f00134dbeb247c794c30e4a85c26fe32a8a29dab58289e81e1aa3e66cc9';
const uintWord = /^0x[a-f0-9]{64}$/i;
const displayAsset = (token, assets) => assets[token] ?? VERIFIED_ASSET_DISPLAY[token];

const KEEPER_BATCH_RECIPIENT = '0x701ddcf02092fa120733a7ef432005286110136d';
const wordNumber = word => BigInt('0x' + word);
const wordAddress = word => topicAddress('0x' + word);
const addAmount = (totals, asset, raw) => { if (raw) totals.set(asset, (totals.get(asset) || 0n) + raw); };

function decodeKeeperPayouts(words, claim) {
  const start = claim ? 5 : 2;
  if (words.length < start + 2 || wordNumber(words[claim ? 1 : 0]) !== BigInt(start * 32)
      || wordNumber(words[start]) > BigInt(words.length - start - 2)) return null;
  const count = Number(wordNumber(words[start])), amountStart = start + count + 1;
  const end = amountStart + count + 1;
  if (end > words.length || wordNumber(words[claim ? 2 : 1]) !== BigInt(amountStart * 32)
      || wordNumber(words[amountStart]) !== BigInt(count)) return null;
  if (claim) {
    if (end >= words.length || wordNumber(words[4]) !== BigInt(end * 32)
        || (wordNumber(words[end]) + 31n) / 32n !== BigInt(words.length - end - 1)) return null;
  } else if (end !== words.length) return null;
  const totals = new Map();
  for (let i = 0; i < count; i++) {
    const asset = wordAddress(words[start + i + 1]);
    if (!asset) return null;
    addAmount(totals, asset, wordNumber(words[amountStart + i + 1]));
  }
  return totals;
}

function verifyKeeperPayout(logs, watched, recipient, totals, claim) {
  if (!totals || !addressOK(recipient) || recipient === REBATE_KEEPER || watched.has(recipient)) return false;
  let previous = null;
  const actual = new Map();
  for (const l of logs) {
    const token = lower(l.address), topic = lower(l.topics?.[0]), data = lower(l.data);
    if (!addressOK(token) || token === NATIVE_BNB || watched.has(token)
        || topicAddress(l.topics?.[1]) !== REBATE_KEEPER || topicAddress(l.topics?.[2]) !== recipient) return false;
    if (topic === TRANSFER && l.topics.length === 3 && uintWord.test(data)) {
      addAmount(actual, token, BigInt(data));
      previous = { token, data, indexed: false };
      continue;
    }
    if (previous?.token !== token) return false;
    if (claim && topic === REBATE_INDEXED_TRANSFER && !previous.indexed && l.topics.length === 4
        && uintWord.test(l.topics[3]) && data === previous.data) {
      previous.indexed = true;
      continue;
    }
    if (l.topics.length !== 3) return false;
    if (previous.indexed) {
      if (topic !== REBATE_TRANSFER_DETAIL || !/^0x[a-f0-9]{192}$/.test(data)
          || data.slice(66, 130) !== previous.data.slice(2)) return false;
    } else if (topic !== REBATE_TRANSFER_COMPANION || !/^0x[a-f0-9]{128}$/.test(data)
        || data.slice(0, 66) !== previous.data) return false;
    previous = null;
  }
  for (const [asset, raw] of actual) if (totals.get(asset) !== raw) return false;
  for (const [asset, raw] of totals) if (asset !== NATIVE_BNB && actual.get(asset) !== raw) return false;
  return true;
}

// Price a transfer only when the transaction and receipt jointly describe it.
// Independent watched addresses, unrelated events and management calls retain
// their existing alerts even when there is also a small transfer.
function matchKeeperTransfer(tx, receipt, watched) {
  if (!watched.has(REBATE_KEEPER) || receipt.status !== '0x1') return null;
  const from = lower(tx.from), to = lower(tx.to), input = lower(tx.input), logs = receipt.logs || [];
  if (!addressOK(from) || !addressOK(to) || from === to
      || [from, to].some(a => a !== REBATE_KEEPER && watched.has(a))) return null;
  const native = BigInt(tx.value || '0x0');
  if (native > 0n) {
    if (input !== '0x' || logs.length || (from !== REBATE_KEEPER && to !== REBATE_KEEPER)) return null;
    return { totals: new Map([[NATIVE_BNB, native]]) };
  }
  const log = logs[0];
  if (to !== REBATE_KEEPER && (logs.length !== 1 || lower(log.address) !== to || log.topics?.length !== 3
      || lower(log.topics[0]) !== TRANSFER || ![log.topics[1], log.topics[2]].some(t => topicAddress(t) === REBATE_KEEPER))) return null;
  if (!/^0x[a-f0-9]{8}(?:[a-f0-9]{64})+$/.test(input)) return null;
  const selector = input.slice(0, 10), words = input.slice(10).match(/.{64}/g);
  if (to === REBATE_KEEPER) {
    const claim = selector === REBATE_SELECTOR;
    let totals, recipient, payoutLogs = logs;
    if (claim) {
      if (!/^0x0+$/i.test(tx.value || '')) return null;
      const end = logs.at(-1);
      if (lower(end?.address) !== REBATE_KEEPER || end.topics?.length !== 1 || lower(end.topics[0]) !== REBATE_COMPLETION
          || lower(end.data) !== '0x' + words[0]) return null;
      payoutLogs = logs.slice(0, -1);
      recipient = from;
      totals = decodeKeeperPayouts(words, claim);
    } else if (selector === '0xe9bb84c2' && words.length === 2 && !logs.length) { // transferEth
      recipient = wordAddress(words[0]);
      totals = new Map([[NATIVE_BNB, wordNumber(words[1])]]);
    } else if (selector === '0x9db5dbe4' && words.length === 3) { // transferERC20
      recipient = wordAddress(words[0]);
      const token = wordAddress(words[1]);
      if (!token || token === NATIVE_BNB || watched.has(token)) return null;
      totals = new Map();
      addAmount(totals, token, wordNumber(words[2]));
    } else if (selector === '0xffc3a769') { // transfer(address[],uint256[])
      recipient = KEEPER_BATCH_RECIPIENT;
      totals = decodeKeeperPayouts(words, claim);
    } else return null;
    if (!verifyKeeperPayout(payoutLogs, watched, recipient, totals, claim)) return null;
    return { totals, claim, internalRecipient: recipient };
  }
  let sender, recipient, raw;
  if (selector === '0xa9059cbb' && words.length === 2) {
    [sender, recipient, raw] = [from, wordAddress(words[0]), words[1]];
  } else if (selector === '0x23b872dd' && words.length === 3) {
    [sender, recipient, raw] = [wordAddress(words[0]), wordAddress(words[1]), words[2]];
  } else return null;
  // Plain token receipts already follow the passive-income policy without a quote.
  if (sender !== REBATE_KEEPER || !recipient || watched.has(recipient)
      || topicAddress(log.topics[1]) !== sender || topicAddress(log.topics[2]) !== recipient || lower(log.data) !== '0x' + raw) return null;
  return { totals: new Map([[to, wordNumber(raw)]]) };
}

export function renderFourmemeAddressContent({ result, catalog, txHash, block, observedAt, chainAt }) {
  const action = result.failed ? cardStatus('failed', '关联操作 / 交易失败')
    : result.lines.some(l => /资产转移|直接转移/.test(l)) ? '💸 资金变动'
    : result.lines.some(l => /授权/.test(l)) ? '🔑 代币授权' : '🔎 关联操作';
  const labels = result.touched.map(a => { const info = catalog.find(c => c.address === a); return `${info.label}：${link(a)}（${info.evidence}）`; });
  return [action, ...labels, ...result.lines, `[交易](https://bscscan.com/tx/${txHash}) / [区块 ${block}](https://bscscan.com/block/${block})`,
    ...(chainAt ? [`链上时间：${formatBeijingTime(chainAt)}`] : []), `${cardTime(observedAt)}（监控发现）`].join('\n');
}
function validBlock(b, n, full = false) {
  if (!b || num(b.number) !== n || !hashOK(b.hash) || !hashOK(b.parentHash) || (full && (!Array.isArray(b.transactions) || b.transactions.some(t => !t || typeof t !== 'object' || !hashOK(t.hash) || num(t.blockNumber) !== n || lower(t.blockHash) !== lower(b.hash))))) throw Error(`地址监控区块 ${n} 不完整，保留缺口`);
  return b;
}
export function addressLogFilters(addresses, from, to) {
  const topics = addresses.map(a => '0x' + a.slice(2).padStart(64, '0'));
  return [ [[TRANSFER, APPROVAL], topics], [TRANSFER, null, topics], [USER_OPERATION_EVENT, null, topics] ]
    .map(t => ({ fromBlock: hex(from), toBlock: hex(to), topics: t }));
}

// Archive providers may retain receipts but prune wallet-only eth_getLogs.
// Require exactly one valid receipt per transaction before filtering locally.
export function addressReceiptLogs(block, receipts, filters) {
  if (!Array.isArray(receipts) || receipts.length !== block.transactions.length) throw Error('整块回执数量不完整');
  const expected = new Set(block.transactions.map(t => lower(t.hash)));
  const logs = [];
  for (const receipt of receipts) {
    if (!receipt || !expected.delete(lower(receipt.transactionHash)) ||
        lower(receipt.blockHash) !== lower(block.hash) || num(receipt.blockNumber) !== num(block.number) ||
        !['0x0', '0x1'].includes(receipt.status) || !Array.isArray(receipt.logs)) throw Error('整块回执与交易不匹配');
    for (const l of receipt.logs) {
      if (!l || l.removed || !Array.isArray(l.topics) || lower(l.transactionHash) !== lower(receipt.transactionHash)
          || lower(l.blockHash) !== lower(block.hash) || num(l.blockNumber) !== num(block.number)) throw Error('整块日志与交易不匹配');
      if (filters.some(f => f.topics.every((v,i) => v === null ||
        (Array.isArray(v) ? v.includes(lower(l.topics[i])) : v === lower(l.topics[i]))))) logs.push(l);
    }
  }
  if (expected.size) throw Error('整块回执缺失');
  return logs;
}

// Flap policy: pure passive token receipts stay recorded, never promoted to a
// purchase/official operation. Native transfers and mixed active calls stay urgent.
export function observeFourmemeAddressTx(tx, receipt, catalog, { actorCovered = [], assets = KNOWN_ASSETS, keeperPriceOf } = {}) {
  const watched = new Map(catalog.map(a => [a.address, a]));
  const from = lower(tx.from), to = lower(tx.to), touched = new Set();
  const direct = watched.has(from) || watched.has(to);
  if (watched.has(from)) touched.add(from);
  if (watched.has(to)) touched.add(to);
  const operations = receiptUserOperations(receipt).filter(o => watched.has(o.sender));
  for (const op of operations) touched.add(op.sender);
  const active = direct || operations.length > 0;
  const lines = [], silent = [], tokenEvents = [];
  const keeperTransfer = matchKeeperTransfer(tx, receipt, watched);
  // A verified, isolated claim is routine at any size. Only independent
  // transfers need a price; never assign a zero valuation to an unpriced claim.
  const keeperValue = keeperTransfer && !keeperTransfer.claim
    ? keeperTransferValueWei(keeperTransfer.totals, keeperPriceOf, token => displayAsset(token, assets)) : undefined;
  const silentKeeper = keeperTransfer?.claim || (typeof keeperValue === 'bigint' && keeperValue <= KEEPER_TRANSFER_LIMIT_WEI);
  let transfers = null;
  function flushTransfers() {
    if (!transfers) return;
    const { a, b, rows } = transfers, path = `${link(a)} → ${link(b)}`;
    lines.push(rows.length === 1 ? `资产转移：${rows[0]}\n${path}` : `资产转移 · ${rows.length} 项：${path}\n${rows.map(row => `- ${row}`).join('\n')}`);
    transfers = null;
  }
  for (const l of receipt.logs || []) {
    const topic = lower(l.topics?.[0]);
    if (![TRANSFER, APPROVAL].includes(topic)) continue;
    const a = topicAddress(l.topics[1]), b = topicAddress(l.topics[2]);
    if (!watched.has(a) && !(topic === TRANSFER && watched.has(b))) continue;
    if (![3, 4].includes(l.topics.length)) continue;
    const token = lower(l.address), meta = displayAsset(token, assets);
    const raw = l.topics.length === 4 ? l.topics[3] : l.data;
    if (!uintWord.test(raw || '')) continue;
    const event = { token, from: a, to: b, kind: topic === TRANSFER ? 'transfer' : 'approval', rawAmount: raw, logIndex: l.logIndex, nft: l.topics.length === 4 };
    tokenEvents.push(event);
    if (silentKeeper) continue;
    if (!active && !assets[token]) { silent.push(event); continue; }
    if (watched.has(a)) touched.add(a); if (watched.has(b)) touched.add(b);
    const quantity = l.topics.length === 4 ? `NFT ID ${BigInt(raw)}` : meta ? `${amount(raw, meta.decimals)} ${meta.symbol}` : `数量原始整数 ${BigInt(raw)}（精度未知）`;
    if (topic === TRANSFER) {
      if (transfers?.a !== a || transfers?.b !== b) flushTransfers();
      transfers ||= { a, b, rows: [] };
      transfers.rows.push(`${link(token)}｜${quantity}`);
    } else {
      flushTransfers();
      lines.push(`授权变更：${link(token)}｜${quantity}\n${link(a)} → ${link(b)}`);
    }
  }
  flushTransfers();
  if (silentKeeper) {
    return { lines, touched: [...touched], silent: tokenEvents, failed: false, passiveIncoming: false,
      silentReason: keeperTransfer.claim ? 'keeper_rebate' : 'keeper_small_transfer',
      ...(!keeperTransfer.claim && { keeperValueWei: keeperValue.toString() }),
      keeperNativeWei: (keeperTransfer.totals.get(NATIVE_BNB) || 0n).toString() };
  }
  const failed = num(receipt.status) === 0;
  const native = BigInt(tx.value || '0x0');
  if (direct && native > 0n) lines.unshift(`${failed ? '尝试转移（交易失败，未生效）' : '直接转移'} ${amount(native, 18)} BNB：${link(from)} → ${to ? link(to) : '新合约'}`);
  const keeperPayoutBnb = keeperTransfer?.internalRecipient && keeperTransfer.totals.get(NATIVE_BNB);
  if (keeperPayoutBnb) lines.unshift(`资产转移：${amount(keeperPayoutBnb, 18)} BNB\n${link(REBATE_KEEPER)} → ${link(keeperTransfer.internalRecipient)}`);
  const actorOnly = watched.get(from)?.role === 'creator' && actorCovered.includes(from) && (!watched.has(to) || watched.get(to)?.role === 'creator');
  if (direct && (!actorOnly || lines.length)) {
    if (!to) lines.push(`创建合约：${failed ? '失败' : link(lower(receipt.contractAddress))}`);
    else if ((tx.input || '0x').length >= 10) {
      const action = decodeOperationalCall({ to, data: tx.input, value: tx.value || '0x0' });
      lines.push(`${failed ? '调用尝试（交易失败，未生效）' : '调用解码（内部效果仍以事件核验）'}：${describeOperationalAction(action, assets, { formatOwner: link })}`);
    } else if (!lines.length && watched.has(from)) lines.push(`地址主动交易：${link(from)} → ${link(to)}`);
  }
  for (const op of operations) {
    const result = userOperationResult(receipt, op);
    lines.push(`ERC-4337 账户操作：${link(op.sender)}｜nonce ${op.userOpNonce}｜${({ executed: '执行成功', failed: '执行失败', unverified: '账户执行待核验' })[result.status]}${result.reason ? `（${result.reason}）` : ''}`);
  }
  const passiveIncoming = !active && tokenEvents.length > 0
    && tokenEvents.every(e => e.kind === 'transfer' && !watched.has(e.from) && watched.has(e.to));
  return { lines: passiveIncoming ? [] : lines, touched: [...touched], silent: passiveIncoming ? tokenEvents : silent, failed, passiveIncoming };
}

// One persisted incident stream. Failed rounds never advance the scan cursor;
// success alone is insufficient to close an incident while a backlog remains.
export function updateAddressHealth(state, { at, head, error, stallMs = 60000, recoveryMs = 30000 }) {
  const h = state.health ||= {};
  h.lastAttemptAt = at;
  const lag = Math.max(0, (head || 0) - (state.cursor || 0));
  if (error) {
    h.failures = (h.failures || 0) + 1;
    h.failureSince ??= at;
    h.failureCursor ??= state.cursor ?? null;
    h.lastError = error.message; h.failureKind = error.addressFailureKind || addressRpcFailure(error);
    h.provider = error.provider || ''; h.retryAt = error.retryAfterMs > 0 ? at + error.retryAfterMs : null;
    h.healthySince = null; h.healthyChecks = 0;
  } else {
    h.failures = 0; h.lastSuccessAt = at; h.retryAt = null;
    if (h.failureCursor == null || state.cursor > h.failureCursor) { h.failureSince = null; h.failureCursor = null; }
  }
  const since = error ? (h.failureSince ?? at) : (state.lastProgressAt ?? h.lastSuccessAt ?? at);
  // A single timeout or a burst of budget waits is diagnostic, not a new card.
  if (lag > 32) h.lagSince ??= at; else h.lagSince = null;
  const stalled = at - since >= stallMs || (h.lagSince != null && at - h.lagSince >= stallMs);
  if (stalled && !h.alerted) {
    h.alerted = true; h.incidentAt = at; h.incidentCursor = state.cursor ?? null;
    h.healthySince = null; h.healthyChecks = 0; h.status = 'stalled';
    const lagging = h.lagSince != null && at - h.lagSince >= stallMs;
    return { title: '监控异常', content: `${cardStatus('warning', `地址扫描异常 / 持续 ${Math.floor((at - (lagging ? h.lagSince : since)) / 1000)} 秒`)}\n${error ? h.lastError : lagging ? '扫描持续落后超过32块' : '链上扫描持续未推进'}\n游标：${state.cursor ?? '待建立'} / 头块：${head || '未知'} / 落后 ${lag} 块\n失败区块未跳过，原缺口与去重保留，WSS＋1秒调度继续补扫。` };
  }
  const caughtUp = !error && !stalled && lag <= 2 && (h.incidentCursor == null || state.cursor > h.incidentCursor);
  if (h.alerted && caughtUp) {
    h.healthySince ??= at; h.healthyChecks = (h.healthyChecks || 0) + 1;
    if (at - h.healthySince >= recoveryMs && h.healthyChecks >= 3) {
      h.alerted = false; h.status = 'healthy'; h.lastError = ''; h.failureKind = ''; h.failureSince = null;
      h.recoveredAt = at; h.healthySince = null; h.healthyChecks = 0;
      return { title: '监控恢复', content: `${cardStatus('healthy', `稳定核验至少 ${Math.floor(recoveryMs / 1000)} 秒 / 游标已推进`)}\n当前游标：${state.cursor} / 头块：${head} / 落后 ${lag} 块\n实时扫描已恢复，保留历史去重。${state.realtimeGaps?.length ? '仍有 ' + state.realtimeGaps.length + ' 段历史缺口待核验。' : ''}` };
    }
    h.status = 'recovering';
  } else {
    h.healthySince = null; h.healthyChecks = 0;
    h.status = h.alerted ? 'stalled' : error ? 'waiting' : 'healthy';
    if (!error && !h.alerted) { h.lastError = ''; h.failureKind = ''; }
  }
  return null;
}

export function createFourmemeAddressMonitor({ store, rpcBatch, rpcFactory, now = Date.now, wake = () => {}, stopped = () => false,
  enabled = true, catalog = FOURMEME_ADDRESS_CATALOG, actorCovered = () => [], feed = () => ({}), mergeSafeExecutions = false,
  keeperTransferPrices, verifyBoundary, receiptRecovery = false, maxBlocks = 32, confirmations = 0, timeoutMs = 12000, roundTimeoutMs = 25000 } = {}) {
  if (catalog.length === 0 || catalog.some(a => !addressOK(a.address)) || new Set(catalog.map(a => a.address)).size !== catalog.length) throw Error('地址目录无效或重复');
  let task = null, runtime = { head: 0, lastAttemptAt: 0 };
  const read = () => store.state.fourmemeAddresses || { anchors: [], seen: {}, passive: [], health: {}, catalog: [] };
  const notice = (title, content, detail = {}) => ({ title: `Four.meme 地址 ${title}`, content, template: title === '监控恢复' ? 'green' : title === '监控异常' ? 'yellow' : 'orange', skipAi: true,
    moduleContext: 'Four.meme 独立地址监控', fourmemeAddress: { detectedAt: now(), ...detail } });
  // Cold or stale quotes still fail open. Never wait for price APIs in a scan.
  const keeperPriceOf = asset => {
    if (!keeperTransferPrices) return undefined;
    const price = keeperTransferPrices.priceOf(asset);
    if (price === undefined && (asset === NATIVE_BNB || displayAsset(asset, KNOWN_ASSETS))) keeperTransferPrices.refresh();
    return price;
  };
  // Both paths verify identical receipts, including parent links and a final
  // canonical header. Only the live path may publish a new live cursor.
  async function scanWindow(draft, end, call, blocks, notices, receiptsMode = false) {
    const start = draft.cursor + 1, numbers = Array.from({ length: end - start + 1 }, (_, i) => start + i);
    const filters = addressLogFilters(draft.catalog.map(a => a.address), start, end);
    const [full, lists] = await Promise.all([blocks(numbers, true), receiptsMode ? [] :
      call(filters.map(f => ({ method: 'eth_getLogs', params: [f] })))]);
    const verified = new Map();
    if (receiptsMode) {
      for (const block of full) {
        const [receipts] = await call([{method:'eth_getBlockReceipts', params:[block.number]}]);
        lists.push(addressReceiptLogs(block, receipts, filters));
        for (const receipt of receipts) verified.set(lower(receipt.transactionHash), receipt);
      }
    }
    const byNumber = new Map(full.map(b => [num(b.number), b]));
    let parent = draft.anchors.at(-1).hash;
    for (const b of full) { if (lower(b.parentHash) !== parent) throw Error('地址监控区块父哈希不连续'); parent = lower(b.hash); }
    const activations = new Map(draft.catalog.map(a => [a.address, a.activationBlock]));
    const candidates = new Map();
    for (const b of full) for (const tx of b.transactions) {
      const height = num(b.number);
      if (height > activations.get(lower(tx.from)) || height > activations.get(lower(tx.to))) candidates.set(lower(tx.hash), tx);
    }
    for (const list of lists) {
      if (!Array.isArray(list)) throw Error('地址监控日志响应无效');
      for (const l of list) {
        const b = byNumber.get(num(l.blockNumber));
        if (!b || l.removed || lower(l.blockHash) !== lower(b.hash)) throw Error('地址监控日志与主链区块不一致');
        const tx = b.transactions.find(t => lower(t.hash) === lower(l.transactionHash));
        if (!tx) throw Error('地址监控日志缺少所属交易');
        candidates.set(lower(tx.hash), tx);
      }
    }
    const txs = [...candidates.values()];
    // Keep receipt batches bounded; a failed chunk prevents cursor advance.
    for (let i = 0; i < txs.length; i += 20) {
      const chunk = txs.slice(i, i + 20);
      const receipts = receiptsMode ? chunk.map(t => verified.get(lower(t.hash))) : await call(chunk.map(t => ({ method: 'eth_getTransactionReceipt', params: [t.hash] })));
      for (const [j, tx] of chunk.entries()) {
        const r = receipts[j], n = num(tx.blockNumber), b = byNumber.get(n);
        if (!r || lower(r.transactionHash) !== lower(tx.hash) || lower(r.blockHash) !== lower(b.hash) || num(r.blockNumber) !== n || !['0x0', '0x1'].includes(r.status) || !Array.isArray(r.logs) || r.logs.some(l => l.removed || lower(l.blockHash) !== lower(b.hash) || lower(l.transactionHash) !== lower(tx.hash) || num(l.blockNumber) !== n)) throw Error('地址监控回执不完整或已重组');
        const eligible = draft.catalog.filter(a => n > a.activationBlock);
        const result = observeFourmemeAddressTx(tx, r, eligible, { actorCovered: actorCovered(), keeperPriceOf });
        const id = `${lower(b.hash)}:${lower(tx.hash)}`;
        if (result.silent.length || result.silentReason) {
          const reason = result.silentReason || (result.passiveIncoming ? 'passive_token_income' : 'unknown_asset');
          draft.passive.push({ id, block: n, tx: tx.hash, observedAt: now(), reason, eventCount: result.silent.length, events: result.silent.slice(0, 100),
            ...(result.silentReason && { keeperNativeWei: result.keeperNativeWei }),
            ...(result.keeperValueWei !== undefined && { keeperValueWei: result.keeperValueWei }) });
          draft.silentTransactions = (draft.silentTransactions || 0) + 1;
          if (reason === 'keeper_rebate') draft.keeperRebates = (draft.keeperRebates || 0) + 1;
          if (reason === 'keeper_small_transfer') draft.keeperSmallTransfers = (draft.keeperSmallTransfers || 0) + 1;
        }
        if (!result.lines.length || draft.seen[id]) continue;
        const detectedAt = now();
        const chainAt = num(b.timestamp) * 1000;
        if (!draft.endHash && chainAt > 0) sample('address.discovery', detectedAt - chainAt);
        const safeExecution = mergeSafeExecutions && observedSafeExecution(tx, r, result);
        if (safeExecution) result.lines[0] = 'Safe 执行成功（链上回执已核验）';
        notices.push({ ...notice('关联地址观察', renderFourmemeAddressContent({ result, catalog: eligible,
          txHash: tx.hash, block: n, observedAt: detectedAt, chainAt }), { txHash: tx.hash, block: n, chainAt,
            ...(safeExecution ? { safeExecution } : {}) }),
          ...(result.failed ? { template: 'red' } : {}),
          title: result.failed ? 'Four.meme 关联地址观察｜交易失败' : 'Four.meme 关联地址观察' });
        draft.seen[id] = { tx: tx.hash, block: n, detectedAt };
      }
    }
    const [final] = await blocks([end]);
    if (lower(final.hash) !== lower(full.at(-1).hash)) throw Error('地址监控提交前检测到重组');
    draft.lastChainAt = num(final.timestamp) * 1000 || null;
    draft.cursor = end;
    draft.anchors = [...draft.anchors, ...full.map(b => ({ number: num(b.number), hash: lower(b.hash) }))].slice(-64);
  }

  let replaying = false;
  const cold = g => !g.automatic && g.to - g.from + 1 > 10_000;
  const ready = g => !cold(g) && !(g.retryAt > now()) && g.cursor < g.to;
  async function backfill() {
    const live = read();
    if (!enabled || stopped() || replaying || !live.cursor || live.health?.failures ||
        Math.max(runtime.head, feed().latestHeadBlock || 0) - confirmations - live.cursor > 4) return false;
    const gap = live.realtimeGaps?.find(ready);
    if (!gap) return false;
    replaying = true;
    const deadline = createDeadlineSignal(roundTimeoutMs);
    const locate = () => read().realtimeGaps?.find(g => g.from === gap.from && g.to === gap.to && g.cursor === gap.cursor && g.endHash === gap.endHash);
    try {
      const rpc = rpcFactory ? rpcFactory({ history: true, receiptsMode: receiptRecovery, startedAt: now(), signal: deadline.signal }) : rpcBatch;
      const call = calls => withDeadline(async () => {
        deadline.signal.throwIfAborted();
        if (stopped() || Math.max(runtime.head, feed().latestHeadBlock || 0) - confirmations - read().cursor > 8) throw Object.assign(Error('让行实时地址扫描'), { yieldLive: true });
        const result = await rpc(calls);
        if (!Array.isArray(result) || result.length !== calls.length) throw Error('补查批次不完整');
        return result;
      }, timeoutMs, deadline.signal);
      const blocks = async (numbers, full = false) => (await call(numbers.map(n => ({ method: 'eth_getBlockByNumber', params: [hex(n), full] })))).map((b,i) => validBlock(b,numbers[i],full));
      const draft = { ...structuredClone(gap), seen: {}, passive: [] }, notices = [];
      if (!draft.catalog?.length || draft.anchors?.at(-1)?.number !== gap.cursor || !hashOK(gap.endHash)) throw Error('补查目录或边界缺失');
      const [anchor, boundary] = await blocks([gap.cursor, gap.to]);
      if (lower(anchor.hash) !== draft.anchors.at(-1).hash || lower(boundary.hash) !== gap.endHash) throw Error('补查边界已重组');
      await scanWindow(draft, Math.min(gap.to, gap.cursor + (receiptRecovery ? 2 : 8)), call, blocks, notices, receiptRecovery);
      if (draft.cursor === gap.to && draft.anchors.at(-1).hash !== gap.endHash) throw Error('补查结束锚点不符');
      await store.transaction(async () => {
        const state = read(), g = locate();
        if (!g || stopped()) return;
        const ledger = state.replaySeen ||= {};
        for (const n of notices) {
          const id = Object.keys(draft.seen).find(k => draft.seen[k].tx === n.fourmemeAddress.txHash);
          if (!id || ledger[id] || state.seen[id]) continue;
          ledger[id] = draft.seen[id];
          await store.enqueue({ ...n, title: n.title + '｜历史补查' });
        }
        state.replaySeen = Object.fromEntries(Object.entries(ledger).slice(-4096));
        state.replayProgressAt = now();
        if (draft.cursor === g.to) state.realtimeGaps.splice(state.realtimeGaps.indexOf(g), 1);
        else Object.assign(g, { cursor: draft.cursor, anchors: draft.anchors, retryAt: 0, failures: 0, lastError: '' });
      }, { signal: deadline.signal });
      wake();
      return true;
    } catch (error) {
      if (error.yieldLive || error.rpcBudget || error.rpcCooldown) {
        runtime.replayYields = (runtime.replayYields || 0) + 1;
        return false;
      }
      if (!stopped()) await store.transaction(async () => {
        const g = locate();
        if (!g) return;
        g.failures = (g.failures || 0) + 1;
        g.retryAt = now() + Math.min(300_000, 5000 * 2 ** Math.min(6, g.failures));
        g.lastError = error.message.slice(0,180);
      });
      throw error;
    } finally { deadline.dispose(); replaying = false; }
  }

  async function poll() {
    if (!enabled || stopped() || task) return false;
    const deadline = createDeadlineSignal(roundTimeoutMs, undefined, '地址监控单轮超时，保留游标，下轮恢复');
    const current = { signal: deadline.signal, startedAt: now(), deadlineAt: now() + roundTimeoutMs }; task = current;
    const receiptsMode = receiptRecovery && runtime.fallbackUntil > now();
    current.receiptsMode = receiptsMode;
    let roundRpc = rpcBatch;
    const assertActive = () => { current.signal.throwIfAborted(); if (task !== current || stopped()) throw Error('地址监控过期轮次已隔离'); };
    const call = calls => withDeadline(async () => { assertActive(); const values = await roundRpc(calls); assertActive(); if (!Array.isArray(values) || values.length !== calls.length) throw Error('地址监控 RPC 批次不完整'); return values; }, timeoutMs, current.signal);
    const blocks = async (numbers, full = false) => (await call(numbers.map(n => ({ method: 'eth_getBlockByNumber', params: [hex(n), full] })))).map((b, i) => validBlock(b, numbers[i], full));
    runtime.lastAttemptAt = now();
    try {
      roundRpc = rpcFactory ? rpcFactory(current) : rpcBatch;
      return await withAbortSignal(async () => {
        const base = read(), notices = [];
        const draft = { ...base, anchors: [...base.anchors], seen: { ...base.seen }, passive: [...base.passive],
          health: { ...base.health }, realtimeGaps: [] };
        // Avoid copying the saved historical catalogs and ledgers on every new head.
        // Old anchors can disappear from live-only nodes. Do not ask such a
        // node for the old anchor before we even know how far behind we are.
        const stale = draft.cursor !== undefined && (Math.max(feed().latestHeadBlock || 0, runtime.head) - draft.cursor > 2000 || runtime.prunedFrom > draft.cursor + 1
          || now() - (draft.lastProgressAt || draft.health.lastSuccessAt || 0) > 300_000);
        const [headHex, savedAnchor] = await call([{ method: 'eth_blockNumber', params: [] },
          ...(draft.cursor === undefined || stale ? [] : [{ method: 'eth_getBlockByNumber', params: [hex(draft.cursor), false] }])]);
        const head = num(headHex), target = Math.max(0, head - confirmations); runtime.head = head;
        if (target < (draft.cursor ?? 0)) throw Error('地址RPC落后于已核验游标，保留锚点');
        if (draft.cursor === undefined) {
          const [anchor] = await blocks([target]);
          draft.cursor = target; draft.activatedAt = now(); draft.activationBlock = target;
          draft.lastProgressAt = now();
          draft.anchors = [{ number: target, hash: lower(anchor.hash) }];
        } else if (target - draft.cursor > 2000 ||
            (target - draft.cursor > 20 && runtime.prunedFrom > draft.cursor + 1)) {
          // Publish the old checkpoint, uncovered interval, new anchor and
          // verified live window together. A failed window publishes none.
          const boundary = target - Math.min(receiptsMode ? 3 : 20, maxBlocks);
          const [anchor] = await blocks([boundary]);
          if (verifyBoundary) {
            const other = validBlock(await verifyBoundary(boundary), boundary);
            if (lower(other.hash) !== lower(anchor.hash)) throw Error('地址实时恢复边界不一致，保留游标');
          }
          const previous = draft.anchors.at(-1);
          if (previous?.number !== draft.cursor || !hashOK(previous.hash)) throw Error('地址旧锚点缺失，保留游标');
          draft.realtimeGaps.push({ automatic: true, from: draft.cursor + 1, to: boundary, cursor: draft.cursor,
            anchors: draft.anchors, endHash: lower(anchor.hash), recordedAt: now(), catalog: draft.catalog });
          draft.cursor = boundary;
          draft.anchors = [{ number: boundary, hash: lower(anchor.hash) }];
        } else {
          const anchor = stale ? (await blocks([draft.cursor]))[0] : validBlock(savedAnchor, draft.cursor);
          if (lower(anchor.hash) !== draft.anchors.at(-1)?.hash) {
            const previous = draft.anchors.filter(a => a.number <= target).reverse();
            const canonical = await blocks(previous.map(a => a.number));
            const common = previous.find((a, i) => a.hash === lower(canonical[i].hash));
            if (!common) throw Error('地址监控重组超过64块，缺口保留，需核验共同祖先');
            const invalid = Object.values(draft.seen).filter(s => s.block > common.number && !s.removed);
            for (const item of invalid) item.removed = true;
            if (invalid.length) notices.push(notice('链重组更正', `以下已报告交易所在区块已被替换，原报告不再代表当前主链结果：\n${invalid.map(s => s.tx).join('\n')}\n已回退至 ${common.number}，重新扫描。`));
            draft.cursor = common.number; draft.anchors = draft.anchors.filter(a => a.number <= common.number);
            draft.reorgs = (draft.reorgs || 0) + 1;
          }
        }
        // Existing entries retain their activation height; newly added addresses
        // begin at the current confirmed head without replaying old history.
        draft.catalog = catalog.map(a => ({ ...a, activationBlock: draft.catalog.find(old => old.address === a.address)?.activationBlock ?? target }));
        const end = Math.min(target, draft.cursor + (receiptsMode ? Math.min(4, maxBlocks) : maxBlocks));
        if (end > draft.cursor) {
          await scanWindow(draft, end, call, blocks, notices, receiptsMode);
          draft.lastProgressAt = now();
        }
        draft.passive = draft.passive.slice(-100);
        draft.seen = Object.fromEntries(Object.entries(draft.seen).slice(-4096));
        // Legacy snapshots may lack progress time until their first new block.
        draft.lastProgressAt ??= draft.health.lastSuccessAt || now();
        const healthNotice = updateAddressHealth(draft, { at: now(), head: Math.max(head, feed().latestHeadBlock || 0) - confirmations });
        if (healthNotice) notices.push(notice(healthNotice.title, healthNotice.content));
        draft.head = head;
        await store.transaction(async () => {
          assertActive();
          const latest = read();
          if (latest.realtimeGaps || draft.realtimeGaps.length) draft.realtimeGaps = [...(latest.realtimeGaps || []), ...draft.realtimeGaps];
          else delete draft.realtimeGaps;
          if (latest.replaySeen) Object.assign(draft, { replaySeen: latest.replaySeen, replayProgressAt: latest.replayProgressAt });
          store.state.fourmemeAddresses = draft;
          for (const n of notices) await store.enqueue(n);
        }, { signal: current.signal });
        runtime.prunedFrom = 0;
        assertActive(); wake(); return true;
      }, current.signal);
    } catch (error) {
      const floor = error.message.match(/only the latest \d+ blocks.*fromBlock must be >= (\d+)/i);
      if (floor && Number(floor[1]) <= runtime.head) runtime.prunedFrom = Number(floor[1]);
      if (receiptsMode) runtime.fallbackUntil = 0;
      else if (receiptRecovery && (floor || error.code === 'BSC_RPC_ALL_BACKED_OFF' || error.addressFailureKind === 'rate_limit')) runtime.fallbackUntil = now() + 15_000;
      if (!stopped()) await store.transaction(async () => {
        const state = store.state.fourmemeAddresses ||= { anchors: [], seen: {}, passive: [], catalog: [], health: {} };
        const healthNotice = updateAddressHealth(state, { at: now(), head: Math.max(runtime.head, state.head || 0, feed().latestHeadBlock || 0) - confirmations, error });
        if (healthNotice) await store.enqueue(notice(healthNotice.title, healthNotice.content));
      });
      wake(); throw error;
    } finally { deadline.dispose(); if (task === current) task = null; }
  }
  return { poll, backfill, summary() {
    const s = read(), currentFeed = feed(), observedHead = Math.max(runtime.head || s.head || 0, currentFeed.latestHeadBlock || 0);
    return { enabled, intervalMs: 1000, confirmations, aiEnabled: false, catalog: s.catalog.length ? s.catalog : catalog,
      replayYields: runtime.replayYields || 0, receiptFallback: runtime.fallbackUntil > now(), replayProgressAt: s.replayProgressAt, replaying,
      gaps: (s.realtimeGaps || []).map(g => ({ from: g.from, to: g.to, cursor: g.cursor, recordedAt: g.recordedAt,
        cold: cold(g), failures: g.failures || 0, retryAt: g.retryAt, lastError: g.lastError })),
      chainAgeMs: s.lastChainAt ? Math.max(0, now() - s.lastChainAt) : null,
      cursor: s.cursor, head: observedHead, lagBlocks: s.cursor === undefined ? null : Math.max(0, observedHead - confirmations - s.cursor),
      activatedAt: s.activatedAt, activationBlock: s.activationBlock, lastProgressAt: s.lastProgressAt, health: s.health, passiveRecords: s.passive.length, silentTransactions: s.silentTransactions || 0, keeperSmallRebates: s.keeperSmallRebates || 0, passivePolicy: 'flap-passive-token-silent',
      keeperRebates: s.keeperRebates || 0, keeperSmallTransfers: s.keeperSmallTransfers || 0, keeperQuotes: keeperTransferPrices?.summary?.(),
      lastAttemptAt: runtime.lastAttemptAt, reorgs: s.reorgs || 0, feed: currentFeed,
      pendingNotifications: (store.state._notificationOutbox || []).filter(n => n.payload?.fourmemeAddress).length,
      activeTask: task ? { startedAt: task.startedAt, deadlineAt: task.deadlineAt } : null };
  } };
}
