import { checkPendingOperation, pendingOperationContent } from './pending-operations.mjs';
import { Worker } from 'node:worker_threads';
import { extractFlapProposalActions, VAULT_PORTAL, DEFAULT_FLAP_ADMIN_SAFES } from './safe-proposal-monitor.mjs';
import { formatBeijingTime } from '../shared/display-format.cjs';
import { buildVaultFactoryLaunchUrl } from './vault-links.mjs';
import { decodeRegistryLog, REGISTRY_TOPIC } from './registry-notifications.mjs';

const hash = value => /^0x[0-9a-f]{64}$/.test(value || '');
const address = value => /^0x[0-9a-f]{40}$/.test(value || '');
export const pendingRegistryKey = (tx, vault) => `${tx}:${vault}`;

// No RPC calls for unrelated transactions. Only complete, bounded calldata is decoded.
export function decodePendingRegistration(tx, safes = DEFAULT_FLAP_ADMIN_SAFES) {
  if (!tx || typeof tx !== 'object' || tx.blockNumber != null || tx.blockHash != null) return [];
  const to = String(tx.to || '').toLowerCase(), from = String(tx.from || '').toLowerCase();
  const txHash = String(tx.hash || '').toLowerCase(), data = String(tx.input || '').toLowerCase();
  const allowed = safes.map(s => s.toLowerCase());
  if (!hash(txHash) || !address(from) || ![VAULT_PORTAL, ...allowed].includes(to)
    || !/^0x(?:[0-9a-f]{2})+$/.test(data) || data.length > 65538) return [];
  try {
    if (tx.chainId != null && BigInt(tx.chainId) !== 56n) return [];
    const nonce = BigInt(tx.nonce).toString(), value = BigInt(tx.value || '0x0').toString();
    if (BigInt(nonce) < 0n || BigInt(value) < 0n) return [];
    if (to !== VAULT_PORTAL && (data.slice(0, 10) !== '0x6a761202' || data.length < 10 + 10 * 64)) return [];
    const actions = extractFlapProposalActions({ to, data, value, operation: 0 }, { includeOperations: true, safeAddresses: allowed });
    return [...new Map(actions.filter(a => a.kind === 'vaultFactory' && a.enabled && !a.extraData)
      .map(a => [a.vaultFactory, { txHash, from, to, nonce, value, data, vault: a.vaultFactory,
        viaSafe: to !== VAULT_PORTAL, official: a.official, riskLevel: a.riskLevel }])).values()].slice(0, 16);
  } catch { return []; }
}

export function ingestPendingRegistration(state, candidates, { now = Date.now(), persist = () => {}, mode = 'live', onObservation = () => {} } = {}) {
  state.pendingRegistrations ||= {};
  state.pendingObservations ||= {};
  let added = 0;
  for (const candidate of candidates) {
    const key = pendingRegistryKey(candidate.txHash, candidate.vault);
    const workerMs = Date.parse(candidate.workerSeenAt);
    const firstSeenAt = new Date(Number.isFinite(workerMs) && workerMs <= now ? workerMs : now).toISOString();
    const event = Object.values(state.notifications || {}).find(r => r.txHash === candidate.txHash && r.vault === candidate.vault && !r.revoked);
    const reason = state.pendingRegistrations[key] ? 'duplicate'
      : event ? 'chain-observed-before-main'
      : !candidate.operationPreview && state.knownVaults?.[candidate.vault] ? 'known-factory'
      : Object.values(state.pendingRegistrations).filter(r => Boolean(r.operationPreview) === Boolean(candidate.operationPreview)).length >= (candidate.operationPreview ? 64 : 256) ? 'capacity-limit' : 'accepted';
    const observation = state.pendingObservations[key] ||= { txHash: candidate.txHash, vault: candidate.vault,
      workerSeenAt: firstSeenAt, mainSeenAt: new Date(now).toISOString(), source: candidate.pendingSource || 'unknown',
      workerToMainMs: now - Date.parse(firstSeenAt), reason, observations: 0 };
    observation.observations++; observation.lastSeenAt = new Date(now).toISOString(); observation.lastReason = reason;
    if (event) { observation.logSeenAt = event.firstSeenAt; observation.pendingLeadMs = Date.parse(event.firstSeenAt) - Date.parse(observation.workerSeenAt); }
    if (reason === 'capacity-limit') state.pendingCapacityReachedAt = new Date(now).toISOString();
    onObservation({ ...observation, lastReason: reason });
    if (reason !== 'accepted') continue;
    state.pendingRegistrations[key] = { ...candidate, key, mode, firstSeenAt, mainSeenAt: new Date(now).toISOString(),
      status: 'checking', nextCheckAt: 0, nextAttemptAt: 0 };
    added++;
  }
  const observations = Object.entries(state.pendingObservations).sort(([, a], [, b]) => Date.parse(b.lastSeenAt) - Date.parse(a.lastSeenAt));
  state.pendingObservations = Object.fromEntries(observations.slice(0, 1000));
  if (candidates.length) persist();
  return added;
}

export function observePendingReplacement(state, tx, persist = () => {}) {
  if (!hash(tx?.hash) || !address(tx?.from)) return;
  let nonce;
  try { nonce = BigInt(tx.nonce).toString(); } catch { return; }
  let changed = false;
  for (const r of Object.values(state.pendingRegistrations || {})) {
    if (r.from === tx.from && r.nonce === nonce && r.txHash !== tx.hash && r.replacementHash !== tx.hash
      && ['checking', 'pending', 'unverified'].includes(r.status)) { r.replacementHash = tx.hash; changed = true; }
  }
  if (changed) persist();
}

export function pendingRegistryContent(r) {
  if (r.operationPreview) return pendingOperationContent(r);
  const status = { checking: '🟡 发现待执行注册调用，尚未核验', pending: '🟡 模拟通过，等待链上执行', failed: '🔴 交易执行失败',
    replaced: '🟠 已核实同发送账户、同 nonce 的其他交易上链', noRegistration: '🟠 交易已上链，未发现对应的有效注册事件',
    configuration: '🟢 已有工厂的登记／配置操作已执行',
    withdrawn: '🔴 注册日志被区块重组撤回，暂不视为注册成功',
    unverified: '🟠 暂未确认交易结果，继续以链上注册事件为准' }[r.status] || '🟡 注册操作待核验';
  return [status, `🏦 拟登记工厂：[${r.vault}](https://bscscan.com/address/${r.vault})`,
    `[创建入口](${buildVaultFactoryLaunchUrl(r.vault)})`,
    `调用方式：${r.viaSafe ? 'Safe 执行交易' : 'Portal 直接调用'}`,
    '仅为待执行注册／配置线索，不代表新工厂已注册；首次注册以链上核验为准。',
    r.simulatedAt ? `只读模拟通过：${formatBeijingTime(r.simulatedAt)}（不保证最终执行成功）`
      : r.simulationStatus === 'rejected' ? '只读模拟未通过；不等于交易已经上链失败。'
      : r.simulationStatus === 'unavailable' ? '只读模拟暂不可用，等待链上结果。' : '只读模拟：等待核验；尚未验证签名和执行权限。',
    `首次观测：${formatBeijingTime(r.firstSeenAt)}`,
    `[交易](https://bscscan.com/tx/${r.txHash})`,
    r.status === 'replaced' ? `[上链替代交易](https://bscscan.com/tx/${r.replacementHash})` : '',
  ].filter(Boolean).join('\n\n');
}

// One matching transaction per pass; no mempool-wide hash lookups or retry queues.
export async function checkPendingRegistrations(state, { rpc, ingestLog, persist = () => {}, now = Date.now } = {}) {
  const records = Object.values(state.pendingRegistrations || {});
  if (!records.length) return;
  const byTransaction = new Map();
  for (const n of Object.values(state.notifications || {})) {
    const id = pendingRegistryKey(n.txHash, n.vault);
    if (!n.revoked && !byTransaction.has(id)) byTransaction.set(id, n);
  }
  const linked = r => byTransaction.get(pendingRegistryKey(r.txHash, r.vault));
  for (const r of records) {
    const event = linked(r);
    if (event) { r.status = 'registered'; r.logSeenAt = event.firstSeenAt;
      r.pendingLeadMs = Date.parse(event.firstSeenAt) - Date.parse(r.firstSeenAt); delete r.data; }
    if (now() - Date.parse(r.firstSeenAt) > 86_400_000 && r.status !== 'pending' && (!r.operationPreview || r.settled || !r.confirmedBlockHash)
      && (!r.messageId || r.patchedStatus === r.status && r.patchedSimulationStatus === r.simulationStatus
        && (!r.operationPreview || r.patchedDetail === r.confirmedDetail) || r.status === 'registered')) delete state.pendingRegistrations[r.key];
  }
  const r = records.filter(r => state.pendingRegistrations[r.key] === r && (['checking', 'pending', 'unverified'].includes(r.status)
      || r.operationPreview && (r.confirmedBlockHash && !r.settled || r.status === 'withdrawn'))
    && (r.nextCheckAt || 0) <= now() && (r.confirmedBlockHash || now() - Date.parse(r.firstSeenAt) < 1_800_000))
    .sort((a, b) => Number(Boolean(a.operationPreview)) - Number(Boolean(b.operationPreview))
      || (a.nextCheckAt || 0) - (b.nextCheckAt || 0))[0];
  if (!r) { persist(); return; }
  if (r.operationPreview) return checkPendingOperation(r, state, { rpc, now, persist });
  const group = records.filter(x => x.txHash === r.txHash);
  const active = x => ['checking', 'pending', 'unverified'].includes(x.status) && !linked(x);
  const update = patch => { for (const x of group) if (active(x)) Object.assign(x, patch); };
  update({ nextCheckAt: now() + (r.simulatedAt ? 10_000 : 5_000) });
  try {
    if (!r.simulationAttemptedAt && !r.simulatedAt && r.status === 'checking') {
      update({ simulationAttemptedAt: new Date(now()).toISOString() });
      persist();
      const result = await rpc('eth_call', [{ to: r.to, from: r.from, value: '0x' + BigInt(r.value).toString(16), data: r.data }, 'latest']);
      if (r.viaSafe ? !/^0x0{63}1$/.test(result || '') : !/^0x(?:[a-f0-9]{2})*$/i.test(result || '')) throw Error('只读模拟未返回成功结果');
      update({ simulatedAt: new Date(now()).toISOString(), simulationStatus: 'passed', status: 'pending', nextCheckAt: now() + 2000, lastError: '' });
    } else {
      const receipt = await rpc('eth_getTransactionReceipt', [r.txHash]);
      if (receipt) {
        if (!hash(receipt.blockHash) || receipt.transactionHash?.toLowerCase() !== r.txHash) throw Error('回执身份不符');
        const block = await rpc('eth_getBlockByNumber', [receipt.blockNumber, false]);
        if (block?.hash?.toLowerCase() !== receipt.blockHash.toLowerCase()) throw Error('回执所在分叉尚未核实');
        if (Number(receipt.status) === 1) {
          if (!Array.isArray(receipt.logs)) throw Error('回执缺少日志列表');
          const logs = receipt.logs.filter(log => log.transactionHash?.toLowerCase() === r.txHash
            && log.blockHash?.toLowerCase() === receipt.blockHash.toLowerCase() && Number(log.blockNumber) === Number(receipt.blockNumber));
          for (const log of logs) ingestLog(log);
          const registrations = logs.map(log => decodeRegistryLog(log, VAULT_PORTAL))
            .filter(log => log?.topic0 === REGISTRY_TOPIC && log.enabled && !log.removed);
          for (const x of group) if (active(x)) {
            if (!registrations.some(log => log.vault === x.vault)) x.status = 'noRegistration';
            else if (state.knownVaults?.[x.vault]) x.status = 'configuration';
            // Positive confirmation-block settings may intentionally postpone ingestion.
          }
        } else if (Number(receipt.status) === 0) update({ status: 'failed' });
        else throw Error('回执状态无效');
      } else if (r.replacementHash) {
        const replacement = await rpc('eth_getTransactionReceipt', [r.replacementHash]);
        if (replacement?.blockHash && replacement.transactionHash?.toLowerCase() === r.replacementHash) {
          const block = await rpc('eth_getBlockByNumber', [replacement.blockNumber, false]);
          if (block?.hash?.toLowerCase() === replacement.blockHash.toLowerCase()) update({ status: 'replaced' });
        }
      }
      if (now() - Date.parse(r.firstSeenAt) > 60_000) {
        for (const x of group) if (active(x)) x.status = 'unverified';
      }
    }
  } catch (error) {
    update({ lastError: error.message });
    if (!r.simulatedAt && r.status === 'checking') update({ status: 'unverified',
      simulationStatus: /revert|未返回成功|signature/i.test(error.message) ? 'rejected' : 'unavailable' });
    if (now() - Date.parse(r.firstSeenAt) > 60_000) update({ status: 'unverified' });
  }
  persist();
}

export function startPendingRegistryFeed({ urls, safes, operationConfig = {}, tracked = [], onCandidates, onReplacement, onHealth, onError }) {
  let worker, stopped = false, timer, failures = 0;
  const start = () => {
    if (stopped) return;
    worker = new Worker(new URL('./pending-registry-worker.mjs', import.meta.url), {
      workerData: { urls, safes, operationConfig, tracked: typeof tracked === 'function' ? tracked() : tracked },
      execArgv: process.execArgv.filter(arg => !arg.startsWith('--input-type')),
      resourceLimits: { maxOldGenerationSizeMb: 64, maxYoungGenerationSizeMb: 16 } });
    worker.on('message', message => {
      if (stopped) return;
      try {
        if (message.type === 'candidates') onCandidates(message.candidates);
        if (message.type === 'replacement') onReplacement(message.tx);
        if (message.type === 'health') { onHealth(message.health); if (message.health.status === 'subscribed') failures = 0; }
      } catch (error) { onError(error); }
      finally { if (['candidates', 'replacement'].includes(message.type)) worker?.postMessage({ type: 'ack' }); }
    });
    worker.on('error', onError);
    worker.on('exit', code => {
      if (!stopped) { onHealth({ status: 'restarting', updatedAt: new Date().toISOString() }); onError(Error(`pending 接收线程退出：${code}`));
        timer = setTimeout(start, Math.min(60_000, 1000 * 2 ** Math.min(++failures, 6))); timer.unref(); }
    });
  };
  start();
  return { updateOperationConfig: config => { operationConfig = config; worker?.postMessage({ type: 'operationConfig', config }); },
    stop: async () => { stopped = true; clearTimeout(timer); await worker?.terminate(); } };
}
