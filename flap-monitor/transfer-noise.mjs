import { BASE_ASSETS, DEX, COW_SETTLEMENT, COW_VAULT_RELAYER, ALLOWANCE_MODULE } from './early-signal-catalog.mjs';
import { ENTRY_POINT_V07 } from './erc4337-codec.mjs';
import { TOPICS } from './early-signal-topics.mjs';

const lower = v => String(v || '').toLowerCase();
const valid = a => /^0x[a-f0-9]{40}$/.test(a) && !/^0x0{40}$/.test(a);
const protectedTargets = new Set([...Object.values(DEX), COW_SETTLEMENT, COW_VAULT_RELAYER, ALLOWANCE_MODULE, ENTRY_POINT_V07]);
// Confirmed token contracts only. A symbol is never an identity.
export const POISON_TRANSFER_TOKENS = new Set([
  '0x5fb15e2f9d4717e12aff78b625accbb4b1619bff',
  '0x6e82e5e24b81bf71bc7705a6f4302f86eafd48c3',
  // 2026/12/15, 31 receipts matched to six earlier USDC/USDT payments.
  '0x0b6a1e3a0913ac3a47b6cd8936d14e4ad2f7f951',
  '0x6fcc50869ace18ed27b5e3d84aebfe0c53bd2cac',
  '0xdde86b1ecd8d6c8bc65c793166f2c57d019df333',
  '0x5a0be9fd37d7dafd2139435417951623777cb490',
  '0x0d41911327ba84ddd6fa6e3418e07b6a4eb15068',
  '0xf04fb7dddb0b5a57d41adfd8985737418870ea53',
  '0x3e16b946a4f22593223e95f308de0c9dd0a9f606',
  // 2026/12/22: six external batches copied the USDT payment at block 139875032.
  '0xf3c8c1cf25f5dc5de7132c478e46b3f0d15fe1b3',
  '0x74ef3330fd80eb9145f4fa40e7fa9fd014a35877',
  '0x80d6735227b3ccb0fc42464bcfca07494d6c3b31',
]);
const address = topic => /^0x0{24}[a-f0-9]{40}$/.test(lower(topic)) ? '0x' + lower(topic).slice(-40) : '';
const erc20 = l => lower(l.topics?.[0]) === TOPICS.Transfer && l.topics.length === 3
  && address(l.topics[1]) && address(l.topics[2]) && /^0x[a-f0-9]{64}$/i.test(l.data || '');
export const isTransferNoise = e => e.kind === 'transferNoise'
  || e.kind === 'transfer' && POISON_TRANSFER_TOKENS.has(lower(e.token));

const lookalike = (a, b) => a !== b && a.slice(2, 5) === b.slice(2, 5) && a.slice(-4) === b.slice(-4);
const HISTORY_BLOCKS = 200_000;
const MIN_DISTINCT_PARTIES = 20;
function stablecoinLabel(symbol) {
  if (typeof symbol !== 'string' || symbol.length > 64) return false;
  const label = symbol.normalize('NFKC').replace(/[\p{Default_Ignorable_Code_Point}\s]/gu, '').toUpperCase()
    .replace(/[5Ѕ]/g, 'S').replace(/Ꭰ/g, 'D').replace(/[ᏣС]/g, 'C').replace(/[ТΤ]/g, 'T');
  return /^USD[CT]$/.test(label);
}

// Only inspect retained events for an external batch with a watched debit.
// Use canonical base-token logs as evidence, never a prior unknown token's claim.
function matchPriorPayments(state, block, candidates, reasons, references) {
  if (!candidates.size || !Number.isSafeInteger(block)) return;
  const paid = new Set();
  for (const event of Object.values(state.events || {})) {
    if (event.kind !== 'transfer' || event.source !== 'chain' || event.chainId !== 56
      || !/^0x[a-f0-9]{64}$/.test(event.transactionHash) || !BASE_ASSETS.has(event.token)
      || event.revertedAt || event.passiveIncoming || event.observationOnly || !valid(event.token)
      || !Number.isSafeInteger(event.blockNumber) || event.blockNumber >= block
      || !valid(event.to)) continue;
    paid.add(event.from + ':' + event.to);
    const matches = candidates.get(event.from + ':' + event.amount);
    if (!matches) continue;
    for (const { log, recipient, dispersed } of matches) {
      if (!dispersed && block - event.blockNumber > HISTORY_BLOCKS) continue;
      if (lookalike(recipient, event.to)) {
        reasons.set(log, 'external-batch-copied-payment');
        references.set(log, event.transactionHash);
      }
    }
  }
  // An exact historical counterparty wins even if another payment has a
  // matching amount and suffix. Do not depend on insertion order or amount.
  for (const matches of candidates.values()) {
    for (const { log, sender, recipient } of matches) {
      if (paid.has(sender + ':' + recipient)) {
        reasons.delete(log);
        references.delete(log);
      }
    }
  }
}

export function classifyTransferNoise(receipt, transaction, knownAddresses, state, references = new Map()) {
  const logs = receipt.logs || [], reasons = new Map();
  const from = lower(transaction?.from || receipt.from), to = lower(transaction?.to || receipt.to);
  const known = new Set([...knownAddresses].map(lower));
  const external = valid(from) && valid(to) && !known.has(from) && !known.has(to)
    && !protectedTargets.has(to) && !BASE_ASSETS.has(to);
  const batches = new Map(), otherEffects = new Set();
  for (const l of logs) {
    const token = lower(l.address);
    if (!erc20(l)) {
      otherEffects.add(token);
      continue;
    }
    if (POISON_TRANSFER_TOKENS.has(token)) {
      reasons.set(l, 'confirmed-poison-token');
      continue;
    }
    if (!external || logs.length < 2 || !valid(token) || BASE_ASSETS.has(token)
      || known.has(token) || protectedTargets.has(token) || state.tokens?.[token]?.effectiveEnabled === true) continue;
    const sender = address(l.topics[1]), recipient = address(l.topics[2]);
    if (!batches.has(token)) batches.set(token, {
      senders: new Set(), payers: new Set(), recipients: new Set(), debits: [], count: 0,
    });
    const batch = batches.get(token);
    batch.count++;
    if (!valid(sender)) continue;
    batch.senders.add(sender);
    if (!valid(recipient) || sender === recipient || BigInt(l.data) === 0n) continue;
    batch.payers.add(sender);
    batch.recipients.add(recipient);
    if (known.has(sender) && !known.has(recipient) && !protectedTargets.has(recipient)
      && !BASE_ASSETS.has(recipient)) batch.debits.push(l);
  }

  // Protocol or wallet execution evidence takes priority over heuristics.
  if ([...otherEffects].some(a => known.has(a) || protectedTargets.has(a))) return reasons;
  const candidates = new Map();
  for (const [token, batch] of batches) {
    if (!batch.debits.length || batch.senders.size < 2 || otherEffects.has(token)) continue;
    const large = batch.count === logs.length && batch.senders.size >= 100;
    // A many-to-many batch may copy a payment long after the short window.
    // Use only canonical payments still present in the existing local ledger.
    const dispersed = batch.payers.size >= MIN_DISTINCT_PARTIES && batch.recipients.size >= MIN_DISTINCT_PARTIES;
    // Do not infer poisoning from metadata alone. Even a near-copy label needs
    // multiple senders and a matching prior payment. No live metadata request.
    if (!large && batch.senders.size < 3 && !stablecoinLabel(state.tokens?.[token]?.symbol)) continue;
    for (const l of batch.debits) {
      const sender = address(l.topics[1]), recipient = address(l.topics[2]);
      if (large && [...known].some(a => a !== sender && lookalike(recipient, a))) {
        reasons.set(l, 'external-batch-lookalike-recipient');
      }
      const key = sender + ':' + BigInt(l.data);
      if (!candidates.has(key)) candidates.set(key, []);
      candidates.get(key).push({ log: l, sender, recipient, dispersed });
    }
  }
  matchPriorPayments(state, Number(receipt.blockNumber), candidates, reasons, references);
  return reasons;
}
