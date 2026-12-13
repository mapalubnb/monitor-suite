import { createTransactionalOutbox } from '../shared/transactional-outbox.mjs';

export function createPageDelivery({ snapshot, save, saveQueue, deliver, onError }) {
  let flight;
  const store = createTransactionalOutbox({
    initial: { _notificationOutbox: snapshot.pageOutbox || [] },
    persist: ({ _notificationOutbox: pageOutbox }) => {
      saveQueue(pageOutbox);
      snapshot.pageOutbox = pageOutbox;
    },
    deliver, onError,
  });
  function publish(records, updates, factoryPatch = {}) {
    if (!records.length && !updates.length && !Object.keys(factoryPatch).length) return;
    const pages = { ...snapshot.pages };
    for (const { key, features } of updates) pages[key] = features;
    store.publishBatch(records, ({ _notificationOutbox: pageOutbox }) => {
      const next = { ...snapshot, ...factoryPatch, pages, pageOutbox };
      save(next);
      Object.assign(snapshot, next);
    });
  }
  function wake() {
    if (!snapshot.pageOutbox?.length) return;
    if (flight) { void store.drain(); return; }
    flight = store.drain().catch(onError).finally(() => { flight = null; });
  }
  return { publish, wake, stop: () => flight, size: () => snapshot.pageOutbox?.length || 0 };
}
