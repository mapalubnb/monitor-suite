import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { listenFeed, followFeed } from '../shared/cas20-feed.mjs';
import { fetchObservedBatch } from '../flap-monitor/safe-proposal-monitor.mjs';
import { REGISTRY, FEATURES, hex, selector } from './events.mjs';
import { safeHash, word, signer, actions, proposal, topics, pending } from './safe.mjs';
import { createAdmin, describeAdmin } from './admin.mjs';

const safe = '0x453951baa1a7bbae12e8e4a499f273f198e8fefb', other = '0x' + 'aa'.repeat(20);
const hash = n => '0x' + word(n);
const data = selector('activate(bytes32)') + [...FEATURES.keys()][0].slice(2);
function row(extra = {}) {
  const tx = { chainId: '56', safe, nonce: 0, value: '0', data, to: REGISTRY, operation: 0,
    safeTxGas: '0', baseGas: '0', gasPrice: '0', gasToken: null, refundReceiver: null, txHash: null,
    failed: null, created: '2026-12-16T16:00:00Z', confirmations: [], ...extra };
  tx.safeTxHash = safeHash(safe, { ...tx, gasToken: 0, refundReceiver: 0 });
  return tx;
}
const digest = row().safeTxHash;
// Arbitrary compact values, with synthetic owners recovered from them.
// No private keys, live signatures, broadcast or network access.
const signatures = [1, 2, 3].map(i => {
  const signature = '0x' + word(1) + word(i) + (i === 2 ? '1f' : '1b');
  return { owner: signer(digest, signature), signature };
}).sort((a, b) => a.owner.localeCompare(b.owner));
const members = signatures.map(item => item.owner);
const info = { safe, owners: members, threshold: 2, nonce: 0 };
const dynamic = hex => word(hex.length / 2) + hex.padEnd(Math.ceil(hex.length / 64)*64, '0');
function encoded(sigs) {
  const body = dynamic(data.slice(2));
  return '0x6a761202' + [REGISTRY,0,320,0,0,0,0,0,0,320 + body.length / 2].map(word).join('')
    + body + dynamic(sigs.map(c => c.signature.slice(2)).join(''));
}

test('BSC 区块 139710020 只读 getTransactionHash 对照，域、金额、签名、唯一现任持有人', () => {
  assert.equal(digest, '0x4f6f987362adab096c2318d13c277f8c7f0c6b3235b64018ebe090a21668c12e');
  const tx = row({ confirmations: [signatures[0], signatures[0], signatures[1], { owner: members[2] }] });
  const p = proposal(tx, info, new Set());
  assert.deepEqual(p.signed, members.slice(0, 2));
  assert.equal(p.reported, 3);
  assert.equal(proposal(tx, { ...info, owners: [members[2]] }, new Set()).signed.length, 0);
  for (const bad of [{ chainId: 1 }, { nonce: 2 }, { gasPrice: '1' }, { safe: other }])
    assert.throws(() => proposal({ ...tx, ...bad }, info, new Set()));
  assert.equal(proposal(row({ to: other }), info, new Set()), undefined);
  assert.equal(proposal(row({ txHash: hash(1) }), info, new Set()), undefined);
});

test('白名单 MultiSend、权限方法、三种开关、无关调用及无效载荷', () => {
  const multi = '0xa83c336b20401af773b6219ba5027174338d1836';
  const packed = '00' + REGISTRY.slice(2) + word(0) + word(36) + data.slice(2);
  const tx = row({ to: multi, operation: 1, data: '0x8d80ff0a' + word(32) + dynamic(packed) });
  assert.match(actions(safe, tx)[0], /开启 Asset/);
  assert.deepEqual(actions(safe, { ...tx, operation: 0 }), []);
  assert.deepEqual(actions(safe, { ...tx, to: other }), []);
  assert.throws(() => actions(safe, { ...tx, data: tx.data.slice(0, -90) }));
  for (const [key, name] of FEATURES)
    assert.deepEqual(actions(safe, row({ data: selector('deactivate(bytes32)') + key.slice(2) })), ['关闭 ' + name]);
  assert.match(actions(safe, row({ to: safe, data: selector('changeThreshold(uint256)') + word(2) }))[0], /门槛 2/);
  assert.deepEqual(actions(safe, row({ value: 1 })), []);
});

test('待打包必须满足当前 nonce、签名顺序及门槛', () => {
  assert.equal(pending(encoded(signatures), info).hash, digest);
  for (const invalid of [[], [signatures[0]], [signatures[0], signatures[0]], [...signatures].reverse()])
    assert.throws(() => pending(encoded(invalid), info));
  assert.throws(() => pending(encoded(signatures), { ...info, nonce: 1 }));
});

function event(label, args, index = 0) {
  const topic = [...topics].find(([, v]) => v === label)[0];
  return { address: safe, topics: [topic, args[0]], data: '0x' + args.slice(1).map(word).join(''),
    transactionHash: hash(8), blockHash: hash(102), blockNumber: hex(102), logIndex: hex(index) };
}
async function fixture() {
  const f = { now: Date.now(), admin: safe, nonce: 0, threshold: 2, logs: [], sent: [], patches: [], block: hash(102) };
  f.make = () => createAdmin({ now: () => f.now, log() {}, initial: structuredClone(f.disk),
    persist: state => { f.disk = structuredClone(state); },
    async sendCard(title, content) {
      if (f.offline) throw Error('offline');
      f.sent.push({ title, content }); return 'id-' + f.sent.length;
    },
    async patchCard(id, title, content) { f.patches.push({ id, title, content }); },
    async read(method, [arg], validate) {
      let val;
      if (method === 'eth_call') {
        val = { [selector('admin()')]: hash(f.admin), [selector('getOwners()')]: '0x' + [32,3,...members].map(word).join(''),
          [selector('getThreshold()')]: hash(f.threshold), [selector('nonce()')]: hash(f.nonce) }[arg.data];
      } else if (method === 'eth_getCode') val = '0x12';
      else if (method === 'eth_getLogs') val = f.logs;
      else if (method === 'eth_getTransactionReceipt') val = { status: hex(f.badReceipt ? 0 : 1), transactionHash: arg,
        blockNumber: hex(102), blockHash: hash(102), logs: f.logs };
      else if (method === 'eth_getBlockByNumber') val = { number: arg, hash: f.block };
      else assert.fail(method);
      return validate(val);
    },
  });
  f.a = f.make();
  f.queue = async rows => { await f.a.receive({ safe, rows }); await f.a.drain(); };
  await f.a.scan(100);
  return f;
}
test('提案首次提醒、进度更新原卡、门槛独立提醒、撤签降级、缺行不判取消、重启去重', async () => {
  const f = await fixture();
  const update = n => f.queue([row({ confirmations: signatures.slice(0,n) })]);
  await update(0); await update(1); await update(2); await f.queue([]);
  assert.match(f.sent[1].title, /首签已核验/);
  assert.match(f.sent[2].title, /已达门槛/);
  f.a = f.make(); await update(2);
  assert.equal(f.sent.length, 3);
  await update(3);
  assert.equal(f.patches[0].id, 'id-3');
  await update(1);
  assert.match(f.sent[3].content, /未达门槛/);
  assert.ok(!JSON.stringify(f.disk).includes(signatures[0].signature));
  await f.queue([{ ...row(), safeTxHash: hash(4) }]);
  assert.equal(f.disk.invalid, 1);
  assert.equal(f.disk.active[digest].confirmed.length, 1);
  assert.match(describeAdmin(f.disk, f.now + 100_000), /延迟/);
});
test('已捕获的待打包签名不会被滞后队列覆盖，重放不重复通知', async () => {
  const f = await fixture();
  const msg = { safe, input: encoded(signatures), hash: hash(123) };
  await f.a.receive(msg);
  await f.queue([row()]);
  await f.a.receive(msg);
  await f.a.drain();
  assert.equal(f.disk.active[digest].confirmed.length, 2);
  assert.equal(f.sent.length, 1);
  assert.equal(f.patches.length, 0);
  assert.match(f.sent[0].title, /待打包/);
});
test('取消先于原案、未来 nonce、已批准、执行失败、权限调整与重组', async () => {
  const f = await fixture();
  await f.queue([row({ to: safe, data: null }), row(), row({ nonce: 2 })]);
  assert.equal(Object.keys(f.disk.active).length, 3);
  assert.ok(f.sent.some(c => c.content.includes('同序号取消')));
  f.logs = [event('链上批准', [digest, hash(members[0])])];
  await f.a.scan(102); await f.a.drain();
  assert.equal(f.disk.active[digest].confirmed.length, 1);
  f.logs.push(event('执行失败', [digest, hash(0)], 1), event('签名门槛', [hash(3)], 2));
  f.threshold = 3; f.nonce = 1; f.badReceipt = true;
  await assert.rejects(f.a.scan(103)); assert.equal(f.disk.tip, 102);
  f.badReceipt = false; await f.a.scan(103); await f.a.drain();
  assert.equal(Object.keys(f.disk.active).length, 1);
  for (const label of ['执行失败','原提案失效','权限变更']) assert.ok(f.sent.some(c => c.title.includes(label)));
  f.logs = []; await assert.rejects(f.a.scan(104));
  f.block = hash(999); await f.a.scan(104); await f.a.drain();
  assert.match(f.sent.at(-1).title, /重组更正/);
});
test('nonce 先于日志推进时保留原案，随后以同一提案的执行日志定案', async () => {
  const f = await fixture();
  await f.queue([row()]);
  f.now += 61_000; f.nonce = 1; f.threshold = 3;
  await f.a.scan(102); await f.a.drain();
  assert.match(f.sent.at(-1).title, /权限快照/);
  assert.ok(f.disk.active[digest]);
  f.logs = [event('执行成功', [digest, hash(0)])];
  await f.a.scan(106); await f.a.drain();
  assert.match(f.sent.at(-1).title, /执行成功/);
  assert.deepEqual(f.disk.active, {});
});
test('管理员轮换停止旧提案、零地址停用、飞书失败持久化且后续状态优先', async () => {
  const f = await fixture();
  f.offline = true; await f.queue([row()]);
  assert.equal(f.disk._notificationOutbox.length, 1);
  f.offline = false; f.admin = other;
  f.a = f.make(); await f.a.scan(102, { block: 101, admin: other });
  await f.queue([row()]);
  assert.match(f.sent[0].title, /原管理员已失效/);
  assert.equal(f.disk.start, 101); assert.deepEqual(f.disk.active, {});
  await f.a.drain(Date.now() + 60_000);
  assert.equal(f.sent.length, 1);
  f.admin = 0; assert.equal(await f.a.scan(103), undefined);
});
test('批量观察不污染 Flap、429 不重试、422 回到原请求、故障隔离', async () => {
  const safes = [other], delivered = [], calls = [];
  const observer = { address: () => safe, queue: (_, rows) => delivered.push(...rows), pause() {} };
  const opts = { safes, readJson(url) {
    calls.push(url); const results = [row(), row({ safe: other, nonce: 1 })];
    return { next: null, count: 2, results };
  } };
  const result = await fetchObservedBatch(observer, opts);
  assert.deepEqual(result.map(r => r.safe), safes); assert.equal(delivered[0].safe, safe);
  assert.equal(calls.length, 1);
  for (const status of [422, 429]) {
    let attempts = 0;
    const request = fetchObservedBatch(observer, { safes, readJson(url) {
      attempts++;
      if (url.includes(safe)) throw Object.assign(Error('rejected'), { status });
      return { next: null, count: 0, results: [] };
    } });
    if (status === 429) await assert.rejects(request);
    else await request;
    assert.equal(attempts, status === 429 ? 1 : 2);
  }
  observer.queue = () => { throw Error('offline'); };
  assert.deepEqual(await fetchObservedBatch(observer, opts), result);
});
test('真实本机管道只转发目标地址与匹配的待打包交易，停止后不阻塞', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'cas-test-')), messages = [];
  const listener = await listenFeed({ dir, receive: msg => messages.push(msg), failure: assert.fail });
  await listener.update(safe);
  const watch = followFeed(dir);
  t.after(async () => { watch.close(); listener.close(); await rm(dir, { recursive: true, force: true }); });
  for (let i = 0; !watch.address() && i < 50; i++) await delay(10);
  assert.equal(watch.address(), safe);
  watch.queue(safe, [row()]);
  watch.pending({ to: other, input: encoded(signatures), hash: hash(1) });
  watch.pending({ to: safe, input: '0x', hash: hash(2) });
  watch.pending({ to: safe, input: encoded(signatures), hash: hash(3) });
  for (let i = 0; messages.length < 2 && i < 100; i++) await delay(10);
  assert.equal(messages.length, 2);
  assert.equal(messages.find(m => m.hash)?.hash, hash(3));
  await listener.update(null); await watch.refresh();
  assert.equal(watch.address(), null);
});
