import { keccak_256 } from '@noble/hashes/sha3.js';
import { formatBeijingTime } from '../shared/display-format.cjs';

// BSC v1.8.2 core/vm/cas20_{factory,activation,admin}.go (BEP-702).
const hash = value => '0x' + Buffer.from(keccak_256(Buffer.from(value))).toString('hex');
export const FACTORY = '0xca5f' + '0'.repeat(36);
export const REGISTRY = '0x7020000000000000000000000000000000000001';
export const ZERO = '0x' + '0'.repeat(64);
export const CREATED = hash('CAS20Created(address,uint8,string,string,uint8,bytes)');
export const ADMIN = hash('AdminChanged(address,address,address)');
export const OPEN = hash('FeatureActivated(bytes32,address)');
export const CLOSED = hash('FeatureDeactivated(bytes32,address)');
export const TRANSFER = hash('Transfer(address,address,uint256)');
const GRANT = hash('RoleGranted(bytes32,address,address)');
export const FILTER = { address: [FACTORY, REGISTRY], topics: [[CREATED, ADMIN, OPEN, CLOSED]] };
export const FEATURES = new Map([
  [hash('bsc.cas20_asset'), 'Asset 资产代币发行'],
  [hash('bsc.cas20_stablecoin'), 'Stablecoin 稳定币发行'],
  [hash('bsc.policy_registry'), '策略注册表'],
]);
export const selector = sig => hash(sig).slice(0, 10);
export const hex = n => '0x' + n.toString(16);
export const isHash = s => /^0x[a-f0-9]{64}$/i.test(s);
export function requireValid(ok, reason = 'CAS20 数据格式异常') {
  if (!ok) throw new Error(reason);
}
export function quantity(value) {
  requireValid(/^0x[0-9a-f]+$/i.test(value) && Number.isSafeInteger(Number(value)));
  return Number(value);
}
function address(word) {
  requireValid(/^0x0{24}[a-f0-9]{40}$/.test(word));
  return '0x' + word.slice(-40);
}
function clean(text) {
  // Token metadata is untrusted Feishu Markdown, including invalid UTF-8.
  return Array.from(text.replace(/[\p{C}\p{Z}\s]+/gu, ' ').replace(/[\[\]()<>*_~#\\\x60@|]/g, '·')
    .replace(/[.:]/g, c => c === '.' ? '．' : '：').trim()).slice(0, 90).join('') || '（空）';
}
function decodeCreated(data, variant) {
  const bytes = Buffer.from(data.slice(2), 'hex');
  function uint(at) {
    requireValid(at >= 0 && at + 32 <= bytes.length);
    return quantity('0x' + bytes.subarray(at, at + 32).toString('hex'));
  }
  function dynamic(at) {
    const pos = uint(at);
    requireValid(pos % 32 === 0 && pos >= 128);
    const end = pos + 32 + uint(pos);
    requireValid(end <= bytes.length);
    return bytes.subarray(pos + 32, end);
  }
  const decimals = uint(64);
  requireValid(decimals <= 255);
  const extra = dynamic(96);
  // abi.encode(StablecoinEventParams{version:1, currency}). Unknown extensions
  // must not prevent delivery of the common creation fields.
  let currency = '';
  if (variant === 1 && extra.length >= 128 && extra.readUInt32BE(28) === 32
      && extra.readUInt32BE(60) === 1 && extra.readUInt32BE(92) === 64) {
    const size = extra.readUInt32BE(124);
    const code = extra.subarray(128, 128 + size).toString();
    if (code.length === size && /^[A-Z]{1,32}$/.test(code)) currency = code;
  }
  return { decimals, currency, name: clean(dynamic(0).toString()), symbol: clean(dynamic(32).toString()) };
}

export function decode(log, mint = false) {
  requireValid(log && typeof log.address === 'string' && Array.isArray(log.topics) && log.topics.every(isHash));
  const emitter = log.address.toLowerCase();
  const topics = log.topics.map(t => t.toLowerCase());
  const [topic, a, b, c] = topics;
  if (mint) {
    if (topic !== TRANSFER || a !== ZERO) return null;
  } else if (topic === CREATED) {
    if (emitter !== FACTORY) return null;
  } else if (emitter !== REGISTRY || ![ADMIN, OPEN, CLOSED].includes(topic)) return null;
  requireValid(!log.removed && isHash(log.blockHash) && isHash(log.transactionHash)
    && /^0x(?:[a-f0-9]{2})*$/i.test(log.data) && topics.length === (topic === ADMIN ? 4 : 3));
  const block = quantity(log.blockNumber), index = quantity(log.logIndex);
  const hash = log.blockHash.toLowerCase(), tx = log.transactionHash.toLowerCase();
  const event = { topic, block, index, hash, tx, id: hash + ':' + index, log };
  if (mint) {
    requireValid(isHash(log.data));
    return BigInt(log.data) > 0n ? { ...event, token: emitter, amount: BigInt(log.data), to: address(b) } : null;
  }
  if (topic === CREATED) {
    const token = address(a), variant = quantity(b);
    requireValid(variant <= 1 && token.startsWith('0xca52' + '0'.repeat(16) + '0' + variant));
    return { ...event, token, variant, ...decodeCreated(log.data, variant) };
  }
  requireValid(log.data === '0x');
  if (topic === ADMIN) return { ...event, previous: address(a), admin: address(b), caller: address(c) };
  return FEATURES.has(a) ? { ...event, feature: FEATURES.get(a), caller: address(b) } : null;
}

export function sameLog(a, b) {
  return ['address','blockHash','transactionHash','data'].every(k => a[k]?.toLowerCase() === b[k]?.toLowerCase())
    && Number(a.blockNumber) === Number(b.blockNumber) && Number(a.logIndex) === Number(b.logIndex)
    && !b.removed && JSON.stringify(a.topics).toLowerCase() === JSON.stringify(b.topics).toLowerCase();
}
function units(n, d) {
  const digits = n.toString().padStart(d + 1, '0');
  return d ? digits.slice(0, -d) + ('.' + digits.slice(-d)).replace(/0+$/, '').replace(/\.$/, '') : digits;
}
function link(addr) {
  return '[' + addr + '](https://bscscan.com/address/' + addr + ')';
}
export function makeCard(e, receipt, time, found, watch) {
  const lines = [];
  let title, template = 'green', firstMint = false;
  if (e.topic === CREATED) {
    title = '新代币创建';
    lines.push(e.name + '（' + e.symbol + '）', '类型：' + (e.variant ? 'Stablecoin 稳定币' : 'Asset 资产代币'),
      '合约：' + link(e.token), '精度：' + e.decimals + (e.currency ? '　币种：' + e.currency : ''),
      '交易发起人：' + link(receipt.from));
    let supply = 0n;
    for (const log of receipt.logs) {
      if (log.address.toLowerCase() !== e.token) continue;
      const [sig, a, b, c] = log.topics.map(t => t.toLowerCase());
      if (sig === GRANT && a === ZERO && address(c) === FACTORY) lines.push('初始管理员授权：' + link(address(b)));
      if (sig !== TRANSFER || !isHash(log.data)) continue;
      const n = BigInt(log.data);
      if (a === ZERO) {
        supply += n;
        if (!firstMint && n > 0n) {
          lines.push('首次铸造：' + units(n, e.decimals) + ' → ' + link(address(b)));
          firstMint = true;
        }
      }
      if (b === ZERO) supply -= n;
    }
    lines.push('创建交易结束时供应量：' + units(supply, e.decimals), '已核验官方工厂事件与代币初始化');
  } else if (e.topic === TRANSFER) {
    title = '首次铸造';
    lines.push(watch.symbol + '　' + link(e.token), '数量：' + units(e.amount, watch.decimals), '接收方：' + link(e.to));
  } else if (e.topic === ADMIN) {
    title = '激活管理员变更';
    lines.push('原管理员：' + link(e.previous), '新管理员：' + link(e.admin));
  } else {
    title = e.feature + (e.topic === OPEN ? '已开启' : '已关闭');
    if (e.topic === CLOSED) template = 'orange';
    lines.push('操作地址：' + link(e.caller));
  }
  lines.push('[交易](https://bscscan.com/tx/' + e.tx + ')｜[区块 ' + e.block + '](https://bscscan.com/block/' + e.block + ')',
    '链上时间：' + formatBeijingTime(time), '发现时间：' + formatBeijingTime(found));
  return { firstMint, card: { title: 'CAS20｜' + title, content: lines.join('\n'), template } };
}
