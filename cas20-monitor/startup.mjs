import { createStartupNotifier } from '../shared/startup-notifier.mjs';
import { FEATURES, REGISTRY, hex, isHash, requireValid, selector } from './events.mjs';

export const VERSION = '1.1.0';
const WINDOW_MS = 5 * 60_000;

// All four values refer to one scanned height. A failed call must never be
// presented as a closed switch or a missing administrator.
export async function readRegistry(read, block, cancelled = () => false) {
  const rows = [];
  for (const [feature, label] of [[null, '激活管理员'], ...FEATURES]) {
    if (cancelled()) return;
    const data = feature ? selector('isActivated(bytes32)') + feature.slice(2) : selector('admin()');
    try {
      const value = await read('eth_call', [{ to: REGISTRY, data }, hex(block)], raw => {
        requireValid(isHash(raw) && BigInt(raw) < (feature ? 2n : 1n << 160n));
        if (feature) return BigInt(raw) ? '🟢 已开启' : '🔴 未开启';
        return BigInt(raw) ? '0x' + raw.slice(-40) : '⚪ 尚未设置';
      });
      rows.push({ label, value });
    } catch { rows.push({ label, value: '⚠️ 未核实', failed: true }); }
  }
  return { block, rows, failed: rows.some(row => row.failed) };
}

export function startupCard({ connected, scan, gaps, registry }) {
  const failed = connected === false || scan === false || registry?.failed;
  const ready = connected && scan && registry && !gaps;
  const progress = scan === undefined ? '检查中' : scan ? '🟢 监控中' : '⚠️ 扫描重试中';
  return {
    title: 'CAS20 监控已启动',
    template: failed ? 'orange' : ready ? 'green' : 'blue',
    content: [
      '版本：' + VERSION + '｜网络：BSC Mainnet',
      '实时订阅：' + (connected === undefined ? '连接中' : connected ? '🟢 已连接' : '⚠️ 断线，HTTP 兜底'),
      '',
      '功能开放状态' + (registry ? '｜区块 ' + registry.block : '｜等待核验'),
      ...(registry?.rows ?? []).map(row => row.label + '：' + row.value),
      '',
      '新代币创建：' + progress,
      '首次铸造：' + (scan ? '随创建核验，未铸造时后台跟踪' : progress),
      '历史补查：' + (gaps === undefined ? '检查中' : gaps ? '剩余 ' + gaps + ' 个区间' : '✅ 已完成'),
      '管理员多签：提案、签名与权限状态见 cas-status',
      '详情：cas-status',
    ].join('\n'),
  };
}

export function createCasStartup({ read, sendCard, patchCard, chatId, log, now = Date.now }) {
  const progress = {};
  const until = now() + WINDOW_MS;
  let stopped = false, checking = false, retryAt = 0, timer;
  const inactive = () => stopped || now() >= until;
  const notifier = createStartupNotifier({
    now, maxAgeMs: WINDOW_MS,
    render: () => startupCard(progress),
    async send(card, opts) {
      const id = await sendCard(card.title, card.content, card.template, { ...opts, chatId });
      if (id) log('启动卡片已发送 ' + id);
      return id;
    },
    async patch(id, card) {
      await patchCard(id, card.title, card.content, card.template);
      log('启动卡片已更新 ' + id + '｜' + card.template);
    },
    onError: () => log(inactive() ? '启动卡片更新窗口结束' : '启动卡片发送或更新失败，将重试'),
  });
  function changed() {
    if (inactive() || timer) return;
    timer = setTimeout(() => {
      timer = undefined;
      if (!inactive()) void notifier.refresh();
    }, 800);
  }
  return {
    start: () => notifier.refresh(),
    subscription(connected) {
      if (inactive() || progress.connected === connected) return;
      progress.connected = connected;
      changed();
    },
    async scan(ok, state) {
      if (inactive()) return;
      const gaps = ok ? state.gaps.length : undefined;
      if (ok !== progress.scan || gaps !== progress.gaps) {
        progress.scan = ok;
        progress.gaps = gaps;
        changed();
      }
      if (!ok || checking || now() < retryAt || (progress.registry && !progress.registry.failed)) return;
      checking = true;
      try {
        const result = await readRegistry(read, state.through, inactive);
        if (!result || inactive()) return;
        progress.registry = result;
        if (result.failed) {
          retryAt = now() + 30_000;
          log('启动状态部分未核实，将在后续扫描重试');
        }
        changed();
      } finally { checking = false; }
    },
    stop() {
      stopped = true;
      clearTimeout(timer);
      notifier.stop();
    },
  };
}
