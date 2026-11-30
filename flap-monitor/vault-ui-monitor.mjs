import { createHash } from 'node:crypto';
import { selectorOf } from './safe-ai-call-codec.mjs';
import { formatBeijingTime } from '../shared/display-format.cjs';
import { boundedJson } from './safe-ai-sources.mjs';

// Verified IVaultPortal ABI. Scope: None, Token, Vault, Factory.
export const ARTIFACT_BINDING_TOPIC = '0x5f01322812cbbfd1a080fa5e48e6180ea8ffd95281862aab6605ebe3e4e27060';
export const VAULT_TOKEN_TOPIC = '0x1a9fe01bcb4855c926d7757a81014e36cae596a0e3047d297d2cf88ca298a77d';
export const VAULT_UI_TOPICS = [ARTIFACT_BINDING_TOPIC, VAULT_TOKEN_TOPIC];
const lower = v => String(v || '').toLowerCase();
const hash = v => /^0x[0-9a-f]{64}$/.test(v);
const address = v => /^0x0{24}[0-9a-f]{40}$/.test(v) && !/^0x0+$/.test(v);
const hex = n => '0x' + n.toString(16);
const word = v => v.replace(/^0x/, '').padStart(64, '0');
const order = (a, b) => a.blockNumber - b.blockNumber || a.logIndex - b.logIndex;
const clean = s => String(s || '').replace(/[\[\]<>*_`\r\n]/g, ' ').trim();
const digest = v => createHash('sha256').update(v).digest('hex');
const flights = new WeakMap();

// Optional verified deployment metadata avoids requiring archive state merely
// to find a log-search boundary. A miss is cached and falls back to RPC.
export async function fetchVaultFactoryDeployment(factory) {
  try {
    const d = await boundedJson(`https://sourcify.dev/server/v2/contract/56/${factory}?fields=deployment`, { maxBytes: 100_000, timeoutMs: 6000 });
    const block = Number(d.deployment?.blockNumber);
    if (String(d.chainId) !== '56' || lower(d.address) !== factory || !['match', 'exact_match'].includes(d.runtimeMatch)
      || !Number.isSafeInteger(block) || block <= 0 || !hash(lower(d.deployment?.transactionHash))) return null;
    return { block, transactionHash: lower(d.deployment.transactionHash), source: 'sourcify' };
  } catch { return null; }
}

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
  if (topics[0] === VAULT_TOKEN_TOPIC) {
    if (!topics.slice(1).every(address) || lower(log.data) !== '0x') throw Error('金库代币事件格式无效');
    return { ...e, kind: 'token', token: '0x' + topics[1].slice(-40), vault: '0x' + topics[2].slice(-40), factory: '0x' + topics[3].slice(-40) };
  }
  if (!hash(topics[1]) || !address(topics[2]) || !address(topics[3])) throw Error('UI 绑定主题无效');
  const scope = uint(topics[1].slice(2)), w = words(log.data), action = uint(w[0]), enabled = uint(w[1]);
  if (scope < 1 || scope > 3 || action < 1 || action > 4 || enabled > 1 || uint(w[2]) !== 128 || w.length < 5) throw Error('UI 绑定参数无效');
  return { ...e, kind: 'binding', scope, factory: '0x' + topics[2].slice(-40), action,
    enabled: enabled === 1 && action !== 4, artifactId: stringAt(log.data, 128), manifestHash: '0x' + w[3] };
}

function change(state, persist, fn) {
  const before = structuredClone(state);
  try { fn(); persist(); }
  catch (error) { for (const k of Object.keys(state)) delete state[k]; Object.assign(state, before); throw error; }
}
export function initializeVaultUi(state, head, persist = () => {}) {
  if (state.activationBlock != null) return;
  change(state, persist, () => Object.assign(state, { activationBlock: head, lastBlock: head, latestBlock: head,
    events: {}, histories: {}, metadata: {}, notices: {}, ranges: [], enabled: true }));
}
function remember(state, e) {
  const old = state.events[e.key];
  if (old) { if (e.removed) old.revoked = true; return; }
  state.events[e.key] = { ...e, revoked: e.removed };
  if (e.kind === 'binding' && !state.histories[e.factory]) state.histories[e.factory] = {
    cutoff: e.blockNumber, low: 0, high: e.blockNumber, phase: 'verify', nextAt: 0,
  };
}
// Only complete HTTP ranges can advance delivery: this preserves first-three
// ordering across WSS races, reconnect gaps and same-block batches.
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
      // Retain post-activation creations until a delayed binding/gap is reconciled.
      if (e.kind === 'binding' && e.scope !== 3) continue;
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
    // Unrelated creations are only needed while an earlier scan gap is open.
    for (const [key, e] of Object.entries(state.events)) if (e.kind === 'token' && !state.histories[e.factory]
      && e.blockNumber <= state.lastBlock - 128) delete state.events[key];
  });
}
export function removeVaultUiLog(state, log, { portal, persist = () => {} } = {}) {
  if (!log.removed || state.activationBlock == null) return;
  const e = decodeVaultUiLog(log, portal);
  if (!e || e.blockNumber <= state.activationBlock || e.kind === 'binding' && e.scope !== 3) return;
  change(state, persist, () => remember(state, e));
}

function activeEvents(state) { return Object.values(state.events || {}).filter(e => !e.revoked && (e.historical || e.blockNumber <= state.lastBlock)).sort(order); }
function plans(state) {
  const result = [], current = {}, counts = {}, seenTokens = new Set();
  for (const e of activeEvents(state)) {
    if (e.kind === 'binding') { current[e.factory] = e; result.push({ key: e.key, event: e, binding: e }); }
    else if (!e.historical && current[e.factory]?.enabled && !seenTokens.has(e.token)) {
      seenTokens.add(e.token);
      const ordinal = counts[e.factory] = (counts[e.factory] || 0) + 1;
      if (ordinal <= 3) result.push({ key: e.key, event: e, binding: current[e.factory], ordinal });
    }
  }
  return result;
}
function priorTokens(state, binding) {
  const seen = new Set();
  return activeEvents(state).filter(e => e.kind === 'token' && e.factory === binding.factory && order(e, binding) < 0)
    .reverse().filter(e => { if (seen.has(e.token)) return false; seen.add(e.token); return true; });
}
const selected = list => list.length <= 10 ? list : list.slice(0, 3);
const metadataKey = (e, binding) => `${e.token}:${binding.key}`;
function tokenText(state, e, binding) {
  const m = state.metadata?.[metadataKey(e, binding)] || {};
  const ui = m.scope === 3 && m.target === binding.factory ? (m.artifactId === binding.artifactId && m.manifestHash === binding.manifestHash
    ? '核验时解析：本次工厂 UI' : '核验时解析：工厂 UI 已变更，与本次绑定不同')
    : m.scope === 1 || m.scope === 2 ? '核验时解析：代币／金库专属 UI 覆盖工厂 UI'
      : m.scope === 0 ? '核验时无启用的 UI' : '有效 UI 解析中';
  return `${clean(m.name) || '名称同步中'}${m.symbol ? `（${clean(m.symbol)}）` : ''}\n${e.token}\n金库：${e.vault}\n${ui}${m.checkedAt ? ` · ${formatBeijingTime(new Date(m.checkedAt))}` : ''}\n`
    + `[Binance Web3](https://app.binance.com/uni-qr/web3-token-details?tokenCA=${e.token}&binanceChainId=56&chain=bsc) | [Debot](https://debot.ai/token/bsc/${e.token}) | [GMGN](https://gmgn.ai/bsc/token/${e.token}) | [TaxInfo](https://flap.sh/bnb/${e.token}/taxinfo)`;
}
export function buildVaultUiCard(state, plan, revoked = false) {
  const { event: e, binding: b, ordinal } = plan;
  const list = priorTokens(state, b), shown = selected(list), history = state.histories?.[b.factory];
  const lines = [revoked ? '🔴 链重组：原事件已撤销／不再符合前三个提醒条件' : b.enabled ? '✅ UI 已启用' : b.action === 4 ? '🗑 UI 绑定已清除' : '⏸ UI 已停用',
    `🏭 金库工厂\n${b.factory}`, `🆔 Artifact ID\n${clean(b.artifactId) || '无'}`];
  if (ordinal) lines.push(`📦 绑定后新代币 · 第 ${ordinal}/3 个`, tokenText(state, e, b));
  else {
    lines.push(`📦 绑定前代币 · 已查到 ${list.length} 个${history?.complete ? '' : '（历史补查中，非完整数量）'}`);
    lines.push('从新到旧 · 10 个以内全部展示，超过仅列最近 3 个');
    for (const [i, token] of shown.entries()) lines.push(`${i + 1}. ${tokenText(state, token, b)}`);
    if (history?.error || history?.archiveError) lines.push('历史查询暂时受限，恢复后补充原卡。');
    lines.push('🔔 每个工厂自监控首次捕获启用绑定后，启用期间创建的前 3 个代币逐个提醒；更新 UI 不重置名额。');
  }
  lines.push('UI 绑定不代表工厂已开放创建；有效 UI 按代币、金库、工厂顺序解析。', `[查看链上交易](https://bscscan.com/tx/${e.txHash})`);
  return { title: ordinal ? 'Flap 金库工厂 · UI 绑定后新代币' : 'Flap 金库工厂 · UI 绑定更新', content: lines.join('\n\n'), template: revoked ? 'red' : b.enabled ? 'green' : 'orange' };
}

function singleFlight(state, lane, run) {
  let lanes = flights.get(state); if (!lanes) flights.set(state, lanes = {});
  if (lanes[lane]) return lanes[lane];
  lanes[lane] = Promise.resolve().then(run).finally(() => { delete lanes[lane]; });
  return lanes[lane];
}
export function drainVaultUi(state, { persist = () => {}, send, patch, now = Date.now, onError = () => {} } = {}) {
  return singleFlight(state, 'delivery', async () => {
    if (state.activationBlock == null || state.enabled === false) return;
    const desired = new Map(plans(state).map(p => [p.key, p]));
    for (const [key, n] of Object.entries(state.notices)) if (!desired.has(key) && n.messageId) desired.set(key, { ...n.plan, revoked: true });
    let processed = 0;
    for (const [key, plan] of desired) {
      let n = state.notices[key];
      if (n?.nextAt > now()) continue;
      const card = buildVaultUiCard(state, plan, plan.revoked), version = digest(JSON.stringify(card));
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

// One bounded history step per existing registry cycle. All reads use the
// existing history RPC budget; errors back off without holding the live scan.
export function enrichVaultUi(state, { rpc, portal, persist = () => {}, now = Date.now, onError = () => {}, fetchDeployment } = {}) {
  return singleFlight(state, 'enrich', async () => {
    if (state.activationBlock == null || state.enabled === false) return;
    const jobs = Object.entries(state.histories).filter(([, h]) => !h.complete && !(h.nextAt > now()))
      .sort((a, b) => (a[1].lastStep || 0) - (b[1].lastStep || 0));
    // Alternate metadata and history so a large factory cannot starve names/UI.
    const todo = plans(state).flatMap(p => p.ordinal ? [[p.event, p.binding]] : selected(priorTokens(state, p.binding)).map(e => [e, p.binding]))
      .find(([e, b]) => { const m = state.metadata[metadataKey(e, b)]; return !m || m.error && !(m.nextAt > now()); });
    if (todo && (!jobs.length || state.enrichTurn === 'metadata')) {
      const [e, b] = todo, key = metadataKey(e, b);
      const partial = {};
      try {
        const read = (to, data) => rpc('eth_call', [{ to, data }, 'latest']);
        const text = data => data.length === 66 ? Buffer.from(data.slice(2), 'hex').toString('utf8').replace(/\0+$/, '') : stringAt(data, uint(words(data)[0]));
        const results = await Promise.allSettled([read(e.token, '0x06fdde03'), read(e.token, '0x95d89b41'),
          read(portal, selectorOf('resolveArtifact(address,address,address)') + [e.token, e.vault, e.factory].map(word).join(''))]);
        const errors = [];
        for (const [i, label] of ['name', 'symbol'].entries()) {
          try { if (results[i].status !== 'fulfilled') throw results[i].reason; partial[label] = text(results[i].value); }
          catch (error) { errors.push(`${label}: ${error.message}`); }
        }
        if (results[2].status !== 'fulfilled') throw results[2].reason;
        const data = results[2].value;
        const w = words(data), scope = uint(w[1]), tupleOffset = uint(w[0]), start = tupleOffset / 32;
        if (tupleOffset !== 96 || w.length < start + 5 || scope > 3 || !/^0{24}[a-f\d]{40}$/i.test(w[2])
          || ![0, 1].includes(uint(w[start])) || ![0, 1].includes(uint(w[start + 1])) || uint(w[start + 2]) !== 128
          || scope !== 0 && (uint(w[start]) !== 1 || uint(w[start + 1]) !== 1)) throw Error('resolveArtifact 响应无效');
        const artifactId = stringAt(data, tupleOffset + 128), manifestHash = '0x' + w[start + 3].toLowerCase();
        Object.assign(partial, { scope, artifactId, manifestHash, target: '0x' + w[2].slice(-40).toLowerCase(), checkedAt: now() });
        if (errors.length) throw Error(errors.join('；'));
        change(state, persist, () => { state.metadata[key] = partial; state.enrichTurn = 'history'; });
      } catch (error) {
        if (state.metadata[key]?.error !== error.message) onError(error);
        change(state, persist, () => { state.metadata[key] = { ...state.metadata[key], ...partial, error: error.message, nextAt: now() + 300_000 }; state.enrichTurn = 'history'; });
      }
      return;
    }
    if (!jobs.length) return;
    const [factory, original] = jobs[0], h = { ...original };
    try {
      let found = [];
      if (!h.deploymentChecked && fetchDeployment) {
        const deployment = await fetchDeployment(factory);
        h.deploymentChecked = true;
        if (deployment && deployment.block <= h.cutoff) { h.deployment = deployment; h.phase = 'logs'; h.cursor = deployment.block - 1; }
      } else if (h.phase === 'recent') {
        const start = Math.max(h.recentFloor, h.recentCursor - 2999);
        const logs = await rpc('eth_getLogs', [{ address: portal, topics: [VAULT_TOKEN_TOPIC, null, null, '0x' + word(factory)], fromBlock: hex(start), toBlock: hex(h.recentCursor) }]);
        if (!Array.isArray(logs) || logs.length >= 10000) throw Error('工厂近期日志不完整');
        found = logs.map(log => decodeVaultUiLog(log, portal));
        if (found.some(e => !e || e.kind !== 'token' || e.factory !== factory || e.removed || e.blockNumber < start || e.blockNumber > h.recentCursor)) throw Error('工厂近期日志范围不一致');
        h.recentCursor = start - 1;
        if (h.recentCursor < h.recentFloor) { h.phase = 'verify'; h.nextAt = now() + 3_600_000; }
      } else if (h.phase === 'verify') {
        if ((await rpc('eth_getCode', [factory, hex(h.cutoff)])) === '0x') throw Error('绑定区块未取得工厂代码');
        h.phase = 'birth';
      } else if (h.phase === 'birth' && h.low < h.high) {
        const mid = Math.floor((h.low + h.high) / 2), code = await rpc('eth_getCode', [factory, hex(mid)]);
        if (!/^0x(?:[a-f\d]{2})*$/i.test(code || '')) throw Error('工厂历史代码响应无效');
        if (code === '0x') h.low = mid + 1; else h.high = mid;
      } else {
        if (h.phase === 'birth') { h.phase = 'logs'; h.cursor = h.low - 1; }
        const end = Math.min(h.cutoff, h.cursor + 3000);
        const logs = await rpc('eth_getLogs', [{ address: portal, topics: [VAULT_TOKEN_TOPIC, null, null, '0x' + word(factory)], fromBlock: hex(h.cursor + 1), toBlock: hex(end) }]);
        if (!Array.isArray(logs) || logs.length >= 10000) throw Error('工厂历史日志不完整');
        found = logs.map(log => decodeVaultUiLog(log, portal));
        if (found.some(e => !e || e.kind !== 'token' || e.factory !== factory || e.removed || e.blockNumber <= h.cursor || e.blockNumber > end)) throw Error('工厂历史日志范围不一致');
        h.cursor = end; h.complete = end === h.cutoff;
      }
      h.error = ''; h.lastStep = now();
      if (!(h.nextAt > now())) h.nextAt = 0;
      if (h.complete) h.archiveError = '';
      change(state, persist, () => {
        state.histories[factory] = h; state.enrichTurn = 'metadata';
        for (const e of found) remember(state, { ...e, historical: e.blockNumber <= state.activationBlock });
      });
    } catch (error) {
      if (state.histories[factory]?.error !== error.message) onError(error);
      change(state, persist, () => {
        const history = state.histories[factory];
        Object.assign(history, { error: error.message, nextAt: now() + 60_000, lastStep: now() });
        if (h.phase === 'verify' || h.phase === 'birth') {
          history.archiveError = error.message;
          history.recentCursor ??= h.cutoff;
          history.recentFloor ??= Math.max(0, h.cutoff - 200_000);
          if (history.recentCursor >= history.recentFloor) { history.phase = 'recent'; history.nextAt = 0; }
          else history.nextAt = now() + 3_600_000;
        }
        state.enrichTurn = 'metadata';
      });
    }
  });
}

export function auditVaultUi(state, { rpc, persist = () => {}, now = Date.now, onError = () => {} } = {}) {
  return singleFlight(state, 'audit', async () => {
    if (state.activationBlock == null || state.enabled === false) return;
    const e = Object.values(state.events).find(e => state.histories[e.factory] && !e.revoked && !e.settled && !(e.auditNextAt > now()));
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
  const histories = Object.values(state.histories || {}), notices = Object.values(state.notices || {});
  return { enabled: state.enabled === true, activationBlock: state.activationBlock, lastBlock: state.lastBlock,
    lag: Math.max(0, (state.latestBlock || 0) - (state.lastBlock || 0)), factories: histories.length,
    historyPending: histories.filter(h => !h.complete).length, lastScanAt: state.lastScanAt,
    pending: plans(state).filter(p => !state.notices?.[p.key]?.messageId).length + notices.filter(n => n.messageId && n.error).length,
    error: state.auditError || notices.find(n => n.error)?.error || histories.find(h => h.error || h.archiveError)?.error
      || histories.find(h => h.archiveError)?.archiveError || Object.values(state.metadata || {}).find(m => m.error)?.error || '' };
}
