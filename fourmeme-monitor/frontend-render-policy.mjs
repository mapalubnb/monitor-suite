// Only compare normalized functional signals. Reuse the current document and
// skip the middle of the initial settle period to keep Chromium work bounded.
export async function stableCapture(read, normalize, { now = Date.now,
  sleep = ms => new Promise(resolve => setTimeout(resolve, ms)), readyMs = 10000, settleMs = 3000 } = {}) {
  const deadline = now() + readyMs;
  let first, previous, streak = 0, error, changed = false;
  for (;;) {
    const data = await read();
    const at = now();
    let normalized;
    try { normalized = normalize(data); error = null; }
    catch (e) { error = e; }
    if (normalized) {
      first ??= at;
      if (previous != null && normalized.hash !== previous) changed = true;
      streak = normalized.hash === previous ? streak + 1 : 1;
      previous = normalized.hash;
      if (at - first >= 1500 && streak >= 3 && (!changed || at - first <= settleMs)) return data;
    } else {
      if (first != null) changed = true;
      streak = 0;
      previous = undefined;
    }
    // Slow IPC on a loaded host is not itself evidence of DOM churn.
    // Still require three consistent observations within the job deadline.
    if (first != null && at - first >= (changed ? settleMs : 10000)) throw Error('页面功能结构未稳定，保留旧基线');
    if (first == null && at >= deadline) throw error;
    await sleep(first == null ? 200 : Math.max(250, first + 1000 - at));
  }
}

const utility = /^(?:Search|搜尋|搜索|Filters?|篩選|筛选|Refresh token list|Toggle sort direction|Grid layout|List layout|刷新|重新整理|排序|網格布局|列表布局)$/i;
const known = /^(?:All Tokens?|Normal Tokens?|Tax Tokens?|全部代幣|普通代幣|Tax 代幣|Open Four|精選|Featured)$/i;
export const knownHomeControl = label => known.test(label) || utility.test(label);
export function isUtility(signal) {
  return /^(?:页面控件|按钮|栏目控件|筛选控件)：/.test(signal)
    && utility.test(signal.split('：').at(-1).split(' / ').at(-1));
}

const term = value => String(value).toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
// Only changed, same-page labels/route segments count. A new chunk hash alone
// does not establish that any particular control is real.
export function renderEvidence(oldPage, page, at) {
  const terms = new Set();
  const add = value => {
    if (typeof value !== 'string' || value.length > 100 || terms.size >= 256) return;
    const key = term(value);
    if (key.length >= (/\p{Script=Han}/u.test(key) ? 2 : 4)) terms.add(key);
  };
  for (const key of ['pageRoutes', 'apiEndpoints']) {
    if (!Array.isArray(oldPage[key]) || !Array.isArray(page[key])) continue;
    const old = new Set(oldPage[key]);
    for (const path of page[key]) {
      if (typeof path !== 'string' || old.has(path)) continue;
      for (const segment of path.split(/[?#]/)[0].split('/')) add(segment);
    }
  }
  if (oldPage.i18nStrings && page.i18nStrings && oldPage.i18nHash !== page.i18nHash) {
    for (const [key, text] of Object.entries(page.i18nStrings)) {
      if (text !== oldPage.i18nStrings[key]) add(text);
    }
  }
  return terms.size ? { at, terms: [...terms] } : null;
}

// Persist only unresolved differences. A noisy sibling must not reset the
// confirmation count of another feature, or delay an independent addition.
export function confirmSignals(old, data, at, evidence) {
  const before = new Set(old.signals), observed = new Set(data.signals);
  const accepted = new Set(before), candidates = [], added = [], removed = [];
  const pending = new Map((old.lastError ? [] : old.signalCandidates || []).map(c => [c.signal, c]));
  // Keep a replacement of a heading or field together in one card. The new
  // value still has its own counter if the removed set changes again.
  const family = signal => /^(活动|模板)：/.test(signal) ? signal.split(' · ').at(-1)
    : signal.startsWith('可选模板：') ? signal.split(' · ')[0]
    : signal.match(/^(?:标题：|筛选字段：.+? \/ |表单字段：.+? \/ |面板字段：|开关数量：)/)?.[0];
  const replaced = new Set(old.signals.filter(s => !observed.has(s)).map(family).filter(Boolean));
  let recheck = false;
  for (const signal of new Set([...before, ...observed])) {
    const visible = observed.has(signal);
    if (visible === before.has(signal)) continue;
    const low = isUtility(signal);
    const label = signal.slice('页面控件：'.length);
    const unknown = signal.startsWith('页面控件：') && !knownHomeControl(label);
    const supported = unknown && evidence && at >= evidence.at && at - evidence.at <= 180000
      && evidence.terms.includes(term(label));
    const legacy = !old.lastError && /^页面控件：(Search|搜尋)$/.test(signal) && old.homeSearchCandidate;
    const last = pending.get(signal) || legacy;
    const candidate = last?.visible === visible
      ? { signal, visible, since: last.since, samples: last.samples + 1 }
      : { signal, visible, since: at, samples: 1 };
    const quick = !visible || (unknown && !supported) || replaced.has(family(signal));
    const required = low ? 3 : quick ? 2 : 1;
    if (candidate.samples < required || (low && at - candidate.since < 120000)) {
      candidates.push(candidate);
      if (!low) recheck = true;
      continue;
    }
    if (visible) { accepted.add(signal); added.push(signal); }
    else { accepted.delete(signal); removed.push(signal); }
  }
  if (data.signalUrls || old.signalUrls) {
    data.signalUrls = Object.fromEntries([...accepted].flatMap(key => {
      const url = data.signalUrls?.[key] || old.signalUrls?.[key];
      return url ? [[key, url]] : [];
    }));
  }
  data.signals = [...accepted].sort();
  if (candidates.length) data.signalCandidates = candidates;
  if (recheck) data.needsConfirmation = true;
  return { added, removed };
}
