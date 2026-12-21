import { fork } from 'node:child_process';
import { formatBeijingTime } from '../shared/display-format.cjs';

export const profileUrl = 'https://flap.sh/profile/0x897168c207f09c7c2d084c5e2e2cfcb236e346ef?lang=zh';

const areas = {
  profile: '个人中心 › 导航',
  nav: '全站导航 › 更多及主菜单',
  share: '个人中心 › 资产',
  pnl: '个人中心 › 盈亏分享弹窗',
  find: '全站导航',
  search: '全站导航 › 搜索弹窗',
};
const states = {
  disabled: '入口禁用',
  visible: '入口可见',
  open: '弹窗已打开',
  ready: '弹窗已打开，分享操作已启用',
  absent: '入口未显示',
};
function identity(text) {
  const s = String(text || '')
    .replace(/\s+/g, ' ')
    .trim();
  if (/^(分享盈[亏虧]|盈[亏虧]分享|share pnl|pnl share)$/i.test(s)) return '分享盈亏';
  return s;
}
function eligible(s) {
  return (
    s.length >= 2 &&
    s.length <= 52 &&
    !/0x[a-f0-9]{4}|[$%<>[\]*\x60]|https?:|[\d.,]+\s*(万|萬|USD|BNB)|^\d|^\/\/|^重试$|^重試$|^Retry$|^Close$|^關閉$|^关闭$|^背景\s*\d|^加载|^載入|^正在/i.test(
      s,
    )
  );
}

// Keep display evidence separate from resources. A late language file may
// enrich the timeline but must never downgrade a verified control.
export function updateSignals(previous, labels, at) {
  const map = new Map(previous || []);
  for (const text of labels) {
    const name = identity(text);
    if (
      !eligible(name) ||
      name.length < 3 ||
      /^(连接钱包|連接錢包|查看更多|立即开始|立即開始|了解更多|提交申请|操作成功)$/.test(name)
    )
      continue;
    const last = map.get(name);
    if (last && at - last < 30 * 86400000) continue;
    map.delete(name);
    map.set(name, at);
  }
  return [...map].slice(-512);
}
export function signalLine(signals, name, at) {
  const first = new Map(signals || []).get(identity(name));
  return first && first <= at && at - first < 30 * 86400000
    ? '相关文案首次发现 ' + formatBeijingTime(first)
    : '';
}

export function publicTransition(previous = {}, sample, at, signals = [], staticNav = []) {
  const sections = { ...previous.sections },
    pending = { ...previous.pending },
    records = [];
  const errors = new Set(sample.issues || []);
  const nav = new Set(staticNav.map((s) => s.toLowerCase()));
  const changes = [];
  for (const [area, rows] of Object.entries(sample.sections || {})) {
    if (!areas[area] || errors.has(area)) continue;
    const entries = new Map();
    for (const [raw, status, link] of rows) {
      const name = identity(raw);
      if (!eligible(name) || !Object.hasOwn(states, status) || status === 'absent') continue;
      if (area === 'nav' && /^(搜尋|搜索|Search)$/.test(name)) continue;
      const path = /^\/[a-z0-9/_-]{1,80}$/i.test(link || '') && !link.startsWith('//') ? link : '';
      entries.set(name, { name, status, path });
    }
    if (!entries.size && area !== 'share' && area !== 'find') {
      errors.add(area);
      continue;
    }
    const before = new Map((sections[area] || []).map((x) => [x.name, x]));
    const next = new Map(before);
    for (const name of new Set([...before.keys(), ...entries.keys()])) {
      const key = area + ':' + name,
        old = before.get(name),
        current = entries.get(name);
      if (current?.status === old?.status && current?.path === old?.path) {
        delete pending[key];
        continue;
      }
      // A failed dialog or slow preview cannot demote a previously verified stage.
      if (
        old &&
        ['open', 'ready'].includes(old.status) &&
        (current?.status === 'visible' || (old.status === 'ready' && current?.status === 'open'))
      ) {
        delete pending[key];
        continue;
      }
      if (!current || (old && current.status === 'disabled')) {
        const dest = current?.status || 'absent';
        if (pending[key] !== dest) {
          pending[key] = dest;
          continue;
        }
      }
      delete pending[key];
      if (current) next.set(name, current);
      else next.delete(name);
      if (!sections[area]) continue; // first valid observation is a silent baseline
      if (
        area === 'nav' &&
        (nav.has(name.toLowerCase()) || (previous.staticNav || []).includes(name.toLowerCase()))
      )
        continue;
      const pathOnly = old && current && old.path !== current.path && old.status === current.status;
      const from = pathOnly ? old.path || '无链接' : states[old?.status || 'absent'];
      const to = pathOnly ? current.path || '无链接' : states[current?.status || 'absent'];
      changes.push({
        area,
        name,
        from,
        to,
        path: current?.path,
        verified: !pathOnly && ['open', 'ready'].includes(current?.status),
      });
    }
    sections[area] = [...next.values()];
  }
  for (const area of new Set(changes.map((x) => x.area))) {
    const items = changes.filter((x) => x.area === area);
    const first = items[0];
    const lines = items.map((x) => x.name + ' · ' + x.from + ' → ' + x.to);
    const url = first.path ? new URL(first.path, profileUrl).href : profileUrl;
    const verified = first.verified;
    const title =
      'Flap｜' + (verified ? '公开页面实测' : '入口变化') + ' · ' + areas[area] + ' · ' + first.name;
    const content = [
      '[查看' + (first.path ? '入口' : '公开个人主页') + '](' + url + ')',
      '📍 ' + areas[area],
      ...lines.slice(0, 4),
      lines.length > 4 ? '另有 ' + (lines.length - 4) + ' 项，见完整差异。' : '',
      signalLine(signals, first.name, at),
      verified ? '仅验证公开页面，无钱包交互，未提交操作。' : '',
      '🕒 ' + formatBeijingTime(at),
    ]
      .filter(Boolean)
      .join('\n');
    records.push({
      kind: 'page',
      timing: { observedAt: at },
      card: {
        title,
        content,
        template: verified ? 'green' : 'yellow',
        priority: 1,
        url,
        changes: lines,
        meta: { fullDiffLines: lines },
        skipBusinessPriorityTitle: true,
      },
    });
  }
  const issues = sample.error ? [sample.error] : [...errors];
  const state = {
    sections,
    pending,
    staticNav: sample.sections?.nav
      ? [
          ...new Set([
            ...nav,
            ...(previous.staticNav || []).filter((label) =>
              sections.nav?.some((x) => x.name.toLowerCase() === label && pending['nav:' + x.name]),
            ),
          ]),
        ]
      : previous.staticNav,
    issues,
    failures: issues.length ? (previous.failures || 0) + 1 : 0,
    lastAttempt: at,
    lastSuccess: issues.length ? previous.lastSuccess : at,
  };
  return { state, records };
}

export function createUiReader(spawn = fork) {
  const env = Object.fromEntries(
    ['PATH', 'HOME', 'LANG', 'USERPROFILE', 'LOCALAPPDATA', 'SystemRoot', 'TEMP', 'TMP']
      .filter((k) => process.env[k])
      .map((k) => [k, process.env[k]]),
  );
  let worker, pending;
  function start() {
    const child = spawn(new URL('./public-ui-worker.mjs', import.meta.url), [], {
      execArgv: [],
      env,
      stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
    });
    worker = child;
    child.on('message', (result) => {
      if (worker === child) pending?.(result);
    });
    const end = () => {
      if (worker !== child) return;
      worker = undefined;
      pending?.({ error: '浏览器超时或异常退出' });
    };
    child.once('exit', end);
    child.on('error', end);
    return child;
  }
  function stop() {
    const child = worker;
    if (!child) return;
    worker = undefined;
    pending?.({ error: '浏览器超时或异常退出' });
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        child.kill('SIGKILL');
        resolve();
      }, 3000);
      child.once('exit', () => {
        clearTimeout(timer);
        resolve();
      });
      child.kill('SIGTERM');
    });
  }
  function read(request = 'sample') {
    if (pending) throw Error('已有公开页面采样');
    const child = worker || start();
    const promise = new Promise((resolve) => {
      const timer = setTimeout(stop, 40000);
      pending = (result) => {
        clearTimeout(timer);
        pending = undefined;
        resolve(result);
      };
      child.send(request, (err) => {
        if (err && child === worker) void stop();
      });
    });
    return { promise, stop };
  }
  read.stop = stop;
  return read;
}

export function publicTracker({ snapshot, delivery, write, site, read = createUiReader(), now = Date.now }) {
  let current,
    busy,
    closed = false,
    started,
    build;
  function tick(version) {
    if (closed || busy) return;
    const at = now();
    if (started !== undefined && at - started < (version && build && version !== build ? 15000 : 60000))
      return;
    started = at;
    if (version) build = version;
    busy = Promise.resolve()
      .then(async () => {
        if (closed) return;
        current = read();
        const sample = await current.promise;
        if (closed) return;
        const observed = now();
        const previous = snapshot.publicUi;
        const nav = Object.values(snapshot.pageViews || {}).flatMap((v) =>
          v.items
            .filter((x) => x.area === '导航')
            .map((x) => x.title)
            .filter(Boolean),
        );
        const { state, records } = publicTransition(previous, sample, observed, snapshot.featureSignals, nav);
        delivery.publishViews(records, snapshot.pageViews, { publicUi: state });
        delivery.wake();
        const counts = Object.entries(state.sections)
          .map(([k, v]) => k + '=' + v.length)
          .join(' ');
        write(
          '[公开界面] ' +
            (state.issues.length ? '待复核 ' + state.issues.join('/') : '成功') +
            ' ' +
            counts +
            ' 入队 ' +
            records.length +
            ' 张，耗时 ' +
            (observed - at) +
            'ms',
        );
        const detail = site?.nextRender();
        if (detail && !closed) {
          current = read(detail);
          const result = await current.promise;
          if (closed) return;
          if (result.url === detail && result.rows?.length) site.rendered(result);
          else write('[整站] 税费详情渲染不完整，保留上次有效基线');
        }
      })
      .catch(() => write('[公开界面] 检查或保存异常，保留基线重试'))
      .finally(() => {
        current = busy = undefined;
      });
  }
  return {
    tick,
    async stop() {
      closed = true;
      await (current ? current.stop() : read.stop?.());
      await busy;
    },
  };
}
