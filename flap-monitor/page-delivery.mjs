import { createTransactionalOutbox } from '../shared/transactional-outbox.mjs';

export function createPageDelivery({
  snapshot,
  save,
  saveQueue,
  saveViews,
  deliver,
  onError,
  write = () => {},
}) {
  let flight;
  const store = createTransactionalOutbox({
    initial: { _notificationOutbox: snapshot.pageOutbox || [] },
    persist: ({ _notificationOutbox: pageOutbox }) => {
      saveQueue(pageOutbox);
      snapshot.pageOutbox = pageOutbox;
    },
    priority: (record) =>
      record.card?.priority ?? (record.kind === 'factory' || record.kind === 'vault' ? 0 : 1),
    deliver: async (payload, options) => {
      const sendingAt = Date.now();
      const id = await deliver(payload, options);
      if (id && payload.timing) {
        const { observedAt, enqueuedAt } = payload.timing;
        const ack = Date.now();
        const stages = {
          入队: enqueuedAt - observedAt,
          排队及重试: sendingAt - enqueuedAt,
          飞书投递: ack - sendingAt,
        };
        const slowest = Object.keys(stages).sort((a, b) => stages[b] - stages[a])[0];
        write(
          '[页面送达] ' +
            options.deliveryId +
            ' ' +
            payload.card.template +
            ' 采集至飞书确认 ' +
            (ack - observedAt) +
            'ms ' +
            JSON.stringify(stages) +
            (ack - observedAt > 5000 ? '，超过5秒，主要耗时 ' + slowest : ''),
        );
      }
      return id;
    },
    onError,
  });
  function timed(records) {
    return records.map((r) => (r.timing ? { ...r, timing: { ...r.timing, enqueuedAt: Date.now() } } : r));
  }
  function logTimes(before) {
    for (const { id, payload } of snapshot.pageOutbox.slice(before)) {
      const t = payload.timing;
      if (t)
        write(
          '[页面耗时] ' +
            id +
            ' ' +
            JSON.stringify(t) +
            ' 入队提交完成 ' +
            Date.now() +
            (Date.now() - t.observedAt > 5000 ? '，超过5秒，检查采集、资源或解析耗时' : ''),
        );
    }
  }
  function publishViews(records, pageViews, extra = {}) {
    const before = snapshot.pageOutbox?.length || 0;
    store.publishBatch(timed(records), ({ _notificationOutbox: pageOutbox }) => {
      const patch = { ...extra, ...(pageViews ? { pageViews } : {}), pageOutbox };
      if (saveViews) saveViews(patch);
      else save({ ...snapshot, ...patch });
      Object.assign(snapshot, patch);
    });
    logTimes(before);
  }
  function publish(records, updates, factoryPatch = {}) {
    if (!records.length && !updates.length && !Object.keys(factoryPatch).length) return;
    const pages = { ...snapshot.pages };
    for (const { key, features } of updates) pages[key] = features;
    const before = snapshot.pageOutbox?.length || 0;
    store.publishBatch(timed(records), ({ _notificationOutbox: pageOutbox }) => {
      const next = { ...snapshot, ...factoryPatch, pages, pageOutbox };
      save(next);
      Object.assign(snapshot, next);
    });
    logTimes(before);
  }
  function wake() {
    if (!snapshot.pageOutbox?.length) return;
    if (flight) {
      void store.drain();
      return;
    }
    flight = store
      .drain()
      .catch(onError)
      .finally(() => {
        flight = null;
      });
  }
  return { publish, publishViews, wake, stop: () => flight, size: () => snapshot.pageOutbox?.length || 0 };
}
