import { recoverLiveCursor, activateHistoryGap } from "../shared/scan-recovery.mjs";
import { OWNER_CATALOG, OWNER_MANAGEMENT_CONTRACT, NESTED_OWNER_SAFE, annotateOwners } from './owner-catalog.mjs';
import { createHash } from "node:crypto";
import { buildVaultFactoryLaunchUrl } from "./vault-links.mjs";
import { existsSync, statSync } from "node:fs";
import { createHistoryWriter, readSnapshot } from '../shared/snapshot-store.cjs';
const writeIntegritySnapshot = createHistoryWriter('recentEvents');

import { PROXY_ADMINS } from "./early-signal-catalog.mjs";
import { DIRECT_LAUNCH_PORTAL, CURVE_AUTH_PORTALS } from './portal-role-catalog.mjs';
import { VAULT_PORTAL_ADDRESS, GRANT_REVOKER_ROLE, ROLE_ADMIN_CHANGED, GRANT_REVOKED, GRANT_USED,
  PORTAL_MODULE_GETTERS, decodePortalPermissionEvent, permissionEventLines, portalRoleName } from './vault-portal-v116.mjs';

export const CONTRACT_INTEGRITY_SCHEMA_VERSION = 2;
export const BSC_CHAIN_ID = 56;
export const EIP1967_IMPLEMENTATION_SLOT = "0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc";
export const EIP1967_ADMIN_SLOT = "0xb53127684a568b3173ae13b9f8a6016e243e63b6e8ee1178d6a717850b5d6103";
export const EIP1967_BEACON_SLOT = "0xa3f0ad74e5423aebfd80d3ef4346578335a9a72aeaee59ff6cb3582b35133d50";

export const FLAP_CORE_CONTRACTS = Object.freeze({
  factory: "0xe2ce6ab80874fa9fa2aae65d277dd6b8e65c9de0",
  swapRegistry: "0x644a8f560138418bad4edefc7c17878a3c2fbeb6",
  vaultPortal: "0x90497450f2a706f1951b5bdda52b4e5d16f34c06",
  defaultVaultFactory: "0x5418f7e8ff90354db0ecd48c8b710219244eb3c5",
});

export const CONTRACT_INTEGRITY_FACTORY_EVENT_TOPICS = Object.freeze([
  "0xbc7cd75a20ee27fd9adebab32041f755214dbc6bffa90cc0225b39da2e5c2d3b", // Upgraded
  "0x7e644d79422f17c01e4894b5f4f588d331ebfa28653d42ae832dc59e38c9798f", // AdminChanged
  "0x1cf3b03a6cf19fa2baba4df148e9dcabedea7f8a5c07840e207e5c089be95d3e", // BeaconUpgraded
  "0x2f8788117e7eff1d82e926ec794901d17c78024a50270940304540a733656f0d", // RoleGranted
  "0xf6391f5c32d9c69d2a47ea670b442974b53935d1edc7fd64eb21e047a839171b", // RoleRevoked
  "0x31a3b20984650bce20de2cc7e24a3b22a069ab56c0b52456b8ceefc2a7169377", // BitFlagsChanged
  ROLE_ADMIN_CHANGED,
]);

const ROLE_GRANTED_TOPIC = CONTRACT_INTEGRITY_FACTORY_EVENT_TOPICS[3];
const ROLE_REVOKED_TOPIC = CONTRACT_INTEGRITY_FACTORY_EVENT_TOPICS[4];
const DIRECT_PORTAL_ROLE_TOPICS = new Set([ROLE_GRANTED_TOPIC, ROLE_REVOKED_TOPIC, ROLE_ADMIN_CHANGED]);
export function contractIntegrityFactoryAddresses(factory = FLAP_CORE_CONTRACTS.factory) {
  return [...new Set([factory, ...CURVE_AUTH_PORTALS].map(normalizeAddress).filter(Boolean))];
}
const UPGRADED_TOPIC = CONTRACT_INTEGRITY_FACTORY_EVENT_TOPICS[0];
const ADMIN_CHANGED_TOPIC = CONTRACT_INTEGRITY_FACTORY_EVENT_TOPICS[1];
const BEACON_UPGRADED_TOPIC = CONTRACT_INTEGRITY_FACTORY_EVENT_TOPICS[2];
const BIT_FLAGS_CHANGED_TOPIC = CONTRACT_INTEGRITY_FACTORY_EVENT_TOPICS[5];

const EVENT_LABELS = Object.freeze({
  '0x8be0079c531659141344cd1fd0a4f28419497f9722a3daafe3b4186f6b6457e0': '合约 owner 转移',
  [ROLE_ADMIN_CHANGED]: '角色管理权限变更',
  [GRANT_REVOKED]: '审计授权已撤销',
  [GRANT_USED]: '审计授权已使用',
  [UPGRADED_TOPIC]: "代理实现升级",
  [ADMIN_CHANGED_TOPIC]: "代理管理员变更",
  [BEACON_UPGRADED_TOPIC]: "Beacon 升级",
  [ROLE_GRANTED_TOPIC]: "授予合约角色",
  [ROLE_REVOKED_TOPIC]: "撤销合约角色",
  [BIT_FLAGS_CHANGED_TOPIC]: "Factory 功能位变更",
  "0x4febb967ee9b8519f52401d3d2c24562594c261a564c21ffe046ad61d120a70c": "SwapRegistry 兑换路径移除",
  "0x2166ab98df33db0fb2b478058d5d250cd62b16ceb2efbbe2d98cfec1ffb3cb1d": "SwapRegistry 信任等级变更",
  "0x8f1ffc4dc704963c0165ea4062458f75bdba4310a1732e2a074c7c885e1dadb1": "Vault 审计报告提交",
  "0x4a8f046a4ca2bbc769fd8fc279ed7147e8a63c3f515ef382d5f53eb723a548bd": "Vault Factory 审计报告提交",
  "0x4b7856b753691492a25d38a5f62653225346549800ed513a9d8a930dfbd9af7e": "Vault 分类变更",
  "0x79c5f13fed5cc04839d97724b7e679da9f60680643995d89093a0a1160abe330": "Vault Factory 分类变更",
  "0xc47df14ad9309b59073546f93dbe3115ed09c8b206d9408441ddb07f745b10b": "Vault Adapter 注册",
  "0x76165963fce0c5b4f83141f9c1523c01626f43b99c0415a950bfc38a2a10403d": "Vault 实现升级",
});

const VAULT_FACTORY_REGISTERED_TOPIC = "0xd8cf270eb9827992a063745f0afaa72431f8c63fc46736f8b484862dcc709787";
const VAULT_FACTORY_CATEGORY_SET_TOPIC = "0x566b7414cab715cde3c8bcc93daec35325367d6c648327d19a1867d1006af3b3";
const VAULT_AUDIT_TOPIC = "0x8f1ffc4dc704963c0165ea4062458f75bdba4310a1732e2a074c7c885e1dadb1";
const FACTORY_AUDIT_TOPIC = "0x4a8f046a4ca2bbc769fd8fc279ed7147e8a63c3f515ef382d5f53eb723a548bd";

// Verified Vault Portal ABI: indexed subject is taxToken for vault audits,
// factory for factory audits. Never treat taxToken as the vault address.
function decodeAuditSubject(logEntry) {
  if (normalizeAddress(logEntry.address) !== FLAP_CORE_CONTRACTS.vaultPortal) return undefined;
  const topic = String(logEntry.topics?.[0] || '').toLowerCase();
  if (![VAULT_AUDIT_TOPIC, FACTORY_AUDIT_TOPIC].includes(topic)) return undefined;
  const subject = /^0x0{24}[a-f\d]{40}$/i.test(logEntry.topics?.[1] || '')
    ? addressFromWord(logEntry.topics[1]) : '';
  if (!subject) return undefined;
  return topic === VAULT_AUDIT_TOPIC ? { token: subject } : { factory: subject };
}

export function decodeVaultAuditInfo(raw) {
  const hex = String(raw || '').replace(/^0x/, '');
  if (!/^[a-f\d]+$/i.test(hex) || hex.length % 64) throw new Error('金库映射返回格式无效');
  const uint = (data, pos) => {
    const word = data.slice(pos, pos + 64);
    if (word.length !== 64) throw new Error('金库映射返回不完整');
    const value = Number(BigInt(`0x${word}`));
    if (!Number.isSafeInteger(value)) throw new Error('金库映射偏移无效');
    return value;
  };
  if (uint(hex, 0) !== 32) throw new Error('金库映射结构无效');
  const data = hex.slice(64);
  const address = index => {
    const word = data.slice(index * 64, (index + 1) * 64);
    if (!/^0{24}[a-f\d]{40}$/i.test(word)) throw new Error('金库映射地址无效');
    return addressFromWord(word);
  };
  const vault = address(0), factory = address(1), offset = uint(data, 128);
  const official = uint(data, 192);
  if (!vault || !factory || official > 1 || offset < 160 || offset % 32) throw new Error('金库映射内容无效');
  const length = uint(data, offset * 2);
  if (length > 8192 || offset * 2 + 64 + length * 2 > data.length) throw new Error('金库描述不完整');
  const description = Buffer.from(data.slice(offset * 2 + 64, offset * 2 + 64 + length * 2), 'hex')
    .toString('utf8').replace(/[\u0000-\u001f\u007f]/g, '').slice(0, 160);
  return { vault, factory, description, isOfficial: official === 1 };
}

export async function resolveVaultAuditDetails(changes, { rpcCall, resolveMetadata } = {}) {
  const tokens = [...new Set(changes.map(change => change.audit?.token).filter(Boolean))];
  const metadataTask = tokens.length && resolveMetadata
    ? Promise.resolve().then(() => resolveMetadata(tokens)).catch(() => ({ metadata: {} })) : Promise.resolve({ metadata: {} });
  const results = new Map();
  for (const change of changes) {
    if (!change.audit?.token) continue;
    const key = `${change.address}:${change.audit.token}:${change.blockNumber}`;
    if (results.has(key)) continue;
    try {
      if (!Number.isSafeInteger(change.blockNumber) || change.blockNumber <= 0) throw new Error('事件区块缺失');
      const call = { to: change.address, data: encodeAddressCall('0x0eb9af38', change.audit.token) };
      try {
        const raw = await rpcCall('eth_call', [call, numberToHex(change.blockNumber)]);
        results.set(key, { ...decodeVaultAuditInfo(raw), mappingAt: 'event' });
      } catch {
        // Public nodes may have pruned historical state. Explicitly label a
        // current mapping instead of attributing a refreshed vault to the past.
        const raw = await rpcCall('eth_call', [call, 'latest']);
        results.set(key, { ...decodeVaultAuditInfo(raw), mappingAt: 'current' });
      }
    } catch { results.set(key, { lookupFailed: true }); }
  }
  const { metadata = {} } = await metadataTask;
  return changes.map(change => !change.audit ? change : { ...change, audit: { ...change.audit,
    ...results.get(`${change.address}:${change.audit.token}:${change.blockNumber}`),
    name: metadata[change.audit.token]?.name || metadata[change.audit.token]?.symbol || '' } });
}
const IGNORED_OPERATIONAL_TOPICS = new Set([
  "0x504e7f360b2e5fe33cbaaae4c593bc55305328341bf79009e43e0e3b7f699603", // TokenCreated
  "0x1a9fe01bcb4855c926d7757a81014e36cae596a0e3047d297d2cf88ca298a77d", // FlapTaxVaultTokenCreated
  "0x9ec649285faba4f7761e920631349d8e0a2c7d167805da54063a237d8b17a978", // Vault created
  VAULT_FACTORY_REGISTERED_TOPIC,
  VAULT_FACTORY_CATEGORY_SET_TOPIC,
]);
const FULL_LOG_MONITOR_KINDS = new Set(["swapRegistry", "vaultPortal", "vaultFactory", "ownerManager"]);
const VERIFIED_CATALOG_SOURCES = new Set(["builtin", "onchain-getter", "vault-portal-event"]);

const GETTERS = Object.freeze({
  'proxy-admin': [['owner', '0x8da5cb5b', 'address']],
  ownerSafe: [
    ['owners', '0xa0e67e2b', 'address[]'],
    ['threshold', '0xe75235b8', 'uint'],
    ['modulesFirst100', '0xcc2f8452' + '1'.padStart(64, '0') + '64'.padStart(64, '0'), 'address[]'],
    ['masterCopy', '0xa619486e', 'address', 'implementation'],
  ],
  factory: [
    ["version", "0x54fd4d50", "string"],
    ["newFeatureSwitch", "0xb1aad1e1", "bool"],
    ["feeRate", "0x84e5eed0", "uint"],
    ["vaultPortal", "0xb22a3410", "address", "vault-portal"],
    ["curvePairFactory", "0xb57523b0", "address"],
  ],
  swapRegistry: [
    ["weth", "0x3fc8cef3", "address"],
    ["v2Factory", "0xb4b57c39", "address"],
    ["multiDexRouter", "0x952b8901", "address", "swap-router"],
    ["defaultThreshold", "0x53f10a4b", "uint"],
    ["registryAdminRole", "0xbf584c4b", "bytes32"],
  ],
  vaultPortal: [
    ...PORTAL_MODULE_GETTERS,
    ['审计撤销角色的管理权限', '0x248a9ca3' + GRANT_REVOKER_ROLE.slice(2), 'bytes32'],
    ["version", "0x54fd4d50", "string"],
    ["portal", "0x0ff754ea", "address"],
    ["tokenImplV3", "0x2f567533", "address", "token-implementation"],
    ["taxTokenImpl", "0xf1d2212a", "address", "token-implementation"],
    ["taxTokenImplV2", "0xa6f33254", "address", "token-implementation"],
    ["taxTokenImplV3", "0xa3482a2f", "address", "token-implementation"],
    ["auditPrice", "0x2a226b67", "uint"],
    ["auditFeeReceiver", "0xa6b82858", "address"],
  ],
  vaultFactory: [
    ["factorySpecVersion", "0xa7b32ef0", "string"],
    ["vaultType", "0x75baf37f", "string"],
    ["vaultImplementation", "0xbba48a90", "address", "vault-implementation"],
    ["vaultBeacon", "0x9d343be1", "address", "vault-beacon"],
    ["basketImplementation", "0xab34ed8d", "address", "vault-implementation"],
    ["priceOracleAggregator", "0xf966923b", "address", "oracle"],
    ["triggerService", "0x70828b18", "address"],
    ["vaultUpgradesLocked", "0xd37d438b", "bool"],
    ["supportedAssets", "0xe5406dbf", "address[]"],
  ],
});

function nowIso() { return new Date().toISOString(); }
function hashText(value) { return createHash("sha256").update(String(value || "")).digest("hex"); }
function normalizeAddress(value) {
  const match = String(value || "").toLowerCase().match(/^0x[a-f0-9]{40}$/);
  return match && !/^0x0{40}$/.test(match[0]) ? match[0] : "";
}
function numberToHex(value) { return `0x${Math.max(0, Number(value) || 0).toString(16)}`; }
function hexToNumber(value) { return Number.parseInt(String(value || "0x0"), 16) || 0; }
function addressFromWord(value) {
  const hex = String(value || "").replace(/^0x/i, "");
  return /^[a-fA-F0-9]{64}$/.test(hex) ? normalizeAddress(`0x${hex.slice(-40)}`) : "";
}
function addressFromDataWord(data, wordIndex = 0) {
  const hex = String(data || "").replace(/^0x/i, "");
  return addressFromWord(`0x${hex.slice(wordIndex * 64, wordIndex * 64 + 64)}`);
}
function encodeAddressCall(selector, address) {
  return `${selector}${"0".repeat(24)}${normalizeAddress(address).slice(2)}`;
}

function isVerifiedCatalogEntry(entry) {
  return entry?.verified === true || VERIFIED_CATALOG_SOURCES.has(String(entry?.source || ""));
}

export function extractBytecodeSelectors(bytecode) {
  const hex = String(bytecode || "").replace(/^0x/i, "").toLowerCase();
  const selectors = new Set();
  for (let index = 0; index + 12 <= hex.length; index += 2) {
    if (hex.slice(index, index + 2) !== "63" || hex.slice(index + 10, index + 12) !== "14") continue;
    selectors.add(`0x${hex.slice(index + 2, index + 10)}`);
  }
  return [...selectors].sort();
}

export function decodeContractValue(raw, type = "bytes32") {
  const hex = String(raw || "").replace(/^0x/i, "");
  if (!hex || !/^[a-fA-F0-9]+$/.test(hex)) return "";
  if (type === "address") return addressFromWord(`0x${hex.slice(0, 64)}`);
  if (type === "bool") return BigInt(`0x${hex.slice(0, 64) || "0"}`) === 0n ? "false" : "true";
  if (type === "uint") return BigInt(`0x${hex.slice(0, 64) || "0"}`).toString();
  if (type === "string") {
    try {
      const offset = Number(BigInt(`0x${hex.slice(0, 64)}`));
      const length = Number(BigInt(`0x${hex.slice(offset * 2, offset * 2 + 64)}`));
      const body = hex.slice(offset * 2 + 64, offset * 2 + 64 + length * 2);
      return Buffer.from(body, "hex").toString("utf8").replace(/[\u0000-\u001f\u007f]/g, "").trim();
    } catch { return `0x${hex.slice(0, 64)}`; }
  }
  if (type === "address[]") {
    try {
      const offset = Number(BigInt(`0x${hex.slice(0, 64)}`));
      const length = Math.min(512, Number(BigInt(`0x${hex.slice(offset * 2, offset * 2 + 64)}`)));
      const addresses = [];
      for (let index = 0; index < length; index++) {
        const address = addressFromWord(`0x${hex.slice(offset * 2 + 64 + index * 64, offset * 2 + 128 + index * 64)}`);
        if (address) addresses.push(address);
      }
      return addresses;
    } catch { return []; }
  }
  return `0x${hex.slice(0, 64)}`;
}

function staticCatalog() {
  return {
    ...Object.fromEntries(Object.entries(OWNER_CATALOG).map(([address, owner]) => [address, {
      address, label: owner.label, kind: address === NESTED_OWNER_SAFE ? 'ownerSafe' : address === OWNER_MANAGEMENT_CONTRACT ? 'ownerManager' : 'owner',
      proxy: address === OWNER_MANAGEMENT_CONTRACT, source: 'builtin', verified: true, observationOnly: true,
    }])),
    ...Object.fromEntries(PROXY_ADMINS.map(address => [address, {
      address, label: "Flap 升级 ProxyAdmin", kind: "proxy-admin", proxy: false, source: "builtin", verified: true,
    }])),
    [FLAP_CORE_CONTRACTS.factory]: { address: FLAP_CORE_CONTRACTS.factory, label: "Flap Factory", kind: "factory", proxy: true, source: "builtin", verified: true },
    [DIRECT_LAUNCH_PORTAL]: { address: DIRECT_LAUNCH_PORTAL, label: 'Flap Direct Launch Portal', kind: 'roleEvents', proxy: false, source: 'builtin', verified: true },
    [FLAP_CORE_CONTRACTS.swapRegistry]: { address: FLAP_CORE_CONTRACTS.swapRegistry, label: "Flap SwapRegistry", kind: "swapRegistry", proxy: true, source: "builtin", verified: true },
    [FLAP_CORE_CONTRACTS.vaultPortal]: { address: FLAP_CORE_CONTRACTS.vaultPortal, label: "Flap Vault Portal", kind: "vaultPortal", proxy: true, source: "builtin", verified: true },
    [FLAP_CORE_CONTRACTS.defaultVaultFactory]: { address: FLAP_CORE_CONTRACTS.defaultVaultFactory, label: "Flap 默认 Vault Factory", kind: "vaultFactory", proxy: false, source: "builtin", verified: true },
  };
}

export function createContractIntegrityState() {
  return {
    schemaVersion: CONTRACT_INTEGRITY_SCHEMA_VERSION,
    chainId: BSC_CHAIN_ID,
    catalog: staticCatalog(),
    contracts: {},
    trackedAssets: {},
    trackedAssetCursor: 0,
    recentEvents: {},
    pendingChanges: [],
    latestBlock: 0,
    httpEventLastBlock: 0,
    lastCoreScanAt: "",
    lastExtendedScanAt: "",
    lastCodeAuditAt: "",
    lastError: "",
    wssHealth: {},
  };
}

export function migrateContractIntegrityState(raw) {
  const base = createContractIntegrityState();
  const state = raw && typeof raw === "object" ? { ...base, ...raw } : base;
  state.schemaVersion = CONTRACT_INTEGRITY_SCHEMA_VERSION;
  state.chainId = BSC_CHAIN_ID;
  state.catalog = { ...(state.catalog || {}), ...staticCatalog() };
  for (const [address, entry] of Object.entries(state.catalog)) {
    if (FULL_LOG_MONITOR_KINDS.has(entry?.kind) && !isVerifiedCatalogEntry(entry)) delete state.catalog[address];
  }
  state.contracts = state.contracts && typeof state.contracts === "object" ? state.contracts : {};
  state.trackedAssets = state.trackedAssets && typeof state.trackedAssets === "object" ? state.trackedAssets : {};
  state.recentEvents = state.recentEvents && typeof state.recentEvents === "object" ? state.recentEvents : {};
  state.pendingChanges = Array.isArray(state.pendingChanges)
    ? state.pendingChanges.filter(change => (
      change?.type !== "event" || Boolean(EVENT_LABELS[String(change?.topic0 || "").toLowerCase()])
    ))
    : [];
  // Drop only queued Portal revocation notifications from the previous version.
  // Keep the decoded event and deduplication record for local inspection.
  state.pendingChanges = state.pendingChanges.filter(change => {
    if (change.type !== 'event' || change.address !== VAULT_PORTAL_ADDRESS
      || change.permission?.kind !== 'grantRevoked') return true;
    const record = state.recentEvents[change.eventKey];
    if (record) { record.notified = false; record.suppressed = 'grant-revoked-notification-disabled'; }
    return false;
  });
  return state;
}

export function loadContractIntegrityState(path) {
  if (!existsSync(path)) return createContractIntegrityState();
  if (statSync(path).size > 8 * 1024 * 1024) throw new Error("合约完整性状态文件超过 8MB");
  try {
    return migrateContractIntegrityState(readSnapshot(path, { maxBytes: 8 * 1024 * 1024 }));
  } catch (error) {
    throw new Error(`合约完整性状态文件解析失败：${error.message}`);
  }
}

export function saveContractIntegrityState(path, state) {
  state.schemaVersion = CONTRACT_INTEGRITY_SCHEMA_VERSION;
  pruneRecentEvents(state);
  writeIntegritySnapshot(path, state);
}

function addCatalogEntry(state, value, patch = {}) {
  const address = normalizeAddress(value);
  if (!address) return false;
  const previous = state.catalog[address] || {};
  const incomingVerified = patch.verified === true || VERIFIED_CATALOG_SOURCES.has(String(patch.source || ""));
  const preserveVerified = previous.source === "builtin" || (isVerifiedCatalogEntry(previous) && !incomingVerified);
  state.catalog[address] = {
    address,
    label: preserveVerified ? previous.label : patch.label || previous.label || "Flap 关联合约",
    kind: preserveVerified ? previous.kind : patch.kind || previous.kind || "dependency",
    proxy: preserveVerified ? previous.proxy : patch.proxy ?? previous.proxy ?? false,
    source: preserveVerified ? previous.source : patch.source || previous.source || "discovered",
    verified: preserveVerified ? true : incomingVerified,
    hintedKind: preserveVerified ? previous.hintedKind : patch.hintedKind || previous.hintedKind || "",
    evidenceSource: preserveVerified ? previous.evidenceSource : patch.evidenceSource || previous.evidenceSource || "",
  };
  return !previous.address;
}

export function syncContractIntegrityCatalog(state, { vaultFactories = {}, contractHints = [], factoryAssets = {} } = {}) {
  let changed = false;
  for (const factory of Object.values(vaultFactories || {})) {
    const address = factory?.factory || factory?.address;
    changed = addCatalogEntry(state, address, {
      label: `Vault Factory 候选 ${factory?.name || ""}`.trim(),
      kind: "frontendHint",
      hintedKind: "vaultFactory",
      source: "frontend-hint",
      evidenceSource: "frontend-vault-types",
    }) || changed;
  }
  for (const hint of contractHints || []) {
    const kind = String(hint?.kind || "dependency");
    changed = addCatalogEntry(state, hint?.address, {
      label: hint?.label || `Flap ${kind} 候选`,
      kind: "frontendHint",
      hintedKind: kind,
      source: "frontend-hint",
      evidenceSource: hint?.source || "frontend",
    }) || changed;
  }
  for (const [address, asset] of Object.entries(factoryAssets || {})) {
    const normalized = normalizeAddress(address);
    if (!normalized) continue;
    state.trackedAssets[normalized] = { ...(state.trackedAssets[normalized] || {}), address: normalized, label: asset?.symbol || asset?.name || normalized, source: "factory-pool", lastSeenAt: nowIso() };
  }
  return changed;
}

function changeId(change) {
  return hashText(JSON.stringify([change.type, change.address, change.field, change.previous, change.current, change.txHash, change.logIndex, change.blockHash]));
}

function appendChange(state, change) {
  const item = { detectedAt: nowIso(), ...change };
  item.id ||= changeId(item);
  if (!state.pendingChanges.some(existing => existing.id === item.id)) state.pendingChanges.push(item);
  return item;
}

function compareField(state, changes, address, field, previous, current, type = "state") {
  if (previous === undefined || previous === null) return;
  if (JSON.stringify(previous) === JSON.stringify(current)) return;
  changes.push(appendChange(state, { type, address, field, previous, current }));
}

function catalogGetterList(entry) {
  return GETTERS[entry.kind] || [];
}

async function runBatch(rpcBatch, calls, size = 80, beforeBatch = null) {
  const results = [];
  for (let index = 0; index < calls.length; index += size) {
    if (beforeBatch) await beforeBatch();
    const chunk = calls.slice(index, index + size);
    try {
      results.push(...await rpcBatch(chunk));
    } catch (error) {
      // 某些代理升级后会移除可选 view；单个 getter 回滚不应让整轮完整性扫描失败。
      if (!/execution reverted/i.test(String(error?.message || ""))) throw error;
      for (const call of chunk) {
        try {
          const value = await rpcBatch([call]);
          results.push(value?.[0] ?? null);
        } catch (singleError) {
          if (!/execution reverted/i.test(String(singleError?.message || ""))) throw singleError;
          results.push(null);
        }
      }
    }
  }
  return results;
}

// Only a structured, explicit revert can defer a never-successful optional getter.
// Hints expire in memory on restart, target change, observed event or full audit.
export const OPTIONAL_REVERT = Symbol('optional getter reverted');
const unavailableViews = new WeakMap();
function viewHints(state) {
  if (!unavailableViews.has(state)) unavailableViews.set(state, new Map());
  return unavailableViews.get(state);
}
function recordViewResult(state, item, height, raw, now) {
  const contract = state.contracts[item.address], hints = viewHints(state);
  if (raw !== OPTIONAL_REVERT || !contract?.codeHash || contract.getters?.[item.field]) {
    hints.get(item.address)?.delete(item.field);
    return;
  }
  if (!hints.has(item.address)) hints.set(item.address, new Map());
  const views = hints.get(item.address), old = views.get(item.field);
  const repeated = old?.hash === contract.codeHash && height > old.height;
  views.set(item.field, { hash: contract.codeHash, height, until: repeated ? now + 300_000 : 0 });
}

export async function runContractIntegrityStateScan({
  state,
  rpcCall,
  rpcBatch,
  extended = false,
  forceCodeAudit = false,
  trackedAssetLimit = 20,
  suppressFactoryImplementationChange = false,
  excludeCore = false,
  codeOnly = false,
  beforeBatch = null,
  now = Date.now,
} = {}) {
  const changes = [];
  if (state.pendingChanges.length >= 2000) throw new Error("合约通知积压达到上限，等待投递后恢复扫描");
  const [chainIdHex, latestHex] = await Promise.all([rpcCall("eth_chainId", []), rpcCall("eth_blockNumber", [])]);
  const chainId = hexToNumber(chainIdHex);
  if (chainId !== BSC_CHAIN_ID) throw new Error(`Flap 合约完整性 RPC chainId 错误：${chainId}`);
  const scanBlock = hexToNumber(latestHex);
  if (!Number.isSafeInteger(scanBlock) || scanBlock < 1) throw Error('合约核验高度无效');
  state.latestBlock = Math.max(state.latestBlock || 0, scanBlock);
  const blockTag = numberToHex(scanBlock);
  // A long audit can outlive a live node's historical state. Pin all fields
  // of one target together, including across batch boundaries. Core checks
  // keep a single height. Never relabel a result with a later chain head.
  // Only checkpoint already applied target groups. Never retain raw RPC data
  // across cycles or reuse a partially read asset. Expiry forces a fresh sweep.
  const lane = codeOnly ? 'code' : 'extended';
  const resumable = beforeBatch && excludeCore && (extended || codeOnly);
  const progress = resumable ? (state.scanResume ||= {}) : {};
  const ttl = codeOnly ? state.codeAuditIntervalMs || 600_000 : state.extendedIntervalMs || 120_000;
  if (!progress[lane] || now() - progress[lane].at >= ttl) progress[lane] = { at: now(), fields: {}, code: {}, assets: {} };
  const done = progress[lane];
  let partialError;
  let pinned = scanBlock, sampledAt = now(), retriesLeft = 2, splits = 4;
  const failed = Symbol('unverified');
  async function isolatedRead(batch) {
    try {
      const rows = await runBatch(rpcBatch, batch);
      if (rows.length !== batch.length) throw Error('合约核验批次返回不完整');
      return rows;
    } catch (error) {
      if (!resumable || error.rpcBudget || /429|403|限流|预算|超时|timeout|无可用|header not found/i.test(error.message)) throw error;
      if (batch.length > 1 && splits > 0) {
        splits--;
        const mid = Math.ceil(batch.length / 2);
        return [...await isolatedRead(batch.slice(0, mid)), ...await isolatedRead(batch.slice(mid))];
      }
      partialError ||= error;
      return batch.map(() => failed);
    }
  }
  async function scanBatch(calls, keys) {
    if (!beforeBatch) return { values: await runBatch(rpcBatch, calls), heights: calls.map(() => scanBlock) };
    const values = [], heights = [], pins = new Map();
    for (let start = 0; start < calls.length; start += 8) {
      await beforeBatch();
      if (now() - sampledAt >= 3000) {
        const head = hexToNumber(await rpcCall('eth_blockNumber', []));
        if (!Number.isSafeInteger(head) || head < 1) throw Error('扩展核验高度无效');
        pinned = Math.max(pinned, head);
        sampledAt = now();
      }
      const batch = calls.slice(start, start + 8).map((call, offset) => {
        const key = keys[start + offset];
        if (!pins.has(key)) pins.set(key, pinned);
        const height = pins.get(key);
        heights.push(height);
        return { ...call, params: [...call.params.slice(0, -1), numberToHex(height)] };
      });
      let results;
      try { results = await isolatedRead(batch); }
      catch (error) {
        // Allow the provider to catch up to this exact pin. Do not replay preceding batches.
        if (!retriesLeft || !/header not found|预算暂满/i.test(error.message)) throw error;
        retriesLeft--;
        await new Promise(resolve => setTimeout(resolve, 450));
        await beforeBatch();
        results = await isolatedRead(batch);
      }
      if (results.length !== batch.length) throw Error('合约核验批次返回不完整');
      values.push(...results);
    }
    return { values, heights };
  }
  const entries = codeOnly ? [] : Object.values(state.catalog).filter(entry => entry.kind !== 'roleEvents' && (
    excludeCore ? !["factory", "swapRegistry", "vaultPortal"].includes(entry.kind)
      : extended || (isVerifiedCatalogEntry(entry) && ["factory", "swapRegistry", "vaultPortal"].includes(entry.kind))
  ));

  const refreshCode = new Set();
  // A hint with no code and three confirmed zero slots only needs a deployment
  // probe. An incomplete answer or new bytecode falls through to all checks.
  const blank = entries.filter(entry => {
    const record = state.contracts[entry.address];
    return beforeBatch && extended && entry.kind === 'frontendHint' && entry.proxy
      && !isVerifiedCatalogEntry(entry) && record?.codeBytes === 0
      && ['implementation', 'admin', 'beacon'].every(k => record.slots?.[k] === '');
  }).map(e => e.address);
  const noCode = new Set();
  if (blank.length) {
    const { values } = await scanBatch(blank.map(address => ({ method: 'eth_getCode', params: [address, blockTag] })), blank);
    blank.forEach((address, i) => (values[i] === '0x' ? noCode : refreshCode).add(address));
  }
  const stateCalls = [];
  for (const entry of entries) {
    if (done.fields[entry.address]) continue;
    if (entry.kind === 'ownerSafe') {
      for (const [field, slot] of [['guard', '0x4a204f620c8c5ccdca3fd54d003badd85ba500436a431f0cbda4f558c93c34c8'],
        ['fallbackHandler', '0x6c9a6c4a39284e37ed1cf53d337577d14212a4870fb976a4366c693b939918d5']]) {
        stateCalls.push({ address: entry.address, field, type: 'getter', valueType: 'address',
          call: { method: 'eth_getStorageAt', params: [entry.address, slot, blockTag] } });
      }
    }
    if (entry.proxy && !noCode.has(entry.address)) {
      for (const [field, slot] of [["implementation", EIP1967_IMPLEMENTATION_SLOT], ["admin", EIP1967_ADMIN_SLOT], ["beacon", EIP1967_BEACON_SLOT]]) {
        stateCalls.push({ address: entry.address, field, type: "slot", call: { method: "eth_getStorageAt", params: [entry.address, slot, blockTag] } });
      }
    }
    for (const [field, selector, valueType, derivedKind] of catalogGetterList(entry)) {
      const current = state.contracts[entry.address];
      const hint = viewHints(state).get(entry.address)?.get(field);
      if (beforeBatch && extended && entry.kind === 'vaultFactory' && !entry.proxy
          && hint && hint.until > now() && hint.hash === current?.codeHash && !current.getters?.[field]) continue;
      stateCalls.push({ address: entry.address, field, type: "getter", valueType, derivedKind, call: { method: "eth_call", params: [{ to: entry.address, data: selector }, blockTag] } });
    }
  }
  const { values: stateResults, heights: stateBlocks } = await scanBatch(stateCalls.map(item => item.call), stateCalls.map(item => item.address));
  const newDerived = [];
  const invalid = new Set();
  for (const [i, item] of stateCalls.entries()) {
    const raw = stateResults[i];
    if (raw === failed || (beforeBatch && item.type === 'slot' && (typeof raw !== 'string' || !/^0x[0-9a-f]{64}$/i.test(raw)))) {
      invalid.add(item.address);
      partialError ||= Error('代理存储槽核验结果不完整');
    }
  }
  for (let index = 0; index < stateCalls.length; index++) {
    const scanBlock = stateBlocks[index];
    const item = stateCalls[index];
    const raw = stateResults[index];
    if (invalid.has(item.address)) continue;
    if (state.catalog[item.address]?.kind === 'vaultFactory' && item.type === 'getter') {
      recordViewResult(state, item, scanBlock, raw, now());
    }
    if (raw === OPTIONAL_REVERT || raw == null) continue;
    const contract = state.contracts[item.address] || (state.contracts[item.address] = { address: item.address, getters: {}, slots: {} });
    if ((contract.lastStateBlock || 0) > scanBlock) continue;
    if (item.type === "slot") {
      const current = addressFromWord(raw);
      const handledByFactoryMonitor = suppressFactoryImplementationChange
        && item.address === FLAP_CORE_CONTRACTS.factory
        && item.field === "implementation";
      if (!handledByFactoryMonitor) compareField(state, changes, item.address, item.field, contract.slots[item.field], current, "proxy-slot");
      contract.slots[item.field] = current;
      if (current) newDerived.push({ address: current, kind: item.field === "admin" ? "proxy-admin" : item.field, label: `${state.catalog[item.address]?.label || item.address} ${item.field}` });
    } else {
      if ((contract.getters[item.field]?.observedBlock || 0) > scanBlock) continue;
      const decoded = decodeContractValue(raw, item.valueType);
      const comparable = Array.isArray(decoded) ? decoded.join(",") : decoded;
      compareField(state, changes, item.address, item.field, contract.getters[item.field]?.value, comparable, "getter");
      contract.getters[item.field] = { value: comparable, rawHash: hashText(raw), updatedAt: nowIso() };
      if (item.valueType === "address[]" && !['owners', 'modulesFirst100'].includes(item.field)) {
        for (const address of decoded) {
          state.trackedAssets[address] = { ...(state.trackedAssets[address] || {}), address, label: address, source: `${state.catalog[item.address]?.label || item.address}:${item.field}`, lastSeenAt: nowIso() };
        }
      } else if (item.derivedKind && normalizeAddress(decoded)) {
        newDerived.push({ address: decoded, kind: item.derivedKind, label: `${state.catalog[item.address]?.label || item.address} ${item.field}` });
      }
    }
    contract.lastStateBlock = scanBlock;
  }
  for (const derived of newDerived) addCatalogEntry(state, derived.address, { ...derived, source: "onchain-getter", verified: true });

  for (const item of stateCalls) if (!invalid.has(item.address)) done.fields[item.address] = true;
  const codeTargets = refreshCode;
  for (const entry of Object.values(state.catalog)) {
    if (entry.kind === 'roleEvents') continue;
    if (forceCodeAudit || !state.contracts[entry.address]?.codeHash || (extended && ['owner', 'ownerSafe', 'ownerManager'].includes(entry.kind))) codeTargets.add(entry.address);
  }
  for (const derived of newDerived) {
    const address = normalizeAddress(derived.address);
    if (address && !state.contracts[address]?.codeHash) codeTargets.add(address);
  }
  const codeAddresses = [...codeTargets].filter(a => a && !done.code[a]);
  const { values: codes, heights: codeBlocks } = await scanBatch(codeAddresses.map(address => ({ method: "eth_getCode", params: [address, blockTag] })), codeAddresses);
  const codeComplete = codes.length === codeAddresses.length && codes.every(code => typeof code === 'string' && /^0x(?:[0-9a-f]{2})*$/i.test(code));
  if (codeOnly && !codeComplete) {
    partialError ||= Error('代码核验结果不完整');
  }
  for (let index = 0; index < codeAddresses.length; index++) {
    const scanBlock = codeBlocks[index];
    const address = codeAddresses[index];
    if (typeof codes[index] !== 'string' || !/^0x(?:[0-9a-f]{2})*$/i.test(codes[index])) {
      if (resumable) partialError ||= Error('代码核验结果不完整');
      continue;
    }
    const code = String(codes[index]);
    const contract = state.contracts[address] || (state.contracts[address] = { address, getters: {}, slots: {} });
    if ((contract.lastCodeBlock || 0) > scanBlock) continue;
    const codeHash = hashText(code.toLowerCase());
    if (OWNER_CATALOG[address]) {
      const delegation = /^0xef0100[a-f0-9]{40}$/i.test(code) ? '0x' + code.slice(8).toLowerCase() : '';
      compareField(state, changes, address, 'EIP-7702 委托目标', contract.delegation, delegation, 'delegation');
      contract.delegation = delegation;
      if (delegation) addCatalogEntry(state, delegation, { kind: 'owner-delegate', label: 'Owner EIP-7702 委托实现（不代表官方）', source: 'onchain-getter', verified: true });
    }
    const selectors = code === "0x" ? [] : extractBytecodeSelectors(code);
    compareField(state, changes, address, "codeHash", contract.codeHash, codeHash, "code-hash");
    if (Array.isArray(contract.selectors) && contract.selectors.length > 0 && JSON.stringify(contract.selectors) !== JSON.stringify(selectors)) {
      const previousSet = new Set(contract.selectors);
      const currentSet = new Set(selectors);
      changes.push(appendChange(state, {
        type: "selectors",
        address,
        field: "functionSelectors",
        previous: contract.selectors,
        current: selectors,
        added: selectors.filter(value => !previousSet.has(value)),
        removed: contract.selectors.filter(value => !currentSet.has(value)),
      }));
    }
    if (codeOnly || contract.codeHash !== codeHash) viewHints(state).delete(address);
    contract.codeHash = codeHash;
    contract.codeBytes = Math.max(0, (code.length - 2) / 2);
    contract.selectors = selectors;
    contract.lastCodeBlock = scanBlock;
    done.code[address] = true;
  }

  if (extended) {
    const addresses = Object.keys(state.trackedAssets).sort();
    const start = addresses.length > 0 ? state.trackedAssetCursor % addresses.length : 0;
    const selected = [...addresses.slice(start), ...addresses.slice(0, start)].slice(0, trackedAssetLimit);
    const checks = [];
    for (const address of selected) {
      if (done.assets[address]) continue;
      checks.push(
        { address, field: "spammerBlocked", call: { method: "eth_call", params: [{ to: FLAP_CORE_CONTRACTS.factory, data: encodeAddressCall("0xb87224d0", address) }, blockTag] }, type: "bool" },
        { address, field: "swapBlacklisted", call: { method: "eth_call", params: [{ to: FLAP_CORE_CONTRACTS.swapRegistry, data: encodeAddressCall("0xfe575a87", address) }, blockTag] }, type: "bool" },
        { address, field: "trustStatus", call: { method: "eth_call", params: [{ to: FLAP_CORE_CONTRACTS.swapRegistry, data: encodeAddressCall("0x278f3b7a", address) }, blockTag] }, type: "uint" },
        { address, field: "allowedQuoteToken", call: { method: "eth_call", params: [{ to: FLAP_CORE_CONTRACTS.swapRegistry, data: encodeAddressCall("0x235fec98", address) }, blockTag] }, type: "bool" },
      );
    }
    const { values: checkResults, heights: checkBlocks } = await scanBatch(checks.map(item => item.call), checks.map(item => item.address));
    const incomplete = new Set();
    for (const [i, item] of checks.entries()) {
      if (beforeBatch && (typeof checkResults[i] !== 'string' || !/^0x[0-9a-f]{64}$/i.test(checkResults[i]))) {
        incomplete.add(item.address);
        partialError ||= Error('跟踪资产核验结果不完整，保留轮转位置');
      }
    }
    for (let index = 0; index < checks.length; index++) {
      if (incomplete.has(checks[index].address)) continue;
      if (checkResults[index] == null) continue;
      const scanBlock = checkBlocks[index];
      const item = checks[index];
      const asset = state.trackedAssets[item.address];
      if ((asset.lastCheckedBlock || 0) > scanBlock) continue;
      const current = decodeContractValue(checkResults[index], item.type);
      compareField(state, changes, item.address, item.field, asset[item.field], current, "tracked-state");
      asset[item.field] = current;
      asset.lastCheckedAt = nowIso();
      asset.lastCheckedBlock = scanBlock;
    }
    for (const address of selected) if (!incomplete.has(address)) done.assets[address] = true;
    if (partialError) throw partialError;
    state.trackedAssetCursor = addresses.length > 0 ? (start + selected.length) % addresses.length : 0;
    state.lastExtendedScanAt = nowIso();
  }
  if (partialError) throw partialError;
  delete progress[lane];
  if (!excludeCore) state.lastCoreScanAt = nowIso();
  if (forceCodeAudit && codeComplete) state.lastCodeAuditAt = nowIso();
  if (!state.scanHealth) state.lastError = "";
  return { changed: changes.length > 0, changes, state };
}

function eventKey(logEntry) {
  const hash = String(logEntry?.blockHash || "").toLowerCase();
  return `${String(logEntry?.transactionHash || "").toLowerCase()}:${hexToNumber(logEntry?.logIndex)}${hash ? `:${hash}` : ""}`;
}

// Prune once at the snapshot boundary, never between insertion and notification.
// Keep keys still needed by an outstanding scan even if they are old on-chain.
const dirtyEvents = new WeakSet();
function pruneRecentEvents(state) {
  if (!dirtyEvents.has(state)) return;
  dirtyEvents.delete(state);
  const keys = Object.keys(state.recentEvents);
  if (keys.length <= 5000) return;
  const protectedKeys = new Set(state.pendingChanges.map(c => c.eventKey));
  for (const job of Object.values(state.auditEdits || {})) protectedKeys.add(job.change.eventKey);
  const gaps = state.realtimeGaps || [];
  const live = state.httpRealtimeLastBlock;
  const candidates = keys.filter(key => {
    const row = state.recentEvents[key], n = row.blockNumber;
    if (protectedKeys.has(key)) return false;
    if (!row.notified && !row.coveredBy && !row.removed) return true;
    return !(live && n >= live - 5) && !(n > state.httpEventLastBlock && n <= state.eventHistoryEndBlock)
      && !gaps.some(g => n >= g.from && n <= g.to);
  });
  // Old snapshots used descending block order. Evict by first observation so
  // the newly recovered end of a historical range also has a dedup window.
  candidates.sort((a,b) => (state.recentEvents[a].seenAt || '').localeCompare(state.recentEvents[b].seenAt || ''));
  for (const key of candidates.slice(0, keys.length - 5000)) delete state.recentEvents[key];
}

const FACTORY_ACTIVITY = '0x6434d4c5761c75c8903ccdb50bb92b717249873aa776b96f0cef107926cd4f6b';
export function skipFactoryActivity(state, entry) {
  if (entry.removed || entry.topics?.[0]?.toLowerCase() !== FACTORY_ACTIVITY) return false;
  const address = normalizeAddress(entry.address);
  if (state.catalog[address]?.kind !== 'vaultFactory') return false;
  viewHints(state).delete(address);
  return true;
}

export function ingestContractIntegrityEvent(state, logEntry, source = "wss", { suppressFactoryUpgrade = false } = {}) {
  if (skipFactoryActivity(state, logEntry)) return { processed: false, unknown: true, change: null };
  if (state.pendingChanges.length >= 2000) throw new Error("合约通知积压达到上限，保留游标等待重试");
  const address = normalizeAddress(logEntry?.address);
  if (!address || !state.catalog[address]) return { processed: false, change: null };
  // Newly covered Portal starts at the first observed head. WSS and history
  // must obey the same boundary; persisted activation survives restarts.
  if (address === DIRECT_LAUNCH_PORTAL && (!DIRECT_PORTAL_ROLE_TOPICS.has(String(logEntry.topics?.[0] || '').toLowerCase())
    || hexToNumber(logEntry.blockNumber) < (state.directPortalRoleActivationBlock ?? Infinity))) {
    return { processed: false, change: null };
  }
  const key = eventKey(logEntry);
  if (logEntry.removed || !state.recentEvents[key]) viewHints(state).delete(address);
  if (logEntry.removed) {
    const record = state.recentEvents[key];
    if (record?.removed) return { processed: false, duplicate: true, change: null };
    state.recentEvents[key] = { ...record, removed: true, blockNumber: hexToNumber(logEntry.blockNumber) };
    state.pendingChanges = state.pendingChanges.filter(change => change.eventKey !== key);
    for (const change of state.pendingChanges) if (change.grants) change.grants = change.grants.filter(grant => grant.eventKey !== key);
    if (state.auditEdits) delete state.auditEdits[key];
    dirtyEvents.add(state);
    return { processed: true, change: record?.notified ? appendChange(state, { type: "reorg", address,
      field: "链重组：原事件已撤销", eventKey: key, blockHash: logEntry.blockHash,
      txHash: logEntry.transactionHash, logIndex: hexToNumber(logEntry.logIndex), blockNumber: hexToNumber(logEntry.blockNumber) }) : null };
  }
  if (!key || state.recentEvents[key]) return { processed: false, duplicate: true, change: null };
  const legacy = state.recentEvents[`${String(logEntry.transactionHash || "").toLowerCase()}:${hexToNumber(logEntry.logIndex)}`];
  if (logEntry.blockHash && legacy && !legacy.removed && legacy.blockNumber === hexToNumber(logEntry.blockNumber)) return { processed: false, duplicate: true, change: null };
  const topic0 = String(logEntry?.topics?.[0] || "").toLowerCase();
  const blockNumber = hexToNumber(logEntry?.blockNumber);
  state.recentEvents[key] = { address, topic0, blockNumber, blockHash: logEntry.blockHash,
    txHash: String(logEntry.transactionHash || '').toLowerCase(), logIndex: hexToNumber(logEntry.logIndex), source, seenAt: nowIso() };
  dirtyEvents.add(state);

  // Factory implementation changes are already delivered by the dedicated 1s pool monitor.
  if (suppressFactoryUpgrade && address === FLAP_CORE_CONTRACTS.factory && topic0 === UPGRADED_TOPIC) {
    return { processed: true, suppressed: true, change: null };
  }
  if (topic0 === VAULT_FACTORY_REGISTERED_TOPIC) {
    const discovered = addressFromDataWord(logEntry?.data, 0);
    if (discovered) addCatalogEntry(state, discovered, { label: "Portal 注册 Vault Factory", kind: "vaultFactory", source: "vault-portal-event", verified: true });
    return { processed: true, suppressed: true, change: null };
  }
  if (IGNORED_OPERATIONAL_TOPICS.has(topic0)) return { processed: true, suppressed: true, change: null };
  if ([GRANT_REVOKED, GRANT_USED].includes(topic0) && address !== VAULT_PORTAL_ADDRESS) {
    return { processed: true, suppressed: true, change: null };
  }
  const label = EVENT_LABELS[topic0];
  if (!label) return { processed: true, suppressed: true, unknown: true, change: null };
  const permission = decodePortalPermissionEvent(logEntry);
  if (permission?.kind === 'grantRevoked') {
    Object.assign(state.recentEvents[key], { permission, notified: false,
      suppressed: 'grant-revoked-notification-disabled' });
    return { processed: true, suppressed: true, change: null };
  }
  const change = appendChange(state, {
    type: "event",
    address,
    field: label,
    current: topic0,
    topic0,
    blockNumber,
    blockHash: logEntry.blockHash,
    eventKey: key,
    observedAt: logEntry.observedAt || state.recentEvents[key].seenAt,
    txHash: String(logEntry?.transactionHash || "").toLowerCase(),
    logIndex: hexToNumber(logEntry?.logIndex),
    audit: decodeAuditSubject(logEntry),
    permission,
    eventTime: logEntry?.blockTimestamp ? new Date(hexToNumber(logEntry.blockTimestamp) * 1000).toISOString() : '',
    source,
  });
  state.recentEvents[key].notified = true;
  state.recentEvents[key].permission = change.permission;
  if (address === VAULT_PORTAL_ADDRESS && change.permission?.kind === 'roleAdmin'
    && change.permission.role === GRANT_REVOKER_ROLE) {
    const contract = state.contracts[address] ||= { address, getters: {}, slots: {} };
    const field = '审计撤销角色的管理权限';
    if ((contract.getters[field]?.observedBlock || 0) <= blockNumber && (contract.lastStateBlock || 0) <= blockNumber) {
      contract.getters[field] = { value: change.permission.newAdmin, observedBlock: blockNumber, updatedAt: nowIso() };
    }
  }
  // EVM usually emits GrantUsed before AuditReportSubmitted. Also tolerate reverse
  // arrival from concurrent HTTP/WSS feeds, without correlating across forks.
  coalesceAuditGrantChanges(state);
  return { processed: true, change };
}

export function coalesceAuditGrantChanges(state) {
  const pending = state.pendingChanges || [];
  const covered = new Set();
  for (const grant of pending.filter(c => c.permission?.kind === 'grantUsed')) {
    const sameTransaction = c => c.address === grant.address && c.txHash === grant.txHash
      && c.blockHash && c.blockHash === grant.blockHash;
    const nextGrant = Object.values(state.recentEvents || {}).filter(c => sameTransaction(c)
      && c.topic0 === GRANT_USED && !c.removed && c.logIndex > grant.logIndex)
      .reduce((min, c) => Math.min(min, c.logIndex), Infinity);
    const followsGrant = c => sameTransaction(c) && c.logIndex > grant.logIndex && c.logIndex < nextGrant;
    const audit = pending.filter(c => c.audit?.token && followsGrant(c)).sort((a, b) => a.logIndex - b.logIndex)[0];
    const deliveredAudit = !audit && Object.entries(state.recentEvents || {}).find(([, record]) =>
      record.topic0 === VAULT_AUDIT_TOPIC && followsGrant(record) && record.notified && !record.removed);
    if (!audit && !deliveredAudit) continue;
    if (audit) {
      audit.grants ||= [];
      if (!audit.grants.some(g => g.eventKey === grant.eventKey)) audit.grants.push({ ...grant.permission, eventKey: grant.eventKey });
    }
    covered.add(grant.id);
    const record = state.recentEvents?.[grant.eventKey];
    if (record) { record.notified = false; record.coveredBy = audit?.eventKey || deliveredAudit[0]; }
  }
  state.pendingChanges = pending.filter(c => !covered.has(c.id));
}

// Only the informational GrantUsed waits briefly for its companion log. Other
// events, including reports and revocations, are never delayed by this window.
export function readyContractIntegrityChanges(state, now = Date.now()) {
  coalesceAuditGrantChanges(state);
  return state.pendingChanges.filter(c => c.permission?.kind !== 'grantUsed'
    || now - Date.parse(c.detectedAt || '') >= 1500 || !Number.isFinite(Date.parse(c.detectedAt || '')));
}

export async function scanContractIntegrityEvents({ state, rpcCall, latestBlock = 0, maxBlocks = 2_000, realtime = false, suppressFactoryUpgrade = false, commit = operation => operation() } = {}) {
  const head = latestBlock || hexToNumber(await rpcCall('eth_blockNumber', []));
  if (head > 0) state.directPortalRoleActivationBlock ??= head;
  const cursorKey = realtime ? "httpRealtimeLastBlock" : "httpEventLastBlock";
  if (realtime) recoverLiveCursor(state, {head, cursorKey});
  else activateHistoryGap(state, state, 'httpEventLastBlock', 'eventHistoryEndBlock');
  const latest = Math.min(head, realtime ? Infinity : state.eventHistoryEndBlock ?? Infinity);
  if (!state[cursorKey]) {
    if (!realtime) {
      state[cursorKey] = latest;
      return { changed: false, changes: [], initialized: true, latest };
    }
    state[cursorKey] = Math.max(0, latest - 20);
    state.eventHistoryEndBlock ??= state[cursorKey];
  }
  if (state[cursorKey] >= latest) return { changed: false, changes: [], latest };
  const fromBlock = Math.max(0, state[cursorKey] + 1 - (realtime ? 5 : 0));
  const toBlock = Math.min(latest, state[cursorKey] + Math.max(1, maxBlocks));
  const otherAddresses = contractIntegritySubscriptionAddresses(state);
  const filters = [
    { address: contractIntegrityFactoryAddresses(), topics: [CONTRACT_INTEGRITY_FACTORY_EVENT_TOPICS], fromBlock: numberToHex(fromBlock), toBlock: numberToHex(toBlock) },
  ];
  if (otherAddresses.length > 0) filters.push({ address: otherAddresses, fromBlock: numberToHex(fromBlock), toBlock: numberToHex(toBlock) });
  const results = await Promise.all(filters.map(filter => rpcCall("eth_getLogs", [filter])));
  const observedAt = nowIso();
  const logs = results.flat().filter(entry => !skipFactoryActivity(state, entry))
    .sort((left, right) => hexToNumber(left.blockNumber) - hexToNumber(right.blockNumber) || hexToNumber(left.logIndex) - hexToNumber(right.logIndex));
  return commit(() => {
    const changes = [];
    for (const entry of logs) {
      const result = ingestContractIntegrityEvent(state, { ...entry, observedAt }, "http-backfill", { suppressFactoryUpgrade });
      if (result.change) changes.push(result.change);
    }
    state[cursorKey] = toBlock;
    dirtyEvents.add(state);
    return { changed: changes.length > 0, changes, latest, fromBlock, toBlock };
  });
}

export function contractIntegritySubscriptionAddresses(state, { includeFactory = false } = {}) {
  return Object.values(state.catalog || {})
    .filter(entry => isVerifiedCatalogEntry(entry)
      && ((includeFactory && entry.kind === "factory") || FULL_LOG_MONITOR_KINDS.has(entry.kind)))
    .map(entry => entry.address)
    .filter(Boolean)
    .sort();
}

export function acknowledgeContractIntegrityChanges(state, ids = []) {
  const set = new Set(ids);
  state.pendingChanges = state.pendingChanges.filter(change => !set.has(change.id));
}

function shortValue(value) {
  return (Array.isArray(value) ? value.join(", ") : String(value ?? ""))
    .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;") || "(空)";
}

export function buildContractIntegrityContent(changes = [], state = {}) {
  const lines = [`🔧 合约变更 ${changes.length} 项`];
  for (const change of changes) {
    const contract = state.catalog?.[change.address];
    const label = contract?.label || change.address || "未知合约";
    // Feishu folds indented list continuations into one paragraph. Use
    // independent sections and unindented paragraphs for every change.
    lines.push(`## ${shortValue(label).replace(/[\r\n]+/g, ' ')}`,
      `合约：[${change.address}](https://bscscan.com/address/${change.address})`);
    const launchUrl = contract?.kind === "vaultFactory" || contract?.hintedKind === "vaultFactory"
      ? buildVaultFactoryLaunchUrl(change.address) : "";
    if (launchUrl) lines.push(`🏦 金库链接：[打开金库](${launchUrl})`);
    if (change.type === "event") {
      lines.push(`### 🟠 ${change.field}`);
      lines.push(...permissionEventLines(change.permission, change.address));
      if (change.permission?.kind === 'grantUsed') lines.push('⚠️ 尚未关联到同笔审计报告事件，请结合交易核验。');
      for (const grant of change.grants || []) lines.push('🔏 同笔交易的签名授权', ...permissionEventLines(grant, change.address));
      const audit = change.audit;
      if (audit) {
        const link = (address, name, baseUrl = 'https://bscscan.com/address/') => `[${shortValue(name || `${address.slice(0, 6)}…${address.slice(-4)}`).replace(/[\[\]\\`*_]/g, '\\$&')}](${baseUrl}${address})`;
        if (audit.token) lines.push(`🪙 关联代币：${link(audit.token, audit.name, 'https://gmgn.ai/bsc/token/')}`);
        if (audit.vault) lines.push(`🏦 金库${audit.mappingAt === 'current' ? '（当前映射）' : ''}：${link(audit.vault)}`);
        if (audit.factory) lines.push(`工厂：${link(audit.factory)}｜[创建入口](${buildVaultFactoryLaunchUrl(audit.factory)})`);
        if (audit.token) {
          const description = audit.description
            ? shortValue(audit.description).replace(/[\[\]\\`*_]/g, '\\$&') : audit.vault ? '未填写' : '待核验';
          const official = audit.isOfficial === true ? "<font color='green'>🟢 是</font>"
            : audit.isOfficial === false ? '⚪ 否（未标记为官方）' : '待核验';
          lines.push(`官方标记：${official}`, '### 📝 Portal 登记描述', description);
        }
        if (audit.token && !audit.vault) lines.push(`金库关联：${audit.lookupFailed ? '暂未核验' : '待核验'}`);
        lines.push('### 🔎 链上记录', "<font color='orange'>审计报告已提交，不代表审计通过</font>");
      }
      if (change.txHash) lines.push(`[交易](https://bscscan.com/tx/${change.txHash})｜区块 ${change.blockNumber || '未知'}`);
      else if (change.blockNumber) lines.push(`区块 ${change.blockNumber}`);
      if (change.eventTime) lines.push(`🕒 区块时间：${change.eventTime}`);
      else if (change.detectedAt) lines.push(`发现时间：${change.detectedAt}`);
    } else if (change.type === "reorg") {
      lines.push("🔴 链重组：原事件已撤销", `撤销区块：${change.blockNumber}`,
        `[原交易](https://bscscan.com/tx/${change.txHash})`, "该分叉事件不再作为有效变更；重新入块后会另行提醒。");
    } else if (change.type === "selectors") {
      if (change.added?.length) lines.push(`新增函数选择器: ${change.added.join(", ")}`);
      if (change.removed?.length) lines.push(`移除函数选择器: ${change.removed.join(", ")}`);
    } else {
      const display = value => change.field === '审计撤销角色的管理权限' ? portalRoleName(value, change.address) : value;
      lines.push(`### ⚙️ ${change.field}`, `<font color='red'>− ${shortValue(display(change.previous))}</font>`, `<font color='green'>+ ${shortValue(display(change.current))}</font>`);
    }
  }
  return annotateOwners(lines.join("\n\n"));
}

export const __testables = {
  EVENT_LABELS,
  FULL_LOG_MONITOR_KINDS,
  GETTERS,
  IGNORED_OPERATIONAL_TOPICS,
  VAULT_FACTORY_REGISTERED_TOPIC,
  addressFromWord,
  encodeAddressCall,
  hashText,
  normalizeAddress,
  isVerifiedCatalogEntry,
  runBatch,
};
