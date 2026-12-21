// Server-rendered controls are observable. A shared chunk or dictionary entry alone
// can only be evidence of a possible feature, never of a live control.
const routes = {
  '/bnb/castore': '机制模板',
  '/launch': '税收代币创建',
  '/create': '无税代币创建',
};
const clean = (s) =>
  String(s || '')
    .replace(/\s+/g, ' ')
    .trim();
const label = (el) => clean(el?.getAttribute('aria-label') || el?.textContent);
const important =
  /限制|限额|最低|最高|费用|費用|手[续續][费費]|[税稅]|分[红紅]|支付|支持|可交易|专属|[创創]建|回[购購]|启用|禁用|開放|开放|暂停|Gas|Agent ID|Mint|Launcher|Vault|金[库庫]|合约地址/i;
const volatile =
  /(?:报价中|秒后刷新|秒後刷新|倒计时|倒計時|距结束|即时报价|行情更新|还剩\s*\d|剩余\s*\d|\d{1,2}:\d{2}:\d{2}|^第\s*\d+\s*名)|^(?:余额|餘額|市值|成交量|交易量|持有人数|排名|倒计时|剩余时间|收盘价|最新报价|当前价格|價格|24h|balance|volume|market cap|price\b|loading|加载中|正在获取|正在載入|连接钱包|連接錢包|connect wallet)|^0x[\da-f]{3,}[…\.]+|^\d+[:分]\d+|^[\d.,\s]+(?:%|BNB|USDT|USD)?$/i;
const identity = (value) =>
  /^[a-z][\w:-]{1,80}$/i.test(value || '') && !/^(?:radix-|headlessui-|_?r[:_]|:r|react-)/i.test(value)
    ? value
    : '';
const get = (e, name) => clean(e.getAttribute(name));
const onOff = (v) => ({ true: '开', false: '关' })[v] || v;
const featured = '精选金库模板';

function target(raw, page) {
  if (!raw || /^(?:#|mailto:|tel:|javascript:|data:|\/cdn-cgi\/l\/email-protection)/i.test(raw)) return '';
  try {
    const u = new URL(raw, page);
    if (u.protocol !== 'https:' || u.username || u.password || u.pathname.startsWith('/cdn-cgi/')) return '';
    for (const k of [...u.searchParams.keys()]) {
      if (/^(?:utm_.+|timestamp|ts|cacheBust|_rsc|ref|nonce|session|access_token|signature)$/i.test(k))
        u.searchParams.delete(k);
    }
    return u.href;
  } catch {
    return '';
  }
}

export function pageView(document, url) {
  if (!url) return;
  const route = new URL(url, 'https://flap.sh').pathname.toLowerCase();
  const name = routes[route];
  if (!name) return;
  const store = route === '/bnb/castore';
  const items = new Map(),
    labels = new Map();
  const root = document.body?.childElementCount ? document.body : document;
  for (const e of root.querySelectorAll('label[for]')) labels.set(get(e, 'for'), label(e));
  let area = '页面',
    lastLabel = '',
    count = 0,
    controls = 0;
  const remember = (key, item) => {
    if (!items.has(key)) items.set(key, { key, ...item });
  };
  const cardSelector = '[data-ca-vault-card="true"],[data-ca-agent-id-card="true"]';
  const cards = new Set(store ? root.querySelectorAll(cardSelector) : []);
  const selector =
    'h1,h2,h3,h4,p,label,a,button,span,div,[role=button],[role=tab],[role=switch],[role=slider],input,textarea,select,summary,li,[data-ca-vault-card],[data-ca-agent-id-card]';
  for (const el of root.querySelectorAll(selector)) {
    // Next.js streams the finished route in a hidden S:n segment.
    if (
      el.closest(
        'template,noscript,script,[hidden]:not([id^="S:"]),[aria-hidden=true],footer,[role=timer],[aria-busy=true]',
      )
    )
      continue;
    const tag = el.localName;
    if (el.closest('[data-dynamic],[data-live-price],[role=status]')) continue;
    if (get(el, 'role') !== 'slider' && /display\s*:\s*none/i.test(get(el, 'style'))) continue;
    if (cards.has(el)) {
      const title = label(el.querySelector('h3'));
      if (!title) continue;
      const href = target(get(el, 'href') || el.querySelector('a[href]')?.getAttribute('href'), url);
      const id =
        get(el, 'data-factory') ||
        get(el, 'data-factory-address') ||
        get(el.querySelector('img') || el, 'alt') ||
        title;
      const text = [...el.querySelectorAll('p')]
        .map(label)
        .filter((t) => t && !volatile.test(t))
        .join(' ');
      remember('featured:' + id, { area: featured, title, href, text, rank: ++count });
      continue;
    }
    if (store && el.parentElement?.closest('[data-ca-vault-card],[data-ca-agent-id-card],a[href]')) continue;
    const id = identity(el.id);
    const role = get(el, 'role');
    const leaf = (tag === 'span' || tag === 'div') && !role;
    if (leaf && (el.childElementCount || el.parentElement?.closest('h1,h2,h3,h4,p,label,summary,li'))) continue;
    const title = label(el);
    if (leaf && (!important.test(title) || /(?:余额|餘額|市值|最新报价|交易量|24h|加载中|載入中)/i.test(title)))
      continue;
    if (/^h[1-4]$/.test(tag)) {
      lastLabel = '';
      if (!title || volatile.test(title)) continue;
      area = title.replace(/\*$/, '');
      remember('heading:' + (tag === 'h1' ? tag : id || area), { area: '页面', title, kind: '标题' });
      continue;
    }
    if (tag === 'label') lastLabel = title;
    if (['input', 'textarea', 'select'].includes(tag) || ['switch', 'slider'].includes(role)) {
      const type = get(el, 'type');
      if (type === 'hidden') continue;
      controls++;
      const field =
        labels.get(el.id) ||
        label(el.closest('label')) ||
        get(el, 'aria-label') ||
        (role === 'switch' && title) ||
        lastLabel ||
        id ||
        get(el, 'placeholder');
      if (!field || volatile.test(field)) continue;
      let value = get(el, 'aria-valuenow');
      if (type === 'number' || type === 'range' || /^-?\d+(?:\.\d+)?%$/.test(get(el, 'value')))
        value ||= get(el, 'value');
      if (type === 'radio' || type === 'checkbox') value = el.hasAttribute('checked') ? '选中' : '未选中';
      if (tag === 'select')
        value = [...el.querySelectorAll('option')]
          .map((o) => (o.hasAttribute('selected') ? '默认 ' : '') + label(o))
          .join('、');
      const attrs = {
        默认值: value,
        最小值: get(el, 'min') || get(el, 'aria-valuemin'),
        最大值: get(el, 'max') || get(el, 'aria-valuemax'),
        步长: get(el, 'step'),
        提示: get(el, 'placeholder'),
        必填: el.hasAttribute('required') || get(el, 'aria-required') === 'true' ? '是' : '否',
        开关: onOff(get(el, 'aria-checked')),
        状态: el.hasAttribute('disabled') || get(el, 'aria-disabled') === 'true' ? '禁用' : '可用',
      };
      // Launch renders the percentage input and the slider bounds separately.
      const key = 'field:' + (id || area + '/' + field);
      const prior = items.get(key);
      if (prior && role === 'slider') {
        for (const k of ['最小值', '最大值', '步长', '默认值']) prior.attrs[k] ||= attrs[k];
      } else remember(key, { area, title: field, attrs, kind: '控件' });
      continue;
    }
    if (!title || volatile.test(title) || title.length > 600) continue;
    if (tag === 'label' && (get(el, 'for') || el.querySelector('input,textarea,select'))) continue;
    if (tag === 'li' && el.querySelector('a,p,button')) continue;
    if (el.parentElement?.closest('button,[role=button],a')) continue;
    if (tag === 'a' && /email-protection/.test(get(el, 'href'))) continue;
    if (tag === 'a' && /^(?:https?:)?\/\//i.test(get(el, 'href')) && !target(get(el, 'href'), url)) continue;
    const section = el.closest('nav,header') ? '导航' : area;
    const copy = leaf || ['p', 'li'].includes(tag);
    const href = target(get(el, 'href'), url);
    const key = [section, tag, id || title].join('/');
    const kind = copy ? '说明' : tag === 'a' ? '入口' : tag === 'label' ? '标签' : '按钮';
    const attrs = {};
    if (kind === '按钮') {
      attrs.状态 = el.hasAttribute('disabled') || get(el, 'aria-disabled') === 'true' ? '禁用' : '可用';
      attrs.开关 = onOff(get(el, 'aria-pressed'));
    }
    remember(key, { area: section, title, href, kind, attrs });
  }
  // A standalone label above a percentage field is also the field's name.
  const controlsByLabel = new Set(
    [...items.values()].filter((x) => x.kind === '控件').map((x) => x.area + '/' + x.title),
  );
  const entries = [...items.values()].filter(
    (x) => x.kind !== '标签' || !controlsByLabel.has(x.area + '/' + x.title),
  );
  return { version: 1, route, name, count, controls, items: entries };
}

export function partialPage(view, previous) {
  if (!view) return '';
  const store = view.route === '/bnb/castore';
  const size = store ? view.count : view.controls;
  const base = store ? previous?.count : previous?.controls;
  if (!size || (base >= 6 && size * 2 < base))
    return view.name + (store ? '精选入口' : '表单控件') + '缺失或大幅减少，保留完整基线';
  return '';
}

const byKey = (view) => new Map(view.items.map((item) => [item.key, item]));
const matchGroup = (x) => x.area + '/' + x.kind;

export function compareViews(previous, current) {
  if (!previous || !current || previous.version !== current.version || previous.route !== current.route)
    return [];
  const after = byKey(current);
  // A renamed heading should not turn its unchanged descendants into additions.
  const renamed = new Map();
  for (const x of previous.items) {
    const next = after.get(x.key);
    if (x.kind === '标题' && next && next.title !== x.title)
      renamed.set(x.title.replace(/\*$/, ''), next.title.replace(/\*$/, ''));
  }
  if (renamed.size)
    previous = {
      ...previous,
      items: previous.items.map((x) => {
        const area = renamed.get(x.area);
        return area ? { ...x, area, key: x.key.replace(x.area + '/', () => area + '/') } : x;
      }),
    };
  const before = byKey(previous);
  const removed = previous.items.filter((x) => !after.has(x.key));
  const added = current.items.filter((x) => !before.has(x.key));
  const changes = [];
  const emit = (x, field, from, to, action = '修改') => {
    const rank = x.rank ? '第 ' + x.rank + ' 位' : '';
    const title = field === '名称' || x.kind === '说明' ? x.kind || '入口' : x.title;
    const location = [x.area, rank, title, field === '名称' ? '' : field].filter(Boolean).join(' › ');
    changes.push({
      location,
      from,
      to,
      action,
      href: action === '移除' ? '' : x.href,
      name: x.title,
      important:
        !!x.href ||
        important.test(location + from + to) ||
        ['最大值', '最小值', '开关', '状态', '必填'].includes(field),
    });
  };
  for (const x of current.items) {
    let old = before.get(x.key);
    if (!old) {
      // Pair a changed label only if this section has one unambiguous replacement.
      const candidates = removed.filter((o) => matchGroup(o) === matchGroup(x));
      if (
        !x.rank &&
        ['说明', '按钮', '入口', '标签'].includes(x.kind) &&
        candidates.length === 1 &&
        added.filter((o) => matchGroup(o) === matchGroup(x)).length === 1 &&
        (x.kind === '说明' || (x.href && x.href === candidates[0].href))
      ) {
        old = candidates[0];
        removed.splice(removed.indexOf(old), 1);
      } else {
        const info =
          x.kind === '说明'
            ? x.title
            : x.text || (x.attrs?.默认值 ? '默认 ' + x.attrs.默认值 : x.kind) || '精选展示';
        emit(x, '', '无', info, '新增');
        continue;
      }
    }
    if (old.title !== x.title) emit(x, '名称', old.title, x.title);
    if (old.href !== x.href) emit(x, '跳转地址', old.href || '无', x.href || '无');
    if (old.text !== x.text) emit(x, '说明', old.text || '无', x.text || '无');
    for (const key of new Set([...Object.keys(old.attrs || {}), ...Object.keys(x.attrs || {})])) {
      const l = old.attrs?.[key],
        r = x.attrs?.[key];
      if (l !== r) emit(x, key, l || '未设置', r || '未设置');
    }
  }
  for (const x of removed) {
    emit(x, '', x.rank ? '精选展示' : x.kind === '说明' ? x.title : x.kind, x.rank ? '移出精选' : '移除', '移除');
  }
  return changes;
}

const configNames = {
  buyFee: '买入费',
  sellFee: '卖出费',
  feeBps: '费用（基点）',
  minDividendBps: '最低分红（基点）',
  maxDividendBps: '最高分红（基点）',
  dividendBps: '分红（基点）',
  contractAddress: '合约地址',
  maxAmount: '最大数量',
  minAmount: '最小数量',
  usePermit: '使用许可',
  showInCAStore: '商店展示',
  fee: '费用',
  supportSubscription: '支持订阅',
  supportSub: '支持订阅',
  totalAmount: '总数量',
  enabled: '启用',
  buyTax: '买入税',
  sellTax: '卖出税',
  feeRate: '费率',
  factory: '工厂地址',
};
const literal = (v) =>
  /^(?:0x[\da-f]{40}|-?\d+(?:\.\d+)?|true|false|![01])$/i.test(String(v).replace(/^["']|["']$/g, ''));
function readable(v) {
  const raw = String(v).replace(/^["']|["']$/g, '');
  return { '!0': '开', '!1': '关', true: '开', false: '关' }[raw] || (/^0x/i.test(raw) ? raw.toLowerCase() : raw);
}

export function compareVaultConfigs(oldConfigs, newConfigs) {
  function index(rows) {
    const result = new Map();
    for (const { fields, numericVersion } of rows) {
      const name = [fields.id, fields.factory, fields.descriptionI18nKey, fields.name].find((v) =>
        /^["'](?:0x[\da-fA-F]{40}|[\w.-]{3,})["']$/.test(v || ''),
      );
      if (!name) continue;
      const key = readable(name);
      // Older snapshots parsed numbers like 125 as 1. Never announce a change
      // from an ambiguous legacy 0/1 while cached chunks roll over.
      const values = numericVersion === 2 ? fields : Object.fromEntries(
        Object.entries(fields).filter(([, value]) => !/^[01]$/.test(value)),
      );
      const prior = result.get(key);
      if (prior === undefined) result.set(key, values);
      else if (JSON.stringify(prior) !== JSON.stringify(values)) result.set(key, null);
    }
    return result;
  }
  const before = index(oldConfigs),
    out = [];
  for (const [name, fields] of index(newConfigs)) {
    const old = before.get(name);
    if (!old || !fields) continue;
    const fieldChanges = [];
    for (const key of Object.keys(configNames)) {
      const oldVal = old[key],
        newVal = fields[key];
      if (literal(oldVal) && literal(newVal) && readable(oldVal) !== readable(newVal))
        fieldChanges.push({ key, oldVal, newVal });
    }
    if (fieldChanges.length) out.push({ name, type: 'modified', fieldChanges });
  }
  return out;
}

const hints =
  /Launcher|launchpad|whitelist|allowlist|airdrop|eligibility|tradeRestriction|feeRate|mint|refund|withdraw|buyback|dividend|agentId|税率|销毁|白名单|交易限制|退款|回购|分红|发射台|费率|领取代币/i;
const action =
  /(?:^|\.)(?:mint|claim|refund|withdraw|redeem|buyback|deposit|launch|create|enable|bind|stake|burn|title|reviewTitle|label|name|.*mode|.*limit|.*rate)$/i;
const escape = (s) =>
  clean(s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/([\\*_\[\]\x60])/g, '\\$1');
function shorten(s, limit = 98) {
  const chars = Array.from(clean(s));
  return escape(chars.length > limit ? chars.slice(0, limit).join('') + '…' : s);
}
const link = (title, url) => '[' + escape(title) + '](' + url.replace(/\(/g, '%28').replace(/\)/g, '%29') + ')';

function resourceSignals(meta, visible, signals) {
  for (const d of meta.i18nDiffs || []) {
    const value = clean(d.newValue || d.value);
    if (
      !value ||
      volatile.test(value) ||
      d.type === 'removed' ||
      visible.has(value) ||
      (value.length >= 6 && [...visible].some((v) => v.includes(value))) ||
      /(?:^|\.)(errors?|loading|pending|unknown|confirmed)(\.|$)/i.test(d.key)
    )
      continue;
    if (!hints.test(d.key + ' ' + value) || (!action.test(d.key) && !important.test(value))) continue;
    if (/agentId/i.test(d.key) && [...visible].some((v) => /Agent ID/i.test(v))) continue;
    if (/launcherMainnetAction/i.test(d.key) && !action.test(d.key)) continue;
    const group = /launcherMainnetAction/i.test(d.key) ? 'Launcher 主网操作' : '功能文案';
    const entry =
      d.type === 'modified' ? shorten(d.oldValue, 52) + ' → ' + shorten(value, 52) : shorten(value, 64);
    signals.set('lang:' + d.key + ':' + value, { group, entry });
  }
  const add = (group, entry) => signals.set(group + entry, { group, entry });
  for (const d of meta.assetStats?.jsTextDiffs || []) {
    const text = clean(d.text);
    if (
      d.type === 'added' &&
      !visible.has(text) &&
      !volatile.test(text) &&
      text.length <= 110 &&
      /[\u4e00-\u9fff]/.test(text) &&
      /开通|上线|白名单|开放|手续费|交易限制|专属模式|创建费用|领取代币|新玩法|开放创建/.test(text) &&
      !/[{}<>;\x60]/.test(text) &&
      ![...visible].some((v) => v.includes(text))
    )
      add('功能文案', shorten(text));
  }
  for (const change of meta.metadataSchemaDiffs || []) {
    if (!change.added.length && !change.removed.length) continue;
    const fields = [
      change.added.length && '新增 ' + change.added.join('、'),
      change.removed.length && '移除 ' + change.removed.join('、'),
    ].filter(Boolean);
    add('元数据字段', shorten(fields.join('，')));
  }
  for (const v of meta.assetStats?.vaultDiffs || []) {
    for (const d of v.fieldChanges || []) {
      if (configNames[d.key] && literal(d.oldVal) && literal(d.newVal))
        add(
          '金库配置',
          shorten(v.name) +
            ' ' +
            configNames[d.key] +
            ' ' +
            escape(readable(d.oldVal)) +
            ' → ' +
            escape(readable(d.newVal)),
        );
    }
  }
  for (const d of meta.assetStats?.configDiffs || []) {
    const featureFlag =
      /^(enable|allow|support|disable)[A-Z]\w{2,60}$/.test(d.field) &&
      /launch|vault|subscription|tax|dividend|mint|pancake|refund|claim|cas20|swap|permit|whitelist|agent/i.test(
        d.field,
      );
    const name = Object.hasOwn(configNames, d.field) ? configNames[d.field] : featureFlag && d.field;
    if (!name || /^(enabled|factory|showInCAStore)$/.test(d.field) || !literal(d.newVal)) continue;
    const added = d.oldVal === '(新增)' || d.oldVal === '(无)';
    if (added && !featureFlag) continue;
    if (!added && (!literal(d.oldVal) || readable(d.oldVal) === readable(d.newVal))) continue;
    add(
      '代码参数',
      escape(name) + ' ' + (added ? '未见' : escape(readable(d.oldVal))) + ' → ' + escape(readable(d.newVal)),
    );
  }
}

// Keep the differing part in view even when a long notice has a shared prefix.
function pairLines(from, to) {
  const left = Array.from(clean(from)),
    right = Array.from(clean(to));
  let start = 0;
  while (start < left.length && left[start] === right[start]) start++;
  const offset = start > 52 ? start - 24 : 0;
  const render = (s) => (offset ? '…' : '') + shorten(s.slice(offset).join(''), 90);
  return [render(left) + ' → ' + render(right)];
}

function makeCard(title, content, template, sources) {
  const fullDiffLines = sources.flatMap(({ url, meta, changes }) => [
    url,
    ...(meta.fullDiffLines?.length ? meta.fullDiffLines : changes),
  ]);
  return {
    title,
    content,
    template,
    skipBusinessPriorityTitle: true,
    url: sources.length === 1 ? sources[0].url : '',
    changes: [content],
    meta: { fullDiffLines },
  };
}

// Only compact page evidence travels through this path. Health, factory catalogue
// and the durable outbox keep their existing independent delivery semantics.
export function pageCards(notifications, time) {
  const result = [],
    shared = new Map(),
    visible = new Set(),
    signals = new Map();
  const sources = [];
  for (const n of notifications) {
    for (const x of n.snapshotUpdate?.features?.pageView?.items || []) visible.add(clean(x.title));
    for (const x of n.meta.elements) {
      visible.add(clean(x.name));
      visible.add(clean(x.to));
      const key = JSON.stringify([x.location, x.from, x.to, x.href]);
      if (!shared.has(key)) shared.set(key, { item: x, pages: new Map() });
      shared.get(key).pages.set(n.url, n);
    }
  }
  const batches = new Map();
  for (const { item, pages } of shared.values()) {
    const key = JSON.stringify([...pages.keys()]);
    if (!batches.has(key)) batches.set(key, { unique: [], pages: [...pages.values()] });
    batches.get(key).unique.push(item);
  }
  const pageLinks = (pages) => pages.map((n) => link(n.meta.pageName, n.url)).join(' / ');
  for (const { unique, pages } of batches.values()) {
    const { url, meta } = pages[0];
    const parts = [];
    const weight = (x) =>
      (x.important ? 5 : 0) +
      (x.href ? 3 : 0) +
      (x.action === '新增' ? 1 : 0) -
      (x.location.startsWith('导航 ›') ? 5 : 0);
    let visibleLength = 0;
    for (const item of unique.sort((a, b) => weight(b) - weight(a))) {
      const before = item.action === '新增' && item.href ? '无此入口' : item.from;
      const after = before === '无此入口' ? '新增入口' : item.to;
      const lines = [shorten(item.location, 82), ...pairLines(before, after)];
      if (before === '无此入口' && item.to !== '入口') lines.push(shorten(item.to));
      if (
        item.href &&
        item.href !== url &&
        item.href.length < 320 &&
        ['flap.sh', 'flap.cool'].includes(new URL(item.href).hostname)
      )
        lines.push(link('直达 ' + clean(item.name).slice(0, 32), item.href));
      const text = lines.join('\n');
      const size = text.replace(/\[([^\]]+)\]\([^)]+\)/g, '$1').length;
      if (parts.length && visibleLength + size > 225) break;
      parts.push(text);
      visibleLength += size;
    }
    if (parts.length) {
      const first = unique[0];
      const hidden = unique.length - parts.length;
      if (hidden) parts.push('另有 ' + hidden + ' 项变更，见完整差异文件。');
      const text = parts.join('\n\n');
      const subject = first.name.length > 25 ? first.location.split(' › ')[0] : first.name;
      const verb = first.action === '移除' && first.to === '移出精选' ? '移出精选 · ' : first.action + ' ';
      const title =
        'Flap｜' +
        (pages.length > 1 ? pages.length + ' 个页面' : meta.pageName) +
        ' · ' +
        verb +
        clean(subject).replace(/[*<>]/g, '').slice(0, 35);
      result.push(
        makeCard(
          title,
          [pageLinks(pages), text, '发现时间 ' + time].join('\n\n'),
          first.important ? 'red' : 'orange',
          pages,
        ),
      );
    }
  }
  for (const n of notifications) {
    const { meta } = n;
    const local = new Map();
    resourceSignals(meta, visible, local);
    if (local.size) sources.push(n);
    for (const [key, signal] of local) signals.set(key, signal);
  }
  if (signals.size) {
    const groups = new Map();
    for (const { group, entry } of signals.values()) {
      if (!groups.has(group)) groups.set(group, new Set());
      groups.get(group).add(entry);
    }
    const lines = [...groups]
      .sort(([a], [b]) => Number(b === 'Launcher 主网操作') - Number(a === 'Launcher 主网操作'))
      .map(([group, entries]) => group + ' · ' + [...entries].join('、'));
    const body = [
      '仅在前端资源中发现，未确认页面开放或链上生效。',
      lines.join('\n').length > 215
        ? Array.from(lines.join('\n')).slice(0, 200).join('') + '…（详见差异文件）'
        : lines.join('\n'),
      '采集来源 ' + pageLinks(sources),
      '发现时间 ' + time,
    ];
    result.push(
      makeCard(
        'Flap｜提前信号 · ' + (groups.has('Launcher 主网操作') ? 'Launcher 主网操作' : [...groups.keys()][0]),
        body.join('\n\n'),
        'purple',
        sources,
      ),
    );
  }
  return result;
}
