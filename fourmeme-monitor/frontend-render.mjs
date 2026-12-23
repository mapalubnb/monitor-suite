import { createHash } from 'node:crypto';
import { fork, execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { cardStatus, cardTime } from './card-style.mjs';
import { reconcileComponents } from './frontend-components.mjs';
import { confirmSignals, isUtility, knownHomeControl } from './frontend-render-policy.mjs';

export const RENDER_URLS = ['zh-TW', 'en'].flatMap(locale =>
  ['create-token', 'advanced', '4stock', ''].map(path => `https://four.meme/${locale}${path ? '/' + path : ''}`));
export const PUBLIC_RENDER_URLS = ['zh-TW', 'en'].flatMap(locale =>
  ['contract', 'contract/create', 'ranking', 'agentic', 'campaign', 'announcement', 'bridge'].map(path => `https://four.meme/${locale}/${path}`));
export const publicDetail = /^https:\/\/four\.meme\/(?:en|zh-TW)\/(?:contract\/\d{1,24}|token\/0x[a-fA-F0-9]{40})$/;
// Follow only confirmed catalogue entries. A single stable example per
// language exercises the token UI without crawling the live trading feed.
export function renderDetails(pages, catalogues) {
  const targets = new Set();
  for (const url of catalogues) {
    const item = pages?.[url];
    if (url.endsWith('/contract')) {
      for (const target of Object.values(item?.signalUrls || {})) {
        if (publicDetail.test(target) && target.startsWith(url + '/')) targets.add(target);
      }
    }
    if (url.endsWith('/ranking') && publicDetail.test(item?.exampleToken)
      && item.exampleToken.startsWith(url.replace(/ranking$/, 'token/'))) targets.add(item.exampleToken);
  }
  return [...targets];
}
export const ADVANCED_PANEL = '.no-scrollbar > .flex-h > .glass-panel';
export const ADVANCED_FILTER = /^(?:篩選|筛选|Filters?)$/i;
export const CREATE_OPEN_MODE = /^(?:開放模式|开放模式|Open(?: Mode)?)$/i;

const profileFor = pathname => /\/contract\/create\/?$/.test(pathname) ? 'upload'
  : /\/contract\/\d+\/?$/.test(pathname) ? 'template' : pathname.split('/').filter(Boolean)[1] || 'home';
const pageNames = {
  home: '首页', advanced: 'Advanced', 'create-token': '创建代币', '4stock': '4Stock',
  contract: 'Open Four', agentic: 'Agentic', campaign: '活动', announcement: '公告', bridge: '跨链桥',
  ranking: '排行榜', upload: '提交合约', template: '模板详情', token: '代币详情 · 功能抽样',
};

export function isInfrastructureRoute(route) {
  return /^\/(?:en\/|zh-TW\/)?(?:cdn-cgi|images|assets|fonts)(?:\/|$)/i.test(route);
}

export function pageContentQuality(url, text = '') {
  const path = new URL(url).pathname;
  if (/\/create-token$/.test(path)) {
    return /(?:代幣名稱|Token Name|Token name)/.test(text) && /(?:啟用稅收|Enable Tax|Launch options|發射選項)/i.test(text) ? 'complete' : 'shell';
  }
  if (/\/advanced$/.test(path)) return /(?:Loading|載入中)/i.test(text) && text.length < 1500 ? 'shell' : 'unverified';
  return 'unverified';
}

// This function is serialized into an anonymous browser context. It only reads
// visible public DOM; no wallet, account, storage, framework internals or trades.
export function collectRenderedDom({ panelSelector, layer, timeoutMs, firstFilter = 0 } = {}) {
  const visible = el => !!el && !el.closest('[hidden],[aria-hidden="true"]')
    && (typeof el.getClientRects !== 'function' || el.getClientRects().length > 0);
  const text = el => (el.innerText || el.getAttribute('aria-label') || el.textContent || '').replace(/\s+/g, ' ').trim();
  const main = document.querySelector('main');
  const read = selector => [...(main?.querySelectorAll(selector) || [])].filter(el => visible(el)
    // This overview and the amount/tax extensions depend on which template
    // the site selected. Compare the shared form under the create-page URL.
    && (layer !== 'open-form' || !el.closest('section[class*="_overview"],.space-y-5[class*="empty"]')));
  const path = location.pathname || location.href.replace(/^https?:\/\/[^/]+/, '').split(/[?#]/)[0];
  const advanced = /\/advanced\/?$/.test(path);
  const stock = /\/4stock\/?$/.test(path);
  const home = /^\/(?:en|zh-TW)\/?$/.test(path);
  const headings = 'h1,h2,h3,h4';
  const inputSelector = 'input:not([type="hidden"]),textarea,select,[role="combobox"]';
  const controlLabel = el => el.getAttribute('aria-label') || el.getAttribute('title') || text(el);
  const fields = els => els.map(el => ({
    type: el.getAttribute('type') || el.getAttribute('role') || el.tagName.toLowerCase(),
    name: el.getAttribute('name') || '',
    label: el.labels?.[0] ? text(el.labels[0]) : el.getAttribute('aria-label') || el.getAttribute('placeholder') || '',
  }));
  const readFilter = filterId => {
    // The button's aria-controls points to the filter portal outside <main>.
    const popover = filterId && document.getElementById(filterId);
    if (!popover || popover.closest('[hidden],[aria-hidden="true"]')) return null;
    const scope = selector => [...popover.querySelectorAll(selector)].filter(visible);
    const data = { labels: scope(headings + ',label,legend').map(text), fields: fields(scope(inputSelector)), controls: scope('button').map(controlLabel) };
    return data.labels.length || data.fields.length || data.controls.length ? data : null;
  };
  const panels = advanced ? read(panelSelector || '.no-scrollbar > .flex-h > .glass-panel').filter(panel => visible(panel.firstElementChild)) : [];
  // The quick-buy input renders before the asynchronous market columns.
  // Verify the panel structure independently of its names and controls.
  const advancedBoardReady = panels.some(panel => panel.children.length >= 2);
  const columns = panels.map(panel => {
    const header = panel.firstElementChild;
    return { label: text(header.querySelector(headings) || header).slice(0, 100),
      controls: [...header.querySelectorAll('button')].filter(visible).map(controlLabel) };
  });
  const checkFilters = () => {
    // The browser updates Headless UI state asynchronously. Work against the
    // same verified header elements and use their ARIA-owned popup containers
    // so off-screen columns do not wait on pointer actionability or scrolling.
    return (async () => {
      const end = Date.now() + timeoutMs;
      // Observe the same column headers three times while the existing filter
      // audit runs. No repeated serialization of the live token feed.
      const verifyHeaders = async () => {
        for (const delay of [1000, 500]) {
          await new Promise(resolve => setTimeout(resolve, delay));
          const current = read(panelSelector || '.no-scrollbar > .flex-h > .glass-panel')
            .filter(panel => visible(panel.firstElementChild));
          if (current.length !== columns.length || current.some((panel, i) => {
            const header = panel.firstElementChild;
            const label = text(header.querySelector(headings) || header).slice(0, 100);
            const controls = [...header.querySelectorAll('button')].filter(visible).map(controlLabel);
            return label !== columns[i].label || JSON.stringify(controls) !== JSON.stringify(columns[i].controls);
          })) return false;
        }
        return true;
      };
      const stable = verifyHeaders();
      const filterDurations = [];
      const toggle = (button, probe, until) => {
        return new Promise(resolve => {
          let finished = false, watched;
          const finish = value => {
            finished = true;
            observer.disconnect();
            clearTimeout(timer);
            clearInterval(poll);
            resolve(value || null);
          };
          const check = () => {
            if (finished) return;
            // The portal can be mounted after aria-expanded. Once mounted
            // watch only this popup, not the constantly updating market feed.
            const owned = document.getElementById(button.getAttribute('aria-controls'));
            if (owned && owned !== watched) {
              watched = owned;
              observer.disconnect();
              observeButton();
              observer.observe(owned, { childList: true, subtree: true, attributes: true,
                attributeFilter: ['hidden', 'aria-hidden', 'data-headlessui-state'] });
            }
            const value = probe();
            if (value) finish(value);
          };
          const observer = new MutationObserver(check);
          const timer = setTimeout(() => finish(probe()), Math.max(1, until - Date.now()));
          // CSS transitions can reveal a panel without a further mutation.
          const poll = setInterval(check, 100);
          const observeButton = () => observer.observe(button, { attributes: true, attributeFilter: ['aria-expanded', 'aria-controls'] });
          observeButton();
          const portalRoot = document.getElementById('headlessui-portal-root');
          // The portal itself can be mounted after aria-expanded has changed.
          if (portalRoot) observer.observe(portalRoot, { childList: true, subtree: true });
          else observer.observe(document.body, { childList: true });
          button.click();
          check();
        });
      };
      const filterButton = /^(?:篩選|筛选|Filters?)$/i;
      for (let n = 0; n < panels.length; n++) {
        const index = (firstFilter + n) % panels.length;
        const panel = panels[index];
        const column = columns[index];
        if (!column) continue;
        const button = [...panel.firstElementChild.querySelectorAll('button[aria-expanded]')]
          .find(el => visible(el) && filterButton.test(controlLabel(el)));
        if (!button) continue;
        const begin = Date.now();
        const until = Math.min(end, begin + 2500);
        if (Date.now() >= until) break;
        const opened = () => button.getAttribute('aria-expanded') === 'true' && readFilter(button.getAttribute('aria-controls'));
        column.filter = opened() || await toggle(button, opened, until);
        if (button.getAttribute('aria-expanded') === 'true') {
          await toggle(button, () => button.getAttribute('aria-expanded') === 'false', until);
        }
        filterDurations.push(Date.now() - begin);
      }
      if (!await stable) throw Error('Advanced 栏目或控件未稳定，保留旧基线');
      return { columns, filterDurations, labelsAfter: read(panelSelector || '.no-scrollbar > .flex-h > .glass-panel')
        .filter(panel => visible(panel.firstElementChild))
        .map(panel => text(panel.firstElementChild.querySelector(headings) || panel.firstElementChild).slice(0, 100)) };
    })();
  };
  const stockSelector = stock && read('button[id^="headlessui-popover-button"]').find(el => el.hasAttribute('aria-expanded'));
  const buttons = read('button');
  const ranking = /\/ranking\/?$/.test(path);
  const token = /\/token\/0x[a-f\d]{40}\/?$/i.test(path);
  const details = /\/contract\/\d+\/?$/.test(path);
  // Explicit readiness evidence only. Animated market rows can persist for
  // the entire visit and are not evidence of a loading application shell.
  const expected = home ? ['search', 'categories', 'filters', 'layout', 'navigation'] : stock ? ['panel', 'buttons']
    : token ? ['trade', 'actions'] : ranking ? ['actions'] : details ? ['actions', 'description']
    : /\/create-token\/?$/.test(path) ? ['tabs', 'inputs', 'form']
    : /\/contract\/create\/?$/.test(path) ? ['headings', 'form', 'buttons']
    : /\/contract\/?$/.test(path) ? ['catalogue', 'tabs']
    : /\/campaign\/?$/.test(path) ? ['events', 'tabs']
    : /\/agentic\/?$/.test(path) ? ['headings', 'description']
    : /\/announcement\/?$/.test(path) ? ['articles']
    : /\/bridge\/?$/.test(path) ? ['embed'] : [];
  const componentHints = {
    expected, unknown: [],
    empty: (layer === 'open-form' || /\/(?:contract|campaign|announcement)\/?$/.test(path))
      && read('[role="status"],[data-empty],p,div[class*="empty" i]').some(el =>
      /^(?:no (?:data|results?|records?|templates?|campaigns?|announcements?|events?|contracts?)(?: (?:available|found|yet))?|暫無(?:數據|資料|活動|公告|模板)|暂无(?:数据|活动|公告|模板))[.!。]?$/i.test(text(el))),
    loading: document.readyState === 'loading' || !!main?.matches('[aria-busy="true"]')
      || read('[aria-busy="true"],[role="progressbar"],[data-loading="true"]').some(el =>
        !el.closest('table,[data-token],[data-index],a[href*="/token/"]')),
    ...(home ? { searchInput: read('input').some(el => el.type === 'search'
      || /search|搜尋|搜索/i.test([el.placeholder, el.getAttribute('aria-label')].join(' '))) } : {}),
  };
  if (main?.matches('[aria-busy="true"]')) componentHints.unknown.push(...expected);
  if (advanced && componentHints.loading) componentHints.unknown.push('headings');
  if (stock && stockSelector && /(?:loading|載入|加载)/i.test(text(stockSelector))) componentHints.unknown.push('panel', 'inputs');
  if (read('[role="tablist"][aria-busy="true"]').length) componentHints.unknown.push('tabs');
  if (read('form[aria-busy="true"],form [aria-busy="true"]').length) componentHints.unknown.push('form', 'inputs');
  if (home && read('[role="search"][aria-busy="true"],input[aria-busy="true"]').length) componentHints.unknown.push('search');
  const outsideFeed = el => !el.closest('article,table,[role="row"],[role="listitem"],[data-token],a[href*="/token/"],[role="dialog"]');
  const listControls = ranking || token || details ? buttons.filter(el => {
    if (ranking) return outsideFeed(el) && (el.closest('[role="tablist"],.overflow-x-auto,.border-b.h-16')
      || el.parentElement?.classList.contains('relative') && !el.parentElement.classList.contains('inline-block'));
    if (token || details) return outsideFeed(el) && !el.closest('[data-index]') && !el.querySelector('img')
      && !el.closest('[class*="ticker"]');
    return false;
  }).map(controlLabel) : [];
  // These public profiles only consume list controls, tabs and template
  // copy. Avoid walking live token feeds for unused form fields on each read.
  if (ranking || token || details) return {
    url: location.href, componentHints, mainText: main ? text(main).slice(0, 20000) : '',
    listControls, tabs: read('[role="tab"]').map(text),
    ...(details ? { headings: read(headings).map(text), labels: read('label,legend,p').map(text) } : {}),
    ...(ranking ? { exampleToken: read('a[href*="/token/"]').map(a => a.getAttribute('href')).find(href => /\/token\/0x[a-f\d]{40}$/i.test(href)) } : {}),
  };
  const toolbar = '.segmented.min-w-max,.icon-pill-group,[role="toolbar"],[role="tablist"]';
  // Discover new actions in persistent controls only, never the token feed.
  const toolbarControls = home ? read('button,[role="button"],[role="tab"],a[href]').filter(el =>
    el.closest(toolbar + ',header,nav') && !el.closest('article,table,[role="row"],[role="listitem"],[data-token],a[href*="/token/"],[role="dialog"],[aria-current="page"]')
  ).map(controlLabel) : [];
  const inputs = home ? [] : read(inputSelector);
  const homeControls = home ? buttons.map(controlLabel) : [];
  const data = {
    url: location.href, componentHints,
    mainText: main ? text(main).slice(0, 20000) : '',
    ...(layer === 'open-form' ? { templates: [...(main?.querySelectorAll('button') || [])].filter(visible).map(el => [...el.querySelectorAll('[title]')].map(x => x.getAttribute('title')))
      .filter(values => values.length >= 3).map(values => [values[0], values.at(-1)]) } : {}),
    ...(advanced ? { advancedBoardReady } : {}),
    ...(advanced ? { columns } : {}),
    ...(stock ? { stockReady: !!stockSelector && !/(?:loading|載入|加载)/i.test(text(stockSelector)) && /[\p{L}\p{N}]/u.test(text(stockSelector)) } : {}),
    ...(home ? { homeReady: read(toolbar).length > 0, homeControls, toolbarControls } : {}),
    headings: home ? [] : read(headings).map(text),
    tabs: home ? [] : read('[role="tab"]').map(text),
    labels: home || advanced ? [] : read('label,legend,p').map(text),
    buttons: home ? homeControls : buttons.map(text),
    fields: inputs.map(el =>
      [el.tagName.toLowerCase(), el.getAttribute('type') || '', el.getAttribute('aria-label') || el.getAttribute('placeholder') || ''].join('|')),
    detailFields: advanced ? [] : fields(inputs),
    selectedTab: home || advanced ? '' : read('[role="tab"][aria-selected="true"]').map(text)[0] || '',
    navigation: [...document.querySelectorAll('nav a[href]')].filter(visible).map(el => ({ text: text(el), href: el.getAttribute('href') })),
    switches: home || advanced ? 0 : read('[role="switch"],input[type="checkbox"]').length,
    ...(/\/(?:contract(?:\/create)?|agentic|campaign|announcement|bridge)\/?$/.test(path) ? {
      links: read('a[href]').map(el => {
        const title = el.querySelector('h3,h4'), description = el.querySelector('p');
        return { href: el.getAttribute('href'), text: text(el), ...(title ? { title: text(title), description: description && text(description) } : {}) };
      }),
      frames: read('iframe[src]').map(el => el.getAttribute('src')),
      articles: /\/announcement\/?$/.test(path) ? read('button').filter(el => /^(?:Learn More|Read More|瞭解更多|了解更多)$/i.test(text(el)))
        .map(el => text(el.parentElement.parentElement).split(/(?:Learn More|Read More|瞭解更多|了解更多)/i).join(' ').replace(/\s+/g, ' ').trim()) : [],
    } : {}),
  };
  // Keep the first complete board and its popup checks in the same browser
  // task, before the next market update can fill the feed and delay IPC.
  if (layer === 'advanced-filters' && advancedBoardReady && data.fields.length
      && data.navigation.length >= 4 && data.buttons.length && data.mainText
      && !/(?:verify you are human|access denied|current location.*restricted|captcha)/i.test(data.mainText)) {
    const started = Date.now();
    return checkFilters().then(result => {
      if (result.labelsAfter.join('\n') !== columns.map(c => c.label).join('\n')) throw Error('Advanced 市场栏目仍在加载');
      return { ...data, filterDurations: result.filterDurations, filterElapsed: Date.now() - started };
    });
  }
  return data;
}

function stableLabel(value, allowNumbers = false) {
  const s = String(value || '').replace(/\s+/g, ' ').trim();
  // Market/asset buttons contain ticker amounts, percentages or prices. A
  // number-only normalization would still leak changing ticker inventories.
  if (!s || /(?:0x[a-f\d]{4}|^(?:Loading|載入中?|加载中|Connect Wallet|連接錢包|登入|Log.?in|Please connect your wallet and log in)[.\s…]*$|^(?:Wallet|錢包|Active Orders|訂單)\s*[\d.,]+$)/i.test(s)
    || (!allowNumbers && /\$|\d/.test(s))) return '';
  return s;
}

const transientSignal = signal => /^按钮：(打開聊天|關閉聊天|打开聊天|关闭聊天|Open chat|Close chat)$/i.test(signal);
const pagination = /^(?:(?:previous|next|first|last) page|page\s*\d+|[上下]一[頁页]|第\s*\d+\s*[頁页]|首頁|尾頁)$/i;
const signalHash = signals => createHash('sha256').update(JSON.stringify(signals)).digest('hex');
const detailSignal = /^(?:页面控件|栏目控件|筛选字段|筛选控件|模式结构|表单字段|面板字段)：/;
const isColumnFilterSignal = (column, signal) => signal.startsWith(`筛选字段：${column} / `) || signal.startsWith(`筛选控件：${column} / `);
const publicProfile = /^(?:contract|agentic|campaign|announcement|bridge|upload|ranking|template|token)$/;
const knownAdvancedButton = /^(?:Filters?|篩選|筛选|Pause updates|Resume updates|暫停更新|繼續更新|暂停更新|继续更新|Drag to reorder|拖曳排序|拖动排序)$/i;
const dragOrPause = /(?:Pause updates|Resume updates|暫停更新|繼續更新|暂停更新|继续更新)/i;
const displayControl = value => dragOrPause.test(value) ? '暂停/继续更新' : /^drag to reorder$|拖曳排序|拖动排序/i.test(value) ? '拖曳排序' : ADVANCED_FILTER.test(value) ? '筛选' : value;
const marketNames = new Map([
  ['Newly Created', '新發行'], ['About to Launch', '即將發射'], ['Trading Volume', '交易量'], ['Graduated', '已發射'], ['Hot', '熱度'],
]);
const filterLabels = new Map([
  ['Market Cap(USD)', '市值(USD)'], ['Volume(USD)', '交易量(USD)'], ['Number of Holders', '持有者數量'],
]);

function addFields(out, prefix, fields = []) {
  for (const [index, field] of fields.entries()) {
    const name = /^[\w.:[\]-]{1,80}$/.test(field.name) ? field.name : '';
    const label = stableLabel(field.label, true) || (prefix === '面板字段：' ? `输入 ${index + 1}` : '');
    if (name || label) out.push(`${prefix}${[label || name, label && name && name !== label ? `[${name}]` : '', field.type].filter(Boolean).join(' ')}`);
  }
}

function comparableSignal(signal) {
  const normalized = signal.replace(/\/(?:en|zh-TW)(?=\/|$)/g, '')
    .replace(/^((?:标题|栏目控件|筛选字段|筛选控件)：)(.+?)(?= \/ |$)/, (_, start, label) => start + (marketNames.get(label) || label))
    .replace(/^(筛选字段：.+? \/ )(.+)$/, (_, start, label) => start + (filterLabels.get(label) || label));
  return normalized
    .replace(/^按钮：(篩選|Filters?)$/i, '按钮：筛选')
    .replace(/(\d)(?:上午|早上)/g, '$1am').replace(/(\d)(?:下午|晚上)/g, '$1pm');
}

function groupRenderedChanges(changes) {
  const groups = new Map();
  for (const change of changes) {
    const page = new URL(change.url);
    const signature = JSON.stringify([page.pathname.replace(/^\/(?:en|zh-TW)/, ''),
      change.added.map(comparableSignal).sort(), change.removed.map(comparableSignal).sort()]);
    const group = groups.get(signature) || [];
    group.push(change);
    groups.set(signature, group);
  }
  return [...groups.values()];
}

function cardCopy(value) {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/\[/g, '［').replace(/\]/g, '］').replace(/\*\*/g, '＊＊');
}

export function formatRenderedChanges(changes) {
  const link = (url, label) => `[${label}](${url})`;
  const locale = url => new URL(url).pathname.split('/')[1] === 'zh-TW' ? '繁中' : '英文';
  const sections = groupRenderedChanges(changes).map(group => {
    const change = group[0];
    const path = new URL(change.url).pathname;
    const profile = profileFor(path);
    const name = profile === 'template' ? '模板 #' + path.split('/').at(-1) : pageNames[profile] || path;
    const heading = group.length === 1
      ? link(change.url, `${name} · ${locale(change.url)}`)
      : `${name} · ${group.map(p => link(p.url, locale(p.url))).join(' / ')}`;
    // Only pair edits when a stable identity proves the relationship.
    const identity = (s, urls) => urls?.[s] || (/^(?:开关数量|可选模板)：/.test(s)
      ? s.split(' · ')[0].replace(/^开关数量：\d+$/, '开关数量') : null);
    const edits = [], paired = new Set();
    for (const current of change.added) {
      const key = identity(current, change.addedUrls);
      if (!key) continue;
      const before = change.removed.filter(s => identity(s, change.removedUrls) === key);
      if (before.length !== 1 || change.added.filter(s => identity(s, change.addedUrls) === key).length !== 1) continue;
      paired.add(before[0]); paired.add(current);
      const detail = change.addedUrls?.[current];
      const event = s => s.match(/^活动：【([^】]+)】(.+) · (\/(?:competition|presale)\/[\w-]+)$/);
      const next = event(current), previous = event(before[0]);
      if (detail && next && previous && next[2] === previous[2] && next[3] === previous[3]) {
        edits.push(cardCopy(next[2]) + ' · ' + link(detail, '详情') + '\n' + cardCopy(previous[1]) + ' → ' + cardCopy(next[1]));
        continue;
      }
      edits.push('现  ' + cardCopy(current) + (detail ? ' · ' + link(detail, '详情') : '') + '\n原  ' + cardCopy(before[0]));
    }
    const format = (list, removed, urls) => {
      if (!list.length) return '';
      const rows = [], sameType = new Map();
      for (const value of list) {
        const target = urls?.[value];
        const label = value.match(/^(标题|选项卡|按钮|功能)：(.+)$/);
        if (!target && label) {
          const type = label[1] === '标题' && profile === 'advanced' ? '栏目' : label[1];
          if (!sameType.has(type)) {
            const names = [];
            sameType.set(type, names);
            rows.push({ type, names });
          }
          sameType.get(type).push(cardCopy(label[2]));
        } else {
          rows.push(target ? `${cardCopy(value)} · ${link(target, '详情')}` : cardCopy(value));
        }
      }
      const status = removed ? `🔴 移除 ${list.length} · ${list.some(isUtility) ? '多次确认' : '两次确认'}` : `🟢 新增 ${list.length}`;
      return [`<font color="${removed ? 'red' : 'green'}">${status}</font>`,
        ...rows.map(row => typeof row === 'string' ? row : `${row.type} · ${row.names.join(' / ')}`)].join('\n');
    };
    const localizedDetails = group.slice(1).flatMap(peer =>
      [...new Set([...peer.added.map(value => peer.addedUrls?.[value]), ...peer.removed.map(value => peer.removedUrls?.[value])].filter(Boolean))]);
    return [
      `## 📍 ${heading}`,
      edits.length ? [cardStatus('changed', '修改 ' + edits.length), ...edits].join('\n') : '',
      format(change.added.filter(s => !paired.has(s)), false, change.addedUrls),
      format(change.removed.filter(s => !paired.has(s)), true, change.removedUrls),
      localizedDetails.length ? `详情 · ${localizedDetails.map(target => link(target, locale(target))).join(' / ')}` : '',
    ].filter(Boolean).join('\n');
  });
  const first = changes[0];
  const details = [...new Set([...first.added.map(value => first.addedUrls?.[value]), ...first.removed.map(value => first.removedUrls?.[value])].filter(Boolean))];
  const onlyDetailChanged = first.added.length + first.removed.length > 0
    && [...first.added, ...first.removed].every(value => first.addedUrls?.[value] || first.removedUrls?.[value]);
  return { content: sections.join('\n\n'), url: onlyDetailChanged && details.length === 1 ? details[0] : first.url };
}

function publicPageSignals(raw, url, kind) {
  const signals = [], signalUrls = {};
  const add = (key, value, target) => {
    const label = stableLabel(value, true);
    if (!label) return;
    const signal = `${key}：${label}`;
    signals.push(signal);
    if (target) signalUrls[signal] = target;
  };
  if (kind === 'bridge') {
    for (const source of raw.frames || []) {
      try {
        const frame = new URL(source, url);
        if (frame.protocol === 'https:') add('嵌入服务', frame.origin + frame.pathname);
      } catch {}
    }
  }
  if (kind === 'ranking' || kind === 'template' || kind === 'token') {
    for (const label of [...(raw.listControls || []), ...(raw.tabs || [])]) {
      if (pagination.test(label) || !/\p{L}/u.test(label) || /(?:\d[.,]\d|[$%]|copy CA|複製地址|^(\d+[\s,.]*)+(?:BNB|USD\w*)$)/i.test(label)) continue;
      add('功能', label);
    }
    if (kind === 'template') for (const label of [...(raw.headings || []), ...(raw.labels || [])]) {
      if (!/^[\d,./\s]+$/.test(label)) add('说明', label);
    }
    if (!signals.some(s => s.startsWith('功能：'))) {
      if (kind !== 'template' || !raw.componentHints || !signals.some(s => s.startsWith('说明：'))) throw Error('功能区未就绪，保留旧基线');
      raw.componentHints.unknown.push('actions');
    }
  }
  if (kind === 'upload') {
    if (!raw.headings?.length || !raw.detailFields?.length) {
      if (!raw.componentHints || !raw.buttons?.length || !raw.headings?.length && !raw.detailFields?.length) throw Error('合约表单未就绪，保留旧基线');
      raw.componentHints.unknown.push(raw.headings?.length ? 'form' : 'headings');
    }
    addFields(signals, '表单字段：', raw.detailFields);
    for (const label of raw.buttons || []) add('按钮', label);
  }
  if (kind === 'contract' || kind === 'agentic' || kind === 'upload') {
    if (kind === 'agentic') for (const label of raw.labels || []) add('说明', label);
    for (const [key, labels] of [['标题', kind === 'contract' ? raw.headings?.slice(0, 1) : raw.headings], ['选项卡', raw.tabs]]) {
      for (const label of labels || []) add(key, label);
    }
    for (const link of raw.links || []) {
      try {
        const u = new URL(link.href, url);
        const id = u.pathname.match(/^\/(?:(?:en|zh-TW)\/)?contract\/(\d{1,24})\/?$/)?.[1];
        if (kind === 'contract' && id && u.origin === url.origin) {
          if (!link.title) {
            if (!raw.componentHints) throw Error('模板标题未就绪，保留旧基线');
            raw.componentHints.unknown.push('catalogue');
            continue;
          }
          add('模板', [link.title, link.description, '#' + id].filter(Boolean).join(' · '), url.href + '/' + id);
          continue;
        }
        if (u.protocol !== 'https:' || /\/(?:contract\/(?:\d+|profile|collection)|token|user)(?:\/|$)/i.test(u.pathname)) continue;
        add('页面链接', `${link.text} → ${u.origin === url.origin ? u.pathname : u.origin + u.pathname}`);
      } catch (error) { if (!(error instanceof TypeError)) throw error; }
    }
  }
  if (kind === 'campaign') {
    let waitingForTitle = false;
    for (const label of raw.buttons || []) {
      if (/^(?:Project List|Credits|項目列表|積分)$/i.test(label)) add('选项卡', label);
    }
    for (const link of raw.links || []) {
      try {
        const u = new URL(link.href, url);
        if (u.protocol !== 'https:' || !link.text) continue;
        const object = u.origin === url.origin && u.pathname.match(/^\/(?:(?:en|zh-TW)\/)?((?:presale|competition)\/[a-zA-Z0-9_-]{1,80})\/?$/);
        if (u.origin === url.origin && !object) continue;
        // Campaign cards link to the language-neutral route, then the site
        // resolves it to the active locale. Retain the event ID across locales.
        const badge = link.text.match(/^(?:ENDED\b|LIVE\b|UPCOMING\b|已[結结]束|[進进]行中|即[將将][開开]始)/i)?.[0] || '';
        const title = link.text.slice(badge.length).trim();
        // A status badge can arrive before the title and the tab strip.
        // Never commit an anonymous link as a named event or mass deletion.
        if (!title.trim()) { waitingForTitle = true; continue; }
        const locale = u.pathname.match(/^\/(en|zh-TW)\//)?.[1] || url.pathname.split('/')[1];
        const target = object ? `${url.origin}/${locale}/${object[1]}` : '';
        const phase = !badge ? '' : /^(ENDED|已)/i.test(badge) ? '已结束' : /^(LIVE|[進进])/i.test(badge) ? '进行中' : '即将开始';
        add('活动', (phase ? '【' + phase + '】' : '') + title + ' · ' + (object ? '/' + object[1] : u.origin + u.pathname), target);
      } catch {}
    }
    if (waitingForTitle) {
      if (!raw.componentHints) throw Error('活动标题未就绪，保留旧基线');
      raw.componentHints.unknown.push('events');
    }
  }
  if (kind === 'announcement') for (const article of raw.articles || []) add('公告', article);
  const content = kind === 'campaign' ? signals.some(s => s.startsWith('活动：'))
    : kind === 'contract' ? signals.some(s => s.startsWith('模板：')) : signals.length > 0;
  // A real empty list can remove the final item. Do not infer this from
  // an empty shell, hidden iframe, transient challenge or unfinished title.
  const emptyList = raw.componentHints?.empty && !raw.componentHints.loading
    && ['contract', 'campaign', 'announcement'].includes(kind);
  if (!content && !emptyList) throw Error('公开页面主体未完成核验，保留旧基线');
  const sorted = [...new Set(signals)].sort();
  const result = { url: url.href, kind, signals: sorted, signalUrls, hash: signalHash(sorted) };
  if (kind === 'ranking' && raw.exampleToken) {
    const target = new URL(raw.exampleToken, url).href;
    if (publicDetail.test(target) && target.includes('/token/')) result.exampleToken = target;
  }
  return result;
}

const advancedLegacyControls = {
  en: new Set(['标题：About to Launch', '标题：Graduated', '标题：Hot', '标题：Newly Created', '标题：Trading Volume']),
  'zh-TW': new Set(['按钮：篩選', '标题：交易量', '标题：即將發射', '标题：已發射', '标题：新發行', '标题：熱度']),
};

export function normalizeRenderedDom(raw, url) {
  const requested = new URL(url);
  const actual = new URL(raw.url || url);
  if (requested.origin !== 'https://four.meme' || actual.origin !== requested.origin || actual.pathname.replace(/\/$/, '') !== requested.pathname.replace(/\/$/, '')) throw Error('渲染页面发生非预期跳转');
  const profile = profileFor(requested.pathname);
  if (profile === 'bridge') return publicPageSignals(raw, requested, profile);
  if (!raw.mainText || /(?:verify you are human|access denied|current location.*restricted|captcha)/i.test(raw.mainText)) throw Error('渲染页面未就绪或被源站拦截');
  if (publicProfile.test(profile)) return publicPageSignals(raw, requested, profile);
  const type = /\/create-token$/.test(requested.pathname) ? 'create' : /\/4stock$/.test(requested.pathname) ? 'stock' : /\/advanced$/.test(requested.pathname) ? 'advanced' : 'home';
  if (type === 'create' && (raw.fields?.length < 3 || !raw.headings?.length || raw.switches < 1)) {
    if (!raw.componentHints || !raw.tabs?.length || !raw.headings?.length || !raw.fields?.length) throw Error('创建表单未完整渲染，保留旧基线');
    if (raw.fields.length < 3) raw.componentHints.unknown.push('form', 'inputs', 'labels');
    if (raw.switches < 1 && raw.componentHints.loading) raw.componentHints.unknown.push('switches');
  }
  if (type === 'stock' && !(raw.stockReady === true && raw.fields?.length >= 1)) {
    if (!raw.componentHints || !raw.buttons?.length || !raw.headings?.length || !raw.navigation?.length) throw Error('4Stock资产选择器尚未就绪，保留旧基线');
    raw.componentHints.unknown.push('panel', 'inputs', 'labels');
  }
  if (['home', 'advanced'].includes(type) && (raw.navigation?.length < 4 || !raw.buttons?.length || /^(?:Loading|載入中)[.\s…]*$/i.test(raw.mainText))) throw Error('页面核心区域未完整渲染，保留旧基线');
  if (type === 'home' && raw.homeReady === false) throw Error('首页功能工具栏未就绪，保留旧基线');
  if (type === 'advanced' && (raw.advancedBoardReady !== true || !raw.fields?.length)) throw Error('Advanced 市场栏目或核心控件尚未渲染，保留旧基线');
  const signals = [];
  for (const [key, label] of [['headings', '标题'], ['tabs', '选项卡'], ['labels', '字段']]) {
    if (type === 'home') continue; // Home coverage is navigation, not the live token feed.
    if (key === 'labels' && !['create', 'stock'].includes(type)) continue;
    for (const v of raw[key] || []) { const s = stableLabel(v, true); if (s) signals.push(`${label}：${s}`); }
  }
  // Only stable functional buttons, not token cards or dynamic market filters.
  const buttons = type === 'home' ? [] : type === 'create' || type === 'stock' ? raw.buttons || [] : (raw.buttons || []).filter(x => /^(?:搜尋|Search|篩選|Filters?|Refresh token list|Clear|全部代幣|普通代幣|Tax 代幣|Open Four|All Tokens|Normal Tokens|Tax Tokens)$/i.test(x));
  for (const v of buttons) { const s = stableLabel(v); if (s) signals.push(`按钮：${s}`); }
  for (const v of type === 'home' ? [] : raw.fields || []) { if (!/搜尋更多.*(?:MEME|RWA)|Search more/i.test(v)) signals.push(`输入框：${v.slice(0, 180)}`); }
  if (type === 'create') {
    signals.push(`开关数量：${raw.switches}`);
    for (const label of ['CRYPTO', 'MEME', 'RWA', 'PREIPO', '反狙擊', '啟用稅收', 'Anti-sniper', 'Enable Tax']) {
      if (raw.mainText.includes(label)) signals.push(`功能：${label}`);
    }
    const mode = raw.selectedTab || '';
    if (mode) addFields(signals, `表单字段：${mode} / `, raw.detailFields);
    if (raw.openMode) {
      const { headings, tabs, detailFields, switches, labels, buttons } = raw.openMode;
      const openLabel = raw.openMode.selectedTab;
      for (const [name, description] of raw.openMode.templates || []) {
        if (name && description) signals.push('可选模板：' + name + ' · ' + description);
      }
      for (const value of [...headings, ...labels]) {
        const label = stableLabel(value, true);
        if (label) signals.push(`模式结构：${openLabel} / ${label}`);
      }
      for (const value of buttons) {
        const label = stableLabel(value);
        if (label && !transientSignal(`按钮：${label}`)) signals.push(`模式结构：${openLabel} / 按钮 ${label}`);
      }
      if (tabs.length) signals.push(`模式结构：${openLabel} / 开关数量 ${switches}`);
      addFields(signals, `表单字段：${openLabel} / `, detailFields);
    }
  }
  if (type === 'stock') {
    addFields(signals, '面板字段：', raw.detailFields);
  }
  if (type === 'home') {
    const controls = raw.homeControls || raw.buttons || [];
    const scoped = new Set(raw.toolbarControls ?? raw.homeControls ?? []);
    for (const value of new Set([...controls, ...scoped])) {
      const label = stableLabel(value, true);
      if (pagination.test(label)) continue;
      if (!knownHomeControl(label) && (!scoped.has(value) || !label || label.length > 120
        || !/\p{L}/u.test(label) || /[<>\[\]@]|\d[.,]\d+\s*(?:BNB|USDT|USDC)|^(?:BNB|USDT|USDC|Buy|Sell|Trade|Swap|Balance|Profile|Login|Sign in|Logout|Settings|Open chat|Close chat|買入|賣出|交易|錢包|聊天|登入|登出)$/i.test(label))) continue;
      signals.push(`页面控件：${/^search$/i.test(label) ? 'Search' : label}`);
    }
  }
  if (type === 'advanced') {
    for (const column of raw.columns || []) {
      if (!column.label) continue;
      for (const control of column.controls.filter(x => knownAdvancedButton.test(x) || stableLabel(x))) signals.push(`栏目控件：${column.label} / ${displayControl(control)}`);
      if (!column.filter) continue;
      for (const value of column.filter.labels) {
        const label = stableLabel(value, true);
        if (label) signals.push(`筛选字段：${column.label} / ${label}`);
      }
      addFields(signals, `筛选字段：${column.label} / `, column.filter.fields);
      for (const control of column.filter.controls) {
        const label = stableLabel(control);
        if (label) signals.push(`筛选控件：${column.label} / ${label}`);
      }
    }
  }
  for (const link of raw.navigation || []) {
    try {
      const u = new URL(link.href, requested);
      if (u.origin === requested.origin && !isInfrastructureRoute(u.pathname) && !/\/(?:token\/[^/]+|contract\/\d+)(?:\/|$)/.test(u.pathname)) signals.push(`导航：${link.text.slice(0, 80)} → ${u.pathname}`);
    } catch {}
  }
  const normalized = [...new Set(signals)].filter(s => !transientSignal(s)).sort();
  if (normalized.length < 5) throw Error('渲染结构信息不足，保留旧基线');
  return { url, signals: normalized, hash: signalHash(normalized), kind: type,
    ...(raw.openMode?.templates?.length === 0 ? { templatesPending: true } : {}),
    ...(raw.stableCapture ? { stableCapture: true } : {}),
    ...(raw.filterUnverified?.length ? { filterUnverified: raw.filterUnverified } : {}),
    ...(raw.captureVersion === 2 ? { captureVersion: 2 } : {}),
    ...(type === 'advanced' ? { advancedBoardVerified: true } : {}) };
}

// Only this dedicated subprocess owns Chromium. Deadline kills its browser
// process group, discards the IPC generation, and recreates it on the next poll.
export function createRenderClient({ timeoutMs = 30000, workerFile = fileURLToPath(new URL('./frontend-render-worker.mjs', import.meta.url)), forkFn = fork } = {}) {
  let child, browserPid, pending, sequence = 0;
  function kill() {
    const old = child, pid = browserPid;
    child = null; browserPid = null;
    if (old) {
      old.removeAllListeners();
      old.on('error', () => {});
      old.kill('SIGTERM');
      const timer = setTimeout(() => old.kill('SIGKILL'), 1000); timer.unref?.();
    }
    if (Number.isSafeInteger(pid) && pid > 1) {
      if (process.platform === 'win32') execFile('taskkill', ['/pid', String(pid), '/T', '/F'], { windowsHide: true }, () => {});
      else { try { process.kill(-pid, 'SIGKILL'); } catch { try { process.kill(pid, 'SIGKILL'); } catch {} } }
    }
  }
  function finish(error, result) {
    if (!pending) return;
    const p = pending; pending = null; clearTimeout(p.timer);
    if (error) { error.results = p.results; kill(); p.reject(error); } else p.resolve(result);
  }
  function start() {
    const env = Object.fromEntries(['PATH', 'Path', 'HOME', 'USER', 'TMP', 'TEMP', 'TMPDIR', 'SystemRoot', 'WINDIR', 'XDG_RUNTIME_DIR', 'FOURMEME_CHROMIUM_PATH'].filter(k => process.env[k]).map(k => [k, process.env[k]]));
    child = forkFn(workerFile, [], { env, execArgv: ['--max-old-space-size=128'], stdio: ['ignore', 'ignore', 'pipe', 'ipc'], windowsHide: true });
    const current = child;
    // Keep only a coarse failure class. Never copy browser stderr to logs.
    let failure = '';
    child.stderr?.on('data', chunk => {
      if (/heap out of memory|reached heap limit|allocation failed/i.test(chunk)) failure = 'heap-limit';
      else if (!failure && /browser.*disconnected|target closed/i.test(chunk)) failure = 'browser-disconnected';
    });
    child.on('message', msg => {
      if (child !== current) return;
      if (msg.type === 'browser') { browserPid = msg.pid; return; }
      if (msg.id !== pending?.id) return;
      if (msg.type === 'progress' && pending) {
        const mb = value => Math.round(value / 1048576);
        pending.stage = `${new URL(msg.url).pathname} ${msg.phase} rss=${mb(msg.rss)}MB heap=${mb(msg.heapUsed)}MB`;
        return;
      }
      if (msg.type === 'page') {
        if (msg.result?.url !== pending.urls[pending.results.length]) return;
        pending.results.push(msg.result);
        // Give the next locale its own deadline. Progress messages alone
        // cannot extend a stalled page, or a stalled final cleanup.
        if (pending.results.length < pending.urls.length) pending.timer.refresh();
        return;
      }
      finish(msg.error ? Error(msg.error) : null, msg.results);
    });
    child.on('error', error => finish(error));
    child.on('exit', (code, signal) => {
      if (child !== current) return;
      if (pending) finish(Error(`渲染工作器退出 code=${code} signal=${signal} ${pending.stage || 'launch'} ${failure}`.trim()));
      else kill();
    });
  }
  return {
    scan(urls, baselines = {}) {
      if (pending) return Promise.reject(Error('渲染工作器忙碌'));
      return new Promise((resolve, reject) => {
        const id = ++sequence;
        pending = { id, urls, resolve, reject, results: [], timer: setTimeout(() => finish(Error(`页面渲染超过${timeoutMs}ms，已隔离并重建工作器 ${pending?.stage || 'launch'}`)), timeoutMs) };
        try { if (!child) start(); child.send({ id, urls, baselines }, error => { if (error && pending?.id === id) finish(error); }); }
        catch (error) { finish(error); }
      });
    },
    close() { if (pending) finish(Error('渲染工作器停止')); else kill(); },
  };
}

export function createFrontendRenderMonitor({ store, client, now = Date.now, urls = RENDER_URLS, optionalUrls = [], evidenceFor = () => null, stopped = () => false, wake = () => {}, log = () => {} }) {
  let closed = false, cursor = 0, writes = Promise.resolve();
  const busy = new Set();
  function commit(fn) {
    const work = writes.then(() => closed || stopped() ? undefined : store.transaction(fn));
    writes = work.catch(() => {});
    return work;
  }
  const read = () => store.state._frontendRendered || { pages: {}, health: {} };
  const notice = (title, content, template = 'orange', url = 'https://four.meme') => ({ title, content, template, skipAi: true, moduleContext: 'Four.meme 前端渲染核验', url });
  async function poll(targets = urls, lane = client) {
    if (busy.has(lane) || closed || stopped() || !targets.length) return false;
    busy.add(lane);
    const startedAt = now();
    try {
      let results;
      try {
        const ordered = [...targets.slice(cursor % targets.length), ...targets.slice(0, cursor % targets.length)];
        cursor = (cursor + 2) % targets.length;
        const pages = read().pages;
        const baselines = Object.fromEntries(ordered.map(url => [url, pages[url]?.signals || []]));
        results = await lane.scan(ordered, baselines);
      }
      catch (error) { const partial = error.results || []; results = [...partial, ...targets.filter(url => !partial.some(r => r.url === url)).map(url => ({ url, error: error.message }))]; }
      if (closed || stopped()) return false;
      const byUrl = new Map((results || []).map(r => [r.url, r]));
      const notices = [];
      await commit(async () => {
        const state = structuredClone(read());
        state.pages ||= {}; state.health ||= {};
        const changes = [], initialized = [], errors = [];
        for (const url of targets) {
          const result = byUrl.get(url);
          const observedAt = Math.min(now(), Math.max(startedAt, result?.observedAt || startedAt));
          const timing = result?.timing;
          let old = state.pages[url];
          if (!result || result.error || !result.data) {
            const error = result?.error || '未收到页面结果';
            state.pages[url] = { ...old, lastAttemptAt: startedAt, timing, lastError: error };
            errors.push(`${new URL(url).pathname}：${error}`); continue;
          }
          let data;
          try { data = normalizeRenderedDom(result.data, url); }
          catch (error) { state.pages[url] = { ...old, lastAttemptAt: startedAt, timing, lastError: error.message }; errors.push(`${new URL(url).pathname}：${error.message}`); continue; }
          if (result.data.componentCheck) {
            reconcileComponents(old, data, result.data.componentCheck);
            data.hash = signalHash(data.signals);
          }
          if (old?.signals && data.filterUnverified?.length) {
            const retained = old.signals.filter(signal => data.filterUnverified.some(column => isColumnFilterSignal(column, signal)));
            data.signals = [...new Set([...data.signals, ...retained])].sort();
            data.hash = signalHash(data.signals);
          }
          if (data.templatesPending && old?.signals && data.components?.states?.presets !== 'ABSENT') {
            data.signals = [...new Set([...data.signals, ...old.signals.filter(s => s.startsWith('可选模板：'))])].sort();
            data.hash = signalHash(data.signals);
          }
          if (old?.hash && !old.catalogueVersion && result.data.captureVersion === 2) {
            // Backfill newly measured dimensions only. An unrelated live change
            // or an unresolved control still goes through the normal comparison.
            const backfill = data.signals.filter(s => /^(?:模板|可选模板|说明)：/.test(s));
            if (backfill.length) {
              const signals = [...new Set([...old.signals, ...backfill])].sort();
              old = { ...old, signals, hash: signalHash(signals) };
            }
          }
          if (old?.hash && !old.catalogueVersion && data.kind === 'campaign') {
            const byTitle = new Map(data.signals.map(s => [s.replace(/^活动：【[^】]+】/, '活动：'), s]));
            const signals = old.signals.map(s => byTitle.get(s) || s).sort();
            old = { ...old, signals, hash: signalHash(signals) };
          }
          if (!data.templatesPending || old?.catalogueVersion) data.catalogueVersion = 1;
          // Don't emit a removal for support widgets in old snapshots.
          if (old?.signals?.some(transientSignal)) {
            const signals = old.signals.filter(s => !transientSignal(s));
            old = { ...old, signals, hash: signalHash(signals) };
          }
          if (old?.hash && data.advancedBoardVerified && !old.advancedBoardVerified) {
            // Older snapshots may have accepted the toolbar-only shell. Adopt
            // only the known controls present in this verified board silently.
            const known = advancedLegacyControls[new URL(url).pathname.split('/')[1]];
            const signals = [...new Set([...old.signals, ...data.signals.filter(signal => known?.has(signal))])].sort();
            old = { ...old, signals, hash: signalHash(signals), candidateHash: undefined };
          }
          if (old?.hash && data.captureVersion === 2 && old.captureVersion !== 2) {
            // Backfill only the newly observed profile dimensions. Existing
            // production signals and any real changes remain comparable.
            const signals = [...new Set([...old.signals, ...data.signals.filter(signal =>
              detailSignal.test(signal) || (data.kind === 'advanced' && signal === '按钮：Filters'))])].sort();
            old = { ...old, signals, hash: signalHash(signals), candidateHash: undefined };
          }
          if (old?.hash && old.filterUnverified?.length) {
            const uninitialized = old.filterUnverified.filter(column => !old.signals.some(signal => isColumnFilterSignal(column, signal)));
            const backfill = data.signals.filter(signal => uninitialized.some(column => isColumnFilterSignal(column, signal)));
            if (backfill.length) {
              const signals = [...new Set([...old.signals, ...backfill])].sort();
              old = { ...old, signals, hash: signalHash(signals), candidateHash: undefined };
            }
          }
          if (old?.hash && data.kind === 'campaign' && old.signals.some(s => s.startsWith('活动：· '))) {
            // Migrate pre-stability snapshots by event ID / external URL.
            // A genuinely new event and later edits remain comparable.
            const names = new Map(data.signals.filter(s => s.startsWith('活动：'))
              .map(s => [s.split(' · ').at(-1), s]));
            const signals = old.signals.map(s => s.startsWith('活动：· ') ? names.get(s.slice('活动：· '.length)) || s : s);
            if (old.signals.every(s => s.startsWith('活动：· '))) {
              signals.push(...data.signals.filter(s => s.startsWith('选项卡：')));
            }
            const merged = [...new Set(signals)].sort();
            old = { ...old, signals: merged, hash: signalHash(merged) };
          }
          // The previous first-valid sampler missed the existing search bar
          // on this verified build. Only backfill that known gap once.
          if (old?.captureVersion === 2 && !old.stableCapture && data.stableCapture && data.kind === 'home'
            && !old.homeSearchCandidate && store.state._frontendRenderSchedule?.pages[url]?.fingerprint?.startsWith('8069733ea7e04500')) {
            const search = data.signals.find(s => /^页面控件：(Search|搜尋)$/.test(s));
            if (search && !old.signals.includes(search)) {
              const signals = [...old.signals, search].sort();
              old = { ...old, signals, hash: signalHash(signals) };
            }
          }
          if (data.kind === 'ranking' && publicDetail.test(old?.exampleToken)
              && !state.pages[old.exampleToken]?.lastError) data.exampleToken = old.exampleToken;
          if (!old?.hash) {
            if (urls.includes(url)) initialized.push(data);
          } else if (old.hash !== data.hash) {
            const confirmed = confirmSignals(old, data, observedAt, evidenceFor(url));
            data.hash = signalHash(data.signals);
            // Keep the confirmed baseline. Filter individual rows before counting,
            // grouping locales and choosing the card colour.
            const report = signal => data.kind !== 'home' || !/^页面控件：(Search|搜尋|搜索)$/i.test(signal);
            const added = confirmed.added.filter(report), removed = confirmed.removed.filter(report);
            if (added.length || removed.length) changes.push({ url, added, removed, addedUrls: data.signalUrls, removedUrls: old.signalUrls });
          }
          state.pages[url] = { ...data, timing, observedAt, lastAttemptAt: startedAt, lastSuccessAt: now(), lastError: '' };
        }
        if (initialized.length) notices.push({
          ...notice('Four.meme 页面渲染覆盖已补齐', [
            cardStatus('healthy', `建立 ${initialized.length} 个页面基线`),
            '本卡记录首次基线，功能变更将在后续比较时报告。',
            ...initialized.map(p => {
              const path = new URL(p.url).pathname;
              const summary = p.signals.filter(s => /标题：|选项卡：|功能：|按钮：(?:鑄造|贖回|兌換|Mint|Redeem|Convert)/.test(s)).slice(0, 10);
              return `[${path}](${p.url}) · ${summary.join(' / ') || '导航与功能控件'}`;
            }),
            cardTime(now()),
          ].join('\n'), 'green'),
          cardOpts: { showDetailLink: false },
        });
        if (changes.length) {
          const { content, url } = formatRenderedChanges(changes);
          const template = changes.some(change => change.removed.length) ? 'orange' : 'green';
          notices.push({
            ...notice('Four.meme 页面可见功能变更', `${content}\n${cardTime(now())}`, template, url),
            cardOpts: { showDetailLink: false },
          });
        }
        const health = state.health;
        const extra = [...optionalUrls, ...renderDetails(state.pages, optionalUrls)];
        const failed = extra.filter(url => state.pages[url]?.lastError);
        for (const url of extra) {
          const page = state.pages[url];
          if (page?.lastError) page.failureSince ??= startedAt;
        }
        health.optionalFailed = failed.length;
        if (failed.length) {
          health.optionalHealthySince = 0;
          if (!health.optionalAlerted && failed.some(url => now() - state.pages[url].failureSince >= 60000)) {
            health.optionalAlerted = true;
            notices.push(notice('Four.meme 公开页面核验异常', [
              cardStatus('warning', '保留旧基线 · 自动重试'),
              ...failed.map(url => new URL(url).pathname + ' · ' + state.pages[url].lastError),
              cardTime(now()),
            ].join('\n'), 'yellow'));
          }
        } else if (health.optionalAlerted) {
          health.optionalHealthySince ||= now();
          if (now() - health.optionalHealthySince >= 30000) {
            health.optionalAlerted = false;
            notices.push(notice('Four.meme 公开页面核验恢复', cardStatus('healthy', '公开页面核验已恢复') + '\n' + cardTime(now()), 'green'));
          }
        }
        // A partial scan must not declare unvisited failed pages recovered.
        errors.length = 0;
        for (const url of urls) if (state.pages[url]?.lastError || !state.pages[url]?.hash) errors.push(`${new URL(url).pathname}：${state.pages[url]?.lastError || '等待首次采集'}`);
        health.lastAttemptAt = startedAt; health.lastDurationMs = now() - startedAt;
        health.failedPages = errors.length; health.completePages = urls.length - errors.length;
        health.lastError = errors.join('；').slice(0, 2500);
        if (errors.length) {
          health.firstFailureAt ??= startedAt; health.healthySince = 0;
          if (now() - health.firstFailureAt >= 60000 && !health.alerted) {
            health.alerted = true;
            notices.push(notice('Four.meme 页面渲染核验异常', `${cardStatus('warning', `渲染核验异常 / 影响 ${errors.length} 页`)}\n${health.lastError}\n保留旧基线，静态抓取和渲染重试继续。\n${cardTime(now())}`, 'yellow'));
          }
        } else {
          health.lastSuccessAt = now(); health.firstFailureAt = null;
          if (health.alerted) {
            health.healthySince ||= now();
            if (now() - health.healthySince >= 30000) {
              health.alerted = false;
              notices.push(notice('Four.meme 页面渲染核验恢复', `${cardStatus('healthy', '核心页面已持续完整采集30秒')}\n继续比较旧基线。\n${cardTime(now())}`, 'green'));
            }
          }
        }
        store.state._frontendRendered = state;
        for (const n of notices) await store.enqueue(n);
      });
      for (const n of notices) log(`[前端渲染] ${n.title}`);
      wake();
      return true;
    } finally { busy.delete(lane); }
  }
  return { poll, close: () => { closed = true; client.close(); }, summary: () => {
    const state = read();
    const pages = [...urls, ...optionalUrls, ...renderDetails(state.pages, optionalUrls)].map(url => {
      const item = state.pages[url];
      return [url, { lastSuccessAt: item?.lastSuccessAt || 0, lastError: item?.lastError || '',
        initialized: !!item?.hash, timing: item?.timing, components: item?.components, observedAt: item?.observedAt, waitingSignals: item?.signalCandidates?.length || 0, ...(item?.filterUnverified?.length ? { filterUnverified: item.filterUnverified } : {}) }];
    });
    return { ...state.health, running: busy.size > 0, targetPages: urls.length, pages: Object.fromEntries(pages) };
  } };
}
