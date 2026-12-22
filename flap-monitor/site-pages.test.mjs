import test from 'node:test';
import assert from 'node:assert/strict';
import {
  siteUrl,
  siteView,
  siteChanges,
  mapLinks,
  discoverLinks,
  createSitePages,
  fetchPublicPage,
} from './site-pages.mjs';
import { createPageDelivery } from './page-delivery.mjs';
import { pageCards } from './page-elements.mjs';
import { parseHTML } from 'linkedom';
const url = siteUrl('/locker/new');
const wrap = (s, js = 'a') =>
  '<html><head><title>锁仓</title><script src="/_next/static/chunks/' +
  js +
  '.js?dpl=1"></script></head><body><main>' +
  s +
  '</main></body></html>';
const sample = (s) => siteView(wrap(s), url);
const token = '0x' + '1'.repeat(40);

test('仅发现同域公开入口，禁用项目、外站、动作路径和访问凭证不进入采集', () => {
  for (const v of [
    'https://flap.sh.example/',
    '//flap.sh/',
    'https://x@flap.sh/',
    '/profile/me',
    '/logout',
    '/apps/agent-bonding-curve',
    '/robinhood/CAstore',
    '/robinhood/CAStore/submit',
    '/auth/login',
    '/api/order',
    '/download/a',
    '/_next/a.js',
    '/account',
    '/wallet',
    '/bnb/' + token,
  ]) {
    assert.equal(siteUrl(v), undefined, v);
  }
  assert.equal(siteUrl('/event/new?access_token=xxx#foo'), 'https://flap.sh/event/new?lang=zh');
  assert.equal(siteUrl('/bnb/board', 'en'), 'https://flap.sh/board?lang=en');
  const d = parseHTML(
    wrap(
      '<a href="/new">新页面</a><a href="/bnb/' +
        token +
        '">交易</a><a href="/bnb/' +
        token +
        '/taxinfo">详情</a>',
    ),
  ).document;
  assert.equal(discoverLinks(d, url).details.length, 0);
  assert.deepEqual(discoverLinks(d, siteUrl('/board')).links, ['/new']);
  assert.equal(discoverLinks(d, siteUrl('/board')).details.length, 2);
});
test('地图解析、文案、属性、隐藏、数字、素材和顺序变化', () => {
  assert.throws(() => mapLinks('<urlset>'));
  assert.deepEqual(mapLinks('<urlset><loc>https://flap.sh/locker/new?lang=zh</loc></urlset>'), [url]);
  const page = (n) =>
    sample(
      '<section hidden>新入口' +
        n +
        '</section><h2>规则</h2><button>甲</button><button>乙</button><input type="number" min="' +
        n +
        '" value="' +
        n +
        '"><p>手续费 ' +
        n +
        '%</p><img src="/tip' +
        n +
        '.svg" alt="说明">',
    );
  const changes = siteChanges(page(1).rows, page(2).rows);
  assert.ok(changes.some((x) => x.tier === 'P0'));
  assert.ok(changes.some((x) => x.tier === 'signal'));
  for (const key of ['默认值', 'min', '图片']) assert.ok(changes.some((x) => x.location.includes(key)));
  assert.equal(
    siteChanges(
      sample('<button>甲</button><button>乙</button>').rows,
      sample('<button>乙</button><button>甲</button>').rows,
    )[0].action,
    '调整',
  );
  assert.throws(() => siteView('<html><body>加载中</body></html>', url));
  assert.throws(() => siteView('<html><title>403</title><body>错误</body></html>', url));
});
test('行情列表不产生代币、报价噪声，行情入口仍能发现', () => {
  const row = (n) =>
    siteView(
      wrap(
        '<button>排行榜</button><div><a class="absolute" href="/bnb/' +
          token +
          '"></a><span>' +
          n +
          '币</span><p>$' +
          n +
          '</p></div>',
      ),
      siteUrl('/board'),
    );
  assert.deepEqual(row(1).rows, row(2).rows);
  assert.ok(row(1).rows.some((x) => x[1] === '排行榜'));
});
test('语言包未知短词、移除、脚本、非预设开关和样式均可单独成卡', () => {
  for (const meta of [
    { i18nDiffs: [{ type: 'added', key: 'new.action', value: '抽卡' }] },
    { i18nDiffs: [{ type: 'removed', key: 'items.join', value: '参加' }] },
    { assetStats: { jsTextDiffs: [{ type: 'added', text: '神秘入口' }] } },
    { assetStats: { configDiffs: [{ field: 'allowMystery', oldVal: 'false', newVal: 'true' }] } },
    { assetStats: { uiStyleDiffs: [{ type: 'added', label: '字号', contextLabel: '规则' }] } },
  ]) {
    const cards = pageCards(
      [{ url, changes: [], meta: { elements: [], pageName: '锁仓', ...meta } }],
      '测试',
    );
    assert.equal(cards.length, 1);
    assert.equal(cards[0].template, 'purple');
    assert.doesNotMatch(cards[0].content, /\*\*/);
  }
});
test('条件请求只沿用有效上次样本，不跟随外部或动作重定向', async () => {
  const options = [];
  const cached = await fetchPublicPage(url, { etag: 'abc' }, undefined, async (_, opts) => {
    options.push(opts);
    return new Response(null, { status: 304 });
  });
  assert.ok(cached.cached);
  assert.equal(options[0].headers['If-None-Match'], 'abc');
  for (const location of ['https://example.org/', '/logout', '/board'])
    await assert.rejects(
      fetchPublicPage(
        url,
        null,
        undefined,
        async () => new Response(null, { status: 302, headers: { location } }),
      ),
      /跳转/,
    );
  await assert.rejects(
    fetchPublicPage(url, null, undefined, async () => new Response('bad', { status: 503 })),
    /503/,
  );
});
function setup(snapshot = {}, handler = () => {}, save = () => {}) {
  let time = 1000;
  const sent = [],
    delivery = createPageDelivery({
      snapshot,
      saveViews: save,
      saveQueue() {},
      deliver: async (payload) => {
        sent.push(payload);
        return 'sent';
      },
      onError: () => {},
    });
  const service = createSitePages({
    snapshot,
    delivery,
    now: () => time,
    read: async (u) =>
      u.endsWith('.xml')
        ? { html: '<urlset><loc>https://flap.sh/board?lang=zh</loc></urlset>' }
        : handler(u) || { html: wrap('<h1>首页</h1>') },
    write() {},
  });
  return {
    service,
    sent,
    snapshot,
    async round() {
      for (let n = 0; n < 200; n++) {
        const task = service.pump();
        if (!task) break;
        await task;
      }
      await delivery.stop();
      time += 310000;
    },
  };
}
test('首次建档静默，故障不污染基线，恢复发送前后值，断线重启不重报', async () => {
  let label = '旧',
    fail = false;
  const f = (u) => {
    if (u === url && fail) throw Error('网络异常');
    return { html: wrap('<p>' + (u === url ? label : '普通') + '规则</p>') };
  };
  const a = setup({}, f);
  await a.round();
  assert.equal(a.sent.length, 0);
  fail = true;
  label = '新';
  await a.round();
  await a.round();
  await a.round();
  assert.equal(a.sent.length, 1);
  assert.equal(a.sent[0].kind, 'health');
  fail = false;
  await a.round();
  assert.equal(a.sent.length, 3);
  assert.match(a.sent[2].card.content, /旧规则 → 新规则/);
  assert.match(a.sent[2].card.content, /新建锁仓/);
  assert.equal(a.sent[2].card.url, url);
  const b = setup(structuredClone(a.snapshot), f);
  await b.round();
  assert.equal(b.sent.length, 0);
});
test('扩展页面写盘失败后重试，资源共用脚本跨页去重', async () => {
  let id = 'a',
    fail = false;
  const a = setup(
    {},
    () => ({ html: wrap('<p>说明</p>', id) }),
    () => {
      if (fail) throw Error('disk');
    },
  );
  await a.round();
  id = 'b';
  fail = true;
  await a.round();
  assert.equal(a.sent.length, 0);
  fail = false;
  await a.round();
  assert.equal(a.sent.length, 1);
  assert.match(a.sent[0].card.content, /脚本差异/);
  await a.round();
  assert.equal(a.sent.length, 1);
});
test('两路并发限制与停机拒绝迟到结果', async () => {
  let done;
  const gate = new Promise((r) => (done = r));
  const a = setup({}, async () => {
    await gate;
    return { html: wrap('<p>测试</p>') };
  });
  await a.service.pump();
  const one = a.service.pump(),
    two = a.service.pump();
  assert.equal(a.service.pump(), undefined);
  const stopped = a.service.stop();
  done();
  await Promise.all([stopped, one, two]);
  assert.equal(Object.keys(a.snapshot.sitePages).length, 1);
});

test('嵌套活动标题改动不重复计算图片、旧链接及兄弟入口', () => {
  const event = (text) =>
    sample(
      '<h1>活动</h1><a href="/event/pool" aria-label="打开活动: ' +
        text +
        '"><img src="/pool.png"><h2>' +
        text +
        '</h2></a><a href="/event/other">其他活动</a>',
    );
  const changes = siteChanges(event('奖励 100 USDC').rows, event('奖励 120 USDC').rows);
  assert.equal(changes.length, 1);
  assert.match(changes[0].to, /120 USDC/);
});
test('税费页空壳只建资源基线，浏览器补充后才比较操作', async () => {
  const base = 'https://flap.sh/bnb/' + token + '/taxinfo?lang=zh';
  const a = setup({}, (u) => ({
    html:
      u === siteUrl('/board')
        ? wrap('<p>排行</p><a href="' + base + '">详情</a>')
        : u === base
          ? wrap('', 'app/coin/taxinfo/page-abc')
          : wrap('<p>正文</p>'),
  }));
  await a.round();
  assert.equal(a.service.nextRender(), base);
  for (const text of ['领取', '领取', '一键领取']) {
    a.service.rendered({ url: base, rows: [['文案', text, false, '税费详情']] });
  }
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(a.sent.length, 1);
  assert.match(a.sent[0].card.content, /领取 → 一键领取/);
});

test('税费详情按链仅匹配官网使用的指定只读地址，拒绝占位错误', async () => {
  const { taxEvidence, readOnlyEndpoint } = await import('./public-ui-worker.mjs');
  assert.ok(readOnlyEndpoint('base', new URL('https://mainnet.base.org/')));
  assert.ok(!readOnlyEndpoint('bnb', new URL('https://mainnet.base.org/')));
  assert.ok(!readOnlyEndpoint('base', new URL('https://mainnet.base.org/write')));
  assert.ok(!taxEvidence('未找到代幣 該代幣不存在於 BASE。'));
  assert.ok(!taxEvidence('税收金库信息 加载失败'));
  assert.ok(taxEvidence('稅收金庫信息 買入稅率: 1%'));
});

const taxUrl = 'https://flap.sh/robinhood/' + token + '/taxinfo?lang=zh';
const asRows = (...labels) => labels.map((s) => ['文案', s, false, '税费详情 · 浏览器实测']);
const shell = asRows('稅收金庫信息', '通过FAC');
const template = [
  ...shell,
  ...asRows('分红模式', '系统将随机在 1–6 小时内分配', '分红 Token', 'BASKET 是这个 Vault 的分红凭证'),
  ...asRows(...Array.from({ length: 18 }, (_, i) => '金库字段' + i)),
];
const ready = [
  ...shell,
  ...asRows('分红模式', '每笔收益将立即分配', '分红 Token', 'IB-FA', 'IB-FA 是这个 Vault 的分红凭证'),
  ...template.slice(6),
];
const renderSetup = (rendered) => setup({ sitePages: { [taxUrl]: { render: true, rendered } } });

test('Robinhood 等待链上数据，标题、默认钻石手和代币符号占位均不提前返回', async () => {
  const { stableTaxRows, taxEvidence } = await import('./public-ui-worker.mjs');
  const prefix = '稅收金庫信息 查看工厂 分红模式 分红 Token ';
  assert.ok(!taxEvidence('稅收金庫信息 通过FAC 查看工厂', shell));
  assert.ok(!taxEvidence(prefix + 'address(0)', template));
  assert.ok(!taxEvidence(prefix + 'BASKET 0x49Fc...d718 RWA -', ready));
  assert.ok(taxEvidence('稅收金庫信息 此鏈暫不提供詳細稅收分配及分紅信息。'));
  const text = prefix + 'IB-FA 0x49Fc...d718';
  let clock = 0;
  const pause = (ms) => { clock += ms; };
  const read = () => clock < 2000
    ? { text: prefix + 'address(0)', rows: template }
    : { text, rows: clock < 2700 ? ready.slice(0, 10) : ready };
  assert.deepEqual(await stableTaxRows(read, () => clock, pause), ready);
  assert.ok(clock >= 3900);
  await assert.rejects(stableTaxRows(() => ({ text: '稅收金庫信息', rows: shell }), () => clock, pause), /稳定正文/);
});

test('2 ↔ 24 项无效快照不推送，重启后静默补齐 25 项，真实分红规则变动只推送一次', async () => {
  for (const legacy of [shell, template, ready]) {
    const a = renderSetup(legacy);
    for (const rows of [shell, template, shell, template, undefined]) a.service.rendered({ url: taxUrl, rows });
    assert.deepEqual(a.snapshot.sitePages[taxUrl].rendered, legacy);
    a.service.rendered({ url: taxUrl, rows: ready });
    assert.deepEqual(a.snapshot.sitePages[taxUrl].rendered, ready);
    assert.equal(a.service.status().renderFailed, 0);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(a.sent.length, 0);
    const b = setup(structuredClone(a.snapshot));
    const updated = structuredClone(ready);
    updated[3][1] = '每小时分配收益';
    for (const rows of [template, ready, updated, updated]) b.service.rendered({ url: taxUrl, rows });
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(b.sent.length, 1);
    assert.match(b.sent[0].card.content, /每笔收益将立即分配 → 每小时分配收益/);
  }
});

test('大幅删减必须连续两次有效且一致，失败与恢复会清除上次待复核状态', async () => {
  const a = renderSetup(ready);
  const smaller = asRows('稅收金庫信息', '稅率: 3%', '分紅 100%');
  const render = (rows) => a.service.rendered({ url: taxUrl, rows });
  for (const rows of [smaller, undefined, smaller, ready, smaller]) render(rows);
  assert.deepEqual(a.snapshot.sitePages[taxUrl].rendered, ready);
  render(smaller);
  render(smaller);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(a.sent.length, 1);
  assert.deepEqual(a.snapshot.sitePages[taxUrl].rendered, smaller);
});
