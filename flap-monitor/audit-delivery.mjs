import { withDeadline } from '../shared/request-deadline.mjs';
import { formatBeijingTime } from '../shared/display-format.cjs';
import { buildContractIntegrityContent } from './contract-integrity-monitor.mjs';

export function auditTiming(change, stage, started, now = Date.now()) {
  const time = value => value ? formatBeijingTime(value) : '未知';
  const since = value => value ? Math.max(0, now - Date.parse(value)) + 'ms' : '未知';
  return `[Flap 审计] ${change.txHash}#${change.logIndex} ${stage} 区块 ${time(change.eventTime)}`
    + ` 观测 ${time(change.observedAt)} 入队 ${time(change.detectedAt)} 请求 ${time(started)}`
    + ` 完成 ${time(now)} 上链至完成 ${since(change.eventTime)} 入队至完成 ${since(change.detectedAt)}`;
}

// Called in the same synchronous snapshot commit as removal of the send item.
export function queueAuditEdit(state, change, messageId, title) {
  if (!change.audit?.token || state.recentEvents?.[change.eventKey]?.removed) return;
  const key = change.eventKey || change.id;
  state.auditEdits ||= {};
  state.auditEdits[key] ||= { change, messageId, title, attempts: 0, nextAt: 0 };
  return key;
}

export async function editAudit(state, key, { resolve, patch, save, log, timeout = 20_000 }) {
  const job = state.auditEdits?.[key];
  if (!job) return;
  const { change, title, messageId } = job;
  const valid = () => state.auditEdits[key] === job && !state.recentEvents?.[change.eventKey]?.removed;
  const started = Date.now();
  try {
    let result;
    try {
      [result] = await withDeadline(() => resolve([structuredClone(change)]), timeout, undefined, '审计关联超时');
    } catch {
      result = { ...change, audit: { ...change.audit, lookupFailed: true } };
    }
    if (!valid()) return;
    const failed = !result?.audit?.vault || result.audit.lookupFailed;
    if (!failed || !job.fallbackShown) {
      const content = buildContractIntegrityContent([result || change], state);
      if (content !== buildContractIntegrityContent([change], state)) {
        await patch(messageId, title, content);
        if (failed) job.fallbackShown = true;
      }
    }
    if (failed) throw Error('金库映射未取得');
    if (valid()) delete state.auditEdits[key];
    log(auditTiming(change, '原卡补充确认', started));
  } catch (error) {
    if (!valid()) return;
    job.attempts++;
    job.nextAt = Date.now() + Math.min(1800000, 5000 * 2 ** Math.min(job.attempts - 1, 9));
    log(`[Flap 审计关联] ${key} 第${job.attempts}次失败，稍后补充原卡：${error.message}`);
  } finally {
    save();
  }
}

// The send and edit queues are independent. Unsent items remain in pendingChanges
// until acknowledged; failed work is retried by the regular poll, never a hot loop.
export function createAuditDispatcher(state, { send, edit, canSend, log, spacing = 350 }) {
  const sending = new Set(), editing = new Set(), flights = new Set();
  const retry = new Map();
  let nextSend = 0, timer, stopped = false;
  function run(active, key, task) {
    active.add(key);
    const flight = Promise.resolve().then(task).catch(error => {
      retry.set(key, Date.now() + 5000);
      log(`[Flap 审计] ${key} 任务保留：${error.message}`);
    }).finally(() => {
      active.delete(key);
      flights.delete(flight);
      pump();
    });
    flights.add(flight);
  }
  function pump() {
    if (stopped || !canSend()) return;
    const now = Date.now();
    for (const [key, until] of retry) if (until <= now) retry.delete(key);
    for (const [key, job] of Object.entries(state.auditEdits || {})) {
      if (editing.size >= 2) break;
      if (!editing.has(key) && !retry.has(key) && job.nextAt <= now) run(editing, key, () => edit(key));
    }
    while (sending.size < 3 && !timer) {
      const item = state.pendingChanges.find(c => c.audit && !sending.has(c.id) && !retry.has(c.id));
      if (!item) break;
      if (nextSend > now) {
        timer = setTimeout(() => { timer = null; pump(); }, nextSend - now);
        timer.unref?.();
        break;
      }
      nextSend = now + spacing;
      run(sending, item.id, async () => {
        if (!state.pendingChanges.includes(item)) return;
        if (!(await send(item))?.sent) throw Error('未收到发送确认');
      });
    }
  }
  return { pump, async stop() {
    stopped = true;
    clearTimeout(timer);
    await Promise.allSettled([...flights]);
  } };
}
