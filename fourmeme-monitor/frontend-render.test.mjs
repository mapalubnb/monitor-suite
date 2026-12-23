import test from 'node:test';
import assert from 'node:assert/strict';
import { advancedNode } from './frontend-render-node.mjs';
import { PassThrough } from 'node:stream';
import { EventEmitter } from 'node:events';
import { parseHTML } from 'linkedom';
import vm from 'node:vm';
import { collectRenderedDom, normalizeRenderedDom, pageContentQuality, isInfrastructureRoute, createRenderClient, createFrontendRenderMonitor } from './frontend-render.mjs';
import { createTransactionalOutbox } from '../shared/transactional-outbox.mjs';
import { buildCardJson } from '../shared/feishu-client.mjs';
import { stableCapture, renderEvidence } from './frontend-render-policy.mjs';

const url = 'https://four.meme/zh-TW/create-token';
const stock = 'https://four.meme/zh-TW/4stock';
const raw = (patch = {}) => ({ url, mainText: '發行你的代幣 代幣名稱 反狙擊 啟用稅收 CRYPTO MEME RWA PREIPO',
  headings: ['發行你的代幣', '代幣身分'], tabs: ['經典模式', '開放模式'], labels: ['代幣名稱', '描述'],
  buttons: ['創建代幣', 'BNB BNB 17.1', 'USDT 10,000'], fields: ['input|text|', 'input|text|', 'textarea||'], switches: 2,
  navigation: [{ text: '首頁', href: '/zh-TW' }, { text: '4Stock', href: '/zh-TW/4stock' }], ...patch });

test('新版创建页SSR壳不冒充内容完整，完整表单可识别', () => {
  assert.equal(pageContentQuality(url, '創建代幣 載入中 免責聲明'), 'shell');
  assert.equal(pageContentQuality(url, raw().mainText), 'complete');
});
test('提取可见表单与导航，不读取输入值和账户区', () => {
  const { document } = parseHTML('<html><body><header>Wallet 9999</header><nav><a href="/zh-TW/4stock">4Stock</a></nav><main><h1>發行你的代幣</h1><p>代幣名稱</p><input value="secret"><button hidden>hidden</button><button>創建代幣</button></main></body></html>');
  const data = vm.runInNewContext(`(${collectRenderedDom.toString()})()`, { document, location: { href: url } });
  assert.deepEqual([...data.buttons], ['創建代幣']);
  assert.ok(data.labels.includes('代幣名稱'));
  assert.ok(!JSON.stringify(data).includes('9999'));
  assert.ok(!JSON.stringify(data).includes('secret'));
});

test('开放模式共享表单的基线不受默认模板说明及附加税务区块影响', () => {
  const base = `<main><h2>輸入代幣參數</h2><form><p>發射選項</p><input name="name"></form>EXTRA</main>`;
  const extension = `<section class="_Example_overview"><h2>Binance Agent ID · 模式特點</h2><button>如何交易</button></section>
    <div class="space-y-5 [&:empty]:hidden"><section><h3>買入與賣出稅費</h3><button role="switch"></button><input name="tax"></section></div>`;
  const capture = extra => {
    const { document } = parseHTML(base.replace('EXTRA', extra));
    return vm.runInNewContext(`(${collectRenderedDom.toString()})({ layer: 'open-form' })`, { document, location: { href: url } });
  };
  const original = capture('');
  const chosen = capture(extension);
  for (const key of ['headings', 'labels', 'buttons', 'detailFields', 'switches']) assert.equal(JSON.stringify(chosen[key]), JSON.stringify(original[key]));
});
test('稳定DOM指纹排除价格余额和动态代币列表', () => {
  const a = normalizeRenderedDom(raw(), url);
  const b = normalizeRenderedDom(raw({ buttons: ['創建代幣', 'NEW NEW 33', 'Wallet 900', 'Active Orders 3'], mainText: raw().mainText + ' price $5 Wallet 99' }), url);
  assert.equal(a.hash, b.hash);
  assert.ok(a.signals.includes('导航：4Stock → /zh-TW/4stock'));
  assert.ok(a.signals.includes('选项卡：開放模式'));
});
test('4Stock兑换按钮变化被保留，价格不参与比较', () => {
  const r = raw({ url: stock, stockReady: true, buttons: ['鑄造', '贖回', '1 RYDE ≈ $1.1'], fields: ['input|text|'] });
  const a = normalizeRenderedDom(r, stock);
  const b = normalizeRenderedDom({ ...r, buttons: ['鑄造', '贖回', '兌換', '1 RYDE ≈ $2.1'] }, stock);
  assert.notEqual(a.hash, b.hash);
  assert.ok(b.signals.includes('按钮：兌換'));
  assert.throws(() => normalizeRenderedDom({ ...r, stockReady: false }, stock), /资产选择器尚未就绪/);
  assert.ok(!normalizeRenderedDom({ ...r, buttons: ['贖回'] }, stock).signals.includes('按钮：鑄造'));
});
test('静态业务阈值和费用说明中的数字不因行情降噪被过滤', () => {
  const a = normalizeRenderedDom(raw({ labels: ['市值超過 200 萬美元後，將自動作為基礎代幣上架。'] }), url);
  const b = normalizeRenderedDom(raw({ labels: ['市值超過 300 萬美元後，將自動作為基礎代幣上架。'] }), url);
  assert.notEqual(a.hash, b.hash);
  assert.ok(a.signals.some(s => s.includes('200 萬')));
});
test('壳、风控、跨域和重定向拒绝写入有效基线', () => {
  for (const patch of [{ fields: [] }, { mainText: 'verify you are human' }, { url: 'https://example.com/zh-TW/create-token' }, { url: 'https://four.meme/en' }]) assert.throws(() => normalizeRenderedDom(raw(patch), url));
});
test('排除基础设施伪路由，保留真实4Stock入口', () => {
  for (const route of ['/cdn-cgi/content', '/zh-TW/cdn-cgi/content', '/images/ui-redesign', '/en/images/ui-redesign']) assert.equal(isInfrastructureRoute(route), true);
  assert.equal(isInfrastructureRoute('/zh-TW/4stock'), false);
});
test('首页比较导航与稳定控件，动态市场卡片和价格不改变指纹', () => {
  const u = 'https://four.meme/zh-TW';
  const navigation = ['/', '/4stock', '/contract', '/advanced', '/agentic', '/campaign'].map(p => ({ text: p, href: '/zh-TW' + p }));
  const a = normalizeRenderedDom(raw({ url: u, mainText: 'Four.meme Fair Launch', navigation, fields: [], buttons: ['它如何運作?'] }), u);
  const b = normalizeRenderedDom(raw({ url: u, mainText: 'Four.meme Fair Launch TOKEN 999', navigation, headings: ['Dynamic Token'], fields: ['input|text|Search'], buttons: ['Token 99'] }), u);
  assert.equal(a.hash, b.hash);
  const controls = normalizeRenderedDom(raw({ url: u, navigation, buttons: ['Search', 'All Token'] }), u);
  assert.ok(controls.signals.includes('页面控件：Search'));
  assert.ok(controls.signals.includes('页面控件：All Token'));
});

function harness(target = url, data = raw()) {
  let time = 1000, results = [{ url: target, data }], failPersist = false;
  const store = createTransactionalOutbox({ initial: { keep: { history: [1, 2], dedupe: ['old'] } }, persist: () => { if (failPersist) throw Error('disk fail'); }, deliver: async () => 'id' });
  const client = { scan: async () => results, close() {} };
  const monitor = createFrontendRenderMonitor({ store, client, urls: [target], now: () => time });
  return { store, monitor, client, result: value => { results = value; }, time: value => { time = value; }, persistFailure: value => { failPersist = value; }, notices: () => store.state._notificationOutbox || [] };
}

test('Advanced 快速购买先加载时不接受采集，市场栏目就绪独立于栏目名字', () => {
  const u = 'https://four.meme/en/advanced';
  const nav = '<nav>' + ['advanced', 'contract', 'ranking', '4stock'].map(p => `<a href="/en/${p}">${p}</a>`).join('') + '</nav>';
  const toolbar = '<input type="text" placeholder="Quick Buy (BNB)"><button>Open Four</button>';
  const board = '<div class="no-scrollbar"><div class="flex-h"><section class="glass-panel"><header><h2>Verified Market</h2></header><div></div></section></div></div>';
  const capture = content => {
    const { document } = parseHTML(`<html><body>${nav}<main>${toolbar}${content}</main></body></html>`);
    return vm.runInNewContext(`(${collectRenderedDom.toString()})()`, { document, location: { href: u, pathname: '/en/advanced' } });
  };
  const partial = capture('');
  assert.equal(partial.fields.length, 1);
  assert.throws(() => normalizeRenderedDom(partial, u), /市场栏目/);
  assert.throws(() => normalizeRenderedDom(capture(board.replace('class="glass-panel"', 'class="glass-panel" hidden')), u), /市场栏目/);
  assert.ok(normalizeRenderedDom(capture(board), u).signals.includes('标题：Verified Market'));
  assert.equal(normalizeRenderedDom(capture(board.replace('<h2>Verified Market</h2>', '')), u).advancedBoardVerified, true);
});

test('中英文 Advanced 旧残缺基线静默补齐，真正新增和连续确认的移除仍及时通知', async () => {
  for (const [lang, headings, button] of [
    ['en', ['Newly Created', 'About to Launch', 'Trading Volume', 'Graduated', 'Hot'], ''],
    ['zh-TW', ['新發行', '即將發射', '交易量', '已發射', '熱度'], '篩選'],
  ]) {
    const u = `https://four.meme/${lang}/advanced`;
    const navigation = ['advanced', 'contract', 'ranking', '4stock'].map(p => ({ text: p, href: `/${lang}/${p}` }));
    const data = raw({ url: u, advancedBoardReady: true, mainText: 'Market Dashboard', headings, tabs: [], navigation,
      buttons: ['Open Four', ...(button ? [button] : [])], fields: ['input|text|Quick buy'] });
    const current = normalizeRenderedDom(data, u);
    const h = harness(u, data);
    const { advancedBoardVerified, ...legacy } = current;
    legacy.signals = current.signals.filter(signal => !signal.startsWith('标题：') && signal !== '按钮：篩選');
    legacy.hash = 'legacy-toolbar';
    h.store.state._frontendRendered = { pages: { [u]: legacy } };

    h.result([{ url: u, data: { ...data, advancedBoardReady: false, headings: [] } }]);
    await h.monitor.poll();
    assert.equal(h.store.state._frontendRendered.pages[u].hash, 'legacy-toolbar');
    h.result([{ url: u, data }]);
    await h.monitor.poll();
    await h.monitor.poll();
    assert.equal(h.notices().length, 0);
    assert.equal(h.store.state._frontendRendered.pages[u].hash, current.hash);
    assert.equal(h.store.state._frontendRendered.pages[u].advancedBoardVerified, true);
    assert.ok(h.store.state._frontendRendered.pages[u].signals.includes(`标题：${headings[0]}`));

    h.result([{ url: u, data: { ...data, headings: [...headings, 'New Feature'] } }]);
    await h.monitor.poll();
    assert.equal(h.notices().length, 1);
    assert.match(h.notices()[0].payload.content, /New Feature/);
    h.result([{ url: u, data: { ...data, headings: [...headings.slice(1), 'New Feature'] } }]);
    await h.monitor.poll();
    assert.equal(h.notices().length, 1);
    await h.monitor.poll();
    assert.equal(h.notices().length, 2);
    assert.ok(h.notices()[1].payload.content.includes(headings[0]));
  }
});
test('首次基线一次说明，重启不重复，其他状态保留', async () => {
  const h = harness(); await h.monitor.poll(); await h.monitor.poll();
  assert.equal(h.notices().length, 1);
  const again = createFrontendRenderMonitor({ store: h.store, client: h.client, urls: [url] }); await again.poll();
  assert.equal(h.notices().length, 1);
  assert.deepEqual(h.store.state.keep, { history: [1, 2], dedupe: ['old'] });
  assert.equal(h.notices()[0].payload.skipAi, true);
});
test('真实功能新增立即入队，删除需两次连续成功确认', async () => {
  const h = harness(); await h.monitor.poll();
  h.result([{ url, data: raw({ tabs: ['經典模式', '開放模式', '新模式'] }) }]); await h.monitor.poll();
  assert.equal(h.notices().length, 2);
  assert.equal(h.notices()[1].payload.url, url);
  h.result([{ url, data: raw() }]); await h.monitor.poll(); assert.equal(h.notices().length, 2);
  await h.monitor.poll(); assert.equal(h.notices().length, 3);
  assert.match(h.notices()[2].payload.content, /新模式/);
});

test('英文首页 Search 持续增删只更新基线，不延迟其他新增', async () => {
  const u = 'https://four.meme/en';
  const navigation = ['/4stock', '/contract', '/advanced', '/agentic'].map(p => ({ text: p, href: '/en' + p }));
  const data = (search, grid) => raw({ url: u, navigation, buttons: ['All Tokens'],
    homeControls: ['All Tokens', ...(search ? ['Search'] : []), ...(grid ? ['Open Four'] : [])] });
  const h = harness(u, data(false, false));
  await h.monitor.poll();
  const scan = async (at, search, grid = true) => {
    h.time(at); h.result([{ url: u, data: data(search, grid) }]); await h.monitor.poll();
  };
  // 线上相隔约 81 秒的新增和移除，两次缺失已满足旧版普通移除条件。
  await scan(5_000, true, false);
  await scan(45_000, false, false);
  await scan(86_069, false, false);
  assert.equal(h.notices().length, 1);
  await scan(100_000, true);
  assert.equal(h.notices().length, 2);
  assert.match(h.notices()[1].payload.content, /Open Four/);
  assert.doesNotMatch(h.notices()[1].payload.content, /Search/);
  await scan(150_000, true);
  await scan(219_999, true);
  assert.equal(h.notices().length, 2);
  await scan(220_000, true);
  await scan(260_000, false);
  await scan(300_000, false);
  await scan(340_000, true);
  assert.equal(h.notices().length, 2);
  assert.ok(h.store.state._frontendRendered.pages[u].signals.includes('页面控件：Search'));
  await scan(400_000, false);
  await scan(520_000, false);
  assert.equal(h.notices().length, 2);
  await scan(560_000, false);
  await scan(600_000, false);
  assert.equal(h.notices().length, 2);
  assert.ok(!h.store.state._frontendRendered.pages[u].signals.includes('页面控件：Search'));
});

test('繁中首页搜尋双向稳态确认，独立功能即时通知，失败中断且重启续接', async () => {
  const u = 'https://four.meme/zh-TW';
  const navigation = ['/4stock', '/contract', '/advanced', '/agentic'].map(p => ({ text: p, href: '/zh-TW' + p }));
  const data = (search, grid = false) => raw({ url: u, navigation, buttons: ['All Tokens'],
    homeControls: ['All Tokens', ...(search ? ['搜尋'] : []), ...(grid ? ['Open Four'] : [])] });
  const h = harness(u, data(false));
  await h.monitor.poll();
  const scan = async (at, sample, monitor = h.monitor) => {
    h.time(at); h.result([{ url: u, ...(sample ? { data: sample } : { error: 'offline' }) }]);
    await monitor.poll();
  };
  await scan(5_000, data(true, true));
  assert.equal(h.notices().length, 2);
  assert.match(h.notices()[1].payload.content, /Open Four/);
  assert.doesNotMatch(h.notices()[1].payload.content, /搜尋/);
  await scan(65_000, data(true, true));
  await scan(109_000, data(false, true));
  assert.equal(h.notices().length, 2);
  await scan(200_000, data(true, true));
  await scan(230_000, null);
  await scan(250_000, data(true, true));
  const resumed = createFrontendRenderMonitor({ store: h.store, client: h.client, urls: [u], now: () => 370_000 });
  await scan(315_000, data(true, true));
  await scan(370_000, data(true, true), resumed);
  assert.equal(h.notices().length, 2);
  assert.ok(h.store.state._frontendRendered.pages[u].signals.includes('页面控件：搜尋'));
  await scan(400_000, data(false, true));
  await scan(460_000, data(false, true));
  await scan(520_000, data(false, true));
  assert.equal(h.notices().length, 2);
  assert.ok(!h.store.state._frontendRendered.pages[u].signals.includes('页面控件：搜尋'));
});

test('升级只补齐已知结构维度，两个创建模式与同名字段各自保留', async () => {
  const base = raw();
  const h = harness(url, base);
  await h.monitor.poll();
  const classicFields = [
    { name: 'name', label: '', type: 'text' },
    { name: 'shortName', label: '', type: 'text' },
    { name: 'webUrl', label: '選填', type: 'text' },
    { name: 'twitterUrl', label: '選填', type: 'text' },
  ];
  const updated = raw({ captureVersion: 2, selectedTab: '經典模式', detailFields: classicFields,
    openMode: raw({ selectedTab: '開放模式', headings: ['選擇認證合約'], detailFields: classicFields }),
    headings: [...base.headings, '真实新增'] });
  h.result([{ url, data: updated }]);
  await h.monitor.poll();
  const stored = h.store.state._frontendRendered.pages[url];
  for (const mode of ['經典模式', '開放模式']) {
    assert.ok(stored.signals.includes(`表单字段：${mode} / 選填 [webUrl] text`));
    assert.ok(stored.signals.includes(`表单字段：${mode} / 選填 [twitterUrl] text`));
  }
  assert.match(h.notices()[1].payload.content, /真实新增/);
  assert.doesNotMatch(h.notices()[1].payload.content, /選擇認證合約|\[webUrl\]/);
  const lateChat = { ...updated, openMode: { ...updated.openMode, buttons: [...updated.openMode.buttons, '打開聊天'] } };
  assert.equal(normalizeRenderedDom(lateChat, url).hash, normalizeRenderedDom(updated, url).hash);
});

test('同批双语栏目匹配为一个变更，两页入口都保留', async () => {
  const en = 'https://four.meme/en/advanced';
  const zh = 'https://four.meme/zh-TW/advanced';
  const page = (url, button, label, controls = []) => raw({ url, advancedBoardReady: true,
    headings: [label], buttons: [button], columns: [{ label, controls }],
    navigation: ['4stock', 'advanced', 'contract', 'agentic'].map(path => ({ text: path, href: new URL(path, url).pathname })) });
  const first = [page(en, 'Filters', 'Hot'), page(zh, '篩選', '熱度')];
  const h = harness();
  const monitor = createFrontendRenderMonitor({ store: h.store, client: h.client, urls: [en, zh] });
  h.result(first.map(data => ({ url: data.url, data })));
  await monitor.poll();
  assert.ok(h.store.state._frontendRendered.pages[en].signals.includes('按钮：Filters'));
  h.result(first.map((data, i) => ({ url: data.url, data: { ...data,
    columns: [{ ...data.columns[0], controls: [i ? '暫停更新' : 'Pause updates'] }] } })));
  await monitor.poll();
  const event = h.notices()[1].payload;
  assert.ok(event.content.includes(en) && event.content.includes(zh));
  assert.equal((event.content.match(/暂停\/继续更新/g) || []).length, 1);
  assert.equal(event.template, 'green');
  assert.ok(event.content.includes(`[英文](${en}) / [繁中](${zh})`));
});

test('可见功能卡合并同类栏目，保留新增、已确认移除和单一灰色时间', async () => {
  const u = 'https://four.meme/en/advanced';
  const initial = raw({ url: u, advancedBoardReady: true, headings: ['Hot'],
    navigation: ['4stock', 'advanced', 'contract', 'agentic'].map(path => ({ text: path, href: `/en/${path}` })) });
  const h = harness(u, initial);
  await h.monitor.poll();
  h.result([{ url: u, data: { ...initial, headings: ['Graduated', 'Trading Volume'] } }]);
  await h.monitor.poll();
  assert.equal(h.notices().length, 1);
  await h.monitor.poll();
  const { title, content, template, url, cardOpts } = h.notices()[1].payload;
  assert.equal(url, u);
  assert.equal(cardOpts.showDetailLink, false);
  assert.equal(template, 'orange');
  const card = JSON.parse(buildCardJson(title, content, template, cardOpts));
  const [heading, body, time] = card.body.elements;
  assert.equal(heading.text.content, `📍 [Advanced · 英文](${u})`);
  assert.equal(heading.text.text_size, 'heading');
  assert.match(body.content, /<font color="green">🟢 新增 2<\/font>\n栏目 · Graduated \/ Trading Volume/);
  assert.match(body.content, /<font color="red">🔴 移除 1 · 两次确认<\/font>\n栏目 · Hot/);
  assert.deepEqual([time.text.content, time.text.text_color], ['更新时间：1970/1/1 08:00:01.000', 'grey']);
  assert.equal(card.body.elements.length, 3);
});

test('筛选面板超时独立保留字段，栏目其他变化仍然入队', async () => {
  const u = 'https://four.meme/en/advanced';
  const columns = [{ label: 'Hot', controls: ['Filters'], filter: { labels: ['Market Cap(USD)'], controls: [], fields: [] } }];
  const data = raw({ url: u, captureVersion: 2, advancedBoardReady: true, headings: ['Hot'], columns,
    navigation: ['4stock', 'advanced', 'contract', 'agentic'].map(path => ({ text: path, href: `/en/${path}` })) });
  const h = harness(u, data);
  await h.monitor.poll();
  h.result([{ url: u, data: { ...data, headings: ['Hot', 'New layout'], filterUnverified: ['Hot'],
    columns: [{ label: 'Hot', controls: ['Filters'] }] } }]);
  await h.monitor.poll();
  await h.monitor.poll();
  assert.equal(h.notices().length, 2);
  assert.match(h.notices()[1].payload.content, /New layout/);
  assert.ok(h.store.state._frontendRendered.pages[u].signals.includes('筛选字段：Hot / Market Cap(USD)'));
  assert.deepEqual(h.monitor.summary().pages[u].filterUnverified, ['Hot']);
  h.result([{ url: u, data: { ...data, headings: ['Hot', 'New layout'],
    columns: [{ ...columns[0], filter: { ...columns[0].filter, labels: ['Liquidity'] } }] } }]);
  await h.monitor.poll();
  await h.monitor.poll();
  assert.equal(h.notices().length, 3);
  assert.match(h.notices()[2].payload.content, /Liquidity/);
});

test('活动基线静默建立，详情按实际语言路由跳转，公告保留列表地址', async () => {
  const target = 'https://four.meme/zh-TW/campaign';
  const detail = 'https://four.meme/zh-TW/presale/102364633';
  const page = ids => raw({ url: target, links: ids.map(id => ({ href: `/presale/${id}`, text: `已結束 Main Event ${id}` })) });
  const h = harness(target, page([1]));
  const monitor = createFrontendRenderMonitor({ store: h.store, client: h.client, urls: [], optionalUrls: [target] });
  await monitor.poll([target]);
  assert.equal(h.notices().length, 0);
  h.result([{ url: target, data: page([1, 102364633]) }]);
  await monitor.poll([target]);
  assert.equal(h.notices()[0].payload.url, detail);
  assert.match(h.notices()[0].payload.content, /\/zh-TW\/presale\/102364633/);
  const announcement = 'https://four.meme/en/announcement';
  assert.deepEqual(normalizeRenderedDom(raw({ url: announcement, articles: ['Four.meme Change 2026.11.19'] }), announcement).signalUrls, {});
});
test('渲染失败保留有效基线并打断删除确认，不污染静态快照', async () => {
  const h = harness(); await h.monitor.poll(); const original = h.store.state._frontendRendered.pages[url].hash;
  h.result([{ url, data: raw({ tabs: ['經典模式'] }) }]); await h.monitor.poll();
  h.result([{ url, error: 'timeout' }]); await h.monitor.poll();
  assert.equal(h.store.state._frontendRendered.pages[url].hash, original);
  h.result([{ url, data: raw({ tabs: ['經典模式'] }) }]); await h.monitor.poll();
  assert.equal(h.notices().length, 1); await h.monitor.poll(); assert.equal(h.notices().length, 2);
});
test('持续失败只告警一次，稳定30秒恢复一次', async () => {
  const h = harness(); await h.monitor.poll(); h.result([{ url, error: '503' }]); await h.monitor.poll();
  h.time(61001); await h.monitor.poll(); await h.monitor.poll(); assert.equal(h.notices().length, 2);
  h.result([{ url, data: raw() }]); h.time(62000); await h.monitor.poll(); assert.equal(h.notices().length, 2);
  h.time(92001); await h.monitor.poll(); await h.monitor.poll(); assert.equal(h.notices().length, 3);
});
test('落盘失败不确认基线和通知，下轮可恢复', async () => {
  const h = harness(); h.persistFailure(true); await assert.rejects(h.monitor.poll(), /disk fail/);
  assert.equal(h.store.state._frontendRendered, undefined); assert.equal(h.notices().length, 0);
  h.persistFailure(false); await h.monitor.poll(); assert.equal(h.notices().length, 1);
});
test('附属聊天开关显示波动不改变功能指纹，核心功能仍保留', () => {
  const a = normalizeRenderedDom(raw(), url);
  const b = normalizeRenderedDom(raw({ buttons: [...raw().buttons, '打開聊天', 'Open chat'] }), url);
  assert.equal(a.hash, b.hash);
  assert.notEqual(a.hash, normalizeRenderedDom(raw({ buttons: [...raw().buttons, '新增功能'] }), url).hash);
});
test('旧聊天控件基线成功核验后静默迁移，不发移除卡且失败时保留原值', async () => {
  const h = harness(); await h.monitor.poll();
  const old = h.store.state._frontendRendered.pages[url]; old.signals.push('按钮：打開聊天'); old.hash = 'legacy-chat';
  h.result([{ url, error: 'offline' }]); await h.monitor.poll();
  assert.equal(h.store.state._frontendRendered.pages[url].hash, 'legacy-chat');
  h.result([{ url, data: raw() }]); await h.monitor.poll();
  assert.equal(h.store.state._frontendRendered.pages[url].hash, normalizeRenderedDom(raw(), url).hash);
  assert.equal(h.notices().length, 1);
});
test('停机后的迟到结果不写状态、不入队', async () => {
  const h = harness(); let complete; h.client.scan = () => new Promise(resolve => { complete = resolve; });
  const work = h.monitor.poll(); h.monitor.close(); complete([{ url, data: raw() }]); await work;
  assert.equal(h.store.state._frontendRendered, undefined);
});
test('客户端整轮硬超时杀旧工作器，下一轮重建并隔离迟到IPC', async () => {
  const children = [];
  const client = createRenderClient({ timeoutMs: 15, forkFn: () => {
    const child = new EventEmitter(); child.send = msg => { child.message = msg; }; child.kill = () => { child.killed = true; };
    children.push(child); return child;
  } });
  await assert.rejects(client.scan([url]), /超过/); assert.equal(children[0].killed, true);
  const work = client.scan([url]);
  children[0].emit('message', { id: 1, results: ['bad'] });
  children[1].emit('message', { id: 2, results: [{ url, data: raw() }] });
  assert.equal((await work)[0].url, url); client.close();
});
test('整轮超时保留已收到页面，未完成目标显示失败', async () => {
  const h = harness(); h.client.scan = async () => { const e = Error('deadline'); e.results = [{ url, data: raw() }]; throw e; };
  await h.monitor.poll(); assert.equal(h.store.state._frontendRendered.health.completePages, 1);
});

const homeUrl = 'https://four.meme/en';
const home = (labels = []) => raw({ url: homeUrl, buttons: ['All Tokens'], homeReady: true,
  homeControls: ['All Tokens', ...labels],
  navigation: ['4stock','contract','advanced','agentic'].map(p => ({ text: p, href: '/en/' + p })) });

test('同页等待晚到控件，忽略行情，结构不稳按时放弃', async () => {
  let time = 0;
  const opts = { now: () => time, sleep: async ms => { time += ms; } };
  const normalize = value => normalizeRenderedDom(value, homeUrl);
  const result = await stableCapture(() => ({ ...home(time >= 1500 ? ['Search'] : []), mainText: 'Market ' + time }), normalize, opts);
  assert.ok(result.homeControls.includes('Search'));
  assert.equal(time, 2000);
  time = 0;
  await assert.rejects(stableCapture(() => home(time % 500 ? ['Filters'] : []), normalize, opts), /未稳定/);
  assert.equal(time, 3000);
  time = 0;
  await assert.rejects(stableCapture(() => ({ ...home(), homeReady: false }), normalize, { ...opts, readyMs: 600 }), /工具栏/);
});

test('首页从固定工具栏发现新功能，过滤分页、钱包、交易及动态卡片', () => {
  const { document } = parseHTML('<main><section role="toolbar"><button>Launchpad</button><button>Page 2</button><button>下一頁</button><button>第 1 頁</button><button>Connect Wallet</button><button>Buy</button><button>1.5 BNB</button></section><article><header><button>Dynamic Token</button></header></article></main>');
  const sample = vm.runInNewContext('(' + collectRenderedDom.toString() + ')()', { document, location: { href: homeUrl } });
  const data = normalizeRenderedDom({ ...sample, navigation: home().navigation }, homeUrl);
  assert.deepEqual(data.signals.filter(x => x.startsWith('页面控件：')), ['页面控件：Launchpad']);
});

test('布局与筛选双向防抖，真实增删独立确认，忽略搜索大小写差异', async () => {
  const h = harness(homeUrl, home(['Filters', 'Search','Normal Token']));
  await h.monitor.poll();
  const scan = async (time, labels) => {
    h.time(time); h.result([{ url: homeUrl, data: home(['SEARCH', 'Open Four', ...labels]) }]);
    await h.monitor.poll();
  };
  await scan(10000, ['Grid layout']);
  assert.match(h.notices()[1].payload.content, /新增 1[\s\S]*Open Four/);
  await scan(50000, []);
  assert.match(h.notices()[2].payload.content, /移除 1[\s\S]*Normal Token/);
  await scan(90000, ['Filters', 'Grid layout']);
  await scan(160000, ['Filters']);
  assert.equal(h.notices().length, 3);
  await scan(170000, ['List layout']);
  await scan(230000, ['List layout']);
  await scan(290000, ['List layout']);
  assert.equal(h.notices().length, 4);
  assert.match(h.notices()[3].payload.content, /List layout[\s\S]*Filters/);
  assert.doesNotMatch(h.notices()[3].payload.content, /SEARCH|Search/);
});

test('新入口独立复核，静态同名新路由、接口或文案加速，过期证据及单独资源变化无效', async () => {
  const base = { pageRoutes: [], apiEndpoints: [], i18nHash: 'old', i18nStrings: {} };
  for (const [patch, fast, age] of [
    [{ pageRoutes: ['/en/launchpad'] }, true, 0],
    [{ apiEndpoints: ['/api/launchpad/list'] }, true, 0],
    [{ i18nHash: 'new', i18nStrings: { entry: 'Launchpad' } }, true, 0],
    [{ pageRoutes: ['/en/launchpad'] }, false, 181000],
    [{ assetContentHash: 'new' }, false, 0],
    [{ pageRoutes: ['/en/launchpad-pro'] }, false, 0],
  ]) {
    const h = harness(homeUrl, home());
    await h.monitor.poll();
    const evidence = renderEvidence(base, { ...base, ...patch }, 1000);
    const monitor = createFrontendRenderMonitor({ store: h.store, client: h.client, urls: [homeUrl], now: () => 1000 + age, evidenceFor: () => evidence });
    h.result([{ url: homeUrl, data: home(['Launchpad']) }]);
    await monitor.poll();
    assert.equal(h.notices().length, fast ? 2 : 1);
    assert.equal(!!h.store.state._frontendRendered.pages[homeUrl].needsConfirmation, !fast);
    await monitor.poll(); await monitor.poll();
    assert.equal(h.notices().length, 2);
    assert.match(h.notices()[1].payload.content, /Launchpad/);
  }
});

test('工作器异常携带退出信号、加载阶段及内存，后续仍可重建', async () => {
  const child = new EventEmitter();
  child.send = message => { child.message = message; };
  child.kill = () => {};
  const client = createRenderClient({ forkFn: () => child });
  const work = client.scan([homeUrl]);
  child.emit('message', { id: 1, type: 'progress', url: homeUrl, phase: 'details', rss: 10485760, heapUsed: 2097152 });
  child.emit('exit', null, 'SIGABRT');
  await assert.rejects(work, /SIGABRT.*details rss=10MB heap=2MB/);
  client.close();
});

test('仅首次补齐已实测构建的搜索，新增业务照常推送，后续搜索移除静默', async () => {
  const h = harness(homeUrl, { ...home(), captureVersion: 2 });
  await h.monitor.poll();
  await h.store.transaction(() => {
    h.store.state._frontendRenderSchedule = { pages: { [homeUrl]: { fingerprint: '8069733ea7e04500' } } };
  });
  const scan = async (time, labels) => {
    h.time(time); h.result([{ url: homeUrl, data: { ...home(labels), captureVersion: 2, stableCapture: true } }]);
    await h.monitor.poll();
  };
  await scan(10000, ['Search', 'Open Four']);
  assert.equal(h.notices().length, 2);
  assert.match(h.notices()[1].payload.content, /Open Four/);
  assert.doesNotMatch(h.notices()[1].payload.content, /Search/);
  assert.ok(h.store.state._frontendRendered.pages[homeUrl].signals.includes('页面控件：Search'));
  for (const time of [20000, 80000, 140000]) await scan(time, ['Open Four']);
  assert.equal(h.notices().length, 2);
  assert.ok(!h.store.state._frontendRendered.pages[homeUrl].signals.includes('页面控件：Search'));
});

test('首页同轮移除搜索和新增功能只发绿色新增卡，保留名称含 Search 的新入口', async () => {
  const h = harness(homeUrl, home(['搜索']));
  await h.monitor.poll();
  for (const at of [10000, 70000, 130000]) {
    h.time(at);
    const data = home(at === 130000 ? ['Open Four'] : []);
    data.toolbarControls = at >= 70000 ? ['Advanced Search'] : [];
    h.result([{ url: homeUrl, data }]);
    await h.monitor.poll();
  }
  assert.equal(h.notices().length, 2);
  const card = h.notices()[1].payload;
  assert.equal(card.template, 'green');
  assert.match(card.content, /新增 2/);
  assert.match(card.content, /Open Four/);
  assert.match(card.content, /Advanced Search/);
  assert.doesNotMatch(card.content, /搜索|移除/);
  assert.deepEqual(h.store.state.keep, { history: [1, 2], dedupe: ['old'] });
});

test('候选新入口失败后重新计数，跨重启复查，不重复推送', async () => {
  const h = harness(homeUrl, home());
  await h.monitor.poll();
  const sample = [{ url: homeUrl, data: home(['Agent Treasury']) }];
  h.result(sample); await h.monitor.poll();
  h.result([{ url: homeUrl, error: 'offline' }]); await h.monitor.poll();
  h.result(sample); await h.monitor.poll();
  assert.equal(h.notices().length, 1);
  const monitor = createFrontendRenderMonitor({ store: h.store, client: h.client, urls: [homeUrl] });
  await monitor.poll(); await monitor.poll();
  assert.equal(h.notices().length, 2);
  assert.match(h.notices()[1].payload.content, /Agent Treasury/);
});

test('慢采样至少比较三次，耗时和控件变化分别处理', async () => {
  let time = 0, rounds = 0;
  const opts = { now: () => time, sleep: async ms => { time += ms; } };
  await stableCapture(() => { time += 1500; rounds++; return home(); }, s => normalizeRenderedDom(s, homeUrl), opts);
  assert.equal(rounds, 3);
  await assert.rejects(stableCapture(() => {
    time += 1500; rounds++;
    return home(rounds % 2 ? ['Filters'] : []);
  }, s => normalizeRenderedDom(s, homeUrl), opts), /未稳定/);
});

test('活动页拒绝只有状态的占位快照，同一活动补齐标题不刷屏，新 ID 和真实改名保留', async () => {
  const u = 'https://four.meme/en/campaign';
  const page = (title, more = []) => raw({ url: u, buttons: ['Credits', 'Project List'],
    links: [{ href: '/competition/123', text: title }, ...more] });
  assert.throws(() => normalizeRenderedDom(page('ENDED'), u), /活动标题未就绪/);
  assert.throws(() => normalizeRenderedDom(page('已結束'), u), /活动标题未就绪/);
  const h = harness(u, page('LIVE Title', [{ href: '/presale/456', text: 'New Presale' }]));
  await h.store.transaction(() => {
    h.store.state._frontendRendered = { pages: { [u]: { kind: 'campaign', url: u, hash: 'prior', signals: ['活动：· /competition/123'] } } };
  });
  await h.monitor.poll();
  assert.equal(h.notices().length, 1);
  assert.match(h.notices()[0].payload.content, /新增 1[\s\S]*New Presale/);
  assert.doesNotMatch(h.notices()[0].payload.content, /Title|Credits/);
  h.result([{ url: u, data: page('ENDED') }]);
  await h.monitor.poll();
  assert.equal(h.notices().length, 1);
  h.result([{ url: u, data: page('ENDED Changed', [{ href: '/presale/456', text: 'New Presale' }]) }]);
  await h.monitor.poll(); await h.monitor.poll();
  assert.equal(h.notices().length, 2);
  assert.match(h.notices()[1].payload.content, /Changed[\s\S]*Title/);
  assert.match(h.notices()[1].payload.content, /已结束[\s\S]*进行中/);
});

test('桌面排行榜提取真实选项，不携带币名，模板页忽略实时计数与分页', () => {
  const u = 'https://four.meme/en/ranking';
  const { document } = parseHTML('<main><section class="border-b h-16"><button>24H Trading Volume</button></section><div class="relative"><button>All Token</button></div><div class="inline-block relative"><button>Banana For Scale</button></div><a href="/en/token/0x' + 'a'.repeat(40) + '">x</a></main>');
  const sample = vm.runInNewContext('(' + collectRenderedDom.toString() + ')()', { document, location: { href: u } });
  const data = normalizeRenderedDom(sample, u);
  assert.deepEqual(data.signals, ['功能：24H Trading Volume', '功能：All Token']);
  assert.ok(data.exampleToken.endsWith('a'.repeat(40)));
  const detail = 'https://four.meme/en/contract/42';
  const page = (n, rate) => normalizeRenderedDom({ mainText: '4Gacha', listControls: ['Create with 4Gacha', 'Page ' + n], labels: [String(n), 'Redeem at ' + rate + '%'] }, detail);
  assert.equal(page(166, 97).hash, page(170, 97).hash);
  assert.notEqual(page(166, 97).hash, page(166, 98).hash);
  assert.throws(() => normalizeRenderedDom({ mainText: 'loading' }, u), /未就绪/);
});

test('提交合约公开表单保留 Wallet 和 ERC 标准，活动页识别英文代号', () => {
  const upload = 'https://four.meme/en/contract/create';
  const form = raw({ url: upload, detailFields: [{ name: 'code', type: 'file' }], buttons: ['Wallet', 'ERC1155'] });
  const data = normalizeRenderedDom(form, upload);
  assert.ok(data.signals.includes('按钮：Wallet'));
  assert.ok(data.signals.includes('按钮：ERC1155'));
  assert.ok(data.signals.includes('表单字段：code file'));
  assert.throws(() => normalizeRenderedDom({ ...form, detailFields: [] }, upload), /未就绪/);
  const campaign = 'https://four.meme/en/campaign';
  const events = normalizeRenderedDom(raw({ url: campaign, links: [{ href: '/competition/UPTOP', text: 'LIVE Trading Sprint' }] }), campaign);
  assert.ok(Object.values(events.signalUrls).includes('https://four.meme/en/competition/UPTOP'));
});

test('模板真实修改经二次核验合为一张前后对照卡，丢失响应不覆盖基线，重复不再推送', async () => {
  const target = 'https://four.meme/en/contract';
  const page = description => raw({ url: target, captureVersion: 2, links: [{ href: '/en/contract/42', title: 'Demo', description }] });
  const h = harness(target, page('Old rule'));
  const m = createFrontendRenderMonitor({ store: h.store, client: h.client, urls: [], optionalUrls: [target] });
  await m.poll([target]);
  const submit = async data => { h.result([{ url: target, data }]); await m.poll([target]); };
  await submit(page('New rule <at> [click](bad)'));
  await submit({ ...page(''), links: [] });
  assert.ok(h.store.state._frontendRendered.pages[target].lastError);
  await submit(page('New rule <at> [click](bad)'));
  assert.equal(h.notices().length, 0);
  await submit(page('New rule <at> [click](bad)'));
  await submit(page('New rule <at> [click](bad)'));
  assert.equal(h.notices().length, 1);
  const { title, content, url: link, template, cardOpts } = h.notices()[0].payload;
  assert.equal(link, target + '/42');
  assert.match(content, /修改 1[\s\S]*New rule[\s\S]*Old rule/);
  assert.doesNotMatch(content, /<at>|\[click\]|新增|移除/);
  assert.ok(JSON.parse(buildCardJson(title, content, template, cardOpts)).body.elements.length >= 3);
  await h.store.drain();
  assert.equal(h.notices().length, 0);
});

test('公开页连续失败单独告警，持久恢复只通知一次', async () => {
  const u = 'https://four.meme/en/announcement', page = raw({ url: u, articles: ['Notice'] });
  const h = harness(u, page);
  let time = 100;
  const m = createFrontendRenderMonitor({ store: h.store, client: h.client, urls: [], optionalUrls: [u], now: () => time });
  await m.poll([u]); h.result([{ url: u, error: 'HTTP 503' }]);
  await m.poll([u]); time += 61000; await m.poll([u]); await m.poll([u]);
  assert.equal(h.notices().length, 1);
  assert.equal(m.summary().optionalFailed, 1);
  h.result([{ url: u, data: page }]); await m.poll([u]); time += 31000; await m.poll([u]); await m.poll([u]);
  assert.equal(h.notices().length, 2);
  assert.match(h.notices()[1].payload.title, /恢复/);
});

test('开放表单异步列表空窗保留模板，新增模板独立推送', async () => {
  const page = templates => raw({ openMode: { ...raw(), selectedTab: 'Open Mode', templates } });
  const first = ['TapeFour', 'Buy rigs'];
  const h = harness(url, page([first]));
  await h.monitor.poll();
  h.result([{ url, data: page([]) }]); await h.monitor.poll(); await h.monitor.poll();
  assert.equal(h.notices().length, 1);
  h.result([{ url, data: page([first, ['New Mode', 'Agent Wallet']]) }]); await h.monitor.poll();
  assert.match(h.notices()[1].payload.content, /New Mode/);
});

test('代币页分阶段出现交易和气泡图，仍须连续三次一致，持续抖动拒绝覆盖', async () => {
  let time = 0, stable = 0;
  const options = { now: () => time, sleep: ms => { time += ms; }, settleMs: 7000 };
  const result = await stableCapture(() => {
    if (time >= 3500) stable++;
    return { hash: time < 3500 ? String(time) : 'trade+chart' };
  }, s => s, options);
  assert.equal(result.hash, 'trade+chart');
  assert.equal(stable, 3);
  time = 0;
  await assert.rejects(stableCapture(() => ({ hash: String(time) }), s => s, options), /未稳定/);
});

test('独立渲染节点只处理匿名 Advanced，拒绝错版结果，断开冷却后可恢复', async () => {
  const u = 'https://four.meme/en/advanced';
  let now = 2000, proc;
  const node = advancedNode('render-host', { now: () => now, spawnFn: () => {
    proc = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), kill() {} });
    return proc;
  } });
  assert.throws(() => advancedNode('-flag'));
  await assert.rejects(node.scan([homeUrl]), /无效/);
  const first = node.scan([u]);
  proc.stdout.write(JSON.stringify({ protocol: 1, id: 10, result: { url: u, data: {} } }) + '\n');
  await assert.rejects(first, /中断/); assert.equal(node.ready(), false);
  now += 120001; assert.equal(node.ready(), true);
  const second = node.scan([u]);
  proc.stdout.write(JSON.stringify({ protocol: 1, id: 2, result: { url: u, data: {}, observedAt: 999999 } }) + '\n');
  assert.equal((await second)[0].observedAt, now);
  const third = node.scan([u]); proc.emit('exit');
  await assert.rejects(third, /中断/); node.close();
});

test('Advanced 在同一次完整采样核验筛选，并优先补齐上轮未完成栏目', async () => {
  const html = '<nav>' + '<a href="/en">Nav</a>'.repeat(4) + '</nav><main><input>' +
    [0, 1, 2, 3, 4].map(i => '<section class="panel"><header><h2>Column ' + i +
      '</h2><button aria-controls="p' + i + '" aria-expanded="false">Filters</button></header><div>Tokens</div></section>' +
      '<div id="p' + i + '"><label>Field ' + i + '</label></div>').join('') + '</main>';
  const { document, window } = parseHTML('<html><body>' + html + '</body></html>');
  const opened = [];
  for (const [i, control] of [...document.querySelectorAll('button')].entries()) {
    control.onclick = () => {
      const open = control.getAttribute('aria-expanded') !== 'true';
      control.setAttribute('aria-expanded', String(open));
      if (open) opened.push(i);
    };
  }
  const result = await vm.runInNewContext('(' + collectRenderedDom.toString() + ')(options)', {
    document, MutationObserver: window.MutationObserver, location: { href: 'https://four.meme/en/advanced' },
    options: { layer: 'advanced-filters', firstFilter: 3, timeoutMs: 10000, panelSelector: '.panel' },
    setTimeout, clearTimeout, setInterval, clearInterval,
  });
  assert.deepEqual(opened, [3, 4, 0, 1, 2]);
  assert.equal(result.filterDurations.length, 5);
  assert.ok(result.columns.every((c, i) => c.filter.labels[0] === 'Field ' + i));
});
