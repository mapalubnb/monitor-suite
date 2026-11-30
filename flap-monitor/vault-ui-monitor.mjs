import { createHash } from 'node:crypto';

// Verified IVaultPortal ABI. Scope: None, Token, Vault, Factory.
export const ARTIFACT_BINDING_TOPIC = '0x5f01322812cbbfd1a080fa5e48e6180ea8ffd95281862aab6605ebe3e4e27060';
export const VAULT_UI_TOPICS = [ARTIFACT_BINDING_TOPIC];
const lower = v => String(v || '').toLowerCase();
const hash = v => /^0x[0-9a-f]{64}$/.test(v);
const address = v => /^0x0{24}[0-9a-f]{40}$/.test(v) && !/^0x0+$/.test(v);
const hex = n => '0x' + n.toString(16);
const order = (a, b) => a.blockNumber - b.blockNumber || a.logIndex - b.logIndex;
const clean = s => String(s || '').replace(/[\[\]<>*_`\r\n]/g, ' ').trim();
const digest = v => createHash('sha256').update(v).digest('hex');
const flights = new WeakMap();

function words(data) {
  if (!/^0x(?:[a-f\d]{64})+$/i.test(data || '')) throw Error('UI ABI 数据长度无效');
  return data.slice(2).match(/.{64}/g);
}
function uint(w) {
  const n = Number(BigInt('0x' + w));
  if (!Number.isSafeInteger(n)) throw Error('UI ABI 数值越界');
  return n;
}
function stringAt(data, offset) {
  if (offset % 32 || offset < 0 || 2 + offset * 2 + 64 > data.length) throw Error('UI ABI 字符串偏移无效');
  const length = uint(data.slice(2 + offset * 2, 66 + offset * 2));
  const start = 66 + offset * 2;
  if (start + length * 2 > data.length) throw Error('UI ABI 字符串不完整');
  return new TextDecoder('utf-8', { fatal: true }).decode(Buffer.from(data.slice(start, start + length * 2), 'hex'));
}
export function decodeVaultUiLog(log, portal) {
  if (lower(log?.address) !== lower(portal) || !VAULT_UI_TOPICS.includes(lower(log?.topics?.[0]))) return null;
  const topics = log.topics.map(lower), blockNumber = Number(log.blockNumber), logIndex = Number(log.logIndex);
  if (topics.length !== 4 || !hash(lower(log.blockHash)) || !hash(lower(log.transactionHash))
      || log.blockNumber == null || log.logIndex == null || !Number.isSafeInteger(blockNumber) || blockNumber <= 0
      || !Number.isSafeInteger(logIndex) || logIndex < 0) throw Error('UI 事件身份字段无效');
  const e = { blockNumber, logIndex, blockHash: lower(log.blockHash), txHash: lower(log.transactionHash), removed: log.removed === true };
  e.key = `${e.blockHash}:${e.txHash}:${logIndex}`;
  if (!hash(topics[1]) || !address(topics[2]) || !address(topics[3])) throw Error('UI 绑定主题无效');
  const scope = uint(topics[1].slice(2)), w = words(log.data), action = uint(w[0]), enabled = uint(w[1]);
  if (scope < 1 || scope > 3 || action < 1 || action > 4 || enabled > 1 || uint(w[2]) !== 128 || w.length < 5) throw Error('UI 绑定参数无效');
  return { ...e, kind: 'binding', scope, factory: '0x' + topics[2].slice(-40), action,
    enabled: enabled === 1 && action !== 4, artifactId: stringAt(log.data, 128), manifestHash: '0x' + w[3].toLowerCase() };
}

function change(state, persist, fn) {
  const before = structuredClone(state);
  try { fn(); persist(); }
  catch (error) { for (const k of Object.keys(state)) delete state[k]; Object.assign(state, before); throw error; }
}
// Remove retired token work before any delivery or audit, including on restart.
// Binding identities, cursors, pending retries and original message IDs survive.
export function migrateVaultUiState(state, persist = () => {}) {
  if (state.schemaVersion === 2) return;
  change(state, persist, () => {
    state.events = Object.fromEntries(Object.entries(state.events || {}).filter(([, e]) => e.kind === 'binding' && e.scope === 3));
    state.notices = Object.fromEntries(Object.entries(state.notices || {}).filter(([, n]) => n.plan?.event?.kind === 'binding' && n.plan.event.scope === 3));
    for (const n of Object.values(state.notices)) delete n.plan.ordinal;
    for (const key of ['histories', 'metadata', 'enrichTurn']) delete state[key];
    if (!Object.keys(state.events).length) state.auditError = '';
    state.schemaVersion = 2;
  });
}
export function initializeVaultUi(state, head, persist = () => {}) {
  if (state.activationBlock != null) { migrateVaultUiState(state, persist); return; }
  change(state, persist, () => Object.assign(state, { schemaVersion: 2, activationBlock: head, lastBlock: head, latestBlock: head,
    events: {}, notices: {}, ranges: [], enabled: true }));
}
function remember(state, e) {
  const old = state.events[e.key];
  if (old) { if (e.removed) old.revoked = true; return; }
  state.events[e.key] = { ...e, revoked: e.removed };
}
// Only complete HTTP ranges advance delivery; WSS wakes this shared scanner.
export function acceptVaultUiRange(state, logs, from, to, { portal, persist = () => {} } = {}) {
  if (state.activationBlock == null || to <= state.activationBlock) return;
  const decoded = logs.filter(log => !(Number(log.blockNumber) <= state.activationBlock)).map(log => decodeVaultUiLog(log, portal)).filter(Boolean);
  if (decoded.some(e => e.blockNumber < from || e.blockNumber > to || e.removed)) throw Error('UI HTTP 日志范围不一致');
  change(state, persist, () => {
    const keys = new Set(decoded.map(e => e.key));
    for (const e of Object.values(state.events)) {
      if (!e.historical && e.blockNumber >= from && e.blockNumber <= to && !keys.has(e.key)) e.revoked = true;
    }
    for (const e of decoded.sort(order)) {
      if (e.blockNumber <= state.activationBlock) continue;
      if (e.scope !== 3) continue;
      remember(state, e);
    }
    state.ranges.push([Math.max(from, state.activationBlock + 1), to]);
    const merged = [];
    for (const r of state.ranges.sort((a, b) => a[0] - b[0])) {
      if (r[0] > r[1]) continue;
      const last = merged.at(-1);
      if (last && r[0] <= last[1] + 1) last[1] = Math.max(last[1], r[1]); else merged.push([...r]);
    }
    state.ranges = merged;
    for (const [a, b] of merged) if (a <= state.lastBlock + 1) state.lastBlock = Math.max(state.lastBlock, b);
    state.ranges = merged.filter(r => r[1] > state.lastBlock);
    state.latestBlock = Math.max(state.latestBlock, to);
    state.lastScanAt = new Date().toISOString();

  });
}
export function removeVaultUiLog(state, log, { portal, persist = () => {} } = {}) {
  if (!log.removed || state.activationBlock == null) return;
  const e = decodeVaultUiLog(log, portal);
  if (!e || e.blockNumber <= state.activationBlock || e.scope !== 3) return;
  change(state, persist, () => remember(state, e));
}

function plans(state) {
  return Object.values(state.events || {}).filter(e => e.kind === 'binding' && e.scope === 3 && !e.revoked && e.blockNumber <= state.lastBlock)
    .sort(order).map(e => ({ key: e.key, event: e, binding: e }));
}
export function buildVaultUiCard(plan, revoked = false) {
  const e = plan.event;
  const lines = [revoked ? '🔴 链重组：原 UI 绑定事件已撤销' : e.enabled ? '✅ UI 已启用' : e.action === 4 ? '🗑 UI 绑定已清除' : '⏸ UI 已停用',
    `🏭 金库工厂\n${e.factory}`, `🆔 Artifact ID\n${clean(e.artifactId) || '无'}`,
    'UI 绑定不代表工厂已开放创建。', `[查看链上交易](https://bscscan.com/tx/${e.txHash})`];
  return { title: 'Flap 金库工厂 · UI 绑定更新', content: lines.join('\n\n'), template: revoked ? 'red' : e.enabled ? 'green' : 'orange' };
}

function singleFlight(state, lane, run) {
  let lanes = flights.get(state); if (!lanes) flights.set(state, lanes = {});
  if (lanes[lane]) return lanes[lane];
  lanes[lane] = Promise.resolve().then(run).finally(() => { delete lanes[lane]; });
  return lanes[lane];
}
export function drainVaultUi(state, { persist = () => {}, send, patch, now = Date.now, onError = () => {} } = {}) {
  return singleFlight(state, 'delivery', async () => {
    migrateVaultUiState(state, persist);
    if (state.activationBlock == null || state.enabled === false) return;
    const desired = new Map(plans(state).map(p => [p.key, p]));
    for (const [key, n] of Object.entries(state.notices)) if (!desired.has(key) && n.messageId) desired.set(key, { ...n.plan, revoked: true });
    let processed = 0;
    for (const [key, plan] of desired) {
      let n = state.notices[key];
      if (n?.nextAt > now()) continue;
      const card = buildVaultUiCard(plan, plan.revoked), version = digest(JSON.stringify(card));
      if (n?.version === version) continue;
      if (++processed > 3) break;
      if (!n) change(state, persist, () => { state.notices[key] = { plan, deliveryId: `flap-vault-ui:${digest(key)}`, nextAt: 0 }; });
      n = state.notices[key];
      try {
        // Durably save the retry identity before calling Feishu.
        const messageId = n.messageId || await send(card, n.deliveryId);
        if (!messageId) throw Error('UI 卡片未取得 message_id');
        if (n.messageId) await patch(n.messageId, card);
        change(state, persist, () => Object.assign(n, { messageId, version, plan, error: '', nextAt: 0 }));
      } catch (error) {
        if (state.notices[key]?.error !== error.message) onError(error);
        change(state, persist, () => Object.assign(state.notices[key], { error: error.message, nextAt: now() + 30_000 }));
      }
    }
  });
}

export function auditVaultUi(state, { rpc, persist = () => {}, now = Date.now, onError = () => {} } = {}) {
  return singleFlight(state, 'audit', async () => {
    migrateVaultUiState(state, persist);
    if (state.activationBlock == null || state.enabled === false) return;
    const e = Object.values(state.events).find(e => e.kind === 'binding' && e.scope === 3 && !e.revoked && !e.settled && !(e.auditNextAt > now()));
    if (!e) return;
    try {
      const block = await rpc('eth_getBlockByNumber', [hex(e.blockNumber), false]);
      if (!hash(lower(block?.hash))) throw Error('UI 重组核验未取得区块');
      change(state, persist, () => {
        for (const item of Object.values(state.events).filter(v => v.blockNumber === e.blockNumber)) {
          if (item.blockHash !== lower(block.hash)) item.revoked = true;
          else { item.settled = state.latestBlock - item.blockNumber >= 64; item.auditNextAt = now() + 15_000; }
        }
        state.auditError = '';
      });
    } catch (error) {
      if (state.auditError !== error.message) onError(error);
      change(state, persist, () => { e.auditNextAt = now() + 30_000; state.auditError = error.message; });
    }
  });
}
export function vaultUiStatus(state = {}) {
  const active = plans(state), keys = new Set(active.map(p => p.key));
  const notices = Object.entries(state.notices || {}).filter(([k, n]) => n.plan?.event?.kind === 'binding' && (n.messageId || keys.has(k))).map(([, n]) => n);
  return { enabled: state.enabled === true, activationBlock: state.activationBlock, lastBlock: state.lastBlock,
    lag: Math.max(0, (state.latestBlock || 0) - (state.lastBlock || 0)),
    factories: new Set(Object.values(state.events || {}).filter(e => e.kind === 'binding' && !e.revoked).map(e => e.factory)).size,
    lastScanAt: state.lastScanAt,
    pending: active.filter(p => !state.notices?.[p.key]?.messageId).length + notices.filter(n => n.messageId && n.error).length,
    error: state.auditError || notices.find(n => n.error)?.error || '' };
}
