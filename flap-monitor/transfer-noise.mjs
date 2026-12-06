import { BASE_ASSETS, DEX, COW_SETTLEMENT } from './early-signal-catalog.mjs';
import { TOPICS } from './early-signal-topics.mjs';

const lower = v => String(v || '').toLowerCase();
// User-confirmed poisoning assets, 2026-12-06. Match addresses, never symbols.
export const POISON_TRANSFER_TOKENS = new Set([
  '0x5fb15e2f9d4717e12aff78b625accbb4b1619bff',
  '0x6e82e5e24b81bf71bc7705a6f4302f86eafd48c3',
]);
const address = topic => /^0x0{24}[a-f0-9]{40}$/.test(lower(topic)) ? '0x' + lower(topic).slice(-40) : '';
const erc20 = l => lower(l.topics?.[0]) === TOPICS.Transfer && l.topics.length === 3
  && address(l.topics[1]) && address(l.topics[2]) && /^0x[a-f0-9]{64}$/i.test(l.data || '');
export const isTransferNoise = e => e.kind === 'transferNoise'
  || e.kind === 'transfer' && POISON_TRANSFER_TOKENS.has(lower(e.token));

// Pure receipt evidence only: no RPC or additional scanning. A sender mismatch
// alone is never grounds to mute Safe execution, delegated spending or trades.
export function classifyTransferNoise(receipt, transaction, knownAddresses, state) {
  const logs = receipt.logs || [], reasons = new Map();
  for (const l of logs) if (erc20(l) && POISON_TRANSFER_TOKENS.has(lower(l.address))) reasons.set(l, 'confirmed-poison-token');
  const from = lower(transaction?.from || receipt.from), to = lower(transaction?.to || receipt.to);
  const known = new Set([...knownAddresses].map(lower));
  if (!/^0x[a-f0-9]{40}$/.test(from) || !/^0x[a-f0-9]{40}$/.test(to)
    || known.has(from) || known.has(to) || [...Object.values(DEX), COW_SETTLEMENT].includes(to)
    || logs.length < 100 || !logs.every(erc20)) return reasons;
  const token = lower(logs[0].address);
  if (BASE_ASSETS.has(token) || state.tokens?.[token]?.effectiveEnabled === true
    || logs.some(l => lower(l.address) !== token)
    || new Set(logs.map(l => address(l.topics[1]))).size < 100) return reasons;
  for (const l of logs) {
    const sender = address(l.topics[1]), recipient = address(l.topics[2]);
    if (!known.has(sender) || known.has(recipient)) continue;
    const resemblesKnown = [...known].some(a => a !== sender && a !== recipient
      && a.slice(2, 5) === recipient.slice(2, 5) && a.slice(-4) === recipient.slice(-4));
    if (resemblesKnown && !reasons.has(l)) reasons.set(l, 'external-batch-lookalike-recipient');
  }
  return reasons;
}
