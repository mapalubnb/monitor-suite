import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import { withAbortSignal } from './request-deadline.mjs';

// Each scan sees isolated root fields. Only changed fields are merged at commit;
// snapshot and notifications are persisted by one atomic rename before delivery.
export function createTransactionalOutbox({ initial = {}, persist, deliver, onError = () => {}, priority, immutableFields = new Set() }) {
  let root = initial;
  let draining = false, requestedAgain = false;
  const context = new AsyncLocalStorage();
  const encode = value => JSON.stringify(value);
  const scope = () => {
    const tx = context.getStore();
    // A cancelled invocation must never fall back to the live root, including
    // callbacks which resume after transaction() has already rejected.
    if (tx?.cancelled) throw tx.cancelled;
    return tx?.active ? tx : undefined;
  };
  // Opt-in for JSON indexes whose writer replaces whole records. Frozen
  // children may be shared between revisions, never mutated by stale work.
  const frozen = new WeakSet();
  function immutable(value) {
    if (value && typeof value === 'object' && !frozen.has(value)) {
      for (const child of Array.isArray(value) ? value : Object.values(value)) immutable(child);
      Object.freeze(value);
      frozen.add(value);
    }
    return value;
  }
  function field(key) {
    const tx = scope();
    if (immutableFields.has(key)) {
      const value = immutable(root[key]);
      if (!tx) return value;
      if (!tx.values.has(key)) {
        tx.before.set(key, value);
        tx.values.set(key, value);
      }
      return tx.values.get(key);
    }
    if (!tx) return root[key];
    if (!tx.values.has(key)) {
      tx.before.set(key, encode(root[key]));
      tx.values.set(key, structuredClone(root[key]));
    }
    return tx.values.get(key);
  }
  const state = new Proxy({}, {
    get: (_, key) => field(key),
    set: (_, key, value) => {
      if (immutableFields.has(key)) immutable(value);
      if (scope()) { field(key); scope().values.set(key, value); }
      else root[key] = value;
      return true;
    },
    deleteProperty: (_, key) => {
      if (scope()) { field(key); scope().values.set(key, undefined); }
      else delete root[key];
      return true;
    },
    ownKeys: () => [...new Set([...Object.keys(root), ...(scope()?.values.keys() || [])])],
    getOwnPropertyDescriptor: (_, key) => field(key) === undefined ? undefined : { enumerable: true, configurable: true },
    has: (_, key) => field(key) !== undefined,
  });
  function write(next) { persist(next); root = next; }
  async function transaction(fn, { signal } = {}) {
    if (scope()) return fn();
    signal?.throwIfAborted();
    const tx = { active: true, before: new Map(), values: new Map(), notifications: [], cancelled: null };
    const cancel = () => { tx.cancelled = signal.reason; };
    signal?.addEventListener('abort', cancel, { once: true });
    try {
      const result = await withAbortSignal(() => context.run(tx, fn), signal);
      signal?.throwIfAborted();
      const next = { ...root };
      let dirty = false;
      for (const [key, value] of tx.values) {
        const byReference = immutableFields.has(key);
        const encoded = byReference ? value : encode(value);
        if (encoded === tx.before.get(key)) continue;
        if ((byReference ? root[key] : encode(root[key])) !== tx.before.get(key)) {
          throw new Error(`并发快照字段冲突：${String(key)}，下轮重试`);
        }
        if (value === undefined) delete next[key];
        // Abortable work may retain nested references after returning. Do not
        // publish those references into the live snapshot.
        else next[key] = signal && !byReference ? structuredClone(value) : value;
        dirty = true;
      }
      if (tx.notifications.length) {
        next._notificationOutbox = [...(root._notificationOutbox || []), ...tx.notifications];
        dirty = true;
      }
      if (dirty) write(next);
      return result;
    } finally {
      // Timers/requests created inside a scan inherit AsyncLocalStorage. Release
      // large cloned snapshots even when those async resources outlive the scan.
      tx.active = false;
      signal?.removeEventListener('abort', cancel);
      tx.before.clear();
      tx.values.clear();
      tx.notifications.length = 0;
    }
  }
  function makeEntry(payload) {
    return { id: randomUUID(), payload: JSON.parse(JSON.stringify(payload)), createdAt: Date.now(), attempts: 0, nextAttemptAt: 0, parts: [] };
  }
  // External baselines (Flap pages) can share the same synchronous atomic
  // manifest commit without cloning their full asset store on each scan.
  function publishBatch(payloads, commit = persist) {
    if (scope()) throw Error('不可嵌套提交外部快照');
    const next = { ...root, _notificationOutbox: [...(root._notificationOutbox || []), ...payloads.map(makeEntry)] };
    commit(next);
    root = next;
    if (draining) requestedAgain = true;
  }
  async function enqueue(payload) {
    if (!scope()) return transaction(() => enqueue(payload));
    const entry = makeEntry(payload);
    scope().notifications.push(entry);
    return entry.id;
  }
  async function drain(now = Date.now()) {
    scope();
    if (draining) { requestedAgain = true; return; }
    draining = true;
    try {
      do {
        requestedAgain = false;
        // A failed alert must not starve unrelated newer alerts.
        const batch = [...(root._notificationOutbox || [])];
        if (priority) batch.sort((a, b) => priority(a.payload) - priority(b.payload));
        for (const candidate of batch) {
          // Re-evaluate priorities when another batch arrives during a send.
          if (priority && requestedAgain) break;
          if (candidate.nextAttemptAt > now) continue;
          const update = patch => {
            const entries = (root._notificationOutbox || []).map(entry => entry.id === candidate.id ? { ...entry, ...patch } : entry);
            write({ ...root, _notificationOutbox: entries });
          };
          try {
            const id = await deliver(candidate.payload, {
              deliveryId: candidate.id, sentParts: [...(candidate.parts || [])],
              cardParts: candidate.cardParts,
              onPlan: async cardParts => update({ cardParts: structuredClone(cardParts) }),
              onPartSent: async parts => update({ parts: [...parts] }),
            });
            if (!id) throw new Error('通知未返回 message_id');
            write({ ...root, _notificationOutbox: (root._notificationOutbox || []).filter(entry => entry.id !== candidate.id) });
          } catch (error) {
            const attempts = candidate.attempts + 1;
            update({ attempts, nextAttemptAt: Date.now() + Math.min(300_000, 2_000 * 2 ** Math.min(attempts, 8)), lastError: error.message });
            onError(error);
          }
        }
        now = Date.now();
      } while (requestedAgain);
    } finally { draining = false; }
  }
  return { state, transaction, enqueue, publishBatch, drain, inTransaction: () => !!scope(), flush: () => { if (!scope()) write({ ...root }); }, replace: value => { scope(); root = value; } };
}
