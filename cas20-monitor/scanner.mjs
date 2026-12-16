import { runtimeHealth, sample } from '../shared/runtime-health.mjs';
import { createTransactionalOutbox } from '../shared/transactional-outbox.mjs';
import { FACTORY, FILTER, CREATED, TRANSFER, ZERO, decode, hex, isHash, makeCard,
  quantity, requireValid, sameLog, selector } from './events.mjs';

const OVERLAP = 48;
const PAGE = 500;

function logsIn(from, to, tokens) {
  return logs => {
    requireValid(Array.isArray(logs));
    const events = [];
    for (const log of logs) {
      const event = decode(log, !!tokens);
      if (!event) continue;
      requireValid(event.block >= from && event.block <= to && (!tokens || tokens.includes(event.token)));
      events.push(event);
    }
    return events.sort((a, b) => a.block - b.block || a.index - b.index);
  };
}

export function createScanner({ read, initial = {}, persist, deliver, onError, now = Date.now, startBlock }) {
  if (Object.keys(initial).length) {
    requireValid(initial.chain === 56 && Number.isSafeInteger(initial.start) && initial.start > 0
      && Number.isSafeInteger(initial.liveFrom) && initial.liveFrom >= initial.start
      && Number.isSafeInteger(initial.next) && initial.next >= initial.liveFrom && Array.isArray(initial.gaps)
      && initial.gaps.every(g => Number.isSafeInteger(g.from) && Number.isSafeInteger(g.to)
        && g.from >= initial.start && g.from <= g.to && g.to < initial.liveFrom)
      && initial.recent && initial.watches, 'CAS20 快照异常，保留现场');
  }
  const box = createTransactionalOutbox({ initial, persist, onError, deliver(card, opts) {
    // drain() may have captured an entry just before a reorg removed it.
    if (!state._notificationOutbox.some(entry => entry.id === opts.deliveryId)) return 'cancelled';
    return deliver(card, opts);
  } });
  const { state, transaction, enqueue } = box;
  const head = () => read('eth_blockNumber', [], value => {
    const n = quantity(value);
    requireValid(n >= OVERLAP && n >= (state.next ?? 1) - 1, '节点高度落后');
    requireValid(n !== state.through || now() - state.advancedAt < 30_000, '节点高度停滞');
    return n;
  });
  function header(n, history) {
    return read('eth_getBlockByNumber', [hex(n), false], block => {
      requireValid(quantity(block.number) === n && isHash(block.hash) && quantity(block.timestamp) > 0);
      return { hash: block.hash.toLowerCase(), time: quantity(block.timestamp) * 1000 };
    }, history);
  }
  async function verify(e, history, watch) {
    const found = e.found ?? now();
    // An emitted event is not enough. Require the same log in a successful
    // receipt and a canonical block. Match by logIndex, not by array offset.
    const receipt = await read('eth_getTransactionReceipt', [e.tx], r => {
      requireValid(quantity(r.status) === 1 && r.transactionHash.toLowerCase() === e.tx
        && r.blockHash.toLowerCase() === e.hash && quantity(r.blockNumber) === e.block
        && /^0x[0-9a-f]{40}$/i.test(r.from) && r.logs.some(l => sameLog(e.log, l)));
      return r;
    }, history);
    if (e.topic === CREATED) {
      const data = selector('isCAS20Initialized(address)') + e.token.slice(2).padStart(64, '0');
      const check = value => {
        requireValid(isHash(value) && BigInt(value) <= 1n);
        return BigInt(value) === 1n;
      };
      let initialized;
      try {
        initialized = await read('eth_call', [{ to: FACTORY, data }, hex(e.block)], check, history);
      } catch (err) {
        // Pruned providers can still prove present initialization. The original
        // creation itself must still be proven by its receipt and block hash.
        if (!history) throw err;
        initialized = await read('eth_call', [{ to: FACTORY, data }, 'latest'], check, true);
      }
      requireValid(initialized, '代币尚未初始化');
    }
    const canonical = await header(e.block, history);
    requireValid(canonical.hash === e.hash, '区块已变更');
    const result = makeCard(e, receipt, canonical.time, found, watch);
    if (!history) {
      sample('discovery', found - canonical.time);
      sample(e.source === 'WSS' ? 'discoveryWs' : 'discoveryHttp', found - canonical.time);
      sample('verification', now() - found);
    }
    return result;
  }
  const inFlight = new Map();
  function collect(e, history = false) {
    if (!inFlight.has(e.id)) {
      inFlight.set(e.id, publish(e, history).finally(() => inFlight.delete(e.id)));
    }
    return inFlight.get(e.id);
  }
  async function publish(e, history) {
    if (state.recent[e.id]) return;
    const { card, firstMint } = await verify(e, history);
    await transaction(async () => {
      if (state.recent[e.id]) return;
      if (!history && e.block < state.next - OVERLAP) return;
      const delivery = await enqueue(card);
      state.recent[e.id] = { block: e.block, hash: e.hash, tx: e.tx, token: e.token, delivery, title: card.title };
      if (!history) {
        if (e.admin && (!state.adminChange || state.adminChange.block <= e.block))
          state.adminChange = { block: e.block, admin: e.admin, id: e.id };
        state.lastEvent = { source: e.source, block: e.block, found: e.found, verified: now() };
      }
      if (e.topic === CREATED && !firstMint) {
        state.watches[e.token] = { symbol: e.symbol, decimals: e.decimals, next: e.block, creation: e.id };
      }
    });
  }
  async function hint(log, found = now()) {
    if (!state.next || log?.removed) return;
    const e = decode(log);
    if (e && e.block >= Math.max(state.liveFrom, state.next - OVERLAP)) await collect({ ...e, found, source: 'WSS' });
  }
  async function scan(from, to, history) {
    const filter = { ...FILTER, fromBlock: hex(from), toBlock: hex(to) };
    const events = await read('eth_getLogs', [filter], logsIn(from, to), history);
    const found = now();
    const ids = new Set(events.map(e => e.id));
    let failure;
    // Never retract a notification just because a provider omitted a log.
    for (const [id, prev] of Object.entries(state.recent)) {
      if (prev.block < from || prev.block > to || ids.has(id)) continue;
      try {
        const canonical = await header(prev.block, history);
        requireValid(canonical.hash !== prev.hash, '节点日志暂不完整');
      } catch (error) { failure ??= error; continue; }
      await transaction(async () => {
        if (!state.recent[id]) return;
        delete state.recent[id];
        if (state.adminChange?.id === id) delete state.adminChange;
        if (prev.token && state.watches[prev.token]?.creation === id) delete state.watches[prev.token];
        // Remove unsent originals, including retried messages, in the same commit.
        state._notificationOutbox = (state._notificationOutbox || []).filter(item => item.id !== prev.delivery);
        await enqueue({ title: 'CAS20｜链重组更正', template: 'orange',
          content: '原记录已失效：' + prev.title + '\n[原交易](https://bscscan.com/tx/' + prev.tx + ')｜区块 ' + prev.block });
      });
    }
    for (const e of events) {
      try { await collect({ ...e, found, source: history ? '补查' : 'HTTP' }, history); }
      catch (error) { failure ??= error; }
    }
    // Other valid events can be sent while a receipt is propagating. Do not
    // move the cursor past an unverified event, even on a partial success.
    if (failure) throw failure;
  }
  function prune() {
    for (const [id, e] of Object.entries(state.recent)) {
      if (e.block < state.next - OVERLAP && !state.gaps.some(g => e.block >= g.from && e.block <= g.to)) delete state.recent[id];
    }
  }
  async function live(subscribed) {
    const tip = await head();
    if (!state.next) {
      const first = startBlock ?? tip - OVERLAP + 1;
      requireValid(Number.isSafeInteger(first) && first > 0 && first <= tip, 'CAS20 起始区块无效');
      // Pin the first range before any fallible log/receipt reads.
      await transaction(() => {
        state.chain = 56;
        state.liveFrom = state.start = state.next = first;
        state.gaps = [];
        state.recent = {};
        state.watches = {};
      });
    }
    let from = Math.max(state.liveFrom, state.next - OVERLAP);
    if (tip - from >= 180) {
      const resume = tip - OVERLAP + 1;
      await transaction(() => {
        state.gaps.push({ from, to: resume - 1 });
        state.liveFrom = state.next = resume;
      });
      from = resume;
    }
    await scan(from, tip, false);
    await transaction(() => {
      state.next = tip + 1;
      if (state.through !== tip) state.advancedAt = now();
      state.through = tip;
      if (typeof subscribed === 'boolean') state.subscribed = subscribed;
      state.checkedAt = now();
      state.performance = runtimeHealth();
      state.scanFailures = 0;
      prune();
    });
  }
  const gapDelays = new Map();
  async function backfill() {
    const gap = state.gaps?.find(g => !(gapDelays.get(g.from) > now()));
    if (!gap) return;
    const end = Math.min(gap.to, gap.from + PAGE - 1);
    const { from, to } = gap;
    const locate = () => state.gaps.findIndex(g => g.from === from && g.to === to);
    try { await scan(from, end, true); }
    catch (error) {
      gapDelays.set(from, now() + 60_000);
      throw error;
    }
    await transaction(() => {
      gapDelays.delete(from);
      const i = locate();
      if (i < 0) return;
      if (end === to) state.gaps.splice(i, 1);
      else state.gaps[i].from = end + 1;
      prune();
    });
  }
  // Only tokens still awaiting a positive mint are queried. Stay outside the
  // live rewind window and keep this work off the creation/activation path.
  async function mints() {
    if (!state.next) return;
    const stable = state.next - OVERLAP - 1;
    const waiting = Object.entries(state.watches).filter(([, w]) => !(w.retryAt > now()) && w.next <= stable && !state.recent[w.creation])
      .sort((a, b) => a[1].next - b[1].next);
    if (!waiting.length) return;
    const from = waiting[0][1].next, end = Math.min(stable, from + PAGE - 1);
    const tokens = waiting.slice(0, 10).filter(([, w]) => w.next <= end).map(([token]) => token);
    const filter = { address: tokens, topics: [TRANSFER, ZERO], fromBlock: hex(from), toBlock: hex(end) };
    const events = await read('eth_getLogs', [filter], logsIn(from, end, tokens), true);
    const blocked = new Set();
    const creations = new Map(waiting.map(([token, w]) => [token, w.creation]));
    for (const e of events) {
      const watch = state.watches[e.token];
      if (!watch || blocked.has(e.token) || watch.creation !== creations.get(e.token) || e.block < watch.next) continue;
      let card;
      try { ({ card } = await verify(e, true, watch)); }
      catch { blocked.add(e.token); continue; } // Never substitute a later mint.

      await transaction(async () => {
        if (state.watches[e.token]?.creation !== watch.creation) return;
        delete state.watches[e.token];
        await enqueue(card);
      });
    }
    await transaction(() => {
      for (const token of tokens) {
        const w = state.watches[token];
        if (!w || w.creation !== creations.get(token)) continue;
        if (blocked.has(token)) {
          w.failures = (w.failures || 0) + 1;
          w.retryAt = now() + Math.min(300_000, 15_000 * 2 ** Math.min(w.failures, 5));
        } else {
          w.next = end + 1;
          delete w.failures;
          delete w.retryAt;
        }
      }
    });
    return blocked.size;
  }
  function noteFailure(failures) {
    if (!state.next) return;
    return transaction(() => { state.scanFailures = failures; state.lastFailureAt = now(); });
  }
  return { state, live, backfill, mints, hint, noteFailure, drain: box.drain };
}
