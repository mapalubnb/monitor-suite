import { observedSafeConfig, mergeObservedSafes, SAFE_FACTORIES, PROXY_CREATION, verifySafeDiscoveries, rewindObservedSafes, verifyApiObservedSafe } from './safe-observation.mjs';
import { ENTRY_POINT_V07, USER_OPERATION_EVENT } from './erc4337-codec.mjs';
import { annotateOwners, ownerLink, OWNER_MANAGEMENT_CONTRACT } from './owner-catalog.mjs';
import { safeApiAddress } from './safe-api-address.mjs';
import { formatBeijingTime } from '../shared/display-format.cjs';
import { withDeadline } from '../shared/request-deadline.mjs';
import { recoverLiveCursor, activateHistoryGap, readAvailableLogWindow } from "../shared/scan-recovery.mjs";
import { createHash } from "node:crypto";
import { existsSync, statSync } from "node:fs";
import { readEarlySignalSnapshot, saveEarlySignalSnapshot } from './early-signal-storage.mjs';
import { CORE_SAFES, AUXILIARY_SAFES, EXECUTION_WALLETS, CORE_OWNERS, ALLOWANCE_MODULE, PROXY_ADMINS,
  DEX, POSITION_MANAGERS, BASE_ASSETS, RELATED_SAFES, observationAddresses } from "./early-signal-catalog.mjs";
import { TOPICS } from "./early-signal-topics.mjs";
import { abiAddress, abiUint, hexWords } from "./operational-call-codec.mjs";
import { normalizeAddress, extractFlapProposalActions, createSafeApiPoolFetch, normalizeSafeApiKeys } from "./safe-proposal-monitor.mjs";
import { FLAP_FACTORY_PROXY, QUOTE_CONFIG_SELECTOR, QUOTE_TOKEN_CREATION_DISABLED_SELECTOR } from "./factory-pool-monitor.mjs";
import { decodeCowTrades, matchCowTransfers, cowDirection } from './cow-notifications.mjs';
import { poolOperationRelevance, migratePoolEvidence } from './pool-relevance.mjs';
import { safeReceiptPayment, summarizeEarlyOperations } from './early-operation-summary.mjs';

import { establishObservationCoverage, observeAddressTransaction } from './address-observation.mjs';
import { classifyTransferNoise, isTransferNoise } from './transfer-noise.mjs';

export const EARLY_SIGNAL_SCHEMA_VERSION = 2;
const ZERO = "0x" + "0".repeat(40);
const iso = ms => new Date(ms).toISOString();
const hash = s => createHash("sha256").update(s).digest("hex");
const lower = a => String(a || "").toLowerCase();
const blockTag = n => `0x${n.toString(16)}`;
const pad = a => `0x${a.slice(2).padStart(64, "0")}`;
const addressTopic = t => { try { return abiAddress(String(t || "").replace(/^0x/, "")); } catch { return ""; } };
const keys = o => Object.keys(o || {});
const uniq = a => [...new Set(a.filter(Boolean))];
const MAX_EVENTS = 12000;
const MAX_PENDING = 2000;
const FEE_SAFE = "0x8a08d98cbb218fceb318ecf3abc1ba43d8a7ab0e";
const REORG_WINDOW = 128;
const DAY = 86400000;
const STAGES = { observation: "观察线索", stocking: "疑似备货", prepared: "底池已有流动性，开放未确认",
  proposed: "已提议开放", signed: "开放提案签名已满足，执行条件待核实", executable: "开放提案已通过执行模拟（以校验时点为准）", opened: "链上支持创建", disabled: "链上暂停／停用" };
export const stageLabel = stage => STAGES[stage] || stage;

export function createEarlySignalState() {
  return { schemaVersion: EARLY_SIGNAL_SCHEMA_VERSION, chainId: 56, cursor: null, cursorHash: "", events: {},
    pendingChanges: [], tokens: {}, pools: {}, positions: {}, orders: {}, candidates: {}, safeInfo: {},
    balances: {}, stages: {}, proposalVersions: {}, fastBlocks: {}, cowNotifications: {}, publicPoolNotifications: {}, health: {}, discoveryCursor: 0, lastDiscoveryAt: 0, lastRunAt: "" };
}
export function loadEarlySignalState(path) {
  if (!existsSync(path)) return createEarlySignalState();
  if (statSync(path).size > 32 * 1024 * 1024) throw new Error("提前监控状态超过 32MB，请检查积压");
  const raw = readEarlySignalSnapshot(path);
  if (raw.chainId !== 56) throw new Error("提前监控状态不是 BSC");
  const state = { ...createEarlySignalState(), ...raw, schemaVersion: EARLY_SIGNAL_SCHEMA_VERSION };
  for (const name of ["events", "tokens", "pools", "positions", "orders", "candidates", "safeInfo", "balances", "stages", "proposalVersions", "fastBlocks", "cowNotifications", "publicPoolNotifications", "health"]) {
    if (!state[name] || typeof state[name] !== "object" || Array.isArray(state[name])) throw new Error(`提前监控状态 ${name} 无效`);
  }
  if (!Array.isArray(state.pendingChanges)) throw new Error("提前监控队列无效");
  if ((raw.schemaVersion || 1) < 2) {
    // Legacy public-pool events did not record official participation. Drop only
    // unverifiable pool-derived alerts; retain independent funding/order/proposal evidence.
    const poolReasons = new Set(["已核验 DEX 建池", "已核验池子的流动性变化"]);
    const independent = new Set(Object.values(state.events).filter(e => e.token
      && !["poolCreated", "liquidityAdded", "liquidityRemoved", "configuration"].includes(e.kind)).map(e => e.token));
    const removed = new Set();
    for (const [token, meta] of Object.entries(state.tokens)) {
      if (poolReasons.has(meta.reason) && !independent.has(token)) {
        delete state.tokens[token]; removed.add(token);
      }
    }
    const invalid = e => ["poolCreated", "liquidityAdded", "liquidityRemoved"].includes(e.kind) || removed.has(e.token);
    state.pendingChanges = state.pendingChanges.filter(e => !invalid(e));
    for (const [id, e] of Object.entries(state.events)) if (invalid(e)) delete state.events[id];
  }
  for (const name of ["chain", "realtime", "assets", "balances", "positions"]) {
    const health = state.health[name];
    if (health && (name === "chain" || /RPC 本地队列|RPC 节点预算|RPC 备用竞速/.test(health.lastError || ""))) {
      health.nextAttemptAtMs = Math.min(health.nextAttemptAtMs || 0, Date.now() + 10_000);
    }
  }
  // Retry legacy compatibility failures once after upgrade; successful parsing clears health.
  for (const [name, health] of Object.entries(state.health)) {
    if (name.startsWith('cow:') && health.lastError === 'CoW 订单 owner 不匹配') health.nextAttemptAtMs = 0;
  }
  migratePoolEvidence(state, new Set(watchedWallets()));
  pruneDiscoveryPools(state);
  recoverEarlyTokenCapacity(state);
  return state;
}
function isRelevantPool(pool, state) {
  return pool.officialOperation || pool.tokens?.some(token => state.tokens[token] && state.tokens[token].effectiveEnabled !== true);
}
function pruneDiscoveryPools(state) {
  const unrelated = Object.values(state.pools).filter(pool => !pool.officialOperation);
  unrelated.sort((a, b) => (b.blockNumber || 0) - (a.blockNumber || 0));
  for (const pool of unrelated.slice(512)) delete state.pools[pool.address];
}
export function saveEarlySignalState(path, state) {
  saveEarlySignalSnapshot(path, state);
}
function draftEarlySignalState(state) {
  // Receipt decoding appends events. Existing event records are replaced
  // explicitly by enrichment and delivery so unchanged records can be reused.
  const { events, pendingChanges, publicPoolArchive, ...mutable } = state;
  return { ...structuredClone(mutable), events: { ...events }, pendingChanges: [...pendingChanges],
    ...(publicPoolArchive ? { publicPoolArchive } : {}) };
}
export function acknowledgeEarlySignals(state, ids) {
  const set = new Set(ids);
  state.pendingChanges = state.pendingChanges.filter(x => !set.has(x.id));
}
function emit(state, event, { silent = false, nowMs = Date.now() } = {}) {
  const id = event.id || hash(JSON.stringify(event));
  const archived = state.publicPoolArchive?.events?.[id];
  if (state.events[id] || archived && !archived.revertedAt) return false;
  if (!silent && state.pendingChanges.length >= MAX_PENDING) throw Object.assign(new Error("提前信号通知积压达到上限，停止推进以免丢失"), { earlyOutboxFull: true });
  const record = { ...event, id, observedAt: iso(nowMs) };
  state.events[id] = record;
  if (!silent) state.pendingChanges.push(record);
  return true;
}
function trackToken(state, token, reason, nowMs) {
  token = normalizeAddress(token);
  if (!token || BASE_ASSETS.has(token)) return;
  // Discovery records are not the RPC budget: refreshEarlyAssets already limits
  // each pass. A lifetime cap silently excludes all later legitimate assets.
  state.tokens[token] ||= { address: token, firstSeenAt: iso(nowMs), reason };
  if (!["已核验 DEX 建池", "已核验池子的流动性变化"].includes(reason)) state.tokens[token].reason = reason;
  state.tokens[token].lastSeenAt = iso(nowMs);
}

export function recoverEarlyTokenCapacity(state, nowMs = Date.now()) {
  if (!/^候选资产达到 500 个/.test(state.health.capacity?.lastError || '')) return 0;
  const config = observedSafeConfig(state, {});
  const wallets = new Set(watchedWallets(config));
  const executors = new Set((config.wallets || EXECUTION_WALLETS).map(lower));
  const missing = new Map();
  for (const event of Object.values(state.events)) {
    const token = normalizeAddress(event.token);
    if (!token || BASE_ASSETS.has(token) || state.tokens[token] || event.observationOnly || event.revertedAt || isTransferNoise(event)) continue;
    let reason = '';
    if (['transfer', 'approval'].includes(event.kind) && event.source === 'chain'
      && (wallets.has(lower(event.from)) || executors.has(lower(event.to)))) reason = '关联钱包资产流';
    else if (['cowTrade', 'order'].includes(event.kind) && ['chain', 'cow'].includes(event.source))
      reason = event.token === event.buyToken ? 'CoW 采购目标' : 'CoW 卖出资产';
    else if (['wrap', 'redeem'].includes(event.kind) && event.source === 'chain') reason = 'ERC4626 事件，待 asset() 复核';
    else if (event.kind === 'proposal' && event.source === 'safe') reason = 'Safe 配置提案';
    else if (['poolCreated', 'liquidityAdded', 'liquidityRemoved'].includes(event.kind) && event.poolRelevance === 'related')
      reason = event.kind === 'poolCreated' ? '已核验 DEX 建池' : '已核验池子的流动性变化';
    const seen = Date.parse(event.observedAt);
    if (!reason || !Number.isFinite(seen)) continue;
    const previous = missing.get(token);
    missing.set(token, { reason, first: Math.min(previous?.first ?? seen, seen), last: Math.max(previous?.last ?? seen, seen) });
  }
  for (const [token, meta] of missing) {
    trackToken(state, token, meta.reason, meta.first);
    state.tokens[token].lastSeenAt = iso(meta.last);
  }
  // Repair only retained evidence. Do not rewind history, resurrect archived
  // pool alerts, reset proposal versions or emit old notifications.
  state.tokenCapacityRecovery = { recoveredAt: iso(nowMs), recovered: missing.size, source: 'retained-events' };
  delete state.health.capacity;
  return missing.size;
}
function candidate(state, address, evidence, nowMs) {
  address = normalizeAddress(address);
  if (!address || address === ZERO || CORE_SAFES.some(([a]) => lower(a) === address)) return;
  const previous = state.candidates[address];
  if (!previous && keys(state.candidates).length >= 1000) return;
  state.candidates[address] = { ...previous, address, confidence: "待核验", firstSeenAt: previous?.firstSeenAt || iso(nowMs),
    lastSeenAt: iso(nowMs), evidence: uniq([...(previous?.evidence || []), evidence]).slice(-8) };
}
export function watchedWallets(config = {}) {
  return uniq([...(config.safes || CORE_SAFES.map(([a]) => a)).filter(a => !(config.relatedSafes ?? RELATED_SAFES).some(r => lower(r) === lower(a))), ...AUXILIARY_SAFES,
    ...(config.wallets || EXECUTION_WALLETS)].map(normalizeAddress));
}
export function earlyLogFilters(state, config = {}) {
  config = observedSafeConfig(state, config);
  const wallets = uniq([...watchedWallets(config), ...observationAddresses(config)]).map(pad);
  const active = p => config.subscriptionMode ? p.officialOperation : isRelevantPool(p, state);
  const positionIds = Object.values(state.positions).filter(p => p.manager === DEX.v3Positions && watchedWallets(config).includes(p.owner))
    .map(p => '0x' + BigInt(p.tokenId).toString(16).padStart(64, '0')).sort();
  const operationAddresses = uniq([...watchedWallets(config), ...observationAddresses(config), ALLOWANCE_MODULE, ...PROXY_ADMINS,
    config.factoryAddress || FLAP_FACTORY_PROXY, "0x90497450f2a706f1951b5bdda52b4e5d16f34c06",
    DEX.v2Factory, DEX.v3Factory,
    ...Object.values(state.pools).filter(p => /^0x[a-f0-9]{40}$/.test(p.address) && active(p)).map(p => p.address)]).sort();
  return [
    { address: SAFE_FACTORIES, topics: [PROXY_CREATION] },
    { address: ENTRY_POINT_V07, topics: [USER_OPERATION_EVENT, null, wallets] },
    { topics: [[TOPICS.Transfer, TOPICS.Approval], wallets] },
    { topics: [TOPICS.Transfer, null, wallets.filter(a => a !== pad(FEE_SAFE))] },
    { address: operationAddresses, topics: [[...Object.values(TOPICS).filter(t => ![TOPICS.Transfer, TOPICS.Approval, TOPICS.SafeReceived].includes(t))]] },
    { address: watchedWallets(config).filter(a => a !== FEE_SAFE), topics: [TOPICS.SafeReceived] },
    // Module ABI versions may differ. Its low-volume logs are retained and scoped by Safe address.
    { address: ALLOWANCE_MODULE },
    { address: OWNER_MANAGEMENT_CONTRACT },
    ...(positionIds.length ? [{ address: DEX.v3Positions, topics: [[TOPICS.IncreaseLiquidity, TOPICS.DecreaseLiquidity], positionIds] }] : []),
    { address: [DEX.v4Manager, DEX.clManager, DEX.binManager], topics: [[TOPICS.V4Initialize, TOPICS.CLInitialize, TOPICS.BinInitialize]] },
    ...(Object.values(state.pools).some(p => p.poolId && active(p)) ? [{
      address: [DEX.v4Manager, DEX.clManager, DEX.binManager],
      topics: [[TOPICS.ModifyLiquidity, TOPICS.BinMint, TOPICS.BinBurn], uniq(Object.values(state.pools).filter(p => p.poolId && active(p)).map(p => p.poolId)).sort()],
    }] : []),
  ];
}
export function shouldPrioritizeEarlyLog(event, state) {
  // Global factory initialization subscriptions include unrelated public pools.
  // Wallet-scoped logs and known pools still enter the fast lane immediately.
  const topic = lower(event.topics?.[0]);
  if ([TOPICS.PairCreated, TOPICS.PoolCreated, TOPICS.V4Initialize, TOPICS.CLInitialize, TOPICS.BinInitialize].includes(topic)) {
    const offset = [TOPICS.PairCreated, TOPICS.PoolCreated].includes(topic) ? 1 : 2;
    return [addressTopic(event.topics?.[offset]), addressTopic(event.topics?.[offset + 1])].some(token => state.tokens[token] && state.tokens[token].effectiveEnabled !== true);
  }
  return true;
}
function logId(log) { return `${lower(log.blockHash)}:${lower(log.transactionHash)}:${Number(log.logIndex)}`; }
function chainOrder(a, b) {
  return Number(a.blockNumber || 0) - Number(b.blockNumber || 0)
    || Number(a.logIndex ?? a.id?.split(":")[2] ?? 0) - Number(b.logIndex ?? b.id?.split(":")[2] ?? 0);
}

// Receipt decoding accepts only recognized factories/managers or verified pool addresses.
export function decodeEarlyReceipt(receipt, state, { config = {}, nowMs = Date.now(), silent = false, transaction = null } = {}) {
  if (!receipt || ![0, 1].includes(Number(receipt.status))) return [];
  config = observedSafeConfig(state, config);
  const options = { nowMs, silent };
  const wallets = new Set(watchedWallets(config));
  const observedSafes = new Set((config.relatedSafes ?? RELATED_SAFES).map(lower)
    .filter(a => Number(receipt.blockNumber) >= (state.observationCoverage?.[a] ?? Infinity)));
  const executors = new Set((config.wallets || EXECUTION_WALLETS).map(lower));
  const feeSafe = FEE_SAFE;
  const txFrom = lower(transaction?.from || receipt.from);
  const observers = new Set(observationAddresses(config));
  const references = new Map();
  const noise = classifyTransferNoise(receipt, transaction, [...wallets, ...observers], state, references);
  // Replaying the same log after evidence expires must not create a second, active event.
  const logs = (receipt.logs || []).filter(l => {
    if (noise.has(l)) return false;
    if (lower(l.topics?.[0]) !== TOPICS.Transfer || l.topics.length !== 3) return true;
    return !state.events[`${logId(l)}:transferNoise:${lower(l.address)}`];
  }).sort((a, b) => Number(a.logIndex) - Number(b.logIndex));
  const related = wallets.has(txFrom) || logs.some(l => lower(l.topics?.[0]) === TOPICS.Transfer
    && wallets.has(addressTopic(l.topics[1])));
  // A public pair with a known quote asset must never promote its other token.
  const poolSignalTokens = (pool, relevance) => pool.tokens.filter(token => !BASE_ASSETS.has(token)
    && (relevance === 'related' || state.tokens[token] && (relevance === 'unknown' || state.tokens[token].effectiveEnabled !== true)));
  const emitted = [];
  const add = (log, event) => {
    const e = { ...event, enabledAtObservation: state.tokens[event.token]?.effectiveEnabled,
      id: `${logId(log)}:${event.kind}:${event.token || ""}`, blockNumber: Number(log.blockNumber || receipt.blockNumber),
      logIndex: Number(log.logIndex || 0),
      blockHash: lower(log.blockHash || receipt.blockHash), transactionHash: lower(receipt.transactionHash),
      source: "chain", chainId: 56, provisional: true };
    if (event.kind === 'transferNoise') {
      if (emit(state, { ...e, notificationDisposition: 'silent' }, { ...options, silent: true })) {
        const stats = state.notificationStats ||= {};
        const counts = stats.transferNoiseByReason ||= {};
        counts[e.reason] = (counts[e.reason] || 0) + 1;
      }
    } else if (emit(state, e, options)) emitted.push(e);
  };
  const observedReceipt = logs.length === receipt.logs?.length ? receipt : { ...receipt, logs };
  for (const event of observeAddressTransaction(observedReceipt, transaction, state, config, wallets)) {
    add({ blockNumber: receipt.blockNumber, blockHash: receipt.blockHash, transactionHash: receipt.transactionHash, logIndex: event.observationLogIndex ?? -1 }, event);
  }
  // Failed transactions can be observed, but none of their attempted effects are successful events.
  if (Number(receipt.status) === 0) return emitted;
  for (const [l, reason] of noise) {
    const from = addressTopic(l.topics[1]), to = addressTopic(l.topics[2]);
    if (!wallets.has(from) && !wallets.has(to) && !observers.has(from) && !observers.has(to)) continue;
    add(l, { kind: 'transferNoise', token: lower(l.address), from, to, amount: BigInt(l.data).toString(),
      reason, transactionFrom: txFrom, transactionTo: lower(transaction?.to || receipt.to),
      ...(references.has(l) && { referenceTransactionHash: references.get(l) }),
      receiptLogCount: receipt.logs.length, raw: l });
  }
  const cowTrades = decodeCowTrades(logs, wallets, state.orders);
  const cowTransfers = matchCowTransfers(logs, cowTrades, TOPICS.Transfer);
  for (const { log, ...trade } of cowTrades) {
    trackToken(state, trade.token, trade.direction === '资产采购' ? 'CoW 采购目标' : 'CoW 卖出资产', nowMs);
    add(log, trade);
  }
  // Initialize first even when a receipt contains activity before the pool creation log.
  for (const l of logs) {
    const t = lower(l.topics?.[0]), a = lower(l.address);
    try {
      const w = hexWords(l.data || "0x");
      let pool;
      if (t === TOPICS.PairCreated && a === DEX.v2Factory) pool = { address: abiAddress(w[0]), protocol: "V2" };
      if (t === TOPICS.PoolCreated && a === DEX.v3Factory) pool = { address: abiAddress(w[1]), protocol: "V3", fee: Number(BigInt(l.topics[3])) };
      if ((t === TOPICS.V4Initialize && a === DEX.v4Manager) || (t === TOPICS.CLInitialize && a === DEX.clManager)
        || (t === TOPICS.BinInitialize && a === DEX.binManager)) pool = { address: `${a}:${lower(l.topics[1])}`, manager: a, poolId: lower(l.topics[1]), protocol: a === DEX.v4Manager ? "V4" : a === DEX.clManager ? "Infinity CL" : "Infinity Bin" };
      if (!pool) continue;
      const offset = pool.poolId ? 2 : 1;
      pool.tokens = [addressTopic(l.topics[offset]), addressTopic(l.topics[offset + 1])];
      pool.blockNumber = Number(l.blockNumber || receipt.blockNumber);
      const relevance = poolOperationRelevance(pool, l, logs, txFrom, state, wallets);
      pool = { ...state.pools[pool.address], ...pool, officialOperation: Boolean(relevance === 'related' || state.pools[pool.address]?.officialOperation) };
      if (!poolSignalTokens(pool, relevance).length) {
        // A bounded discovery cache is useful when a token is observed shortly afterwards.
        // Cached unrelated pools must never enter active liquidity subscriptions.
        state.pools[pool.address] = pool;
        pruneDiscoveryPools(state);
        continue;
      }
      state.pools[pool.address] = pool;
      for (const token of poolSignalTokens(pool, relevance)) {
        trackToken(state, token, "已核验 DEX 建池", nowMs);
        add(l, { kind: "poolCreated", token, stage: "observation", poolRelevance: relevance, poolAddress: pool.address, detail: `${pool.protocol} 建池/初始化｜${pool.address}` });
      }
      pruneDiscoveryPools(state);
    } catch (error) { if (error.earlyOutboxFull) throw error; if (related) add(l, { kind: "decodeError", detail: `${a} ${t}：${error.message}（保留原始日志）`, raw: l }); }
  }
  for (const l of logs) {
    const t = lower(l.topics?.[0]), a = lower(l.address);
    try {
      const w = hexWords(l.data || "0x");
      if ([TOPICS.Transfer, TOPICS.Approval].includes(t)) {
        const from = addressTopic(l.topics[1]), to = addressTopic(l.topics[2]);
        if (!wallets.has(from) && !(t === TOPICS.Transfer && wallets.has(to))) continue;
        // Routine protocol fee inflows are not evidence of new quote-token preparation.
        if (t === TOPICS.Transfer && to === feeSafe && !wallets.has(from)) continue;
        const nft = l.topics.length === 4;
        const amount = nft ? abiUint(l.topics[3].slice(2)) : abiUint(w[0]);
        // Zero allowance is a revocation (or the last settlement's consumption), not a zero transfer.
        if (amount === "0" && t !== TOPICS.Approval) continue;
        const kind = t === TOPICS.Approval ? "approval" : nft ? (POSITION_MANAGERS.includes(a) ? "positionTransfer" : "nftTransfer") : "transfer";
        if (!nft && (wallets.has(from) || executors.has(to))) trackToken(state, a, "关联钱包资产流", nowMs);
        // Incoming dust never expands the monitored address set or implies stocking.
        if (t === TOPICS.Transfer && wallets.has(from)) candidate(state, to, `资金/仓位接收 ${receipt.transactionHash}`, nowMs);
        const liquidityPreparation = !nft && !BASE_ASSETS.has(a) && state.tokens[a]?.effectiveEnabled !== true
          ? kind === 'transfer' && wallets.has(from) && executors.has(to) && from !== to ? 'funding'
            : kind === 'approval' && executors.has(from) && POSITION_MANAGERS.includes(to) && amount !== '0' ? 'approval' : ''
          : '';
        add(l, { kind, token: nft ? "" : a, stage: "observation", from, to, amount, tokenId: nft ? amount : undefined,
          ...(liquidityPreparation ? { liquidityPreparation } : {}),
          ...(kind === 'transfer' && cowTransfers.has(l) ? { cowOrderUid: cowTransfers.get(l) } : {}),
          passiveIncoming: kind === 'transfer' && !related && !wallets.has(from) && wallets.has(to),
          knownLiquiditySpender: kind === 'approval' && POSITION_MANAGERS.includes(to),
          detail: `${kind === "positionTransfer" ? "LP NFT 转移" : kind === "approval" ? "授权" : nft ? "NFT 转移" : "代币收支"} ${a}｜${from} → ${to}｜${nft ? "tokenId" : "原始数量"} ${amount}` });
        if (kind === "positionTransfer") {
          const key = `${a}:${amount}`, next = { manager: a, tokenId: amount, owner: to, blockNumber: Number(receipt.blockNumber), logIndex: Number(l.logIndex || 0) };
          if (!state.positions[key] || chainOrder(next, state.positions[key]) >= 0) state.positions[key] = { ...state.positions[key], ...next };
        }
      } else if ([TOPICS.Deposit, TOPICS.Withdraw].includes(t) && related) {
        const participant = [addressTopic(l.topics[1]), addressTopic(l.topics[2]), addressTopic(l.topics[3])].some(x => wallets.has(x));
        if (!participant || (t === TOPICS.Deposit && w.length !== 2)) continue;
        trackToken(state, a, "ERC4626 事件，待 asset() 复核", nowMs);
        add(l, { kind: t === TOPICS.Deposit ? "wrap" : "redeem", token: a, stage: "observation", detail: `${t === TOPICS.Deposit ? "存入并铸造包装份额" : "赎回包装份额"} ${a}｜原始参数 ${w.map(abiUint).join(" / ")}；asset() 映射待复核` });
      } else if ([TOPICS.ModuleSuccess, TOPICS.ModuleFailure, TOPICS.EnabledModule, TOPICS.DisabledModule,
        TOPICS.AddedOwner, TOPICS.RemovedOwner, TOPICS.ChangedThreshold, TOPICS.ChangedGuard, TOPICS.ChangedFallbackHandler, TOPICS.SafeReceived].includes(t) && (wallets.has(a) || observedSafes.has(a))) {
        if (t === TOPICS.SafeReceived && a === feeSafe && !wallets.has(addressTopic(l.topics[1]))) continue;
        const ownerEvent = [TOPICS.AddedOwner, TOPICS.RemovedOwner].includes(t);
        const owner = ownerEvent ? addressTopic(l.topics[1] || '0x' + (w[0] || '')) : '';
        add(l, { kind: "safeOperation", detail: ownerEvent
          ? `Safe ${a}｜${t === TOPICS.AddedOwner ? '新增' : '移除'} owner：${ownerLink(owner)}`
          : `Safe ${a}｜${Object.keys(TOPICS).find(k => TOPICS[k] === t)}｜参数 ${JSON.stringify(l.topics.slice(1))} ${l.data}`, raw: l });
        if ([TOPICS.AddedOwner, TOPICS.RemovedOwner].includes(t)) {
          const owner = addressTopic(l.topics[1] || '0x' + (w[0] || ''));
          candidate(state, owner, `Safe ${t === TOPICS.AddedOwner ? '新增' : '移除'}所有者 ${a} ${receipt.transactionHash}`, nowMs);
        }
      } else if (a === OWNER_MANAGEMENT_CONTRACT) {
        add(l, { kind: 'authority', observationOnly: true, actor: a,
          detail: `合约 owner 事件：${a}｜${t}｜权限及业务含义以 ABI 核验，不自动认定官方操作。`, raw: l });
      } else if (a === ALLOWANCE_MODULE) {
        const known = new Set([...wallets].map(x => x.slice(2)));
        if (![...(l.topics || []), ...w].some(x => known.has(x.replace(/^0x/, "").slice(-40)))) continue;
        add(l, { kind: "allowance", detail: `额度模块事件 ${t}；参数原值已保留`, raw: l });
      } else if ([TOPICS.RoleGranted, TOPICS.OwnershipTransferred].includes(t)
        && [FLAP_FACTORY_PROXY, "0x90497450f2a706f1951b5bdda52b4e5d16f34c06", ...PROXY_ADMINS].includes(a)) {
        const account = addressTopic(l.topics[2]);
        candidate(state, account, `链上权限变更 ${a} ${receipt.transactionHash}`, nowMs);
        add(l, { kind: "authority", detail: `合约 ${a} 权限/管理员变更 → ${account}；新地址需核验`, raw: l });
      }
      const pool = state.pools[a] || state.pools[`${a}:${lower(l.topics?.[1])}`];
      if (!pool) {
        if (related && [DEX.v4Manager, DEX.clManager, DEX.binManager].includes(a)
          && [TOPICS.ModifyLiquidity, TOPICS.BinMint, TOPICS.BinBurn].includes(t)) add(l, { kind: "unmappedLiquidity", detail: `发现关联流动性操作｜管理器 ${a}｜poolId ${l.topics[1]}；资产映射尚未取得，保留日志供核验`, raw: l });
        continue;
      }
      if (!related && !pool.tokens.some(token => state.tokens[token])) continue;
      let direction = 0;
      if (t === TOPICS.V3Mint && pool.protocol === "V3") direction = BigInt(`0x${w[1]}`) > 0n ? 1 : 0;
      if (t === TOPICS.V3Burn && pool.protocol === "V3") direction = BigInt(`0x${w[0]}`) > 0n ? -1 : 0;
      if (t === TOPICS.V2Mint && pool.protocol === "V2") direction = w.some(x => BigInt(`0x${x}`) > 0n) ? 1 : 0;
      if (t === TOPICS.V2Burn && pool.protocol === "V2") direction = -1;
      if (t === TOPICS.ModifyLiquidity && pool.poolId) {
        const delta = BigInt.asIntN(256, BigInt(`0x${w[2]}`));
        direction = delta > 0n ? 1 : delta < 0n ? -1 : 0;
      }
      if (t === TOPICS.BinMint && pool.protocol === "Infinity Bin") direction = 1;
      if (t === TOPICS.BinBurn && pool.protocol === "Infinity Bin") direction = -1;
      const relevance = direction ? poolOperationRelevance(pool, l, logs, txFrom, state, wallets) : null;
      if (relevance === 'related') pool.officialOperation = true;
      if (direction) for (const token of poolSignalTokens(pool, relevance)) {
        trackToken(state, token, "已核验池子的流动性变化", nowMs);
        add(l, {
        kind: direction > 0 ? "liquidityAdded" : "liquidityRemoved", token, stage: direction > 0 ? "prepared" : "observation",
        poolRelevance: relevance, poolAddress: pool.address,
        detail: `${pool.protocol} ${direction > 0 ? "增加" : "减少"}流动性｜${pool.address}`, raw: l,
        });
      }
    } catch (error) { if (error.earlyOutboxFull) throw error; if (related) add(l, { kind: "decodeError", detail: `${a} ${t}：${error.message}`, raw: l }); }
  }
  return emitted;
}

async function jsonGet(url, { fetchFn = globalThis.fetch, timeoutMs = 5000, apiKey = "" } = {}) {
  await withDeadline(() => fetchFn.waitForTurn?.(), timeoutMs + 5000, undefined, 'API 排队超时');
  return withDeadline(async signal => {
    const response = await fetchFn(url, { signal, headers: { Accept: "application/json", ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}) } });
    signal.throwIfAborted();
    if (!response.ok) {
      const error = new Error(`HTTP ${response.status} (${new URL(url).hostname})`);
      error.status = response.status;
      const raw = response.headers?.get?.("retry-after");
      error.retryAfterMs = Number.isFinite(Number(raw)) ? Number(raw) * 1000 : Math.max(0, Date.parse(raw) - Date.now()) || 0;
      await response.body?.cancel?.();
      throw error;
    }
    return await response.json();
  }, timeoutMs, undefined, 'API 请求或响应体读取超时');
}
async function sourcePass(state, name, fn, nowMs, intervalMs = 0) {
  const health = state.health[name] ||= {};
  if (Number(health.nextAttemptAtMs) > nowMs || nowMs - (health.lastSuccessMs || 0) < intervalMs) return;
  try {
    await fn();
    Object.assign(health, { lastSuccessAt: iso(nowMs), lastSuccessMs: nowMs, failures: 0, lastError: "", nextAttemptAtMs: 0 });
  } catch (error) {
    if (error.rpcHeadLag) {
      health.lastError = error.message;
      health.nextAttemptAtMs = nowMs + 1000;
      return; // Still pending, not a successful scan; retry on the existing next tick.
    }
    health.failures = (health.failures || 0) + 1;
    health.lastError = error.message;
    const rpcSource = ["chain", "realtime", "assets", "balances", "positions"].includes(name);
    health.nextAttemptAtMs = nowMs + Math.max(Number(error.retryAfterMs) || 0, Math.min(rpcSource ? 60_000 : 1800000, 5000 * 2 ** Math.min(9, health.failures - 1)));
  }
}

export function normalizeCowOrder(order, account) {
  const owner = normalizeAddress(order.owner), trader = normalizeAddress(account);
  if (!/^0x[a-f0-9]{112}$/i.test(order.uid || '') || !owner || !trader
    || lower('0x' + order.uid.slice(66, 106)) !== owner) throw new Error('CoW 订单 UID / owner 不匹配');
  const ethflow = order.ethflowData != null;
  if (owner !== trader && !(ethflow && normalizeAddress(order.onchainUser) === trader))
    throw new Error('CoW 订单 owner 不匹配');
  const validTo = ethflow ? Number(order.ethflowData.userValidTo) : Number(order.validTo);
  if (!Number.isSafeInteger(validTo) || validTo <= 0) throw new Error('CoW 订单有效期无效');
  return { ...order, uid: lower(order.uid), owner, validTo };
}
export function ingestCowOrders(state, owner, orders, options = {}) {
  if (!Array.isArray(orders)) throw new Error('CoW 订单响应不是数组');
  const normalized = orders.map(order => normalizeCowOrder(order, owner));
  // No await: commit all affected fields together, including outbox capacity failures.
  const draft = { ...state, orders: { ...state.orders }, events: { ...state.events },
    pendingChanges: [...state.pendingChanges], tokens: structuredClone(state.tokens), health: { ...state.health } };
  applyCowOrders(draft, owner, normalized, options);
  for (const key of ['orders', 'events', 'pendingChanges', 'tokens', 'health']) state[key] = draft[key];
}
function applyCowOrders(state, owner, orders, { nowMs = Date.now(), bootstrap = false } = {}) {
  if (!Array.isArray(orders)) throw new Error("CoW 订单响应不是数组");
  for (const order of orders) {
    if (!/^0x[a-f0-9]{112}$/i.test(order.uid || "")) continue;

    const previous = state.orders[order.uid];
    const status = ["open", "presignaturePending"].includes(order.status) && Number(order.validTo) * 1000 <= nowMs ? "expired" : order.status;
    const fingerprint = [status, order.executedSellAmount, order.executedBuyAmount].join(":");
    const next = { uid: order.uid, owner: lower(order.owner), trader: lower(owner), receiver: lower(order.receiver || owner), buyToken: lower(order.buyToken), sellToken: lower(order.sellToken),
      executedSellAmount: String(order.executedSellAmount ?? '0'), executedBuyAmount: String(order.executedBuyAmount ?? '0'),
      sellAmount: String(order.sellAmount ?? '0'), orderKind: order.kind,
      fingerprint, status, revision: (previous?.revision || 0) + (previous?.fingerprint === fingerprint ? 0 : 1), creationDate: order.creationDate, validTo: order.validTo, lastSeenAt: iso(nowMs) };
    const active = ["open", "presignaturePending"].includes(order.status) && Number(order.validTo) * 1000 > nowMs;
    if (bootstrap && !active || previous?.fingerprint === fingerprint) { state.orders[order.uid] = next; continue; }
    const buying = !BASE_ASSETS.has(next.buyToken);
    const token = buying ? next.buyToken : next.sellToken;
    trackToken(state, token, buying ? "CoW 采购目标" : "CoW 卖出资产", nowMs);
    const stage = buying && ["fulfilled", "open", "presignaturePending"].includes(status) ? "stocking" : "observation";
    emit(state, { id: `cow:${order.uid}:${next.revision}:${fingerprint}`, source: "cow", kind: "order", token, stage,
      orderUid: order.uid, status, sourceTime: order.creationDate,
      owner: next.owner, trader: next.trader, sellToken: next.sellToken, buyToken: next.buyToken, direction: cowDirection(next.sellToken, next.buyToken),
      executedSellAmount: next.executedSellAmount, executedBuyAmount: next.executedBuyAmount, sellAmount: next.sellAmount, orderKind: next.orderKind,
      orderChange: !previous ? 'new' : previous.status !== status ? 'status' : 'progress',
      detail: `CoW ${status}｜${owner}｜卖出 ${order.sellToken} → 买入 ${order.buyToken}｜原始卖出数量 ${order.sellAmount}｜累计成交原始数量：卖出 ${order.executedSellAmount ?? '未知'} / 买入 ${order.executedBuyAmount ?? '未知'}｜有效期 ${iso(Number(order.validTo) * 1000)}` }, { nowMs });
    state.orders[order.uid] = next;
  }
}
export async function scanCowOrders(state, config, fetchFn, nowMs) {
  const owners = uniq([...(config.wallets || EXECUTION_WALLETS), ...(config.safes || CORE_SAFES.map(([a]) => a))])
    .filter(a => !RELATED_SAFES.some(s => lower(s) === lower(a)));
  const clock = config.cowClock || Date.now;
  const sleep = config.cowSleep || (ms => new Promise(resolve => setTimeout(resolve, ms)));
  const started = clock();
  const currentTime = () => nowMs + Math.max(0, clock() - started);
  const transport = state.cowTransport ||= { nextAttemptAtMs: 0, cursor: 0, failures: 0 };
  if (transport.nextAttemptAtMs > currentTime()) return;
  const start = transport.cursor % Math.max(1, owners.length);
  const ordered = [...owners.slice(start), ...owners.slice(0, start)];
  let limited = false, lastRequestAt = 0;
  for (const owner of ordered) {
    if (limited) break;
    transport.cursor = (owners.indexOf(owner) + 1) % Math.max(1, owners.length);
    await sourcePass(state, `cow:${lower(owner)}`, async () => {
    const bootstrap = !state.health[`cow:${lower(owner)}`]?.lastSuccessAt;
    const all = [];
    let complete = false;
    for (let offset = 0; offset < 1000; offset += 100) {
      // After a 429, pace the recovery sweep without changing the normal schedule.
      const spacing = Math.min(2000, 250 * 2 ** Math.min(3, transport.failures || 0));
      if (lastRequestAt) await sleep(Math.max(0, spacing - (clock() - lastRequestAt)));
      lastRequestAt = clock();
      let page;
      try {
        page = await jsonGet(`${config.cowApiBaseUrl || "https://api.cow.fi/bnb/api/v1"}/account/${owner}/orders?limit=100&offset=${offset}`, { fetchFn, timeoutMs: config.timeoutMs });
      } catch (error) {
        if (error.status === 429) {
          limited = true;
          transport.rateLimited = (transport.rateLimited || 0) + 1;
          transport.failures = (transport.failures || 0) + 1;
          transport.nextAttemptAtMs = currentTime() + Math.max(error.retryAfterMs || 0, Math.min(1800000, 5000 * 2 ** Math.min(9, transport.failures - 1)));
          transport.lastError = error.message;
          error.retryAfterMs = Math.max(error.retryAfterMs || 0, transport.nextAttemptAtMs - currentTime());
        }
        throw error;
      }
      if (!Array.isArray(page)) throw new Error("CoW 分页格式错误");
      all.push(...page);
      // Complete snapshot prevents missing old, still open orders. Never infer cancellation from absence.
      if (page.length < 100) { complete = true; break; }
    }
    if (!complete) throw new Error("CoW 订单超过分页上限，未完成快照");
    const valid = [], rejected = [];
    for (const order of all) {
      try { valid.push(normalizeCowOrder(order, owner)); }
      catch (error) { rejected.push({ uid: String(order?.uid || '').slice(0, 114), error: error.message }); }
    }
    const validationKey = `cowValidation:${lower(owner)}`;
    state.health[validationKey] = { lastError: rejected.length ? `CoW ${rejected.length} 笔订单身份/格式待核验` : '', rejected, checkedAt: iso(nowMs) };
    ingestCowOrders(state, owner, valid, { nowMs, bootstrap });
    transport.lastSuccessAt = iso(currentTime());
  }, currentTime(), config.scheduledSource ? 0 : config.cowIntervalMs || 10000);
  }
  if (!limited) { transport.nextAttemptAtMs = 0; transport.failures = 0; transport.lastError = ''; }
}

export function syncEarlyProposals(state, safeState, nowMs = Date.now()) {
  for (const record of Object.values(safeState?.proposals || {})) {
    // Older capacity failures may have already committed proposalVersions.
    // Restore only missing discovery records without replaying the proposal.
    for (const action of record.actions || []) if (action.quoteToken && !state.tokens[lower(action.quoteToken)])
      trackToken(state, action.quoteToken, 'Safe 配置提案', nowMs);
    const fp = [record.status, record.confirmations, record.required, record.nonceBlocked, record.executionCheck?.status, hash(JSON.stringify(record.actions || []))].join(":");
    if (state.proposalVersions[record.key] === fp) continue;
    state.proposalVersions[record.key] = fp;
    for (const a of record.actions || []) {
      if (a.quoteToken) trackToken(state, a.quoteToken, "Safe 配置提案", nowMs);
      if (a.kind === "transfer" || a.kind === "positionTransfer" || a.kind === "funding") candidate(state, a.recipient, `Safe 计划调拨 ${record.safeTxHash}`, nowMs);
    }
    if (RELATED_SAFES.some(s => lower(s) === lower(record.safe))) continue;
    // A route alone is preparation, not a proposal to enable creating tokens.
    const lastConfig = record.actions?.filter(a => a.kind === "configuration").at(-1);
    const lastCreation = record.actions?.filter(a => a.kind === "creation").at(-1);
    const enable = (lastConfig ? lastConfig.config.enabled === 1 : lastCreation?.disabled === false) && lastCreation?.disabled !== true;
    if (!enable || !record.quoteToken) continue;
    const active = ["pending", "ready"].includes(record.status);
    emit(state, { id: `proposal:${record.key}:${fp}`, kind: "proposal", source: "safe", token: record.quoteToken,
      safeTxHash: record.safeTxHash, status: record.status, sourceTime: record.submissionDate,
      stage: active ? record.executionCheck?.status === "passed" ? "executable" : record.status === "ready" ? "signed" : "proposed" : "observation",
      detail: `开放提案 ${record.status}｜签名 ${record.confirmations}/${record.required}｜nonce ${record.nonce}${record.nonceBlocked ? "，前序 nonce 未执行" : ""}；${record.executionCheck?.status === "passed" ? "当前模拟通过，不保证后续执行成功" : "执行条件未核验"}` }, { nowMs, silent: true });
  }
}

export async function scanAddressDiscovery(state, config, fetchFn, nowMs, rpcBatch) {
  const base = (config.safeApiBaseUrl || "https://api.safe.global/tx-service/bnb/api/v1").replace(/\/$/, "");
  const opts = { fetchFn, timeoutMs: config.timeoutMs, apiKey: config.safeApiKey || "" };
  const safes = uniq([...(config.safes || CORE_SAFES.map(([a]) => a)), ...AUXILIARY_SAFES, ...(config.relatedSafes ?? RELATED_SAFES)].map(safeApiAddress));
  const progress = state.discoveryProgress ||= { safes: [], owners: [] };
  for (const safe of safes.filter(safe => !progress.safes.some(done => lower(done) === lower(safe)))) {
    const info = await jsonGet(`${base}/safes/${safe}/`, opts);
    if (lower(info.address) !== lower(safe) || !Array.isArray(info.owners) || !Array.isArray(info.modules)) throw new Error("Safe 元数据无效");
    const previous = state.safeInfo[lower(safe)];
    const fp = JSON.stringify([info.owners.map(lower).sort(), info.threshold, info.modules.map(lower).sort(), info.guard]);
    if (previous && fp !== JSON.stringify([previous.owners.map(lower).sort(), previous.threshold, previous.modules.map(lower).sort(), previous.guard])) emit(state, {
      id: `safe-info:${lower(safe)}:${hash(fp)}`, kind: "authority", source: "safe-api", detail: `Safe ${safe} 签名人/阈值/模块/guard 变化｜阈值 ${info.threshold}｜模块 ${info.modules.join(", ")}`,
    }, { nowMs });
    state.safeInfo[lower(safe)] = info;
    progress.safes.push(safe);
  }
  const owners = uniq([...CORE_OWNERS, ...Object.values(state.safeInfo).flatMap(s => s.owners)].map(safeApiAddress));
  for (const owner of owners.filter(owner => !progress.owners.some(done => lower(done) === lower(owner)))) {
    const response = await jsonGet(`${base}/owners/${owner}/safes/`, opts);
    if (!Array.isArray(response.safes)) throw new Error("Safe owner 反查格式无效");
    for (const safe of response.safes) {
      const existing = state.candidates[lower(safe)];
      candidate(state, safe, `共同签名人 ${owner}（不代表官方归属）`, nowMs);
      if (!existing && state.lastDiscoveryAt && state.candidates[lower(safe)]) state.candidates[lower(safe)].observationCheckPending = true;
      if (rpcBatch && state.candidates[lower(safe)]?.observationCheckPending) {
        const checked = await verifyApiObservedSafe(safe, state, rpcBatch, nowMs);
        delete state.candidates[lower(safe)].observationCheckPending;
        if (checked) emit(state, { id: `observation:${lower(safe)}:${checked.blockHash}`, kind: 'safeDiscovery', source: 'safe-api', observationOnly: true,
          blockNumber: checked.blockNumber, blockHash: checked.blockHash,
          detail: `关联 Safe ${safe}｜链上 owner 核验通过，持续观察已启用；不代表官方归属。首次发现 ${formatBeijingTime(nowMs)}；历史创建时间待核验。` }, { nowMs });
      }
      if (!existing && state.lastDiscoveryAt && state.candidates[lower(safe)]) emit(state, { id: `discovery:${lower(safe)}`, kind: "candidate", source: "safe-api", detail: `新关联 Safe ${safe}｜共同签名人 ${owner}；仅列观察，不自动信任` }, { nowMs });
    }
    progress.owners.push(owner);
  }
  state.lastDiscoveryAt = nowMs;
  delete state.discoveryProgress;
}

export function rewindEarlySignals(state, fromBlock, nowMs = Date.now()) {
  rewindObservedSafes(state, fromBlock);
  state.reorgRevision = (state.reorgRevision || 0) + 1;
  for (const block of Object.keys(state.fastBlocks || {})) if (Number(block) >= fromBlock) delete state.fastBlocks[block];
  const invalid = new Set(Object.values(state.events).filter(e => Number.isInteger(e.blockNumber) && e.blockNumber >= fromBlock).map(e => e.id));
  const archive = state.publicPoolArchive;
  const orphaned = Object.values(archive?.events || {}).filter(e => !e.revertedAt && Number.isInteger(e.blockNumber) && e.blockNumber >= fromBlock);
  if (orphaned.length) {
    const events = { ...archive.events };
    for (const event of orphaned) {
      events[event.id] = { ...event, revertedAt: iso(nowMs) };
      invalid.add(event.id);
    }
    state.publicPoolArchive = { ...archive, events };
  }
  for (const id of invalid) delete state.events[id];
  state.pendingChanges = state.pendingChanges.filter(e => !invalid.has(e.id));
  for (const [id, pool] of Object.entries(state.pools)) if (pool.blockNumber >= fromBlock) delete state.pools[id];
  for (const [id, pos] of Object.entries(state.positions)) if (pos.blockNumber >= fromBlock) delete state.positions[id];
  state.balances = {};
  state.stages = {};
  for (const meta of Object.values(state.tokens)) {
    delete meta.effectiveEnabled;
    delete meta.configurationCheckedAt;
  }
  emit(state, { id: `reorg:${state.cursorHash}:${fromBlock}`, kind: "reorg", source: "chain", detail: `检测到链重组：撤回 ${invalid.size} 条本地信号并从区块 ${fromBlock} 重扫；此前相关通知暂不作为确认依据` }, { nowMs });
  state.cursor = Math.min(state.cursor ?? fromBlock - 1, fromBlock - 1);
  if (state.realtimeCursor != null) state.realtimeCursor = Math.min(state.realtimeCursor, fromBlock - 1);
  state.realtimeCursorHash = "";
  state.cursorHash = "";
}

async function strictRpc(rpcBatch, method, params) {
  const [value] = await rpcBatch([{ method, params }], { requireAllResults: true });
  if (value == null) throw new Error(`${method} 返回空结果`);
  return value;
}
async function resolveReceiptPools(state, receipts, rpcBatch, config) {
  const walletSet = new Set(watchedWallets(config));
  const wanted = new Set();
  for (const receipt of receipts) {
    const related = walletSet.has(lower(receipt.from)) || receipt.logs?.some(l => l.topics?.[0] === TOPICS.Transfer
      && [addressTopic(l.topics[1]), addressTopic(l.topics[2])].some(a => walletSet.has(a)));
    if (!related) continue;
    for (const l of receipt.logs || []) if ([TOPICS.V3Mint, TOPICS.V3Burn, TOPICS.V2Mint, TOPICS.V2Burn].includes(lower(l.topics?.[0])) && !state.pools[lower(l.address)]) wanted.add(lower(l.address));
  }
  for (const pool of [...wanted].slice(0, 30)) {
    const calls = ["0x0dfe1681", "0xd21220a7", "0xc45a0155", "0xddca3f43"].map(data => ({ method: "eth_call", params: [{ to: pool, data }, "latest"] }));
    const values = await rpcBatch(calls);
    const token0 = addressTopic(values[0]), token1 = addressTopic(values[1]), factory = addressTopic(values[2]);
    if (!token0 || !token1 || ![DEX.v2Factory, DEX.v3Factory].includes(factory)) continue;
    const protocol = factory === DEX.v3Factory ? "V3" : "V2";
    if (protocol === "V3" && !/^0x[a-f0-9]{64}$/i.test(values[3] || "")) continue;
    const data = (protocol === "V3" ? "0x1698ee82" : "0xe6a43905") + pad(token0).slice(2) + pad(token1).slice(2) + (protocol === "V3" ? values[3].slice(2) : "");
    const [registered] = await rpcBatch([{ method: "eth_call", params: [{ to: factory, data }, "latest"] }]);
    if (addressTopic(registered) !== pool) continue;
    state.pools[pool] = { address: pool, protocol, tokens: [token0, token1], ...(protocol === 'V3' ? { fee: Number(BigInt(values[3])) } : {}), verified: true, blockNumber: 0 };
  }
}
export async function refreshEarlyPositions(state, rpcBatch) {
  for (const position of Object.values(state.positions).filter(p => !p.tokens && p.manager === DEX.v3Positions).slice(0, 10)) {
    const [value] = await rpcBatch([{ method: "eth_call", params: [{ to: position.manager, data: "0x99fbab88" + BigInt(position.tokenId).toString(16).padStart(64, "0") }, "latest"] }]);
    try {
      const w = hexWords(value);
      if (w.length !== 12) continue;
      const current = state.positions[`${position.manager}:${position.tokenId}`];
      if (!current) continue;
      current.tokens = [abiAddress(w[2]), abiAddress(w[3])];
      current.fee = Number(BigInt(`0x${w[4]}`));
      for (const e of state.pendingChanges) if (e.kind === "positionTransfer" && e.tokenId === current.tokenId && e.detail.includes(current.manager)) e.detail += `｜资产 ${current.tokens.join(" / ")}｜fee ${current.fee}`;
    } catch { /* A burnt/reverting position remains an NFT movement, never a guessed pool. */ }
  }
}
export async function refreshNativeBalances(state, config, rpcBatch, nowMs) {
  // Fee collection wallets change on nearly every trade. Observe execution/funding balances,
  // while all watched Safes still have direct-transfer and module-event coverage.
  const wallets = uniq([...(config.wallets || EXECUTION_WALLETS).map(lower), "0xcd561eb3828232d3ec174fb5e321586209fbf535"]);
  const balances = await rpcBatch(wallets.map(address => ({ method: "eth_getBalance", params: [address, "latest"] })), { requireAllResults: true });
  for (let i = 0; i < wallets.length; i++) {
    if (!/^0x[a-f0-9]+$/i.test(balances[i] || "")) throw new Error("BNB 余额无效");
    const address = wallets[i], current = BigInt(balances[i]).toString(), previous = state.balances[address];
    if (previous !== undefined && previous !== current) emit(state, { id: `balance:${address}:${nowMs}`, kind: "nativeBalance", source: "rpc",
      address, deltaWei: (BigInt(current) - BigInt(previous)).toString(),
      detail: `BNB 余额净变动 ${address}｜wei ${BigInt(current) - BigInt(previous)}；含 Gas/内部转账影响，不等同单笔转账` }, { nowMs });
    state.balances[address] = current;
  }
}
const fullBlockCaches = new WeakMap();
const FULL_BLOCK_CACHE_BYTES = 8 * 1024 * 1024;
export async function readEarlyFullBlocks(state, numbers, rpcBatch, maxCacheBytes = FULL_BLOCK_CACHE_BYTES, concurrency = 1) {
  let cache = fullBlockCaches.get(state);
  if (!cache) { cache = new Map(); fullBlockCaches.set(state, cache); }
  const cachedNumbers = numbers.filter(number => cache.has(number));
  // Re-read canonical headers every time; never cache block-number-to-hash mappings.
  const headers = cachedNumbers.length ? await rpcBatch(cachedNumbers.map(number => ({ method: 'eth_getBlockByNumber', params: [blockTag(number), false] })), { requireAllResults: true }) : [];
  const verified = new Map();
  for (let i = 0; i < cachedNumbers.length; i++) {
    const number = cachedNumbers[i], entry = cache.get(number);
    if (entry && lower(headers[i]?.hash) === entry.hash) verified.set(number, entry.block);
    else cache.delete(number);
  }
  const missing = numbers.filter(number => !verified.has(number));
  // 小批次及时缓存成功结果；后续批次失败仍保留可复核的区块，不推进扫描游标。
  const readBatch = async batch => {
    const fetched = await rpcBatch(batch.map(number => ({ method: 'eth_getBlockByNumber', params: [blockTag(number), true] })), { requireAllResults: true });
    for (let i = 0; i < batch.length; i++) {
      const block = fetched[i];
      if (!Array.isArray(block?.transactions)) throw new Error('完整区块交易不可用');
      if (block.number != null && Number(block.number) !== batch[i]) throw new Error('完整区块高度不一致');
      verified.set(batch[i], block);
      const bytes = Buffer.byteLength(JSON.stringify(block));
      if (/^0x[0-9a-f]{64}$/i.test(block.hash || '') && bytes <= maxCacheBytes) {
        cache.set(batch[i], { hash: lower(block.hash), block: structuredClone(block), bytes });
        let totalBytes = [...cache.values()].reduce((sum, entry) => sum + entry.bytes, 0);
        while (cache.size > 64 || totalBytes > maxCacheBytes) {
          const oldest = cache.keys().next().value;
          totalBytes -= cache.get(oldest).bytes;
          cache.delete(oldest);
        }
      }
    }
  };
  const width = concurrency === 2 ? 8 : 4;
  for (let offset = 0; offset < missing.length; offset += width) {
    const batches = [missing.slice(offset, offset + 4)];
    if (width === 8 && offset + 4 < missing.length) batches.push(missing.slice(offset + 4, offset + 8));
    // Drain both requests before rejecting; no late work can race the next scan.
    const results = await Promise.allSettled(batches.map(readBatch));
    const failed = results.find(result => result.status === 'rejected');
    if (failed) throw failed.reason;
  }
  while (cache.size > 64) cache.delete(cache.keys().next().value);
  return numbers.map(number => structuredClone(verified.get(number)));
}

export async function scanEarlyChain(state, config, rpcBatch, nowMs) {
  const cursorKey = config.realtime ? "realtimeCursor" : "cursor";
  const hashKey = config.realtime ? "realtimeCursorHash" : "cursorHash";
  const chain = await strictRpc(rpcBatch, "eth_chainId", []);
  if (Number(chain) !== 56) throw new Error("RPC chainId 不是 BSC 56");
  const latest = Number(await strictRpc(rpcBatch, "eth_blockNumber", []));
  state.latestBlock = latest;
  establishObservationCoverage(state, config, latest);
  const confirmations = config.confirmations ?? 0;
  if (config.realtime) recoverLiveCursor(state, {head: latest - confirmations, cursorKey, hashKey});
  else if (activateHistoryGap(state, state, 'cursor', 'historyEndBlock')) state.cursorHash = '';
  const head = Math.min(latest - confirmations, config.realtime ? Infinity : state.historyEndBlock ?? Infinity);
  await validateFastBlocks(state, head, rpcBatch, nowMs);
  const bootstrap = state[cursorKey] == null;
  let scanCursor = bootstrap ? Math.max(0, head - (config.bootstrapBlocks ?? 2)) : state[cursorKey];
  if (scanCursor > head) return;
  if (state[hashKey]) {
    const previous = await strictRpc(rpcBatch, "eth_getBlockByNumber", [blockTag(state[cursorKey]), false]);
    if (lower(previous.hash) !== state[hashKey]) {
      rewindEarlySignals(state, Math.max(1, state[cursorKey] - REORG_WINDOW), nowMs);
      scanCursor = state[cursorKey];
    }
  }
  // Newly activated observers replay a bounded window from their activation
  // block, independently of the existing live/history cursors and old alerts.
  const replayStarts = config.realtime ? Object.entries(state.observedSafes || {})
    .filter(([, info]) => Number.isInteger(info.replayFrom)).map(([a, info]) => [a, info.replayFrom]) : [];
  if (replayStarts.length) scanCursor = Math.min(scanCursor, ...replayStarts.map(([, b]) => b - 1));
  const from = Math.max(0, scanCursor + 1 - (config.realtime ? 5 : 0));
  let to = Math.min(head, scanCursor + (config.maxBlocksPerRun || 10));
  if (from > to) return;
  const reorgRevision = state.reorgRevision || 0;
  config = observedSafeConfig(state, config);
  const filters = earlyLogFilters(state, config);
  const window = await readAvailableLogWindow(Math.max(from, scanCursor), to, async end => {
    const readBoundary = () => strictRpc(rpcBatch, "eth_getBlockByNumber", [blockTag(end), false]);
    const logs = [];
    const readFilter = filter => strictRpc(rpcBatch, "eth_getLogs",
      [{ ...filter, fromBlock: blockTag(from), toBlock: blockTag(end) }]);
    // Overlap the live boundary with two reads, retaining the three-request cap.
    // Settle both paths before retrying a reduced range.
    const parallel = config.realtime ? Math.min(filters.length, 2) : 0;
    const first = await Promise.allSettled([readBoundary(), ...filters.slice(0, parallel).map(readFilter)]);
    for (const result of first) if (result.status === 'rejected') throw result.reason;
    const boundary = first[0].value;
    for (const { value } of first.slice(1)) {
      if (!Array.isArray(value)) throw new Error("eth_getLogs 非数组");
      logs.push(...value);
    }
    // Retry every filter at the same reduced height, so no partial window is committed.
    for (let i = parallel; i < filters.length; i += 3) {
      const pages = await Promise.all(filters.slice(i, i + 3).map(readFilter));
      for (const page of pages) {
        if (!Array.isArray(page)) throw new Error("eth_getLogs 非数组");
        logs.push(...page);
      }
    }
    return { boundary, logs };
  });
  to = window.end;
  const { boundary, logs } = window.value;
  const transactionMap = new Map();
  if (config.nativeTransactions !== false) {
    const wallets = new Set([...watchedWallets(config), ...observationAddresses(config)]);
    const observerLogHashes = new Set(logs.filter(l => shouldPrioritizeEarlyLog(l, state)).map(l => lower(l.transactionHash)));
    const blocks = await readEarlyFullBlocks(state, Array.from({ length: to - from + 1 }, (_, i) => from + i), rpcBatch, FULL_BLOCK_CACHE_BYTES, config.realtime ? 2 : 1);
    for (const block of blocks) {
      if (!Array.isArray(block.transactions)) throw new Error("完整区块交易不可用");
      for (const tx of block.transactions) if (wallets.has(lower(tx.from)) || wallets.has(lower(tx.to)) || observerLogHashes.has(lower(tx.hash))) transactionMap.set(lower(tx.hash), tx);
    }
  }
  const hashes = uniq([...logs.filter(l => shouldPrioritizeEarlyLog(l, state)).map(l => lower(l.transactionHash)), ...transactionMap.keys()]);
  if (hashes.length > 300) throw new Error("单窗口关联交易超过 300，请降低 FLAP_EARLY_MAX_BLOCKS");
  const receipts = [];
  for (let i = 0; i < hashes.length; i += 20) {
    const result = await rpcBatch(hashes.slice(i, i + 20).map(h => ({ method: "eth_getTransactionReceipt", params: [h] })), { requireAllResults: true });
    if (result.some(r => !r?.blockHash || Number(r.blockNumber) < from || Number(r.blockNumber) > to)) throw new Error("回执尚未就绪/不在扫描窗口");
    receipts.push(...result);
  }
  const receiptBlocks = uniq(receipts.map(receipt => receipt.blockNumber));
  const canonicalBlocks = await rpcBatch(receiptBlocks.map(number => ({ method: "eth_getBlockByNumber", params: [number, false] })), { requireAllResults: true });
  const canonicalHashes = new Map(receiptBlocks.map((number, i) => [number, lower(canonicalBlocks[i]?.hash)]));
  if (receipts.some(receipt => !canonicalHashes.get(receipt.blockNumber) || lower(receipt.blockHash) !== canonicalHashes.get(receipt.blockNumber)))
    throw new Error("回执区块已重组，保留游标重试");
  // Fetch pool metadata outside the commit, then merge only this field into the draft.
  const resolved = { pools: structuredClone(state.pools) };
  await resolveReceiptPools(resolved, receipts, rpcBatch, config);
  const check = await strictRpc(rpcBatch, "eth_getBlockByNumber", [blockTag(to), false]);
  if (lower(check.hash) !== lower(boundary.hash)) throw new Error("扫描期间发生重组，保留游标重试");
  if ((state.reorgRevision || 0) !== reorgRevision) throw new Error("并发快速通道检测到重组，保留游标重试");
  const discoveries = [];
  const discoveryDraft = { ...state, observedSafes: structuredClone(state.observedSafes || {}), observationCoverage: { ...state.observationCoverage }, ownerRelations: structuredClone(state.ownerRelations || {}) };
  if (config.realtime) for (const receipt of receipts) {
    discoveries.push(...await verifySafeDiscoveries(receipt, discoveryDraft, config, rpcBatch, nowMs,
      Number(canonicalBlocks[receiptBlocks.indexOf(receipt.blockNumber)]?.timestamp) * 1000 || null));
  }
  const finalBoundary = (discoveries.length || Object.keys(discoveryDraft.ownerRelations).length) ? await strictRpc(rpcBatch, "eth_getBlockByNumber", [blockTag(to), false]) : check;
  if (lower(finalBoundary.hash) !== lower(boundary.hash) || (state.reorgRevision || 0) !== reorgRevision) throw Error('发现核验期间重组，保留游标重试');
  // Commit a complete window atomically in memory. Any malformed response leaves the old cursor intact.
  const draft = draftEarlySignalState(state);
  mergeObservedSafes(draft, discoveryDraft);
  for (const { log, ...event } of discoveries) emit(draft, { ...event, id: `${logId(log)}:safeDiscovery`, source: 'chain',
    blockNumber: Number(log.blockNumber), blockHash: lower(log.blockHash), transactionHash: lower(log.transactionHash) }, { nowMs });
  for (const [address, pool] of Object.entries(resolved.pools)) draft.pools[address] ||= pool;
  for (const receipt of receipts.sort((a, b) => Number(a.blockNumber) - Number(b.blockNumber) || Number(a.transactionIndex) - Number(b.transactionIndex))) {
    const tx = transactionMap.get(lower(receipt.transactionHash));
    decodeEarlyReceipt(receipt, draft, { config, nowMs, silent: bootstrap, transaction: tx });
    if (tx && (watchedWallets(config).includes(lower(tx.from)) || watchedWallets(config).includes(lower(tx.to))) && Number(receipt.status) === 1 && BigInt(tx.value || "0") > 0n) {
      emit(draft, { id: `native:${receipt.blockHash}:${tx.hash}`, kind: "nativeTransfer", source: "chain", blockNumber: Number(receipt.blockNumber), blockHash: lower(receipt.blockHash),
        transactionHash: lower(tx.hash), detail: `BNB 直接转账 ${tx.from} → ${tx.to}｜wei ${BigInt(tx.value).toString()}（不含内部调用）` }, { nowMs, silent: bootstrap });
    }
  }
  if (config.realtime && bootstrap && draft.historyEndBlock == null) draft.historyEndBlock = scanCursor;
  for (const [a, start] of replayStarts) if (from <= start && to >= start && draft.observedSafes[a]?.replayFrom === start) {
    if (to >= head) delete draft.observedSafes[a].replayFrom;
    else draft.observedSafes[a].replayFrom = to + 1;
  }
  if (to >= (draft[cursorKey] ?? 0)) {
    draft[cursorKey] = to;
    draft[hashKey] = lower(boundary.hash);
  }
  draft.chainBaselineAt ||= iso(nowMs);
  for (const block of Object.keys(draft.fastBlocks || {})) if (Number(block) <= to) delete draft.fastBlocks[block];
  // Source health entries can be held by a concurrent API pass across an await.
  // An API pass can hold its pagination progress across an await. Do not
  // replace that live object with the chain transaction's cloned copy.
  Object.assign(state, draft, { health: state.health, discoveryProgress: state.discoveryProgress, cowTransport: state.cowTransport, scanTimings: state.scanTimings });
}

export async function validateFastBlocks(state, head, rpcBatch, nowMs) {
  const anchors = Object.entries(state.fastBlocks || {}).filter(([block]) => Number(block) <= head);
  if (!anchors.length) return;
  const blocks = await rpcBatch(anchors.map(([block]) => ({ method: "eth_getBlockByNumber", params: [blockTag(Number(block)), false] })), { requireAllResults: true });
  for (let i = 0; i < anchors.length; i++) {
    if (state.fastBlocks?.[anchors[i][0]] !== anchors[i][1]) continue;
    if (!blocks[i]?.hash) throw new Error("快速信号区块校验不可用");
    if (lower(blocks[i].hash) !== anchors[i][1]) {
      rewindEarlySignals(state, Math.max(1, Number(anchors[i][0]) - REORG_WINDOW), nowMs);
      return;
    }
  }
}

// Fast lane never advances the HTTP cursor. Both lanes use receipt log IDs for deduplication.
export async function processEarlyReceiptHints(state, hints, config, rpcBatch, nowMs = Date.now()) {
  config = observedSafeConfig(state, config);
  if (!state.chainBaselineAt) return { processed: [], tokens: [] };
  // This cache is process-local, never loaded from persisted monitoring state.
  const runtime = config.fastRuntime;
  const freshHead = runtime?.head && nowMs - runtime.head.receivedAt < 5000 && nowMs >= runtime.head.receivedAt;
  const [chain, latest] = await Promise.all([
    runtime?.chainVerifiedAt && nowMs - runtime.chainVerifiedAt < 60_000 ? 56 : strictRpc(rpcBatch, "eth_chainId", []),
    freshHead ? Number(runtime.head.number) : strictRpc(rpcBatch, "eth_blockNumber", []).then(Number),
  ]);
  if (Number(chain) !== 56) throw new Error("RPC chainId 不是 BSC 56");
  if (runtime && (!runtime.chainVerifiedAt || nowMs - runtime.chainVerifiedAt >= 60_000)) runtime.chainVerifiedAt = nowMs;
  const confirmations = config.confirmations ?? 0;
  const observedHead = runtime && confirmations === 0 ? Math.max(latest, ...hints.filter(h => /^0x[a-f0-9]{64}$/i.test(h.blockHash || "")).map(h => Number(h.blockNumber))) : latest;
  const head = observedHead - confirmations;
  if (!runtime?.deferAnchorAudit) await validateFastBlocks(state, head, rpcBatch, nowMs);
  const eligible = hints.filter(h => Number(h.blockNumber) <= head).slice(0, 20);
  const processed = [], tokens = new Set();
  for (const hint of eligible) {
    const reorgRevision = state.reorgRevision || 0;
    const receipt = await strictRpc(rpcBatch, "eth_getTransactionReceipt", [hint.transactionHash]);
    if (lower(receipt.transactionHash) !== lower(hint.transactionHash) || Number(receipt.blockNumber) > head) continue;
    if (hint.blockHash && lower(hint.blockHash) !== lower(receipt.blockHash)) continue;
    if (!state.fastBlocks?.[Number(receipt.blockNumber)] && Object.keys(state.fastBlocks || {}).length >= 128) break;
    const resolved = { pools: structuredClone(state.pools) };
    await resolveReceiptPools(resolved, [receipt], rpcBatch, config);
    const check = await strictRpc(rpcBatch, "eth_getBlockByNumber", [receipt.blockNumber, false]);
    if (lower(check.hash) !== lower(receipt.blockHash)) continue;
    if ((state.reorgRevision || 0) !== reorgRevision) continue;
    const oldAnchor = state.fastBlocks?.[Number(receipt.blockNumber)];
    if (oldAnchor && oldAnchor !== lower(receipt.blockHash)) {
      rewindEarlySignals(state, Math.max(1, Number(receipt.blockNumber) - REORG_WINDOW), nowMs);
      continue; // Resolve pool evidence again after removing the old fork's cache.
    }
    const observed = new Set(observationAddresses(config));
    const trusted = new Set(watchedWallets(config));
    const discoveryDraft = { ...state, observedSafes: structuredClone(state.observedSafes || {}), observationCoverage: { ...state.observationCoverage }, ownerRelations: structuredClone(state.ownerRelations || {}) };
    const discoveries = await verifySafeDiscoveries(receipt, discoveryDraft, config, rpcBatch, nowMs, Number(check.timestamp) * 1000);
    const observerReceipt = discoveries.length > 0 || lower(receipt.to) === ENTRY_POINT_V07 || !trusted.has(lower(receipt.from)) && !trusted.has(lower(receipt.to))
      && (observed.has(lower(receipt.from)) || observed.has(lower(receipt.to))
      || receipt.logs?.some(l => [l.topics?.[1], l.topics?.[2]].some(t => observed.has(addressTopic(t)))));
    const transaction = observerReceipt ? await strictRpc(rpcBatch, "eth_getTransactionByHash", [receipt.transactionHash]) : null;
    if (observerReceipt && !transaction) continue;
    if ((state.reorgRevision || 0) !== reorgRevision) continue;
    if (discoveries.length || Object.keys(discoveryDraft.ownerRelations).length) {
      const finalBlock = await strictRpc(rpcBatch, 'eth_getBlockByNumber', [receipt.blockNumber, false]);
      if (lower(finalBlock.hash) !== lower(receipt.blockHash) || (state.reorgRevision || 0) !== reorgRevision) continue;
    }
    const draft = draftEarlySignalState(state);
    mergeObservedSafes(draft, discoveryDraft);
    for (const { log, ...event } of discoveries) emit(draft, { ...event, id: `${logId(log)}:safeDiscovery`, source: 'chain',
      blockNumber: Number(log.blockNumber), blockHash: lower(log.blockHash), transactionHash: lower(log.transactionHash) }, { nowMs });
    for (const [address, pool] of Object.entries(resolved.pools)) draft.pools[address] ||= pool;
    establishObservationCoverage(draft, config, observedHead);
    const events = decodeEarlyReceipt(receipt, draft, { config, nowMs, transaction });
    draft.fastBlocks ||= {};
    if (Number(receipt.blockNumber) > (state.realtimeCursor ?? state.cursor ?? 0)) draft.fastBlocks[Number(receipt.blockNumber)] = lower(receipt.blockHash);
    // Preserve live API progress across the synchronous chain commit.
    Object.assign(state, draft, { health: state.health, discoveryProgress: state.discoveryProgress, cowTransport: state.cowTransport, scanTimings: state.scanTimings });
    for (const event of events) if (event.token) tokens.add(event.token);
    processed.push(hint.transactionHash);
    // Persist and start delivery per receipt; later transactions must not hold up this one.
    config.onReceiptCommitted?.({ transactionHash: hint.transactionHash, tokens: [...new Set(events.map(event => event.token).filter(Boolean))] });
  }
  return { processed, tokens: [...tokens] };
}

export async function refreshEarlyAssets(state, config, rpcBatch, nowMs) {
  const addresses = keys(state.tokens);
  const start = (state.assetCursor || 0) % Math.max(1, addresses.length);
  const priority = (config.priorityTokens || []).filter(token => state.tokens[token]);
  const selected = uniq([...priority, ...addresses.slice(start), ...addresses.slice(0, start)]).slice(0, config.assetsPerRun || 10);
  if (!priority.length) state.assetCursor = start + selected.length;
  for (const token of selected) {
    const values = await rpcBatch([
      { method: "eth_call", params: [{ to: token, data: "0x38d52e0f" }, "latest"] },
      { method: "eth_call", params: [{ to: config.factoryAddress || FLAP_FACTORY_PROXY, data: QUOTE_CONFIG_SELECTOR + token.slice(2).padStart(64, "0") }, "latest"] },
      { method: "eth_call", params: [{ to: config.factoryAddress || FLAP_FACTORY_PROXY, data: QUOTE_TOKEN_CREATION_DISABLED_SELECTOR + token.slice(2).padStart(64, "0") }, "latest"] },
    ]);
    const meta = state.tokens[token];
    const underlying = addressTopic(values[0]);
    if (underlying && underlying !== ZERO && underlying !== token) {
      meta.underlying = underlying;
      meta.mappingVerifiedAt = iso(nowMs);
      const updated = new Map();
      for (const [id, event] of Object.entries(state.events)) if (event.token === token && event.kind === "wrap" && event.stage !== 'stocking') {
        const next = { ...event, stage: 'stocking' };
        state.events[id] = next;
        updated.set(event, next);
      }
      if (updated.size) state.pendingChanges = state.pendingChanges.map(event => updated.get(event) || event);
    }
    // Never convert RPC errors/empty reads into disabled/opened states.
    if (!/^0x[a-f0-9]{320}$/i.test(values[1] || "") || !/^0x0{63}[01]$/i.test(values[2] || "")) throw new Error(`资产 ${token} 的 Factory 配置读取失败，保留上次快照`);
    const enabled = BigInt(`0x${values[1].slice(2, 66)}`) === 1n && BigInt(values[2]) === 0n;
    const previous = meta.effectiveEnabled;
    if (previous !== undefined && previous !== enabled || previous === undefined && enabled) {
      emit(state, { id: `configuration:${token}:${enabled}:${iso(nowMs)}`, kind: "configuration", source: "rpc", token,
        stage: enabled ? "opened" : "disabled", detail: `${enabled ? "链上 getter 确认支持创建" : "链上 getter 确认暂停／停用"}；兑换路径与成交条件仍以实际链上状态为准` }, { nowMs, silent: previous === undefined && enabled });
    }
    meta.effectiveEnabled = enabled;
    if (enabled) meta.everEnabled = true;
    meta.configurationCheckedAt = iso(nowMs);
  }
}

export function earlyAssetStage(state, token) {
  if (BASE_ASSETS.has(token)) return 'observation';
  const meta = state.tokens[token] || {};
  if (meta.effectiveEnabled === true) return "opened";
  const signals = Object.values(state.events).filter(e => e.token === token);
  const proposals = new Map(signals.filter(e => e.kind === "proposal").map(e => [e.safeTxHash, e]));
  for (const stage of ["executable", "signed", "proposed"]) if ([...proposals.values()].some(e => e.stage === stage)) return stage;
  if (meta.effectiveEnabled === false && meta.everEnabled) return "disabled";
  const liquidity = signals.filter(e => ["liquidityAdded", "liquidityRemoved"].includes(e.kind) && e.poolRelevance === 'related').sort(chainOrder).at(-1);
  if (liquidity?.kind === "liquidityAdded") return "prepared";
  const order = signals.filter(e => ['order', 'cowTrade'].includes(e.kind)).at(-1);
  const wrapping = signals.filter(e => ["wrap", "redeem"].includes(e.kind)).sort(chainOrder).at(-1);
  if (order?.stage === "stocking" || wrapping?.kind === "wrap" && meta.underlying) return "stocking";
  return "observation";
}

const shortAddress = address => `${address.slice(0, 6)}…${address.slice(-4)}`;
const escapeLabel = value => String(value).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
  .replace(/[\\`*_[\]~]/g, '\\$&').replace(/[\r\n]+/g, ' ');
function addressLink(address, label) {
  return /^0x[a-f\d]{40}$/i.test(address || '')
    ? `[${escapeLabel(label || shortAddress(address))}](https://bscscan.com/address/${address})` : escapeLabel(address || '待核验');
}
export function formatEarlySignalAsset(token, metadata = {}) {
  const baseName = { '0x55d398326f99059ff775485246999027b3197955': 'USDT',
    '0xbb4cdb9cbd36b01bd1cbaebf2de08d9173bc095c': 'WBNB',
    '0x8ac76a51cc950d9822d68b83fe1ad97b32cd580d': 'USDC' }[lower(token)];
  return `资产：${addressLink(token, metadata.name || metadata.symbol || baseName)}`;
}
function readableBnb(raw) {
  try {
    const value = BigInt(raw), absolute = value < 0n ? -value : value;
    const fraction = (absolute % 10n ** 18n).toString().padStart(18, '0').replace(/0+$/, '');
    return `${value < 0n ? '-' : '+'}${absolute / 10n ** 18n}${fraction ? '.' + fraction : ''} BNB`;
  } catch { return '金额待核验'; }
}
function earlyOperationDetail(event) {
  if (event.observationOnly) return String(event.detail || '');
  if (['liquidityAdded', 'liquidityRemoved', 'poolCreated'].includes(event.kind) && event.detail?.includes('｜')) {
    const [action, pool] = event.detail.split('｜');
    return `${event.poolRelevance === 'public' ? '公共池活动 · ' : event.poolRelevance === 'unknown' ? '归属待核验 · ' : ''}${action.match(/^(V[234]|Infinity CL|Infinity Bin)/)?.[0] || 'DEX'} 池：${addressLink(pool.trim())}`;
  }
  if (event.kind === 'transfer' && event.from && event.to) return `${addressLink(event.from)} → ${addressLink(event.to)}`;
  if (event.kind === 'approval' && event.to) return `${String(event.amount) === '0' ? '授权额度归零' : '授权对象'}：${addressLink(event.to)}`;
  const received = safeReceiptPayment(event);
  if (received) return `Safe 收款：${addressLink(received.from)} → ${addressLink(received.safe)}｜${readableBnb(received.amount)}`;
  if (['positionTransfer', 'nftTransfer'].includes(event.kind) && event.from && event.to)
    return `${addressLink(event.from)} → ${addressLink(event.to)}｜NFT #${escapeLabel(event.tokenId || event.amount || '待核验')}`;
  if (event.kind === 'nativeBalance') {
    const address = event.address || event.detail?.match(/0x[a-f\d]{40}/i)?.[0];
    const raw = event.deltaWei ?? event.detail?.match(/wei (-?\d+)/)?.[1];
    return `${addressLink(address)}｜净变动 ${readableBnb(raw)}（含 Gas／内部转账影响）`;
  }
  // Keep semantic status/permissions/errors, but omit raw token-unit integers.
  return String(event.detail || '')
    .replace(/｜原始(?:卖出)?数量[^｜；\n]*/g, '')
    .replace(/｜累计成交原始数量[^｜；\n]*/g, '')
    .replace(/｜原始参数[^；\n]*/g, '')
    .replace(/；asset\(\) 映射待复核/g, '')
    .replace(/wei (-?\d+)/g, (_, raw) => readableBnb(raw))
    .replace(/0x[a-f\d]{40}(?![a-f\d])/gi, address => addressLink(address));
}

export function buildEarlySignalContent(changes, state) {
  const groups = new Map();
  for (const e of changes) {
    const key = e.transactionHash || e.id || e.token || e.kind;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(e);
  }
  const lines = [];
  for (const group of groups.values()) {
    // A liquidity card describes the action, not its mechanical token
    // transfers/approvals/NFT mint. Raw events and acknowledgement stay intact.
    const events = group.some(e => ['liquidityAdded', 'liquidityRemoved'].includes(e.kind))
      ? group.filter(e => !['transfer', 'approval', 'positionTransfer'].includes(e.kind)) : group;
    const kinds = new Set(events.map(e => e.kind));
    const action = kinds.has('liquidityRemoved') && kinds.has('liquidityAdded') ? '🔄 调整流动性'
      : kinds.has('liquidityRemoved') ? '🔴 撤出流动性'
      : kinds.has('liquidityAdded') ? '🟢 增加流动性'
      : events.every(e => e.passiveIncoming) ? '被动收币｜尚无主动采购证据'
      : kinds.has('configuration') ? '⚙️ 创建状态变化'
      : kinds.has('order') ? '🛒 订单状态／成交进度更新'
      : kinds.has('proposal') ? '📝 提案进展'
      : events.some(e => e.liquidityPreparation === 'approval') ? '🔑 加池准备｜已向仓位管理器授权'
      : events.some(e => e.liquidityPreparation === 'funding') ? '👀 疑似流动性准备｜关联执行钱包收币'
      : kinds.has('transfer') || kinds.has('nativeTransfer') || kinds.has('nativeBalance') ? '💸 资金变动'
      : kinds.has('approval') ? '🔑 代币授权' : '🔎 关联操作';
    if (lines.length) lines.push('---');
    lines.push(action);
    for (const token of [...new Set(events.map(e => e.token).filter(Boolean))]) {
      const stage = earlyAssetStage(state, token);
      const color = stage === 'opened' ? 'green' : stage === 'disabled' ? 'red' : 'orange';
      lines.push(formatEarlySignalAsset(token, state.tokens[token]));
      lines.push(`合约：${addressLink(token, token)}`);
      if (!BASE_ASSETS.has(token)) lines.push(`状态：<font color='${color}'>${stageLabel(stage)}</font>`);
      if (state.tokens[token]?.underlying) lines.push(`底层资产：${addressLink(state.tokens[token].underlying)}`);
    }
    if (state.health?.assets?.lastError) lines.push("当前配置复核异常，上述状态为缓存快照。");
    if (events.some(e => e.liquidityPreparation)) lines.push('观测时尚未确认该资产支持创建；收币／授权仅为准备线索，不代表已加池或已开放。');
    const compact = summarizeEarlyOperations(events, state, addressLink);
    lines.push(...compact.summaries);
    for (const e of compact.remaining) {
      const mixedLiquidity = kinds.has('liquidityAdded') && kinds.has('liquidityRemoved');
      const direction = mixedLiquidity && e.kind === 'liquidityAdded' ? '加池 · '
        : mixedLiquidity && e.kind === 'liquidityRemoved' ? '撤池 · ' : '';
      lines.push(`• ${direction}${earlyOperationDetail(e)}`);
      if (e.sourceTime) lines.push(`来源时间：${e.sourceTime}`);
    }
    const times = [...new Set(events.map(e => e.observedAt).filter(Boolean))].sort();
    if (times.length) lines.push(`🕒 ${times[0]}${times.length > 1 ? ` — ${times.at(-1)}` : ''}`);
    const tx = events[0];
    if (tx.transactionHash) lines.push(`[交易](https://bscscan.com/tx/${tx.transactionHash})｜区块 ${tx.blockNumber}`);
    lines.push("");
  }
  return annotateOwners(lines.join("\n"));
}
function prune(state, nowMs) {
  const protectedIds = new Set(state.pendingChanges.map(e => e.id));
  const entries = Object.entries(state.events);
  const latestLiquidity = new Map();
  for (const [id, event] of entries) if (event.poolRelevance === 'related' && ['liquidityAdded', 'liquidityRemoved'].includes(event.kind)) {
    const previous = latestLiquidity.get(event.token);
    if (!previous || chainOrder(event, previous.event) > 0) latestLiquidity.set(event.token, { id, event });
  }
  for (const { id } of latestLiquidity.values()) protectedIds.add(id);
  if (entries.length > MAX_EVENTS) {
    // Historical gaps must not pin every newer public-market record forever.
    const liveCursor = Math.max(state.cursor || 0, state.realtimeCursor || 0);
    const removable = entries.filter(([id, e]) => !protectedIds.has(id)
      && (!e.blockNumber || e.blockNumber < (e.poolRelevance === 'public' || state.historyPolicy?.enabled === false ? liveCursor : state.cursor) - REORG_WINDOW));
    for (const [id] of removable.slice(0, entries.length - MAX_EVENTS)) delete state.events[id];
  }
  for (const [uid, order] of Object.entries(state.orders)) if (nowMs - Date.parse(order.lastSeenAt) > 30 * DAY && !["open", "presignaturePending"].includes(order.status)) {
    delete state.orders[uid];
    if (state.cowNotifications) delete state.cowNotifications[uid];
  }
  const pendingOrders = new Set(state.pendingChanges.map(e => e.orderUid || e.cowOrderUid));
  for (const [uid, record] of Object.entries(state.cowNotifications || {})) {
    if (!state.orders[uid] && !pendingOrders.has(uid) && nowMs - Date.parse(record.lastUpdatedAt) > 30 * DAY) delete state.cowNotifications[uid];
  }
}
export function applyEarlyHistoryPolicy(state, config, nowMs = Date.now()) {
  if (config.historyEnabled !== false || state.historyPolicy?.enabled === false) return false;
  state.historyPolicy = { enabled: false, at: iso(nowMs), reason: '用户于 2026/12/6 停用钱包资金历史补扫，仅保留实时监控',
    cursor: state.cursor, endBlock: state.historyEndBlock, previousHealth: structuredClone(state.health?.chain || {}) };
  // Keep the unfinished cursor, gaps, old events and prior failure as evidence.
  // Disabled is not a successful scan; never manufacture a success timestamp.
  state.health ||= {};
  state.health.chain = { ...state.health.chain, lastError: '', nextAttemptAtMs: 0, disabled: true };
  return true;
}
export async function runEarlySignalScan({ state, config = {}, rpcBatch, fetchFn = globalThis.fetch, safeState, nowMs = Date.now() }) {
  if (!state || typeof rpcBatch !== "function") throw new Error("缺少提前监控状态或 RPC");
  applyEarlyHistoryPolicy(state, config, nowMs);
  syncEarlyProposals(state, safeState, nowMs);
  if (config.mode !== "external" && (config.realtime || config.historyEnabled !== false)) await sourcePass(state, config.realtime ? "realtime" : "chain", async () => {
    const started = Date.now(), methods = {};
    const measuredRpc = async (calls, options) => {
      const key = [...new Set(calls.map(c => c.method + (c.method === 'eth_getBlockByNumber' && c.params?.[1] === true ? ':full' : '')))].join(',');
      const metric = methods[key] ||= { requests: 0, calls: 0, elapsedMs: 0, failures: 0 };
      metric.requests++; metric.calls += calls.length;
      const at = Date.now();
      try { return await rpcBatch(calls, options); } catch (e) { metric.failures++; throw e; }
      finally { metric.elapsedMs += Date.now() - at; }
    };
    try { await scanEarlyChain(state, config, measuredRpc, nowMs); }
    finally { (state.scanTimings ||= {})[config.realtime ? 'realtime' : 'history'] = { at: iso(Date.now()), elapsedMs: Date.now() - started, methods }; }
  }, nowMs);
  if (config.mode !== "chain") {
    const enabled = source => !config.sources || config.sources.includes(source);
    const periodicInterval = config.scheduledSource ? 0 : 10000;
    if (enabled("cow")) await scanCowOrders(state, config, fetchFn, nowMs);
    if (enabled("assets")) await sourcePass(state, "assets", () => refreshEarlyAssets(state, config, rpcBatch, nowMs), nowMs, config.priorityTokens?.length || config.scheduledSource ? 0 : config.assetIntervalMs || 10000);
    if (enabled("positions")) await sourcePass(state, "positions", () => refreshEarlyPositions(state, rpcBatch), nowMs, periodicInterval);
    if (enabled("balances")) await sourcePass(state, "balances", () => refreshNativeBalances(state, config, rpcBatch, nowMs), nowMs, periodicInterval);
    if (enabled("discovery")) {
      const keys = normalizeSafeApiKeys(config.safeApiKeys, config.safeApiKey || '');
      const credentialId = hash(JSON.stringify([config.safeApiBaseUrl, [...keys].sort()]));
      if (state.discoveryCredentialId !== credentialId) {
        state.discoveryCredentialId = credentialId;
        if (state.health.discovery) Object.assign(state.health.discovery, { nextAttemptAtMs: 0, failures: 0 });
      }
      await sourcePass(state, "discovery", () => {
        const safeFetch = keys.length ? createSafeApiPoolFetch(safeState || (state.safeApiState ||= {}), fetchFn,
          { apiKeys: keys, apiBaseUrl: config.safeApiBaseUrl, intervalMs: 5000 }) : fetchFn;
        return scanAddressDiscovery(state, config, safeFetch, nowMs, rpcBatch);
      }, nowMs, config.discoveryIntervalMs || DAY);
    }
  }
  state.lastRunAt = iso(nowMs);
  prune(state, nowMs);
  return { changed: state.pendingChanges.length > 0, errors: Object.entries(state.health).filter(([, h]) => h.lastError).map(([name, h]) => `${name}: ${h.lastError}`) };
}
