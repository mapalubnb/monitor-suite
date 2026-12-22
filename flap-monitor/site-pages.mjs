import { parseHTML } from 'linkedom';
import { createHash } from 'node:crypto';
import { formatBeijingTime } from '../shared/display-format.cjs';
import { pageCards } from './page-elements.mjs';
import { signalLine } from './public-ui.mjs';

const origin = 'https://flap.sh';
const mapUrl = origin + '/sitemap.xml';
const names = {
  '/board': '首页',
  '/apps': '小程序',
  '/locker': '锁仓',
  '/locker/new': '新建锁仓',
  '/event': '活动',
  '/ai': 'AI 预言机',
  '/prelaunch': '预留合约地址',
  '/terms-of-service': '服务条款',
  '/brand-guideline': '品牌指南',
  '/bnb/CAstore/submit': '项目提交',
  '/bnb/CAstore': '机制模板',
  '/launch': '税收代币创建',
  '/create': '无税代币创建',
  '/event/bstocks': '股票代币活动',
  '/event/degen-id': 'Degen ID',
  '/trading-festival': '交易节',
};
const hash = (s) => createHash('sha256').update(s).digest('hex').slice(0, 24);
const clean = (s) =>
  String(s || '')
    .replace(/\s+/g, ' ')
    .trim();
const dynamic = /^\/([\w-]+)\/0x[a-f0-9]{40}(\/taxinfo)?$/i;
const board = /\/board$/i;
const skip =
  /^\/(?:api|_next|cdn-cgi|static|assets|auth|oauth|login|logout|signout|callback|connect|redirect|admin|debug|account|download|wallet|settings|profile|robinhood\/CAstore|bnb\/CAstore\/vault)(?:\/|$)|^\/apps\/|agent-bonding-curve|\/(?:delete|confirm|approve|sign|execute|revoke|unsubscribe|logout)(?:\/|$)/i;
const languages = ['zh', 'en'];
const primary = new Set(['/launch', '/create', '/bnb/CAstore']);

// Only publicly linked page paths. Never follow action links, arbitrary query
// strings, off-site hosts or private identifiers. Details are sampled separately.
export function siteUrl(raw, lang = 'zh', allowDetail = false) {
  try {
    if (typeof raw !== 'string' || !raw || /^(?:#|\?|\/\/)|[\\\s]/.test(raw)) return;
    const u = new URL(raw, origin);
    if (u.origin !== origin || u.username || u.password) return;
    let p = u.pathname.replace(/\/+$/, '') || '/board';
    if (p === '/bnb/board') p = '/board';
    if (skip.test(p) || !/^\/[a-z\d_-]+(?:\/[a-z\d_-]+){0,5}$/i.test(p) || p.length > 128) return;
    if (/0x[a-f0-9]{8}|[a-z\d_-]{36,}|\/\d{5,}/i.test(p) && !(allowDetail && dynamic.test(p))) return;
    if (!languages.includes(lang)) return;
    return origin + p + (['/launch', '/create'].includes(p) ? '?chain=bnb&' : '?') + 'lang=' + lang;
  } catch {
    return;
  }
}
function primaryPage(url) {
  const u = new URL(url);
  return primary.has(u.pathname) && u.searchParams.get('lang') === 'zh';
}
export function mapLinks(xml) {
  if (!/<urlset\b/.test(xml) || !/<\/urlset>/.test(xml)) throw Error('站点地图不完整');
  const urls = new Set();
  for (const m of xml.matchAll(/<loc>\s*([^<]+?)\s*<\/loc>/gi)) {
    const raw = m[1].replaceAll('&amp;', '&');
    if (!raw.startsWith(origin + '/')) continue;
    const u = siteUrl(raw, new URL(raw).searchParams.get('lang') || 'zh');
    if (u) urls.add(u);
  }
  if (!urls.size) throw Error('站点地图无有效链接');
  return [...urls].sort();
}
function titleOf(url) {
  if (url === mapUrl) return '站点地图';
  const { pathname: p, searchParams: q } = new URL(url);
  const detail = dynamic.exec(p);
  let name =
    names[p] ||
    (/^\/\w+\/CAstore$/i.test(p)
      ? p.split('/')[1].toUpperCase() + ' 机制模板'
      : board.test(p)
        ? p.split('/')[1].toUpperCase() + ' 看板'
        : detail
          ? detail[1].toUpperCase() + (detail[2] ? ' 税费详情' : ' 代币详情') + '样本'
          : p);
  return name + (q.get('lang') === 'en' ? ' · EN' : '');
}
export function discoverLinks(doc, url) {
  const path = new URL(url).pathname;
  const links = new Set(),
    details = new Map();
  for (const a of doc.querySelectorAll('a[href]')) {
    const raw = a.getAttribute('href');
    if (!raw || !/^(?:\/|https:\/\/flap\.sh\/)/.test(raw)) continue;
    const u = siteUrl(raw, 'zh', board.test(path));
    if (!u) continue;
    const p = new URL(u).pathname;
    const m = dynamic.exec(p);
    if (m) {
      const key = m[1] + (m[2] || '');
      if (!details.has(key)) details.set(key, u);
    } else if (!a.closest('article [data-user-content],[data-user-content]')) links.add(p);
  }
  return { links: [...links].sort(), details: [...details.values()] };
}
const norm = (s) => clean(s).replace(/\s*[(（][\d,.]+[)）]$/, '');
const noise =
  /^(?:[—….\s-]+|(?:loading|正在加载|正在載入|加载中|載入中|请稍候|請稍候)[.…\s]*|0x[a-f\d]{3,}(?:\.{2,}|…)[a-f\d]+|[+-]?[\d.,]+[kms]? (?:秒前|分钟前|小時前|minutes? ago)|\d{1,2}:\d\d(?::\d\d)?)$/i;
const marketNoise =
  /^(?:[+\-$€¥\s\d.,:%/×x]+(?:[kmb]|BNB|USD[T]?|ETH|万|億)?|.*(?:\d+秒前|\d+分钟前|\d+小时前))$/i;
const critical =
  /费率|費率|手续费|手續費|利率|收费|税率|稅率|白名單|白名单|权限|權限|最低|最高|限制|禁止|暂停|暫停|分配|fee\b|limit\b|whitelist|permission|disabled|paused/i;
const attrs = [
  'placeholder',
  'title',
  'aria-label',
  'aria-checked',
  'aria-expanded',
  'min',
  'max',
  'step',
  'accept',
  'alt',
  'data-state',
];
function cleanRef(raw, url) {
  try {
    if (!raw || /^(?:#|mailto:|javascript:|data:|\/cdn-cgi)/i.test(raw)) return '';
    const u = new URL(raw, url);
    if (
      u.protocol !== 'https:' ||
      u.username ||
      u.password ||
      /0x[a-f\d]{40}|agent-bonding-curve/i.test(u.pathname)
    )
      return '';
    const q = new URLSearchParams();
    for (const [k, v] of u.searchParams)
      if (/^(chain|tab|mode|view|lang|type|agentId)$/i.test(k) && /^[\w-]{1,40}$/.test(v)) q.set(k, v);
    return (u.origin === origin ? '' : u.origin) + u.pathname + (q.size ? '?' + q : '');
  } catch {
    return '';
  }
}
export function siteView(html, url) {
  if (
    !/<\/html\s*>/i.test(html) ||
    !/<body\b/i.test(html) ||
    /<title[^>]*>\s*(?:403|404|500|502|503|service unavailable|just a moment|access denied|error|not found)/i.test(
      html,
    ) ||
    /<meta[^>]+name=["']next-error["']|<html[^>]*id=["']__next_error__/.test(html)
  )
    throw Error('页面响应无效');
  const doc = parseHTML(html).document;
  const root = doc.querySelector('body');
  if (!root) throw Error('页面无正文');
  const path = new URL(url).pathname,
    market = board.test(path),
    detail = dynamic.test(path);
  const { links, details } = discoverLinks(root, url);
  const assets = [
    ...new Set(
      [...doc.querySelectorAll('script[src],link[rel=stylesheet]')]
        .map((e) => e.getAttribute('src') || e.getAttribute('href'))
        .map((x) => x?.split('?')[0])
        .filter((x) => /^\/_next\/static\/[^?]+\.(?:js|css)/.test(x)),
    ),
  ].sort();
  const rows = [],
    seen = new Set();
  let area = '正文';
  const add = (kind, value, hidden = false, section = area) => {
    const text = norm(value);
    if (
      !text ||
      noise.test(text) ||
      ((market || detail) && marketNoise.test(text)) ||
      text.length > 3000 ||
      /agent-bonding-curve/i.test(text)
    )
      return;
    const key = JSON.stringify([kind, text, hidden, section]);
    if (seen.has(key)) return;
    seen.add(key);
    rows.push([kind, text, hidden, section]);
  };
  if (!detail) {
    add('页面标题', doc.querySelector('title')?.textContent, false, '页面信息');
    add('简介', doc.querySelector('meta[name=description]')?.getAttribute('content'), false, '页面信息');
  }
  if (market)
    for (const a of root.querySelectorAll('a[href*="/0x"]')) {
      if (
        !a.getAttribute('href').includes('/taxinfo') &&
        a.parentElement?.matches('div,li,tr,article') &&
        (a.matches('.absolute') || a.parentElement.matches('tr,li,article'))
      )
        a.parentElement.remove();
    }
  for (const e of root.querySelectorAll(
    'nav,script,noscript,style,svg,template,title,meta,time,[aria-busy=true],[role=timer],[data-dynamic],[data-live-price],[data-cfemail],a[href*="/cdn-cgi/"],a[href*="/0x"],[data-user-content]',
  ))
    e.remove();
  for (const e of [root, ...root.querySelectorAll('*')]) {
    const tag = e.localName;
    const heading = /^h[1-6]$/.test(tag);
    const control = e.matches(
      'button,label,a,summary,select,option,input,textarea,[role=button],[role=tab],[role=switch]',
    );
    if (detail && !control && !heading && !e.matches('th,[role=columnheader]')) continue;
    const hidden = !!e.closest(
      '[hidden]:not([id^="S:"]),[aria-hidden=true],[style*="display:none"],[style*="display: none"],[role=tooltip]',
    );
    const parent = e.parentElement?.closest(
      'a,button,label,summary,h1,h2,h3,h4,h5,h6,[role=button],[role=tab]',
    );
    const label =
      control || heading ? norm(e.getAttribute('aria-label') || e.innerText || e.textContent) : '';
    const parts = control
      ? [...e.querySelectorAll('span')]
          .filter((x) => !x.childElementCount)
          .map((x) => norm(x.textContent))
          .filter(Boolean)
      : [];
    const grouped = parts.length === 2 && parts.join('') === label.replace(/\s/g, '') && parts[1].length >= 5;
    const kind = heading ? '标题' : tag === 'a' ? '入口' : control ? '控件' : '文案';
    if (heading && !hidden && label && !parent) area = label.slice(0, 55);
    const own =
      control || heading
        ? label
        : [...e.childNodes]
            .filter((x) => x.nodeType === 3)
            .map((x) => x.textContent)
            .join(' ');
    if (!parent) {
      add(kind, grouped ? parts.join(' · ') : own, hidden, heading ? '正文' : area);
      if (control && e.hasAttribute('aria-label')) {
        const copy = norm(e.innerText);
        if (copy && copy !== label && !copy.includes(label.replace(/^打开活动[:：]\s*/, '')))
          add('可见文案', copy, hidden, area);
      }
    }
    for (const attr of attrs) {
      const v = e.getAttribute(attr);
      if (v && (attr !== 'aria-label' || v !== own))
        add(attr, v, hidden, control && label ? label.slice(0, 48) : area);
    }
    if (control) {
      const ref = cleanRef(e.getAttribute('href'), url);
      if (ref) add('链接', ref, hidden, label || area);
      for (const [k, name] of [
        ['disabled', '禁用'],
        ['required', '必填'],
        ['checked', '选中'],
        ['readonly', '只读'],
        ['selected', '默认选中'],
      ])
        if (e.hasAttribute(k) || e.getAttribute('aria-' + k) === 'true')
          add('状态', name, hidden, label || e.name || area);
      if (tag === 'input' && ['number', 'range'].includes(e.getAttribute('type')))
        add('默认值', e.getAttribute('value'), hidden, label || area);
    }
    if (tag === 'img' && !detail && !market)
      add('图片', cleanRef(e.getAttribute('src'), url), hidden, e.getAttribute('alt') || area);
  }
  if (!rows.some((x) => x[3] !== '页面信息')) {
    if (detail && assets.some((x) => x.includes('/taxinfo/page-')))
      return { links, details, rows, assets, render: true };
    throw Error('未采到有效正文');
  }
  return { links, details, rows, assets };
}

function groups(rows) {
  const result = new Map();
  for (const row of rows) {
    const key = JSON.stringify([row[0], row[2], row[3]]);
    if (!result.has(key)) result.set(key, []);
    result.get(key).push(row);
  }
  return result;
}
export function siteChanges(before, after) {
  const renamed = new Map();
  for (const kind of ['标题', '入口', '控件']) {
    const values = (rows) => rows.filter((x) => x[0] === kind && !x[2]).map((x) => x[1]);
    const a = values(before),
      b = values(after);
    const gone = a.filter((s) => !b.includes(s)),
      newOnes = b.filter((s) => !a.includes(s));
    if (gone.length === 1 && newOnes.length === 1) {
      renamed.set(gone[0], newOnes[0]);
      renamed.set(gone[0].slice(0, 55), newOnes[0].slice(0, 55));
    }
  }
  if (renamed.size) before = before.map(([k, v, h, a]) => [k, v, h, renamed.get(a) || a]);
  const old = groups(before),
    next = groups(after),
    changes = [];
  for (const key of new Set([...old.keys(), ...next.keys()])) {
    const a = old.get(key) || [],
      b = next.get(key) || [];
    const left = new Set(a.map((x) => x[1])),
      right = new Set(b.map((x) => x[1]));
    const removed = a.filter((x) => !right.has(x[1])),
      added = b.filter((x) => !left.has(x[1]));
    const emit = (prev, current) => {
      const [kind, , hidden, area] = current || prev;
      const from = prev?.[1] || '无',
        to = current?.[1] || '移除';
      const action = prev && current ? '修改' : prev ? '移除' : '新增';
      const tier = hidden
        ? 'signal'
        : critical.test([from, to, area].join(' '))
          ? 'P0'
          : /^(控件|入口|链接|状态|默认值|min|max|step|accept|标题|页面)$/.test(kind)
            ? 'P1'
            : 'P2';
      changes.push({ action, from, to, tier, name: (current || prev)[1], location: area + ' › ' + kind });
    };
    if (added[0]?.[0] !== '页面' && added.length === 1 && removed.length === 1) emit(removed[0], added[0]);
    else {
      for (const row of added) emit(null, row);
      for (const row of removed) emit(row, null);
    }
    if (
      !removed.length &&
      !added.length &&
      a.some((row, i) => row[1] !== b[i]?.[1]) &&
      ['入口', '控件', '标题'].includes(a[0]?.[0])
    ) {
      const at = a.findIndex((row, i) => row[1] !== b[i]?.[1]);
      changes.push({
        action: '调整',
        from: a[at][1],
        to: b[at][1],
        tier: a[at][2] ? 'signal' : 'P2',
        name: '顺序',
        location: a[at][3] + ' › ' + a[at][0] + '第 ' + (at + 1) + ' 位',
      });
    }
  }
  return changes;
}
const priorityUrl = /^\/(?:event|locker|ai|prelaunch|apps|bnb\/CAstore\/submit|trading-festival)(?:\/|$)/;
export function intervalFor(url) {
  const u = new URL(url);
  if (url === mapUrl || u.searchParams.get('lang') === 'en' || dynamic.test(u.pathname)) return 60000;
  if (priorityUrl.test(u.pathname)) return 10000;
  return 25000;
}
export async function fetchPublicPage(url, prior, signal, fetchFn = fetch) {
  const headers = { 'Accept-Language': url.endsWith('lang=en') ? 'en-US,en;q=0.9' : 'zh-CN,zh;q=0.9' };
  if (prior?.etag) headers['If-None-Match'] = prior.etag;
  else if (prior?.modified) headers['If-Modified-Since'] = prior.modified;
  let target = url;
  for (let n = 0; n < 4; n++) {
    const res = await fetchFn(target, { signal, headers, redirect: 'manual' });
    if (res.status === 304 && prior) return { cached: true };
    if ([301, 302, 303, 307, 308].includes(res.status)) {
      await res.body?.cancel();
      const dest = res.headers.get('location');
      if (!dest) throw Error('无跳转目标');
      const next = new URL(dest, target);
      const normalized = siteUrl(next.href, new URL(url).searchParams.get('lang') || 'zh', true);
      if (!normalized || normalized !== url || next.pathname === '/') throw Error('页面跳转，保留原基线');
      target = normalized;
      continue;
    }
    if (!res.ok) {
      await res.body?.cancel();
      throw Object.assign(Error('HTTP ' + res.status), { status: res.status });
    }
    const chunks = [];
    let length = 0;
    for await (const part of res.body) {
      length += part.byteLength;
      if (length > 4 * 1024 * 1024) throw Error('响应过大');
      chunks.push(part);
    }
    return {
      html: Buffer.concat(chunks).toString(),
      etag: res.headers.get('etag'),
      modified: res.headers.get('last-modified'),
    };
  }
  throw Error('跳转次数超限');
}
function notice(url, elements, at, full = []) {
  if (!elements.length) return [];
  const meta = {
    elements,
    pageName: titleOf(url),
    observedAt: at,
    fullDiffLines: [...elements.map((x) => x.location + ' ｜ ' + x.from + ' → ' + x.to), ...full],
  };
  return pageCards([{ url, meta }], formatBeijingTime(at)).map((card) => ({
    kind: 'page',
    card,
    timing: { observedAt: at },
  }));
}
function issueCard(url, reason, recovered, at) {
  const title = 'Flap｜' + titleOf(url) + (recovered ? ' · 采集恢复' : ' · 采集异常');
  const content = '[查看页面](' + url + ')\n' + reason + '\n' + formatBeijingTime(at);
  return { kind: 'health', card: { title, content, template: recovered ? 'green' : 'orange' } };
}
const samplesOf = (url) => {
  const m = dynamic.exec(new URL(url).pathname);
  return m ? m[1] + (m[2] || '') : null;
};
// Legacy samples could contain only the title and provider, or the factory's
// uninitialised BASKET template. Never diff either against the live vault.
function incompleteTaxRows(rows) {
  if (!rows?.length) return true;
  const values = rows.map((row) => row[1]);
  return (
    values.every((s) => /^(?:[税稅]收金[库庫]信息|通[过過]\S+)$/.test(s)) ||
    (values.includes('分红 Token') && !values.includes('BASKET') &&
      values.some((s) => s.startsWith('BASKET 是这个 Vault 的分红凭证')))
  );
}
const seedPaths = [
  ...Object.keys(names),
  '/base/board',
  '/xlayer/board',
  '/monad/board',
  '/morph/board',
  '/robinhood/board',
];
export function createSitePages({ snapshot, delivery, write, now = Date.now, read = fetchPublicPage }) {
  const targets = new Map(),
    samples = new Set(),
    flights = new Map(),
    health = new Map(),
    digests = new Map();
  const controller = new AbortController();
  let timer,
    closed = false,
    overflow = false,
    paused = 0,
    scans = 0,
    lastLog = 0;
  function register(url) {
    if (!url || targets.has(url) || primaryPage(url)) return;
    const key = samplesOf(url);
    if (key && samples.has(key)) return;
    if (targets.size >= 160) {
      if (!overflow) write('[整站] 公开路由超出 160 个，需扩容');
      overflow = true;
      return;
    }
    if (key) samples.add(key);
    targets.set(url, 0);
  }
  function discover(paths) {
    for (const path of paths || []) for (const lang of languages) register(siteUrl(path, lang));
  }
  register(mapUrl);
  for (const lang of languages) for (const path of seedPaths) register(siteUrl(path, lang));
  for (const url of Object.keys(snapshot.sitePages || {})) {
    if (siteUrl(url, new URL(url).searchParams.get('lang'), true) === url) register(url);
  }
  for (const entry of Object.values(snapshot.sitePages || {})) discover(entry.links);
  let renderCursor = 0;
  function nextRender() {
    const choices = Object.entries(snapshot.sitePages || {})
      .filter(([url, entry]) => entry.render && targets.has(url))
      .map(([url]) => url);
    if (choices.length) return choices[renderCursor++ % choices.length];
  }
  function rendered({ url, rows }) {
    const prior = snapshot.sitePages?.[url];
    if (closed || !prior?.render) return;
    const state = health.get(url);
    if (incompleteTaxRows(rows)) {
      health.set(url, { ...state, renderFailed: true, pendingShrink: undefined });
      write('[整站] ' + titleOf(url) + ' 渲染失败，保留有效基线');
      return;
    }
    const at = now();
    const baseline = incompleteTaxRows(prior.rendered) ? undefined : prior.rendered;
    if (baseline && baseline.length >= 6 && rows.length * 2 < baseline.length) {
      const digest = hash(JSON.stringify(rows));
      if (state?.pendingShrink !== digest) {
        health.set(url, { ...state, renderFailed: true, pendingShrink: digest });
        write('[整站] ' + titleOf(url) + ' 正文大幅缩减，保留基线等待复核');
        return;
      }
    }
    const changes = baseline ? siteChanges(baseline, rows) : [];
    if (!baseline || changes.length)
      publish(url, { ...prior, rendered: rows }, notice(url, changes, at));
    health.set(url, { ...state, renderSuccess: at, renderFailed: false, pendingShrink: undefined });
    write('[整站] ' + titleOf(url) + ' 渲染成功 ' + rows.length + ' 项');
  }
  function publish(url, entry, records, extra = {}) {
    delivery.publishViews(records, undefined, {
      ...extra,
      sitePages: { ...snapshot.sitePages, [url]: entry },
    });
    if (records.length) {
      delivery.wake();
      write('[整站] ' + titleOf(url) + ' 入队 ' + records.length + ' 张');
    }
  }
  function fail(url, err) {
    const before = health.get(url) || {};
    const failures = (before.failures || 0) + 1;
    const prior = snapshot.sitePages?.[url];
    const missing = [404, 410].includes(err.status);
    const warning = err.status
      ? 'HTTP ' + err.status
      : err.name === 'TimeoutError'
        ? '采集超时'
        : '页面不完整或请求失败';
    const backoff = Math.min(300000, Math.max(intervalFor(url), 5000 * 2 ** Math.min(6, failures)));
    if (err.status === 429) paused = now() + Math.min(60000, backoff);
    targets.set(url, now() + backoff);
    health.set(url, { ...before, failures, warning });
    if (failures === 1 || failures % 10 === 0)
      write('[整站] ' + titleOf(url) + ' ' + warning + ' 连续 ' + failures + ' 次');
    if (!prior?.alerted && failures >= 3) {
      const reason =
        warning + (missing ? '，连续无法访问，请核对页面是否迁移。' : '，保留上次有效页面并自动重试。');
      publish(url, { ...prior, alerted: true }, [issueCard(url, reason, false, now())]);
    }
  }
  async function check(url) {
    try {
      const res = await read(
        url,
        snapshot.sitePages?.[url],
        AbortSignal.any([controller.signal, AbortSignal.timeout(12000)]),
      );
      const prior = snapshot.sitePages?.[url];
      if (closed) return;
      const at = now();
      const digest = res.cached ? null : hash(res.html);
      const cached = res.cached || digests.get(url) === digest;
      if (cached && !prior?.rows) throw Error('无缓存基线');
      const isMap = url === mapUrl;
      let entry = prior;
      if (!cached) {
        if (isMap) {
          const paths = [...new Set(mapLinks(res.html).map((v) => new URL(v).pathname))].sort();
          if (prior?.rows?.length && paths.length * 2 < prior.rows.length) throw Error('地图缺失');
          entry = { links: paths, rows: paths.map((p) => ['页面', p, false, '官网目录']), assets: [] };
        } else entry = siteView(res.html, url);
        if (entry.render && prior?.rendered) entry.rendered = prior.rendered;
        entry.etag = res.etag;
        entry.modified = res.modified;
        if (prior?.rows?.length >= 12 && entry.rows.length * 2 < prior.rows.length) {
          const partial = hash(JSON.stringify(entry.rows));
          if (health.get(url)?.partial !== partial) {
            health.set(url, { ...health.get(url), partial });
            throw Error('大幅缩减，等待确认');
          }
        }
      }
      const records = [],
        extra = {};
      if (prior?.alerted) records.push(issueCard(url, '已恢复有效采样，沿用历史基线比对。', true, at));
      if (!cached) {
        discover(entry.links);
        for (const d of entry.details || []) register(d);
        // A rotating ticker is only used to find a representative URL once.
        delete entry.details;
        if (prior?.rows) {
          const changes = siteChanges(prior.rows, entry.rows);
          for (const item of changes) {
            if (isMap && item.action === '新增') item.href = siteUrl(item.to);
            if (item.action === '新增' && item.tier !== 'signal')
              item.stage = signalLine(snapshot.featureSignals, item.name, at);
          }
          const assets = entry.assets.filter((x) => !prior.assets.includes(x));
          const removed = prior.assets.filter((x) => !entry.assets.includes(x));
          const full = [...assets.map((x) => '+ ' + x), ...removed.map((x) => '- ' + x)];
          if (full.length) {
            const recent = new Map((snapshot.siteAssetSignals || []).filter(([, t]) => at - t < 180000));
            const fresh = full.filter((s) => !recent.has(hash(s)));
            if (fresh.length && !changes.length) {
              const count = (type) => fresh.filter((x) => x.includes(type)).length;
              const css = count('.css'),
                js = count('.js');
              changes.push({
                name: '前端资源',
                location: '脚本与样式 · 本轮未检测到页面文案变化',
                action: '更新',
                tier: 'P2',
                from: '原资源',
                to: '脚本差异 ' + js + ' 项，样式差异 ' + css + ' 项',
              });
            }
            for (const s of fresh) recent.set(hash(s), at);
            if (fresh.length) extra.siteAssetSignals = [...recent].slice(-1024);
          }
          records.push(...notice(url, changes, at, full));
        }
      }
      if (prior?.alerted) entry = { ...entry, alerted: false };
      if (records.length || (!cached && JSON.stringify(entry) !== JSON.stringify(prior)))
        publish(url, entry, records, extra);
      if (!cached) digests.set(url, digest);
      health.set(url, {
        lastSuccess: at,
        failures: 0,
        renderSuccess: health.get(url)?.renderSuccess,
        renderFailed: health.get(url)?.renderFailed,
        pendingShrink: health.get(url)?.pendingShrink,
      });
      targets.set(url, at + intervalFor(url));
      scans++;
    } catch (err) {
      if (!closed) fail(url, err);
    }
  }
  function pump() {
    if (closed || flights.size >= 2 || paused > now()) return;
    let selected,
      earliest = Infinity;
    for (const [url, due] of targets)
      if (due <= now() && due < earliest && !flights.has(url)) {
        selected = url;
        earliest = due;
      }
    if (!selected) return;
    const job = check(selected)
      .catch(() => {
        write('[整站] 写入失败，下轮重试');
      })
      .finally(() => flights.delete(selected));
    flights.set(selected, job);
    if (now() - lastLog >= 60000) {
      lastLog = now();
      write('[整站] ' + JSON.stringify(status()));
    }
    return job;
  }
  function status() {
    const rows = [...health].filter(([key]) => key !== mapUrl).map(([, value]) => value);
    return {
      routes: targets.size - 1,
      samples: samples.size,
      rendered: rows.filter((x) => x.renderSuccess && !x.renderFailed).length,
      renderFailed: rows.filter((x) => x.renderFailed).length,
      renderTargets: Object.values(snapshot.sitePages || {}).filter((e) => e.render).length,
      success: rows.filter((x) => x.lastSuccess && !x.failures).length,
      failed: rows.filter((x) => x.failures).length,
      scans,
      inflight: flights.size,
      overflow,
      pausedUntil: paused > now() ? paused : 0,
      pending: targets.size - 1 - rows.length,
      sitemap: health.get(mapUrl)?.failures ? '异常' : health.get(mapUrl)?.lastSuccess ? '正常' : '待采集',
      issues: [...health].filter(([, v]) => v.failures >= 3).map(([u, v]) => titleOf(u) + ' ' + v.warning),
    };
  }
  return {
    discover,
    pump,
    status,
    rendered,
    nextRender,
    start() {
      if (!timer) {
        timer = setInterval(pump, 400);
        timer.unref();
      }
    },
    async stop() {
      closed = true;
      clearInterval(timer);
      controller.abort();
      await Promise.allSettled(flights.values());
    },
  };
}
