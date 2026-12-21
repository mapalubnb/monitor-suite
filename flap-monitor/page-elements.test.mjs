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
  const html = '<button>提交</button><input type="number" id="amount" step="1"><a href="/launch?ts=33">创建</a>';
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

test('语言包、元数据变化单独归类，三页 Launcher 去重，错误提示与已有可见入口静默', () => {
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
  assert.match(content, /Mint、领取代币、退款/);
  assert.match(content, /新增 description，移除 creator/);
  assert.equal(content.match(/Mint/g).length, 1);
  assert.doesNotMatch(content, /错误|Agent ID/);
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
  assert.match(text, /费率 1% → .*费率 2%/);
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

test('同页大量文案变化折叠，优先展示功能限制并保留全部差异', () => {
  const list = Array.from({ length: 25 }, (_, i) => '<p>新增帮助说明 ' + i + '</p>').join('');
  const n = note(form, form.replace('max="10"', 'max="20"') + list);
  const { records } = stage(n);
  assert.equal(records.length, 1);
  const { content, meta } = records[0].card;
  assert.match(content, /最大值\n10 → 20/);
  assert.match(content, /另有 \d+ 项变更/);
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
