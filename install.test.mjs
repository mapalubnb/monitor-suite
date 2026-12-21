import test from "node:test";

test('separate deployment includes the durable outbox runtime', async () => {
  const { readFileSync } = await import('node:fs');
  const source = readFileSync(new URL('./install.sh', import.meta.url), 'utf8');
  assert.ok(source.includes('cp shared/change-history.mjs "$SHARED_DIR/"'));
  assert.match(source, /cp shared\/transactional-outbox\.mjs "\$SHARED_DIR\/"/);
  assert.match(source, /cp shared\/startup-notifier\.mjs "\$SHARED_DIR\/"/);
});
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildCardJson } from "./shared/feishu-client.mjs";

const installSource = readFileSync(new URL("./install.sh", import.meta.url), "utf-8");

function extractHeredoc(commandName, marker = "EOF") {
  const startLine = `cat > "$BIN_DIR/${commandName}" << '${marker}'`;
  const start = installSource.indexOf(startLine);
  assert.notEqual(start, -1, `未找到 ${commandName}`);
  const bodyStart = installSource.indexOf("\n", start) + 1;
  const end = installSource.indexOf(`\n${marker}`, bodyStart);
  assert.notEqual(end, -1, `未找到 ${commandName} 结束标记`);
  return installSource.slice(bodyStart, end);
}

function extractNodeEvalScripts(source) {
  return [...source.matchAll(/node -e "([\s\S]*?)"(?:\s+2>\/dev\/null)?/g)].map(match => match[1].replaceAll("'/root/monitor-suite/shared/display-format.cjs'", JSON.stringify(join(process.cwd(), 'shared/display-format.cjs')))
    .replaceAll("'/root/monitor-suite/shared/snapshot-store.cjs'", JSON.stringify(join(process.cwd(), 'shared/snapshot-store.cjs'))));
}

function renderFourmemeStatus(snapshot, runtime = {}) {
  const source = extractHeredoc("fm-status");
  const script = extractNodeEvalScripts(source).find(item => item.includes("openFourTemplates"));
  assert.ok(script, "未找到 Four.meme 快照状态渲染器");
  const dir = mkdtempSync(join(tmpdir(), "monitor-suite-status-"));
  const snapshotPath = join(dir, "snapshot.json");
  try {
    writeFileSync(snapshotPath, JSON.stringify(snapshot), "utf-8");
    writeFileSync(join(dir, "runtime-metrics.json"), JSON.stringify(runtime), "utf-8");
    const runnable = script.replaceAll("'$SNAP'", JSON.stringify(snapshotPath));
    const result = spawnSync(process.execPath, ["-e", runnable], { encoding: "utf-8" });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test('Four.meme面板区分HTTP成功、加载壳和独立渲染失败', () => {
  const output = renderFourmemeStatus({}, { frontend: { successfulPages: 20, shellPages: 4,
    rendered: { targetPages: 8, completePages: 6, failedPages: 2, lastError: '创建表单未完整渲染', running: true,
      mode: 'on-demand', fallbackMs: 60000, pendingPages: 2, lastCheckAt: Date.now(), lastCheckDurationMs: 900 } } });
  assert.match(output, /HTTP成功 20 页/);
  assert.match(output, /加载壳 4 页/);
  assert.match(output, /完整 6\/8 · 失败 2/);
  assert.match(output, /创建表单未完整渲染/);
  assert.match(output, /5秒轻量检测 · 60秒逐页兜底 · 单页串行 · 待核验 2 页/);
  assert.match(output, /耗时 900ms/);
});

function renderFlapStatus(snapshot, factoryState = {}, integrityState = {}, safeProposalState = {}, earlyState = {}, runtime = {}) {
  const source = extractHeredoc("fl-status");
  const script = extractNodeEvalScripts(source).find(item => item.includes("vaultLink"));
  assert.ok(script, "未找到 Flap 快照状态渲染器");
  const dir = mkdtempSync(join(tmpdir(), "monitor-suite-flap-status-"));
  const snapshotPath = join(dir, "snapshot.json");
  const factoryStatePath = join(dir, "factory-pool-state.json");
  const integrityStatePath = join(dir, "contract-integrity-state.json");
  const safeProposalStatePath = join(dir, "safe-proposal-state.json");
  const earlyStatePath = join(dir, "early-signal-state.json");
  try {
    writeFileSync(snapshotPath, JSON.stringify(snapshot), "utf-8");
    writeFileSync(factoryStatePath, JSON.stringify(factoryState), "utf-8");
    writeFileSync(integrityStatePath, JSON.stringify(integrityState), "utf-8");
    writeFileSync(safeProposalStatePath, JSON.stringify(safeProposalState), "utf-8");
    writeFileSync(earlyStatePath, JSON.stringify(earlyState), "utf-8");
    writeFileSync(join(dir, "runtime-metrics.json"), JSON.stringify(runtime), "utf-8");
    const runnable = script
      .replaceAll("'$SNAP'", JSON.stringify(snapshotPath))
      .replaceAll("'$FACTORY_STATE'", JSON.stringify(factoryStatePath))
      .replaceAll("'$INTEGRITY_STATE'", JSON.stringify(integrityStatePath))
      .replaceAll("'$SAFE_STATE'", JSON.stringify(safeProposalStatePath))
      .replaceAll("'$EARLY_STATE'", JSON.stringify(earlyStatePath));
    const result = spawnSync(process.execPath, ["-e", runnable], { encoding: "utf-8" });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test('fl-status 显示金库 UI 独立游标与投递错误', () => {
  const output = renderFlapStatus({}, {}, {}, {}, {}, { vaultUi: { enabled: true, factories: 2, lastBlock: 123,
    lag: 60, pending: 3, error: 'delivery unavailable' } });
  assert.match(output, /金库 UI 模块：启用 · 工厂 2 · 游标 123 · 延迟 60 块/);
  assert.match(output, /UI 待发：3/); assert.match(output, /delivery unavailable/); assert.doesNotMatch(output, /UI 待发：[^\n]*历史补查/);
});

test("PM2 status parser accepts ANSI-prefixed JSON", () => {
  const helper = extractHeredoc("_pm2-proc-info", "HELPER_EOF").replace(/^#!.*\n/, "");
  const pm2Data = [{
    name: "fourmeme-monitor",
    pid: 123,
    pm2_env: { status: "online", restart_time: 2, pm_uptime: Date.now() - 60_000 },
    monit: { memory: 64 * 1024 * 1024, cpu: 1.5 },
  }];
  const result = spawnSync(process.execPath, ["-e", helper, "unused", "fourmeme-monitor"], {
    input: `\u001b[?25l>\n${JSON.stringify(pm2Data)}\n\u001b[?25h`,
    encoding: "utf-8",
  });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /状态: 在线/);
  assert.match(result.stdout, /PID: 123/);
  assert.doesNotMatch(result.stdout, /解析失败|●|○/);
});

test('CAS20 四个管理命令只作用于独立进程，重启保留原 PM2 配置', () => {
  const help = extractHeredoc('mon-help', 'HELPEOF');
  for (const name of ['cas-status','cas-log','cas-restart','cas-stop']) {
    const script = extractHeredoc(name);
    assert.ok(help.includes(name));
    assert.match(script, /cas20-monitor/);
    assert.doesNotMatch(script, /flap-monitor|fourmeme-monitor|feishu-bot|--update-env/);
  }
  assert.match(extractHeredoc('cas-status'), /monitor\.mjs --status/);
  assert.match(extractHeredoc('cas-log'), /pm2 logs cas20-monitor --lines "\$LINES" --nostream/);
  assert.match(extractHeredoc('cas-restart'), /exec pm2 restart cas20-monitor\s*$/);
  assert.match(extractHeredoc('cas-stop'), /exec pm2 stop cas20-monitor\s*$/);
});

test("other status commands retain their existing plain layout", () => {
  for (const name of ["bot-status", "mon-status"]) {
    const source = extractHeredoc(name);
    assert.doesNotMatch(source, /[\p{Extended_Pictographic}]/u, `${name} 仍包含 emoji`);
    assert.doesNotMatch(source, /console\.log\(['"]-\s|echo\s+["']-\s/, `${name} 仍包含列表蓝点`);
    assert.doesNotMatch(source, /\.\.\. 还有|…/, `${name} 仍包含省略内容`);
  }
});

test("embedded status command JavaScript is syntactically valid", () => {
  for (const name of ["fm-status", "fl-status", "mon-status"]) {
    const scripts = extractNodeEvalScripts(extractHeredoc(name));
    assert.ok(scripts.length > 0, `${name} 未找到内嵌 JavaScript`);
    for (const script of scripts) {
      assert.doesNotThrow(() => new Function(script), `${name} 内嵌 JavaScript 语法错误`);
    }
  }
});

test("separate Flap deployment copies every runtime module", () => {
  const loops = installSource.match(/for source in flap-monitor\/\*\.mjs; do[\s\S]+?done/g);
  assert.equal(loops.length, 1);
  for (const loop of loops) {
    assert.ok(loop.includes('*.test.mjs) continue'));
    assert.ok(loop.includes('cp "$source" "$FLAP_DIR/"'));
  }
});

test("Flap status includes Vault Portal and contract integrity health", () => {
  const output = renderFlapStatus({ pages: {}, vaultFactories: {}, registryMonitor: {} }, {}, {
    catalog: { one: {}, two: {} },
    trackedAssets: { asset: {} },
    pendingChanges: [{ id: "change" }],
    lastCoreScanAt: "2026-08-23T01:00:00.000Z",
    lastExtendedScanAt: "2026-08-23T01:00:00.000Z",
    lastCodeAuditAt: "2026-08-23T01:00:00.000Z",
    wssHealth: { contracts: { status: "healthy", subscribedCount: 2, configuredCount: 2 } },
  });
  assert.match(output, /04｜🏦 金库目录与注册/);
  assert.match(output, /05｜🛡️ 合约完整性/);
  assert.match(output, /合约目录：2 个｜已知资产 1 个｜待发送变更 1 项/);
  assert.match(output, /精准地址 WSS：运行正常｜已订阅 2\/2/);
});

test("Flap status includes Safe proposal nonce baseline and pending targets", () => {
  const safe = "0xc68f29bfe2f6c3d95adb5685592b9f86680968f2";
  const token = "0xe87afb3076aeb0f9b14e368de8145ae6a2826a14";
  const output = renderFlapStatus({ pages: {}, vaultFactories: {} }, {}, {}, {
    safes: { [safe]: { address: safe, baselineEstablished: true, currentNonce: 12, lastError: "" } },
    proposals: { first: { safe, quoteToken: token, status: "pending" } },
    pendingChanges: [{ id: "proposal" }],
    lastSuccessAt: "2026-08-24T04:00:00.000Z",
  });
  assert.match(output, /06｜✍️ Safe 提案/);
  assert.match(output, /健康 Safe：1\/1｜跟踪中目标 1 个｜待发送变更 1 项/);
  assert.match(output, /nonce 12｜状态 基线完成/);
});

test("Flap status links current factories and registered vaults to launch pages", () => {
  const factory = "0x0000000000000000000000000000000000000001";
  const registered = "0x0000000000000000000000000000000000000002";
  const output = renderFlapStatus({
    pages: {},
    vaultFactories: {
      [factory]: { name: "Current Vault", factory, enabled: true, showInCAStore: true },
    },
    registryMonitor: {
      lastBlock: 100,
      safeLatestBlock: 100,
      latestBlock: 100,
      knownVaults: { [registered]: {} },
    },
  });
  assert.match(output, new RegExp(`https://flap\\.sh/launch\\?vaultfactory=${factory}&chain=bnb&lang=zh`));
  assert.match(output, new RegExp(`https://flap\\.sh/launch\\?vaultfactory=${registered}&chain=bnb&lang=zh`));
  assert.doesNotMatch(output, /Robinhood|robinhood|e6ca297D1d963b6F00d5b216986123CAeB883AF6/);
  assert.match(output, /03｜🪙 Factory 底池/);
});

test("Flap status shows concise Factory pool state", () => {
  const quoteToken = "0x0000000000000000000000000000000000000000";
  const namedToken = "0x21caef8a43163eea865baee23b9c2e327696a3bf";
  const txHash = `0x${"ab".repeat(32)}`;
  const output = renderFlapStatus({ pages: {}, vaultFactories: {} }, {
    proxy: "0xe2ce6ab80874fa9fa2aae65d277dd6b8e65c9de0",
    currentImplementation: "0x150103da235bc6caef37a7ca31373bbdf40ccd2e",
    deploymentBlock: 39980228,
    deploymentDetection: "eth_getCode-binary-search",
    headLastScannedBlock: 100,
    lastScannedBlock: 100,
    safeLatestBlock: 100,
    latestBlock: 105,
    wssHealth: {
      enabled: true,
      configuredCount: 2,
      subscribedCount: 2,
      status: "healthy",
      lastSubscribedAt: "2026-08-10T01:01:03.000Z",
      lastEventAt: "2026-08-10T01:02:03.000Z",
      backfill: { status: "completed", fromBlock: 95, toBlock: 105, eventCount: 1 },
    },
    historyLogLastScannedBlock: 90,
    historyBlockLastScannedBlock: 80,
    historyLastScannedBlock: 80,
    historyBackwardLogCursor: 95,
    historyStateEventCursor: 97,
    historyBackwardBlockCursor: 90,
    candidates: { [quoteToken]: {} },
    assets: {
      [quoteToken]: { quoteToken, name: "BNB", symbol: "BNB", configured: true, creationDisabled: false, effectiveEnabled: true, values: ["1", "2", "3", "4", "5"], lastTxHash: txHash, lastSeenBlock: 99 },
      [namedToken]: { quoteToken: namedToken, name: "Tether Gold", symbol: "XAUt", configured: true, creationDisabled: true, effectiveEnabled: false, values: ["1", "33", "33", "7", "0"] },
    },
  });
  assert.match(output, /03｜🪙 Factory 底池/);
  assert.match(output, /监控状态：<font color="green">运行正常<\/font>/);
  assert.match(output, /实时通道：运行正常｜已订阅 2\/2｜最后事件/);
  assert.match(output, /HTTP 兜底：已扫 100｜最新 105｜延迟 5 块/);
  assert.match(output, /短窗口回扫：已完成/);
  assert.match(output, /资产数量：2 个｜支持创建 1 个｜暂停创建 1 个｜已停用 0 个/);
  assert.match(output, /\[BNB\]\(https:\/\/bscscan.com\/address\/0x0000000000000000000000000000000000000000\)/);
  assert.match(output, /\[Tether Gold\]\(https:\/\/bscscan.com\/address\/0x21caef8a43163eea865baee23b9c2e327696a3bf\)/);
  assert.doesNotMatch(output, /\[0x[a-f0-9]{40}\]|｜地址 /i);
  assert.doesNotMatch(output, /字段 [1-5]：/);
  assert.doesNotMatch(output, new RegExp(txHash));
  assert.doesNotMatch(output, /部署区块|实时头部|配置事件连续补扫|历史反向|配置事件快速回溯|Implementation|选择器/);
});

test("Flap status reports WSS outage and backfill failure", () => {
  const output = renderFlapStatus({ pages: {}, vaultFactories: {} }, {
    headLastScannedBlock: 105,
    latestBlock: 105,
    assets: {},
    wssHealth: {
      enabled: true,
      configuredCount: 2,
      subscribedCount: 0,
      status: "reconnecting",
      lastError: "两个节点均已断开",
      backfill: { status: "failed", lastError: "回扫请求失败" },
    },
  });
  assert.match(output, /监控状态：<font color="orange">需要关注<\/font>/);
  assert.match(output, /实时通道：重连中｜已订阅 0\/2/);
  assert.match(output, /短窗口回扫：失败/);
  assert.match(output, /实时通道异常：<font color="orange">两个节点均已断开/);
  assert.match(output, /短窗口回扫异常：<font color="orange">回扫请求失败/);
});

test("Four.meme pools keep linked symbols, state and fundraising totals", () => {
  const source = extractHeredoc("fm-status");
  const poolLine = source.split("\n").find(line => line.includes("allPools.entries()) console.log"));
  assert.ok(poolLine, "未找到底池状态输出");
  for (const field of ["symbol", "symbolAddress", "状态", "募集总量"]) assert.match(poolLine, new RegExp(field));
  assert.doesNotMatch(poolLine, /买入费|卖出费|初始金额|buyFee|sellFee|b0Amount/);
});

test("full Four.meme status keeps useful OpenFour content and removes repetitive technical detail", () => {
  const addresses = Array.from({ length: 12 }, (_, index) => `0x${String(index + 1).padStart(40, "0")}`);
  const output = renderFourmemeStatus({
    poolConfig: [],
    frontendPages: {},
    apiStructure: {},
    openFourTemplates: {
      "101": { id: "101", name: "Launch Agent", status: "PUBLISHED", tag: "Agent", userAddress: addresses[9] },
      "102": { id: "102", name: "Trading Assistant", status: "INIT", tag: "Trading", userAddress: addresses[10] },
    },
    openFourModules: {
      registry: addresses[0],
      presetIds: ["1", "2", "3", "4"],
      byAddress: {
        [addresses[1]]: { roles: ["tokenImpl", "launchpad"], presetIds: ["1", "2", "3"] },
        [addresses[2]]: { roles: ["tokenImpl"], presetIds: ["4"] },
      },
    },
    contractFingerprints: {
      TokenManager: { address: addresses[3], implAddress: addresses[4] },
      AgentFactory: { address: addresses[5], implAddress: addresses[6] },
    },
    onchainParams: { agentNftCount: 2, agentNfts: [addresses[7], addresses[8]] },
    chainActorMonitor: {
      actors: {
        [addresses[9]]: { actionWatched: true, roles: ["creator"], labels: ["TokenManager", "AgentFactory", "OpenFour", "implementation"] },
        [addresses[10]]: { actionWatched: true, roles: ["manual"], labels: ["Manual", "Registry", "Core", "Router"] },
      },
      creators: {},
    },
    githubRepos: {},
  });

  assert.match(output, /OpenFour：模板 2 个｜PUBLISHED 1 个｜模块 2 个｜presetIds 4 个/);
  assert.match(output, /07｜⏱️ 模块性能/);
  assert.match(output, /等待运行指标/);
  assert.match(output, /05｜🧩 OpenFour/);
  assert.match(output, /01　Launch Agent｜ID 101｜状态 <font color="green">PUBLISHED<\/font>｜标签 Agent/);
  assert.match(output, /02　Trading Assistant｜ID 102｜状态 <font color="red">INIT<\/font>｜标签 Trading/);
  assert.match(output, /模块 2 个｜presetIds 4 个/);
  assert.match(output, /角色分布：launchpad 1｜tokenImpl 2/);
  assert.doesNotMatch(output, new RegExp(addresses[1]));
  assert.doesNotMatch(output, new RegExp(addresses[4]));
  assert.doesNotMatch(output, new RegExp(addresses[7]));
  assert.match(output, /合约名称：TokenManager、AgentFactory/);
  assert.match(output, /AgentNFT：2 个/);
  assert.match(output, new RegExp(addresses[9]));
  assert.match(output, /角色 创建者/);
  assert.match(output, /角色 手动配置/);
  const actorLines = output.split("\n").filter(line => /^\d{2}　\[0x/.test(line));
  assert.equal(actorLines.length, 2);
  for (const line of actorLines) assert.doesNotMatch(line, /｜标签 |implementation|Registry|Core|Router/);

  const card = JSON.parse(buildCardJson("Four.meme 状态", output, "green"));
  const tables = card.body.elements.filter(element => element.tag === "table");
  assert.ok(tables.length >= 2);
  assert.match(JSON.stringify(tables), /Launch Agent/);
  assert.match(JSON.stringify(tables), /Trading Assistant/);
  assert.ok(tables.every(table => table.columns.every(column => /^\d+px$/.test(column.width))));
});


test("Flap status resolves its own early state and exposes lag and source errors", () => {
  assert.match(extractHeredoc("fl-status"), /EARLY_STATE=/);
  assert.doesNotMatch(extractHeredoc("fm-status"), /EARLY_STATE=/);
  const text = renderFlapStatus({pages:{}}, {}, {}, {}, {cursor:123, latestBlock:130, tokens:{one:{}}, pendingChanges:[{}], health:{chain:{lastError:"RPC 限流",nextAttemptAtMs:1}}});
  assert.match(text, /已扫|扫描区块：123/);
  assert.match(text, /RPC 限流/);
});

test('Flap status reports a hung CoW job but does not call daily discovery stale', () => {
  const now = Date.now();
  const text = renderFlapStatus({ pages: {} }, {}, {}, {}, {
    health: { discovery: { lastSuccessAt: new Date(now - 3600000).toISOString() } },
  }, { updatedAt: new Date(now).toISOString(), jobs: {
    cow: { running: true, intervalMs: 10000, lastStartedAtMs: now - 180000 },
    discovery: { running: false, intervalMs: 60000, lastStartedAtMs: now - 1000, lastFinishedAtMs: now - 1000 },
  } });
  assert.match(text, /CoW 订单已 180 秒未完成/);
  assert.doesNotMatch(text, /Safe 关联发现已/);
});


test("Flap status separates healthy WSS from failed backfill and ignores cached registry lag",()=>{
 const output=renderFlapStatus({pages:{},vaultFactories:{},registryMonitor:{safeLatestBlock:1000,lastBlock:990,lagBlocks:113360}}, {
 headLastScannedBlock:1000,latestBlock:1000,assets:{},wssHealth:{enabled:true,configuredCount:2,subscribedCount:2,status:'healthy',backfill:{status:'failed',lastError:'archive restricted'}}
 });
 assert.doesNotMatch(output,/Factory 实时通道异常|113360/);
 assert.match(output,/Factory 启动补扫受限/);
 assert.match(output,/延迟 10 块/);
 assert.match(output,/实时通道：运行正常/);
});


test("status cards preserve native dividers, linked token names and inactive markers", () => {
  const address = '0x' + 'a'.repeat(40);
  const output = renderFlapStatus({pages:{}}, {assets:{[address]:{quoteToken:address,name:'Disabled Token',configured:false}}}, {}, {}, {realtimeGaps:[{from:100,to:200}],health:{chain:{lastError:'RPC unavailable'}}});
  assert.match(output, /~~\[Disabled Token\]\(https:\/\/bscscan.com\/address\/0xa{40}\)~~/);
  assert.match(output, /100–200/);
  assert.match(output, /RPC unavailable/);
  const card = JSON.parse(buildCardJson('Flap 状态', output, 'green'));
  assert.ok(card.body.elements.filter(e=>e.tag==='hr').length >= 6);
  assert.match(JSON.stringify(card), /Disabled Token/);
  assert.doesNotMatch(JSON.stringify(card), /"content":"---"/);
});


test("Four.meme native pools retain their name without a contract address", () => {
  const output = renderFourmemeStatus({poolConfig:[{nativeSymbol:'BNB',status:'PUBLISH',totalBAmount:'18'}]});
  assert.match(output, /01　BNB｜状态/);
  assert.match(output, /募集总量 18/);
});

test('integrity status flags stale core checks even when event cursor is caught up',()=>{
 const output=renderFlapStatus({}, {},{lastCoreScanAt:'2026-01-01T00:00:00Z',latestBlock:100,httpRealtimeLastBlock:100});
 assert.match(output,/核心校验已 .*秒未成功/);
});

test('integrity status discloses abandoned history separately from new recovery gaps',()=>{
 const output=renderFlapStatus({}, {},{httpEventLastBlock:20,eventHistoryEndBlock:20,
  historyAbandonments:[{from:11,to:20}],realtimeGaps:[{from:101,to:105}]});
 assert.match(output,/已放弃旧补扫：11–20 · 未扫描；后续缺口仍自动补扫/);
 assert.match(output,/待补区间：101–105/);
});

test('Safe status marks nonce failures unhealthy even when the API last succeeded',()=>{
 const text=renderFlapStatus({}, {}, {}, {lastError:'nonce 读取失败',safes:{one:{address:'0x'+'1'.repeat(40),baselineEstablished:true,currentNonce:12,lastError:'',lastNonceError:'RPC 预算暂满'}}});
 assert.match(text,/健康 Safe：0\/1/);
 assert.match(text,/nonce 12｜状态 .*异常/);
});


test('fm-status GitHub uses all dynamic repositories with per-repo commits', () => {
  const names = ['four-meme-community/four-meme-ai', 'bnb-chain/bnb-chain.github.io', 'four-meme-community/future-repo'];
  const snapshot = { githubSha: 'f'.repeat(40), githubRepos: { stale: { full_name: 'old/stale' } }, githubMonitor: {
    repos: Object.fromEntries(names.map((name, i) => [name, { name, branch: i === 1 ? 'master' : 'main', head: String(i + 1).repeat(40), checkedAt: Date.parse('2026-10-22T11:00:00Z') }])),
    jobs: [{ repo: names[1] }, { repo: names[1] }, { repo: names[2] }],
  } };
  const output = renderFourmemeStatus(snapshot), section = output.split('08｜📦 GitHub')[1];
  assert.match(section, /仓库：3 个/);
  for (let i = 0; i < names.length; i++) assert.ok(section.includes('https://github.com/' + names[i] + '/commit/' + String(i + 1).repeat(40)));
  assert.match(section, /默认分支：master/); assert.doesNotMatch(section, /待补详情/);
  assert.match(section, /2026\/10\/22 19:00:00/);
  assert.doesNotMatch(section, /old\/stale|旧版主仓库提交|ffffffff/);
});

test('fm-status empty new repository collection never falls back to stale legacy data', () => {
  const text = renderFourmemeStatus({ githubSha: 'a'.repeat(40), githubRepos: { old: { full_name: 'old/repo' } }, githubMonitor: { repos: {}, jobs: [] } }).split('08｜📦 GitHub')[1];
  assert.match(text, /仓库：0 个/); assert.match(text, /暂无仓库/);
  assert.doesNotMatch(text, /old\/repo|aaaaaaaa/);
});

test('fm-status supports legacy snapshots without assigning the main commit to other repositories', () => {
  const text = renderFourmemeStatus({ githubSha: 'a'.repeat(40), githubRepos: {
    'four-meme-community/four-meme-ai': { full_name: 'four-meme-community/four-meme-ai', default_branch: 'main', updated_at: '2026-10-22T10:00:00Z' },
    'old/other': { full_name: 'old/other', default_branch: 'develop' },
  } }).split('08｜📦 GitHub')[1];
  assert.match(text, /旧版主仓库提交/); assert.match(text, /默认分支：develop｜最新提交：暂无提交/);
  assert.doesNotMatch(text, /旧版未记录|old\/other\/commit/);
});

test('fm-status new empty repositories show no branch or commit and preserve other panels', () => {
  const base = { poolConfig: [], apiStructure: {}, frontendPages: {}, openFourTemplates: {} };
  const original = renderFourmemeStatus(base);
  const updated = renderFourmemeStatus({ ...base, githubMonitor: { repos: { 'new/empty': { name: 'new/empty', branch: '', head: '', initialized: true } }, jobs: [] } });
  assert.equal(original.split('08｜📦 GitHub')[0], updated.split('08｜📦 GitHub')[0]);
  assert.match(updated, /默认分支：无默认分支｜最新提交：暂无提交/);
  assert.doesNotMatch(updated, /new\/empty\/commit/);
});


test('fm-status newly discovered repository remains pending until its first successful head read', () => {
  const text = renderFourmemeStatus({ githubMonitor: { repos: { 'new/pending': { name: 'new/pending', branch: '', head: '' } }, jobs: [] } }).split('08｜📦 GitHub')[1];
  assert.match(text, /默认分支：待同步｜最新提交：待同步/);
});

test('fm-status isolates unavailable GitHub repositories and omits retired detail gaps',()=>{
  const text=renderFourmemeStatus({githubMonitor:{repos:{'flap-sh/missing':{name:'flap-sh/missing',head:'a'.repeat(40),branch:'main',availability:'unavailable',lastHeadError:'仓库不可访问',headRetryAt:1800000000000,checkedAt:1799999000000}},jobs:[{repo:'flap-sh/missing',lastError:'HTTP 404',blockedReason:'base_unavailable',attempts:353}]}}).split('08｜📦 GitHub')[1];
  assert.match(text,/异常仓库：1/);assert.match(text,/仓库不可访问/);assert.match(text,/最近检查/);assert.match(text,/下次恢复探测/);
  assert.doesNotMatch(text,/详情缺口|原提交不可访问|待补详情/);
});

test('fm-status shows GitHub head and discovery health without restoring old detail metrics', () => {
  const runtime = { github: { health: { detailsStatus: 'waiting', readyDetails: 0, lastProgressAt: 1794898172889,
    details: { active: true, reason: '详情单轮超时', recoveries: 2 },
    heads: { active: true, reason: '提交探测单轮超时', recoveries: 1 },
    activeTasks: { discovery: { startedAt: 1794898172889, deadlineAt: 1794898232889 } } },
    requests: { restPending: 1, hardTimeouts: 3, queueTimeouts: 1 } } };
  const text = renderFourmemeStatus({ githubMonitor: { repos: {}, jobs: [] } }, runtime).split('08｜📦 GitHub')[1];
  assert.doesNotMatch(text, /等待首条送达|详情停滞告警|详情通道|待补详情/);
  assert.match(text, /提交探测停滞告警.*已触发恢复 1 次/); assert.match(text, /仓库发现正在执行.*强制截止/);
  assert.match(text, /请求强制超时：3/); assert.match(text, /排队超时：1/);
});

test('fm-status独立地址包含1秒补扫、目录、缺口和安装依赖', () => {
  const text = renderFourmemeStatus({}, { addresses: { enabled: true, cursor: 100, head: 104, lagBlocks: 3, confirmations: 1,
    catalog: [{ label: '用户指定关注地址', address: '0x088b79aaeb498d30dd32589681ac4e9b00e96f04', evidence: '归属待独立核验' }], health: { lastError: 'RPC故障，保留缺口' } } });
  assert.match(text, /10｜👛 Four.meme 独立地址/); assert.match(text, /1s HTTP 补扫/); assert.match(text, /落后 3 块/);
  assert.match(text, /归属待独立核验/); assert.match(text, /RPC故障，保留缺口/); assert.match(text, /08｜📦 GitHub/);
  const latest = renderFourmemeStatus({}, { addresses: { enabled: true, confirmations: 0 } });
  assert.match(latest, /头块即扫，不延后/); assert.match(latest, /纯被动代币收款只记录、不推送/);
  assert.ok(installSource.split('pm2 start "$FOURMEME_DIR/monitor.mjs"')[0].includes('for source in flap-monitor/*.mjs'));
});

test('fm-status地址区分短暂等待、持续异常和稳定恢复，不将空错误回退到旧状态', () => {
  const text = renderFourmemeStatus({}, { addresses: { health: { status: 'waiting', failureKind: 'rate_limit', lastError: 'HTTP 429', provider: 'rpc.test', retryAt: 1800000000000 } } });
  assert.match(text, /短暂等待重试/); assert.match(text, /无持续异常/); assert.match(text, /上游限流/); assert.match(text, /节点建议重试时间/);
  const recovered = renderFourmemeStatus({ fourmemeAddresses: { health: { lastError: '旧故障' } } }, { addresses: { health: { status: 'healthy', lastError: '' } } });
  assert.doesNotMatch(recovered, /旧故障/);
});

test('fm-status独立显示Four.meme Safe状态，兼容旧快照并保持GitHub栏', () => {
  const safe = { enabled: true, configured: true, intervalMs: 5000, safe: '0x161dd0cfdb0aa25e2504f725655ef9b799375b71', currentNonce: 150,
    identity: { threshold: 3, owners: Array(7).fill('owner'), block: 134262303, checkedAt: 1794982780000 },
    activeProposals: [{ nonce: 150, confirmations: 1, required: 3, status: 'pending', hash: '0xabc' }], pendingNotifications: 1 };
  const text = renderFourmemeStatus({}, { safe });
  assert.match(text, /08｜📦 GitHub/); assert.match(text, /09｜🔐 Four.meme Safe/);
  assert.match(text, /签名门槛：3\/7/); assert.match(text, /nonce 150｜确认 1\/3/); assert.match(text, /提案轮询：5s/); assert.match(text, /AI：关闭/);
  assert.match(renderFourmemeStatus({}), /等待首次运行/);
});

test('fm-status将Four.meme执行补查重试与提案主通道分别显示', () => {
  const text = renderFourmemeStatus({}, { safe: { enabled: true, configured: true, intervalMs: 5000, lastError: '',
    executionHealth: { lastError: '执行索引缺失' }, executionRetries: [{ nonce: 151, retryAt: 1800000000000 }], executionHistoryRetryAt: 1800000000000 } });
  assert.match(text, /独立重试，不暂停新提案查询/); assert.match(text, /旧提案 nonce 151/);
  assert.match(text, /执行历史补扫重试/); assert.match(text, /提案轮询：5s/);
});

test('Flap 状态分别显示小程序、页面和执行补查错误以及主动停用历史', () => {
 const output = renderFlapStatus({}, {}, {}, {proposals:{a:{status:'confirming',nonce:150,executionError:'执行索引暂缺'}}},
   {cursor:100,historyEndBlock:200,historyPolicy:{enabled:false}},
   {miniApps:{catalog:11,lastSuccess:'最近',errors:{tapex:{message:'component SHA256 不匹配'}},retiredErrors:3},pageHealth:{'https://flap.sh/bnb/CAstore':{lastError:'未解析工厂地址'}}});
 assert.match(output,/Safe 执行补查异常 1 项/); assert.match(output,/小程序采集异常/); assert.match(output,/页面采集异常 1 项/);
 assert.match(output,/SHA256 不匹配/); assert.match(output,/已停用/); assert.match(output,/执行索引暂缺/); assert.match(output,/3 项已归档/);
});

test('Flap 状态区分目录真实请求、退避和单应用复查', () => {
  const later = Date.now() + 60_000;
  const output = renderFlapStatus({}, {}, {}, {}, {}, {miniApps:{
    catalog:18, lastError:'HTTP 503', errors:{test:{message:'HTTP 404',retryAtMs:later}},
    directory:{source:'cache',ageMs:45000,requests:4,ok:1,httpErrors:{503:3},durationMs:3210,
      failures:1,skipped:2,retryAtMs:later}
  }});
  assert.match(output,/沿用上次完整目录 · 45 秒前更新 · 连续失败 1 轮/);
  assert.match(output,/1\/4 成功（25.0%） · 退避跳过 2 轮 · 上轮耗时 3210 ms · HTTP 503 × 3/);
  assert.match(output,/目录最早重试/); assert.match(output,/HTTP 404 · 下次复查/);
});

test('状态报告区分实时健康、历史缺口与纯心跳 Pending',()=>{
  const a=renderFourmemeStatus({}, {addresses:{enabled:true,gaps:[{from:10,to:90}]}});
  assert.match(a,/未完成历史区间.*10–90/);
  const b=renderFlapStatus({}, {}, {}, {}, {}, {registryPending:{status:'subscribed',connectedAtMs:1},pagePending:2});
  assert.match(b,/Pending 交易流待恢复/);
  assert.match(b,/页面待发 2 条/);
});

test('核心和事件均正常时仍能展示过期的扩展与代码核验', () => {
  const output = renderFlapStatus({}, {}, { lastCoreScanAt: new Date().toISOString(),
    lastExtendedScanAt: '2026-01-01T00:00:00Z', lastCodeAuditAt: '2026-01-01T00:00:00Z',
    latestBlock: 100, httpRealtimeLastBlock: 100 });
  assert.match(output, /合约扩展核验超过两周期未完成/);
  assert.match(output, /合约代码核验超过两周期未完成/);
});

test('Flap 状态区分扩展页面、动态样本与公开界面故障',()=>{
 const out=renderFlapStatus({}, {}, {}, {}, {}, {sitePages:{routes:44,success:43,pending:0,failed:1,sitemap:'正常',samples:4,renderTargets:1,rendered:1,issues:['锁仓 HTTP 503']},publicUi:{issues:['share'],failures:3}});
 assert.match(out,/扩展页面：成功 43\/44/);
 assert.match(out,/锁仓 HTTP 503/);
 assert.match(out,/公开界面连续异常/);
});
