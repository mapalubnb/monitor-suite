import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { parseAppList, fetchAppCatalog, parseRegistration, parseTemplateDetail, readAppArtifact, createMiniAppMonitor } from './mini-app-monitor.mjs';
const fixture = JSON.parse(readFileSync(new URL('./fixtures/mini-app-20261023.json', import.meta.url)));
const flight = object => `<script>self.__next_f.push(${JSON.stringify([1, '7:' + JSON.stringify(['$', '$L1', null, object]) + '\n'])})</script>`;
const legacyDirectory = fetchText => async url => {
  if (new URL(url).pathname === '/api/apps-directory') throw Error('HTTP 404');
  return fetchText(url);
};
const addr = n => '0x' + n.toString(16).padStart(40, '0');
test('大组件独立限额仍核验 SHA256，元数据大小保护不放宽', async () => {
  const registration = structuredClone(fixture.registration);
  const texts = { manifest: JSON.stringify(fixture.manifest), metadata: '{}', i18n: '{}', component: 'x'.repeat(2_698_756) };
  const rehash = () => { for (const [name, text] of Object.entries(texts)) registration.artifact.assetHashes[name + 'Sha256'] = createHash('sha256').update(text).digest('hex'); };
  const fetchText = async url => texts[Object.keys(texts).find(name => registration.artifact.assets[name + 'Url'] === url)];
  rehash(); await readAppArtifact(registration, fetchText);
  texts.component += 'x'; await assert.rejects(readAppArtifact(registration, fetchText), /component.*SHA256/);
  texts.component = 'x'.repeat(8_000_001); rehash(); await assert.rejects(readAppArtifact(registration, fetchText), /component.*上限/);
  texts.component = 'small'; texts.metadata = 'x'.repeat(2_000_001); rehash(); await assert.rejects(readAppArtifact(registration, fetchText), /metadata.*上限/);
});

test('当前目录移除的旧异常归档，成功注册清理 slug 和 appId，旧基线保留', async () => {
  const registration = structuredClone(fixture.registration); registration.slug = 'sample'; registration.appId = 'sample-id';
  const texts = { manifest: JSON.stringify({ ...fixture.manifest, slug: registration.slug, artifactId: registration.appId }), metadata: '{}', i18n: '{}', component: 'code' };
  for (const [name, text] of Object.entries(texts)) registration.artifact.assetHashes[name + 'Sha256'] = createHash('sha256').update(text).digest('hex');
  const old = { config: { catalog: { slug: 'retired' } }, lastSuccess: 'old' };
  let saved = { catalog: [{ slug: 'sample', name: '示例' }], apps: { retired: old, 'sample-id': { config: { catalog: { slug: 'sample' } } } },
    errors: { retired: { message: '旧异常', failures: 3 }, sample: { message: '资源失败', failures: 3 }, 'sample-id': { message: '重复键', failures: 2 } } };
  const sent = [];
  const monitor = createMiniAppMonitor({ initial: saved, persist: s => { saved = structuredClone(s); },
    fetchText: async url => url.includes('/api/apps-directory') ? JSON.stringify({ total: 1, items: [{ slug: 'sample', displayTitle: { zh: '示例' } }], nextCursor: null }) : url.includes('/apps/sample') ? flight({ registration }) : texts[Object.keys(texts).find(name => registration.artifact.assets[name + 'Url'] === url)],
    deliver: async p => { sent.push(p); return 'id'; } });
  await monitor.run(); assert.deepEqual(saved.errors, {}); assert.deepEqual(saved.apps.retired, old);
  assert.equal(saved.retiredErrors.retired.message, '旧异常'); assert.equal(monitor.status().retiredErrors, 1); assert.equal(sent.length, 0);
});
test('新站小程序未定义名称回退为 slug', () => {
  const [row] = parseAppList(flight({ apps: [{ appId: 'stonks', slug: 'stonkspad', name: '$undefined', displayTitle: '$undefined' }] }));
  assert.equal(row.name, 'stonkspad'); assert.equal(row.displayTitle, undefined);
});
test('真实官网 Flight 注册', () => {
  assert.equal(parseAppList(flight({ apps: fixture.catalog })).length, 1);
  assert.equal(parseRegistration(flight({ registration: fixture.registration }), fixture.catalog[0]).slug, 'agent-bonding-curve');
});

test('拒绝不完整页面与错误应用身份', () => {
  assert.throws(() => parseAppList('<h1>Loading</h1>'), /结构缺失/);
  assert.throws(() => parseAppList(flight({ apps: [...fixture.catalog, ...fixture.catalog] })), /重复/);
  assert.throws(() => parseRegistration(flight({ registration: fixture.registration }), { ...fixture.catalog[0], appId: 'wrong' }), /身份/);
});

test('模板详情只读取名称和说明，忽略风险加载占位、代币行情；失败保留基线', async () => {
  const html = '<div><h1>模板</h1><p role="status">正在加载</p><p>说明</p></div><section>Token price 123</section>';
  assert.deepEqual(parseTemplateDetail(html), { name: '模板', description: '说明' });
  assert.deepEqual(parseTemplateDetail(html.replace('123', '999')), parseTemplateDetail(html));
  assert.throws(() => parseTemplateDetail('<h1>Loading</h1>'), /不完整/);
  let saved = {}, current = html, sent = [];
  const monitor = createMiniAppMonitor({ persist: state => { saved = structuredClone(state); },
    fetchText: legacyDirectory(async url => url.includes('/apps?') ? flight({ apps: [] }) : current),
    deliver: async p => { sent.push(p); return 'id'; } });
  monitor.setTemplates([{ factory: addr(1), sourceUrl: `https://flap.sh/bnb/CAstore/vault/${addr(1)}?lang=zh` }]);
  await monitor.run(); assert.equal(sent.length, 0);
  current = '<h1>Loading</h1>'; await monitor.run();
  assert.equal(saved.templateDetails[addr(1)].description, '说明');
  current = html.replace('说明', '新版说明'); await monitor.run();
  assert.equal(sent.length, 1); assert.match(sent[0].content, /新版说明/);
});

test('资源哈希校验、成功缓存，不执行组件；拒绝非公开资源域名', async () => {
  const registration = structuredClone(fixture.registration), texts = { manifest: JSON.stringify(fixture.manifest), metadata: '{}', i18n: '{"zh":{}}', component: 'throw new Error("must never execute")' };
  let calls = 0;
  for (const name of Object.keys(texts)) registration.artifact.assetHashes[name + 'Sha256'] = createHash('sha256').update(texts[name]).digest('hex');
  const fetchText = async url => { calls++; return texts[url.split('/').at(-1).split('.')[0]]; };
  const cache = new Map();
  await readAppArtifact(registration, fetchText, cache); await readAppArtifact(registration, fetchText, cache);
  assert.equal(calls, 4);
  await assert.rejects(readAppArtifact(registration, async () => '{}'), /SHA256/);
  registration.artifact.assets.manifestUrl = 'http://127.0.0.1/secret';
  await assert.rejects(readAppArtifact(registration, fetchText), /来源/);
});

test('小程序目录新建、发送失败持久化、重启重投，坏页面不移除应用', async () => {
  let saved = {}, rows = [{ appId: 'other-app', slug: 'other-app', name: 'Other' }], sends = 0;
  const fetchText = legacyDirectory(async url => url.includes('/apps?') ? flight({ apps: rows }) : '<h1>incomplete</h1>');
  const make = deliver => createMiniAppMonitor({ initial: saved, persist: s => { saved = structuredClone(s); }, fetchText, rpc: async () => { throw Error('not reached'); }, deliver });
  let monitor = make(async () => { sends++; throw Error('delivery failed'); });
  await monitor.run(); assert.equal(sends, 0);
  rows = [...rows, { appId: 'new-app', slug: 'new-app', name: 'New' }];
  await monitor.run(); assert.equal(saved._notificationOutbox.length, 1);
  assert.equal(saved.catalog.length, 2);
  saved._notificationOutbox[0].nextAttemptAt = 0;
  monitor = make(async (p, options) => { if (p.title.includes('新增应用')) sends++; assert(options.deliveryId); return 'message-id'; });
  await monitor.run(); assert.equal(saved._notificationOutbox.length, 0);
  const before = sends; await monitor.run(); assert.equal(sends, before);
  const broken = createMiniAppMonitor({ initial: saved, persist: s => { saved = structuredClone(s); }, fetchText: legacyDirectory(async () => '<h1>Error</h1>'), deliver: async () => { throw Error('must not send'); } });
  await broken.run(); assert.equal(saved.catalog.length, 2); assert.match(saved.lastError, /结构缺失/);
});

test('停用 Agent Curve：旧队列先归档，目录失败或重启均不补发，不查询页面和链上', async () => {
  const app = fixture.catalog[0];
  const entry = (id, content) => ({ id, payload: { title: 'Flap 小程序｜市场毕业', content }, nextAttemptAt: 0, attempts: 0, parts: [] });
  let saved = { catalog: [app], apps: { [app.appId]: { config: { catalog: app }, markets: { cursor: 16 } } },
    errors: { [app.appId]: { failures: 3 } }, _notificationOutbox: [
      entry('market', '市场\nhttps://flap.sh/apps/agent-bonding-curve'),
      entry('error', 'ID AGENT CURVE\n连续 3 次失败'),
      entry('other', '另一个应用\nhttps://flap.sh/apps/other') ] };
  const delivered = [], requests = [];
  let broken = true;
  const make = () => createMiniAppMonitor({ initial: saved, persist: s => { saved = structuredClone(s); },
    fetchText: legacyDirectory(async url => { requests.push(url); assert.match(url, /\/apps\?/); return broken ? '<h1>Error</h1>' : flight({ apps: [app] }); }),
    rpc: async () => assert.fail('停用市场不得查询 RPC'), deliver: async p => { delivered.push(p); return 'ok'; } });
  await make().run();
  assert.equal(delivered.length, 1); assert.match(delivered[0].content, /另一个应用/);
  assert.equal(saved.disabledAppNotifications.length, 2);
  assert.equal(saved.disabledApps[app.appId].markets.cursor, 16);
  assert.deepEqual(saved.apps, {}); assert.deepEqual(saved.errors, {});
  broken = false;
  const monitor = make(); await monitor.run(); await monitor.run();
  assert.equal(delivered.length, 1); assert.equal(saved.disabledAppNotifications.length, 2);
  assert.deepEqual(saved.catalog, []); assert.equal(monitor.status().apps, 0);
  assert.equal(requests.length, 3); assert.equal(monitor.status().pending, 0);
});

test('新目录按公开 API 翻页，完整空目录有效，重复和不完整页面保留基线', async () => {
  const requests = [];
  const page = (total, items, nextCursor = null) => JSON.stringify({ total, items, nextCursor });
  const rows = await fetchAppCatalog(async url => {
    requests.push(new URL(url));
    return requests.length === 1 ? page(2, [{ slug: 'corla', displayTitle: { zh: '发射台' } }], 'page+/2')
      : page(2, [{ slug: 'agent-raise' }]);
  });
  assert.deepEqual(rows.map(row => [row.slug, row.name]), [['corla', '发射台'], ['agent-raise', 'agent-raise']]);
  assert.equal(requests[0].searchParams.get('tab'), 'all');
  assert.equal(requests[1].searchParams.get('cursor'), 'page+/2');
  assert.deepEqual(await fetchAppCatalog(async () => page(0, [])), []);
  await assert.rejects(fetchAppCatalog(async () => page(2, [{ slug: 'corla' }])), /总数不一致/);
  await assert.rejects(fetchAppCatalog(async () => page(2, [{ slug: 'corla' }, { slug: 'corla' }])), /重复/);
  await assert.rejects(fetchAppCatalog(async () => page(2, [], 'cursor')), /游标无效/);
  assert.throws(() => parseRegistration('NEXT_HTTP_ERROR_FALLBACK;404', rows[0]), /目录已列出/);
  assert.equal(parseRegistration(flight({ registration: { appId: 'corla-id', slug: 'corla' } }), rows[0]).appId, 'corla-id');
  assert.throws(() => parseRegistration(flight({ registration: { appId: 'other', slug: 'corla' } }),
    { ...rows[0], appId: 'expected' }), /身份不匹配/);
});

test('目录增删只发送名称，名称变更不报增删，重启不重放', async () => {
  let saved = { catalog: [] }, rows = [{ appId: 'a', slug: 'a', name: 'A', displayTitle: { zh: '应用甲' } }];
  const sent = [];
  const make = () => createMiniAppMonitor({ initial: saved, persist: s => { saved = structuredClone(s); },
    fetchText: legacyDirectory(async url => url.includes('/apps?') ? flight({ apps: rows }) : '<h1>incomplete</h1>'),
    deliver: async p => { sent.push(p); return 'id'; } });
  const monitor = make();
  await monitor.run();
  rows = [{ appId: 'b', slug: 'b', name: '应用乙' }];
  await monitor.run();
  assert.deepEqual(sent.map(p => [p.title, p.content]), [
    ['Flap 小程序｜新增应用', '应用甲'], ['Flap 小程序｜新增应用', '应用乙'], ['Flap 小程序｜应用目录移除', '应用甲'],
  ]);
  rows[0].name = '乙的新名称';
  await make().run();
  assert.equal(sent.length, 3);
  assert.equal(saved.catalog[0].name, '乙的新名称');
});

test('描述、资源和配置更新静默保存，重启后沿用新基线', async () => {
  const registration = structuredClone(fixture.registration);
  registration.slug = 'sample'; registration.appId = 'sample-id';
  const manifest = { ...fixture.manifest, slug: registration.slug, artifactId: registration.appId };
  const texts = { manifest: JSON.stringify(manifest), metadata: '{"description":"旧说明"}', i18n: '{"zh":{}}', component: 'old code' };
  const rehash = () => {
    for (const name of Object.keys(texts)) registration.artifact.assetHashes[name + 'Sha256'] = createHash('sha256').update(texts[name]).digest('hex');
  };
  rehash();
  let saved = {};
  const sent = [];
  const make = () => createMiniAppMonitor({ initial: saved, persist: s => { saved = structuredClone(s); },
    fetchText: legacyDirectory(async url => {
      if (url.includes('/apps?')) return flight({ apps: [{ appId: registration.appId, slug: registration.slug, name: '示例' }] });
      if (url.includes('/apps/sample')) return flight({ registration });
      return texts[Object.keys(texts).find(name => registration.artifact.assets[name + 'Url'] === url)];
    }), deliver: async p => { sent.push(p); return 'id'; } });
  const monitor = make(); await monitor.run();
  assert.equal(saved.apps['sample-id'].config.metadata.description, '旧说明');
  assert.equal(saved.apps['sample-id'].config.i18n, undefined);
  assert.equal(saved.apps['sample-id'].config.i18nSha256, registration.artifact.assetHashes.i18nSha256);
  const baseline = JSON.stringify(saved.apps);
  await monitor.run();
  assert.equal(JSON.stringify(saved.apps), baseline);
  assert.ok(saved.appSuccessAt['sample-id']);
  texts.metadata = '{"description":"新版长说明"}'; texts.component = 'new code';
  registration.enabled = !registration.enabled; registration.artifact.version = 'next'; rehash();
  await monitor.run();
  assert.equal(saved.apps['sample-id'].config.metadata.description, '新版长说明');
  assert.equal(saved.apps['sample-id'].config.componentSha256, registration.artifact.assetHashes.componentSha256);
  assert.equal(saved.apps['sample-id'].config.enabled, registration.enabled);
  await make().run();
  assert.equal(sent.length, 0); assert.equal(saved._notificationOutbox?.length || 0, 0);
  assert.deepEqual(saved.errors || {}, {});
});

const catalogPage = (...slugs) => JSON.stringify({ total: slugs.length, items: slugs.map(slug => ({ slug })), nextCursor: null });
const deferred = () => Object.assign(Error('[退避中] flap.sh/api/apps-directory'), { code: 'HTTP_BACKOFF' });

test('真实失败才计数，短恢复和重启不重复通知，稳定后可再次告警', async () => {
  let at = 1800000000000, saved = {}, mode = '503';
  const cards = [];
  const make = () => createMiniAppMonitor({ initial: structuredClone(saved), now: () => at,
    persist: s => { saved = structuredClone(s); }, deliver: async p => { cards.push(p); return 'sent'; },
    fetchText: async (_, { onAttempt }) => {
      if (mode === 'skip') throw deferred();
      if (mode === 'ok') { onAttempt(200); return catalogPage(); }
      onAttempt(503);
      throw Object.assign(Error('HTTP 503'), { retryAtMs: at + 5000 });
    } });
  let m = make();
  const step = async (what, ms = 5000) => { mode = what; at += ms; await m.run(); };
  await step('ok'); const baseline = saved.lastSuccess;
  await step('503'); await step('skip', 1000); await step('skip', 1000);
  assert.equal(cards.length, 0); assert.equal(saved.failures, 1); assert.equal(saved.lastError, 'HTTP 503');
  assert.equal(m.status().directory.ageMs, 7000); assert.equal(m.status().directory.skipped, 2);
  assert.equal(m.status().directory.requests, 2); assert.equal(m.status().directory.ok, 1);
  assert.equal(m.status().directory.retryAtMs, at + 3000);
  await step('503'); m = make(); await step('503');
  assert.equal(cards.length, 1); assert.match(cards[0].content, /连续 3 轮采集失败：HTTP 503/);
  assert.equal(saved.lastSuccess, baseline);
  await step('ok'); m = make();
  for (let i = 0; i < 3; i++) await step('503');
  assert.equal(cards.length, 1);
  await step('ok'); await step('ok', 59000); assert.ok(m.status().directory.alerted);
  await step('ok', 1000); assert.equal(m.status().directory.alerted, false);
  assert.equal(saved.lastError, ''); assert.equal(saved.failures, 0);
  for (let i = 0; i < 3; i++) await step('503');
  assert.equal(cards.length, 2);
});

test('目录和分页中断仍核验上次名单、资源与模板，不替换目录或误报增删', async () => {
  const registration = structuredClone(fixture.registration);
  registration.slug = 'sample'; registration.appId = 'sample-id';
  const texts = { manifest: JSON.stringify({ ...fixture.manifest, slug: 'sample', artifactId: 'sample-id' }),
    metadata: '{"updated":true}', i18n: '{}', component: 'code' };
  for (const [name, text] of Object.entries(texts)) registration.artifact.assetHashes[name + 'Sha256'] = createHash('sha256').update(text).digest('hex');
  let saved = { catalog: [{ slug: 'sample', name: '示例' }], lastSuccess: '此前成功' };
  const initial = structuredClone(saved), cards = [];
  let phase = 0, checks = 0;
  const monitor = createMiniAppMonitor({ initial, persist: s => { saved = structuredClone(s); },
    deliver: async p => { cards.push(p); return 'sent'; },
    fetchText: async url => {
      if (url.includes('/api/apps-directory')) {
        if (phase === 0) throw Error('HTTP 503');
        if (phase === 1) throw deferred();
        if (phase === 2) {
          if (url.includes('cursor=')) throw Error('HTTP 503');
          return JSON.stringify({ total: 2, items: [{ slug: 'impostor' }], nextCursor: 'next' });
        }
        return catalogPage('sample');
      }
      if (url.includes('/apps/sample')) { checks++; return flight({ registration }); }
      if (url.includes('/CAstore/')) return '<div><h1>模板</h1><p>正文</p></div>';
      return texts[Object.keys(texts).find(k => registration.artifact.assets[k + 'Url'] === url)];
    } });
  monitor.setTemplates([{ factory: addr(2), sourceUrl: `https://flap.sh/bnb/CAstore/vault/${addr(2)}?lang=zh` }]);
  for (; phase < 3; phase++) await monitor.run();
  assert.equal(checks, 3); assert.equal(saved.failures, 2);
  assert.deepEqual(saved.catalog, initial.catalog); assert.equal(saved.lastSuccess, '此前成功');
  assert.ok(saved.appSuccessAt['sample-id']); assert.equal(saved.apps['sample-id'].config.metadata.updated, true);
  assert.equal(saved.templateDetails[addr(2)].name, '模板'); assert.equal(monitor.status().directory.source, 'cache');
  await monitor.run(); assert.equal(monitor.status().directory.source, 'api');
  assert.equal(saved.catalog[0].appId, 'sample-id'); assert.equal(saved.failures, 0); assert.equal(cards.length, 0);
});

test('仅详情持续 404 降频，重启保留截止时间，成功即恢复正常频率', async () => {
  const registration = structuredClone(fixture.registration);
  registration.slug = 'sample'; registration.appId = 'sample-id';
  const texts = { manifest: JSON.stringify({ ...fixture.manifest, slug: 'sample', artifactId: 'sample-id' }),
    metadata: '{}', i18n: '{}', component: 'code' };
  for (const [name, text] of Object.entries(texts)) registration.artifact.assetHashes[name + 'Sha256'] = createHash('sha256').update(text).digest('hex');
  let saved = {}, at = 1800000000000, active = 0, broken = 0, restored = false;
  const cards = [];
  const make = () => createMiniAppMonitor({ initial: structuredClone(saved), now: () => at,
    persist: s => { saved = structuredClone(s); }, deliver: async p => { cards.push(p); return 'sent'; },
    fetchText: async url => {
      if (url.includes('/api/apps-directory')) return catalogPage('sample', 'other');
      if (url.includes('/apps/other')) { active++; throw deferred(); }
      if (url.includes('/apps/sample')) {
        broken++;
        if (restored) return flight({ registration });
        if (broken === 1) throw Error('HTTP 404');
        return 'NEXT_HTTP_ERROR_FALLBACK;404';
      }
      return texts[Object.keys(texts).find(k => registration.artifact.assets[k + 'Url'] === url)];
    } });
  let m = make();
  for (let i = 0; i < 3; i++) await m.run();
  assert.equal(saved.errors.sample.retryAtMs, at + 300000);
  at += 299999; restored = true; m = make(); await m.run();
  assert.equal(active, 4); assert.equal(broken, 3); assert.equal(saved.errors.other, undefined);
  at++; await m.run(); await m.run();
  assert.equal(broken, 5); assert.equal(active, 6); assert.deepEqual(saved.errors, {});
  assert.equal(cards.length, 1); assert.equal(saved.catalog.length, 2);
});

test('旧退避计数不能触发升级后的首轮假告警，冷启动失败不生成空目录', async () => {
  let saved = { failures: 2, lastError: '[退避中] flap.sh/api/apps-directory' };
  const cards = [];
  const m = createMiniAppMonitor({ initial: saved, persist: s => { saved = structuredClone(s); },
    fetchText: async () => { throw Error('HTTP 503'); }, deliver: async p => { cards.push(p); return 'sent'; } });
  await m.run(); assert.equal(saved.failures, 1); assert.equal(m.status().directory.source, 'none');
  assert.equal(cards.length, 0); assert.equal(saved.catalog, undefined);
});

test('目录写盘失败不计网络错误，不发布半份变更，重试时仅投递一次', async () => {
  let saved = { catalog: [] }, broken = true;
  const cards = [];
  const m = createMiniAppMonitor({ initial: saved, persist: s => {
    if (broken && s.catalog.length) throw Error('写盘失败');
    saved = structuredClone(s);
  }, fetchText: async url => url.includes('/api/') ? catalogPage('new') : 'loading',
  deliver: async p => { cards.push(p); return 'sent'; } });
  await assert.rejects(m.run(), /写盘失败/);
  assert.equal(m.status().directory.failedReads, 0); assert.equal(m.status().catalog, 0); assert.equal(cards.length, 0);
  broken = false; await m.run(); assert.equal(cards.length, 1); assert.equal(saved.catalog.length, 1);
});

test('遗留详情待发归档且重启不补发，模板及增删待发保持原投递身份', async () => {
  const entry = (id, title, content) => ({ id, payload: { title, content }, attempts: 2, nextAttemptAt: 0, parts: [] });
  const detail = entry('detail', 'Flap 小程序｜描述、资源或配置变更', '应用\n大量描述');
  let saved = { catalog: [], _notificationOutbox: [detail,
    entry('template', 'Flap｜机制模板详情变更', '模板说明'), entry('added', 'Flap 小程序｜新增应用', '应用乙')] };
  const sent = [];
  const make = persist => createMiniAppMonitor({ initial: structuredClone(saved), persist,
    fetchText: async () => { throw Error('目录暂时不可用'); },
    deliver: async (p, options) => { sent.push([options.deliveryId, p.content]); return 'id'; } });
  await assert.rejects(make(() => { throw Error('保存失败'); }).run(), /保存失败/);
  assert.equal(sent.length, 0); assert.equal(saved._notificationOutbox.length, 3);
  const persist = s => { saved = structuredClone(s); };
  await make(persist).run(); await make(persist).run();
  assert.deepEqual(saved.suppressedAppDetailNotifications, [detail]);
  assert.deepEqual(sent, [['template', '模板说明'], ['added', '应用乙']]);
  assert.equal(saved._notificationOutbox.length, 0);
});
