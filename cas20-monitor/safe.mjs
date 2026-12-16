import { keccak_256 } from '@noble/hashes/sha3.js';
import { secp256k1 } from '@noble/curves/secp256k1';
import { decodeMultiSendTransactions } from '../flap-monitor/safe-proposal-monitor.mjs';
import { normalizeQueueProposal } from '../flap-monitor/safe-queue-api.mjs';
import { FEATURES, REGISTRY, isHash, requireValid, selector, quantity } from './events.mjs';

const bytes = hex => Buffer.from(hex.slice(2), 'hex');
const digest = input => '0x' + Buffer.from(keccak_256(input)).toString('hex');
const type = sig => digest(Buffer.from(sig));
const domain = type('EIP712Domain(uint256 chainId,address verifyingContract)');
const safeType = type('SafeTx(address to,uint256 value,bytes data,uint8 operation,uint256 safeTxGas,uint256 baseGas,uint256 gasPrice,address gasToken,address refundReceiver,uint256 nonce)');
export function word(n) {
  const v = BigInt(n);
  requireValid(v >= 0n && v < 1n << 256n);
  return v.toString(16).padStart(64, '0');
}
export function address(raw) {
  requireValid(/^0x0{24}[a-f0-9]{40}$/i.test(raw));
  return '0x' + raw.slice(-40).toLowerCase();
}
export function safeHash(safe, tx) {
  const encode = values => digest(Buffer.from(values.map(word).join(''), 'hex'));
  const separator = encode([domain, 56, safe]);
  const body = encode([safeType, tx.to, tx.value, digest(bytes(tx.data || '0x')), tx.operation,
    tx.safeTxGas, tx.baseGas, tx.gasPrice, tx.gasToken, tx.refundReceiver, tx.nonce]);
  return digest(bytes('0x1901' + separator.slice(2) + body.slice(2)));
}

// Only recovered ECDSA owners count. Contract and pre-approved signatures
// require other evidence. They must not generate a false threshold alert.
export function signer(hash, signature) {
  if (!/^0x[a-f0-9]{130}$/i.test(signature)) return;
  const v = parseInt(signature.slice(-2), 16);
  if (![27, 28, 31, 32].includes(v)) return;
  const msg = v < 31 ? hash : digest(Buffer.concat([Buffer.from('\x19Ethereum Signed Message:\n32'), bytes(hash)]));
  try {
    const pub = secp256k1.Signature.fromCompact(signature.slice(2, 130))
      .addRecoveryBit(v < 31 ? v - 27 : v - 31).recoverPublicKey(bytes(msg)).toRawBytes(false);
    return '0x' + digest(pub.slice(1)).slice(-40);
  } catch { return; }
}

const switches = new Map([[selector('activate(bytes32)'), '开启'], [selector('deactivate(bytes32)'), '关闭']]);
const changes = new Map([
  ['addOwnerWithThreshold(address,uint256)', '新增签名人', 'an'],
  ['removeOwner(address,address,uint256)', '移除签名人', '-an'],
  ['swapOwner(address,address,address)', '替换签名人', '-aa'],
  ['changeThreshold(uint256)', '调整签名门槛', 'n'],
  ['enableModule(address)', '启用模块', 'a'], ['disableModule(address,address)', '停用模块', '-a'],
  ['setGuard(address)', '设置交易守卫', 'a'], ['setModuleGuard(address)', '设置模块守卫', 'a'],
  ['setFallbackHandler(address)', '设置回退处理器', 'a'], ['changeMasterCopy(address)', '更换实现', 'a'],
].map(([sig, label, args]) => [selector(sig), { label, args }]));
// BSC deployments from safe-global/safe-deployments 1.3.0 through 1.5.0.
const multi = new Set(['0x218543288004cd07832472d464648173c77d7eb7','0x38869bf66a61cf6bdb996a6ae40d5853fd43b526',
  '0xa238cbeb142c10ef7ad8442c6d1f9e89e07e7761','0x998739bfdaadde7c933b942a68053933098f9eda']);
const callOnly = new Set(['0xa83c336b20401af773b6219ba5027174338d1836','0x9641d764fc13c8b624c04430c7356c1c7c8102e2',
  '0x40a2accbd92bca938b02010e17a5b8929b49130d','0xa1dabef33b3b82c7814b6d82a79e50f4ac44102b']);
export function actions(safe, tx, depth = 0) {
  const to = tx.to.toLowerCase(), data = (tx.data || '0x').toLowerCase(), id = data.slice(0, 10);
  if (depth > 4 || BigInt(tx.value) !== 0n || data.length > 262144) return [];
  if (tx.operation === 1 && id === '0x8d80ff0a' && (multi.has(to) || callOnly.has(to))) {
    const inner = decodeMultiSendTransactions(data);
    requireValid(inner.length <= 256 && (!callOnly.has(to) || inner.every(t => t.operation === 0)));
    return inner.flatMap(t => actions(safe, t, depth + 1));
  }
  if (tx.operation !== 0) return [];
  const feature = FEATURES.get('0x' + data.slice(10));
  if (to === REGISTRY && switches.has(id) && feature) return [switches.get(id) + ' ' + feature];
  if (to !== safe || !changes.has(id)) return [];
  const { label, args } = changes.get(id);
  requireValid(data.length === 10 + args.length * 64);
  const values = [...args].map((kind, i) => {
    const v = '0x' + data.slice(10 + 64*i, 74 + 64*i);
    if (kind === 'n') return '门槛 ' + quantity(v);
    const a = address(v);
    return kind === '-' ? '' : a;
  });
  return [label + ' ' + values.filter(Boolean).join(' → ')];
}

export function proposal(row, info, knownNonces) {
  const { safe, owners, threshold, nonce } = info;
  const tx = normalizeQueueProposal(row, safe, threshold);
  if (tx.isExecuted || tx.nonce < nonce) return;
  const labels = actions(safe, tx);
  if (!labels.length && knownNonces.has(tx.nonce)) {
    labels.push(tx.to.toLowerCase() === safe && !tx.operation && BigInt(tx.value) === 0n && (!tx.data || tx.data === '0x')
      ? '同序号取消提案' : '同序号竞争提案');
  }
  if (!labels.length) return;
  const hash = safeHash(safe, tx);
  requireValid(hash === row.safeTxHash.toLowerCase() && tx.confirmations.length <= 128);
  const verified = new Set(), reported = new Set();
  for (const c of tx.confirmations) {
    const owner = c.owner.toLowerCase();
    if (!owners.includes(owner)) continue;
    reported.add(owner);
    if (signer(hash, c.signature) === owner) verified.add(owner);
  }
  return { hash, labels, nonce: tx.nonce, signed: [...verified].sort(), reported: reported.size };
}

// execTransaction does not contain a nonce. Bind to the latest verified nonce
// and require the Safe's ordered threshold of valid signatures before alerting.
export function pending(input, info) {
  requireValid(/^0x6a761202(?:[a-f0-9]{2})+$/i.test(input) && input.length <= 262144);
  const body = input.slice(10);
  const at = i => {
    const raw = '0x' + body.slice(i * 64, (i + 1) * 64);
    requireValid(isHash(raw));
    return raw;
  };
  function dynamic(i) {
    const offset = quantity(at(i));
    requireValid(offset >= 320 && offset % 32 === 0);
    const start = (offset + 32) * 2, end = start + quantity(at(offset / 32)) * 2;
    requireValid(end <= body.length);
    return '0x' + body.slice(start, end);
  }
  const tx = { to: address(at(0)), value: at(1), data: dynamic(2), operation: quantity(at(3)),
    safeTxGas: at(4), baseGas: at(5), gasPrice: at(6), gasToken: address(at(7)),
    refundReceiver: address(at(8)), nonce: info.nonce };
  const labels = actions(info.safe, tx);
  if (!labels.length) return;
  const hash = safeHash(info.safe, tx), signatures = dynamic(9), signed = [];
  for (let i = 0; i < info.threshold; i++) {
    const owner = signer(hash, '0x' + signatures.slice(2 + i*130, 132 + i*130));
    requireValid(owner && info.owners.includes(owner) && (!i || owner > signed.at(-1)));
    signed.push(owner);
  }
  return { hash, labels, nonce: info.nonce, signed, reported: signed.length };
}

export const topics = new Map([
  ['AddedOwner(address)', '新增签名人'], ['RemovedOwner(address)', '移除签名人'],
  ['ChangedThreshold(uint256)', '签名门槛'], ['EnabledModule(address)', '启用模块'],
  ['DisabledModule(address)', '停用模块'], ['ChangedGuard(address)', '交易守卫'],
  ['ChangedModuleGuard(address)', '模块守卫'], ['ChangedFallbackHandler(address)', '回退处理器'],
  ['ChangedMasterCopy(address)', '更换实现'], ['ExecutionSuccess(bytes32,uint256)', '执行成功'],
  ['ExecutionFailure(bytes32,uint256)', '执行失败'], ['ApproveHash(bytes32,address)', '链上批准'],
].map(([sig, label]) => [type(sig), label]));

export function safeEvent(log, safe) {
  const [topic, ...args] = log.topics.map(t => t.toLowerCase());
  const label = topics.get(topic);
  requireValid(label && log.address.toLowerCase() === safe && !log.removed && log.topics.every(isHash)
    && isHash(log.transactionHash) && isHash(log.blockHash) && /^0x(?:[0-9a-f]{64})*$/i.test(log.data));
  args.push(...(log.data.slice(2).match(/.{64}/g) || []).map(w => '0x' + w.toLowerCase()));
  const [value, owner] = args;
  const base = { block: quantity(log.blockNumber), id: log.blockHash + ':' + quantity(log.logIndex),
    tx: log.transactionHash.toLowerCase(), label };
  if (label.startsWith('执行') || label === '链上批准') {
    requireValid(args.length === 2);
    return { ...base, hash: value, owner: label === '链上批准' ? address(owner) : undefined };
  }
  requireValid(args.length === 1);
  return { ...base, value: label === '签名门槛' ? quantity(value) : address(value) };
}
