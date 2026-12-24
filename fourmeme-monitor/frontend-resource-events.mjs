import { createHash } from 'node:crypto';

// Only opaque file changes qualify. Keep the existing page-aware identity
// for readable copy, configuration, business signals and all other notices.
export function resourceChange(summary, before, after, pageContent = []) {
  if (!summary || pageContent.length || summary.configDiffs.length ||
      summary.added.length || summary.removed.length) return;
  const version = direction => [
    ...summary.scripts[direction].map(hash => 'js:' + hash),
    ...summary.styles[direction].map(hash => 'css:' + hash),
  ].sort();
  const from = version('removed'), to = version('added');
  if (!from.length && !to.length) return;
  const pair = [JSON.stringify(from), JSON.stringify(to)].sort();
  const id = createHash('sha256').update(JSON.stringify(pair)).digest('hex');
  const length = (assets, group) => {
    const files = new Map(Object.values(assets).map(file => [file.contentHash, file.size]));
    const sizes = group.map(token => files.get(token.split(':')[1]));
    return sizes.every(Number.isFinite) ? sizes.reduce((sum, size) => sum + size, 0) : null;
  };
  return { id, from, to, before: length(before, from), after: length(after, to) };
}

function card(event, rollback, items) {
  const first = items?.[0];
  const paths = Object.values(event.pages);
  const previous = rollback ? event.to : event.from;
  const current = rollback ? event.from : event.to;
  const sizes = rollback ? [event.after, event.before] : [event.before, event.after];
  const rows = [];
  for (const [prefix, label] of [['js:', 'JavaScript'], ['css:', 'CSS']]) {
    const add = current.filter(v => v.startsWith(prefix)).length;
    const remove = previous.filter(v => v.startsWith(prefix)).length;
    if (add === 1 && remove === 1) {
      const hash = list => list.find(v => v.startsWith(prefix)).slice(prefix.length, prefix.length + 8);
      rows.push('🧩 ' + label + ' · ' + hash(previous) + ' → ' + hash(current));
    } else if (add || remove) rows.push('🧩 ' + label + ' · 新增 ' + add + ' / 移除 ' + remove);
  }
  if (sizes.every(Number.isFinite)) rows.push('文件内容长度 · ' + sizes.join(' → ') + ' 字符');
  const links = paths.slice(0, 3).map(url => '[' + new URL(url).pathname + '](' + url + ')');
  rows.push((rollback ? '核验范围' : '首次影响') + ' · ' + paths.length + ' 页');
  rows.push(links.join(' · ') + (paths.length > 3 ? ' 等' : ''));
  rows.push(rollback ? '上述页面已连续 30 秒返回旧版本。' : '同版本切换自动合并，功能变化另行通知。');
  return {
    title: rollback ? 'Four.meme 前端资源回滚' : 'Four.meme 前端资源更新',
    content: rows.join('\n'), url: first?.url || paths[0], template: rollback ? 'orange' : 'blue',
    skipAi: true, cardOpts: { showDetailLink: false },
    fullDiff: items?.map(item => item.fullDiff).filter(Boolean).join('\n\n'),
  };
}

// Persist this ledger with the baseline and notification outbox. Only fresh,
// complete captures count towards stability, even on rounds with no diff.
export function resourceEvents(state, items, pages, now, windowMs = 1800000) {
  const events = state._frontendResourceEvents ||= {};
  const notices = [], archived = [], groups = new Map(), inventory = new Map();
  const observe = key => {
    if (inventory.has(key)) return inventory.get(key);
    const page = pages[key];
    if (!page?.assetContents || page.assetDownloadPending) return;
    const hashes = new Set();
    for (const [path, file] of Object.entries(page.assetContents)) {
      const type = path.match(/\.(js|css)(?:\?|$)/i)?.[1];
      if (type && file.contentHash) hashes.add(type.toLowerCase() + ':' + file.contentHash);
    }
    if (hashes.size) inventory.set(key, hashes);
    return inventory.get(key);
  };
  for (const [id, event] of Object.entries(events)) {
    if (now - event.lastAt >= windowMs) delete events[id];
  }
  for (const item of items) {
    const { id } = item.resource;
    if (!groups.has(id)) groups.set(id, []);
    groups.get(id).push(item);
  }
  for (const [id, group] of groups) {
    const fresh = !events[id];
    const event = events[id] ??= { ...group[0].resource, pages: {}, firstAt: now, transitions: 0 };
    event.lastAt = now;
    event.transitions += group.length;
    for (const item of group) event.pages[item.pageKey] = item.url;
    if (fresh) notices.push(card(event, false, group));
    else archived.push(...group);
  }

  for (const [id, event] of Object.entries(events)) {
    if (event.stable && !event.checking && !groups.has(id)) continue;
    const direction = hashes => {
      if (!hashes) return null;
      const matches = (a, b) => a.every(v => hashes.has(v)) && b.every(v => !hashes.has(v));
      return matches(event.to, event.from) ? 'new' : matches(event.from, event.to) ? 'old' : null;
    };
    const sides = new Set(Object.keys(event.pages).map(key => direction(observe(key))));
    const side = sides.size === 1 ? [...sides][0] : null;
    event.checking = side !== 'new';
    const target = event.stable ? 'old' : 'new';
    if (side !== target) { delete event.candidate; continue; }
    const c = event.candidate;
    if (!c || now - c.last > 15000 || now < c.last) {
      event.candidate = { since: now, last: now, samples: 1 };
      continue;
    }
    if (now <= c.last) continue;
    c.last = now;
    if (++c.samples < 3 || now - c.since < 30000) continue;
    delete event.candidate;
    if (!event.stable) event.stable = true;
    else {
      notices.push(card(event, true));
      // A later deployment of this version is a new event.
      delete events[id];
    }
  }
  return { notices, archived };
}
