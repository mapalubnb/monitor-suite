import test from 'node:test';
import assert from 'node:assert/strict';
import { compareVaultConfigs, compareViews, pageCards, partialPage } from './page-elements.mjs';
import { createPageDelivery } from './page-delivery.mjs';

process.env.FLAP_MONITOR_TEST = '1';
const { __testables: m } = await import('./monitor.mjs');
const store = 'https://flap.sh/bnb/CAstore?lang=zh';
const launch = 'https://flap.sh/launch?chain=bnb&lang=zh';
const create = 'https://flap.sh/create?chain=bnb&lang=zh';
const now = '2026/12/21 18:44:00';
function sample(body, url = launch) {
  return m.extractPageFeatures('<html><body>' + body + '</body></html>', { url });
}
function note(before, after, url = launch) {
  const features = sample(after, url);
  return { url, ...m.diffFeatures(sample(before, url), features), snapshotUpdate: { key: url, features } };
}
function stage(...notes) {
  const records = [],
    updates = [];
  m.stagePageNotifications(notes, records, updates, {}, now);
  return { records, updates };
}
const vault = (name) => '<div data-ca-vault-card="true"><h3>' + name + '</h3><p>模板介绍</p></div>';
const agent =
  '<a data-ca-agent-id-card="true" href="/launch?chain=bnb&amp;agentId=babt&amp;lang=zh"><h3>Agent ID 专属模式</h3><p>仅持有者可交易</p></a>';
const form =
  '<h2>代幣設置</h2><label>買入稅率</label><input type="text" inputMode="numeric" value="1%"><span role="slider" aria-valuemin="0" aria-valuemax="10"></span>';

test('首次迁移只补齐页面基线，Next.js 正文可读，普通隐藏面板不参与比较', () => {
  const next = sample('<div hidden id="S:1">' + form + '</div><div hidden><input id="secret"></div>');
  const old = { ...next, pageView: undefined };
  assert.equal(m.shouldRefreshDerivedFeatureBaseline(old, next), true);
  assert.equal(m.shouldRefreshDerivedFeatureBaseline(next, next), false);
  assert.deepEqual(m.diffFeatures(old, next).changes, []);
  assert.equal(next.pageView.controls, 2);
  assert.ok(!JSON.stringify(next.pageView).includes('secret'));
});

test('旧快照缺少图片和标题时两个通道均静默迁移，之后首次新增也推送', () => {
  const next = sample(form);
  const { supplement, ...legacy } = next.pageView;
  assert.equal(supplement, true);
  assert.equal(legacy.items.some((x) => x.supplement), false);
  const old = { ...next, pageView: legacy };
  assert.equal(m.shouldRefreshDerivedFeatureBaseline(old, next), true);
  assert.equal(m.shouldRefreshDerivedFeatureBaseline(next, next), false);
  const snapshot = { pages: { launch: old } };
  const calls = [];
  const delivery = {
    publishViews(records, views) {
      calls.push(records.length);
      snapshot.pageViews = views;
    },
    wake() {},
  };
  for (const features of [next, next, sample(form + '<img alt="模式" src="/mode.png">')]) {
    createPageRound({ snapshot, delivery, write: () => {} })({
      url: launch, key: 'launch', features, requestedAt: 1, observedAt: 2,
    });
  }
  assert.deepEqual(calls, [0, 1]);
});

test('创建页与模板页缺正文不能覆盖基线，恢复不重复提醒', () => {
  for (const [url, full] of [
    [launch, form],
    [create, form],
    [store, vault('巴菲特金庫')],
  ]) {
    const good = sample(full, url);
    const stub = '金库 Create Token'.repeat(400);
    assert.throws(() => m.assertValidFlapPage(url, stub, sample(stub, url), good), /缺失或大幅减少/);
    assert.equal(partialPage(good.pageView), '');
    assert.deepEqual(compareViews(good.pageView, sample(full, url).pageView), []);
  }
  assert.match(partialPage(sample(form).pageView, sample(form.repeat(5)).pageView), /保留/);
});

test('精选第 5 位 Agent ID 替换第 16 位巴菲特，目录不变，没有下线或重复告警', () => {
  const common = Array.from({ length: 15 }, (_, i) => vault('金库' + i));
  const old = sample(common.join('') + vault('巴菲特金庫'), store);
  common.splice(4, 0, agent);
  const next = sample(common.join(''), store);
  next.caStoreVaults = old.caStoreVaults;
  const n = { url: store, ...m.diffFeatures(old, next), snapshotUpdate: { key: store, features: next } };
  const { records, updates } = stage(n);
  assert.equal(records.length, 1);
  assert.equal(updates[0].features, next);
  const { content, title } = records[0].card;
  assert.match(title, /机制模板 · 新增 Agent ID/);
  assert.match(content, /第 5 位 › Agent ID 专属模式\n无此入口 → 新增入口/);
  assert.ok(content.includes('https://flap.sh/launch?chain=bnb&agentId=babt&lang=zh'));
  assert.match(content, /第 16 位 › 巴菲特金庫\n精选展示 → 移出精选/);
  assert.doesNotMatch(content, /下线|停用|未覆盖|\*\*/);
  assert.equal(m.applyBusinessPriorityTitle(records[0].card).title, title);
});

test('单纯排序、行情、余额、倒计时、动态排名、构建样式和邮件保护参数不推送', () => {
  const noise = (n) =>
    '<p>余额 ' +
    n +
    ' BNB</p><p>当前价格 ' +
    n +
    '</p><p>倒计时 ' +
    n +
    ' 秒</p><p>第 ' +
    n +
    ' 名</p><a href="/cdn-cgi/l/email-protection#' +
    n +
    '">联系</a><span class="t' +
    n +
    '">费用</span>';
  const n = note(vault('甲') + vault('乙') + noise(1), vault('乙') + vault('甲') + noise(2), store);
  const { records, updates } = stage(n);
  assert.deepEqual(records, []);
  assert.equal(updates.length, 1);
});

test('税率文本框和滑块合并，默认值、上限和开关逐项定位', () => {
  const html = form + '<button role="switch" aria-checked="false">允许创建</button>';
  const n = note(html, html.replace('1%', '2%').replace('"10"', '"20"').replace('false', 'true'));
  const output = stage(n)
    .records.map((r) => r.card.content)
    .join('');
  assert.match(output, /代幣設置 › 買入稅率 › 默认值\n1% → 2%/);
  assert.match(output, /最大值\n10 → 20/);
  assert.match(output, /允许创建 › 开关\n关 → 开/);
  assert.equal(n.meta.elements.length, 3);
});

test('文字完全相同也能捕获按钮禁用、必填、步长和链接变化，剔除跟踪参数', () => {
  const html =
    '<button>提交</button><input type="number" id="amount" step="1"><a href="/launch?ts=33">创建</a>';
  const n = note(
    html,
    html
      .replace('button>', 'button disabled>')
      .replace('step="1"', 'required step="5"')
      .replace('launch?ts=33', 'create?ts=29'),
  );
  assert.equal(n.meta.textChangeCount, 0);
  assert.equal(n.meta.elements.length, 4);
  const content = stage(n)
    .records.map((r) => r.card.content)
    .join('');
  assert.match(content, /可用 → 禁用/);
  assert.match(content, /必填\n否 → 是/);
  assert.match(content, /步长\n1 → 5/);
  assert.match(content, /https:\/\/flap.sh\/launch → https:\/\/flap.sh\/create/);
  assert.doesNotMatch(content, /ts=/);
});

test('相同导航在多个页面只报一次，保留所有链接，内部详情不丢失', () => {
  const notes = [create, launch, store].map((url) =>
    note('<nav></nav>', '<nav><a href="/docs">使用指南</a></nav>', url),
  );
  const { updates, records } = stage(...notes);
  assert.equal(records.length, 1);
  assert.equal(updates.length, 3);
  for (const url of [create, launch, store]) {
    assert.ok(records[0].card.content.includes(url));
    assert.ok(records[0].card.meta.fullDiffLines.includes(url));
  }
});

test('语言包、元数据变化单独归类，三页 Launcher 去重，显示静态错误文案并去重已有入口', () => {
  const notes = [create, launch, store].map((url) => {
    const n = note('', url === store ? agent : '', url);
    n.meta.i18nDiffs = ['mint', 'claim', 'refund', 'errors.refund', 'agentId.title'].map((k, i) => ({
      type: 'added',
      key: 'launcherMainnetAction.' + k,
      value: ['Mint', '领取代币', '退款', '退款错误', 'Agent ID 专属模式'][i],
    }));
    n.meta.metadataSchemaDiffs = [{ added: ['description'], removed: ['creator'] }];
    return n;
  });
  const { records } = stage(...notes);
  assert.equal(records.length, 2);
  const { title, content } = records[1].card;
  assert.match(title, /提前信号 · Launcher/);
  assert.match(content, /未确认页面开放/);
  assert.match(content, /Mint\n• 领取代币\n• 退款\n• 退款错误/);
  assert.match(content, /新增 description，移除 creator/);
  assert.equal(content.match(/Mint/g).length, 1);
  assert.doesNotMatch(content, /Agent ID/);
});

test('相同结构的金库按身份对齐，工厂变量和图片替换不当作业务变更，保留真实数值', () => {
  const rows = m.extractVaultConfigs;
  const old = rows(
    '{id:"one",enabled:!0,factory:e,logo:"1",feeBps:100},{id:"two",enabled:!1,factory:n,logo:"2"}',
  );
  const next = rows(
    '{id:"two",enabled:false,factory:e,logo:"1"},{id:"one",enabled:true,factory:n,logo:"2",feeBps:100}',
  );
  assert.deepEqual(compareVaultConfigs(old, next), []);
  const changed = rows('{id:"one",enabled:!0,factory:n,feeBps:125}');
  assert.deepEqual(compareVaultConfigs(old, changed)[0].fieldChanges, [
    { key: 'feeBps', oldVal: '100', newVal: '125' },
  ]);
  assert.deepEqual(compareVaultConfigs(old, [...changed, ...next]), []);
});

test('编译错误码、变量和图片不进卡片，噪声快照持久化，重启不再比较老版本', () => {
  const n = note(form, form + '<p>余额 8 BNB</p>');
  n.meta.assetStats = {
    configDiffs: [{ field: 'value', oldVal: 'e', newVal: '"E163"' }],
    vaultDiffs: [
      {
        name: 'customFactory',
        fieldChanges: [
          { key: 'factory', oldVal: 'n', newVal: 'e' },
          { key: 'logo', oldVal: '"a"', newVal: '"b"' },
        ],
      },
    ],
  };
  const { records, updates } = stage(n);
  let saved;
  const d = createPageDelivery({
    snapshot: { pages: {} },
    save: (s) => {
      saved = structuredClone(s);
    },
  });
  d.publish(records, updates);
  assert.equal(d.size(), 0);
  assert.deepEqual(m.diffFeatures(saved.pages[launch], n.snapshotUpdate.features).changes, []);
});

test('长文本显示真正的变化处，完整差异保留，外站不生成直达按钮', () => {
  const common = '规则'.repeat(75);
  const n = note(
    '<p>' + common + '费率 1%</p>',
    '<p>' + common + '费率 2%</p><a href="https://example.org">说明</a>',
  );
  const cards = pageCards([n], now);
  const text = cards.map((c) => c.content).join('');
  assert.match(text, /费率 1%\s→ .*费率 2%/);
  assert.ok(cards[0].meta.fullDiffLines.join('').includes(common));
  assert.doesNotMatch(text, /直达 说明/);
});

test('独立工厂目录变更与健康告警继续入队', () => {
  const n = note(form, form);
  n.meta.caStoreVaultDiffs = [{ type: 'added', name: '新模板', newDescription: '说明' }];
  const health = {
    isRecoveryNotice: true,
    title: '采集失败',
    content: '保留基线',
    template: 'orange',
    changes: [],
    meta: {},
  };
  assert.deepEqual(
    stage(n, health).records.map((r) => r.kind),
    ['vault', 'health'],
  );
});

test('标题改名不重复推送未变的下级控件，功能开关单独标记为代码线索', () => {
  const html = '<h1>创建</h1><input type="number" aria-label="费率" value="1"><button>确认</button>';
  const n = note(html, html.replace('创建', '创建代币'));
  assert.equal(n.meta.elements.length, 1);
  n.meta.assetStats = {
    configDiffs: [
      { field: 'enablePancakeInfinityNonTax', oldVal: '(新增)', newVal: '!0' },
      { field: 'buyFee', oldVal: '1', newVal: '"1"' },
    ],
  };
  const { records } = stage(n);
  assert.equal(records.length, 2);
  assert.match(records[0].card.content, /创建 → 创建代币/);
  assert.match(records[1].card.content, /enablePancakeInfinityNonTax 未见 → 开/);
  assert.doesNotMatch(records[1].card.content, /买入费/);
});

test('同页大量文案逐项展开，优先展示功能限制并保留全部差异', () => {
  const list = Array.from({ length: 25 }, (_, i) => '<p>新增帮助说明 ' + i + '</p>').join('');
  const n = note(form, form.replace('max="10"', 'max="20"') + list);
  const { records } = stage(n);
  assert.equal(records.length, 1);
  const { content, meta } = records[0].card;
  assert.match(content, /最大值\n10 → 20/);
  assert.equal(content.match(/新增帮助说明 \d+/g).length, 25);
  assert.match(content, /新增帮助说明 24/);
  assert.doesNotMatch(content, /另有|见完整差异/);
  assert.match(meta.fullDiffLines.join('\n'), /新增帮助说明 24/);
});

test('旧解析器留下的截断数字不能制造费率误报，绑定变更保留新旧地址', () => {
  const a = '0x' + '1'.repeat(40);
  const b = '0x' + '2'.repeat(40);
  const old = [{ fields: { id: '"stable"', factory: '"' + a + '"', feeBps: '1' } }];
  const next = m.extractVaultConfigs('{id:"stable",enabled:!0,factory:"' + b + '",feeBps:125}');
  const diffs = compareVaultConfigs(old, next);
  assert.deepEqual(diffs[0].fieldChanges, [{ key: 'factory', oldVal: '"' + a + '"', newVal: '"' + b + '"' }]);
});

test('简繁体创建页均可通过关键文案检查，缺标题仍告警，缺表单仍拒绝', () => {
  for (const url of [launch, create]) {
    for (const title of ['創建代幣', '创建代币', 'Create Token', '其他页面']) {
      const body = '<h1>' + title + '</h1><p>' + '信息'.repeat(550) + '</p>';
      const html = body + form;
      const { warnings } = m.assertValidFlapPage(url, html, sample(html, url));
      assert.equal(warnings.includes('创建页关键文案缺失'), title === '其他页面');
      assert.throws(() => m.assertValidFlapPage(url, body, sample(body, url)), /表单控件缺失/);
    }
  }
});

import { createPageRound, createResourceWorker } from './page-pipeline.mjs';

test('上传按钮的 aria-label 不遮挡格式和大小，普通链接更名仍为 P2', () => {
  const a =
    '<h2>基本信息</h2><button aria-label="點擊或拖拽圖片到此處"><span>選擇圖片</span><span>PNG、JPEG 文件大小限制 3MB</span></button>';
  for (const [from, to] of [
    ['3MB', '5MB'],
    ['PNG', 'AVIF'],
  ]) {
    const n = note(a, a.replace(from, to), create);
    const { records } = stage(n);
    assert.equal(records.length, 1);
    assert.equal(records[0].card.template, 'blue');
    assert.ok(records[0].card.content.includes(to));
    assert.match(records[0].card.content, /封面图片/);
  }
  const link = '<nav><a href="/brand">Flap 品牌指南</a></nav>';
  assert.equal(stage(note(link, link.replace('指南', '手册'))).records[0].card.template, 'blue');
});

test('创建页税收分配规则、奖励说明、帮助文案各自定位，不走模板目录', () => {
  const body =
    '<h2>稅收分配</h2><span>總分配必須為 100%</span><span>持有者獎勵</span><span>（持有者獎勵）</span><span>增加流動性</span>' +
    form;
  for (const [before, after, color] of [
    ['總分配必須為 100%', '總分配必須為 90%', 'red'],
    ['持有者獎勵', '長期持有者獎勵', 'orange'],
    ['增加流動性', '補充流動性', 'orange'],
  ]) {
    const n = note(body, body.replaceAll(before, after));
    assert.equal(n.snapshotUpdate.features.caStoreVaults.length, 0);
    assert.equal(n.meta.elements.length, 1);
    const { records } = stage(n);
    assert.equal(records.length, 1);
    assert.equal(records[0].kind, 'page');
    assert.equal(records[0].card.template, color);
    assert.ok(records[0].card.content.includes(before + ' → ' + after));
  }
});

test('无 ID 标题、按钮、字段改名均只产生一项修改，新增兄弟节点不影响原按钮', () => {
  const body = form + '<button>提交项目</button><button>取消</button>';
  for (const [before, after] of [
    ['代幣設置', '交易設置'],
    ['買入稅率', '買入稅費'],
    ['提交项目', '提交方案'],
  ]) {
    const n = note(body, body.replace(before, after));
    assert.deepEqual(
      n.meta.elements.map((x) => [x.action, x.from, x.to]),
      [['修改', before, after]],
    );
  }
  assert.equal(note(body, '<h2>代幣設置</h2><button>下载</button>' + body).meta.elements.length, 1);
});

test('普通正文、自定义标签、行内数值均可兜底，隐藏说明仅发提前信号', () => {
  for (const [a, b] of [
    ['<custom-help>请先准备配图</custom-help>', '<custom-help>请先准备介绍</custom-help>'],
    ['<div>總分配必須為 <b>100%</b></div>', '<div>總分配必須為 <b>90%</b></div>'],
  ]) {
    const { records } = stage(note(form + a, form + b));
    assert.equal(records.length, 1);
    assert.match(records[0].card.content, /→/);
  }
  const hidden = '<div hidden><p>即将开放领取代币</p></div>';
  const r = stage(note(form, form + hidden)).records;
  assert.equal(r.length, 1);
  assert.equal(r[0].card.template, 'purple');
  assert.match(r[0].card.content, /尚未确认/);
  assert.deepEqual(
    stage(
      note(
        form,
        form + '<script>活动开始</script><span role="timer">买入 50</span><div data-dynamic>领取 10</div>',
      ),
    ).records,
    [],
  );
});

test('内容首次更新立即持久化，资源阻塞、重启与回退不会吞掉或重发首报', async () => {
  let release;
  const blocked = new Promise((r) => {
    release = r;
  });
  const log = [],
    sent = [],
    runs = [];
  const worker = createResourceWorker(
    async (pages, n) => {
      runs.push(n);
      if (n === 1) await blocked;
    },
    (x) => log.push(x),
  );
  const batch = (build) => [{ features: { assetHash: build } }];
  worker.submit(batch('A'), 1);
  worker.submit(batch('B'), 2);
  worker.submit(batch('B'), 3);
  worker.submit(batch('A'), 4);
  let disk = { pages: { x: sample(form) } };
  let fail = true;
  const open = () => {
    const snapshot = structuredClone(disk);
    const delivery = createPageDelivery({
      snapshot,
      saveQueue: (q) => {
        disk.pageOutbox = structuredClone(q);
      },
      saveViews: (p) => Object.assign(disk, structuredClone(p)),
      onError: () => {},
      deliver: async (n, o) => {
        if (fail) throw Error('network');
        sent.push(o.deliveryId);
        return 'id';
      },
      write: (s) => log.push(s),
    });
    const see = (body) =>
      createPageRound({ snapshot, delivery, write: (s) => log.push(s) })({
        url: launch,
        key: 'x',
        features: sample(body),
        observedAt: Date.now(),
      });
    return { see, delivery };
  };
  const first = open(),
    next = form.replace('1%', '3%');
  first.see(next);
  const id = disk.pageOutbox[0].id;
  assert.deepEqual(runs, [1]);
  await first.delivery.stop();
  assert.equal(disk.pageOutbox[0].attempts, 1);
  disk.pageOutbox[0].nextAttemptAt = 0;
  fail = false;
  const again = open();
  again.see(next);
  again.delivery.wake();
  await again.delivery.stop();
  assert.deepEqual(sent, [id]);
  again.see(form);
  await again.delivery.stop();
  assert.equal(sent.length, 2);
  assert.equal(disk.pageOutbox.length, 0);
  assert.ok(log.some((x) => x.includes('页面送达')));
  assert.ok(log.some((x) => x.includes('detectedAt')));
  release();
  await worker.stop();
  assert.deepEqual(runs, [1, 3, 4]);
});

test('写盘失败不推进首报基线，第二次仍能发布，跨页完全相同变化只发一张', async () => {
  const html = form + '<nav><a href="/x">指南</a></nav>';
  const snapshot = { pages: { a: sample(html), b: sample(html, create) } };
  const sent = [];
  let fail = true;
  const delivery = createPageDelivery({
    snapshot,
    saveViews: () => {
      if (fail) throw Error('disk');
    },
    saveQueue: () => {},
    deliver: async (n) => {
      sent.push(n);
      return 'ok';
    },
  });
  const observe = createPageRound({ snapshot, delivery, write: () => {} });
  const send = (key, url) =>
    observe({ url, key, features: sample(html.replace('指南', '文档'), url), observedAt: Date.now() });
  assert.throws(() => send('a', launch), /disk/);
  assert.equal(snapshot.pageViews, undefined);
  fail = false;
  send('a', launch);
  send('b', create);
  await delivery.stop();
  assert.equal(sent.length, 1);
  assert.deepEqual(Object.keys(snapshot.pageViews), ['a', 'b']);
});

test('发送过程中到达的核心变化优先于尚未开始的普通文案，未发送的同级保持顺序', async () => {
  const sent = [];
  let release;
  const blocked = new Promise((r) => {
    release = r;
  });
  const d = createPageDelivery({
    snapshot: { pages: {} },
    save: () => {},
    saveQueue: () => {},
    deliver: async (x) => {
      sent.push(x.name);
      if (x.name === 'first') await blocked;
      return 'ok';
    },
  });
  const put = (name, priority) => ({ name, kind: 'page', card: { priority } });
  d.publish([put('first', 2), put('second', 2), put('third', 2)], []);
  d.wake();
  d.publish([put('urgent', 0)], []);
  release();
  await d.stop();
  assert.deepEqual(sent, ['first', 'urgent', 'second', 'third']);
});

test('共享个人中心语言包分轮上线时保留有用文案，跨页及重启去重，原页面重新变更仍可报', () => {
  const entries = [
    ['pnlShare.shareOnX', '分享到 X'],
    ['pnlShare.customBackground', '自定义背景'],
    ['portfolio.sharePnl', '分享盈亏'],
    ['portfolio.averagePrice', '平均买入价'],
    ['portfolio.totalProfit', '总盈亏'],
    ['pnlShare.loadFailed', '暂无法显示分享内容'],
    ['pnlShare.retryIn', '{seconds} 秒后重试'],
  ];
  const notes = [store, launch, create].map((url) => {
    const n = note(form, form, url);
    n.meta.i18nDiffs = entries.map(([key, value]) => ({
      type: 'added',
      key: 'components.profile.' + key,
      value,
    }));
    return n;
  });
  const history = new Map();
  const cards = pageCards(notes.slice(0, 2), now, history);
  assert.equal(cards.length, 1);
  assert.equal(cards[0].template, 'purple');
  assert.match(cards[0].content, /分享盈亏/);
  assert.match(cards[0].content, /平均买入价\n• 总盈亏/);
  assert.match(cards[0].content, /暂无法显示分享内容/);
  assert.match(cards[0].content, /{seconds} 秒后重试/);
  const restored = new Map(JSON.parse(JSON.stringify([...history])));
  assert.equal(pageCards(notes.slice(2), now, restored).length, 0);
  assert.equal(pageCards(notes.slice(0, 1), now, restored).length, 1);
  notes[2].meta.i18nDiffs[0].value = '分享至社群';
  const fresh = pageCards(notes.slice(2), now, restored);
  assert.match(fresh[0].content, /分享至社群/);
  assert.doesNotMatch(fresh[0].content, /平均买入价/);
});

test('静态错误和加载文案也展示，运行态通知不作为功能标签', () => {
  const n = note(form, form);
  n.meta.i18nDiffs = [
    { type: 'added', key: 'components.someModule.retry', value: '再来一次' },
    { type: 'added', key: 'components.someModule.loading', value: '正在加载图片' },
  ];
  const labels = [];
  const card = pageCards([n], now, undefined, labels)[0];
  assert.match(card.content, /再来一次/);
  assert.match(card.content, /正在加载图片/);
  assert.deepEqual(labels, []);
  n.meta.i18nDiffs.push(
    { type: 'added', key: 'components.someModule.title', value: '成就中心' },
    { type: 'added', key: 'components.someModule.collect', value: '查看勋章' },
  );
  assert.match(pageCards([n], now)[0].content, /成就中心[\s\S]*查看勋章/);
});

import { publicTracker, publicTransition, updateSignals, signalLine, profileUrl } from './public-ui.mjs';

test('语言包 → 公开入口禁用 → 弹窗实测 → 操作启用，跨重启各阶段只报一次', () => {
  const labels = [],
    history = new Map(),
    n = note(form, form);
  n.meta.i18nDiffs = [{ key: 'components.profile.portfolio.sharePnl', type: 'added', value: '分享盈亏' }];
  assert.equal(pageCards([n], now, history, labels)[0].template, 'purple');
  const at = Date.now(),
    signals = updateSignals([], labels, at);
  assert.deepEqual(updateSignals(signals, labels, at + 1), signals);
  let state;
  function run(status) {
    const sample = { sections: { share: status ? [['分享盈亏', status]] : [] } };
    const r = publicTransition(state, sample, at + 100, signals);
    state = JSON.parse(JSON.stringify(r.state));
    return r.records.map((x) => x.card);
  }
  assert.deepEqual(run(), []);
  const blocked = run('disabled')[0];
  assert.match(blocked.content, /入口禁用.*\n相关文案首次发现/);
  assert.equal(blocked.template, 'yellow');
  assert.equal(blocked.url, profileUrl);
  assert.deepEqual(run('disabled'), []);
  assert.equal(run('visible')[0].template, 'yellow');
  assert.equal(run('open')[0].template, 'green');
  assert.deepEqual(run('open'), []);
  assert.match(run('ready')[0].content, /操作已启用/);
  assert.deepEqual(run('open'), []);
  assert.deepEqual(run('ready'), []);
  assert.deepEqual(run('visible'), []);
  assert.equal(signalLine(signals, '分享盈亏', at + 31 * 86400000), '');
  assert.equal(signalLine(signals, '分享', at), '');
});

test('空仓与故障保留基线，移除及禁用需两次，重新开放会再通知', () => {
  let state;
  function step(sample) {
    const r = publicTransition(state, sample, Date.now());
    state = r.state;
    return r.records;
  }
  const full = { sections: { share: [['分享盈亏', 'open']] } },
    empty = { sections: { share: [] } },
    off = { sections: { share: [['分享盈亏', 'disabled']] } };
  assert.deepEqual(step(full), []);
  assert.deepEqual(step({ error: '超时' }), []);
  assert.deepEqual(step({ ...empty, issues: ['share'] }), []);
  assert.equal(state.sections.share[0].status, 'open');
  assert.deepEqual(step(empty), []);
  assert.deepEqual(step(full), []);
  assert.deepEqual(step(off), []);
  assert.equal(step(off).length, 1);
  assert.equal(step(full).length, 1);
  assert.deepEqual(step(empty), []);
  assert.equal(step(empty).length, 1);
  assert.equal(step(full).length, 1);
});

test('导航复用三页证据，弹窗静态选项单独通知，过滤价格和重试', () => {
  const run = (prev, rows, nav = []) =>
    publicTransition(prev, { sections: { nav: rows, pnl: rows } }, Date.now(), [], nav);
  const a = [
    ['文档', 'visible'],
    ['重试', 'visible'],
    ['$100', 'visible'],
  ];
  const b = [
    ['文档', 'visible'],
    ['排行榜', 'visible', '/rank'],
  ];
  const first = run(undefined, a);
  assert.deepEqual(
    first.state.sections.pnl.map((x) => x.name),
    ['文档'],
  );
  const second = run(first.state, b, ['排行榜']);
  assert.equal(second.records.length, 1);
  assert.match(second.records[0].card.content, /盈亏分享弹窗.*\n排行榜/);
  assert.equal(run(first.state, b).records.length, 2);
});

test('已有提前信号的三页按钮直接在原首报补充证据，未验证不报绿', () => {
  const at = Date.now(),
    snapshot = { pages: { a: sample(form) }, featureSignals: updateSignals([], ['测试新机制'], at - 2000) };
  const sent = [];
  createPageRound({
    snapshot,
    delivery: {
      wake() {},
      publishViews(rs) {
        sent.push(...rs);
      },
    },
    write() {},
  })({
    url: launch,
    key: 'a',
    features: sample(form + '<button disabled>测试新机制</button>'),
    observedAt: at,
  });
  assert.equal(sent.length, 1);
  assert.match(sent[0].card.content, /当前禁用.*\n相关文案首次发现/);
  assert.notEqual(sent[0].card.template, 'green');
});

test('浏览器检查不重叠，换版提前复核，停机后迟到数据不能覆盖快照', async () => {
  let time = 1,
    reads = 0,
    done;
  const snapshot = { pages: {} };
  const delivery = createPageDelivery({ snapshot, saveViews() {}, saveQueue() {}, deliver: async () => 1 });
  const t = publicTracker({
    snapshot,
    delivery,
    now: () => time,
    write() {},
    read: () => {
      reads++;
      return {
        promise: new Promise((resolve) => {
          done = resolve;
        }),
        stop: () => done({ sections: { share: [] } }),
      };
    },
  });
  const flush = () => new Promise((resolve) => setImmediate(resolve));
  t.tick('a');
  await flush();
  time += 18000;
  t.tick('b');
  assert.equal(reads, 1);
  done({ sections: { share: [['分享盈亏', 'open']] } });
  await flush();
  t.tick('a');
  await flush();
  assert.equal(reads, 1);
  t.tick('b');
  await flush();
  assert.equal(reads, 2);
  await t.stop();
  assert.equal(snapshot.publicUi.sections.share[0].status, 'open');
  assert.equal(delivery.size(), 0);
});

test('三页导航项被移除时跨两轮确认仍由原三页首报负责', () => {
  const sample = (rows) => ({ sections: { nav: rows.map((x) => [x, 'visible']) } });
  const before = publicTransition({}, sample(['更多', '文档']), 10, [], ['文档']);
  const pending = publicTransition(before.state, sample(['更多']), 20);
  const after = publicTransition(pending.state, sample(['更多']), 30);
  assert.equal(after.state.sections.nav.length, 1);
  assert.deepEqual(after.records, []);
});

import { EventEmitter } from 'node:events';
import { createUiReader } from './public-ui.mjs';

test('复用独立浏览器，异常退出后换进程，拒绝迟到消息且停机释放空闲进程', async () => {
  const children = [];
  const read = createUiReader((_url, _args, { env }) => {
    assert.ok(!Object.keys(env).some((k) => /FEISHU|FLAP|KEY|TOKEN/.test(k)));
    const child = new EventEmitter();
    child.send = () => {};
    child.kill = () => {
      child.killed = true;
      child.emit('exit');
    };
    children.push(child);
    return child;
  });
  const a = read();
  assert.throws(read, /已有/);
  children[0].emit('message', { ok: true });
  assert.ok((await a.promise).ok);
  const b = read();
  assert.equal(children.length, 1);
  children[0].emit('exit');
  assert.ok((await b.promise).error);
  const c = read();
  children[0].emit('message', { ok: false });
  children[1].emit('message', { ok: true });
  assert.ok((await c.promise).ok);
  await read.stop();
  assert.ok(children[1].killed);
});

test('资源更新暂未取得新语言包时保留旧基线，恢复后可对照新增词条', () => {
  const old = { i18nHash: 'before', i18nStrings: { 'a.feature': '升级' } };
  const next = { assetContents: {} };
  m.preserveLanguageBaseline(old, next);
  assert.equal(next.i18nPending, true);
  const current = { assetContents: { chunk: { i18nStrings: { 'a.feature': '升级', 'n.button': '新规' } } } };
  m.preserveLanguageBaseline(next, current);
  assert.equal(m.shouldRefreshDerivedFeatureBaseline(next, current), true);
  assert.equal(m.diffFeatures(next, current).meta.i18nDiffs[0].value, '新规');
});

test('证明弹窗文案在技术线索之前完整展示，真实增删不强配，跨页只发一次', () => {
  const n = note(form, form);
  const prompt = '推文文字不符合所需格式。預期：gift the fee from {token} to {address}';
  n.meta.i18nDiffs = [
    { type: 'added', key: 'submitProof', value: '提交證明' },
    { type: 'added', key: 'errorSubmissionFailed', value: '無法提交證明，請稍後再試。' },
    { type: 'removed', key: 'verifySubmit', value: '驗證並提交證明' },
    { type: 'removed', key: 'errorFormatMismatch', value: prompt },
    ...Array.from({ length: 8 }, (_, i) => ({ type: 'removed', key: 'error' + i, value: '原有校验提示' + i })),
  ].map((d) => ({ ...d, key: 'page.coin.vaultInfo.proofModal.' + d.key }));
  n.meta.assetStats = {
    codeIntentDiffs: Array.from({ length: 24 }, (_, i) => ({ label: '测试代码' + i, type: 'added' })),
  };
  const cards = pageCards([n, { ...n, url: create }], now);
  assert.equal(cards.length, 1);
  const { title, content } = cards[0];
  assert.match(title, /金库详情 › 提交证明弹窗/);
  assert.match(content, /文案变更 12 条/);
  assert.match(content, /新增 2 条/);
  assert.match(content, /移除 10 条/);
  for (const { value } of n.meta.i18nDiffs) assert.ok(content.includes(value));
  assert.ok(content.indexOf(prompt) < content.indexOf('代码线索'));
  assert.doesNotMatch(content, /驗證並提交證明 → 提交證明|详见差异|另有/);
});

test('超长文案由飞书按容量续发，保留两端原文、单字、占位符及最后一条脚本提示', async () => {
  const { planCardParts } = await import('../shared/feishu-client.mjs');
  const n = note(form, form);
  const oldValue = '原始描述'.repeat(100) + '尾部旧值';
  const newValue = '更新描述'.repeat(100) + '尾部新值';
  n.meta.i18nDiffs = [
    { type: 'modified', key: 'panel.description', oldValue, newValue },
    { type: 'added', key: 'panel.on', value: '开' },
    ...Array.from({ length: 130 }, (_, i) => ({ type: 'added', key: 'panel.tip' + i, value: '第' + i + '项说明' + '示例内容'.repeat(10) })),
  ];
  n.meta.assetStats = { jsTextDiffs: [{ type: 'removed', text: '长说明末尾仍需展示 {amount} <at> **' }] };
  const [card] = pageCards([n], now);
  assert.ok(card.content.includes(oldValue) && card.content.includes(newValue));
  const parts = planCardParts(card.title, card.content, card.template);
  assert.ok(parts.length > 1);
  const all = parts.map((part) => part.content).join('');
  assert.match(all, /• 开/);
  assert.match(all, /尾部旧值[\s\S]+尾部新值/);
  assert.equal(all.match(/第\d+项说明/g).length, 130);
  assert.match(all, /长说明末尾仍需展示 {amount} &lt;at&gt;/);
  assert.doesNotMatch(all, /<at>|\*\*|详见差异/);
});

test('浏览器弹窗超过四个入口变化时全部显示', () => {
  const run = (previous, pnl) => publicTransition(previous, { sections: { pnl } }, Date.now(), [], []);
  const seed = [['概览', 'visible']];
  const first = run(undefined, seed);
  const next = run(first.state, [...seed, ...Array.from({ length: 9 }, (_, i) => ['公开选项' + i, 'visible'])]);
  assert.equal(next.records.length, 1);
  assert.equal(next.records[0].card.content.match(/公开选项\d/g).length, 9);
});
