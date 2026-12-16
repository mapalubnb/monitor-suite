import { createTransactionalOutbox } from '../shared/transactional-outbox.mjs';
import { formatBeijingTime } from '../shared/display-format.cjs';
import { REGISTRY, hex, isHash, requireValid, quantity, sameLog, selector } from './events.mjs';
import { address, pending, proposal, topics, safeEvent } from './safe.mjs';

function owners(raw) {
  requireValid(/^0x(?:[0-9a-f]{64})+$/i.test(raw));
  const words = raw.slice(2).match(/.{64}/g).map(v => '0x' + v);
  requireValid(quantity(words.shift()) === 32 && quantity(words.shift()) === words.length
    && words.length > 0 && words.length <= 128);
  const values = words.map(address);
  requireValid(new Set(values).size === values.length && values.every(a => BigInt(a) > 1n));
  return values.sort();
}
function integer(v) { requireValid(isHash(v)); return quantity(v); }
const txLink = tx => '[交易](https://bscscan.com/tx/' + tx + ')';
const safeLink = safe => '[管理员](https://bscscan.com/address/' + safe + ')';

async function verifiedLog(read, log, safe, from, tip) {
  const e = safeEvent(log, safe);
  requireValid(e.block >= from && e.block <= tip);
  await read('eth_getTransactionReceipt', [e.tx], r => {
    requireValid(quantity(r.status) === 1 && r.transactionHash.toLowerCase() === e.tx
      && r.logs.some(l => sameLog(log, l)) && quantity(r.blockNumber) === e.block
      && r.blockHash.toLowerCase() === log.blockHash.toLowerCase());
  });
  await read('eth_getBlockByNumber', [log.blockNumber, false], b => {
    requireValid(quantity(b.number) === e.block && b.hash.toLowerCase() === log.blockHash.toLowerCase());
  });
  return e;
}

export function describeAdmin(s, now = Date.now()) {
  if (!s?.checked) return '管理员待核验';
  if (!s.info) return '管理员未设置或非 Safe｜' + formatBeijingTime(s.checked);
  const { safe, owners, threshold, nonce } = s.info;
  const queue = s.queueAt ? formatBeijingTime(s.queueAt) + (now - s.queueAt > 90_000 ? '（延迟）' : '') : '等待批量查询';
  return '管理员 ' + safe + '｜门槛 ' + threshold + '/' + owners.length + '｜nonce ' + nonce
    + '｜权限查至 ' + s.tip + (now - s.checked > 45_000 ? '（延迟）' : '')
    + '｜Safe 队列 ' + queue + (s.invalid ? '｜待核验 ' + s.invalid : '')
    + '｜活跃提案 ' + Object.keys(s.active).length + '｜多签待发 ' + (s._notificationOutbox?.length || 0);
}

export function createAdmin({ read, initial = {}, persist, sendCard, patchCard, chatId, log, now = Date.now }) {
  const box = createTransactionalOutbox({
    initial: { active: {}, recent: {}, messages: {}, ...initial }, persist,
    onError: () => log('管理员卡片投递失败，独立重试'),
    async deliver(card, opts) {
      const { hash, title, content, template, revision, patch } = card;
      const last = s.messages[hash];
      if (last && last.revision >= revision) return last.id;
      let id;
      if (patch && last) {
        try { await patchCard(last.id, title, content, template); id = last.id; }
        catch { /* expired or unavailable, send an independent update */ }
      }
      if (!id) {
        try { id = await sendCard(title, content, template, { ...opts, chatId }); }
        catch { throw Error('管理员消息投递失败'); }
      }
      if (hash && id) await box.transaction(() => { s.messages[hash] = { id, revision, at: now() }; });
      return id;
    },
  });
  const { state: s, transaction, enqueue } = box;
  async function notify(p, label, patch = false, tx) {
    const { safe, threshold, nonce, owners } = s.info;
    const count = p.confirmed.length;
    const status = count < threshold ? '未达门槛' : p.nonce > nonce ? '已达门槛，等待前序交易' : '已达门槛，尚待执行';
    const labels = p.labels.slice(0, 8);
    if (p.labels.length > 8) labels.push('另有 ' + (p.labels.length - 8) + ' 项，详见提案');
    const content = [
      ...labels, '已核验 ' + count + '/' + threshold + '｜签名人共 ' + owners.length + ' 位',
      !tx && !p.closed && status, p.reported > count && '服务返回 ' + p.reported + ' 位，未核实的签名未计入',
      ...p.confirmed.map(a => '✓ ' + a),
      '提案 nonce ' + p.nonce + '｜链上 nonce ' + nonce,
      p.conflict && '存在同序号竞争提案',
      safeLink(safe) + '｜[Safe 提案](https://app.safe.global/transactions/tx?safe=bnb:' + safe + '&id=multisig_' + safe + '_' + p.hash + ')',
      tx && txLink(tx), '发现时间：' + formatBeijingTime(now()),
      '发行状态以注册表链上事件为准',
    ].filter(Boolean).join('\n');
    s.revision = (s.revision || 0) + 1;
    await enqueue({ hash: p.hash, revision: s.revision, title: 'CAS20｜管理员多签' + label,
      content, template: label.includes('失败') ? 'red' : patch ? 'blue' : 'orange', patch });
  }
  async function retire(p, label, tx) {
    p.closed = true;
    await notify(p, label, false, tx);
    delete s.active[p.hash];
  }
  async function progress(row, pendingHash) {
    const old = s.active[row.hash], { owners, nonce, threshold } = s.info;
    const p = { ...old, ...row };
    // A lagging Queue response cannot revoke signatures already observed in
    // a valid execTransaction. Re-evaluate them against the current owner set.
    if (pendingHash) { p.pending = pendingHash; p.witnessed = row.signed; }
    if (p.witnessed) {
      p.signed = [...new Set([...p.witnessed, ...row.signed])].sort();
      p.reported = Math.max(p.reported, p.signed.length);
    }
    const approved = Object.values(s.recent).filter(e => e.hash === p.hash && e.owner).map(e => e.owner);
    p.confirmed = [...new Set([...p.signed, ...approved])].filter(owner => owners.includes(owner)).sort();
    p.conflict = Object.values(s.active).some(other => other.nonce === p.nonce && other.hash !== p.hash);
    p.ready = p.confirmed.length >= threshold;
    p.blocked = p.nonce > nonce;
    p.threshold = threshold;
    s.active[p.hash] = p;
    const sent = pendingHash && old?.pending !== pendingHash;
    if (sent) await notify(p, '待打包（未确认）', false, pendingHash);
    else if (!old || (!old.confirmed.length && p.confirmed.length) || (!old.ready && p.ready) || (old.blocked && !p.blocked && p.ready))
      await notify(p, p.ready ? (p.blocked ? '已达门槛，等待前序' : '已达门槛') : old ? '首签已核验' : '新提案');
    else if (JSON.stringify(old) !== JSON.stringify(p))
      await notify(p, '签名进度', !(old.ready && !p.ready));
  }

  async function receive(msg) {
    if (!s.info || msg.safe !== s.info.safe || now() - s.checked > 45_000) return;
    await transaction(async () => {
      if (!Array.isArray(msg.rows)) {
        if (!isHash(msg.hash)) return;
        let p;
        try { p = pending(msg.input, s.info); } catch { return; }
        if (p) await progress(p, msg.hash);
        return;
      }
      const nonces = new Set(Object.values(s.active).map(p => p.nonce));
      const parsed = [], rest = [];
      let invalid = 0;
      function parse(row, pass) {
        try {
          const p = proposal(row, s.info, nonces);
          if (p) { nonces.add(p.nonce); parsed.push(p); }
          else if (!pass) rest.push(row);
        } catch { invalid++; }
      }
      // A cancellation can precede its target in the same response.
      for (const row of msg.rows) parse(row, false);
      for (const row of rest) if (nonces.has(Number(row.nonce))) parse(row, true);
      for (const p of parsed) await progress(p);
      for (const p of Object.values(s.active)) await progress(p);
      if (invalid && !s.invalid) log('Safe 队列存在未通过校验的记录，保留已知提案');
      s.invalid = invalid;
      s.queueAt = now();
    });
  }

  async function scan(tip, change, revoke = async () => {}) {
    requireValid(Number.isSafeInteger(tip) && tip >= (s.tip || 1));
    const call = (to, sig, validate) => read('eth_call', [{ to, data: selector(sig) }, hex(tip)], validate);
    const safe = await call(REGISTRY, 'admin()', address);
    const rotated = safe !== s.admin;
    if (rotated && s.info) await revoke();
    const start = rotated ? (change?.admin === safe ? change.block : tip) : s.start;
    requireValid(start <= tip);
    const from = Math.max(start, rotated ? start : s.tip - 47);
    let info = rotated ? null : s.info;
    const refresh = rotated || !info || now() - info.at >= 60_000;
    let contract = !!info;
    if (refresh && BigInt(safe)) contract = await read('eth_getCode', [safe, hex(tip)], raw => {
      requireValid(/^0x(?:[a-f0-9]{2})*$/i.test(raw));
      return raw !== '0x';
    });
    const previous = info;
    const events = [], removed = [];
    if (contract) {
      for (let lo = from; lo <= tip; lo += 500) {
        const end = Math.min(lo + 499, tip);
        const logs = await read('eth_getLogs', [{ address: safe, topics: [[...topics.keys()]],
          fromBlock: hex(lo), toBlock: hex(end) }], raw => { requireValid(Array.isArray(raw)); return raw; }, end < tip);
        const ids = new Set();
        for (const item of logs) {
          const { id } = safeEvent(item, safe);
          if (!ids.has(id) && (rotated || !s.recent[id])) events.push(await verifiedLog(read, item, safe, lo, end));
          ids.add(id);
        }
        if (!rotated) for (const e of Object.values(s.recent)) {
          if (e.block < lo || e.block > end || ids.has(e.id)) continue;
          await read('eth_getBlockByNumber', [hex(e.block), false], b => {
            requireValid(quantity(b.number) === e.block && isHash(b.hash) && b.hash.toLowerCase() !== e.id.split(':')[0].toLowerCase());
          });
          removed.push(e);
        }
      }
      if (refresh || events.length || removed.length) {
        const members = await call(safe, 'getOwners()', owners);
        const threshold = await call(safe, 'getThreshold()', integer);
        const nonce = await call(safe, 'nonce()', integer);
        requireValid(threshold >= 1 && threshold <= members.length);
        info = { safe, owners: members, threshold, nonce, at: now() };
      }
    }
    await transaction(async () => {
      if (rotated || !info) {
        for (const p of Object.values(s.active)) await retire(p, '原管理员已失效');
        s.recent = {}; s.queueAt = 0; s.invalid = 0;
      }
      s.admin = safe; s.info = info; s.start = start; s.tip = tip; s.checked = now();
      for (const e of removed) {
        delete s.recent[e.id];
        if (e.notified) await enqueue({ title: 'CAS20｜管理员链重组更正', template: 'orange',
          content: '原记录已失效：' + e.label + '\n' + txLink(e.tx) });
      }
      if (previous && info && !removed.length && !events.some(e => !e.hash)
        && (previous.threshold !== info.threshold || previous.owners.join() !== info.owners.join())) {
        await enqueue({ title: 'CAS20｜管理员权限快照变化', template: 'orange',
          content: '链上复核发现变化，尚未定位变更日志。\n当前门槛 ' + info.threshold + '/' + info.owners.length
            + '\n' + info.owners.join('\n') + '\n' + safeLink(safe) + '｜区块 ' + tip });
      }
      const consumed = new Set();
      for (const e of events.sort((a, b) => a.block - b.block)) {
        s.recent[e.id] = e;
        if (e.owner) continue;
        if (e.hash) {
          const p = s.active[e.hash];
          if (!p) continue;
          consumed.add(p.nonce);
          await retire(p, e.label, e.tx);
        } else {
          await enqueue({ title: 'CAS20｜管理员权限变更', template: 'orange',
            content: e.label + '：' + e.value + '\n当前门槛 ' + info.threshold + '/' + info.owners.length
              + '\n' + safeLink(safe) + '｜' + txLink(e.tx) + '｜区块 ' + e.block });
        }
        e.notified = true;
      }
      for (const p of Object.values(s.active)) {
        if (p.nonce >= info.nonce) { delete p.spentAt; await progress(p); }
        else if (consumed.has(p.nonce)) await retire(p, '序号已消耗，原提案失效');
        else {
          // A lagging log index may trail nonce(). Allow overlap to recover the
          // actual execution before reporting an unknown outcome.
          p.spentAt ??= tip;
          if (tip - p.spentAt >= 12) await retire(p, '序号已消耗，执行结果待核验');
        }
      }
      for (const [id, e] of Object.entries(s.recent)) {
        if (e.block < tip - 48 && !(e.owner && s.active[e.hash])) delete s.recent[id];
      }
      for (const [hash, entry] of Object.entries(s.messages)) {
        if (!s.active[hash] && now() - entry.at > 7 * 86400_000) delete s.messages[hash];
      }
    });
    return info?.safe;
  }
  return { state: s, scan, receive, drain: box.drain };
}
