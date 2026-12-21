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

// Identity is semantic first. The structural position is only used to pair
// unmatched siblings, never to treat a reorder as a rename.
function position(el) {
  const parts = [];
  for (let e = el; e && e.localName !== 'body'; e = e.parentElement) {
    const id = identity(e.id);
    if (id && !/^S:\d+$/.test(id)) {
      parts.push('#' + id);
      break;
    }
    let i = 0;
    for (let n = e.previousElementSibling; n; n = n.previousElementSibling)
      if (n.localName === e.localName) i++;
    parts.push(e.localName + i);
  }
  return parts.reverse().join('/');
}
const dynamicSource =
  'script,style,template,noscript,svg,time,[data-dynamic],[data-live-price],[role=status],[role=timer],[aria-busy=true],[data-cfemail],a[href*="email-protection"]';
const hiddenRoot =
  '[hidden]:not([id^="S:"]),[aria-hidden=true],[style*="display:none"],[style*="display: none"],[role=tooltip]';
const concealed =
  '[hidden]:not([id^="S:"]),[aria-hidden=true],[style*="display:none"],[style*="display: none"],[role=tooltip],details:not([open])';
function meaningful(t) {
  return (
    t &&
    !volatile.test(t) &&
    !/^(?:https?:\/\/\S+|\d[\d,.]*\s*(?:秒前|分钟前|分鐘前|seconds? ago)|(?:BNB|USD[T]?|\$)\s*[\d,.]+)$/i.test(
      t,
    ) &&
    /[\p{L}\p{N}]/u.test(t)
  );
}
function copyOf(e) {
  const children = [...e.childNodes];
  return clean(
    children
      .map((n) =>
        n.nodeType === 3
          ? n.textContent
          : n.nodeType === 1 && !n.matches(dynamicSource + ',' + concealed)
            ? copyOf(n)
            : '',
      )
      .join(''),
  );
}

// Preserve actual copy that has no dedicated extractor (including nested
// button help, inline text and custom elements). Never forward raw HTML.
function extraCopy(root, entries, cards) {
  const seen = new Set();
  const visible = entries.flatMap((x) => [x.title, x.text, ...Object.values(x.attrs || {})]).filter(Boolean);
  const raw = [];
  let section = '页面';
  for (const el of root.querySelectorAll('*')) {
    const tag = el.localName;
    if (!el.childNodes.length || el.closest(dynamicSource)) continue;
    if (
      /^h[1-4]$/.test(tag) &&
      !el.closest(concealed) &&
      !el.closest('[data-ca-vault-card],[data-ca-agent-id-card]')
    )
      section = clean(el.textContent).replace(/\*$/, '') || section;
    const hidden =
      !!el.closest(concealed) && !(tag === 'summary' && el.parentElement?.localName === 'details');
    if (!hidden && cards.has(el)) continue;
    let own = clean(
      [...el.childNodes]
        .filter((n) => n.nodeType === 3)
        .map((n) => n.textContent)
        .join(' '),
    );
    if (
      own &&
      el.childElementCount &&
      !el.querySelector('input,button,p,section,div') &&
      (money.test(own) || mechanism.test(own))
    )
      own = clean(el.textContent);
    const hint = get(el, 'title');
    for (const [name, value] of [
      ['正文', own],
      ['提示', hint],
    ]) {
      if (
        !meaningful(value) ||
        /^[a-f0-9]{16,}$/i.test(value) ||
        /^(?:\d+(?:\.\d+)?\s*(?:days?|天|秒|分钟|分鐘|小时|小時))$/i.test(value)
      )
        continue;
      const normalized = value
        .replace(/^（(.+)）$/, '$1')
        .replace(/^\/\/\s*/, '')
        .replace(/\s/g, '');
      if (!normalized || visible.some((t) => t.replace(/\s/g, '').includes(normalized))) continue;
      const area = el.closest('nav,header') ? '导航' : el.closest('footer') ? '页脚' : section;
      const key = [hidden ? 'hidden' : 'extra', area, name, value].join('/');
      if (seen.has(key)) continue;
      seen.add(key);
      raw.push({
        key,
        area,
        title: value,
        slot: position(el) + '/' + name,
        kind: '说明',
        hidden,
        extra: true,
      });
    }
  }
  return raw;
}

const tiers = { P0: 'red', P1: 'orange', P2: 'blue', signal: 'purple' };
const fileInfo = /文件格式|文件大小|圖片格式|图片格式|PNG、|[图圖]片大小|上[传傳].*(MB|KB)|image\//i;
const coreAction =
  /新玩法|开放创建|開放創建|暂停创建|暫停創建|[创創]建(?:代[币幣])?|交易|买入|賣出|卖出|買入|代[币幣]发射|mint|launch(?:er)?|agent id|白名[单單]|[仅僅]限|禁止|[权權]限|[准準]入|[门門]控|合[约約]地址|允许|允許|可用[範范][围圍]/i;
const money =
  /[税稅]率|[买買卖賣]入[税稅]|[费費]率|[费費]用|手[续續][费費]|佣金|收费|收費|[总總]分配|[收付]款地址|受益人|commission|fee\b/i;
const mechanism =
  /[税稅]|金[库庫]|vault|分配|分[红紅]|[奖獎][励勵]|回[购購]|保[护護]期|持[仓倉]|[锁鎖]定|流[动動]性|[领領]取|退款|[销銷][毁毀]|限制|上限|下限|默认|默認|至少|最多|最少|最低|最高|必[须須]|质押|質押|[计計]价|閾值|阈值|[开開][关關]|最低|支持(?:的)?(?:代币|代幣)|reward|limit|dividend|refund|eligible|must\b/i;

function changeTier(x, field, from, to, action) {
  if (x.hidden) return 'signal';
  const delta = from + ' ' + to;
  const subject = [x.title, x.context, delta].join(' ');
  const numeric = /\d/.test(delta);
  if (fileInfo.test(subject) && !money.test(subject)) return 'P2';
  const newEntry =
    action !== '修改' && (x.href || x.rank || x.kind === '按钮' || x.kind === '控件' || x.kind === '入口');
  const functional = field === '状态' || field === '开关' || field === '跳转地址' || newEntry;
  if (
    (coreAction.test(subject) && (functional || x.kind === '说明' || x.rank || numeric)) ||
    (money.test(subject) && (numeric || functional || x.kind === '说明')) ||
    (field === '开关' && /开放|開放|启用|啟用|禁用/.test(subject))
  )
    return 'P0';
  if (
    x.rank ||
    (functional && x.kind !== '入口') ||
    ['最小值', '最大值', '步长', '默认值', '必填'].includes(field) ||
    mechanism.test(subject) ||
    money.test(subject) ||
    coreAction.test(subject)
  )
    return 'P1';
  return 'P2';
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
  let currentElement;
  const remember = (key, item) => {
    if (!items.has(key)) items.set(key, { key, slot: position(currentElement), ...item });
  };
  const cardSelector = '[data-ca-vault-card="true"],[data-ca-agent-id-card="true"]';
  const cards = new Set(store ? root.querySelectorAll(cardSelector) : []);
  const selector =
    'h1,h2,h3,h4,p,label,a,button,span,div,[role=button],[role=tab],[role=switch],[role=slider],input,textarea,select,summary,li,[data-ca-vault-card],[data-ca-agent-id-card]';
  for (const el of root.querySelectorAll(selector)) {
    currentElement = el;
    // Next.js streams the finished route in a hidden S:n segment.
    if (
      el.closest(
        'template,noscript,script,[hidden]:not([id^="S:"]),[aria-hidden=true],footer,[role=timer],[aria-busy=true]',
      )
    )
      continue;
    const tag = el.localName;
    if (
      el.parentElement?.closest(hiddenRoot) ||
      el.matches('[role=tooltip]') ||
      (tag !== 'summary' && el.closest('details:not([open])') && !el.closest('summary'))
    )
      continue;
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
    if (leaf && (el.childElementCount || el.parentElement?.closest('h1,h2,h3,h4,p,label,summary,li')))
      continue;
    let title = leaf ? clean(el.textContent) : copyOf(el) || get(el, 'aria-label');
    if (
      leaf &&
      /^（.+）$/.test(title) &&
      clean(el.previousElementSibling?.textContent) === title.slice(1, -1)
    )
      continue;
    if (tag === 'button' && fileInfo.test(title)) {
      const hint = Array.from(el.querySelectorAll('span,div')).find(
        (n) => !n.childElementCount && /(?:png|jpeg|webp|svg|gif|mb|kb)/i.test(n.textContent),
      );
      title = clean(hint?.textContent || title).replace(/^\/\/\s*/, '');
    }
    if (leaf && !meaningful(title)) continue;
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
      if (type === 'file') attrs.支持格式 = get(el, 'accept');
      const key = 'field:' + (id || area + '/' + field);
      const prior = items.get(key);
      if (prior && role === 'slider') {
        for (const k of ['最小值', '最大值', '步长', '默认值']) prior.attrs[k] ||= attrs[k];
      } else remember(key, { area, title: field, attrs, kind: '控件' });
      continue;
    }
    if (!meaningful(title)) continue;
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
    if (kind === '按钮' || kind === '入口') {
      const aria = get(el, 'aria-label');
      if (aria && aria !== title) attrs.辅助标签 = aria;
    }
    const context = fileInfo.test(title)
      ? '封面图片'
      : leaf &&
          lastLabel &&
          el.parentElement?.parentElement?.querySelector('label')?.textContent.trim() === lastLabel
        ? lastLabel
        : '';
    remember(key, { area: section, title, href, kind, attrs, context });
  }
  // A standalone label above a percentage field is also the field's name.
  const controlsByLabel = new Set(
    [...items.values()].filter((x) => x.kind === '控件').map((x) => x.area + '/' + x.title),
  );
  const entries = [...items.values()].filter(
    (x) => x.kind !== '标签' || !controlsByLabel.has(x.area + '/' + x.title),
  );
  entries.push(...extraCopy(root, entries, cards));
  // Supplement legacy snapshots without announcing all existing page metadata on upgrade.
  for (const [key, value] of [
    ['页面标题', document.querySelector('title')?.textContent],
    ['页面简介', document.querySelector('meta[name=description]')?.getAttribute('content')],
  ]) {
    if (clean(value))
      entries.push({
        key: 'meta:' + key,
        area: '页面信息',
        kind: '说明',
        title: key,
        text: clean(value),
        supplement: true,
      });
  }
  for (const img of root.querySelectorAll('img[alt][src]')) {
    if (img.closest('nav,[data-ca-vault-card],[data-ca-agent-id-card],a[href*="/0x"],[data-dynamic]'))
      continue;
    const alt = get(img, 'alt'),
      src = target(get(img, 'src'), url);
    if (!alt || !src || /0x[\da-f]{20}|ipfs|avatar/i.test(src)) continue;
    const u = new URL(src);
    const path =
      u.hostname +
      u.pathname +
      (u.pathname === '/_next/image' ? ' ' + (u.searchParams.get('url') || '').split('?')[0] : '');
    const key = 'img:' + position(img);
    entries.push({ key, area: '图片', kind: '素材', title: alt, text: path, supplement: true });
  }
  return { version: 2, route, name, count, controls, items: entries, supplement: true };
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
const matchGroup = (x) => [x.area, x.kind, !!x.hidden, !!x.extra].join('/');

export function compareViews(previous, current) {
  if (!previous || !current || previous.version !== current.version || previous.route !== current.route)
    return [];
  if (!previous.supplement && current.supplement)
    current = { ...current, items: current.items.filter((x) => !x.supplement) };
  const after = byKey(current);
  // A renamed heading should not turn its unchanged descendants into additions.
  const renamed = new Map();
  const oldKeys = byKey(previous);
  const headingKeys = new Map();
  for (const x of previous.items) {
    const next =
      after.get(x.key) ||
      (x.kind === '标题' &&
        x.slot &&
        current.items.find((y) => y.kind === '标题' && y.slot === x.slot && !oldKeys.has(y.key)));
    if (x.kind === '标题' && next) headingKeys.set(x.key, next.key);
    if (x.kind === '标题' && next && next.title !== x.title)
      renamed.set(x.title.replace(/\*$/, ''), next.title.replace(/\*$/, ''));
  }
  if (renamed.size)
    previous = {
      ...previous,
      items: previous.items.map((x) => {
        if (headingKeys.has(x.key)) return { ...x, key: headingKeys.get(x.key) };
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
    const location = [
      x.area,
      rank,
      x.context,
      x.context === '封面图片' && field === '名称' ? '上传说明' : title,
      field === '名称' ? '' : field,
    ]
      .filter(Boolean)
      .join(' › ');
    changes.push({
      location,
      from,
      to,
      action,
      href: action === '移除' ? '' : x.href,
      name: x.context === '封面图片' ? '封面图片上传说明' : x.title,
      tier: changeTier(x, field, from, to, action),
      entry: ['按钮', '入口', '控件'].includes(x.kind) && (action === '新增' || field === '状态'),
      disabled: x.attrs?.状态 === '禁用',
    });
  };
  for (const x of current.items) {
    let old = before.get(x.key);
    if (!old) {
      // Pair a changed label only if this section has one unambiguous replacement.
      const candidates = removed.filter((o) => matchGroup(o) === matchGroup(x));
      const compatible = (o) => (x.href ? o.href === x.href : x.slot && x.slot === o.slot);
      const matched = candidates.filter(compatible);
      if (!x.rank && matched.length === 1 && ['说明', '按钮', '入口', '标签', '控件'].includes(x.kind)) {
        old = matched[0];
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
    emit(
      x,
      '',
      x.rank ? '精选展示' : x.kind === '说明' ? x.title : x.kind,
      x.rank ? '移出精选' : '移除',
      '移除',
    );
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
  return (
    { '!0': '开', '!1': '关', true: '开', false: '关' }[raw] || (/^0x/i.test(raw) ? raw.toLowerCase() : raw)
  );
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
      const values =
        numericVersion === 2
          ? fields
          : Object.fromEntries(Object.entries(fields).filter(([, value]) => !/^[01]$/.test(value)));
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
const link = (title, url) =>
  '[' + escape(title) + '](' + url.replace(/\(/g, '%28').replace(/\)/g, '%29') + ')';

// Static copy is evidence even for a single unfamiliar dictionary key.
// Discard runtime-only messages, never require a product keyword.
function resourceSignals(meta, visible, signals) {
  const diffs = meta.i18nDiffs || [];
  const titles = new Map();
  for (const d of diffs) {
    const val = clean(d.newValue || d.value);
    if (/\.(title|heading|name)$/i.test(d.key) && val.length <= 18 && d.type !== 'removed')
      titles.set(d.key.slice(0, d.key.lastIndexOf('.')), shorten(val, 18));
  }
  for (const d of diffs) {
    const val = clean(d.newValue || d.value);
    const scope = d.key.split('.').slice(0, -1).join('.');
    const removed = d.type === 'removed';
    const changed = d.type === 'modified';
    if (
      !val ||
      (changed && val === clean(d.oldValue)) ||
      /(?:^|\.)(errors?|loading|pending|toast|failures?|unknown|confirmed)(?:\.|$)|(?:failed|retry|copied|loading|countdown|rateLimited|notFound|retryIn)$/i.test(
        d.key,
      ) ||
      /agent-bonding-curve|^(\{[^}]+\}|加载中|正在加载.*|重试|复制成功|暂无记录|暂无法.*|請稍後.*)$/i.test(
        val,
      ) ||
      (!removed && visible.has(val)) ||
      (!removed && /agentId/i.test(d.key) && [...visible].some((v) => /Agent ID/i.test(v))) ||
      (!meaningful(val) && !changed && !/^\d+(\.\d+)?%?$/.test(val))
    )
      continue;
    const group = /launcherMainnetAction/i.test(d.key)
      ? 'Launcher 主网操作'
      : /^components\.profile\.pnlShare/i.test(scope)
        ? '个人中心 · 盈亏分享'
        : /^components\.profile\.portfolio/i.test(scope)
          ? '个人中心 · 持仓'
          : titles.get(scope) || '功能文案';
    const entry = changed
      ? pairLines(d.oldValue, val)[0]
      : removed
        ? shorten(val, 58) + ' → 移除'
        : '新增 ' + shorten(val, 66);
    signals.set('lang:' + d.key + ':' + val, { group, entry, label: val });
  }
  const add = (group, entry) => signals.set(group + ':' + entry, { group, entry });
  for (const d of meta.assetStats?.jsTextDiffs || []) {
    const text = clean(d.text);
    if (
      !meaningful(text) ||
      visible.has(text) ||
      /[{}<>;\\]|agent-bonding-curve/i.test(text) ||
      (!/[\u4e00-\u9fff]/.test(text) && !/[a-z]+\s+[a-z]+/i.test(text))
    )
      continue;
    add('脚本文案', d.type === 'removed' ? shorten(text, 64) + ' → 移除' : '新增 ' + shorten(text, 64));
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
    if (['added', 'removed'].includes(v.type))
      add('金库配置', (v.type === 'added' ? '新增 ' : '移除 ') + shorten(v.name));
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
    const featureFlag = /^(enable|allow|support|disable|show|is|can|has|require)[A-Z]\w{1,70}$/.test(d.field);
    const name = Object.hasOwn(configNames, d.field) ? configNames[d.field] : featureFlag && d.field;
    if (!name || !literal(d.newVal)) continue;
    const added = d.oldVal === '(新增)' || d.oldVal === '(无)';
    if (added && !featureFlag && !/fee|[Rr]ate|[Ll]imit|[Cc]ap|[Tt]ax/i.test(d.field)) continue;
    if (!added && (!literal(d.oldVal) || readable(d.oldVal) === readable(d.newVal))) continue;
    add(
      '代码参数',
      escape(name) + ' ' + (added ? '未见' : escape(readable(d.oldVal))) + ' → ' + escape(readable(d.newVal)),
    );
  }
  for (const diff of meta.assetStats?.codeIntentDiffs || [])
    if (diff.label)
      add('代码线索', shorten(diff.label) + ' · ' + (diff.type === 'removed' ? '移除' : '新增') + '相关代码');
  for (const diff of meta.assetStats?.uiStyleDiffs || [])
    if (diff.label)
      add(
        '界面样式',
        shorten([diff.contextLabel, diff.label].filter(Boolean).join(' › ')) +
          ' · ' +
          (diff.type === 'removed' ? '移除' : '新增'),
      );
  if (meta.nextDataChanged) add('页面配置', '页面初始化数据发生变更，详见差异');
  const paths = meta.assetStats?.substantiveAssetPaths || [];
  if (!signals.size && paths.length) {
    const names = [...new Set(paths.map((x) => x.split('/').pop()).filter(Boolean))];
    add(
      '前端资源',
      shorten(names.slice(0, 2).join('、'), 75) + ' · 共 ' + names.length + ' 个文件，尚未定位具体控件',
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
    priority: { red: 0, orange: 1, blue: 2, purple: 3 }[template],
    observedAt: sources
      .map((n) => n.meta.observedAt)
      .filter(Boolean)
      .sort((a, b) => a - b)[0],
    skipBusinessPriorityTitle: true,
    url: sources.length === 1 ? sources[0].url : '',
    changes: [content],
    meta: { fullDiffLines },
  };
}

// Only compact page evidence travels through this path. Health, factory catalogue
// and the durable outbox keep their existing independent delivery semantics.
export function pageCards(notifications, time, history, labels) {
  const result = [],
    shared = new Map(),
    visible = new Set(),
    signals = new Map();
  const sources = [];
  for (const n of notifications) {
    for (const x of n.snapshotUpdate?.features?.pageView?.items || []) {
      visible.add(clean(x.title));
      if (x.text) visible.add(clean(x.text));
    }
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
    const key = JSON.stringify([item.tier === 'signal', ...pages.keys()]);
    if (!batches.has(key)) batches.set(key, { unique: [], pages: [...pages.values()] });
    batches.get(key).unique.push(item);
  }
  const pageLinks = (pages) => pages.map((n) => link(n.meta.pageName, n.url)).join(' / ');
  for (const { unique, pages } of batches.values()) {
    const { url, meta } = pages[0];
    const parts = [];
    const weight = (x) =>
      (({ P0: 300, P1: 200, P2: 100, signal: 0 })[x.tier] || 0) +
      (x.action === '新增' ? 2 : 0) +
      (x.href ? 1 : 0);
    let visibleLength = 0;
    for (const item of unique.sort((a, b) => weight(b) - weight(a))) {
      const before = item.action === '新增' && item.href ? '无此入口' : item.from;
      const after = before === '无此入口' ? '新增入口' : item.to;
      const icon = item.action === '新增' ? '＋' : item.action === '移除' ? '－' : '◆';
      const pair = pairLines(before, after)[0];
      const lines = [
        icon + ' ' + shorten(item.location, 82),
        pair.length > 54 ? pair.replace(' → ', '\n→ ') : pair,
      ];
      if (item.stage) lines.push(item.stage);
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
      if (parts.length && (visibleLength + size > 225 || parts.length >= 4)) break;
      parts.push(text);
      visibleLength += size;
    }
    if (parts.length) {
      const first = unique[0];
      const hidden = unique.length - parts.length;
      if (hidden) parts.push('另有 ' + hidden + ' 项变更，见完整差异文件。');
      const text = parts.join('\n\n');
      const subject =
        first.name.length > 25
          ? first.name.startsWith('打开活动')
            ? '活动内容'
            : first.location.split(' › ').at(-1)
          : first.name.split(' · ')[0];
      const verb = first.action === '移除' && first.to === '移出精选' ? '移出精选 · ' : first.action + ' ';
      const title =
        'Flap｜' +
        (first.tier === 'signal' ? '提前信号 · ' : first.tier + ' · ') +
        (pages.length > 1 ? pages.length + ' 个页面' : meta.pageName) +
        ' · ' +
        verb +
        clean(subject).replace(/[*<>]/g, '').slice(0, 35);
      result.push(
        makeCard(
          title,
          [
            '📍 ' + pageLinks(pages) + '  ·  ' + unique.length + ' 项',
            first.tier === 'signal' ? '隐藏或折叠区域文案，尚未确认页面开放。' : '',
            text,
            '🕒 ' + time,
          ]
            .filter(Boolean)
            .join('\n\n'),
          tiers[first.tier] || 'blue',
          pages,
        ),
      );
    }
  }
  for (const n of notifications) {
    const { meta } = n;
    const local = new Map();
    resourceSignals(meta, visible, local);
    let used = false;
    for (const [key, signal] of local) {
      // Only suppress a matching release already reported by a DIFFERENT
      // route. Same-route reversals and new destination values stay visible.
      const signature = JSON.stringify([key, signal.entry]);
      const last = history?.get(signature);
      if (last && !last.urls.includes(n.url)) continue;
      signals.set(signature, signal);
      used = true;
    }
    if (used) sources.push(n);
  }
  if (signals.size) {
    if (history)
      for (const signature of signals.keys())
        history.set(signature, { at: Date.now(), urls: sources.map((n) => n.url) });
    const groups = new Map();
    for (const { group, entry, label } of signals.values()) {
      if (labels && !entry.endsWith('→ 移除') && (label || group === '功能文案')) labels.push(label || entry);
      if (!groups.has(group)) groups.set(group, new Set());
      groups.get(group).add(entry);
    }
    const lines = [...groups]
      .sort(([a], [b]) => Number(b === 'Launcher 主网操作') - Number(a === 'Launcher 主网操作'))
      .map(([group, entries]) => {
        const values = [...entries];
        const copy = values.every((v) => v.startsWith('新增 '))
          ? '新增 ' + values.map((v) => v.slice(3)).join('、')
          : values.join('、');
        return group + ' · ' + copy;
      });
    const order = (s) =>
      /代码参数|主网操作|元数据|合约|权限|费率|金库|开放|创建/.test(s)
        ? 0
        : /界面样式|代码线索/.test(s)
          ? 2
          : 1;
    lines.sort((a, b) => order(a) - order(b));
    const body = [
      '🧩 资源线索  ·  ' + signals.size + ' 项  ·  未确认页面开放',
      lines.join('\n').length > 215
        ? Array.from(lines.join('\n')).slice(0, 200).join('') + '…（详见差异文件）'
        : lines.join('\n'),
      '📍 来源 ' + pageLinks(sources) + '\n🕒 ' + time,
    ];
    result.push(
      makeCard(
        'Flap｜提前信号 · ' +
          (groups.has('Launcher 主网操作')
            ? 'Launcher 主网操作'
            : lines[0]
                .split(' · ')
                .slice(0, lines[0].startsWith('个人中心') ? 2 : 1)
                .join(' · ')),
        body.join('\n\n'),
        'purple',
        sources,
      ),
    );
  }
  return result;
}
