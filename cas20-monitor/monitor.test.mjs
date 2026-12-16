import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { EventEmitter } from 'node:events';
import { keccak_256 } from '@noble/hashes/sha3.js';
import { buildCardJson, sendCard } from '../shared/feishu-client.mjs';
import { createScanner } from './scanner.mjs';
import { createCasStartup, readRegistry, startupCard } from './startup.mjs';
import { subscribe, endpoints, createReader } from './transport.mjs';
import { ADMIN, OPEN, CLOSED, FEATURES, CREATED, REGISTRY, FACTORY, FILTER, ZERO,
  TRANSFER, decode, hex, quantity, selector } from './events.mjs';

const H = 139658047, from = '0x' + '12'.repeat(20);
const w = n => BigInt(n).toString(16).padStart(64, '0');
const topic = n => '0x' + w(n);
const data = bytes => w(bytes.length / 2) + bytes.padEnd(Math.ceil(bytes.length / 64) * 64, '0');
const str = s => data(Buffer.from(s).toString('hex'));
const asset = '0xca52' + '00'.repeat(9) + 'ab'.repeat(9);
const stable = '0xca52' + '00'.repeat(8) + '01' + 'cd'.repeat(9);
const features = [...FEATURES.keys()];
const grant = '0x' + Buffer.from(keccak_256(Buffer.from('RoleGranted(bytes32,address,address)'))).toString('hex');
function log(topics, index = 0, block = H, address = REGISTRY, payload = '0x') {
  return { address, topics, blockNumber: hex(block), logIndex: hex(index), transactionHash: topic(block + 30),
    blockHash: topic(block), data: payload, removed: false };
}
function created(token = asset, i = 0, block = H) {
  const isStable = token === stable;
  const a = str('Test ** [fake](https://bad)\n<at id=all>'), b = str('XYZ');
  const extra = isStable ? w(32) + w(1) + w(64) + str('USD') : '';
  return log([CREATED, topic(token), topic(+isStable)], i, block, FACTORY,
    '0x' + w(128) + w(128 + a.length / 2) + w(isStable ? 6 : 18) + w(128 + (a.length + b.length) / 2) + a + b + data(extra));
}
const mint = (token, amount, i, block = H) => log([TRANSFER, ZERO, topic(from)], i, block, token, topic(amount));

function fixture(logs = []) {
  const f = { logs, disk: {}, sent: [], calls: [], tip: H, init: 1, status: 1, block: n => topic(n) };
  async function read(method, params, validate, history) {
    f.calls.push({ method, params, history });
    if (f.fail?.(method, history)) throw Error('offline');
    let value;
    const [arg] = params;
    if (method === 'eth_blockNumber') value = hex(f.tip);
    else if (method === 'eth_getLogs') {
      value = f.logs.filter(l => +l.blockNumber >= +arg.fromBlock && +l.blockNumber <= +arg.toBlock
        && arg.address.includes(l.address) && arg.topics[0].includes(l.topics[0])).reverse();
    } else if (method === 'eth_getBlockByNumber') value = { hash: f.block(+arg), number: arg, timestamp: '0x6b211033' };
    else if (method === 'eth_getTransactionReceipt') {
      const logs = f.logs.filter(l => l.transactionHash === arg);
      value = { from, status: hex(f.status), blockHash: logs[0].blockHash, transactionHash: arg,
        blockNumber: logs[0].blockNumber, logs: f.omit ? [] : logs };
    } else if (method === 'eth_call') {
      assert.equal(arg.to, FACTORY);
      assert.equal(arg.data.slice(0, 10), selector('isCAS20Initialized(address)'));
      value = topic(f.init);
    } else assert.fail(method);
    return validate(value);
  }
  f.restart = startBlock => createScanner({ read, initial: structuredClone(f.disk), startBlock,
    persist(next) { if (f.full) throw Error('disk full'); f.disk = structuredClone(next); },
    async deliver(card, opts) {
      if (f.offline) { f.failed = opts.deliveryId; throw Error('offline'); }
      f.sent.push({ ...card, id: opts.deliveryId });
      return 'ok';
    } });
  f.s = f.restart();
  return f;
}

test('BSC v1.8.2 ABI、精确地址、伪造签名与无关开关', () => {
  assert.equal(CREATED, '0xc0c726edbec4bf665160de37131bd2309460ebd49941b2e3b6704a74c7900365');
  assert.equal(features[1], '0x397796e401b7a4d873181dea7977d9e27050faf36d281f9dc858416a405d2b75');
  assert.equal(decode({ ...created(), address: from }), null);
  assert.equal(decode(log([OPEN, features[0], topic(from)], 0, H, FACTORY)), null);
  assert.equal(decode(log([OPEN, topic(333), topic(from)])), null);
  assert.throws(() => decode({ ...created(), data: '0x01' }));
  assert.throws(() => decode({ ...created(), topics: [CREATED, topic(asset), topic(1)] }));
  assert.throws(() => decode(created(from)));
  assert.equal(decode(created(stable)).currency, 'USD');
});

test('同块多币、精度及初始化授权、同交易首铸和销毁、飞书渲染', async () => {
  const f = fixture([created(), log([grant, ZERO, topic(from), topic(FACTORY)], 1, H, asset),
    mint(asset, 123456789012345678901n, 2), log([TRANSFER, topic(from), ZERO], 3, H, asset, topic(1)), created(stable, 4)]);
  await f.s.live();
  await f.s.live();
  await f.s.drain();
  assert.equal(f.sent.length, 2);
  const [a, b] = f.sent;
  assert.match(a.content, /初始管理员授权/);
  assert.match(a.content, /123\.456789012345678901/);
  assert.match(a.content, /供应量：123\.4567890123456789\n/);
  assert.match(b.content, /Stablecoin.*\n.*\n精度：6.*USD/);
  assert.doesNotMatch(buildCardJson(a.title, a.content, a.template), /\*\*|https:\/\/bad|<at id/);
  assert.deepEqual(Object.keys(f.disk.watches), [stable]);
});

test('激活、关闭、管理员和再次开放按链上顺序，WS 与 HTTP 去重', async () => {
  const f = fixture([log([ADMIN, ZERO, topic(from), topic(from)]), log([OPEN, features[0], topic(from)], 1),
    log([CLOSED, features[0], topic(from)], 2), log([OPEN, features[0], topic(from)], 3), log([OPEN, features[2], topic(from)], 4)]);
  await f.s.live();
  await f.s.hint(f.logs[1]);
  await f.s.drain();
  assert.deepEqual(f.sent.map(c => c.title.slice(-2)), ['变更','开启','关闭','开启','开启']);
  assert.match(f.sent[4].title, /策略注册表/);
  assert.equal(f.calls.filter(c => c.method === 'eth_call').length, 0);
});

test('WSS 先到只作提示，未推进游标，HTTP 和重启不重复投递', async () => {
  const f = fixture();
  await f.s.live();
  const e = created(asset, 1, ++f.tip);
  f.logs.push(e);
  await f.s.hint(e);
  assert.equal(f.disk.next, H + 1);
  f.offline = true;
  await f.s.drain();
  assert.equal(f.disk._notificationOutbox.length, 1);
  f.offline = false;
  const restarted = f.restart();
  await restarted.live();
  await restarted.drain(Infinity);
  assert.equal(f.sent.length, 1);
  assert.equal(f.sent[0].id, f.failed);
  assert.equal(f.disk._notificationOutbox.length, 0);
});

test('失败回执、日志不一致、非主链及未初始化均不播报、不跳块', async () => {
  for (const bad of [{ status: 0 }, { omit: true }, { block: () => topic(1) }, { init: 0 }]) {
    const f = Object.assign(fixture([created()]), bad);
    await assert.rejects(f.s.live());
    assert.equal(f.disk.next, H - 47);
    assert.equal(f.disk._notificationOutbox, undefined);
  }
});

test('单个初始化暂不可用不阻塞同区间其他事件，补验后只投递遗漏项', async () => {
  const f = fixture([created(), log([OPEN, features[1], topic(from)], 1)]);
  f.init = 0;
  await assert.rejects(f.s.live());
  await f.s.drain();
  assert.equal(f.sent.length, 1);
  assert.match(f.sent[0].title, /已开启/);
  assert.equal(f.disk.next, H - 47);
  f.init = 1;
  await f.s.live();
  await f.s.drain();
  assert.equal(f.sent.length, 2);
  assert.match(f.sent[1].title, /新代币创建/);
});

test('飞书使用本地模拟传输，重试沿用相同消息 UUID', async () => {
  const f = fixture([created()]);
  await f.s.live();
  const { payload, id } = f.disk._notificationOutbox[0];
  const sent = [];
  const transport = { withToken: async () => ({}), client: { im: { message: {
    create: async ({ data }) => { sent.push(data); return { code: 0, data: { message_id: 'mock' } }; },
  } } } };
  for (let i = 0; i < 2; i++) await sendCard(payload.title, payload.content, payload.template,
    { deliveryId: id, chatId: 'oc_mock' }, transport);
  assert.equal(sent[0].receive_id, 'oc_mock');
  assert.equal(sent[0].uuid.length, 40);
  assert.equal(sent[0].uuid, sent[1].uuid);
  assert.match(sent[0].content, /新代币创建/);
});

test('快照写入失败不提交内存进度或消息，恢复后重试', async () => {
  const f = fixture();
  await f.s.live();
  f.logs.push(created(asset, 0, ++f.tip));
  f.full = true;
  await assert.rejects(f.s.live(), /disk full/);
  assert.equal(f.s.state.next, H + 1);
  assert.equal(f.s.state._notificationOutbox, undefined);
  f.full = false;
  await f.s.live();
  assert.equal(f.disk._notificationOutbox.length, 1);
});

test('短重组更正原卡、撤销待铸造，空日志误报不会导致撤回', async () => {
  const f = fixture([created()]);
  await f.s.live();
  await f.s.drain();
  f.logs = [];
  await assert.rejects(f.s.live(), /不完整/);
  f.block = () => topic(88);
  f.logs = [{ ...created(stable), blockHash: topic(88) }];
  await f.s.live();
  await f.s.drain();
  assert.equal(f.sent.length, 3);
  assert.match(f.sent[1].title, /更正/);
  assert.deepEqual(Object.keys(f.disk.watches), [stable]);
});

test('断线积压与实时互不阻塞，历史节点失败保留区间，重启后补齐', async () => {
  const f = fixture([created()]);
  await f.s.live();
  f.tip += 1100;
  f.logs.push(log([OPEN, features[0], topic(from)], 0, H + 66), created(stable, 0, f.tip));
  f.fail = (_, history) => history;
  await f.s.live();
  assert.equal(f.disk.next, f.tip + 1);
  assert.equal(f.disk.gaps.length, 1);
  await assert.rejects(f.s.backfill(), /offline/);
  f.fail = null;
  const s = f.restart();
  for (let i = 0; i < 3; i++) await s.backfill();
  await s.drain();
  assert.equal(f.sent.length, 3);
  assert.equal(f.disk.gaps.length, 0);
});

test('可从开放前的指定区块补查并优先监控最新区间，重启尊重已存进度', async () => {
  const f = fixture([created(), log([ADMIN, ZERO, topic(from), topic(from)], 1, H - 350)]);
  const first = f.restart(H - 350);
  await first.live();
  assert.equal(f.disk.start, H - 350);
  assert.equal(f.disk.gaps[0].from, H - 350);
  assert.match(f.disk._notificationOutbox[0].payload.title, /新代币/);
  const next = f.restart(H - 1000);
  await next.live();
  await next.backfill();
  assert.equal(f.disk.start, H - 350);
  assert.equal(f.disk._notificationOutbox.length, 2);
});

test('仅追踪待铸造地址，排除零额及普通转账，首笔正数后停止', async () => {
  const f = fixture([created(stable), mint(stable, 0, 1)]);
  await f.s.live();
  f.tip += 80;
  f.logs.push(mint(stable, 1234567, 2, H + 4), mint(stable, 8999999, 3, H + 4));
  await f.s.live();
  await f.s.mints();
  const before = f.calls.length;
  await f.s.mints();
  assert.equal(f.calls.length, before);
  await f.s.drain();
  assert.equal(f.sent.length, 2);
  assert.match(f.sent[1].content, /1\.234567/);
  assert.deepEqual(f.disk.watches, {});
});

test('RPC 错链及异常返回切换备用，全程使用共享剩余配额', async () => {
  const urls = endpoints('https://wrong.example,https://bad.example,https://ok.example', 'https:');
  const seen = [];
  const read = createReader({ urls, control: { pressure: () => 0, withEndpoint(url, op, signal, opts) {
    assert.equal(opts.speculative, true);
    assert.ok(!opts.critical);
    return op();
  } }, fetchImpl: async (url, { body }) => {
    const { id, method } = JSON.parse(body);
    seen.push([url, method]);
    return { ok: true, json: async () => ({ id, result: method === 'eth_chainId' ?
      url === urls[0] ? '0x61' : '0x38' : url === urls[1] ? null : hex(H) }) };
  } });
  assert.equal(await read('eth_blockNumber', [], quantity), H);
  assert.equal(seen.length, 5);
  assert.throws(() => endpoints('http://invalid', 'https:'));
});

test('WSS 仅接收主网本次订阅的工厂和激活事件', () => {
  let socket;
  const sent = [], hints = [], status = [];
  class Socket extends EventEmitter {
    constructor() { super(); socket = this; }
    send(s) { sent.push(JSON.parse(s)); }
    terminate() { this.emit('close'); }
  }
  const close = subscribe({ urls: ['wss://sample'], hint: x => hints.push(x), status: x => status.push(x), Socket });
  try {
    socket.emit('open');
    const msg = x => socket.emit('message', JSON.stringify(x));
    assert.equal(sent[0].method, 'eth_chainId');
    msg({ id: 1, result: '0x38' });
    assert.deepEqual(sent[1].params, ['logs', FILTER]);
    msg({ id: 2, result: 'sub' });
    for (const subscription of ['other', 'sub']) msg({ method: 'eth_subscription', params: { subscription, result: created() } });
    assert.deepEqual(status, [true]);
    assert.equal(hints.length, 1);
  } finally { close(); }
});

test('安装和管理命令覆盖独立服务与复制路径', () => {
  const script = readFileSync(new URL('../install.sh', import.meta.url), 'utf8');
  assert.match(script, /for source in cas20-monitor\/\*\.mjs/);
  assert.match(script, /pm2 start "\$CAS20_DIR\/monitor.mjs" --name cas20-monitor/);
  for (const action of ['stop', 'restart']) assert.match(script, new RegExp('pm2 ' + action + ' .*cas20-monitor'));
});

test('启动检查固定同一高度，区分管理员、两类发行与未知状态', async () => {
  const calls = [];
  const result = await readRegistry(async (method, [arg, at], validate) => {
    calls.push(arg.data);
    assert.equal(method, 'eth_call');
    assert.equal(arg.to, REGISTRY);
    assert.equal(at, hex(H));
    if (arg.data === selector('admin()')) return validate(topic(from));
    if (arg.data.endsWith(features[0].slice(2))) return validate(topic(1));
    if (arg.data.endsWith(features[1].slice(2))) return validate(ZERO);
    return validate(topic(2));
  }, H);
  assert.equal(calls.length, 4);
  const card = startupCard({ connected: false, scan: true, registry: result, gaps: 1 });
  assert.equal(card.template, 'orange');
  assert.ok(card.content.includes(from));
  assert.match(card.content, /Asset .*已开启/);
  assert.match(card.content, /Stablecoin .*未开启/);
  assert.match(card.content, /策略注册表.*未核实/);
  assert.match(card.content, /HTTP 兜底/);
  assert.match(card.content, /剩余 1 个区间/);
  assert.doesNotMatch(card.content, /\*\*/);
});

test('每次启动仅创建一张卡，首轮成功后原位更新，后续扫描不重复读开关', async () => {
  const sent = [], patched = [], logs = [];
  let calls = 0, done;
  const updated = new Promise(resolve => { done = resolve; });
  const startup = createCasStartup({
    chatId: 'oc_test', log: line => logs.push(line),
    read: async (_, params, validate) => { calls++; return validate(ZERO); },
    sendCard: async (...args) => { sent.push(args); return 'om_once'; },
    patchCard: async (...args) => { patched.push(args); done(); },
  });
  let timer;
  try {
    await startup.start();
    assert.equal(sent[0][0], 'CAS20 监控已启动');
    assert.match(sent[0][1], /本次进程启动.*PID/);
    assert.equal(sent[0][3].chatId, 'oc_test');
    assert.ok(sent[0][3].deliveryId && sent[0][3].expiresAt > Date.now());
    startup.subscription(true);
    await startup.scan(true, { through: H, gaps: [] });
    await Promise.race([updated, new Promise((_, reject) => {
      timer = setTimeout(() => reject(Error('卡片未更新')), 4000);
    })]);
    await startup.scan(true, { through: H + 1, gaps: [] });
    assert.equal(calls, 4);
    assert.equal(sent.length, 1);
    assert.equal(patched.length, 1);
    const [id, title, content, template] = patched[0];
    assert.equal(id, 'om_once');
    assert.equal(template, 'green');
    for (const part of ['已连接', '尚未设置', '已完成', '首次铸造', '新代币创建', 'cas-status', '1.1.0']) {
      assert.ok(content.includes(part));
    }
    assert.equal(content.match(/未开启/g).length, 3);
    assert.doesNotMatch(buildCardJson(title, content, template), /\*\*/);
    assert.ok(logs.some(x => x.includes('已更新 om_once')));
  } finally { clearTimeout(timer); startup.stop(); }
});

test('首轮失败不读旧快照，部分读取失败退避，停机或超过五分钟后不再读', async () => {
  let calls = 0, time = 1000;
  const startup = createCasStartup({ now: () => time, log() {},
    read: async (_, params, validate) => { if (++calls === 1) throw Error('offline'); return validate(ZERO); } });
  const state = { through: H, gaps: [] };
  try {
    await startup.scan(false, state);
    assert.equal(calls, 0);
    await startup.scan(true, state);
    await startup.scan(true, state);
    assert.equal(calls, 4);
    time += 30_001;
    await startup.scan(true, state);
    assert.equal(calls, 8);
    time += 300_000;
    await startup.scan(true, state);
    assert.equal(calls, 8);
  } finally { startup.stop(); }
  const stopped = createCasStartup({ read: () => { calls++; }, log() {} });
  stopped.stop();
  await stopped.scan(true, state);
  assert.equal(calls, 8);
});

test('状态快照保留最近一次扫描的订阅状态', async () => {
  const f = fixture();
  await f.s.live(true);
  assert.equal(f.disk.subscribed, true);
  await f.s.live(false);
  assert.equal(f.disk.subscribed, false);
});

test('恢复跳转后实时请求失败，历史先追完也不会二次入队', async () => {
  const f = fixture();
  await f.s.live();
  f.tip += 300;
  f.logs.push(created(asset, 0, f.tip - 51));
  f.fail = (method, history) => method === 'eth_getLogs' && !history;
  await assert.rejects(f.s.live());
  assert.equal(f.disk.through, H);
  await f.s.backfill();
  f.fail = null;
  const s = f.restart();
  await s.live();
  await s.drain();
  assert.equal(f.sent.length, 1);
  assert.equal(f.disk.through, f.tip);
  assert.throws(() => createScanner({ initial: { ...f.disk, liveFrom: -1 } }), /快照/);
});

test('WSS 与 HTTP 同时发现时共享回执核验，保留一条通知', async () => {
  const f = fixture();
  await f.s.live();
  f.logs.push(created(asset, 0, ++f.tip));
  const first = Date.now() - 50;
  await Promise.all([f.s.hint(f.logs[0], first), f.s.live(), f.s.hint(f.logs[0])]);
  assert.equal(f.disk.lastEvent.source, 'WSS');
  assert.equal(f.disk.lastEvent.found, first);
  assert.ok(f.disk.lastEvent.verified >= first);
  assert.equal(f.calls.filter(c => c.method === 'eth_getTransactionReceipt').length, 1);
  assert.equal(f.disk._notificationOutbox.length, 1);
});

test('备用节点高度不足不接受空日志，历史空结果须双节点确认', async () => {
  const urls = ['https://one.example', 'https://two.example'];
  let lagging = true, logs = 0;
  const read = createReader({ urls, fetchImpl: async (url, { body }) => {
    const { id, method } = JSON.parse(body);
    if (method === 'eth_getLogs') logs++;
    const result = method === 'eth_chainId' ? '0x38' : method === 'eth_blockNumber'
      ? hex(lagging && url === urls[1] ? H - 1 : H) : [];
    return { ok: true, json: () => ({ id, result }) };
  } });
  const params = [{ ...FILTER, fromBlock: hex(H - 100), toBlock: hex(H) }];
  await assert.rejects(read('eth_getLogs', params, undefined, true));
  assert.equal(logs, 1);
  lagging = false;
  assert.deepEqual(await read('eth_getLogs', params, undefined, true), []);
  assert.equal(logs, 3);
});

test('429 自动退避而非持续占用节点，空闲扫描不查询全量交易和代币', async () => {
  const urls = ['https://limit.example','https://ok.example'];
  let limited = 0;
  const read = createReader({ urls, fetchImpl: async (url, { body }) => {
    if (url === urls[0]) { limited++; return { ok: false, status: 429 }; }
    const { id, method } = JSON.parse(body);
    const result = method === 'eth_chainId' ? '0x38' : method === 'eth_blockNumber' ? hex(H) : [];
    return { ok: true, json: () => ({ id, result }) };
  } });
  await read('eth_blockNumber', [], quantity);
  await read('eth_blockNumber', [], quantity);
  assert.equal(limited, 1);
  const f = fixture();
  await f.s.live();
  await f.s.mints();
  await f.s.backfill();
  assert.deepEqual(f.calls.map(c => c.method), ['eth_blockNumber', 'eth_getLogs']);
  assert.deepEqual(f.calls[1].params[0].address, [FACTORY, REGISTRY]);
});

test('已知日志短缺时仍处理其他有效事件，保留原游标', async () => {
  const f = fixture([created()]);
  await f.s.live();
  f.tip++;
  f.logs = [created(stable, 0, H + 1)];
  await assert.rejects(f.s.live(), /不完整/);
  assert.equal(f.disk.next, H + 1);
  assert.equal(f.disk._notificationOutbox.length, 2);
});
test('首次铸造逐币隔离，失败币不能跳过第一笔，重启后续查', async () => {
  const f = fixture([created(), created(stable, 1)]);
  await f.s.live();
  f.tip += 90;
  f.logs.push(mint(asset, 3, 0, H + 1), mint(asset, 7, 0, H + 2), mint(stable, 99, 0, H + 3));
  await f.s.live();
  const hash = f.block;
  f.block = n => n === H + 1 ? topic(11) : hash(n);
  assert.equal(await f.s.mints(), 1);
  assert.ok(f.disk.watches[asset]);
  assert.equal(f.disk.watches[stable], undefined);
  assert.equal(f.disk._notificationOutbox.length, 3);
  f.block = hash;
  f.disk.watches[asset].retryAt = 0;
  await f.restart().mints();
  assert.equal(f.disk._notificationOutbox.length, 4);
  assert.equal(f.disk.watches[asset], undefined);
});
