import { recordHealth, sample, progressHealth } from '../shared/runtime-health.mjs';
import { existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createSnapshotStore } from '../shared/snapshot-store.cjs';
import { formatBeijingTime } from '../shared/display-format.cjs';
import { createReader, endpoints, HTTP, WS, subscribe } from './transport.mjs';
import { listenFeed } from '../shared/cas20-feed.mjs';
import { createScanner } from './scanner.mjs';
import { createCasStartup, readRegistry, VERSION } from './startup.mjs';

let describeAdmin = () => '管理员模块未加载';
const dir = dirname(fileURLToPath(import.meta.url));
const file = join(dir, 'snapshot.json');
const store = createSnapshotStore(file);
const adminFile = join(dir, 'admin-state.json');
const adminStore = createSnapshotStore(adminFile);
const adminSnapshot = () => existsSync(adminFile) ? adminStore.read() : {};
const log = text => console.log('[' + formatBeijingTime() + '] CAS20 ' + text);
function summary(s) {
  return 'v' + VERSION + '｜实时已查至 ' + (s.through ?? '未知') + '｜最近成功 ' + formatBeijingTime(s.checkedAt)
    + (typeof s.subscribed === 'boolean' ? '｜上次扫描时 ' + (s.subscribed ? 'WSS 在线' : 'HTTP 兜底') : '')
    + '｜补查区间 ' + (s.gaps?.length ?? 0) + '｜待首次铸造 ' + Object.keys(s.watches || {}).length
    + '｜核验重试 ' + Object.values(s.watches || {}).filter(w => w.failures).length
    + '｜进度 ' + progressHealth(s.advancedAt, s.scanFailures, 15000)
    + '｜扫描耗时 P95 ' + (s.performance?.timingsMs?.live?.p95 ?? '待采样') + 'ms'
    + (s.lastEvent ? '｜最近事件 ' + s.lastEvent.source + ' 区块 ' + s.lastEvent.block
      + ' 核验 ' + (s.lastEvent.verified - s.lastEvent.found) + 'ms' : '')
    + '｜待发 ' + (s._notificationOutbox?.length ?? 0);
}

async function probe() {
  const read = createReader({ urls: endpoints(process.env.CAS20_RPC_URLS || HTTP, 'https:') });
  const scanner = createScanner({ read, persist() {}, deliver() { throw Error('只读模式'); } });
  await scanner.live();
  log(summary(scanner.state));
  const result = await readRegistry(read, scanner.state.through);
  for (const { label, value } of result.rows) log(label + '：' + value);
  if (result.failed) process.exitCode = 1;
}

async function run() {
  // Only the service loads the shared credentials. The probe and offline
  // status command never initialize the Feishu client or modify state.
  const { sendCard, patchCard } = await import('../shared/feishu-client.mjs');
  const urls = endpoints(process.env.CAS20_WS_URLS || WS, 'wss:');
  const read = createReader({ urls: endpoints(process.env.CAS20_RPC_URLS || HTTP, 'https:'),
    directory: join(dir, '..', '.rpc-cooldowns') });
  const scanner = createScanner({
    read, initial: existsSync(file) ? store.read() : {}, persist: next => store.write(next),
    startBlock: process.env.CAS20_START_BLOCK ? Number(process.env.CAS20_START_BLOCK) : undefined,
    async deliver(card, opts) {
      try {
        return await sendCard(card.title, card.content, card.template, { ...opts, chatId: process.env.CAS20_CHAT_ID });
      } catch { throw Error('飞书投递失败'); }
    },
    onError: () => log('飞书投递失败，已保留待发卡片'),
  });
  const startup = createCasStartup({ read, sendCard, patchCard, chatId: process.env.CAS20_CHAT_ID, log });
  let stopped = false, online = false, timer, scanning = false, again = false;
  // Independent cursor, retries and delivery. Nothing in the live lane awaits
  // Safe, the optional local feed or an administrator snapshot write.
  let admin, feed, accepting = false, busy = false, nextAdmin = 0, seenChange, adminFailures = 0;
  const inbox = [];
  function adminFlush() { void admin.drain().catch(() => log('管理员待发快照写入失败')); }
  async function workAdmin() {
    if (!admin || busy || stopped) return;
    busy = true;
    try {
      const { through, adminChange, checkedAt } = scanner.state;
      if (through && Date.now() - checkedAt < 30_000 && (Date.now() >= nextAdmin || seenChange !== adminChange?.id)) {
        seenChange = adminChange?.id;
        try {
          if (adminChange?.block > through && adminChange.admin !== admin.state.admin) {
            accepting = false;
            await feed?.update(null);
            seenChange = undefined;
            return;
          }
          const safe = await admin.scan(through, adminChange, async () => {
            accepting = false;
            await feed?.update(null);
          });
          if (stopped) return;
          if (!feed) feed = await listenFeed({ failure: () => log('本机多签转发异常'), receive(msg) {
            if (inbox.length >= 12 || stopped) return;
            inbox.push(msg);
            void workAdmin();
          } });
          if (stopped) { feed.close(); return; }
          await feed.update(safe);
          accepting = !!safe;
          if (adminFailures || !nextAdmin) log(describeAdmin(admin.state));
          adminFailures = 0;
          nextAdmin = Date.now() + 6000;
        } catch {
          if (++adminFailures === 1 || adminFailures % 10 === 0) log('管理员核验或本机转发失败，保留进度独立重试');
          nextAdmin = Date.now() + Math.min(30_000, adminFailures * 5000);
        }
      }
      if (!accepting) inbox.length = 0;
      while (inbox.length && !stopped) await admin.receive(inbox.shift());
    } catch { log('管理员提案处理异常，等待下一轮'); }
    finally { busy = false; adminFlush(); }
  }
  try {
    const module = await import('./admin.mjs');
    describeAdmin = module.describeAdmin;
    admin = module.createAdmin({ read, initial: adminSnapshot(), persist: next => adminStore.write(next),
      sendCard, patchCard, chatId: process.env.CAS20_CHAT_ID, log });
    adminFlush();
  } catch { log('管理员模块或快照加载异常，已保留文件，主监控继续运行'); }
  let catchingUp = false, failures = 0, processing = false;
  const hints = new Map();
  const flush = () => scanner.drain().catch(() => log('投递快照写入失败'));
  async function live() {
    if (stopped) return;
    if (scanning) { again = true; return; }
    scanning = true;
    clearTimeout(timer);
    const startedAt = Date.now();
    try {
      await scanner.live(online);
      const s = scanner.state;
      void workAdmin();
      recordHealth(dir, s.performance, { cursor: s.through, online, gaps: s.gaps.length,
        retries: Object.values(s.watches).filter(w => w.failures).length, pending: s._notificationOutbox?.length || 0 });
      if (failures) log('实时扫描恢复');
      failures = 0;
    } catch (err) {
      if (++failures === 1 || failures % 10 === 0) {
        log('实时扫描失败 ' + failures + ' 次，保留进度。' + err.message);
        try { await scanner.noteFailure(failures); } catch { log('异常状态写入失败，保留上次进度'); }
      }
    } finally {
      sample('live', Date.now() - startedAt);
      scanning = false;
      void flush();
      void startup.scan(failures === 0, scanner.state).catch(() => log('启动状态核验异常'));
      const pause = failures ? Math.min(30_000, 1000 * 2 ** Math.min(failures, 5)) : Math.max(500, 3000 - (Date.now() - startedAt));
      if (!stopped) timer = setTimeout(live, again ? 250 : pause);
      again = false;
    }
  }
  async function processHints() {
    if (processing) return;
    processing = true;
    while (hints.size && !stopped) {
      const [id, item] = hints.entries().next().value;
      hints.delete(id);
      try { await scanner.hint(item.log, item.found); void flush(); void workAdmin(); }
      catch { void live(); }
    }
    processing = false;
  }
  const close = subscribe({ urls, status(connected) {
    online = connected;
    startup.subscription(connected);
    log(online ? 'BSC 主网事件订阅就绪' : '订阅断线，切换 HTTP 补查');
    void live();
  }, hint(item) {
    if (!item || item.removed || !scanner.state.next || hints.size >= 64) return void live();
    hints.set(item.blockHash + ':' + item.logIndex, { log: item, found: Date.now() });
    void processHints();
  } });
  let retryGap = 0, retryMint = 0;
  const background = setInterval(async () => {
    void flush();
    if (catchingUp || processing || stopped) return;
    catchingUp = true;
    try {
      if (Date.now() >= retryGap && scanner.state.gaps?.length) {
        try { await scanner.backfill(); }
        catch { log('历史补查失败，保留缺口'); retryGap = Date.now() + 3000; }
      }
      if (!stopped && !processing && Date.now() >= retryMint) {
        try {
          const blocked = await scanner.mints();
          if (blocked) log('首次铸造独立重试 ' + blocked + ' 个代币，其他进度已提交');
          retryMint = Date.now() + 15_000;
        }
        catch { log('首次铸造补查失败，保留进度'); retryMint = Date.now() + 60_000; }
      }
    } finally { catchingUp = false; void flush(); }
  }, 3000);
  const heartbeat = setInterval(() => log((online ? 'WSS 在线｜' : 'HTTP 兜底｜') + summary(scanner.state)
    + '｜' + describeAdmin(admin?.state)), 300_000);
  function stop() {
    stopped = true;
    startup.stop();
    feed?.close();
    clearInterval(heartbeat);
    clearInterval(background);
    clearTimeout(timer);
    close();
  }
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  void startup.start();
  void flush();
  void live();
}

if (process.argv.includes('--status')) {
  log(existsSync(file) ? summary(store.read()) : '尚无快照');
  try { log((await import('./admin.mjs')).describeAdmin(adminSnapshot())); }
  catch { log('管理员模块或快照加载异常'); }
}
else if (process.argv.includes('--probe')) await probe();
else await run();
