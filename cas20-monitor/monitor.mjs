import { recordHealth, sample, progressHealth } from '../shared/runtime-health.mjs';
import { existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createSnapshotStore } from '../shared/snapshot-store.cjs';
import { formatBeijingTime } from '../shared/display-format.cjs';
import { createReader, endpoints, HTTP, WS, subscribe } from './transport.mjs';
import { createScanner } from './scanner.mjs';
import { createCasStartup, readRegistry, VERSION } from './startup.mjs';

const dir = dirname(fileURLToPath(import.meta.url));
const file = join(dir, 'snapshot.json');
const store = createSnapshotStore(file);
const log = text => console.log('[' + formatBeijingTime() + '] CAS20 ' + text);
function summary(s) {
  return 'v' + VERSION + '｜实时已查至 ' + (s.through ?? '未知') + '｜最近成功 ' + formatBeijingTime(s.checkedAt)
    + (typeof s.subscribed === 'boolean' ? '｜上次扫描时 ' + (s.subscribed ? 'WSS 在线' : 'HTTP 兜底') : '')
    + '｜补查区间 ' + (s.gaps?.length ?? 0) + '｜待首次铸造 ' + Object.keys(s.watches || {}).length
    + '｜核验重试 ' + Object.values(s.watches || {}).filter(w => w.failures).length
    + '｜进度 ' + progressHealth(s.advancedAt, s.scanFailures, 15000)
    + '｜扫描耗时 P95 ' + (s.performance?.timingsMs?.live?.p95 ?? '待采样') + 'ms'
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
      const pause = failures ? Math.min(30_000, 1000 * 2 ** Math.min(failures, 5)) : online ? 15_000 : 4000;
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
      try { await scanner.hint(item); void flush(); }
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
    hints.set(item.blockHash + ':' + item.logIndex, item);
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
  const heartbeat = setInterval(() => log((online ? 'WSS 在线｜' : 'HTTP 兜底｜') + summary(scanner.state)), 300_000);
  function stop() {
    stopped = true;
    startup.stop();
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

if (process.argv.includes('--status')) log(existsSync(file) ? summary(store.read()) : '尚无快照');
else if (process.argv.includes('--probe')) await probe();
else await run();
