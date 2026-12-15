import { createHash } from 'node:crypto';
import { parseHTML } from 'linkedom';
import { createTransactionalOutbox } from '../shared/transactional-outbox.mjs';
import { formatBeijingTime, formatDisplayText } from '../shared/display-format.cjs';

export const APPS_URL = 'https://flap.sh/apps?lang=zh';
const APPS_DIRECTORY_URL = 'https://flap.sh/api/apps-directory?tab=all&limit=24';
const validSlug = slug => typeof slug === 'string' && /^[a-z0-9][a-z0-9-]{0,100}$/.test(slug);
const sameApp = (a, b) => a.appId && b.appId ? a.appId === b.appId : a.slug === b.slug;
export function appConfigDiff(before, after, path = '') {
  if (stable(before) === stable(after)) return [];
  if (before && after && typeof before === 'object' && typeof after === 'object' && !Array.isArray(before) && !Array.isArray(after))
    return [...new Set([...Object.keys(before), ...Object.keys(after)])].sort().flatMap(key => appConfigDiff(before[key], after[key], path ? `${path}.${key}` : key));
  return [`${path}：${stable(before) ?? '(无)'} → ${stable(after) ?? '(移除)'}`];
}
const address = value => /^0x[0-9a-f]{40}$/i.test(value || '');
const hash = value => createHash('sha256').update(value).digest('hex');
const stable = value => JSON.stringify(value, (_, v) => v && typeof v === 'object' && !Array.isArray(v)
  ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => a.localeCompare(b))) : v);

// Decode serialized Flight data, never execute scripts or downloaded components.
export function flightObjects(html) {
  const { document } = parseHTML(html);
  let data = '';
  for (const script of document.querySelectorAll('script')) {
    for (const match of script.textContent.matchAll(/self\.__next_f\.push\((\[1,"(?:[^"\\]|\\.)*"\])\)/g)) {
      data += JSON.parse(match[1])[1];
    }
  }
  const objects = [];
  function visit(v) {
    if (!v || typeof v !== 'object') return;
    if (!Array.isArray(v)) objects.push(v);
    for (const child of Object.values(v)) visit(child);
  }
  for (const line of data.split('\n')) {
    const start = line.indexOf(':');
    if (start < 0) continue;
    try { visit(JSON.parse(line.slice(start + 1))); } catch { /* Non-JSON Flight records. */ }
  }
  return objects;
}

export function parseAppList(html) {
  const rows = flightObjects(html).find(v => Array.isArray(v.apps))?.apps;
  if (!rows || rows.length > 128) throw Error('小程序目录结构缺失或超限，保留基线');
  const seen = new Set();
  for (const row of rows) {
    if (!validSlug(row?.slug) || !row.appId || seen.has(row.slug))
      throw Error('小程序目录身份无效或重复');
    seen.add(row.slug);
  }
  return rows.map(({ appId, slug, name, displayTitle, category }) => ({ appId, slug,
    name: typeof name === 'string' && name !== '$undefined' ? name : slug,
    displayTitle: displayTitle === '$undefined' ? undefined : displayTitle, category }));
}

export async function fetchAppCatalog(fetchText) {
  let body;
  try { body = await fetchText(APPS_DIRECTORY_URL); }
  catch (error) {
    if (/^HTTP 404\b/.test(error.message)) return parseAppList(await fetchText(APPS_URL));
    throw error;
  }
  const rows = [], cursors = new Set(), seen = new Set();
  let expected;
  for (;;) {
    let page;
    try { page = JSON.parse(body); } catch { throw Error('小程序目录 JSON 无效，保留基线'); }
    if (!Number.isInteger(page?.total) || page.total < 0 || page.total > 128 || !Array.isArray(page.items)
      || (expected !== undefined && page.total !== expected)) throw Error('小程序目录结构缺失或超限，保留基线');
    expected = page.total;
    for (const item of page.items) {
      if (!validSlug(item?.slug) || seen.has(item.slug)) throw Error('小程序目录身份无效或重复');
      seen.add(item.slug);
      const displayTitle = item.displayTitle && typeof item.displayTitle === 'object'
        ? Object.fromEntries(['zh', 'en'].filter(lang => typeof item.displayTitle[lang] === 'string')
          .map(lang => [lang, item.displayTitle[lang].slice(0, 200)])) : undefined;
      rows.push({ slug: item.slug, name: displayTitle?.zh || displayTitle?.en || item.slug, displayTitle,
        category: typeof item.category === 'string' ? item.category : undefined });
      if (rows.length > expected) throw Error('小程序目录分页总数不一致，保留基线');
    }
    if (page.nextCursor === null) break;
    const cursor = page.nextCursor;
    if (typeof cursor !== 'string' || !cursor || cursor.length > 512 || cursors.has(cursor)
      || !page.items.length || rows.length >= expected) throw Error('小程序目录分页游标无效，保留基线');
    cursors.add(cursor);
    body = await fetchText(APPS_DIRECTORY_URL + '&cursor=' + encodeURIComponent(cursor));
  }
  if (rows.length !== expected) throw Error('小程序目录分页总数不一致，保留基线');
  return rows;
}

export function parseRegistration(html, app) {
  const registration = flightObjects(html).find(v => v.registration)?.registration;
  if (!registration && html.includes('NEXT_HTTP_ERROR_FALLBACK;404')) throw Error('目录已列出，官网详情返回 404');
  if (!registration || registration.slug !== app.slug || typeof registration.appId !== 'string' || !registration.appId
    || (app.appId && registration.appId !== app.appId))
    throw Error('小程序注册身份不匹配');
  return registration;
}

export function parseTemplateDetail(html) {
  const { document } = parseHTML(html), heading = document.querySelector('h1');
  const name = heading?.textContent.trim();
  const description = [...(heading?.parentElement?.querySelectorAll('p:not([role="status"])') || [])]
    .map(p => p.textContent.trim()).filter(Boolean).join('\n');
  if (!name || !description || /not found|access denied|出错|不存在/i.test(name)) throw Error('机制模板详情不完整，保留旧基线');
  // Exclude launched-token lists, prices, risk-loading placeholders and wallet UI.
  return { name, description };
}

function artifactUrl(value) {
  const url = new URL(value);
  if (url.protocol !== 'https:' || url.username || url.password || url.port ||
      !/^[a-z0-9]+\.public\.blob\.vercel-storage\.com$/.test(url.hostname) || !url.pathname.startsWith('/vault-ui/'))
    throw Error('小程序资源来源未覆盖，保留基线');
  return url.href;
}

export async function readAppArtifact(registration, fetchText, cache = new Map()) {
  const artifact = registration.artifact;
  if (!artifact?.assets || !artifact.assetHashes) throw Error('小程序资源清单不完整');
  const key = stable([registration.appId, registration.slug, artifact]);
  if (cache.has(key)) return cache.get(key);
  const texts = {};
  for (const name of ['manifest', 'metadata', 'i18n', 'component']) {
    const digest = artifact.assetHashes[name + 'Sha256'];
    if (!/^[a-f0-9]{64}$/.test(digest || '')) throw Error('小程序资源缺少 SHA256');
    const text = await fetchText(artifactUrl(artifact.assets[name + 'Url']));
    const limit = name === 'component' ? 8_000_000 : 2_000_000;
    if (Buffer.byteLength(text) > limit) throw Error(`小程序 ${name} 资源超过 ${limit} 字节上限`);
    if (hash(text) !== digest) throw Error(`小程序 ${name} 资源 SHA256 不匹配`);
    texts[name] = text;
  }
  const manifest = JSON.parse(texts.manifest);
  if (manifest.mode !== 'mini-app' || manifest.slug !== registration.slug || manifest.artifactId !== registration.appId)
    throw Error('小程序 manifest 身份不匹配');
  JSON.parse(texts.i18n); // Validate the payload, retain only its verified fingerprint.
  const result = { manifestSha256: artifact.assetHashes.manifestSha256, metadata: JSON.parse(texts.metadata),
    i18nSha256: artifact.assetHashes.i18nSha256,
    componentSha256: artifact.assetHashes.componentSha256, version: artifact.version };
  cache.set(key, result);
  while (cache.size > 32) cache.delete(cache.keys().next().value);
  return result;
}

const isBackoff = error => error.code === 'HTTP_BACKOFF' || /^\[退避中\]/.test(error.message);
export function createMiniAppMonitor({ initial = {}, persist, fetchText, deliver, log = () => {}, now = Date.now }) {
  // 用户于 2026/10/27 删除此市场监控；不能因官网再次列出或重启恢复。
  const excluded = row => row?.slug === 'agent-bonding-curve'
    || row?.appId === 'vaultui_agent-bonding-curve_01M5FK4RKTKXQ8GDT8ZMZMAYVD';
  const cache = new Map();
  const box = createTransactionalOutbox({ initial, persist, deliver, onError: e => log(`小程序投递失败：${e.message}`) });
  let flight, templates = [], templateCursor = 0;
  const notify = (title, content) => box.enqueue({ title: `${title.startsWith("机制模板") ? "Flap" : "Flap 小程序"}｜${title}`, content: formatDisplayText(content), template: 'orange' });
  let archived = false;
  async function archiveRetired() {
    // 在首次投递前归档旧队列和状态，不把主动停用误报为官网移除。
    await box.transaction(() => {
      // Older versions included skipped polls in failures. Keep the alert latch
      // across upgrades, but start counting actual failed reads from zero.
      if (!box.state.catalogHealth && box.state.failures) {
        box.state.catalogHealth = { alerted: box.state.failures >= 3 };
        box.state.failures = 0;
        if (/^\[退避中\]/.test(box.state.lastError)) box.state.lastError = '等待重新核验目录';
      }
      const removed = (box.state.catalog || []).filter(excluded);
      const names = new Set(['ID AGENT CURVE', 'ID AGENT CURVE 曲线市场', ...removed.map(row => row.name)]);
      const pending = box.state._notificationOutbox || [];
      const suppressed = pending.filter(entry => {
        const payload = entry.payload || {};
        return String(payload.title || '').startsWith('Flap 小程序｜')
          && (/https:\/\/flap\.(?:sh|cool)\/apps\/agent-bonding-curve(?:[?\s/#]|$)/.test(payload.content || '')
            || names.has(String(payload.content || '').split('\n')[0]));
      });
      if (suppressed.length) {
        box.state.disabledAppNotifications = [...(box.state.disabledAppNotifications || []), ...suppressed];
        box.state._notificationOutbox = pending.filter(entry => !suppressed.includes(entry));
      }
      for (const [appId, app] of Object.entries(box.state.apps || {})) {
        if (!excluded({ ...app.config?.catalog, appId })) continue;
        (box.state.disabledApps ||= {})[appId] = { ...app, disabledReason: '用户删除监控：2026/10/27', error: box.state.errors?.[appId] };
        delete box.state.apps[appId];
      }
      for (const appId of Object.keys(box.state.errors || {})) {
        if (excluded({ appId }) || removed.some(row => row.appId === appId)) delete box.state.errors[appId];
      }
      if (box.state.catalog) box.state.catalog = box.state.catalog.filter(row => !excluded(row));
      // 用户仅保留目录增删通知。旧详情待发项先归档，防止重启后继续发送长卡。
      const details = (box.state._notificationOutbox || []).filter(entry =>
        entry.payload?.title === 'Flap 小程序｜描述、资源或配置变更');
      if (details.length) {
        box.state.suppressedAppDetailNotifications = [...(box.state.suppressedAppDetailNotifications || []), ...details];
        box.state._notificationOutbox = box.state._notificationOutbox.filter(entry => !details.includes(entry));
      }
    });
    archived = true;
  }
  // Attempt statistics include HTTP retries. Incident counters instead use
  // completed directory reads, and never count a skipped backoff interval.
  const stats = { requests: 0, ok: 0, httpErrors: {}, skipped: 0, reads: 0, failedReads: 0 };
  function onAttempt(status) {
    stats.requests++;
    if (status === 304 || status >= 200 && status < 300) stats.ok++;
    else {
      const code = status || 'network';
      stats.httpErrors[code] = (stats.httpErrors[code] || 0) + 1;
    }
  }
  async function refreshCatalog() {
    const old = box.state.catalog;
    const started = now();
    let rows, source = 'api';
    try {
      rows = await fetchAppCatalog(url => {
        if (url === APPS_URL) source = 'page';
        return fetchText(url, { onAttempt });
      });
    } catch (error) {
      if (isBackoff(error)) {
        stats.skipped++;
        return false;
      }
      stats.reads++;
      stats.failedReads++;
      stats.durationMs = now() - started;
      await box.transaction(async () => {
        const health = box.state.catalogHealth ||= {};
        const failures = box.state.failures = (box.state.failures || 0) + 1;
        box.state.lastError = error.message;
        health.lastFailure = error.message;
        health.lastFailureAtMs = now();
        health.retryAtMs = error.retryAtMs || 0;
        delete health.healthySinceMs;
        const retry = health.retryAtMs > now() ? '，最早重试 ' + formatBeijingTime(health.retryAtMs) : '';
        log(`小程序目录第 ${failures} 轮失败：${error.message}${retry}`);
        if (failures >= 3 && !health.alerted) {
          health.alerted = true;
          const coverage = old?.length ? `沿用上次完整目录检查 ${old.length} 个应用，暂不能确认目录增删。` : '暂无可巡检的已知应用。';
          await notify('目录采集失败', `连续 ${failures} 轮采集失败：${error.message}\n${coverage}`);
        }
      });
      return false;
    }
    stats.reads++;
    stats.durationMs = now() - started;
    const known = new Map((old || []).map(row => [row.slug, row.appId]));
    rows = rows.filter(row => !excluded(row))
      .map(row => row.appId || !known.get(row.slug) ? row : { ...row, appId: known.get(row.slug) });
    // Publish the complete list, additions/removals and recovery state together.
    // Persistence errors must propagate, not masquerade as an upstream outage.
    await box.transaction(async () => {
      const health = box.state.catalogHealth ||= {};
      const at = now();
      health.source = source;
      health.lastSuccessAtMs = at;
      health.retryAtMs = 0;
      box.state.lastSuccess = formatBeijingTime(at);
      box.state.lastError = '';
      box.state.failures = 0;
      if (health.alerted) {
        health.healthySinceMs ??= at;
        if (at - health.healthySinceMs >= 60_000) {
          health.alerted = false;
          delete health.healthySinceMs;
          log('小程序目录已连续稳定恢复 60 秒');
        }
      }
      if (old) {
        for (const row of rows) if (!old.some(item => sameApp(item, row))) await notify('新增应用', row.displayTitle?.zh || row.name);
        for (const row of old) if (!rows.some(item => sameApp(item, row))) await notify('应用目录移除', row.displayTitle?.zh || row.name);
      }
      box.state.catalog = rows;
      const activeKeys = new Set(rows.flatMap(row => [row.slug, row.appId]).filter(Boolean));
      for (const [key, error] of Object.entries(box.state.errors || {})) {
        const slug = box.state.apps?.[key]?.config?.catalog?.slug;
        if (activeKeys.has(key) || slug && activeKeys.has(slug)) continue;
        (box.state.retiredErrors ||= {})[key] = { ...error, retiredAt: formatBeijingTime(at), reason: '不在当前目录' };
        delete box.state.errors[key];
      }
    });
    return true;
  }

  async function checkApps(rows, fresh) {
    const successes = {};
    for (const row of rows) {
      const key = row.appId || row.slug;
      if (box.state.errors?.[key]?.retryAtMs > now()) continue;
      let registration, artifact;
      try {
        registration = parseRegistration(await fetchText(`https://flap.sh/apps/${row.slug}?lang=zh`), row);
        artifact = await readAppArtifact(registration, fetchText, cache);
      } catch (error) {
        if (isBackoff(error)) continue;
        const missing = !registration && /^(?:HTTP 404\b|目录已列出，官网详情返回 404)/.test(error.message);
        await box.transaction(async () => {
          const errors = box.state.errors ||= {}, prev = errors[key];
          const failures = (prev?.failures || 0) + 1;
          const misses = missing ? (prev?.misses || 0) + 1 : 0;
          errors[key] = { message: error.message, failures, at: formatBeijingTime(now()), misses,
            ...(misses >= 3 && { retryAtMs: now() + 300_000 }) };
          if (failures === 1 || failures === 3) log(`${row.slug}：${error.message}`);
          if (failures === 3) await notify('采集失败', `${row.name}\n连续 3 次失败：${error.message}\n保留旧基线和队列。`);
        });
        continue;
      }
      const id = registration.appId;
      const catalog = { ...row, appId: id };
      const config = { ...artifact, enabled: registration.enabled, artifactEnabled: registration.artifact.enabled, catalog };
      const old = box.state.apps?.[id];
      // A cached catalog is read-only. Resource checks may refresh the app,
      // but only a verified live directory pass can supplement its row identity.
      if (!old || old.lastError || stable(old.config) !== stable(config) || fresh && !row.appId) {
        await box.transaction(() => {
          (box.state.apps ||= {})[id] = { config, lastError: '' };
          if (fresh && !row.appId) box.state.catalog = box.state.catalog.map(item => item.slug === row.slug ? catalog : item);
        });
      }
      successes[id] = formatBeijingTime(now());
      if (box.state.errors?.[id] || box.state.errors?.[row.slug]) {
        await box.transaction(() => {
          delete box.state.errors[id];
          delete box.state.errors[row.slug];
        });
      }
    }
    if (Object.keys(successes).length) await box.transaction(() => {
      box.state.appSuccessAt = { ...box.state.appSuccessAt, ...successes };
    });
  }

  async function pass() {
    if (!archived) await archiveRetired();
    await box.drain();
    const fresh = await refreshCatalog();
    if (box.state._notificationOutbox?.length) await box.drain();
    await checkApps(box.state.catalog || [], fresh);
    if (templates.length) {
      const template = templates[templateCursor++ % templates.length];
      try {
        const detail = parseTemplateDetail(await fetchText(template.sourceUrl));
        await box.transaction(async () => {
          const details = box.state.templateDetails ||= {}, key = template.factory.toLowerCase();
          if (details[key] && stable(details[key]) !== stable(detail)) await notify('机制模板详情变更', `${template.sourceUrl}\n${appConfigDiff(details[key], detail).join('\n')}`);
          details[key] = detail;
          if (box.state.detailErrors) delete box.state.detailErrors[key];
        });
      } catch (error) {
        if (!isBackoff(error)) await box.transaction(() => { (box.state.detailErrors ||= {})[template.factory.toLowerCase()] = error.message; });
      }
    }
    await box.drain();
  }
  return { run: () => flight ||= pass().finally(() => { flight = null; }), wait: () => flight,
    setTemplates: rows => { templates = rows.filter(row => address(row.factory) && row.sourceUrl === `https://flap.sh/bnb/CAstore/vault/${row.factory}?lang=zh`); },
    status: () => {
      const health = box.state.catalogHealth || {};
      return { lastSuccess: box.state.lastSuccess, lastError: box.state.lastError,
        directory: { ...stats, httpErrors: { ...stats.httpErrors }, ...health, failures: box.state.failures || 0,
          source: box.state.lastError ? (box.state.catalog ? 'cache' : 'none') : health.source,
          ageMs: health.lastSuccessAtMs == null ? null : Math.max(0, now() - health.lastSuccessAtMs) },
        errors: box.state.errors || {}, retiredErrors: Object.keys(box.state.retiredErrors || {}).length,
        detailErrors: box.state.detailErrors || {}, templateDetails: Object.keys(box.state.templateDetails || {}).length,
        catalog: (box.state.catalog || []).length, apps: Object.keys(box.state.apps || {}).length,
        pending: (box.state._notificationOutbox || []).length };
    } };
}
