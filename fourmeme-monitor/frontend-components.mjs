// A component can be stable while another part of the same page is hydrating.
// Compare functional labels only. No raw DOM, form values or account data.
const groups = new Map(Object.entries({
  导航: 'navigation', 选项卡: 'tabs', 标题: 'headings', 页面链接: 'links',
  模板: 'catalogue', 可选模板: 'presets', 公告: 'articles', 活动: 'events',
  嵌入服务: 'embed', 说明: 'description', 模式结构: 'openForm', 按钮: 'buttons',
  面板字段: 'panel', 开关数量: 'switches', 输入框: 'inputs', 字段: 'labels',
}));
export function componentOf(signal, kind) {
  const [prefix, value = ''] = signal.split('：', 2);
  if (prefix === '页面控件') {
    if (/^(Search|搜尋|搜索)$/i.test(value)) return 'search';
    if (/^(Filters?|篩選|筛选)$/i.test(value)) return 'filters';
    if (/^(Grid layout|List layout|網格布局|列表布局)$/i.test(value)) return 'layout';
    if (/^(All Tokens?|Normal Tokens?|Tax Tokens?|全部代幣|普通代幣|Tax 代幣|Open Four|Featured|精選)$/i.test(value)) return 'categories';
    return 'toolbar';
  }
  if (/^筛选(字段|控件)$/.test(prefix)) return 'filter:' + value.split(' / ')[0];
  if (prefix === '栏目控件') return 'column:' + value.split(' / ')[0];
  if (prefix === '表单字段') return /^(?:開放模式|开放模式|Open(?: Mode)?) \//i.test(value) ? 'openForm' : 'form';
  if (prefix === '功能') return kind === 'token' && /^(Buy|Sell|買入|賣出|买入|卖出)$/i.test(value) ? 'trade' : 'actions';
  return groups.get(prefix) || 'other';
}

const split = (signals, kind) => {
  const parts = new Map();
  for (const signal of signals) {
    const id = componentOf(signal, kind);
    if (!parts.has(id)) parts.set(id, []);
    parts.get(id).push(signal);
  }
  return parts;
};

// Executed in the browser. Watch structural changes, never live price text.
// The watchdog also covers CSS transitions and an already-mounted component.
export function waitForComponent({ ms, search }) {
  return new Promise(resolve => {
    const root = document.querySelector('main') || document.body;
    if (!root) return setTimeout(resolve, ms);
    const finish = () => { observer.disconnect(); clearTimeout(timer); resolve(); };
    const observer = new MutationObserver(records => {
      if (search) {
        if ([...root.querySelectorAll('input')].some(el => /search|搜尋|搜索/i.test(el.placeholder || el.type))) finish();
      } else if (records.some(r => r.type === 'attributes' || [...r.addedNodes].some(el =>
        el.nodeType === 1 && !el.closest('table,[data-token],[data-index]') &&
        (el.matches('button,input,a,h1,h2,h3,iframe,[role=tab]') || el.querySelector('button,input,a,h1,h2,h3,iframe,[role=tab]'))))) finish();
    });
    const timer = setTimeout(finish, ms);
    observer.observe(root, { childList: true, subtree: true, attributes: true, attributeFilter: ['aria-busy', 'hidden'] });
  });
}

const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
const details = new Set(['presets', 'openForm']);
export async function captureComponents(read, normalize, previous = [], {
  now = Date.now, sleep = delay, wait = ({ ms }) => sleep(ms), budgetMs = 9000, deadline = Infinity,
} = {}) {
  const started = now(), samples = new Map(), firstSeen = {};
  let first, waitingSince, reads = 0, prior;
  for (;;) {
    const raw = await read();
    const at = now();
    reads++;
    let page;
    try { page = normalize(raw); }
    catch (error) {
      // A challenge, redirect or unrecognizable page must never prove a removal.
      if (at - started >= 10000 || first != null && at - first >= budgetMs) throw error;
      samples.clear();
      await sleep(200);
      continue;
    }
    first ??= at;
    prior ??= split(previous, page.kind);
    const current = split(page.signals, page.kind);
    const required = new Set([...prior.keys(), ...current.keys(), ...samples.keys(), ...(raw.componentHints?.expected || []), ...(raw.componentHints?.unknown || [])]);
    const blocked = new Set(raw.componentHints?.unknown || []);
    const states = {}, missing = [], unstable = [];
    const fullWait = at - first >= budgetMs;
    for (const id of required) {
      if (page.kind === 'create' && details.has(id)) continue; // verified after the tab click
      const values = current.get(id) || [];
      if (values.length) firstSeen[id] ??= at - started;
      const key = JSON.stringify([values, blocked.has(id), id === 'search' && raw.componentHints?.searchInput]);
      const last = samples.get(id);
      const streak = last?.key === key ? last.streak + 1 : 1;
      samples.set(id, { key, streak });
      const lost = (prior.get(id) || []).some(v => !values.includes(v));
      const absent = !values.length;
      const partial = blocked.has(id);
      const splitSearch = id === 'search' && raw.componentHints?.searchInput != null && !!values.length !== raw.componentHints.searchInput;
      const needsProof = lost || absent || partial || splitSearch;
      const uncertain = partial || (needsProof && (!fullWait || raw.componentHints?.loading));
      if (needsProof) missing.push(id);
      if (streak < 3) unstable.push(id);
      states[id] = uncertain || streak < 3 ? 'UNKNOWN' : absent ? 'ABSENT' : 'PRESENT';
    }
    const stable = at - first >= 1500;
    // A feature seen only during hydration is not the reference for a
    // removal. Drop its temporary group when it was never committed.
    for (const id of samples.keys()) {
      if (!prior.has(id) && !current.has(id) && !raw.componentHints?.expected?.includes(id) && !blocked.has(id)) samples.delete(id);
    }
    if (stable && (at + 1000 >= deadline || fullWait || (!unstable.length && !missing.length))) {
      if (!Object.values(states).some(status => status !== 'UNKNOWN')) throw Error('页面组件均未就绪，保留旧基线');
      raw.componentCheck = { states, firstSeen, reads, elapsedMs: at - started,
        waitMs: waitingSince == null ? 0 : at - waitingSince, unstable, missing };
      return raw;
    }
    if (stable && missing.length) {
      waitingSince ??= at;
      const ms = Math.min(850, first + budgetMs - at);
      await wait({ ms, search: missing.length === 1 && missing[0] === 'search' && !raw.componentHints?.searchInput });
      // Feed mutations must not turn the observer into a busy loop.
      if (now() - at < 200) await sleep(200 - (now() - at));
    } else await sleep(Math.max(250, first + 1000 - at));
  }
}

// The parent is the sole owner of committed signals. An inconclusive component
// cannot advance a removal streak or discard an existing detail URL.
export function reconcileComponents(old, data, check) {
  if (!check) return;
  const { states, unstable = [] } = check;
  const unknown = new Set(Object.keys(states).filter(id => states[id] === 'UNKNOWN'));
  data.components = check;
  if (!unknown.size) return;
  check.unresolvedRounds = Object.fromEntries([...unknown].map(id =>
    [id, (old?.components?.unresolvedRounds?.[id] || 0) + 1]));
  const part = signal => componentOf(signal, data.kind);
  const current = data.signals.filter(s => {
    const id = part(s);
    // Named rows can arrive independently while another title is missing.
    // Form shells and transient controls are not positive evidence.
    return !unstable.includes(id) && (!unknown.has(id) || id === 'events' || id === 'catalogue');
  });
  // A rejected provisional label must not create a detail task on its own.
  if (data.signalUrls) data.signalUrls = Object.fromEntries(current
    .filter(s => data.signalUrls[s]).map(s => [s, data.signalUrls[s]]));
  const retained = (old?.signals || []).filter(s => unknown.has(part(s)));
  data.signals = [...new Set([...current, ...retained])].sort();
  for (const s of retained) {
    if (old.signalUrls?.[s]) (data.signalUrls ||= {})[s] = old.signalUrls[s];
  }
  if (unknown.has('actions') && old?.exampleToken) data.exampleToken = old.exampleToken;
}
