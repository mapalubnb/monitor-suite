import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, statSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EventEmitter } from "node:events";
import { QUOTE_ROUTE_EVENT_TOPIC, decodeQuoteRoute, formatQuoteRoute } from "./quote-token-codec.mjs";
import { ingestRegistryLog, REGISTRY_TOPIC } from './registry-notifications.mjs';

process.env.FLAP_MONITOR_TEST = "1";
const { __testables } = await import("./monitor.mjs");

test('合约启动长核验仅等待首次基线，已有基线在后台完成并报告异常', async () => {
  for (const mode of ['initial', 'restart', 'failure']) {
    const hasBaseline = mode !== 'initial';
    let resolve, reject;
    const task = new Promise((yes, no) => { resolve = yes; reject = no; });
    const events = [];
    const startup = __testables.startIntegrityChecks({
      hasBaseline,
      poll: options => {
        assert.deepEqual(options, { suppressNotifications: !hasBaseline, forceExtended: true, forceCodeAudit: true });
        events.push('poll');
        return task;
      },
      finish: error => events.push(error?.message || 'complete'),
    }).then(() => events.push('timers'));
    await Promise.resolve();
    assert.deepEqual(events, hasBaseline ? ['poll', 'timers'] : ['poll']);
    if (mode === 'failure') reject(new Error('RPC'));
    else resolve();
    await startup;
    assert.deepEqual(events, hasBaseline
      ? ['poll', 'timers', mode === 'failure' ? 'RPC' : 'complete']
      : ['poll', 'complete', 'timers']);
  }
});

test('批量区块头与完整区块不共享节点评分，批内顺序不影响分类', () => {
  const header = { method: 'eth_getBlockByNumber', params: ['0x10', false] };
  const full = { method: 'eth_getBlockByNumber', params: ['0x10', true] };
  const key = __testables.bscRpcBatchPreferenceKey;
  assert.notEqual(key([header, header]), key([full, full]));
  assert.equal(key([header, full]), key([full, header]));
});

test('通用通知直接投递原文与附件，忽略历史 AI 参数', async () => {
  const opts = { diffButtonText: '下载完整 DIFF' };
  const id = await __testables.sendOriginalCard({ title:'金库变更', content:'原始内容', url:'https://flap.sh/bnb/CAstore',
    aiInput:'旧摘要', enrichFn:()=>assert.fail('不应编辑'), diffFilePath:'/test/diff.txt', cardOpts:opts },
    async (title, content, template, path, options) => {
      assert.match(content,/原始内容/); assert.match(content,/flap.sh/); assert.doesNotMatch(content,/旧摘要/);
      assert.equal(path,'/test/diff.txt'); assert.equal(options,opts); return 'original-card';
    });
  assert.equal(id,'original-card');
});

test('审计撤销仅留档，孤立授权等待期间不阻塞角色变更通知', async () => {
  const { createContractIntegrityState, ingestContractIntegrityEvent } = await import('./contract-integrity-monitor.mjs');
  const { VAULT_PORTAL_ADDRESS, GRANT_REVOKER_ROLE, AUDITOR_ROLE, ROLE_ADMIN_CHANGED, GRANT_REVOKED, GRANT_USED } = await import('./vault-portal-v116.mjs');
  const state = createContractIntegrityState();
  const event = (topic, index, args) => ({ address: VAULT_PORTAL_ADDRESS, topics: [topic, ...args], data: '0x',
    transactionHash: '0x' + String(index).repeat(64).slice(0, 64), blockHash: '0x' + 'a'.repeat(64), blockNumber: '0x10', logIndex: '0x' + index });
  const account = '0x' + '0'.repeat(24) + '1'.repeat(40);
  ingestContractIntegrityEvent(state, event(GRANT_USED, 1, [GRANT_REVOKER_ROLE, account, account]));
  ingestContractIntegrityEvent(state, event(GRANT_REVOKED, 2, [GRANT_REVOKER_ROLE, account]));
  const titles = [];
  const sendCardFn = async (title, content) => { titles.push(title); assert.doesNotMatch(content, /\*\*/); return 'message'; };
  await __testables.deliverFlapContractIntegrityChanges(state, { sendCardFn, saveStateFn: () => {} });
  assert.deepEqual(titles, []);
  const deferred = await __testables.deliverFlapContractIntegrityChanges(state, { sendCardFn, saveStateFn: () => {} });
  assert.equal(deferred.grantDeferred, true);
  assert.equal(state.pendingChanges.length, 1);
  ingestContractIntegrityEvent(state, event(ROLE_ADMIN_CHANGED, 3, [GRANT_REVOKER_ROLE, '0x' + '0'.repeat(64), AUDITOR_ROLE]));
  await __testables.deliverFlapContractIntegrityChanges(state, { sendCardFn, saveStateFn: () => {} });
  assert.equal(titles.at(-1), 'Flap 角色管理权限变更');
});

test("conditional page fetch reuses a 304 body and never caches a region error", async () => {
  const cache = new Map(), url = "https://flap.sh/launch";
  const fetchFn = async (_url, opts) => {
    assert.equal(opts.headers["If-None-Match"], undefined);
    return { ok: true, status: 200, headers: new Headers({ etag: '"build-1"' }), text: async () => "<h1>Create Token</h1>" };
  };
  const body = await __testables.fetchPage(url, { cache, fetchFn });
  const reused = await __testables.fetchPage(url, { cache, fetchFn: async (_url, opts) => {
    assert.equal(opts.headers["If-None-Match"], '"build-1"');
    return { status: 304, ok: false };
  } });
  assert.equal(reused, body);
  await __testables.fetchPage(url, { cache, fetchFn: async () => ({ ok: true, status: 200, text: async () => "Service not available in your region" }) });
  assert.equal(cache.get(url).body, body);
});

test('目录 503 两次重试和随后两次退避，真实 HTTP 三次只计一轮失败', async t => {
  const { createMiniAppMonitor } = await import('./mini-app-monitor.mjs');
  let calls = 0, saved;
  const sent = [];
  t.mock.method(globalThis, 'fetch', async () => {
    calls++;
    return new Response('unavailable', { status: 503 });
  });
  const monitor = createMiniAppMonitor({
    fetchText: (url, options) => __testables.fetchPage(url, options),
    persist: s => { saved = structuredClone(s); },
    deliver: async p => { sent.push(p); return 'id'; }
  });
  await Promise.all([monitor.run(), monitor.run()]);
  await monitor.run(); await monitor.run();
  assert.equal(calls, 3); assert.equal(saved.failures, 1);
  assert.match(saved.lastError, /HTTP 503/);
  const d = monitor.status().directory;
  assert.equal(d.requests, 3); assert.equal(d.ok, 0); assert.deepEqual(d.httpErrors, { 503: 3 });
  assert.equal(d.skipped, 2); assert.equal(d.reads, 1); assert.equal(d.failedReads, 1);
  assert.equal(sent.length, 0);
});

test('metadata API body timeout still returns successful on-chain metadata', async () => {
  const token = '0x' + 'ab'.repeat(20);
  const result = await __testables.resolveFactoryPoolTokenMetadata([token], {
    timeoutMs: 20,
    fetchFn: async () => ({ ok: true, json: () => new Promise(() => {}) }),
    rpcBatchFn: async () => ['0x' + Buffer.from('Token').toString('hex').padEnd(64, '0'), '0x' + Buffer.from('TOK').toString('hex').padEnd(64, '0'), '0x' + (18).toString(16).padStart(64, '0')],
  });
  assert.equal(result.metadata[token].name, 'Token');
  assert.match(result.errors.join(), /超时/);
});

test('one HTTP 429 records one provider failure', async () => {
  const original = globalThis.fetch, pools = __testables.CONFIG.rpcPools;
  __testables.CONFIG.rpcPools = { read: ['https://single-quota.test'] };
  __testables.resetBscRpcHealth();
  const before = __testables.rpcControl.summary().failures;
  globalThis.fetch = async () => ({ ok: false, status: 429, headers: new Headers(), body: { cancel: async () => {} } });
  try {
    await assert.rejects(__testables.bscRpcCall('eth_getCode', ['0x1', 'latest']), /429/);
    assert.equal(__testables.rpcControl.summary().failures - before, 1);
  } finally { globalThis.fetch = original; __testables.CONFIG.rpcPools = pools; __testables.resetBscRpcHealth(); }
});

test('RPC body returned after its deadline cannot quarantine a provider', async () => {
  const original = globalThis.fetch, pools = __testables.CONFIG.rpcPools, timeout = __testables.CONFIG.factoryPoolMonitor.rpcTimeoutMs;
  __testables.CONFIG.rpcPools = { read: ['https://late-quota.test'] };
  __testables.CONFIG.factoryPoolMonitor.rpcTimeoutMs = 20;
  __testables.resetBscRpcHealth(); let finish;
  const before = __testables.rpcControl.summary().failures;
  globalThis.fetch = async () => ({ ok: true, json: () => new Promise(resolve => { finish = resolve; }) });
  try {
    await assert.rejects(__testables.bscRpcCall('eth_getCode', ['0x1', 'latest']), /deadline/);
    finish({ error: { message: 'rate limit' } });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(__testables.rpcControl.summary().failures, before);
  } finally { globalThis.fetch = original; __testables.CONFIG.rpcPools = pools; __testables.CONFIG.factoryPoolMonitor.rpcTimeoutMs = timeout; __testables.resetBscRpcHealth(); }
});

test("independent registry triggers serialize and retain cursor on delivery failure", async () => {
  const address = "0x1111111111111111111111111111111111111111";
  const snapshot = { registryMonitor: { lastBlock: 90, knownVaults: {} } };
  const rpcCallFn = async method => method === "eth_blockNumber" ? "0x64" : [{
    address: __testables.CONFIG.registryMonitor.address,
    topics: [[...__testables.CONFIG.registryMonitor.watchedEventTopics][0]],
    data: "0x" + address.slice(2).padStart(64, "0") + '1'.padStart(64, '0') + '0'.repeat(128),
    blockHash: '0x' + 'bb'.repeat(32), blockNumber: "0x5f", logIndex: "0x0", transactionHash: "0x" + "aa".repeat(32),
  }];
  const options = { rpcCallFn, filterContractsFn: async addresses => addresses };
  await assert.rejects(__testables.checkFlapRegistryLogs(snapshot, { ...options, sendCardFn: async () => null }), /未送达/);
  assert.equal(snapshot.registryMonitor.lastBlock, 90);
  Object.values(snapshot.registryMonitor.notifications).forEach(r => { r.nextAttemptAt = 0; });
  let sends = 0;
  const sendCardFn = async () => { sends++; return "sent"; };
  await Promise.all([1, 2].map(() => __testables.checkFlapRegistryLogs(snapshot, { ...options, sendCardFn })));
  assert.equal(sends, 1);
  assert.equal(snapshot.registryMonitor.lastBlock, 100);
  assert.ok(snapshot.registryMonitor.knownVaults[address]);
});

test('registry WSS sends at current block even while HTTP lookup is blocked, then HTTP deduplicates', async () => {
  assert.equal(__testables.CONFIG.registryMonitor.confirmations, 0);
  const snapshot={registryMonitor:{lastBlock:99,knownVaults:{}}};
  const entry={address:__testables.CONFIG.registryMonitor.address,topics:[REGISTRY_TOPIC],
    data:'0x'+'1'.repeat(40).padStart(64,'0')+'1'.padStart(64,'0')+'0'.repeat(128),
    blockNumber:'0x64',blockHash:'0x'+'ab'.repeat(32),transactionHash:'0x'+'cd'.repeat(32),logIndex:'0x0'};
  let release, started;
  const blocked=new Promise(resolve=>{release=resolve;});
  const entered=new Promise(resolve=>{started=resolve;});
  const calls=[],cards=[];
  const sendCardFn=async(_title,content,_color,_file,opts)=>{cards.push(content);assert.match(opts.deliveryId,/registry:/);return 'registry-card';};
  const scan=__testables.checkFlapRegistryLogs(snapshot,{sendCardFn,rpcCallFn:async(method)=>{
    calls.push(method);if(method==='eth_blockNumber'){started();await blocked;return '0x64';}return [entry];
  }});
  await entered;
  ingestRegistryLog(snapshot.registryMonitor,entry,{portal:__testables.CONFIG.registryMonitor.address});
  await __testables.deliverRegistryChanges(snapshot,{sendCardFn});
  assert.equal(cards.length,1);assert.equal(snapshot.registryMonitor.lastBlock,99);
  assert.match(cards[0],/即时信号/);assert.deepEqual(calls,['eth_blockNumber']);
  release();await scan;
  assert.equal(cards.length,1);assert.equal(snapshot.registryMonitor.lastBlock,100);
  assert.deepEqual(calls,['eth_blockNumber','eth_getLogs']);
});

test("newHeads feed validates subscription identity and forwards removed-log notifications", () => {
  class Socket extends EventEmitter {
    static OPEN = 1; static instances = [];
    constructor() { super(); this.readyState = 1; this.sent = []; Socket.instances.push(this); }
    send(value) { this.sent.push(JSON.parse(value)); }
    ping() {}
    close() { this.readyState = 3; }
  }
  let heads = 0, removed = 0;
  const feed = __testables.createFactoryPoolWsFeed({ urls: ["wss://test"], subscription: "newHeads",
    WebSocketImpl: Socket, logFn: () => {}, onEvent: () => heads++, onRemoved: () => removed++ }).start();
  try {
    const socket = Socket.instances[0]; socket.emit("open");
    assert.deepEqual(socket.sent[0].params, ["newHeads"]);
    socket.emit("message", JSON.stringify({ id: 1, result: "heads-1" }));
    const send = (subscription, result) => socket.emit("message", JSON.stringify({ method: "eth_subscription", params: { subscription, result } }));
    send("other", { number: "0x1" }); send("heads-1", { number: "0x1" });
    send("heads-1", { removed: true });
    assert.equal(heads, 1); assert.equal(removed, 1);
  } finally { feed.stop(); }
});

test("incomplete frontend downloads never become a reusable baseline and recover on retry", async () => {
  const old = { assetHash: "same", assetAnalysisSchemaVersion: __testables.ASSET_ANALYSIS_SCHEMA_VERSION,
    assetFiles: ["/_next/static/chunks/missing.js"], assetContents: {} };
  const next = { assetHash: "same", assetFiles: [...old.assetFiles] };
  assert.equal(__testables.hasCompleteAssetContents(old), false);
  await assert.rejects(__testables.hydrateAssetContents(next, old, {
    fetchAsset: async () => ({ ok: false }),
  }), /静态资源未完整/);
  assert.equal(next.assetContents, undefined);
  await __testables.hydrateAssetContents(next, old, {
    fetchAsset: async () => ({ ok: true, text: async () => 'const label="Factory configuration updated";' }),
  });
  assert.equal(__testables.hasCompleteAssetContents(next), true);
  assert.deepEqual(old.assetContents, {});
});

test("actual CAStore card boundaries retain FOMOX and dynamic airdrop while excluding FAQ", () => {
  const html = '<div data-ca-vault-card="true"><h3><span>FOMOX</span></h3><p>固定为 2 小时。</p></div>'
    + '<div data-ca-vault-card="true"><h3>动态空投</h3><p>按持仓分配</p></div><h3>什么是金库？</h3><p>问答说明</p>';
  const cards = __testables.extractCaStoreVaultSections(html, { url: "https://flap.sh/bnb/CAstore?lang=zh" });
  assert.deepEqual(cards.map(c => c.name), ["FOMOX", "动态空投"]);
  assert.equal(cards[0].description, "固定为 2 小时。");
  assert.equal(cards[1].description, "按持仓分配");
});

test("Vault Factory failed delivery retains baseline until successful retry", async () => {
  const address = "0x0000000000000000000000000000000000000001";
  const old = { name: "Gift", enabled: true, showInCAStore: true };
  const snapshot = { vaultFactories: { [address]: old } };
  const entries = [{ url: "https://flap.sh/bnb/CAstore", map: { [address]: { ...old, enabled: false } } }];
  let saves = 0;
  const options = { snapshot, roundVaultFactoryEntries: entries, saveSnapshotFn: () => saves++, appendHistoryFn: () => {} };
  const failed = await __testables.sendRoundVaultFactoryChange({ ...options, sendCardFn: async () => null });
  assert.equal(failed.sent, false);
  assert.equal(snapshot.vaultFactories[address].enabled, true);
  assert.equal(saves, 0);
  const sent = await __testables.sendRoundVaultFactoryChange({ ...options, sendCardFn: async () => "message-1" });
  assert.equal(sent.sent, true);
  assert.equal(snapshot.vaultFactories[address].enabled, false);
  assert.equal(saves, 1);
});
const {
  BNB_QUOTE_TOKEN,
  FACTORY_POOL_STATE_EVENT_TOPICS,
  FLAP_FACTORY_PROXY,
  QUOTE_TOKEN_CONFIGURATION_V2_EVENT_TOPIC,
  QUOTE_TOKEN_CONFIGURATION_EVENT_TOPIC,
  QUOTE_TOKEN_CREATION_DISABLED_EVENT_TOPIC,
  QUOTE_TOKEN_CREATION_DISABLED_SELECTOR,
  UPGRADED_EVENT_TOPIC,
  buildQuoteTokenCreationDisabledCall,
  buildQuoteTokenConfigurationCall,
  classifyFactoryPoolChange,
  createFactoryPoolState,
  decodeBooleanResult,
  decodeQuoteTokenConfiguration,
  extractBytecodeSelectors,
  extractFactoryLogCandidates,
  factoryPoolEventKey,
  ingestFactoryPoolEvent,
  mergePendingFactoryPoolChanges,
  migrateFactoryPoolState,
  loadFactoryPoolState,
  runFactoryPoolScan,
} = await import("./factory-pool-monitor.mjs");
const { compactFactoryPoolStateFile } = await import("./compact-factory-pool-state.mjs");
const {
  contractIntegritySubscriptionAddresses,
  createContractIntegrityState,
} = await import("./contract-integrity-monitor.mjs");

const BOOLEAN_FALSE_RESULT = `0x${"0".repeat(64)}`;
const BOOLEAN_TRUE_RESULT = `0x${"0".repeat(63)}1`;

function factoryGetterResult(method, params, configurationResult, creationDisabledResult = BOOLEAN_FALSE_RESULT) {
  if (method !== "eth_call") return null;
  return String(params[0]?.data || "").startsWith(QUOTE_TOKEN_CREATION_DISABLED_SELECTOR)
    ? creationDisabledResult
    : configurationResult;
}

test("default Flap polling interval remains fast and configurable", () => {
  assert.equal(__testables.CONFIG.pollIntervalMs, 1_000);
  assert.equal(__testables.CONFIG.factoryPoolMonitor.intervalMs, 1_000);
  assert.equal(__testables.CONFIG.factoryPoolMonitor.confirmations, 0);
  assert.equal(__testables.CONFIG.factoryPoolMonitor.catchupIntervalMs, 1_000);
  assert.equal(__testables.CONFIG.factoryPoolMonitor.catchupMaxBlocksPerRun, 2_000);
  assert.equal("historyConfigEventChunkBlocks" in __testables.CONFIG.factoryPoolMonitor, false);
  assert.deepEqual(__testables.FACTORY_BACKGROUND_TASK_ORDER, ["catchup", "assets"]);
  assert.equal(__testables.CONFIG.factoryPoolMonitor.wsEnabled, true);
  assert.deepEqual(__testables.CONFIG.factoryPoolMonitor.wsUrls, [
    "wss://bsc-rpc.publicnode.com",
    "wss://bsc.publicnode.com",
  ]);
  assert.equal(__testables.CONFIG.factoryPoolMonitor.wsBackfillBlocks, 10_000);
  assert.equal(__testables.CONFIG.safeProposalMonitor.intervalMs, 10_000);
  assert.equal(__testables.CONFIG.safeProposalMonitor.activeIntervalMs, 5_000);
});

test("Factory RPC hedging uses the first valid low-latency node", async () => {
  const originalFetch = globalThis.fetch;
  const originalUrls = __testables.CONFIG.bscRpcUrls;
  const originalHedgeDelay = __testables.CONFIG.factoryPoolMonitor.rpcHedgeDelayMs;
  __testables.CONFIG.bscRpcUrls = ["https://slow.rpc", "https://fast.rpc"];
  __testables.CONFIG.factoryPoolMonitor.rpcHedgeDelayMs = 50;
  __testables.resetBscRpcHealth();
  globalThis.fetch = async url => {
    const slow = String(url).includes("slow");
    await new Promise(resolve => setTimeout(resolve, slow ? 200 : 5));
    return {
      ok: true,
      status: 200,
      json: async () => ({ jsonrpc: "2.0", id: 1, result: slow ? "0x1" : "0x2" }),
    };
  };
  try {
    const startedAt = Date.now();
    const result = await __testables.bscRpcCall("eth_blockNumber", [], { requireResult: true });
    assert.equal(result, "0x2");
    assert.ok(Date.now() - startedAt < 180);
  } finally {
    globalThis.fetch = originalFetch;
    __testables.CONFIG.bscRpcUrls = originalUrls;
    __testables.CONFIG.factoryPoolMonitor.rpcHedgeDelayMs = originalHedgeDelay;
    __testables.resetBscRpcHealth();
  }
});

test("Historical eth_getLogs accepts one empty RPC without querying another", async () => {
  const originalFetch = globalThis.fetch;
  const originalUrls = __testables.CONFIG.bscRpcUrls;
  const originalHedgeDelay = __testables.CONFIG.factoryPoolMonitor.rpcHedgeDelayMs;
  const txHash = `0x${"ab".repeat(32)}`;
  __testables.CONFIG.bscRpcUrls = ["https://empty.rpc", "https://logs.rpc"];
  __testables.CONFIG.factoryPoolMonitor.rpcHedgeDelayMs = 50;
  __testables.resetBscRpcHealth();
  const queried = [];
  globalThis.fetch = async url => { queried.push(String(url)); return ({
    ok: true,
    status: 200,
    json: async () => ({
      jsonrpc: "2.0",
      id: 1,
      result: String(url).includes("empty") ? [] : [{
        transactionHash: txHash,
        logIndex: "0x0",
        blockNumber: "0x64",
        transactionIndex: "0x0",
      }],
    }),
  }); };
  try {
    const result = await __testables.executeBscGetLogsRequest([{ fromBlock: "0x64", toBlock: "0x64" }], {history:true});
    assert.deepEqual(result, []);
    assert.deepEqual(queried, ["https://empty.rpc"]);
  } finally {
    globalThis.fetch = originalFetch;
    __testables.CONFIG.bscRpcUrls = originalUrls;
    __testables.CONFIG.factoryPoolMonitor.rpcHedgeDelayMs = originalHedgeDelay;
    __testables.resetBscRpcHealth();
  }
});

test("Flap restart card can render before network baselines and shows failures", () => {
  const card = __testables.buildFlapRestartCard({ pages: {}, vaultFactories: {} },
    { pages: "pending", factory: "complete", integrity: "failed", safe: "disabled" }, { assets: {} });
  assert.equal(card.title, "Flap 监控已启动");
  assert.match(card.content, /完成 2\/3｜异常 1/);
  assert.match(card.content, /后台检查/);
  assert.equal(card.template, "orange");
  assert.ok(card.content.length < 460);
});

test("Factory getter call and five-word response preserve complete values", () => {
  const token = "0x1111111111111111111111111111111111111111";
  assert.equal(buildQuoteTokenConfigurationCall(token), `0x26ef20d5${"0".repeat(24)}${token.slice(2)}`);
  assert.equal(buildQuoteTokenCreationDisabledCall(token), `0x80718181${"0".repeat(24)}${token.slice(2)}`);
  const words = [1n, 2n, 3n, 4n, (1n << 255n) + 9n].map(value => value.toString(16).padStart(64, "0"));
  const decoded = decodeQuoteTokenConfiguration(`0x${words.join("")}`);
  assert.equal(decoded.configured, true);
  assert.equal(decoded.configurationPresent, true);
  assert.deepEqual(decoded.values, ["1", "2", "3", "4", ((1n << 255n) + 9n).toString()]);
  assert.equal(decoded.fields.length, 5);
  assert.equal(decodeBooleanResult(BOOLEAN_TRUE_RESULT), true);
  assert.equal(decodeBooleanResult(BOOLEAN_FALSE_RESULT), false);
  assert.equal(UPGRADED_EVENT_TOPIC, "0xbc7cd75a20ee27fd9adebab32041f755214dbc6bffa90cc0225b39da2e5c2d3b");
});

test("Factory implementation selector extraction ignores PUSH4 data constants", () => {
  assert.deepEqual(extractBytecodeSelectors("0x806326ef20d51461010063deadbeef00"), ["0x26ef20d5"]);
});

test("Factory ignores unknown events even when numeric words look like addresses", () => {
  const token = "0x2222222222222222222222222222222222222222";
  const candidates = extractFactoryLogCandidates({
    address: FLAP_FACTORY_PROXY,
    topics: [`0x${"99".repeat(32)}`, `0x${"0".repeat(60)}0120`],
    data: `0x${"0".repeat(24)}${token.slice(2)}`,
    transactionHash: `0x${"ab".repeat(32)}`,
    blockNumber: "0x64",
    logIndex: "0x0",
  });
  assert.deepEqual(candidates, []);
});

test("Factory pool change card keeps only readable asset status and full address", () => {
  const txHash = `0x${"12".repeat(32)}`;
  const implementation = "0x150103da235bc6caef37a7ca31373bbdf40ccd2e";
  const content = __testables.buildFactoryPoolMonitorContent({
    state: {
      proxy: FLAP_FACTORY_PROXY,
      currentImplementation: implementation,
      lastScannedBlock: 105,
      safeLatestBlock: 105,
      assets: { [BNB_QUOTE_TOKEN]: { configured: true, creationDisabled: false, effectiveEnabled: true } },
    },
    changes: [{
      type: "added",
      current: { quoteToken: BNB_QUOTE_TOKEN, name: "BNB", symbol: "BNB", configured: true, creationDisabled: false, effectiveEnabled: true, values: ["1", "20", "20", "0", "0"], lastTxHash: txHash, lastSeenBlock: 104 },
    }],
    implementationChange: null,
  });
  assert.match(content, /新增支持：BNB/);
  assert.match(content, /状态：支持创建/);
  assert.match(content, new RegExp(BNB_QUOTE_TOKEN));
  assert.doesNotMatch(content, new RegExp(FLAP_FACTORY_PROXY));
  assert.doesNotMatch(content, new RegExp(implementation));
  assert.doesNotMatch(content, new RegExp(txHash));
  assert.doesNotMatch(content, /区块|交易|Implementation|选择器/);
  assert.doesNotMatch(content, /字段 [1-5]:/);
  assert.doesNotMatch(content, /(^|\n)-\s/m);
  assert.match(content, /🟢 新增支持/);
  assert.match(content, /<font color='green'>状态：支持创建<\/font>/);
});

test("Factory pool change card sends immediately with full address while name is syncing", () => {
  const token = "0x5555555555555555555555555555555555555555";
  const content = __testables.buildFactoryPoolMonitorContent({
    state: {
      proxy: FLAP_FACTORY_PROXY,
      currentImplementation: "0x150103da235bc6caef37a7ca31373bbdf40ccd2e",
      headLastScannedBlock: 200,
      safeLatestBlock: 200,
      assets: { [token]: { quoteToken: token, configured: true, creationDisabled: true, effectiveEnabled: false } },
    },
    changes: [{ type: "added", current: { quoteToken: token, configured: true, creationDisabled: true, effectiveEnabled: false, lastSeenBlock: 199 } }],
    implementationChange: null,
  });
  assert.match(content, /新增支持：名称同步中/);
  assert.match(content, /状态：暂停创建/);
  assert.match(content, new RegExp(token));
});

test("Factory metadata enrichment patches the original card after first delivery", async () => {
  const token = "0x6666666666666666666666666666666666666666";
  const state = {
    proxy: FLAP_FACTORY_PROXY,
    currentImplementation: "0x150103da235bc6caef37a7ca31373bbdf40ccd2e",
    headLastScannedBlock: 300,
    safeLatestBlock: 300,
    assets: { [token]: { quoteToken: token, configured: true, creationDisabled: false, effectiveEnabled: true } },
  };
  const result = {
    state,
    changes: [{ type: "added", current: state.assets[token] }],
    implementationChange: null,
  };
  let patched = null;
  let saved = false;
  const outcome = await __testables.enrichFactoryPoolMetadataAfterSend({
    state,
    result,
    messageId: "om_test",
    title: "Flap Factory 底池资产链上变更",
    initialContent: "名称同步中",
    cardOpts: { mentionOpenId: "ou_test_recipient" },
    enrichFn: async targetState => {
      targetState.assets[token].name = "Fast Pool";
      targetState.assets[token].symbol = "FAST";
      targetState.assets[token].metadataSource = "onchain";
    },
    patchFn: async (...args) => { patched = args; },
    saveFn: () => { saved = true; },
  });
  assert.equal(outcome.patched, true);
  assert.equal(saved, true);
  assert.equal(patched[0], "om_test");
  assert.match(patched[2], /Fast Pool \(FAST\)/);
  assert.match(patched[2], new RegExp(token));
  assert.doesNotMatch(patched[2], /名称同步中/);
  assert.deepEqual(patched[5], { mentionOpenId: "ou_test_recipient" });
});

test("Factory asynchronous metadata failure does not patch or reject delivery flow", async () => {
  const token = "0x7777777777777777777777777777777777777777";
  const state = { assets: { [token]: { quoteToken: token, configured: true, creationDisabled: false, effectiveEnabled: true } } };
  let patchCalls = 0;
  const outcome = await __testables.scheduleFactoryPoolMetadataEnrichment({
    state,
    result: { state, changes: [{ type: "added", current: state.assets[token] }] },
    messageId: "om_test",
    title: "test",
    enrichFn: async () => { throw new Error("metadata unavailable"); },
    patchFn: async () => { patchCalls++; },
    saveFn: () => {},
  });
  assert.equal(outcome.patched, false);
  assert.equal(outcome.error.message, "metadata unavailable");
  assert.equal(patchCalls, 0);
});

test("Factory metadata enrichment skips completed assets without queue work or state writes", async () => {
  const token = "0x7979797979797979797979797979797979797979";
  const state = { assets: { [token]: { quoteToken: token, name: "Ready Pool", symbol: "READY", decimals: 18, configured: true, creationDisabled: false, effectiveEnabled: true } } };
  let enrichCalls = 0;
  let saveCalls = 0;
  const outcome = await __testables.scheduleFactoryPoolMetadataEnrichment({
    state,
    result: { state, changes: [] },
    enrichFn: async () => { enrichCalls++; },
    saveFn: () => { saveCalls++; },
  });
  assert.deepEqual(outcome, { patched: false, metadataChanged: false });
  assert.equal(enrichCalls, 0);
  assert.equal(saveCalls, 0);
});

test("Factory first delivery does not await metadata enrichment", async () => {
  const token = "0x8888888888888888888888888888888888888888";
  const asset = { quoteToken: token, configured: true, creationDisabled: false, effectiveEnabled: true, lastSeenBlock: 400 };
  const state = {
    proxy: FLAP_FACTORY_PROXY,
    currentImplementation: "0x150103da235bc6caef37a7ca31373bbdf40ccd2e",
    headLastScannedBlock: 400,
    safeLatestBlock: 400,
    assets: { [token]: asset },
    pendingChanges: [],
    pendingImplementationChange: null,
  };
  let metadataScheduled = false;
  const deliveryOrder = [];
  const delivery = __testables.checkFlapFactoryPools(state, {
    scanFn: async () => ({
      changed: true,
      changes: [{ type: "added", current: asset }],
      implementationChange: null,
      state,
    }),
    sendCardFn: async (_title, content) => {
      deliveryOrder.push("send");
      assert.match(content, /名称同步中/);
      assert.match(content, new RegExp(token));
      return "om_fast";
    },
    saveStateFn: () => { deliveryOrder.push("save"); },
    scheduleMetadataFn: () => {
      metadataScheduled = true;
      return new Promise(() => {});
    },
  });
  const outcome = await Promise.race([
    delivery,
    new Promise((_, reject) => setTimeout(() => reject(new Error("首发等待了名称任务")), 50)),
  ]);
  assert.equal(outcome.sent, true);
  assert.equal(metadataScheduled, true);
  assert.deepEqual(deliveryOrder, ["save", "save", "send", "save"]);
});

test("Factory token metadata uses the free GoPlus API response", async () => {
  const token = "0x3333333333333333333333333333333333333333";
  const result = await __testables.resolveFactoryPoolTokenMetadata([token], {
    apiUrl: "https://metadata.example/token",
    fetchFn: async url => {
      assert.match(String(url), new RegExp(token));
      return {
        ok: true,
        json: async () => ({ result: { [token]: { token_name: "USD Pool", token_symbol: "USDP" } } }),
      };
    },
    rpcBatchFn: async () => { throw new Error("并行链上结果不可用"); },
  });
  assert.deepEqual(result.metadata[token], { name: "USD Pool", symbol: "USDP", source: "goplus" });
});

test("Factory token metadata falls back to read-only ERC20 calls", async () => {
  const token = "0x4444444444444444444444444444444444444444";
  const encodeDynamicText = text => {
    const value = Buffer.from(text, "utf8").toString("hex");
    return `0x${32n.toString(16).padStart(64, "0")}${BigInt(value.length / 2).toString(16).padStart(64, "0")}${value.padEnd(64, "0")}`;
  };
  const result = await __testables.resolveFactoryPoolTokenMetadata([token], {
    apiUrl: "https://metadata.example/token",
    fetchFn: async () => ({ ok: false, status: 503 }),
    rpcBatchFn: async calls => {
      assert.equal(calls.length, 3);
      return [
        encodeDynamicText("Chain Pool"),
        `0x${Buffer.from("CHAIN").toString("hex").padEnd(64, "0")}`,
        `0x${18n.toString(16).padStart(64, "0")}`,
      ];
    },
  });
  assert.deepEqual(result.metadata[token], { name: "Chain Pool", symbol: "CHAIN", decimals: 18, source: "onchain" });
  assert.match(result.errors[0], /GoPlus: HTTP 503/);
});

test("Factory pending notification queue keeps unsent changes and deduplicates by address", () => {
  const token = "0x6666666666666666666666666666666666666666";
  const added = { type: "added", previous: null, current: { quoteToken: token, fingerprint: "first", configured: true, creationDisabled: false, effectiveEnabled: true } };
  const modified = { type: "modified", previous: added.current, current: { quoteToken: token, fingerprint: "second", configured: true, creationDisabled: false, effectiveEnabled: true } };
  const pending = mergePendingFactoryPoolChanges([added], [modified]);
  assert.equal(pending.length, 1);
  assert.equal(pending[0].type, "added");
  assert.equal(pending[0].current.fingerprint, "second");
  assert.equal(pending[0].previous, null);
});

test("Factory pending notification queue preserves pause and resume transitions", () => {
  const token = "0x6666666666666666666666666666666666666666";
  const active = { quoteToken: token, fingerprint: "active", configured: true, creationDisabled: false, effectiveEnabled: true };
  const paused = { ...active, fingerprint: "paused", creationDisabled: true, effectiveEnabled: false };
  const pending = mergePendingFactoryPoolChanges(
    [{ type: "paused", previous: active, current: paused }],
    [{ type: "resumed", previous: paused, current: active }],
  );
  assert.deepEqual(pending.map(change => change.type), ["paused", "resumed"]);
});

test("Factory realtime scan does not wait for Feishu delivery", async () => {
  const token = "0x6767676767676767676767676767676767676767";
  const asset = {
    quoteToken: token,
    fingerprint: "active",
    configured: true,
    creationDisabled: false,
    effectiveEnabled: true,
  };
  const state = {
    proxy: FLAP_FACTORY_PROXY,
    assets: { [token]: asset },
    pendingChanges: [],
    pendingImplementationChange: null,
  };
  let finishDelivery;
  const outcome = await __testables.checkFlapFactoryPools(state, {
    scanFn: async () => ({
      changed: true,
      changes: [{ type: "added", previous: null, current: asset }],
      implementationChange: null,
      state,
    }),
    sendCardFn: () => new Promise(resolve => { finishDelivery = resolve; }),
    saveStateFn: () => {},
    scheduleMetadataFn: async () => ({ patched: false }),
    awaitDelivery: false,
  });
  assert.equal(outcome.deliveryQueued, true);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(state.pendingChanges.length + state.sendingChanges.length, 1);
  finishDelivery("om_async");
  await new Promise(resolve => setImmediate(resolve));
});

test("Factory invalid Feishu credentials defer delivery without duplicating queue work", async () => {
  const token = "0x6868686868686868686868686868686868686868";
  const asset = {
    quoteToken: token,
    fingerprint: "active",
    configured: true,
    creationDisabled: false,
    effectiveEnabled: true,
  };
  const state = {
    proxy: FLAP_FACTORY_PROXY,
    assets: { [token]: asset },
    pendingChanges: [],
    pendingImplementationChange: null,
    sendingChanges: [],
    sendingImplementationChange: null,
  };
  const originalCredentials = [
    __testables.CONFIG.feishuAppId,
    __testables.CONFIG.feishuAppSecret,
    __testables.CONFIG.feishuChatId,
  ];
  __testables.CONFIG.feishuAppId = "cli_xxxx";
  __testables.CONFIG.feishuAppSecret = "your_app_secret_here";
  __testables.CONFIG.feishuChatId = "oc_xxxx";
  const scanFn = async () => ({
    changed: true,
    changes: [{ type: "added", previous: null, current: asset }],
    implementationChange: null,
    state,
  });
  try {
    const first = await __testables.checkFlapFactoryPools(state, { scanFn, saveStateFn: () => {} });
    const second = await __testables.checkFlapFactoryPools(state, { scanFn, saveStateFn: () => {} });
    assert.equal(first.deliveryDeferred, true);
    assert.equal(second.deliveryDeferred, true);
    assert.equal(state.pendingChanges.length, 1);
    assert.equal(state.pendingChanges[0].current.quoteToken, token);
    assert.deepEqual(state.sendingChanges, []);
  } finally {
    [
      __testables.CONFIG.feishuAppId,
      __testables.CONFIG.feishuAppSecret,
      __testables.CONFIG.feishuChatId,
    ] = originalCredentials;
  }
});

test("Factory configuration event extracts the complete quote token address", () => {
  const token = "0x21caef8a43163eea865baee23b9c2e327696a3bf";
  const candidates = extractFactoryLogCandidates({
    address: FLAP_FACTORY_PROXY,
    topics: [QUOTE_TOKEN_CONFIGURATION_EVENT_TOPIC],
    data: `0x${token.slice(2).padStart(64, "0")}${1n.toString(16).padStart(64, "0")}`,
    transactionHash: `0x${"12".repeat(32)}`,
    blockNumber: "0x6b616fa",
    logIndex: "0x1",
  });
  assert.equal(candidates.length, 1);
  assert.equal(candidates[0].quoteToken, token);
  assert.equal(candidates[0].topic0, QUOTE_TOKEN_CONFIGURATION_EVENT_TOPIC);
});

test("Factory v2 configuration and creation-disabled events extract the complete address", () => {
  const token = "0x205812cdbed920aff76c6580abd681a46d11efc7";
  const base = {
    address: FLAP_FACTORY_PROXY,
    transactionHash: `0x${"98".repeat(32)}`,
    blockNumber: "0x6b616fa",
    logIndex: "0x1",
  };
  const configuration = extractFactoryLogCandidates({
    ...base,
    topics: [QUOTE_TOKEN_CONFIGURATION_V2_EVENT_TOPIC],
    data: `0x${token.slice(2).padStart(64, "0")}${[1n, 35n, 35n, 7n, 0n].map(value => value.toString(16).padStart(64, "0")).join("")}`,
  });
  const paused = extractFactoryLogCandidates({
    ...base,
    topics: [QUOTE_TOKEN_CREATION_DISABLED_EVENT_TOPIC, `0x${token.slice(2).padStart(64, "0")}`],
    data: BOOLEAN_TRUE_RESULT,
  });
  assert.equal(configuration[0].quoteToken, token);
  assert.deepEqual({
    enabled: configuration[0].eventConfiguration.enabled,
    defaultCurve: configuration[0].eventConfiguration.defaultCurve,
    alternativeCurve: configuration[0].eventConfiguration.alternativeCurve,
    nativeToQuoteSwapType: configuration[0].eventConfiguration.nativeToQuoteSwapType,
    dexId: configuration[0].eventConfiguration.dexId,
  }, { enabled: 1, defaultCurve: 35, alternativeCurve: 35, nativeToQuoteSwapType: 7, dexId: 0 });
  assert.equal(paused[0].quoteToken, token);
  assert.equal(paused[0].selector, QUOTE_TOKEN_CREATION_DISABLED_SELECTOR);
  assert.equal(paused[0].eventDisabled, true);
});

test("Factory WSS event persists a complete candidate before getter verification", async () => {
  const token = "0x1212121212121212121212121212121212121212";
  const txHash = `0x${"ab".repeat(32)}`;
  const values = [1n, 35n, 34n, 7n, 2n];
  const getterResult = `0x${values.map(value => value.toString(16).padStart(64, "0")).join("")}`;
  const event = {
    address: FLAP_FACTORY_PROXY,
    topics: [QUOTE_TOKEN_CONFIGURATION_V2_EVENT_TOPIC],
    data: `0x${token.slice(2).padStart(64, "0")}${getterResult.slice(2)}`,
    transactionHash: txHash,
    blockNumber: "0x64",
    logIndex: "0x2",
  };
  const state = createFactoryPoolState();
  const lifecycle = [];
  let rpcCalls = 0;
  const result = await ingestFactoryPoolEvent({
    state,
    logEntry: event,
    source: "factory-wss",
    persistState: async persisted => {
      lifecycle.push("persist");
      const candidate = persisted.candidates[token];
      assert.equal(candidate.transactionHash, txHash);
      assert.equal(candidate.logIndex, 2);
      assert.equal(candidate.enabled, 1);
      assert.equal(candidate.defaultCurve, 35);
      assert.equal(candidate.alternativeCurve, 34);
      assert.equal(candidate.nativeToQuoteSwapType, 7);
      assert.equal(candidate.dexId, 2);
      assert.equal(candidate.source, "factory-wss");
      assert.ok(candidate.firstSeenAt);
      assert.ok(candidate.lastSeenAt);
    },
    rpcCall: async (method, params) => {
      rpcCalls++;
      lifecycle.push("eth_call");
      return factoryGetterResult(method, params, getterResult, BOOLEAN_FALSE_RESULT);
    },
  });
  assert.equal(lifecycle[0], "persist");
  assert.equal(result.processed, true);
  assert.equal(result.changes[0].type, "added");
  assert.equal(state.assets[token].enabled, 1);
  assert.equal(state.assets[token].disabled, false);
  assert.equal(state.assets[token].effectiveEnabled, true);
  assert.equal(state.assets[token].transactionHash, txHash);
  assert.equal(state.assets[token].logIndex, 2);
  assert.equal(state.assets[token].source, "factory-wss");
  assert.equal(factoryPoolEventKey(event), `${txHash}:2`);

  const duplicate = await ingestFactoryPoolEvent({
    state,
    logEntry: event,
    rpcCall: async () => { rpcCalls++; },
  });
  assert.equal(duplicate.duplicate, true);
  assert.equal(rpcCalls, 2);
});

test("Factory WSS disabled=false event marks a watched asset as resumed", async () => {
  const token = "0x3434343434343434343434343434343434343434";
  const values = [1n, 35n, 35n, 7n, 0n];
  const getterResult = `0x${values.map(value => value.toString(16).padStart(64, "0")).join("")}`;
  const state = createFactoryPoolState();
  state.assets[token] = {
    quoteToken: token,
    configured: true,
    enabled: 1,
    creationDisabled: true,
    disabled: true,
    effectiveEnabled: false,
    fields: values.map(value => `0x${value.toString(16).padStart(64, "0")}`),
    values: values.map(String),
    configurationFingerprint: "before",
    fingerprint: "paused",
  };
  const event = {
    address: FLAP_FACTORY_PROXY,
    topics: [QUOTE_TOKEN_CREATION_DISABLED_EVENT_TOPIC, `0x${token.slice(2).padStart(64, "0")}`],
    data: BOOLEAN_FALSE_RESULT,
    transactionHash: `0x${"cd".repeat(32)}`,
    blockNumber: "0x65",
    logIndex: "0x0",
  };
  const result = await ingestFactoryPoolEvent({
    state,
    logEntry: event,
    rpcCall: async (method, params) => factoryGetterResult(method, params, getterResult, BOOLEAN_FALSE_RESULT),
    persistState: async () => {},
  });
  assert.equal(result.item.eventDisabled, false);
  assert.equal(result.changes[0].type, "resumed");
  assert.equal(state.assets[token].disabled, false);
  assert.equal(state.assets[token].effectiveEnabled, true);
});

test("Factory WSS candidate remains pending while HTTP getter is behind the event", async () => {
  const token = "0x5656565656565656565656565656565656565656";
  const eventValues = [1n, 35n, 35n, 7n, 0n];
  const staleValues = [0n, 0n, 0n, 0n, 0n];
  const event = {
    address: FLAP_FACTORY_PROXY,
    topics: [QUOTE_TOKEN_CONFIGURATION_V2_EVENT_TOPIC],
    data: `0x${token.slice(2).padStart(64, "0")}${eventValues.map(value => value.toString(16).padStart(64, "0")).join("")}`,
    transactionHash: `0x${"56".repeat(32)}`,
    blockNumber: "0x66",
    logIndex: "0x0",
  };
  const state = createFactoryPoolState();
  const result = await ingestFactoryPoolEvent({
    state,
    logEntry: event,
    rpcCall: async (method, params) => factoryGetterResult(
      method,
      params,
      `0x${staleValues.map(value => value.toString(16).padStart(64, "0")).join("")}`,
      BOOLEAN_FALSE_RESULT,
    ),
    persistState: async () => {},
  });
  assert.equal(result.changes.length, 0);
  assert.equal(state.assets[token], undefined);
  assert.equal(state.candidates[token].pendingVerification, true);
  assert.match(state.candidates[token].lastVerifyError, /尚未同步/);
  assert.equal(state.candidates[token].enabled, 1);
});

test("parallel Factory WSS feeds subscribe together and queue duplicate logs once", async () => {
  class FakeWebSocket extends EventEmitter {
    static OPEN = 1;
    static instances = [];
    constructor(url) {
      super();
      this.url = url;
      this.readyState = FakeWebSocket.OPEN;
      this.sent = [];
      FakeWebSocket.instances.push(this);
    }
    send(value) { this.sent.push(JSON.parse(value)); }
    ping() {}
    close() { this.readyState = 3; this.emit("close", 1000, "test"); }
  }
  const event = {
    address: FLAP_FACTORY_PROXY,
    topics: [QUOTE_TOKEN_CONFIGURATION_V2_EVENT_TOPIC],
    data: "0x",
    transactionHash: `0x${"ef".repeat(32)}`,
    blockNumber: "0x66",
    logIndex: "0x1",
  };
  let processed = 0;
  const healthSnapshots = [];
  const queue = __testables.createFactoryPoolEventQueue({}, async () => {
    processed++;
    await new Promise(resolve => setImmediate(resolve));
    return { processed: true };
  });
  const feed = __testables.createFactoryPoolWsFeed({
    urls: ["wss://one.test", "wss://two.test"],
    proxy: FLAP_FACTORY_PROXY,
    topics: FACTORY_POOL_STATE_EVENT_TOPICS,
    onEvent: logEntry => queue.enqueue(logEntry, "factory-wss"),
    onStatus: health => healthSnapshots.push(health),
    WebSocketImpl: FakeWebSocket,
    logFn: () => {},
    reconnectBaseMs: 1,
  }).start();
  assert.equal(FakeWebSocket.instances.length, 2);
  for (const socket of FakeWebSocket.instances) {
    socket.emit("open");
    assert.deepEqual(socket.sent[0].params, ["logs", {
      address: FLAP_FACTORY_PROXY,
      topics: [FACTORY_POOL_STATE_EVENT_TOPICS],
    }]);
    socket.emit("message", JSON.stringify({ id: 1, result: `subscription-${socket.url}` }));
    socket.emit("message", JSON.stringify({ method: "eth_subscription", params: { subscription: `subscription-${socket.url}`, result: event } }));
  }
  await queue.drain();
  assert.equal(processed, 1);
  assert.equal(healthSnapshots.at(-1).subscribedCount, 2);
  assert.equal(healthSnapshots.at(-1).status, "healthy");
  assert.ok(healthSnapshots.at(-1).lastEventAt);
  FakeWebSocket.instances[0].emit("close", 1006, "lost");
  assert.equal(healthSnapshots.at(-1).status, "degraded");
  assert.equal(healthSnapshots.at(-1).subscribedCount, 1);
  FakeWebSocket.instances[1].emit("close", 1006, "lost");
  assert.equal(healthSnapshots.at(-1).status, "reconnecting");
  assert.equal(healthSnapshots.at(-1).subscribedCount, 0);
  await new Promise(resolve => setTimeout(resolve, 5));
  assert.equal(FakeWebSocket.instances.length, 4);
  for (const socket of FakeWebSocket.instances.slice(2)) {
    socket.emit('open');
    socket.emit('message', JSON.stringify({id: 1, result: 'reconnected-' + socket.url}));
  }
  assert.equal(feed.snapshot().subscribedCount, 2);
  FakeWebSocket.instances[0].emit('close', 1013, 'late timeout');
  FakeWebSocket.instances[0].emit('message', JSON.stringify({id: 1, result: 'stale-subscription'}));
  assert.equal(feed.snapshot().status, 'healthy');
  assert.equal(feed.snapshot().subscribedCount, 2);
  feed.stop();
});

test("generic Flap WSS feed supports address arrays without a topics filter", () => {
  class FakeWebSocket extends EventEmitter {
    static OPEN = 1;
    static instances = [];
    constructor(url) {
      super();
      this.url = url;
      this.readyState = FakeWebSocket.OPEN;
      this.sent = [];
      FakeWebSocket.instances.push(this);
    }
    send(value) { this.sent.push(JSON.parse(value)); }
    ping() {}
    close() { this.readyState = 3; }
  }
  const addresses = [`0x${"11".repeat(20)}`, `0x${"22".repeat(20)}`];
  const feed = __testables.createFactoryPoolWsFeed({
    urls: ["wss://integrity.test"],
    proxy: addresses,
    topics: [],
    WebSocketImpl: FakeWebSocket,
    logFn: () => {},
  }).start();
  FakeWebSocket.instances[0].emit("open");
  assert.deepEqual(FakeWebSocket.instances[0].sent[0].params, ["logs", { address: addresses }]);
  feed.stop();
});

test("Factory WSS startup backfill scans the configured short window in RPC-safe chunks", async () => {
  const calls = [];
  const events = [{
    address: FLAP_FACTORY_PROXY,
    topics: [QUOTE_TOKEN_CONFIGURATION_V2_EVENT_TOPIC],
    data: "0x",
    transactionHash: `0x${"12".repeat(32)}`,
    blockNumber: "0x2710",
    logIndex: "0x0",
  }];
  const queued = [];
  const result = await __testables.backfillFactoryPoolFeedEvents({
    enqueue: async (event, source) => queued.push({ event, source }),
  }, 5_000, async (method, params) => {
    calls.push({ method, params });
    if (method === "eth_blockNumber") return "0x2710";
    if (method === "eth_getLogs") return events;
    throw new Error(method);
  }, FLAP_FACTORY_PROXY);
  assert.equal(result.fromBlock, 5_001);
  assert.equal(result.latest, 10_000);
  assert.equal(result.eventCount, 1);
  assert.equal(result.chunkCount, 3);
  assert.deepEqual(calls.slice(1).map(call => [call.params[0].fromBlock, call.params[0].toBlock]), [
    ["0x1389", "0x1b58"],
    ["0x1b59", "0x2328"],
    ["0x2329", "0x2710"],
  ]);
  for (const call of calls.slice(1)) {
    assert.equal(call.params[0].address, FLAP_FACTORY_PROXY);
    assert.deepEqual(call.params[0].topics, [FACTORY_POOL_STATE_EVENT_TOPICS]);
  }
  assert.equal(queued[0].source, "factory-wss-backfill");
});

test("Factory WSS startup backfill automatically splits an RPC-limited range", async () => {
  const ranges = [];
  const result = await __testables.backfillFactoryPoolFeedEvents({ enqueue: async () => {} }, 1_000, async (method, params) => {
    if (method === "eth_blockNumber") return "0x3e8";
    const from = Number.parseInt(params[0].fromBlock, 16);
    const to = Number.parseInt(params[0].toBlock, 16);
    ranges.push([from, to]);
    if (to - from + 1 > 250) throw new Error("exceed maximum block range: 250");
    return [];
  }, FLAP_FACTORY_PROXY, 1_000);
  assert.equal(result.fromBlock, 1);
  assert.equal(result.latest, 1_000);
  assert.equal(result.chunkCount, 4);
  assert.deepEqual(ranges.filter(([from, to]) => to - from + 1 <= 250), [
    [1, 250], [251, 500], [501, 750], [751, 1_000],
  ]);
});

test('Factory startup backfill retries fixed bounds after cooldown and resumes after restart', async () => {
  let now = 1_000, fail = true, headCalls = 0;
  const state = { wssHealth: { backfill: {} } }, ranges = [];
  const options = { blocks: 500, chunkBlocks: 200, now: () => now,
    savePatch: async patch => { Object.assign(state.wssHealth.backfill, patch); },
    rpcCall: async (method, params) => {
      if (method === 'eth_blockNumber') { headCalls++; return '0x3e8'; }
      const range = [Number(params[0].fromBlock), Number(params[0].toBlock)]; ranges.push(range);
      if (fail && range[0] === 701) throw Error('RPC operation deadline exceeded');
      return [];
    } };
  let run = __testables.createFactoryPoolBackfillRunner(state, { enqueue: async () => {} }, options);
  assert.equal(await run(), true);
  assert.equal(state.wssHealth.backfill.nextBlock, 701);
  await run();
  assert.equal(state.wssHealth.backfill.status, 'failed');
  assert.equal(state.wssHealth.backfill.nextBlock, 701);
  assert.equal(state.wssHealth.backfill.chunkBlocks, 100);
  assert.equal(await run(), false);
  run = __testables.createFactoryPoolBackfillRunner(state, { enqueue: async () => {} }, options);
  now += 30_000; fail = false;
  await run(); await run(); await run();
  assert.equal(state.wssHealth.backfill.status, 'completed');
  assert.equal(state.wssHealth.backfill.lastError, '');
  assert.equal(state.wssHealth.backfill.nextBlock, 1001);
  assert.equal(headCalls, 1);
  assert.deepEqual(ranges, [[501,700],[701,900],[701,800],[801,900],[901,1000]]);
  assert.equal(await run(), false);
});

test('Factory backfill is single-flight and does not commit a failed event delivery', async () => {
  let now = 0, release, blocked = true;
  const state = { wssHealth: { backfill: {} } };
  const run = __testables.createFactoryPoolBackfillRunner(state, { enqueue: async () => {
    if (blocked) { await new Promise(resolve => { release = resolve; }); throw Error('queue write failed'); }
  } }, { blocks: 100, chunkBlocks: 100, now: () => now,
    savePatch: async patch => Object.assign(state.wssHealth.backfill, patch),
    rpcCall: async method => method === 'eth_blockNumber' ? '0x64' : [{ transactionHash: '0x1', blockHash: '0x2', blockNumber: '0x64', logIndex: '0x0' }] });
  const first = run();
  while (!release) await new Promise(resolve => setImmediate(resolve));
  assert.equal(await run(), false);
  release(); await first;
  assert.equal(state.wssHealth.backfill.nextBlock, 1);
  assert.equal(state.wssHealth.backfill.status, 'failed');
  blocked = false; now = 30_000; await run();
  assert.equal(state.wssHealth.backfill.status, 'completed');
  assert.equal(state.wssHealth.backfill.eventCount, 1);
});

test("Factory change classifier distinguishes all five business states", () => {
  const active = { configured: true, creationDisabled: false, effectiveEnabled: true };
  const paused = { configured: true, creationDisabled: true, effectiveEnabled: false };
  const disabled = { configured: false, creationDisabled: false, effectiveEnabled: false };
  assert.equal(classifyFactoryPoolChange(null, active), "added");
  assert.equal(classifyFactoryPoolChange(active, { ...active, configurationFingerprint: "new" }), "modified");
  assert.equal(classifyFactoryPoolChange(active, paused), "paused");
  assert.equal(classifyFactoryPoolChange(paused, active), "resumed");
  assert.equal(classifyFactoryPoolChange(active, disabled), "disabled");
  assert.equal(classifyFactoryPoolChange(null, disabled), "disabled");
});

test("Factory schema migration removes historical state and preserves assets", () => {
  const token = "0x205812cdbed920aff76c6580abd681a46d11efc7";
  const migrated = migrateFactoryPoolState({
    schemaVersion: 6,
    headLastScannedBlock: 100,
    historyStateEventCursor: 1,
    historyConfigEventCursor: 1,
    sendingChanges: [{
      type: "added",
      previous: null,
      current: { quoteToken: token, fingerprint: "legacy", configured: true },
    }],
    assets: {
      [token]: {
        quoteToken: token,
        enabled: true,
        configured: true,
        values: ["1", "35", "35", "7", "0"],
        fields: [1n, 35n, 35n, 7n, 0n].map(value => `0x${value.toString(16).padStart(64, "0")}`),
        fingerprint: "legacy",
      },
    },
  });
  assert.equal(migrated.schemaVersion, 12);
  assert.equal("historyStateEventCursor" in migrated, false);
  assert.equal("historyConfigEventCursor" in migrated, false);
  assert.equal(migrated.pendingChanges.length, 1);
  assert.deepEqual(migrated.sendingChanges, []);
  assert.equal(migrated.assets[token].configured, true);
  assert.equal(migrated.assets[token].creationDisabled, false);
  assert.equal(migrated.assets[token].effectiveEnabled, true);
  assert.equal(migrated.assets[token].enabled, 1);
  assert.equal(migrated.assets[token].defaultCurve, 35);
  assert.equal(migrated.assets[token].disabled, false);
  assert.deepEqual(migrated.recentEvents, {});
  assert.equal(migrated.wssHealth.status, "disabled");
  assert.equal(migrated.wssHealth.backfill.status, "idle");
});

test("Factory state compactor streams away exploded candidates and keeps assets and cursors", async () => {
  const directory = mkdtempSync(join(tmpdir(), "flap-factory-state-"));
  const input = join(directory, "oversized.json");
  const output = join(directory, "factory-pool-state.json");
  const token = "0x3333333333333333333333333333333333333333";
  const candidates = {};
  for (let index = 0; index < 5_000; index++) {
    const address = `0x${index.toString(16).padStart(40, "0")}`;
    candidates[address] = {
      quoteToken: address,
      pendingVerification: true,
      sources: [{ source: "transaction", selector: "0x12345678" }],
    };
  }
  writeFileSync(input, JSON.stringify({
    schemaVersion: 8,
    proxy: FLAP_FACTORY_PROXY,
    latestBlock: 200,
    safeLatestBlock: 200,
    headLastScannedBlock: 199,
    lastScannedBlock: 198,
    historyBackwardLogCursor: 1,
    candidates,
    relatedSelectors: { "0x12345678": { quoteTokens: Object.keys(candidates) } },
    assets: {
      [token]: {
        quoteToken: token,
        configured: true,
        creationDisabled: false,
        effectiveEnabled: true,
        values: ["1", "37", "37", "7", "0"],
      },
    },
    pendingImplementationChange: { previous: "0x1111111111111111111111111111111111111111", current: "0x2222222222222222222222222222222222222222" },
  }), "utf-8");
  try {
    const result = await compactFactoryPoolStateFile(input, output);
    const compacted = JSON.parse(readFileSync(output, "utf-8"));
    assert.equal(result.assets, 1);
    assert.equal(result.candidates, 1);
    assert.ok(result.outputBytes < result.inputBytes / 10);
    assert.equal(compacted.headLastScannedBlock, 199);
    assert.equal(compacted.lastScannedBlock, 198);
    assert.ok(compacted.assets[token]);
    assert.ok(compacted.candidates[token]);
    assert.equal("historyBackwardLogCursor" in compacted, false);
    assert.equal("relatedSelectors" in compacted, false);
    assert.ok(compacted.pendingImplementationChange);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("Factory state loader rejects oversized files before JSON parsing", () => {
  const directory = mkdtempSync(join(tmpdir(), "flap-factory-guard-"));
  const input = join(directory, "factory-pool-state.json");
  try {
    writeFileSync(input, "{}");
    truncateSync(input, 17 * 1024 * 1024);
    assert.equal(statSync(input).size, 17 * 1024 * 1024);
    assert.throws(() => loadFactoryPoolState(input), /状态文件过大/);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("Factory scanner resumes from its cursor, verifies event assets and stays idempotent", async () => {
  const token = "0x3333333333333333333333333333333333333333";
  const txHash = `0x${"cd".repeat(32)}`;
  const implementation = "0x150103da235bc6caef37a7ca31373bbdf40ccd2e";
  const state = createFactoryPoolState();
  Object.assign(state, {
    deploymentBlock: 100,
    deploymentDetection: "test",
    deploymentTxChecked: true,
    lastScannedBlock: 104,
  });
  const getterResult = `0x${[1n, 2n, 3n, 4n, 5n].map(value => value.toString(16).padStart(64, "0")).join("")}`;
  const rpcCall = async (method, params) => {
    if (method === "eth_chainId") return "0x38";
    if (method === "eth_blockNumber") return "0x70";
    if (method === "eth_getStorageAt") return `0x${"0".repeat(24)}${implementation.slice(2)}`;
    if (method === "eth_getCode") return "0x8063aabbccdd146100";
    if (method === "eth_getLogs") {
      const filter = params[0];
      const from = Number.parseInt(filter.fromBlock, 16);
      const to = Number.parseInt(filter.toBlock, 16);
      return from <= 105 && to >= 105 ? [{
        address: FLAP_FACTORY_PROXY,
        topics: [QUOTE_TOKEN_CONFIGURATION_V2_EVENT_TOPIC],
        data: `0x${token.slice(2).padStart(64, "0")}${[1n, 2n, 3n, 4n, 5n].map(value => value.toString(16).padStart(64, "0")).join("")}`,
        transactionHash: txHash,
        blockNumber: "0x69",
        logIndex: "0x0",
      }] : [];
    }
    if (method === "eth_call") return factoryGetterResult(method, params, getterResult);
    throw new Error(`unexpected RPC method ${method}`);
  };
  const config = { confirmations: 5, realtimeMaxBlocksPerRun: 20, assetRefreshPerRun: 10 };
  const first = await runFactoryPoolScan({ state, rpcCall, config });
  assert.equal(state.lastScannedBlock, 107);
  assert.equal(state.assets[token].configured, true);
  assert.equal(state.assets[token].creationDisabled, false);
  assert.equal(state.assets[token].effectiveEnabled, true);
  assert.deepEqual(state.assets[token].values, ["1", "2", "3", "4", "5"]);
  assert.equal(first.changes.length, 1);
  state.assets[token].name = "Test Pool";
  state.assets[token].symbol = "TEST";
  state.assets[token].metadataSource = "goplus";
  const second = await runFactoryPoolScan({ state, rpcCall, config });
  assert.equal(second.changes.length, 0);
  assert.equal(state.assets[token].name, "Test Pool");
  assert.equal(state.assets[token].symbol, "TEST");
  assert.equal(state.assets[token].metadataSource, "goplus");
  assert.equal("processedTransactions" in state, false);
  assert.ok(state.candidates[token].sources.length >= 1);
  assert.equal("relatedSelectors" in state, false);
});

test("Factory scanner locates deployment block and creation transaction automatically", async () => {
  const state = createFactoryPoolState();
  const creationHash = `0x${"ef".repeat(32)}`;
  const deployer = "0x4444444444444444444444444444444444444444";
  const implementation = "0x5555555555555555555555555555555555555555";
  const rpcCall = async (method, params) => {
    if (method === "eth_chainId") return "0x38";
    if (method === "eth_blockNumber") return "0x70";
    if (method === "eth_getCode") {
      if (params[0].toLowerCase() === implementation) return "0x8063aabbccdd146100";
      return Number.parseInt(params[1], 16) >= 100 ? "0x6000" : "0x";
    }
    if (method === "eth_getStorageAt") return `0x${"0".repeat(24)}${implementation.slice(2)}`;
    if (method === "eth_getLogs") return [];
    if (method === "eth_getBlockByNumber") {
      const blockNumber = Number.parseInt(params[0], 16);
      return {
        hash: `0x${blockNumber.toString(16).padStart(64, "0")}`,
        transactions: params[1] && blockNumber === 100 ? [{ hash: creationHash, from: deployer, to: null, input: "0x" }] : [],
      };
    }
    if (method === "eth_getTransactionReceipt") return { contractAddress: FLAP_FACTORY_PROXY };
    if (method === "eth_getTransactionByHash") return null;
    throw new Error(`unexpected RPC method ${method}`);
  };
  await runFactoryPoolScan({
    state,
    rpcCall,
    config: { confirmations: 5, deepHistoryBlockScan: false, historyLogChunkBlocks: 20, assetRefreshPerRun: 1 },
  });
  assert.equal(state.deploymentBlock, 100);
  assert.equal(state.deploymentDetection, "eth_getCode-binary-search");
  assert.equal(state.deploymentTxHash, creationHash);
  assert.equal(state.deployer, deployer);
});

test("Factory realtime fast path scans configuration events without full blocks or transactions", async () => {
  const token = "0x7777777777777777777777777777777777777777";
  const implementation = "0x8888888888888888888888888888888888888888";
  const state = createFactoryPoolState();
  Object.assign(state, {
    deploymentBlock: 1,
    deploymentTxChecked: true,
    deploymentDetection: "test",
    currentImplementation: implementation,
    lastScannedBlock: 100,
  });
  const requestedBlocks = [];
  const getterResult = `0x${[1n, 9n, 8n, 7n, 6n].map(value => value.toString(16).padStart(64, "0")).join("")}`;
  const rpcCall = async (method, params) => {
    if (method === "eth_chainId") return "0x38";
    if (method === "eth_blockNumber") return "0x3ed";
    if (method === "eth_getStorageAt") return `0x${"0".repeat(24)}${implementation.slice(2)}`;
    if (method === "eth_getLogs") {
      assert.deepEqual(params[0].topics, [FACTORY_POOL_STATE_EVENT_TOPICS]);
      return [{
        address: FLAP_FACTORY_PROXY,
        topics: [QUOTE_TOKEN_CONFIGURATION_EVENT_TOPIC],
        data: `0x${token.slice(2).padStart(64, "0")}${1n.toString(16).padStart(64, "0")}`,
        transactionHash: `0x${"34".repeat(32)}`,
        blockNumber: "0x3e8",
        logIndex: "0x0",
      }];
    }
    if (method === "eth_call") return factoryGetterResult(method, params, getterResult);
    if (method === "eth_getBlockByNumber") {
      requestedBlocks.push(Number.parseInt(params[0], 16));
      throw new Error("实时快通道不应读取完整区块");
    }
    if (method === "eth_getTransactionByHash") throw new Error("实时快通道不应读取关联交易");
    throw new Error(`unexpected RPC method ${method}`);
  };
  const result = await runFactoryPoolScan({
    state,
    rpcCall,
    config: { confirmations: 5, scanRealtime: true, scanCatchup: false, scanHistory: false, realtimeMaxBlocksPerRun: 20, assetRefreshPerRun: 1 },
  });
  assert.equal(state.headLastScannedBlock, 1000);
  assert.equal(state.lastScannedBlock, 100);
  assert.equal(state.assets[token].effectiveEnabled, true);
  assert.equal(result.changes.length, 1);
  assert.deepEqual(requestedBlocks, []);
});

test("Factory realtime fast path rescans the latest blocks without duplicate changes", async () => {
  const implementation = "0x8888888888888888888888888888888888888888";
  const state = createFactoryPoolState();
  Object.assign(state, {
    deploymentBlock: 1,
    deploymentTxChecked: true,
    deploymentDetection: "test",
    currentImplementation: implementation,
    headLastScannedBlock: 1000,
    lastScannedBlock: 1000,
  });
  const logRanges = [];
  const rpcCall = async (method, params) => {
    if (method === "eth_chainId") return "0x38";
    if (method === "eth_blockNumber") return "0x3e8";
    if (method === "eth_getStorageAt") return `0x${"0".repeat(24)}${implementation.slice(2)}`;
    if (method === "eth_getLogs") {
      logRanges.push({
        from: Number.parseInt(params[0].fromBlock, 16),
        to: Number.parseInt(params[0].toBlock, 16),
      });
      return [];
    }
    throw new Error(`unexpected RPC method ${method}`);
  };
  const result = await runFactoryPoolScan({
    state,
    rpcCall,
    config: {
      confirmations: 0,
      scanRealtime: true,
      scanFallback: false,
      scanCatchup: false,
      scanHistory: false,
      realtimeMaxBlocksPerRun: 20,
      realtimeRescanBlocks: 5,
      assetRefreshPerRun: 0,
    },
  });
  assert.deepEqual(logRanges, [{ from: 996, to: 1000 }]);
  assert.equal(state.headLastScannedBlock, 1000);
  assert.deepEqual(result.changes, []);
  assert.equal(result.changed, false);
});

test("Factory pending candidate survives a failed getter and succeeds on the next realtime scan", async () => {
  const token = "0x4545454545454545454545454545454545454545";
  const implementation = "0x150103da235bc6caef37a7ca31373bbdf40ccd2e";
  const txHash = `0x${"45".repeat(32)}`;
  const state = createFactoryPoolState();
  Object.assign(state, {
    deploymentBlock: 1,
    deploymentTxChecked: true,
    deploymentDetection: "test",
    currentImplementation: implementation,
    headLastScannedBlock: 99,
    lastScannedBlock: 99,
  });
  const getterResult = `0x${[1n, 35n, 35n, 7n, 0n].map(value => value.toString(16).padStart(64, "0")).join("")}`;
  let latestBlock = 100;
  let failGetter = true;
  const lifecycle = [];
  const rpcCall = async (method, params) => {
    if (method === "eth_chainId") return "0x38";
    if (method === "eth_blockNumber") return `0x${latestBlock.toString(16)}`;
    if (method === "eth_getStorageAt") return `0x${"0".repeat(24)}${implementation.slice(2)}`;
    if (method === "eth_getCode") return "0x8063aabbccdd146100";
    if (method === "eth_getLogs") {
      if (latestBlock > 100) return [];
      return [{
        address: FLAP_FACTORY_PROXY,
        topics: [QUOTE_TOKEN_CONFIGURATION_V2_EVENT_TOPIC],
        data: `0x${token.slice(2).padStart(64, "0")}${[1n, 35n, 35n, 7n, 0n].map(value => value.toString(16).padStart(64, "0")).join("")}`,
        transactionHash: txHash,
        blockNumber: "0x64",
        logIndex: "0x0",
      }];
    }
    if (method === "eth_call") {
      lifecycle.push("eth_call");
      if (failGetter) throw new Error("temporary getter failure");
      return factoryGetterResult(method, params, getterResult, BOOLEAN_FALSE_RESULT);
    }
    throw new Error(`unexpected RPC method ${method}`);
  };
  const config = {
    confirmations: 0,
    scanRealtime: true,
    scanCatchup: false,
    scanHistory: false,
    assetRefreshPerRun: 0,
  };
  const first = await runFactoryPoolScan({
    state,
    rpcCall,
    config,
    persistState: async persistedState => {
      lifecycle.push("persist");
      assert.equal(persistedState.candidates[token].lastTxHash, txHash);
      assert.equal(persistedState.candidates[token].lastSourceBlock, 100);
    },
  });
  assert.equal(lifecycle[0], "persist");
  assert.equal(first.changes.length, 0);
  assert.equal(state.headLastScannedBlock, 100);
  assert.equal(state.candidates[token].pendingVerification, true);
  assert.match(state.candidates[token].lastVerifyError, /temporary getter failure/);
  assert.equal(state.verificationHealth.failingCount, 1);
  assert.match(state.lastError, /候选复核失败/);

  failGetter = false;
  latestBlock = 101;
  const second = await runFactoryPoolScan({ state, rpcCall, config, persistState: async () => {} });
  assert.equal(second.changes.length, 1);
  assert.equal(second.changes[0].type, "added");
  assert.equal(state.candidates[token].pendingVerification, false);
  assert.equal(state.candidates[token].lastVerifyError, "");
  assert.equal(state.verificationHealth.failingCount, 0);
  assert.equal(state.lastError, "");
});

test("Factory realtime and asset refresh scans merge cursors assets and notifications", async () => {
  const realtimeToken = "0x1111111111111111111111111111111111111111";
  const backgroundToken = "0x2222222222222222222222222222222222222222";
  const state = createFactoryPoolState();
  state.latestBlock = 100;
  state.headLastScannedBlock = 100;
  const sentContents = [];
  let realtimeEntered;
  let backgroundEntered;
  const realtimeReady = new Promise(resolve => { realtimeEntered = resolve; });
  const backgroundReady = new Promise(resolve => { backgroundEntered = resolve; });
  const scanFn = async ({ state: working, config }) => {
    const realtime = config.scanRealtime;
    if (realtime) {
      realtimeEntered();
      await backgroundReady;
    } else {
      backgroundEntered();
      await realtimeReady;
    }
    const token = realtime ? realtimeToken : backgroundToken;
    const asset = {
      quoteToken: token,
      configured: true,
      creationDisabled: false,
      effectiveEnabled: true,
      fingerprint: realtime ? "realtime" : "background",
      lastVerifiedAtMs: realtime ? 200 : 150,
    };
    working.assets[token] = asset;
    working.candidates[token] = {
      quoteToken: token,
      pendingVerification: false,
      lastVerifyAttemptAtMs: asset.lastVerifiedAtMs,
      sources: [],
    };
    if (realtime) {
      working.latestBlock = 200;
      working.headLastScannedBlock = 200;
    } else {
      working.lastScannedBlock = 150;
    }
    return {
      changed: true,
      changes: [{ type: "added", previous: null, current: asset }],
      implementationChange: null,
      state: working,
    };
  };
  const common = {
    scanFn,
    sendCardFn: async (_title, content) => {
      sentContents.push(content);
      return `om_${sentContents.length}`;
    },
    saveStateFn: () => {},
    scheduleMetadataFn: async () => ({ patched: false }),
  };
  await Promise.all([
    __testables.checkFlapFactoryPools(state, { ...common, scanConfig: { scanRealtime: true, scanAssets: false } }),
    __testables.checkFlapFactoryPools(state, { ...common, scanConfig: { scanRealtime: false, scanAssets: true } }),
  ]);
  assert.equal(state.headLastScannedBlock, 200);
  assert.equal(state.lastScannedBlock, 150);
  assert.ok(state.assets[realtimeToken]);
  assert.ok(state.assets[backgroundToken]);
  assert.ok(sentContents.length >= 1);
  const delivered = sentContents.join("\n");
  assert.match(delivered, new RegExp(realtimeToken));
  assert.match(delivered, new RegExp(backgroundToken));
});

test("Factory state merge prefers newer chain data and never regresses cursors", () => {
  const token = "0x3333333333333333333333333333333333333333";
  const target = createFactoryPoolState();
  Object.assign(target, {
    latestBlock: 200,
    headLastScannedBlock: 200,
    lastScannedBlock: 200,
    assets: {
      [token]: { quoteToken: token, fingerprint: "new", lastVerifiedBlock: 200, lastVerifiedAtMs: 100 },
    },
  });
  const stale = structuredClone(target);
  stale.assets[token] = { quoteToken: token, fingerprint: "stale", lastVerifiedBlock: 199, lastVerifiedAtMs: 999 };
  __testables.mergeFactoryPoolScanState(target, stale);
  assert.equal(target.assets[token].fingerprint, "new");

  const staleCursor = structuredClone(target);
  staleCursor.headLastScannedBlock = 199;
  staleCursor.lastScannedBlock = 199;
  __testables.mergeFactoryPoolScanState(target, staleCursor);
  assert.equal(target.headLastScannedBlock, 200);
  assert.equal(target.lastScannedBlock, 200);
});

test("Factory realtime state event discovers paused QQQB with its current on-chain configuration", async () => {
  const token = "0x205812cdbed920aff76c6580abd681a46d11efc7";
  const implementation = "0x150103da235bc6caef37a7ca31373bbdf40ccd2e";
  const state = createFactoryPoolState();
  Object.assign(state, {
    deploymentBlock: 1,
    deploymentTxChecked: true,
    deploymentDetection: "test",
    currentImplementation: implementation,
    headLastScannedBlock: 999,
    lastScannedBlock: 999,
  });
  const getterResult = `0x${[1n, 35n, 35n, 7n, 0n].map(value => value.toString(16).padStart(64, "0")).join("")}`;
  const rpcCall = async (method, params) => {
    if (method === "eth_chainId") return "0x38";
    if (method === "eth_blockNumber") return "0x3ed";
    if (method === "eth_getStorageAt") return `0x${"0".repeat(24)}${implementation.slice(2)}`;
    if (method === "eth_getCode") return "0x8063aabbccdd146100";
    if (method === "eth_getLogs") {
      assert.deepEqual(params[0].topics, [FACTORY_POOL_STATE_EVENT_TOPICS]);
      return [{
        address: FLAP_FACTORY_PROXY,
        topics: [QUOTE_TOKEN_CREATION_DISABLED_EVENT_TOPIC, `0x${token.slice(2).padStart(64, "0")}`],
        data: BOOLEAN_TRUE_RESULT,
        transactionHash: `0x${"78".repeat(32)}`,
        blockNumber: "0x3e8",
        logIndex: "0x0",
      }];
    }
    if (method === "eth_call") return factoryGetterResult(method, params, getterResult, BOOLEAN_TRUE_RESULT);
    if (method === "eth_getBlockByNumber") throw new Error("实时状态事件快通道不应读取完整区块");
    if (method === "eth_getTransactionByHash") throw new Error("实时状态事件快通道不应读取关联交易");
    throw new Error(`unexpected RPC method ${method}`);
  };
  const result = await runFactoryPoolScan({
    state,
    rpcCall,
    config: { confirmations: 5, scanRealtime: true, scanCatchup: false, scanHistory: false, assetRefreshPerRun: 0 },
  });
  assert.equal(result.changes.length, 1);
  assert.equal(result.changes[0].type, "added");
  assert.deepEqual(state.assets[token].values, ["1", "35", "35", "7", "0"]);
  assert.equal(state.assets[token].configured, true);
  assert.equal(state.assets[token].creationDisabled, true);
  assert.equal(state.assets[token].effectiveEnabled, false);
});

test("Factory realtime path preserves rapid pause and resume events", async () => {
  const token = "0x7070707070707070707070707070707070707070";
  const implementation = "0x150103da235bc6caef37a7ca31373bbdf40ccd2e";
  const state = createFactoryPoolState();
  const fields = [1n, 20n, 20n, 0n, 0n].map(value => `0x${value.toString(16).padStart(64, "0")}`);
  const configurationFingerprint = createHash("sha256").update(fields.join(":")).digest("hex");
  const activeFingerprint = createHash("sha256").update(`${configurationFingerprint}:0`).digest("hex");
  state.assets[token] = {
    quoteToken: token,
    configured: true,
    configurationPresent: true,
    creationDisabled: false,
    effectiveEnabled: true,
    fields,
    values: ["1", "20", "20", "0", "0"],
    configurationFingerprint,
    fingerprint: activeFingerprint,
  };
  Object.assign(state, {
    deploymentBlock: 1,
    deploymentTxChecked: true,
    deploymentDetection: "test",
    currentImplementation: implementation,
    headLastScannedBlock: 999,
    lastScannedBlock: 999,
  });
  const getterResult = `0x${[1n, 20n, 20n, 0n, 0n].map(value => value.toString(16).padStart(64, "0")).join("")}`;
  const rpcCall = async (method, params) => {
    if (method === "eth_chainId") return "0x38";
    if (method === "eth_blockNumber") return "0x3e8";
    if (method === "eth_getStorageAt") return `0x${"0".repeat(24)}${implementation.slice(2)}`;
    if (method === "eth_getLogs") return [BOOLEAN_TRUE_RESULT, BOOLEAN_FALSE_RESULT].map((data, index) => ({
      address: FLAP_FACTORY_PROXY,
      topics: [QUOTE_TOKEN_CREATION_DISABLED_EVENT_TOPIC, `0x${token.slice(2).padStart(64, "0")}`],
      data,
      transactionHash: `0x${"72".repeat(32)}`,
      transactionIndex: "0x1",
      blockNumber: "0x3e8",
      logIndex: `0x${index.toString(16)}`,
    }));
    if (method === "eth_call") return factoryGetterResult(method, params, getterResult, BOOLEAN_FALSE_RESULT);
    throw new Error(`unexpected RPC method ${method}`);
  };
  const result = await runFactoryPoolScan({
    state,
    rpcCall,
    config: { confirmations: 0, scanRealtime: true, scanCatchup: false, scanHistory: false, assetRefreshPerRun: 0 },
  });
  assert.deepEqual(result.changes.map(change => change.type), ["paused", "resumed"]);
  assert.equal(state.assets[token].effectiveEnabled, true);
});

test("Factory real TSLAB event fixture preserves configuration and resume evidence", () => {
  const fixture = JSON.parse(readFileSync(new URL("./fixtures/factory-pool-events.json", import.meta.url), "utf-8")).tslab;
  const token = fixture.quoteToken.toLowerCase();
  const configuration = extractFactoryLogCandidates({
    address: FLAP_FACTORY_PROXY,
    topics: [fixture.configuration.topic0],
    data: `0x${token.slice(2).padStart(64, "0")}${fixture.configuration.values
      .map(value => BigInt(value).toString(16).padStart(64, "0")).join("")}`,
    transactionHash: fixture.configuration.transactionHash,
    blockNumber: `0x${fixture.configuration.blockNumber.toString(16)}`,
    logIndex: "0x0",
  });
  const resumed = extractFactoryLogCandidates({
    address: FLAP_FACTORY_PROXY,
    topics: [fixture.creationResumed.topic0, `0x${token.slice(2).padStart(64, "0")}`],
    data: BOOLEAN_FALSE_RESULT,
    transactionHash: fixture.creationResumed.transactionHash,
    blockNumber: `0x${fixture.creationResumed.blockNumber.toString(16)}`,
    logIndex: "0x1",
  });
  assert.equal(configuration[0].quoteToken, token);
  assert.equal(configuration[0].txHash, fixture.configuration.transactionHash);
  assert.equal(configuration[0].blockNumber, fixture.configuration.blockNumber);
  assert.equal(resumed[0].quoteToken, token);
  assert.equal(resumed[0].txHash, fixture.creationResumed.transactionHash);
  assert.equal(resumed[0].blockNumber, fixture.creationResumed.blockNumber);
});

test("Factory asset refresh detects a paused asset resuming without scanning blocks", async () => {
  const token = "0x431a3bee82e2ca41e49895cbece5bb0f76a89b7a";
  const state = createFactoryPoolState();
  Object.assign(state, {
    deploymentBlock: 1,
    deploymentTxChecked: true,
    deploymentDetection: "test",
    headLastScannedBlock: 1000,
    lastScannedBlock: 1000,
    assets: {
      [token]: {
        quoteToken: token,
        configured: true,
        creationDisabled: true,
        effectiveEnabled: false,
        values: ["1", "34", "34", "7", "0"],
        configurationFingerprint: "apple-config",
        fingerprint: "paused",
      },
    },
  });
  const getterResult = `0x${[1n, 34n, 34n, 7n, 0n].map(value => value.toString(16).padStart(64, "0")).join("")}`;
  const rpcCall = async (method, params) => {
    if (method === "eth_chainId") return "0x38";
    if (method === "eth_blockNumber") return "0x3e8";
    if (method === "eth_call") return factoryGetterResult(method, params, getterResult, BOOLEAN_FALSE_RESULT);
    if (method === "eth_getLogs" || method === "eth_getBlockByNumber") throw new Error("资产复核不应扫描区块");
    throw new Error(`unexpected RPC method ${method}`);
  };
  const result = await runFactoryPoolScan({
    state,
    rpcCall,
    config: {
      confirmations: 0,
      scanRealtime: false,
      scanCatchup: false,
      scanAssets: true,
      assetRefreshPerRun: 1,
    },
  });
  assert.equal(result.changes[0].type, "resumed");
  assert.equal(state.assets[token].creationDisabled, false);
  assert.equal(state.assets[token].effectiveEnabled, true);
});

test("Factory partial scan failure preserves and later sends an Apple resume notification", async () => {
  const token = "0x431a3bee82e2ca41e49895cbece5bb0f76a89b7a";
  const paused = {
    quoteToken: token,
    configured: true,
    creationDisabled: true,
    effectiveEnabled: false,
    values: ["1", "34", "34", "7", "0"],
  };
  const resumed = { ...paused, creationDisabled: false, effectiveEnabled: true };
  const state = {
    ...createFactoryPoolState(),
    assets: { [token]: paused },
    pendingChanges: [],
    pendingImplementationChange: null,
  };
  let saveCalls = 0;
  await assert.rejects(__testables.checkFlapFactoryPools(state, {
    scanFn: async ({ state: targetState }) => {
      targetState.assets[token] = resumed;
      throw new Error("later fallback failed");
    },
    saveStateFn: () => { saveCalls++; },
    scheduleMetadataFn: async () => ({ patched: false }),
  }), /later fallback failed/);
  assert.equal(saveCalls, 1);
  assert.equal(state.pendingChanges.length, 1);
  assert.equal(state.pendingChanges[0].type, "resumed");

  let sentContent = "";
  const result = await __testables.checkFlapFactoryPools(state, {
    scanFn: async () => ({ changed: false, changes: [], implementationChange: null, state }),
    sendCardFn: async (_title, content) => {
      sentContent = content;
      return "om_apple_resume";
    },
    saveStateFn: () => { saveCalls++; },
    scheduleMetadataFn: async () => ({ patched: false }),
  });
  assert.equal(result.sent, true);
  assert.match(sentContent, /恢复创建：名称同步中/);
  assert.match(sentContent, /状态：支持创建/);
  assert.match(sentContent, new RegExp(token));
  assert.deepEqual(state.pendingChanges, []);
});

test("Factory catchup advances with only configuration events and no full blocks", async () => {
  const state = createFactoryPoolState();
  Object.assign(state, {
    deploymentBlock: 1,
    deploymentTxChecked: true,
    deploymentDetection: "test",
    headLastScannedBlock: 1000,
    lastScannedBlock: 100,
    historyStateEventCursor: 1,
  });
  const logRanges = [];
  let fullBlockRequests = 0;
  const rpcCall = async (method, params) => {
    if (method === "eth_chainId") return "0x38";
    if (method === "eth_blockNumber") return "0x3ed";
    if (method === "eth_getLogs") {
      logRanges.push({
        from: Number.parseInt(params[0].fromBlock, 16),
        to: Number.parseInt(params[0].toBlock, 16),
        topics: params[0].topics,
      });
      return [];
    }
    if (method === "eth_getBlockByNumber") {
      fullBlockRequests++;
      throw new Error("配置事件连续补扫不应读取完整区块");
    }
    throw new Error(`unexpected RPC method ${method}`);
  };
  await runFactoryPoolScan({
    state,
    rpcCall,
    config: {
      confirmations: 5,
      scanRealtime: false,
      scanCatchup: true,
      scanHistory: false,
      catchupMaxBlocksPerRun: 200,
    },
  });
  assert.equal(state.lastScannedBlock, 300);
  assert.deepEqual(logRanges, [{ from: 101, to: 300, topics: [FACTORY_POOL_STATE_EVENT_TOPICS] }]);
  assert.equal(fullBlockRequests, 0);
  assert.ok(state.lastCatchupRunAt);
});

test("shared Flap asset-only page changes are summarized into one site-wide notification", () => {
  const notifications = [
    {
      url: "https://flap.sh/bnb/CAstore",
      title: "Flap 页面变更",
      template: "red",
      changes: [
        "📦 前端资源变更： 不变 28 | 修改 2",
        "🔇 构建噪音： 1 文件 4 处 (webpack-3790dbebac76c2a6.js)",
      ],
      meta: {
        assetStats: { unchanged: 28, renamed: 0, modified: 2, added: 0, removed: 0, noiseFiles: 1, noiseCount: 4, substantiveFiles: 1, substantiveCount: 2, substantiveFileNames: ["webpack-3790dbebac76c2a6.js"] },
        textChangeCount: 0,
        textChanges: [],
        i18nChangeCount: 0,
        i18nDiffs: [],
        caStoreVaultDiffs: [],
      },
      snapshotUpdate: { key: "castore", features: { marker: "castore" } },
    },
    {
      url: "https://flap.sh/launch",
      title: "Flap 页面变更",
      template: "red",
      changes: [
        "📦 前端资源变更： 不变 20 | 修改 2",
        "🔇 构建噪音： 1 文件 4 处 (webpack-3790dbebac76c2a6.js)",
      ],
      meta: {
        assetStats: { unchanged: 20, renamed: 0, modified: 2, added: 0, removed: 0, noiseFiles: 1, noiseCount: 4, substantiveFiles: 1, substantiveCount: 2, substantiveFileNames: ["webpack-3790dbebac76c2a6.js"] },
        textChangeCount: 0,
        textChanges: [],
        i18nChangeCount: 0,
        i18nDiffs: [],
        caStoreVaultDiffs: [],
      },
      snapshotUpdate: { key: "launch", features: { marker: "launch" } },
    },
  ];

  const grouped = __testables.coalesceFlapNotifications(notifications);

  assert.equal(grouped.length, 1);
  assert.equal(grouped[0].title, "Flap 全站前端资源变更");
  assert.equal(grouped[0].url, "https://flap.sh");
  assert.match(grouped[0].changes.join("\n"), /影响页面 2 个/);
  assert.match(grouped[0].changes.join("\n"), /https:\/\/flap\.sh\/bnb\/CAstore/);
  assert.match(grouped[0].changes.join("\n"), /https:\/\/flap\.sh\/launch/);
  assert.match(grouped[0].content, /\[\/bnb\/CAstore\]\(https:\/\/flap\.sh\/bnb\/CAstore\)/);
  assert.equal(grouped[0].useFullDiffForAi, undefined);
  assert.equal(grouped[0].skipAi, undefined);
  assert.equal(grouped[0].snapshotUpdates.length, 2);
});

test("specific Flap page content changes remain page-level notifications", () => {
  const notifications = [
    {
      url: "https://flap.sh/bnb/CAstore",
      title: "Flap 页面变更",
      template: "red",
      changes: ["🏦 CAstore 金库内容变更：", "  🟢 新增金库: Gift Vault"],
      meta: {
        assetStats: null,
        textChangeCount: 0,
        textChanges: [],
        i18nChangeCount: 0,
        i18nDiffs: [],
        caStoreVaultDiffs: [{ type: "added", name: "Gift Vault" }],
      },
      snapshotUpdate: { key: "castore", features: { marker: "castore" } },
    },
    {
      url: "https://flap.sh/launch",
      title: "Flap 页面变更",
      template: "red",
      changes: ["📦 前端资源变更： 不变 20 | 修改 2"],
      meta: {
        assetStats: { unchanged: 20, renamed: 0, modified: 2, added: 0, removed: 0, noiseFiles: 0, noiseCount: 0, substantiveFiles: 1, substantiveCount: 1, substantiveFileNames: ["webpack-3790dbebac76c2a6.js"] },
        textChangeCount: 0,
        textChanges: [],
        i18nChangeCount: 0,
        i18nDiffs: [],
        caStoreVaultDiffs: [],
      },
      snapshotUpdate: { key: "launch", features: { marker: "launch" } },
    },
  ];

  const grouped = __testables.coalesceFlapNotifications(notifications);

  assert.equal(grouped.length, 2);
  assert.equal(grouped[0].title, "Flap 页面变更");
  assert.equal(grouped[0].url, "https://flap.sh/bnb/CAstore");
  assert.equal(grouped[1].title, "Flap 全站前端资源变更");
});

test("shared resource diffs are extracted and coalesced even when one page has CAstore changes", () => {
  const sharedMeta = {
    assetStats: {
      unchanged: 20,
      modified: 2,
      renamed: 1,
      substantiveFileNames: ["1094-58c02e471cdb0fcb.js", "webpack-41b2e37c796e2aae.js"],
      substantiveAssetPaths: ["/_next/static/chunks/1094-58c02e471cdb0fcb.js", "/_next/static/chunks/webpack-41b2e37c796e2aae.js"],
      semanticProfile: __testables.buildAssetSemanticProfile([
        "/_next/static/chunks/1094-58c02e471cdb0fcb.js",
        "/_next/static/chunks/webpack-41b2e37c796e2aae.js",
      ]),
      configDiffs: [
        { field: "enabled", oldVal: "(新增)", newVal: "!0", file: "1094-58c02e471cdb0fcb.js" },
        { field: "showInCAStore", oldVal: "(新增)", newVal: "!1", file: "1094-58c02e471cdb0fcb.js" },
      ],
      jsTextDiffs: [
        { type: "added", text: "you can still view its tax info while indexing.", file: "1094-58c02e471cdb0fcb.js" },
      ],
      vaultDiffs: [],
    },
    textChangeCount: 0,
    textChanges: [],
    i18nChangeCount: 0,
    i18nDiffs: [],
    caStoreVaultDiffs: [],
  };
  const notifications = [
    {
      url: "https://flap.sh/bnb/CAstore",
      title: "Flap 页面变更",
      template: "red",
      changes: ["🏦 CAstore 金库内容变更：", "  🔴 移除金库: Hot Vaults / Perpetual Short Vault", "📦 前端资源变更：修改 2", "🔧 配置参数变更："],
      meta: {
        ...JSON.parse(JSON.stringify(sharedMeta)),
        caStoreVaultDiffs: [{ type: "removed", area: "Hot Vaults", name: "Perpetual Short Vault", oldDescription: "A BNB-margin short-only vault." }],
      },
      snapshotUpdate: { key: "castore", features: {} },
    },
    ...["https://flap.sh/create", "https://flap.sh/launch"].map((url, i) => ({
      url,
      title: "Flap 页面变更",
      template: "red",
      changes: ["📦 前端资源变更：修改 2", "🔧 配置参数变更："],
      meta: JSON.parse(JSON.stringify(sharedMeta)),
      snapshotUpdate: { key: `p${i}`, features: {} },
    })),
  ];

  const grouped = __testables.coalesceFlapNotifications(notifications);

  assert.equal(grouped.length, 2);
  assert.equal(grouped[0].url, "https://flap.sh/bnb/CAstore");
  assert.equal(grouped[0].meta.assetStats, null);
  assert.equal(grouped[0].meta.caStoreVaultDiffs.length, 1);
  assert.equal(grouped[1].title, "Flap 全站前端资源变更");
  assert.equal(grouped[1].url, "https://flap.sh");
  assert.equal(grouped[1].snapshotUpdates.length, 3);
});

test("asset notifications containing business keywords stay page-level", () => {
  const notifications = [
    {
      url: "https://flap.sh/bnb/CAstore",
      title: "Flap 页面变更",
      template: "red",
      changes: [
        "📦 前端资源变更： 不变 28 | 修改 2",
        "📝 vault-page.js (2 处实质变更)",
        "  + New Vault fee rate",
      ],
      meta: {
        assetStats: {
          unchanged: 28,
          renamed: 0,
          modified: 2,
          added: 0,
          removed: 0,
          noiseFiles: 0,
          noiseCount: 0,
          substantiveFiles: 1,
          substantiveCount: 2,
          substantiveFileNames: ["vault-page.js"],
          configDiffs: [],
          vaultDiffs: [],
          jsTextDiffs: [],
        },
        textChangeCount: 0,
        textChanges: [],
        i18nChangeCount: 0,
        i18nDiffs: [],
        caStoreVaultDiffs: [],
      },
      snapshotUpdate: { key: "castore", features: { marker: "castore" } },
    },
  ];

  const grouped = __testables.coalesceFlapNotifications(notifications);

  assert.equal(grouped.length, 1);
  assert.equal(grouped[0].title, "Flap 页面变更");
  assert.equal(grouped[0].url, "https://flap.sh/bnb/CAstore");
});

test("shared business resource diffs across pages are coalesced into one site-wide notification", () => {
  const sharedMeta = {
    assetStats: {
      unchanged: 28,
      renamed: 2,
      modified: 2,
      added: 0,
      removed: 0,
      noiseFiles: 0,
      noiseCount: 0,
      substantiveFiles: 2,
      substantiveCount: 10,
      substantiveFileNames: ["8101-025ad0379fc93d08.js", "webpack-fcd3cb604bdd2e6d.js"],
      configDiffs: [
        { field: "fees", oldVal: "(新增)", newVal: "void", file: "8101-025ad0379fc93d08.js" },
        { field: "maxFeePerGas", oldVal: "(新增)", newVal: "void", file: "8101-025ad0379fc93d08.js" },
      ],
      vaultDiffs: [],
      jsTextDiffs: [
        { type: "added", text: "Create an account and generate a wallet", file: "8101-025ad0379fc93d08.js" },
      ],
    },
    textChangeCount: 0,
    textChanges: [],
    i18nChangeCount: 0,
    i18nDiffs: [],
    caStoreVaultDiffs: [],
  };
  const notifications = ["https://flap.sh/bnb/CAstore", "https://flap.sh/create", "https://flap.sh/launch"].map((url, i) => ({
    url,
    title: "Flap 页面变更",
    template: "red",
    changes: ["📦 前端资源变更： 不变 28 | 重命名 2 | 修改 2", "🔧 配置参数变更：", "  fees: (新增) → void"],
    meta: JSON.parse(JSON.stringify(sharedMeta)),
    snapshotUpdate: { key: `p${i}`, features: { marker: i } },
  }));

  const grouped = __testables.coalesceFlapNotifications(notifications);

  assert.equal(grouped.length, 1);
  assert.equal(grouped[0].title, "Flap 全站前端资源变更");
  assert.equal(grouped[0].url, "https://flap.sh");
  assert.doesNotMatch(grouped[0].content, /结论摘要|证据详情|本地初筛/);
  assert.match(grouped[0].content, /\*\*资源统计\*\*[\s\S]*不变 28 \/ 重命名 2 \/ 修改 2 \/ 新增 0 \/ 移除 0/);
  assert.match(grouped[0].content, /<font color="green">新增文案<\/font>: <font color="green">Create an account and generate a wallet<\/font>/);
  assert.match(grouped[0].content, /Create an account and generate a wallet/);
  assert.match(grouped[0].content, /fees：<font color="red">\(新增\)<\/font> → <font color="green">void<\/font>/);
  assert.doesNotMatch(grouped[0].content, /8101-025ad0379fc93d08\.js/);
  assert.doesNotMatch(grouped[0].content, /AI 分析异步生成中/);
  assert.equal(grouped[0].skipBusinessPriorityTitle, true);
  assert.equal(grouped[0].useFullDiffForAi, undefined);
  assert.equal(grouped[0].skipAi, undefined);
  assert.equal(grouped[0].snapshotUpdates.length, 3);
});

test("Flap asset extraction explains SVG paths Tailwind utilities and style pseudo configs as UI signals", () => {
  const oldFeatures = {
    assetHash: "old-assets",
    assetContents: {
      "8625-aaa.js": {
        path: "/_next/static/chunks/8625-aaa.js",
        contentHash: "old",
        strings: ["stable shared copy for diff matching"],
      },
    },
  };
  const newFeatures = {
    assetHash: "new-assets",
    assetContents: {
      "8625-aaa.js": {
        path: "/_next/static/chunks/8625-aaa.js",
        contentHash: "new",
        strings: [
          "stable shared copy for diff matching",
          "M7 0.583984L11.9587 2.28634C12.2356 2.38143 12.4212 2.64208 12.4212 2.93497V6.99935C12.4212 9.18164 11.2444 11.1949 9.3413 12.2654L7 13.583Z",
          "absolute bottom-2 left-1/2 -translate-x-1/2",
          "absolute right-4 top-4 rounded-sm opacity-70 ring-offset-background transition-opacity hover:opacity-100 focus:outline-none focus:ring-2 focus:ring-ring focus:ring-offset-2 disabled:pointer-events-none",
          "disabled:pointer-events-none",
          "peer-disabled:cursor-not-allowed peer-disabled:opacity-70 text-[12px] font-medium leading-[18px] text-white/80",
          "group-hover/nav-dropdown:visible group-focus-within/nav-dropdown:opacity-100 max-[375px]:hidden min-[1400px]:flex",
          "[--ui20-chamfer-bg:#000000] hover:[--ui20-chamfer-bg:#D0FF00]",
          "[&_[data-radix-scroll-area-viewport]>div]:!block [&_[data-radix-scroll-area-viewport]>div]:!min-w-0",
        ],
      },
    },
  };

  const { changes, meta } = __testables.diffFeatures(oldFeatures, newFeatures);
  const payload = JSON.stringify({ changes, meta });

  assert.deepEqual(meta.assetStats.configDiffs, []);
  assert.deepEqual(meta.assetStats.jsTextDiffs, []);
  assert.equal(meta.assetStats.substantiveFiles, 0);
  assert.equal(meta.assetStats.noiseFiles, 1);
  assert(meta.assetStats.uiStyleDiffs.length > 0);
  assert(meta.assetStats.uiStyleDiffs.some(d => d.category === "icon"));
  assert(meta.assetStats.uiStyleDiffs.some(d => d.category === "disabled"));
  assert(meta.assetStats.uiStyleDiffs.some(d => d.category === "responsive"));
  assert(meta.assetStats.uiStyleDiffs.some(d => d.category === "component"));
  assert(meta.assetStats.uiStyleDiffs.some(d => d.contextLabel === "顶部导航/下拉菜单"));
  assert(meta.assetStats.uiStyleDiffs.some(d => d.contextLabel === "代币创建表单控件"));
  assert(meta.assetStats.uiStyleDiffs.some(d => d.contextLabel === "弹窗/下拉层/滚动区"));

  const content = __testables.buildCardBriefing(
    "https://flap.sh/create",
    meta.assetStats,
    0,
    0,
    [],
    [],
    [],
  );

  assert.doesNotMatch(content, /UI\/样式信号/);
  assert.doesNotMatch(content, /禁用态交互|图标\/矢量|响应式布局|组件样式变量/);
  assert.match(content, /\*\*资源统计\*\*[\s\S]*修改 1/);
  assert.doesNotMatch(content, /完整资源\/UI\/实现信号见 Diff 详情/);
  assert.doesNotMatch(content, /意图判断/);
  assert.doesNotMatch(content, /M7 0\.583984/);
  assert.doesNotMatch(content, /absolute bottom-2/);
  assert.doesNotMatch(content, /disabled:pointer-events-none/);
});

test("minified code fragments are folded into intent signals instead of readable copy", () => {
  const oldFeatures = {
    assetHash: "old-assets",
    assetContents: {
      "8625.js": {
        path: "/_next/static/chunks/8625.js",
        contentHash: "old",
        strings: [
          "stable shared copy for diff matching",
          "),n}}},provides:function(n){n.generateAbstractMask=function(n){var t,a,e,i,o,s,f,c,l=n.children,u=n.attributes,m=n.main,d=n.mask,b=n.maskId,p=n.transform,v=m.width,g=m.icon",
          ")&&e.USE_PROFILES,eA=!1!==e.ALLOW_ARIA_ATTR,ex=!1!==e.ALLOW_DATA_ATTR,eS=e.ALLOW_UNKNOWN_PROTOCOLS||!1,eC=!1!==e.ALLOW_SELF_CLOSE_IN_ATTR,eP=e.SAFE_FOR_TEMPLATES||!1",
          "!==e.toLowerCase(),R=e=>!!(e&&(z(e.vault)||z(e.vaultFactory))),H=e=>e.tax?",
          ",X(t.change))})]})})(),t.showTaxInfo&&o&&(0,r.jsxs)(",
          ",label:V(t.dividendBps,Z(e.dividendBadge,",
          "{swapOpacity:undefined}",
        ],
      },
    },
  };
  const newFeatures = {
    assetHash: "new-assets",
    assetContents: {
      "8625.js": {
        path: "/_next/static/chunks/8625.js",
        contentHash: "new",
        strings: [
          "stable shared copy for diff matching",
          "),n}}},provides:function(n){n.generateAbstractMask=function(n){var t,a,e,i,o,s,f,c,l=n.children,u=n.attributes,m=n.main,d=n.mask,p=n.maskId,b=n.transform,v=m.width,g=m.icon",
          ")&&e.USE_PROFILES,eA=!1!==e.ALLOW_ARIA_ATTR,ex=!1!==e.ALLOW_DATA_ATTR,eS=e.ALLOW_UNKNOWN_PROTOCOLS||!1,eP=!1!==e.ALLOW_SELF_CLOSE_IN_ATTR,eC=e.SAFE_FOR_TEMPLATES||!1",
          "!==e.toLowerCase(),H=e=>!!(e&&(V(e.vault)||V(e.vaultFactory))),R=e=>e.tax?",
          ",Q(t.change))})]})})(),t.showTaxInfo&&o&&(0,r.jsxs)(",
          ",label:z(t.dividendBps,Z(e.dividendBadge,",
          "{swapOpacity:!1}",
          "you can still view its tax info while indexing.",
        ],
      },
    },
  };

  const { changes, meta } = __testables.diffFeatures(oldFeatures, newFeatures);
  const content = __testables.buildCardBriefing(
    "https://flap.sh/create",
    meta.assetStats,
    0,
    0,
    [],
    [],
    [],
  );
  const payload = JSON.stringify({ changes, meta, content });

  assert.equal(meta.assetStats.jsTextDiffs.length, 1);
  assert.equal(meta.assetStats.jsTextDiffs[0].text, "you can still view its tax info while indexing.");
  assert(meta.assetStats.codeIntentDiffs.length > 0);
  assert.deepEqual(meta.assetStats.configDiffs.filter(d => d.field === "swapOpacity"), []);
  assert.doesNotMatch(content, /实现意图信号/);
  assert.doesNotMatch(content, /税费\/税务信息|Vault\/金库判定|分红参数|安全\/富文本白名单/);
  assert.match(content, /you can still view its tax info while indexing\./);
  assert.doesNotMatch(payload, /generateAbstractMask/);
  assert.doesNotMatch(content, /USE_PROFILES|showTaxInfo&&o|dividendBps,Z|!==e\.toLowerCase|generateAbstractMask/);
  assert.doesNotMatch(content, /swapOpacity/);
});

test("structured shared resource diffs coalesce even when semantic page routes differ", () => {
  const configDiffs = [
    { field: "dividendBps", oldVal: "100", newVal: "200", file: "8625-3a0e67b3310b1e9a.js" },
  ];
  const jsTextDiffs = [
    { type: "added", text: "you can still view its tax info while indexing.", file: "8625-3a0e67b3310b1e9a.js" },
  ];
  const makeNotification = (url, route, key) => {
    const paths = [
      "/_next/static/chunks/8625-3a0e67b3310b1e9a.js",
      `/_next/static/chunks/app/${route}/page-${key}.js`,
    ];
    return {
      url,
      title: "Flap 页面变更",
      template: "red",
      changes: ["📦 前端资源变更：修改 2", "🔧 配置参数变更：1"],
      meta: {
        assetStats: {
          unchanged: 20,
          renamed: 0,
          modified: 2,
          added: 0,
          removed: 0,
          noiseFiles: 0,
          noiseCount: 0,
          substantiveFiles: 2,
          substantiveCount: 2,
          substantiveFileNames: ["8625-3a0e67b3310b1e9a.js", `page-${key}.js`],
          substantiveAssetPaths: paths,
          semanticProfile: __testables.buildAssetSemanticProfile(paths, { configDiffs, jsTextDiffs, vaultDiffs: [] }),
          configDiffs,
          vaultDiffs: [],
          jsTextDiffs,
        },
        textChangeCount: 0,
        textChanges: [],
        i18nChangeCount: 0,
        i18nDiffs: [],
        caStoreVaultDiffs: [],
      },
      snapshotUpdate: { key, features: {} },
    };
  };

  const grouped = __testables.coalesceFlapNotifications([
    makeNotification("https://flap.sh/bnb/CAstore", "[chain]/CAstore", "castore"),
    makeNotification("https://flap.sh/launch", "launch", "launch"),
    makeNotification("https://flap.sh/create", "create", "create"),
  ]);

  assert.equal(grouped.length, 1);
  assert.equal(grouped[0].title, "Flap 全站前端资源变更");
  assert.equal(grouped[0].url, "https://flap.sh");
  assert.equal(grouped[0].snapshotUpdates.length, 3);
});

test("same Flap business change coalesces even when page chunks and UI impact differ", () => {
  const jsTextDiffs = [
    { type: "added", text: ", you can still view its fee info while indexing.", file: "page-placeholder.js" },
    { type: "removed", text: "DiamondPulse Tail-Cut Vault", file: "page-placeholder.js" },
  ];
  const codeIntentDiffs = [
    { type: "added", key: "dividend", label: "分红参数", intent: "可能调整 dividendBps、分红徽标或分红展示逻辑", evidence: "dividendBps / dividendBadge", file: "main-app-c72dc75351f84185.js" },
    { type: "added", key: "dividend", label: "分红参数", intent: "可能调整 dividendBps、分红徽标或分红展示逻辑", evidence: "dividendBps / dividendBadge", file: "main-app-c72dc75351f84185.js" },
    { type: "removed", key: "dividend", label: "分红参数", intent: "可能调整 dividendBps、分红徽标或分红展示逻辑", evidence: "dividendBps / dividendBadge", file: "main-app-4a134b52bf8b81e0.js" },
    { type: "removed", key: "dividend", label: "分红参数", intent: "可能调整 dividendBps、分红徽标或分红展示逻辑", evidence: "dividendBps / dividendBadge", file: "main-app-4a134b52bf8b81e0.js" },
  ];
  const makeUiDiffs = (count, files) => Array.from({ length: count }, (_, i) => ({
    type: i % 2 ? "removed" : "added",
    category: "layout",
    label: "布局定位",
    intent: "调整组件位置、对齐或层级",
    evidence: "absolute / top / right / bottom / translate",
    contextKey: i >= 2 ? "wallet-connect" : "unknown",
    contextLabel: i >= 2 ? "钱包连接控件" : "未定位具体组件",
    contextConfidence: i >= 2 ? "高" : "低",
    file: files[i % files.length],
  }));
  const makeNotification = ({ url, key, pageRoute, pageFile, uiCount, uiFiles }) => {
    const assetPaths = [
      "/_next/static/chunks/3092-8887ce94f4aa5d3e.js",
      "/_next/static/chunks/5437-ad8495d6a7676030.js",
      `/_next/static/chunks/app/${pageRoute}/${pageFile}`,
      "/_next/static/css/2dfb716651435e0a.css",
      "/_next/static/chunks/main-app-4a134b52bf8b81e0.js",
      "/_next/static/chunks/webpack-597e0b49301a2e1a.js",
    ];
    const pageJsTextDiffs = jsTextDiffs.map(d => ({ ...d, file: pageFile }));
    const uiStyleDiffs = makeUiDiffs(uiCount, uiFiles);
    const assetStats = {
      unchanged: 28,
      renamed: 1,
      modified: 8,
      added: 0,
      removed: 0,
      noiseFiles: 2,
      noiseCount: 6,
      substantiveFiles: 6,
      substantiveCount: 8,
      substantiveFileNames: ["3092-8887ce94f4aa5d3e.js", "5437-ad8495d6a7676030.js", pageFile, "2dfb716651435e0a.css", "main-app-4a134b52bf8b81e0.js", "webpack-597e0b49301a2e1a.js"],
      substantiveAssetPaths: assetPaths,
      semanticProfile: __testables.buildAssetSemanticProfile(assetPaths, { configDiffs: [], vaultDiffs: [], jsTextDiffs: pageJsTextDiffs, uiStyleDiffs, codeIntentDiffs }),
      configDiffs: [],
      vaultDiffs: [],
      jsTextDiffs: pageJsTextDiffs,
      uiStyleDiffs,
      codeIntentDiffs,
    };
    return {
      url,
      title: "Flap 页面变更",
      template: "red",
      changes: ["📦 前端资源变更：修改 8 | 重命名 1"],
      meta: {
        assetStats,
        textChangeCount: 0,
        textChanges: [],
        i18nChangeCount: 0,
        i18nDiffs: [],
        caStoreVaultDiffs: [],
      },
      snapshotUpdate: { key, features: {} },
    };
  };

  const grouped = __testables.coalesceFlapNotifications([
    makeNotification({ url: "https://flap.sh/create", key: "create", pageRoute: "create", pageFile: "page-62ecac793de5f41d.js", uiCount: 2, uiFiles: ["407-7088d032298ec180.js", "4643-7d9eda7b083f9d52.js"] }),
    makeNotification({ url: "https://flap.sh/bnb/CAstore", key: "castore", pageRoute: "[chain]/CAstore", pageFile: "page-50dce0de0e0c111a.js", uiCount: 8, uiFiles: ["6055-d674eedd435ff478.js", "1946-b696c7945cec7add.js", "407-7088d032298ec180.js", "4643-7d9eda7b083f9d52.js"] }),
    makeNotification({ url: "https://flap.sh/launch", key: "launch", pageRoute: "launch", pageFile: "page-d53a27e3a7a1ff1e.js", uiCount: 2, uiFiles: ["407-7088d032298ec180.js", "4643-7d9eda7b083f9d52.js"] }),
  ]);

  assert.equal(grouped.length, 1);
  assert.equal(grouped[0].title, "Flap 全站前端资源变更");
  assert.equal(grouped[0].url, "https://flap.sh");
  assert.equal(grouped[0].snapshotUpdates.length, 3);
  assert.equal((grouped[0].content.match(/https:\/\/flap\.sh\/create/g) || []).length, 1);
  assert.equal((grouped[0].content.match(/https:\/\/flap\.sh\/bnb\/CAstore/g) || []).length, 1);
  assert.equal((grouped[0].content.match(/https:\/\/flap\.sh\/launch/g) || []).length, 1);
  assert.match(grouped[0].content, /\*\*资源统计\*\*[\s\S]*不变 28 \/ 重命名 1 \/ 修改 8 \/ 新增 0 \/ 移除 0/);
  assert.doesNotMatch(grouped[0].content, /实现意图信号/);
  assert.doesNotMatch(grouped[0].content, /UI\/样式信号/);
  assert.match(grouped[0].content, /DiamondPulse Tail-Cut Vault/);
  assert.match(grouped[0].content, /you can still view its fee info while indexing/);
  assert.doesNotMatch(grouped[0].content, /钱包连接控件/);
  assert.doesNotMatch(grouped[0].title, /重点变更/);
});

test("shared minified implementation signals are coalesced without raw code in the card", () => {
  const codeIntentDiffs = [
    { type: "removed", key: "tax", label: "税费/税务信息", intent: "可能调整税费读取、税务信息展示或索引期查看逻辑", evidence: "showTaxInfo / taxInfo / tax", file: "8625-old.js" },
    { type: "added", key: "tax", label: "税费/税务信息", intent: "可能调整税费读取、税务信息展示或索引期查看逻辑", evidence: "showTaxInfo / taxInfo / tax", file: "8625-new.js" },
    { type: "added", key: "dividend", label: "分红参数", intent: "可能调整 dividendBps、分红徽标或分红展示逻辑", evidence: "dividendBps / dividendBadge", file: "8625-new.js" },
  ];
  const makeNotification = (url, key) => ({
    url,
    title: "Flap 页面变更",
    template: "red",
    changes: [
      "📦 前端资源变更：修改 1",
      "📝 8625-old.js → 8625-new.js (3 处实质变更)",
      "  · 3 处不可读实现片段已折叠到 Diff 详情",
    ],
    meta: {
      assetStats: {
        unchanged: 20,
        renamed: 1,
        modified: 1,
        added: 0,
        removed: 0,
        noiseFiles: 1,
        noiseCount: 3,
        substantiveFiles: 0,
        substantiveCount: 0,
        substantiveFileNames: ["8625-new.js"],
        substantiveAssetPaths: ["/_next/static/chunks/8625-new.js"],
        configDiffs: [],
        vaultDiffs: [],
        jsTextDiffs: [],
        uiStyleDiffs: [],
        codeIntentDiffs,
      },
      textChangeCount: 0,
      textChanges: [],
      i18nChangeCount: 0,
      i18nDiffs: [],
      caStoreVaultDiffs: [],
    },
    snapshotUpdate: { key, features: {} },
  });

  const grouped = __testables.coalesceFlapNotifications([
    makeNotification("https://flap.sh/bnb/CAstore", "castore"),
    makeNotification("https://flap.sh/launch", "launch"),
    makeNotification("https://flap.sh/create", "create"),
  ]);

  assert.equal(grouped.length, 1);
  assert.equal(grouped[0].title, "Flap 全站前端资源变更");
  assert.equal(grouped[0].url, "https://flap.sh");
  assert.doesNotMatch(grouped[0].content, /实现意图信号/);
  assert.doesNotMatch(grouped[0].content, /税费\/税务信息/);
  assert.doesNotMatch(grouped[0].content, /分红参数/);
  assert.match(grouped[0].content, /\*\*资源统计\*\*[\s\S]*修改 1/);
  assert.doesNotMatch(grouped[0].content, /完整资源\/UI\/实现信号见 Diff 详情/);
  assert.doesNotMatch(grouped[0].content, /showTaxInfo&&o|dividendBps,Z|function\(|generateAbstractMask/);
  assert.equal(grouped[0].snapshotUpdates.length, 3);
});

test("shared UI style signals coalesce into one explanatory site-wide notification", () => {
  const uiStyleDiffs = [
    { type: "added", category: "disabled", label: "禁用态交互", intent: "调整禁用状态下的点击或交互反馈", evidence: "disabled / pointer-events", contextKey: "wallet-connect", contextLabel: "钱包连接控件", contextConfidence: "高", file: "8625-3a0e67b3310b1e9a.js" },
    { type: "added", category: "interaction", label: "交互反馈", intent: "调整 hover/focus/active 或过渡反馈", evidence: "hover / focus / transition / ring", contextKey: "navigation-menu", contextLabel: "顶部导航/下拉菜单", contextConfidence: "高", file: "8625-3a0e67b3310b1e9a.js" },
  ];
  const makeNotification = (url, key) => ({
    url,
    title: "Flap 页面变更",
    template: "red",
    changes: ["📦 前端资源变更：修改 1"],
    meta: {
      assetStats: {
        unchanged: 20,
        renamed: 0,
        modified: 1,
        added: 0,
        removed: 0,
        noiseFiles: 1,
        noiseCount: 2,
        substantiveFiles: 0,
        substantiveCount: 0,
        substantiveFileNames: [],
        substantiveAssetPaths: [],
        configDiffs: [],
        vaultDiffs: [],
        jsTextDiffs: [],
        uiStyleDiffs,
      },
      textChangeCount: 0,
      textChanges: [],
      i18nChangeCount: 0,
      i18nDiffs: [],
      caStoreVaultDiffs: [],
    },
    snapshotUpdate: { key, features: {} },
  });

  const grouped = __testables.coalesceFlapNotifications([
    makeNotification("https://flap.sh/launch", "launch"),
    makeNotification("https://flap.sh/create", "create"),
  ]);

  assert.equal(grouped.length, 1);
  assert.equal(grouped[0].title, "Flap 全站前端资源变更");
  assert.doesNotMatch(grouped[0].content, /UI\/样式信号/);
  assert.doesNotMatch(grouped[0].content, /禁用态交互|钱包连接控件|顶部导航\/下拉菜单/);
  assert.match(grouped[0].content, /\*\*资源统计\*\*[\s\S]*修改 1/);
  assert.doesNotMatch(grouped[0].content, /完整资源\/UI\/实现信号见 Diff 详情/);
  assert.equal(grouped[0].snapshotUpdates.length, 2);
});

test("Flap UI style context inference maps real Tailwind patterns to concrete components", () => {
  const cases = [
    {
      text: "group-hover/nav-dropdown:visible group-focus-within/nav-dropdown:opacity-100",
      context: "顶部导航/下拉菜单",
    },
    {
      text: "ui20-connect-chamfer [--ui20-chamfer-bg:#000000] hover:[--ui20-chamfer-bg:#D0FF00]",
      context: "钱包连接控件",
    },
    {
      text: "peer-disabled:cursor-not-allowed peer-disabled:opacity-70 text-[12px] font-medium",
      context: "代币创建表单控件",
    },
    {
      text: "[&_[data-radix-scroll-area-viewport]>div]:!block [&_[data-radix-scroll-area-viewport]>div]:!min-w-0",
      context: "弹窗/下拉层/滚动区",
    },
  ];

  for (const item of cases) {
    assert.equal(__testables.inferUiComponentContext(item.text).label, item.context);
  }

  assert.equal(
    __testables.inferUiComponentContext("rounded-[4px] border object-cover", "page-59769a4a66f32125.js", "/_next/static/chunks/app/[chain]/CAstore/page-59769a4a66f32125.js").label,
    "CAstore 机制模板卡片/模板列表",
  );
});

test("CAstore Chinese vault headings are extracted as structured vault sections", () => {
  const html = `
    <main>
      <h2>热门金库</h2>
      <h3>禮物稅收金庫</h3>
      <p>指定一個 X 帳戶作為禮物擁有者，可以將交易費用分配給任何 EVM 地址。</p>
      <a href="/launch?vaultfactory=0x08E41a61C5D25420E3cb314Bc513EC99B2841003&chain=bnb&lang=zh">Open</a>
      <h3>LP质押分红金库</h3>
      <p>将你的 LP 代币质押进金库，获得 BNB 分红奖励。</p>
      <h3>黑洞排行榜燃烧分红金库</h3>
      <p>税收分为两个池：燃烧分红池按燃烧价值权重分配给用户。</p>
    </main>
  `;

  const features = __testables.extractPageFeatures(html);

  assert.deepEqual(features.caStoreVaults.map(v => v.name), [
    "禮物稅收金庫",
    "LP质押分红金库",
    "黑洞排行榜燃烧分红金库",
  ]);
  assert.equal(features.caStoreVaults[0].area, "热门金库");
  assert.equal(features.caStoreVaults[0].factory, "0x08E41a61C5D25420E3cb314Bc513EC99B2841003");
  assert.match(features.caStoreVaults[1].description, /LP 代币质押进金库/);
});

test("removed Robinhood page is not polled and its old baseline is retired", () => {
  assert(!__testables.CONFIG.urls.some(url => /robinhood/i.test(url)));
  const key = url => url.replace(/[^a-zA-Z0-9]/g, "_");
  const bnb = key("https://flap.sh/bnb/CAstore?lang=zh");
  const old = key("https://flap.sh/robinhood/CAstore?lang=zh");
  const state = { _schemaVersion: 6, pages: { [bnb]: { marker: "keep" }, [old]: { marker: "remove" } } };
  const migrated = __testables.migrateSnapshot(state);
  assert.equal(migrated.pages[bnb].marker, "keep");
  assert.equal(migrated.pages[old], undefined);
});

test("CAstore vault change notification is simple, linked, AI-ready and suppresses duplicate page card", () => {
  const diff = {
    type: "added",
    area: "热门金库",
    name: "禮物稅收金庫",
    newDescription: "指定一個 X 帳戶作為禮物擁有者，可以將交易費用分配給任何 EVM 地址。",
    factory: "0x08E41a61C5D25420E3cb314Bc513EC99B2841003",
  };
  const notification = __testables.buildCaStoreVaultChangeNotification(diff, {});

  assert.equal(notification.title, "CAstore 机制模板变更：禮物稅收金庫");
  assert.match(notification.content, /机制模板:/);
  assert.match(notification.content, /禮物稅收金庫/);
  assert.match(notification.content, /指定一個 X 帳戶/);
  assert.match(notification.content, /<font color="green">新增机制模板<\/font>/);
  assert.equal(notification.launchUrl, "https://flap.sh/launch?vaultfactory=0x08E41a61C5D25420E3cb314Bc513EC99B2841003&chain=bnb&lang=zh");
  assert.match(notification.content, /创建入口: \[使用模板\]\(https:\/\/flap\.sh\/launch\?vaultfactory=0x08E41a61C5D25420E3cb314Bc513EC99B2841003&chain=bnb&lang=zh\)/);
  assert.doesNotMatch(notification.content, /AI 分析异步生成中/);
  assert.match(notification.historyDetail, /金库名字: 禮物稅收金庫/);

  const pageNotification = {
    changes: ["🏦 CAstore 金库内容变更：", "  🟢 新增金库: 热门金库 / 禮物稅收金庫"],
    meta: {
      assetStats: null,
      textChangeCount: 0,
      i18nChangeCount: 0,
      caStoreVaultDiffs: [diff],
    },
  };
  assert.equal(__testables.getStandaloneCaStoreVaultDiffs(pageNotification).length, 1);
  assert.equal(__testables.shouldSuppressCaStoreOnlyPageNotification(pageNotification), true);
});

test("standalone CAstore vault card can be omitted from mixed page card", () => {
  const notification = {
    url: "https://flap.sh/bnb/CAstore",
    changes: [
      "🏦 CAstore 金库内容变更：",
      "  🔴 移除金库: Hot Vaults / Perpetual Short Vault",
      "✏️ 文案修改：",
    ],
    meta: {
      assetStats: null,
      textChangeCount: 1,
      textChanges: [{ type: "removed", text: "Perpetual Short Vault" }],
      i18nChangeCount: 0,
      i18nDiffs: [],
      caStoreVaultDiffs: [{ type: "removed", area: "Hot Vaults", name: "Perpetual Short Vault" }],
      fullDiffLines: ["🏦 CAstore 金库内容变更：", "✏️ 页面文案完整 Diff"],
    },
  };

  const stripped = __testables.omitStandaloneCaStoreVaultDiffs(notification);

  assert.equal(stripped.meta.caStoreVaultDiffs.length, 0);
  assert(stripped.changes.every(line => !line.includes("CAstore 金库")));
  assert.equal(stripped.meta.textChanges.length, 1);
  assert.equal(__testables.shouldSuppressCaStoreOnlyPageNotification(notification), false);
});

test("asset string extraction keeps business strings beyond the ordinary cap", () => {
  const ordinaryStrings = Array.from({ length: 260 }, (_, i) => `"ordinary string ${String(i).padStart(3, "0")} with enough words"`);
  const businessString = `"新增金库费率配置 New Vault fee rate affects CAstore templates"`;
  const content = `${ordinaryStrings.join(";")};${businessString};`;

  const strings = __testables.extractStrings(content, "js");

  assert(strings.length <= __testables.CONFIG.assetStringLimit);
  assert(strings.some(s => s.includes("新增金库费率配置")));
});

test("round asset cache reuses shared chunks across pages", async () => {
  const roundAssetCache = new Map();
  let fetchCount = 0;
  const fetchAsset = async (url) => {
    fetchCount++;
    return { ok: true, text: async () => `const label = "asset ${url} business words";` };
  };

  const [first, second] = await Promise.all([
    __testables.downloadAssetContents(
      ["/_next/static/chunks/8101-a.js", "/_next/static/chunks/webpack-a.js"],
      "https://flap.sh",
      { roundAssetCache, fetchAsset },
    ),
    __testables.downloadAssetContents(
      ["/_next/static/chunks/8101-a.js", "/_next/static/chunks/app/launch/page-a.js"],
      "https://flap.sh",
      { roundAssetCache, fetchAsset },
    ),
  ]);

  assert.equal(fetchCount, 3);
  assert.equal(first["8101-a.js"].contentHash, second["8101-a.js"].contentHash);
});

test("asset download plan reuses unchanged assets and fetches only new paths", () => {
  const oldFeatures = {
    assetAnalysisSchemaVersion: __testables.ASSET_ANALYSIS_SCHEMA_VERSION,
    assetFiles: ["/_next/static/chunks/webpack-a.js", "/_next/static/chunks/8101-a.js"],
    assetContents: {
      "webpack-a.js": { filename: "webpack-a.js", path: "/_next/static/chunks/webpack-a.js", contentHash: "runtime" },
      "8101-a.js": { filename: "8101-a.js", path: "/_next/static/chunks/8101-a.js", contentHash: "shared" },
    },
  };
  const newFeatures = {
    assetFiles: ["/_next/static/chunks/webpack-a.js", "/_next/static/chunks/app/launch/page-b.js"],
  };

  const plan = __testables.planAssetContentDownload(oldFeatures, newFeatures);

  assert.deepEqual(plan.reuseFilenames, ["webpack-a.js"]);
  assert.deepEqual(plan.toDownload, ["/_next/static/chunks/app/launch/page-b.js"]);
  assert.equal(plan.reusedContents["webpack-a.js"].contentHash, "runtime");
});

test("legacy asset snapshots redownload JavaScript once for schema analysis", () => {
  const oldFeatures = {
    assetFiles: ["/_next/static/chunks/runtime.js", "/_next/static/css/app.css"],
    assetContents: {
      "runtime.js": { filename: "runtime.js", contentHash: "old-js" },
      "app.css": { filename: "app.css", contentHash: "old-css" },
    },
  };
  const newFeatures = { assetFiles: [...oldFeatures.assetFiles] };
  const plan = __testables.planAssetContentDownload(oldFeatures, newFeatures);
  assert.deepEqual(plan.toDownload, ["/_next/static/chunks/runtime.js"]);
  assert.deepEqual(plan.reuseFilenames, ["app.css"]);
});

test("Flap metadata schema analysis detects fields and ignores first baseline upgrade", () => {
  const content = [
    "const input={creator:a,description:b,website:c,telegram:d,twitter:e,github:f,youtube:g,debox:h,buy:i};",
    "const output={name:n,symbol:s,description:d,image:i,website:w,twitter:t,telegram:g,github:h,youtube:y,debox:x,buy:b,sell:l,creator:c};",
  ].join("\n");
  const schemas = __testables.extractMetadataSchemasFromAsset(content, "launch.js");
  assert.deepEqual(schemas.map(schema => schema.kind), ["input", "output"]);
  assert.deepEqual(schemas.find(schema => schema.kind === "input").orderedFields, [
    "creator", "description", "website", "telegram", "twitter", "github", "youtube", "debox", "buy",
  ]);
  const current = {
    assetAnalysisSchemaVersion: __testables.ASSET_ANALYSIS_SCHEMA_VERSION,
    metadataSchemas: schemas,
    assetHash: "same",
  };
  const legacy = { assetHash: "same" };
  assert.deepEqual(__testables.diffMetadataSchemas(legacy, current), []);
  assert.deepEqual(__testables.diffFeatures(legacy, current).changes, []);
});

test("Flap metadata schema analysis alerts on add remove and reorder", () => {
  const version = __testables.ASSET_ANALYSIS_SCHEMA_VERSION;
  const oldFeatures = {
    assetAnalysisSchemaVersion: version,
    metadataSchemas: [{ kind: "input", source: "launch-old.js", orderedFields: ["creator", "description", "website", "twitter"] }],
  };
  const newFeatures = {
    assetAnalysisSchemaVersion: version,
    metadataSchemas: [{ kind: "input", source: "launch-new.js", orderedFields: ["description", "creator", "telegram", "twitter"] }],
  };
  const [diff] = __testables.diffMetadataSchemas(oldFeatures, newFeatures);
  assert.deepEqual(diff.added, ["telegram"]);
  assert.deepEqual(diff.removed, ["website"]);
  assert.equal(diff.reordered, false);
  const reorder = __testables.diffMetadataSchemas(oldFeatures, {
    assetAnalysisSchemaVersion: version,
    metadataSchemas: [{ kind: "input", source: "launch-new.js", orderedFields: ["description", "creator", "website", "twitter"] }],
  })[0];
  assert.equal(reorder.reordered, true);
  const content = __testables.buildMetadataSchemaWarningContent("https://flap.sh/create", [diff, reorder]);
  assert.match(content, /metadata schema 变化: 2 组/);
  assert.match(content, /新增：telegram/);
  assert.match(content, /删除：website/);
  assert.match(content, /顺序：creator -> description -> website -> twitter/);
});

test("metadata schema warnings never collapse into a generic site-wide asset card", () => {
  const schemaDiff = { kind: "input", previous: ["creator"], current: ["creator", "buy"], added: ["buy"], removed: [], reordered: false, source: "create.js" };
  const notification = {
    url: "https://flap.sh/create",
    title: "Flap metadata schema 变更",
    changes: ["Flap 前端 metadata schema 变更"],
    content: __testables.buildMetadataSchemaWarningContent("https://flap.sh/create", [schemaDiff]),
    meta: { ...__testables.emptyFlapChangeMeta(), metadataSchemaDiffs: [schemaDiff], assetStats: { substantiveFiles: 1 } },
  };
  const [result] = __testables.coalesceFlapNotifications([notification]);
  assert.equal(result.url, notification.url);
  assert.equal(result.title, notification.title);
  assert.match(result.content, /新增：buy/);
});

test("contract integrity delivery acknowledges state only after a successful card send", async () => {
  const address = "0x1111111111111111111111111111111111111111";
  const createState = () => ({
    latestBlock: 100,
    catalog: { [address]: { address, label: "Test Contract" } },
    pendingChanges: [{ id: "change-1", type: "getter", address, field: "version", previous: "1", current: "2" }],
  });
  let saveCount = 0;
  const previousMentionOpenId = __testables.CONFIG.feishuMentionOpenId;
  __testables.CONFIG.feishuMentionOpenId = "ou_test_recipient";
  const failedState = createState();
  const failed = await __testables.deliverFlapContractIntegrityChanges(failedState, {
    sendCardFn: async () => "",
    saveStateFn: () => { saveCount++; },
  });
  assert.equal(failed.sent, false);
  assert.equal(failedState.pendingChanges.length, 1);
  assert.equal(saveCount, 0);

  const sentState = createState();
  let sentCardOpts;
  const sent = await __testables.deliverFlapContractIntegrityChanges(sentState, {
    sendCardFn: async (_title, _content, _template, _diffFilePath, cardOpts) => {
      sentCardOpts = cardOpts;
      return "om_test";
    },
    saveStateFn: () => { saveCount++; },
  });
  assert.equal(sent.sent, true);
  assert.equal(sentState.pendingChanges.length, 0);
  assert.equal(saveCount, 1);
  assert.deepEqual(sentCardOpts, { mentionOpenId: "ou_test_recipient" });
  __testables.CONFIG.feishuMentionOpenId = previousMentionOpenId;
});

test("integrity delivery drains a bounded batch without dropping remaining changes", async () => {
  const state = { pendingChanges: Array.from({ length: 20 }, (_, i) => ({
    id: `change-${i}`, type: "getter", address: "0x1111111111111111111111111111111111111111",
    field: "version", previous: "1", current: "2",
  })) };
  const result = await __testables.deliverFlapContractIntegrityChanges(state, {
    sendCardFn: async () => "sent", saveStateFn: () => {},
  });
  assert.equal(result.changes.length, 8);
  assert.equal(state.pendingChanges.length, 12);
  assert.equal(state.pendingChanges[0].id, "change-8");
});

test('83 份审计独立限并发，原卡补充失败重启重试，首发失败复用投递标识', async () => {
  const { createAuditDispatcher, editAudit } = await import('./audit-delivery.mjs');
  const changes = Array.from({length:83}, (_,i) => ({ id:'id'+i,eventKey:'key'+i,type:'event',
    address:'0x90497450f2a706f1951b5bdda52b4e5d16f34c06', field:'Vault 审计报告提交',
    logIndex:i, audit:{token:'0x'+(i+1).toString(16).padStart(40,'0')} }));
  let state = {pendingChanges:[...changes]};
  const sent = [], edited = [], attempts = [];
  let sending = 0, editing = 0, maxSend = 0, maxEdit = 0;
  const wait = () => new Promise(resolve => setImmediate(resolve));
  const worker = retry => createAuditDispatcher(state, { canSend:()=>true, log:()=>{}, spacing:0,
    send: auditItem => __testables.deliverFlapContractIntegrityChanges(state, {
      auditItem, separateAudits:true, saveStateFn:()=>{}, resolveAuditFn:async()=>[],
      sendCardFn:async (_t,_c,_color,_file,opts) => {
        attempts.push(opts.deliveryId);
        maxSend = Math.max(maxSend,++sending);
        await wait(); sending--;
        if (!retry && auditItem.id === 'id1') throw Error('offline');
        sent.push(auditItem.id); return 'card-'+auditItem.id;
      },
    }),
    edit: key => editAudit(state,key,{ save:()=>{},log:()=>{},
      resolve:async ([c]) => {
        maxEdit = Math.max(maxEdit,++editing);
        await wait(); editing--;
        return [{...c,audit:{...c.audit,vault:'0x'+'aa'.repeat(20)}}];
      },
      patch:async id=>{
        assert.equal(id,'card-'+state.auditEdits[key].change.id);
        if (!retry && key==='key0') throw Error('temporary');
        edited.push(id);
      },
    }),
  });
  for (const retry of [false,true]) {
    const queue = worker(retry);
    queue.pump(); queue.pump();
    for (let i=0; i<300 && edited.length<(retry?83:81); i++) await wait();
    await queue.stop();
    if (!retry) {
      assert.equal(sent.length,82);
      assert.equal(edited.length,81);
      assert.equal(state.auditEdits.key0.attempts,1);
      state = JSON.parse(JSON.stringify(state));
      state.auditEdits.key0.nextAt = 0;
    }
  }
  assert.deepEqual([maxSend,maxEdit],[3,2]);
  assert.equal(new Set(sent).size,83);
  assert.equal(new Set(edited).size,83);
  assert.equal(attempts.filter(x=>x==='flap-audit:id1').length,2);
  assert.equal(state.pendingChanges.length,0);
  assert.deepEqual(state.auditEdits,{});
});

test('审计关联查询不阻塞首次推送，完成后仅编辑原卡并保留其他待发送变更', async () => {
  const token = '0x4dfe693e1b9c7c2f99b870adafccfaa6590f7777';
  const change = { id: 'audit', type: 'event', field: 'Vault 审计报告提交',
    address: '0x90497450f2a706f1951b5bdda52b4e5d16f34c06', blockNumber: 124543350, audit: { token } };
  const state = { pendingChanges: [change, { ...change, id: 'next' }] };
  const calls = [];
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const sent = await __testables.deliverFlapContractIntegrityChanges(state, {
    sendCardFn: async (_title, content) => { calls.push(['send', content]); return 'audit-card'; },
    saveStateFn: () => {},
    resolveAuditFn: async changes => { calls.push(['lookup']); await gate;
      return changes.map(c => ({ ...c, audit: { ...c.audit, name: 'Stocks',
        vault: '0x84731aadbe94a7af4bad60d539a3ac26e73e1a5d', factory: '0xe26a5988e889e0f0467a54b7b6aa1618c647dc26' } })); },
    patchCardFn: async (id, title, content) => { calls.push(['patch', id, content]); },
  });
  assert.equal(sent.sent, true);
  assert.equal(calls[0][0], 'send');
  assert.equal(calls.some(c => c[0] === 'patch'), false);
  assert.equal(state.pendingChanges[0].id, 'next');
  release(); await sent.enrichmentPromise;
  const patch = calls.find(c => c[0] === 'patch');
  assert.equal(patch[1], 'audit-card');
  assert.match(patch[2], /Stocks/);
  assert.match(patch[2], /创建入口/);
  assert.equal(calls.filter(c => c[0] === 'send').length, 1);
});

test('审计补充超时不会撤回原通知，迟到结果不再改卡，发送失败不启动查询', async () => {
  const makeState = () => ({ pendingChanges: [{ id: 'audit', type: 'event', field: '审计报告',
    address: '0x90497450f2a706f1951b5bdda52b4e5d16f34c06', audit: { token: '0x4dfe693e1b9c7c2f99b870adafccfaa6590f7777' } }] });
  const state = makeState();
  const patches = []; let release;
  const sent = await __testables.deliverFlapContractIntegrityChanges(state, {
    sendCardFn: async () => 'sent', saveStateFn: () => {}, enrichmentTimeoutMs: 10,
    resolveAuditFn: () => new Promise(resolve => { release = resolve; }),
    patchCardFn: async (_id, _title, content) => { patches.push(content); },
  });
  await sent.enrichmentPromise;
  assert.equal(state.pendingChanges.length, 0);
  assert.match(patches[0], /暂未核验/);
  release([]); await new Promise(resolve => setImmediate(resolve));
  assert.equal(patches.length, 1);
  const failed = makeState();
  await __testables.deliverFlapContractIntegrityChanges(failed, {
    sendCardFn: async () => '', saveStateFn: () => {},
    resolveAuditFn: () => { assert.fail('send failed: no lookup'); },
  });
  assert.equal(failed.pendingChanges.length, 1);
});

test("route cards hide zero extension words but preserve nonzero unknown values", () => {
  const hop = { poolType: 1, dexId: 0, fee: 2500, tickSpacing: 0,
    tokenOut: "0x4ebf5fd25b02022afad96e2fa25da54a246fded0", extraWord: `0x${"0".repeat(64)}` };
  assert.doesNotMatch(formatQuoteRoute([hop]).join("\n"), /扩展字段/);
  const nonzero = `0x${"0".repeat(63)}1`;
  assert.ok(formatQuoteRoute([{ ...hop, extraWord: nonzero }]).join("\n").includes(nonzero));
});

test("Safe proposal delivery preserves unsent alerts and acknowledges successful cards", async () => {
  const token = "0xe87afb3076aeb0f9b14e368de8145ae6a2826a14";
  const createState = () => ({
    pendingChanges: [{
      id: "safe-change-1",
      key: `safe:${token}`,
      type: "proposed",
      quoteToken: token,
      safe: "0xc68f29bfe2f6c3d95adb5685592b9f86680968f2",
      safeTxHash: `0x${"97".repeat(32)}`,
      nonce: 12,
      confirmations: 1,
      required: 2,
      submissionDate: "2026-08-24T03:54:41.501Z",
    }],
  });
  const factoryState = { assets: { [token]: { quoteToken: token, symbol: "MSTRB" } } };
  let saveCount = 0;
  const previousMentionOpenId = __testables.CONFIG.feishuMentionOpenId;
  __testables.CONFIG.feishuMentionOpenId = "ou_test_recipient";
  const failedState = createState();
  const failed = await __testables.deliverFlapSafeProposalChanges(failedState, factoryState, {
    sendCardFn: async () => "",
    saveStateFn: () => { saveCount++; },
  });
  assert.equal(failed.sent, false);
  assert.equal(failedState.pendingChanges.length, 1);
  assert.equal(saveCount, 0);

  let cardContent = "";
  let sentCardOpts;
  const sentState = createState();
  const sent = await __testables.deliverFlapSafeProposalChanges(sentState, factoryState, {
    sendCardFn: async (_title, content, _template, _diffFilePath, cardOpts) => {
      cardContent = content;
      sentCardOpts = cardOpts;
      return "om_safe";
    },
    saveStateFn: () => { saveCount++; },
  });
  assert.equal(sent.sent, true);
  assert.equal(sentState.pendingChanges.length, 0);
  assert.equal(saveCount, 1);
  assert.match(cardContent, /MSTRB/);
  assert.match(cardContent, /确认进度：1\/2/);
  assert.deepEqual(sentCardOpts, { mentionOpenId: "ou_test_recipient" });
  __testables.CONFIG.feishuMentionOpenId = previousMentionOpenId;
});

test('Safe amount enrichment never delays delivery and reuses saved precision on later cards', async () => {
  const token = '0x1111111111111111111111111111111111111111';
  const change = { id: 'amount-1', type: 'ready', actions: [{ kind: 'transfer', asset: token, recipient: token, amount: '1234500' }] };
  const state = { pendingChanges: [change] };
  const cards = [], patches = [];
  let finish;
  const lookup = new Promise(resolve => { finish = resolve; });
  const options = {
    sendCardFn: async (_title, content) => { cards.push(content); return 'om_amount'; },
    patchCardFn: async (id, _title, content) => { patches.push({ id, content }); },
    saveStateFn: () => {},
    resolveMetadataFn: async addresses => { assert.deepEqual(addresses, [token]); assert.equal(cards.length, 1); return lookup; },
  };
  const delivery = await __testables.deliverFlapSafeProposalChanges(state, {}, options);
  assert.equal(delivery.sent, true);
  assert.equal(state.pendingChanges.length, 0);
  assert.match(cards[0], /金额待确认/);
  assert.equal(patches.length, 0);
  finish({ metadata: { [token]: { decimals: 6, symbol: 'USD' } } });
  await delivery.enrichmentDone;
  assert.equal(patches[0].id, 'om_amount');
  assert.match(patches[0].content, /金额：1.2345 USD/);
  assert.equal(state.tokenMetadata[token].decimals, 6);
  state.pendingChanges = [{ ...change, id: 'amount-2' }];
  await __testables.deliverFlapSafeProposalChanges(state, {}, { ...options, resolveMetadataFn: () => assert.fail('cached precision must not query') });
  assert.match(cards[1], /金额：1.2345 USD/);
});

test('Safe AI delivery hooks register original card before acknowledgement and route metadata through one editor', async () => {
  const token = '0x1111111111111111111111111111111111111111';
  const item = { id: 'safe-ai-hook', type: 'proposed', actions: [{ kind: 'transfer', asset: token, recipient: token, amount: '1234500' }] };
  const state = { pendingChanges: [item] }, order = [], updates = [];
  let finish;
  const metadata = new Promise(resolve => { finish = resolve; });
  const safeAi = {
    registerCard: card => { assert.equal(card.id, 'om_ai'); assert.equal(state.pendingChanges.length, 1); order.push('register'); return true; },
    updateMetadata: (id, value) => updates.push({ id, value }), tick: async () => { order.push('tick'); },
  };
  const sent = await __testables.deliverFlapSafeProposalChanges(state, {}, {
    safeAi, sendCardFn: async () => { order.push('send'); return 'om_ai'; }, saveStateFn: () => {},
    resolveMetadataFn: () => metadata, patchCardFn: () => assert.fail('old metadata patch must not overwrite AI'),
  });
  assert.equal(sent.sent, true); assert.equal(state.pendingChanges.length, 0);
  assert.deepEqual(order.slice(0, 2), ['send', 'register']);
  finish({ metadata: { [token]: { decimals: 6, symbol: 'USD' } } }); await sent.enrichmentDone;
  assert.equal(updates[0].id, 'om_ai'); assert.equal(updates[0].value[token].symbol, 'USD');
});

test('Safe AI registration failure cannot block or resend a delivered original alert', async () => {
  const state = { pendingChanges: [{ id: 'safe-ai-failure', type: 'proposed', actions: [] }] };
  const sent = await __testables.deliverFlapSafeProposalChanges(state, {}, {
    safeAi: { registerCard: () => { throw Error('disk failure'); }, tick: async () => {} },
    sendCardFn: async () => 'om_original', saveStateFn: () => {}, resolveMetadataFn: null,
  });
  assert.equal(sent.sent, true); assert.equal(state.pendingChanges.length, 0);
});

test('Safe BNB and cached token amounts need no metadata request; failed sends retain alerts', async () => {
  const action = { kind: 'funding', recipient: '0x1111111111111111111111111111111111111111', amount: '5000000000000000000' };
  const state = { pendingChanges: [{ id: 'bnb', type: 'ready', actions: [action] }] };
  const options = { saveStateFn: () => {}, resolveMetadataFn: () => assert.fail('native BNB must not query'),
    sendCardFn: async (_title, content) => { assert.match(content, /金额：5 BNB/); return ''; } };
  await __testables.deliverFlapSafeProposalChanges(state, {}, options);
  assert.equal(state.pendingChanges.length, 1);
  const result = await __testables.deliverFlapSafeProposalChanges(state, {}, { ...options, sendCardFn: async () => 'om_bnb' });
  await result.enrichmentDone;
  assert.equal(state.pendingChanges.length, 0);
});

test('Safe metadata failures keep the first reminder and never guess token precision', async () => {
  const token = '0x1111111111111111111111111111111111111111';
  const state = { pendingChanges: [{ id: 'unknown-amount', type: 'ready', actions: [{ kind: 'transfer', asset: token, amount: '5000000000000000000' }] }] };
  const result = await __testables.deliverFlapSafeProposalChanges(state, {}, {
    saveStateFn: () => {}, sendCardFn: async (_title, content) => { assert.match(content, /金额待确认/); return 'om_unknown'; },
    resolveMetadataFn: async () => { throw new Error('metadata unavailable'); },
    patchCardFn: () => assert.fail('must not fabricate a converted amount'),
  });
  await result.enrichmentDone;
  assert.equal(result.sent, true);
  assert.equal(state.pendingChanges.length, 0);
});

test('Safe amount resolver verifies underlying mapping and resolves different precisions', async () => {
  const wrapper = '0x1111111111111111111111111111111111111111', underlying = '0x2222222222222222222222222222222222222222';
  const queried = [];
  const result = await __testables.resolveSafeAmountMetadata([wrapper], {
    wrappers: [wrapper],
    rpcBatchFn: async calls => { assert.equal(calls[0].params[0].data, '0x38d52e0f'); return ['0x' + underlying.slice(2).padStart(64, '0')]; },
    resolveMetadataFn: async tokens => { queried.push(tokens); return { metadata: Object.fromEntries(tokens.map(t => [t, { decimals: t === wrapper ? 18 : 6 }])) }; },
  });
  assert.deepEqual(queried, [[wrapper], [underlying]]);
  assert.equal(result.metadata[wrapper].underlying, underlying);
  assert.equal(result.metadata[underlying].decimals, 6);
  const invalid = await __testables.resolveSafeAmountMetadata([wrapper], {
    wrappers: [wrapper], rpcBatchFn: async () => ['0x' + '0'.repeat(64)],
    resolveMetadataFn: async () => ({ metadata: { [wrapper]: { decimals: 18 } } }),
  });
  assert.equal(invalid.metadata[wrapper].underlying, undefined);
});

test("Flap frontend contract hints bind each address to its nearest configuration field", () => {
  const source = "const config={"
    + "factory:'0x1111111111111111111111111111111111111111',"
    + "swapRegistry:'0x2222222222222222222222222222222222222222',"
    + "wrappedNative:'0xbb4cdb9cbd36b01bd1cbaebf2de08d9173bc095c',"
    + "vaultPortal:'0x3333333333333333333333333333333333333333',"
    + "taxTokenImpl:'0x4444444444444444444444444444444444444444'"
    + "};";
  const hints = __testables.extractContractHintsFromAsset(source, "config.js");
  assert.deepEqual(hints.map(hint => hint.kind), ["factory", "swapRegistry", "vaultPortal", "tokenImplementation"]);
  assert.deepEqual(hints.map(hint => hint.address), [
    "0x1111111111111111111111111111111111111111",
    "0x2222222222222222222222222222222222222222",
    "0x3333333333333333333333333333333333333333",
    "0x4444444444444444444444444444444444444444",
  ]);
  assert.equal(hints.some(hint => hint.address === "0xbb4cdb9cbd36b01bd1cbaebf2de08d9173bc095c"), false);
});

test("generic Vault Portal known vaults never become contract-integrity WSS targets", () => {
  const state = createContractIntegrityState();
  const vault = "0x5555555555555555555555555555555555555555";
  __testables.syncFlapContractIntegrityCatalog(state, {
    registryMonitor: { knownVaults: { [vault]: { vault, source: "portal-log" } } },
  });
  assert.equal(state.catalog[vault], undefined);
  assert.equal(contractIntegritySubscriptionAddresses(state).includes(vault), false);
});

test('a failed contract state endpoint does not starve live event scanning or discard its progress', async () => {
  const state = createContractIntegrityState(); let saved, liveScans = 0;
  state.latestBlock = 500; state.httpRealtimeLastBlock = 100;
  state.eventHistoryNextAt = Date.now() + 60_000;
  await assert.rejects(__testables.runFlapContractIntegrityPass(state, {
    stateScanFn: async () => { throw new Error('state endpoint unavailable'); },
    eventScanFn: async options => {
      assert.equal(options.realtime, true); assert.equal(options.latestBlock, 0); assert.equal(options.maxBlocks, 200);
      liveScans++; options.state.httpRealtimeLastBlock = 123;
      return { changed: false, changes: [], latest: 123 };
    },
    saveStateFn: (_, value) => { saved = structuredClone(value); },
  }), /state endpoint unavailable/);
  assert.equal(liveScans, 1); assert.equal(saved.httpRealtimeLastBlock, 123);
});

test("asset semantic profile classifies page chunks and shared runtime chunks", () => {
  const profile = __testables.buildAssetSemanticProfile([
    "/_next/static/chunks/webpack-167217394b1418fd.js",
    "/_next/static/chunks/8101-706af7c3a9ce2627.js",
    "/_next/static/chunks/app/launch/page-58c52ba25a5f0aae.js",
    "/_next/static/chunks/app/layout-dc8bafd06bb8b592.js",
  ]);

  assert(profile.runtime.some(item => item.file.includes("webpack-167217394b1418fd.js")));
  assert(profile.shared.some(item => item.file.includes("8101-706af7c3a9ce2627.js")));
  assert.deepEqual(profile.pageRoutes, ["launch"]);
  assert(profile.appShell.some(item => item.kind === "layout"));
});

test("page-specific chunk changes remain page-level notifications", () => {
  const notifications = [
    {
      url: "https://flap.sh/launch",
      title: "Flap 页面变更",
      template: "red",
      changes: ["📦 前端资源变更： 修改 1"],
      meta: {
        assetStats: {
          unchanged: 28,
          modified: 1,
          substantiveFileNames: ["page-58c52ba25a5f0aae.js"],
          substantiveAssetPaths: ["/_next/static/chunks/app/launch/page-58c52ba25a5f0aae.js"],
          semanticProfile: __testables.buildAssetSemanticProfile(["/_next/static/chunks/app/launch/page-58c52ba25a5f0aae.js"]),
          configDiffs: [],
          vaultDiffs: [],
          jsTextDiffs: [],
        },
        textChangeCount: 0,
        textChanges: [],
        i18nChangeCount: 0,
        i18nDiffs: [],
        caStoreVaultDiffs: [],
      },
      snapshotUpdate: { key: "launch", features: {} },
    },
    {
      url: "https://flap.sh/create",
      title: "Flap 页面变更",
      template: "red",
      changes: ["📦 前端资源变更： 修改 1"],
      meta: {
        assetStats: {
          unchanged: 28,
          modified: 1,
          substantiveFileNames: ["page-314a5953cbeca095.js"],
          substantiveAssetPaths: ["/_next/static/chunks/app/create/page-314a5953cbeca095.js"],
          semanticProfile: __testables.buildAssetSemanticProfile(["/_next/static/chunks/app/create/page-314a5953cbeca095.js"]),
          configDiffs: [],
          vaultDiffs: [],
          jsTextDiffs: [],
        },
        textChangeCount: 0,
        textChanges: [],
        i18nChangeCount: 0,
        i18nDiffs: [],
        caStoreVaultDiffs: [],
      },
      snapshotUpdate: { key: "create", features: {} },
    },
  ];

  const grouped = __testables.coalesceFlapNotifications(notifications);

  assert.equal(grouped.length, 2);
  assert.equal(grouped[0].url, "https://flap.sh/launch");
  assert.equal(grouped[1].url, "https://flap.sh/create");
});

test("manual Flap check can reuse the same notification coalescing path", () => {
  const notifications = [
    {
      url: "https://flap.sh/bnb/CAstore",
      title: "手动检测 — 页面变更",
      template: "red",
      changes: ["📦 前端资源变更： 不变 28 | 修改 2"],
      meta: {
        assetStats: { unchanged: 28, renamed: 0, modified: 2, added: 0, removed: 0, noiseFiles: 0, noiseCount: 0, substantiveFiles: 1, substantiveCount: 1, substantiveFileNames: ["webpack-3790dbebac76c2a6.js"] },
        textChangeCount: 0,
        textChanges: [],
        i18nChangeCount: 0,
        i18nDiffs: [],
        caStoreVaultDiffs: [],
      },
      snapshotUpdate: { key: "castore", features: { marker: "castore" } },
    },
    {
      url: "https://flap.sh/launch",
      title: "手动检测 — 页面变更",
      template: "red",
      changes: ["📦 前端资源变更： 不变 20 | 修改 2"],
      meta: {
        assetStats: { unchanged: 20, renamed: 0, modified: 2, added: 0, removed: 0, noiseFiles: 0, noiseCount: 0, substantiveFiles: 1, substantiveCount: 1, substantiveFileNames: ["webpack-3790dbebac76c2a6.js"] },
        textChangeCount: 0,
        textChanges: [],
        i18nChangeCount: 0,
        i18nDiffs: [],
        caStoreVaultDiffs: [],
      },
      snapshotUpdate: { key: "launch", features: { marker: "launch" } },
    },
  ];

  const grouped = __testables.coalesceFlapNotifications(notifications, { titlePrefix: "手动检测 — " });

  assert.equal(grouped.length, 1);
  assert.equal(grouped[0].title, "手动检测 — Flap 全站前端资源变更");
});

test("business priority title can preserve manual check source prefix", () => {
  const notification = {
    title: "手动检测 — 页面变更",
    template: "red",
    changes: ["🏦 CAstore 金库内容变更：", "  🟢 新增金库: Gift Vault"],
  };

  __testables.applyBusinessPriorityTitle(notification, { titlePrefix: "手动检测 — " });

  assert.equal(notification.title, "手动检测 — ⚡ 重点变更：金库/Vault");
  assert.equal(notification.template, "red");
});

test("page change card puts concrete page link and important copy before ai analysis", () => {
  const longOldText = "旧手续费 " + "旧配置说明 ".repeat(40).trim();
  const longNewText = "新手续费 " + "新配置说明 ".repeat(40).trim();
  const content = __testables.buildCardBriefing(
    "https://flap.sh/bnb/CAstore",
    {
      unchanged: 28,
      renamed: 0,
      modified: 2,
      added: 0,
      removed: 0,
      noiseFiles: 1,
      noiseCount: 4,
      substantiveFiles: 1,
      substantiveCount: 2,
      substantiveFileNames: ["vault-page.js"],
      configDiffs: [{ field: "feeRate", oldVal: "1", newVal: "2", file: "vault-page.js" }],
      vaultDiffs: [],
      jsTextDiffs: [{ type: "added", text: "New Vault fee rate enabled", file: "vault-page.js" }],
    },
    1,
    1,
    [{ type: "added", key: "castore.giftVault", value: "禮物稅收金庫" }],
    [{ type: "modified", oldText: longOldText, newText: longNewText, ctxBefore: "CAstore" }],
    [{ type: "added", area: "热门金库", name: "禮物稅收金庫", newDescription: "指定账户收取礼物税收" }],
  );

  assert(content.startsWith("**🌐 影响页面**"));
  assert.match(content, /- 页面: \[\/bnb\/CAstore\]\(https:\/\/flap\.sh\/bnb\/CAstore\)/);
  assert.match(content, /\*\*🎯 重点变更\*\*/);
  assert.doesNotMatch(content, /\*\*🤖 AI 分析\*\*/);
  assert.match(content, /\*\*资源统计\*\*[\s\S]*不变 28 \/ 重命名 0 \/ 修改 2 \/ 新增 0 \/ 移除 0/);
  assert.doesNotMatch(content, /结论摘要|证据详情|打开页面|卡片仅展示|完整旧\/新文本/);
  assert.doesNotMatch(content, /- 概览: 修改/);
  assert.doesNotMatch(content, /建议动作/);
  assert.match(content, /- 原：<font color="red">旧手续费 旧配置说明/);
  assert.match(content, /  新：<font color="green">新手续费 新配置说明/);
  assert.match(content, /旧配置说明 旧配置说明 旧配置说明/);
  assert.match(content, /新配置说明 新配置说明 新配置说明/);
  assert.doesNotMatch(content, /\.\.\.|…/);
  assert.doesNotMatch(content, /AI 分析异步生成中，变更已先推送/);
});

test("launch text card summarizes anti-farmer duration changes and keeps full source copy", () => {
  const cssNoise = `span:first-child]:h-1 [&>span:first-child]:rounded-none [&[role=slider]]:h-3 style="--radix-slider-thumb-transform:translateX(-50%)"`;
  const addedDescription = "This feature ensures that trades occur primarily in the tax liquidity pool during the protection period, improving the stability of token tax revenue.";
  const content = __testables.buildCardBriefing(
    "https://flap.sh/launch",
    null,
    8,
    0,
    [],
    [
      {
        type: "modified",
        oldText: `Payment token * BNB USDT USD1 ASTER U 币安人生 Token Setting Buy Tax Rate ${cssNoise} Anti-Farmer Protection Duration 3 day(s) During the anti-farmer protection period, users will not be able to add liquidity to some V3 pools. Set 0 days to disable the protection period. Min: 0 days · Max: 1 year (365 days) · Default: 3 days Tax Allocation Total allocation must be 100%`,
        newText: `Payment token * BNB USDT USD1 ASTER U 币安人生 Token Setting Buy Tax Rate ${cssNoise} Anti-Farmer Protection Duration 30 day(s) During the anti-farmer protection period, users will not be able to add liquidity to some V3 pools. ${addedDescription} Set 0 days to disable the protection period. Min: 0 days · Max: 1 year (365 days) · Default: 30 days Tax Allocation Total allocation must be 100%`,
        ctxBefore: "Create Tax Token Create Token Reserve Your Token CA",
      },
      {
        type: "added",
        text: addedDescription,
        ctxBefore: "During the anti-farmer protection period, users will not be able to add liquidity to some V3 pools.",
      },
    ],
    [],
  );

  assert.match(content, /页面文案变更（归纳 \+ 完整原文，共 2 处）/);
  assert.match(content, /防巨鲸薅币保护周期（Anti-Farmer Protection Duration）/);
  assert.match(content, /默认时长/);
  assert.match(content, /<font color="red">3 天<\/font> → <font color="green">30 天<\/font>/);
  assert.match(content, /取值区间：最小值 0 天 \/ 最大值 365 天（1 年），区间规则未改动/);
  assert.match(content, /新增说明/);
  assert.match(content, /开关提示未改/);
  assert.match(content, /radix-slider/);
  assert.match(content, /Payment token \* BNB/);
  assert.match(content, new RegExp(addedDescription.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
});

test("site-wide asset card keeps only page scope resource stats and ai", () => {
  const notification = __testables.buildSiteWideAssetNotification([
    {
      url: "https://flap.sh/bnb/CAstore",
      changes: ["📦 前端资源变更： 不变 28 | 修改 2", "🔇 构建噪音： 1 文件 4 处 (webpack.js)"],
      meta: {
        assetStats: { unchanged: 28, renamed: 0, modified: 2, added: 0, removed: 0, noiseFiles: 1, noiseCount: 4, substantiveFiles: 1, substantiveCount: 2, substantiveFileNames: ["webpack.js"] },
      },
      snapshotUpdate: { key: "castore", features: {} },
    },
  ]);

  assert(notification.content.startsWith("**🌐 影响页面**"));
  assert(notification.content.indexOf("**🌐 影响页面**") < notification.content.indexOf("**资源统计**"));
  assert.match(notification.content, /\*\*资源统计\*\*/);
  assert.doesNotMatch(notification.content, /\*\*🤖 AI 分析\*\*/);
  assert.match(notification.content, /\[\/bnb\/CAstore\]\(https:\/\/flap\.sh\/bnb\/CAstore\)/);
  assert.match(notification.content, /不变 28 \/ 重命名 0 \/ 修改 2 \/ 新增 0 \/ 移除 0/);
  assert.doesNotMatch(notification.content, /结论摘要|证据详情|本地初筛|重点变更/);
  assert.doesNotMatch(notification.content, /完整资源 Diff/);
  assert.equal(notification.useFullDiffForAi, undefined);
  assert.equal(notification.skipAi, undefined);
});

test("site-wide asset-only notification is not promoted by negative business words", () => {
  const notification = __testables.buildSiteWideAssetNotification([
    {
      url: "https://flap.sh/bnb/CAstore",
      changes: ["📦 前端资源变更： 不变 28 | 修改 2"],
      meta: {
        assetStats: { unchanged: 28, renamed: 0, modified: 2, added: 0, removed: 0, noiseFiles: 0, noiseCount: 0, substantiveFiles: 1, substantiveCount: 2, substantiveFileNames: ["webpack-167217394b1418fd.js"] },
      },
      snapshotUpdate: { key: "castore", features: {} },
    },
  ]);

  assert.equal(notification.skipBusinessPriorityTitle, true);
  __testables.applyBusinessPriorityTitle(notification);

  assert.equal(notification.title, "Flap 全站前端资源变更");
  assert.equal(notification.template, "orange");
});

test("site-wide asset card summarizes runtime resources without raw webpack fragments", () => {
  const notification = __testables.buildSiteWideAssetNotification([
    {
      url: "https://flap.sh/bnb/CAstore",
      changes: [
        "📦 前端资源变更： 不变 28 | 修改 2",
        "📝 webpack-fcd3cb604bdd2e6d.js → webpack-167217394b1418fd.js (46 处实质变更 + 4 噪音已过滤)",
        "  - !=typeof trustedTypes&&trustedTypes.createPolicy&&(d=trustedTypes.createPolicy(",
        "  - ),t=0;t",
      ],
      meta: {
        assetStats: { unchanged: 28, renamed: 0, modified: 2, added: 0, removed: 0, noiseFiles: 0, noiseCount: 0, substantiveFiles: 2, substantiveCount: 46, substantiveFileNames: ["8101-706af7c3a9ce2627.js", "webpack-167217394b1418fd.js"] },
      },
      snapshotUpdate: { key: "castore", features: {} },
    },
    {
      url: "https://flap.sh/launch",
      changes: [
        "📦 前端资源变更： 不变 28 | 修改 2",
        "📝 webpack-fcd3cb604bdd2e6d.js → webpack-167217394b1418fd.js (46 处实质变更 + 4 噪音已过滤)",
        "  - !=typeof trustedTypes&&trustedTypes.createPolicy&&(d=trustedTypes.createPolicy(",
      ],
      meta: {
        assetStats: { unchanged: 28, renamed: 0, modified: 2, added: 0, removed: 0, noiseFiles: 0, noiseCount: 0, substantiveFiles: 2, substantiveCount: 46, substantiveFileNames: ["8101-706af7c3a9ce2627.js", "webpack-167217394b1418fd.js"] },
      },
      snapshotUpdate: { key: "launch", features: {} },
    },
  ]);

  assert.doesNotMatch(notification.content, /资源范围/);
  assert.doesNotMatch(notification.content, /runtime/);
  assert.doesNotMatch(notification.content, /共享 chunk/);
  assert.match(notification.content, /\*\*资源统计\*\*[\s\S]*修改 2/);
  assert.doesNotMatch(notification.content, /完整资源\/UI\/实现信号见 Diff 详情/);
  assert.doesNotMatch(notification.content, /trustedTypes|t=0;t/);
  assert.doesNotMatch(notification.content, /!=typeof/);
});

test("vault factory card summarizes counts before details", () => {
  const addedFactory = "0x0000000000000000000000000000000000000001";
  const modifiedFactory = "0x0000000000000000000000000000000000000002";
  const content = __testables.formatVaultFactoryChanges({
    added: [{ name: "Gift Vault", factory: addedFactory, showInCAStore: true, ai: false, enabled: true, constraints: { min: 1 } }],
    removed: [],
    modified: [{ name: "Old Vault", factory: modifiedFactory, diffs: ["enabled: true → false"] }],
  });

  assert(content.startsWith("- 新增 1 个 / 移除 0 个 / 修改 1 个"));
  assert.doesNotMatch(content, /结论摘要|证据详情/);
  assert(content.indexOf("新增 1") < content.indexOf("Gift Vault"));
  assert(content.indexOf("Gift Vault") < content.indexOf("Old Vault"));
  assert.match(content, /enabled：<font color="red">true<\/font> → <font color="green">false<\/font>/);
  assert.match(content, new RegExp(`https://flap\\.sh/launch\\?vaultfactory=${addedFactory}&chain=bnb&lang=zh`));
  assert.match(content, new RegExp(`https://flap\\.sh/launch\\?vaultfactory=${modifiedFactory}&chain=bnb&lang=zh`));
});

test("hidden new vault factory also includes its Flap launch link", () => {
  const factory = "0x0000000000000000000000000000000000000003";
  const content = __testables.formatVaultFactoryChanges({
    added: [{ name: "Hidden Vault", factory, showInCAStore: false, ai: false, enabled: true }],
    removed: [],
    modified: [],
  });
  assert.match(content, /新增隐藏金库工厂/);
  assert.match(content, new RegExp(`https://flap\\.sh/launch\\?vaultfactory=${factory}&chain=bnb&lang=zh`));
});

test("round vault factory aggregation stabilizes conflicting page snapshots", () => {
  const factory = "0xD5f57C8FbFFE993ca7c73858DEBE18f79ff4a3F8";
  const entries = [
    {
      url: "https://flap.sh/bnb/CAstore",
      map: { [factory]: { name: "ShortOnlyVaultOracle", factory, enabled: true, showInCAStore: false, ai: false, constraints: null } },
    },
    {
      url: "https://flap.sh/launch",
      map: { [factory]: { name: "ShortOnlyVaultOracle", factory, enabled: true, showInCAStore: true, ai: false, constraints: null } },
    },
    {
      url: "https://flap.sh/create",
      map: { [factory]: { name: "ShortOnlyVaultOracle", factory, enabled: true, showInCAStore: false, ai: false, constraints: null } },
    },
  ];

  const { map, conflicts } = __testables.mergeRoundVaultFactoryMaps(entries);
  const diff = __testables.diffVaultFactories({
    [factory]: { name: "ShortOnlyVaultOracle", factory, enabled: true, showInCAStore: true, ai: false, constraints: null },
  }, map);

  assert.equal(map[factory].showInCAStore, false);
  assert(conflicts.some(c => c.field === "showInCAStore"));
  assert.equal(diff.modified.length, 1);
  assert.deepEqual(diff.modified[0].diffs, ["showInCAStore: true → false"]);
});

test("vault factory extraction resolves webpack aliases for visible CAStore vault changes", () => {
  const chunk = `
  (self.webpackChunk_N_E=self.webpackChunk_N_E||[]).push([[1],{
    78770:function(e,t,a){"use strict";a.d(t,{JY:function(){return d},ON:function(){return l}});let l="IndexVault",d="0x5418f7e8fF90354DB0eCD48c8b710219244Eb3C5";},
    56704:function(e,t,a){"use strict";a.d(t,{KB:function(){return s},Fn:function(){return d},vg:function(){return r}});let r="StocksVault",s="0x40a9a2FDa017E0923EA0B403F2f063f9E51168Fb",d=["0xf8aC088F06D155f3C3F531f1Ef80B14f1604530a"];}
  }]);
  var r=a(78770),i=a(56704);
  const config={taxVaults:{vaultTypes:[
    {name:r.ON,factory:r.JY,enabled:!0,showInCAStore:!0,constraints:{minDividendBps:0,maxDividendBps:0},descriptionI18nKey:"vaults.IndexVault.description",shortDescriptionI18nKey:"vaults.IndexVault.shortDescription",logo:"/stocks-vault-logo.svg"},
    {name:i.vg,factory:i.KB,enabled:!0,showInCAStore:!1,constraints:{minDividendBps:0,maxDividendBps:0},extra:{legacyFactories:i.Fn.join(",")},descriptionI18nKey:"vaults.StocksVault.description",shortDescriptionI18nKey:"vaults.StocksVault.shortDescription",logo:"/stocks-vault-logo.svg"}
  ]}};
  `;

  const vf = __testables.extractVaultFactories(chunk);
  const map = Object.fromEntries(vf.factories.map(v => [v.factory.toLowerCase(), v]));
  const index = map["0x5418f7e8ff90354db0ecd48c8b710219244eb3c5"];
  const stocks = map["0x40a9a2fda017e0923ea0b403f2f063f9e51168fb"];

  assert.equal(index.name, "IndexVault");
  assert.equal(index.showInCAStore, true);
  assert.equal(index.descriptionI18nKey, "vaults.IndexVault.description");
  assert.equal(stocks.name, "StocksVault");
  assert.equal(stocks.showInCAStore, false);
  assert.equal(stocks.legacyFactories, "0xf8aC088F06D155f3C3F531f1Ef80B14f1604530a");

  const diff = __testables.diffVaultFactories({
    "0x40a9a2FDa017E0923EA0B403F2f063f9E51168Fb": { ...stocks, showInCAStore: true },
  }, __testables.mergeRoundVaultFactoryMaps([{ url: "https://flap.sh/bnb/CAstore", map: __testables.factoryListToMap(vf.factories) }]).map);
  const content = __testables.formatVaultFactoryChanges(diff);
  const title = __testables.buildVaultFactoryChangeTitle(diff, "🏦 ");

  assert.equal(diff.added.length, 1);
  assert.equal(diff.modified.length, 1);
  assert.match(title, /新增可见 1 \/ 下架 1/);
  assert.match(content, /IndexVault/);
  assert.match(content, /0x5418f7e8fF90354DB0eCD48c8b710219244Eb3C5/);
  assert.match(content, /https:\/\/flap\.sh\/launch\?vaultfactory=0x5418f7e8fF90354DB0eCD48c8b710219244Eb3C5&chain=bnb&lang=zh/);
  assert.match(content, /StocksVault/);
  assert.match(content, /https:\/\/flap\.sh\/launch\?vaultfactory=0x40a9a2FDa017E0923EA0B403F2f063f9E51168Fb&chain=bnb&lang=zh/);
  assert.match(content, /https:\/\/flap\.sh\/launch\?vaultfactory=0xf8aC088F06D155f3C3F531f1Ef80B14f1604530a&chain=bnb&lang=zh/);
  assert.match(content, /showInCAStore/);
});

test("Vault Portal log extraction detects on-chain registered vault address", () => {
  const log = {
    address: "0x90497450f2a706f1951b5bdda52b4e5d16f34c06",
    topics: ["0xd8cf270eb9827992a063745f0afaa72431f8c63fc46736f8b484862dcc709787"],
    data: "0x0000000000000000000000005418f7e8ff90354db0ecd48c8b710219244eb3c50000000000000000000000000000000000000000000000000000000000000001" + '0'.repeat(128),
    blockHash: '0x' + 'bb'.repeat(32), logIndex: '0x0',
    blockNumber: "0x66c7754",
    transactionHash: "0x9e239cd0483e66d8f077f786fd5bfdee4036e838c0dedf680f63eabbd2614e68",
  };

  const addresses = __testables.extractRegistryVaultAddressesFromLog(log);
  const content = __testables.buildRegistryMonitorContent([{
    vault: addresses[0],
    txHash: log.transactionHash,
    blockNumber: Number.parseInt(log.blockNumber, 16),
    topic0: log.topics[0],
  }], { fromBlock: 107771732, toBlock: 107771732 });

  assert.deepEqual(addresses, ["0x5418f7e8ff90354db0ecd48c8b710219244eb3c5"]);
  assert.match(content, /Vault Portal 发现新金库 1 个/);
  assert.match(content, /Vault Portal:/);
  assert.doesNotMatch(content, /证据详情/);
  assert.match(content, /0x5418f7e8ff90354db0ecd48c8b710219244eb3c5/);
  assert.match(content, /金库链接：\[打开金库\]\(https:\/\/flap\.sh\/launch\?vaultfactory=0x5418f7e8ff90354db0ecd48c8b710219244eb3c5&chain=bnb&lang=zh\)/);
  assert.match(content, /0x9e239cd0/);
  assert.equal(
    __testables.buildVaultFactoryLaunchUrl(addresses[0]),
    "https://flap.sh/launch?vaultfactory=0x5418f7e8ff90354db0ecd48c8b710219244eb3c5&chain=bnb&lang=zh",
  );
});

test("operational notice card is readable and action oriented", () => {
  const content = __testables.buildOperationalNoticeContent({
    status: "页面请求失败",
    url: "https://flap.sh/launch",
    severity: "orange",
    reason: "HTTP 403",
    consecutiveFailures: 3,
  });

  assert(content.startsWith("- 状态: 页面请求失败"));
  assert.match(content, /- 状态: 页面请求失败/);
  assert.match(content, /- 连续失败: 3 次/);
  assert.match(content, /- 页面: \[\/launch\]\(https:\/\/flap\.sh\/launch\)/);
  assert.doesNotMatch(content, /结论摘要|证据详情|打开页面/);
  assert.doesNotMatch(content, /建议动作/);
  assert.match(content, /HTTP 403/);
});

test("full diff uses detailed lines without summary truncation", () => {
  const diff = __testables.buildFlapFullDiff({
    diffTitle: "=== Flap.sh 详细 Diff ===",
    url: "https://flap.sh",
    changes: ["📝 chunk.js (20 处实质变更)", "  ... 还有 12 处新增"],
    meta: {
      fullDiffLines: [
        "【前端资源完整 Diff】",
        "文件: chunk.js",
        "+ long added string 001",
        "+ long added string 020",
      ],
    },
  });

  assert.match(diff, /long added string 001/);
  assert.match(diff, /long added string 020/);
  assert.doesNotMatch(diff, /\.\.\. 还有 12 处新增/);
});

test("flap cards keep every readable copy change without truncation", () => {
  const longOld = `旧文案-${"完整内容".repeat(80)}`;
  const longNew = `新文案-${"完整内容".repeat(80)}`;
  const textChanges = Array.from({ length: 15 }, (_, i) => ({
    type: "modified",
    oldText: `${longOld}-${i}`,
    newText: `${longNew}-${i}`,
  }));
  const content = __testables.buildCardBriefing(
    "https://flap.sh/create",
    null,
    textChanges.length,
    0,
    [],
    textChanges,
  );
  assert.match(content, new RegExp(`${longOld}-14`));
  assert.match(content, new RegExp(`${longNew}-14`));
  assert.doesNotMatch(content, /完整内容\.\.\.|完整内容…|还有 \d+ 处修改/);
});

const awdhFixture = JSON.parse(readFileSync(new URL('./fixtures/safe-awdh-proposal.json', import.meta.url), 'utf8'));
const awdhConfigLog = awdhFixture.logs.find(log => log.topics[0] === QUOTE_TOKEN_CONFIGURATION_V2_EVENT_TOPIC);
const awdhRouteLog = awdhFixture.logs.find(log => log.topics[0] === QUOTE_ROUTE_EVENT_TOPIC);
const awdhConfigResult = '0x' + awdhConfigLog.data.slice(66);
const awdhRpc = async (method, params) => factoryGetterResult(method, params, awdhConfigResult, BOOLEAN_FALSE_RESULT);

test('real aWDH route-only event notifies, preserves evidence and deduplicates after restart', async () => {
  const state = createFactoryPoolState();
  await ingestFactoryPoolEvent({ state, logEntry: awdhConfigLog, rpcCall: awdhRpc });
  const result = await ingestFactoryPoolEvent({ state, logEntry: awdhRouteLog, rpcCall: awdhRpc });
  assert.equal(result.changes.length, 1);
  assert.equal(result.changes[0].type, 'route');
  assert.equal(result.changes[0].current.swapRoute[1].fee, 9000);
  assert.equal(result.changes[0].current.routeEvidence.txHash, awdhFixture.transactionHash);
  const restored = migrateFactoryPoolState(JSON.parse(JSON.stringify(state)));
  assert.equal(restored.assets[result.item.quoteToken].fingerprint, state.assets[result.item.quoteToken].fingerprint);
  const duplicate = await ingestFactoryPoolEvent({ state: restored, logEntry: awdhRouteLog, rpcCall: awdhRpc });
  assert.equal(duplicate.duplicate, true);
  const card = __testables.buildFactoryPoolMonitorContent({ ...result, state });
  assert.match(card, /兑换路径更新/);
  assert.match(card, /tickSpacing 90/);
  assert.ok(FACTORY_POOL_STATE_EVENT_TOPICS.includes(QUOTE_ROUTE_EVENT_TOPIC));
});

test('route evidence is persisted before failed getter and retained for retry', async () => {
  const state = createFactoryPoolState();
  let persisted;
  const result = await ingestFactoryPoolEvent({ state, logEntry: awdhRouteLog,
    rpcCall: async () => { throw new Error('node behind'); },
    persistState: async value => { persisted = structuredClone(value); } });
  assert.equal(result.changes.length, 0);
  const token = decodeQuoteRoute(awdhRouteLog.data).quoteToken;
  assert.equal(persisted.candidates[token].eventRoute.length, 2);
  assert.equal(persisted.candidates[token].pendingVerification, true);
  const restored = migrateFactoryPoolState(persisted);
  restored.deploymentBlock = 1;
  restored.deploymentTxChecked = true;
  restored.currentImplementation = '0x1111111111111111111111111111111111111111';
  restored.headLastScannedBlock = 123583332;
  const retry = await runFactoryPoolScan({ state: restored, config: { scanCatchup: false },
    rpcCall: async (method, params) => {
      if (method === 'eth_chainId') return '0x38';
      if (method === 'eth_blockNumber') return '0x75dbb65';
      if (method === 'eth_getLogs') return [];
      if (method === 'eth_getStorageAt') return '0x' + '0'.repeat(24) + restored.currentImplementation.slice(2);
      return awdhRpc(method, params);
    } });
  assert.equal(retry.changes.length, 1);
  assert.equal(restored.assets[token].swapRoute[1].fee, 9000);
  assert.equal(restored.candidates[token].pendingVerification, false);
});

test('route updates survive Feishu failure and are acknowledged only after delivery', async () => {
  const state = createFactoryPoolState();
  await ingestFactoryPoolEvent({ state, logEntry: awdhConfigLog, rpcCall: awdhRpc });
  const opts = { saveStateFn: () => {}, scheduleMetadataFn: () => {},
    scanFn: async ({ state }) => {
      const result = await ingestFactoryPoolEvent({ state, logEntry: awdhRouteLog, rpcCall: awdhRpc });
      return { ...result, changed: result.changes.length > 0 };
    } };
  await __testables.checkFlapFactoryPools(state, { ...opts, sendCardFn: async () => null });
  assert.equal(state.pendingChanges.length, 1);
  assert.equal(state.pendingChanges[0].type, 'route');
  const result = await __testables.checkFlapFactoryPools(state, { ...opts, sendCardFn: async () => 'route-card' });
  assert.equal(result.sent, true);
  assert.equal(state.pendingChanges.length, 0);
});

test('route decoder rejects truncated arrays and preserves signed values and extra slot', () => {
  assert.throws(() => decodeQuoteRoute(awdhRouteLog.data.slice(0, -64)), /tuple/);
  const words = awdhRouteLog.data.slice(2).match(/.{64}/g);
  words[6] = ((1n << 256n) - 90n).toString(16);
  words[8] = '1'.padStart(64, '0');
  const route = decodeQuoteRoute('0x' + words.join(''));
  assert.equal(route.hops[0].tickSpacing, -90);
  assert.equal(route.hops[0].extraWord, '0x' + words[8]);
});

test('concurrent older getter snapshots cannot overwrite newer route evidence', async () => {
  const state = createFactoryPoolState();
  await ingestFactoryPoolEvent({ state, logEntry: awdhConfigLog, rpcCall: awdhRpc });
  await ingestFactoryPoolEvent({ state, logEntry: awdhRouteLog, rpcCall: awdhRpc });
  const token = decodeQuoteRoute(awdhRouteLog.data).quoteToken;
  const stale = structuredClone(state);
  stale.assets[token].lastVerifiedBlock = 123583400;
  stale.assets[token].swapRoute = [];
  stale.assets[token].routeEvidence = { blockNumber: 123583300, logIndex: 0 };
  stale.candidates[token].eventRoute = [];
  stale.candidates[token].routeEvidence = stale.assets[token].routeEvidence;
  __testables.mergeFactoryPoolScanState(state, stale);
  assert.equal(state.assets[token].swapRoute.length, 2);
  assert.equal(state.candidates[token].eventRoute.length, 2);
  assert.equal(state.assets[token].lastVerifiedBlock, 123583400);
});

test('out-of-order and removed route logs never roll back the stored route', async () => {
  const state = createFactoryPoolState();
  await ingestFactoryPoolEvent({ state, logEntry: awdhRouteLog, rpcCall: awdhRpc });
  const token = decodeQuoteRoute(awdhRouteLog.data).quoteToken;
  const emptyRouteData = '0x' + awdhRouteLog.data.slice(2, 130) + '0'.repeat(64);
  const oldLog = { ...awdhRouteLog, data: emptyRouteData, blockNumber: '0x75dbb64', transactionHash: '0x' + 'ab'.repeat(32) };
  const result = await ingestFactoryPoolEvent({ state, logEntry: oldLog, rpcCall: awdhRpc });
  assert.equal(result.changes.length, 0);
  assert.equal(state.assets[token].swapRoute.length, 2);
  const removed = await ingestFactoryPoolEvent({ state, logEntry: { ...awdhRouteLog, removed: true }, rpcCall: awdhRpc });
  assert.equal(removed.removed, true);
});


test("early signal delivery retains failed cards and acknowledges only the delivered snapshot", async () => {
  const state = { pendingChanges: [{ id: "first", kind: "observation", detail: "备货", observedAt: "2026-09-25" }], tokens: {}, events: {}, health: {} };
  let saved = 0;
  const fail = await __testables.deliverFlapEarlySignals(state, { sendCardFn: async () => null, saveStateFn: () => { saved++; } });
  assert.equal(fail.sent, false);
  assert.equal(state.pendingChanges.length, 1);
  const ok = await __testables.deliverFlapEarlySignals(state, { sendCardFn: async () => {
    state.pendingChanges.push({ id: "during-send", kind: "observation", detail: "后续动作" });
    return "message-id";
  }, saveStateFn: () => { saved++; } });
  assert.equal(ok.sent, true);
  assert.deepEqual(state.pendingChanges.map(x => x.id), ["during-send"]);
  assert.equal(saved, 2); // Persist the delivery plan before sending, then acknowledge.
});

test('archive endpoint failure never quarantines recent log queries and only two queries run at once', async () => {
  const originalFetch = globalThis.fetch;
  const urls = ['https://first.rpc', 'https://second.rpc'];
  __testables.resetBscRpcHealth();
  let active = 0, peak = 0;
  globalThis.fetch = async (url, opts) => {
    active++; peak = Math.max(peak, active);
    const request = JSON.parse(opts.body);
    if (request.method === 'eth_blockNumber') { active--; return {ok:true,json:async()=>({result:'0x5000'})}; }
    const filter = request.params[0];
    await new Promise(resolve => setTimeout(resolve, 2));
    active--;
    return { ok: true, json: async () => Number(filter.fromBlock) < 8192 ? { error: { message: 'public endpoint only serves recent blocks (last 8192)' } } : { result: [] } };
  };
  try {
    await assert.rejects(__testables.executeBscGetLogsRequest([{fromBlock:'0x1',toBlock:'0x2'}], {rpcUrls:urls,history:true}), /only serves recent/);
    await __testables.executeBscGetLogsRequest([{fromBlock:'0x4000',toBlock:'0x4800'}], {rpcUrls:urls,history:true});
    await Promise.all(Array.from({length:6}, () => __testables.executeBscGetLogsRequest([{fromBlock:'0x4000',toBlock:'0x4001'}], {rpcUrls:urls})));
    assert.ok(peak <= 2);
  } finally { globalThis.fetch = originalFetch; __testables.resetBscRpcHealth(); }
});


test("registry preserves old gap and continues live scans while history RPC is blocked", async () => {
  const snapshot = {registryMonitor:{lastBlock:100,knownVaults:{},lagBlocks:999}};
  let head=10000;
  const rpcCallFn=async method=>method==='eth_blockNumber'?'0x'+head.toString(16):[];
  await __testables.checkFlapRegistryLogs(snapshot,{rpcCallFn, persistStateFn: () => {}});
  const state=snapshot.registryMonitor;
  assert.equal(state.lastBlock,10000);
  assert.equal(state.lagBlocks,0);
  assert.deepEqual(state.realtimeGaps,[{from:101,to:9980}]);
  let release, started;
  const entered=new Promise(resolve=>{started=resolve;});
  const waiting=new Promise(resolve=>{release=resolve;});
  const history=__testables.checkFlapRegistryLogs(snapshot,{history:true,persistStateFn: () => {},rpcCallFn:async (_method,_params,opts)=>{
    assert.equal(opts.history,true);started();await waiting;throw new Error('archive unavailable');
  }});
  const rejected=assert.rejects(history,/archive unavailable/);
  await entered;
  head=10010;
  await __testables.checkFlapRegistryLogs(snapshot,{rpcCallFn, persistStateFn: () => {}});
  assert.equal(state.lastBlock,10010);
  assert.equal(state.historyLastBlock,100);
  assert.equal(state.historyEndBlock,9980);
  release();await rejected;
  const reloaded=JSON.parse(JSON.stringify(snapshot));
  const ranges=[];
  await __testables.checkFlapRegistryLogs(reloaded,{history:true,persistStateFn: () => {},rpcCallFn:async (_method,params)=>{ranges.push(params[0]);return [];}});
  assert.equal(Number(ranges[0].fromBlock),101);
  assert.equal(reloaded.registryMonitor.lastBlock,10010);
  assert.equal(reloaded.registryMonitor.historyLastBlock,3100);
});

test("registry recalculates lag even on RPC failure without losing the recovered gap", async()=>{
 const snapshot={registryMonitor:{lastBlock:100,knownVaults:{},lagBlocks:1}};
 await assert.rejects(__testables.checkFlapRegistryLogs(snapshot,{persistStateFn: () => {},rpcCallFn:async method=>{
  if(method==='eth_blockNumber')return '0x2710';throw new Error('RPC down');
 }}),/RPC down/);
 assert.equal(snapshot.registryMonitor.lagBlocks,20);
 assert.deepEqual(snapshot.registryMonitor.realtimeGaps,[{from:101,to:9980}]);
});

test("Factory startup backfill ignores a stale head and caps the recent window",async()=>{
 const ranges=[];
 const result=await __testables.backfillFactoryPoolFeedEvents({enqueue:async()=>{}},10000,async(method,params)=>{
  if(method==='eth_blockNumber')return '0x64';ranges.push(params[0]);return [];
 },undefined,2000,20000);
 assert.equal(result.latest,20000);
 assert.equal(result.fromBlock,15001);
 assert.equal(Number(ranges.at(-1).toBlock),20000);
});


test('realtime empty logs check head while history accepts one provider', async()=>{
 const original=globalThis.fetch;const calls=[];__testables.resetBscRpcHealth();
 globalThis.fetch=async(url,opts)=>{const req=JSON.parse(opts.body);calls.push(req.method);return {ok:true,json:async()=>({result:req.method==='eth_blockNumber'?'0x100':[]})};};
 try{
  assert.deepEqual(await __testables.executeBscGetLogsRequest([{fromBlock:'0x64',toBlock:'0x65'}],{rpcUrls:['https://healthy.rpc']}),[]);
  assert.deepEqual(calls,['eth_blockNumber','eth_getLogs']);
  assert.deepEqual(await __testables.executeBscGetLogsRequest([{fromBlock:'0x64',toBlock:'0x65'}],{rpcUrls:['https://healthy.rpc'],history:true}),[]);
  assert.deepEqual(calls,['eth_blockNumber','eth_getLogs','eth_getLogs']);
 }finally{globalThis.fetch=original;__testables.resetBscRpcHealth();}
});

test('historical logs fall back on invalid response and reject all failed providers', async () => {
 const original=globalThis.fetch; __testables.resetBscRpcHealth(); const calls=[];
 globalThis.fetch=async url=>{calls.push(String(url));return {ok:true,json:async()=>({result:String(url).includes('bad')?null:[]})};};
 try {
  assert.deepEqual(await __testables.executeBscGetLogsRequest([{fromBlock:'0x64',toBlock:'0x65'}],{rpcUrls:['https://bad.rpc','https://good.rpc'],history:true}),[]);
  assert.deepEqual(calls,['https://bad.rpc','https://good.rpc']);
  __testables.resetBscRpcHealth();
  await assert.rejects(__testables.executeBscGetLogsRequest([{fromBlock:'0x64',toBlock:'0x65'}],{rpcUrls:['https://bad.rpc'],history:true}),/无可用节点.*非数组/);
 } finally {globalThis.fetch=original;__testables.resetBscRpcHealth();}
});

test('realtime empty logs reject a lagging provider and report provider names',async()=>{
 const original=globalThis.fetch;__testables.resetBscRpcHealth();
 globalThis.fetch=async(url,opts)=>{const req=JSON.parse(opts.body);return {ok:true,json:async()=>({result:req.method==='eth_blockNumber'?'0x60':[]})};};
 try{await assert.rejects(__testables.executeBscGetLogsRequest([{fromBlock:'0x64',toBlock:'0x65'}],{rpcUrls:['https://lagging.rpc']}),/lagging.rpc: 节点尚未同步/);}
 finally{globalThis.fetch=original;__testables.resetBscRpcHealth();}
});

test('live logs avoid a lagging node before requesting logs and use a synced fallback', async () => {
 const original=globalThis.fetch;__testables.resetBscRpcHealth();const calls=[];
 globalThis.fetch=async(url,options)=>{const req=JSON.parse(options.body);calls.push([url,req.method]);return {ok:true,json:async()=>({result:req.method==='eth_blockNumber'?(url.includes('lag')?'0x63':'0x65'):[]})};};
 try {
  assert.deepEqual(await __testables.executeBscGetLogsRequest([{fromBlock:'0x64',toBlock:'0x65'}],{rpcUrls:['https://lag.test','https://synced.test'],history:false}),[]);
  assert.ok(!calls.some(([url,method])=>url.includes('lag')&&method==='eth_getLogs'));
  assert.ok(calls.some(([url,method])=>url.includes('synced')&&method==='eth_getLogs'));
 } finally {globalThis.fetch=original;__testables.resetBscRpcHealth();}
});

test('address-required log nodes are skipped for discovery without poisoning address filters', async () => {
 const original=globalThis.fetch;__testables.resetBscRpcHealth();const calls=[];
 globalThis.fetch=async(url,options)=>{const req=JSON.parse(options.body);calls.push(url);return {ok:true,json:async()=>url.includes('learn')&&!req.params[0].address?{error:{message:'Please specify an address in your request'}}:{result:[]}};};
 const filter={fromBlock:'0x64',toBlock:'0x65',topics:['topic']};
 try {
  await __testables.executeBscGetLogsRequest([filter],{rpcUrls:['https://bsc.publicnode.com','https://good.test'],history:true});
  assert.deepEqual(calls,['https://good.test']);
  calls.length=0;
  await __testables.executeBscGetLogsRequest([filter],{rpcUrls:['https://learn.test','https://good.test'],history:true});
  assert.ok(calls.includes('https://learn.test'));
  calls.length=0;
  await assert.rejects(__testables.executeBscGetLogsRequest([filter],{rpcUrls:['https://learn.test'],history:true}),/不支持无合约地址/);
  assert.equal(calls.length,0);
  await __testables.executeBscGetLogsRequest([{...filter,address:FLAP_FACTORY_PROXY}],{rpcUrls:['https://learn.test'],history:true});
  assert.deepEqual(calls,['https://learn.test']);
 } finally {globalThis.fetch=original;__testables.resetBscRpcHealth();}
});

test('Factory only advances to a successfully queried log head and later catches its tail', async () => {
 const original=globalThis.fetch;__testables.resetBscRpcHealth();let logHead=103;const ranges=[];
 const state=createFactoryPoolState();const implementation='0x'+'1'.repeat(40);
 Object.assign(state,{deploymentBlock:1,deploymentTxChecked:true,currentImplementation:implementation,lastScannedBlock:100,headLastScannedBlock:100});
 // The provider's advertised head can itself be ahead of its log backend.
 globalThis.fetch=async(_url,options)=>{const req=JSON.parse(options.body);if(req.method==='eth_blockNumber')return {ok:true,json:async()=>({result:'0x69'})};const end=Number(req.params[0].toBlock);ranges.push(end);return {ok:true,json:async()=>end>logHead?{error:{message:`block range extends beyond current head block: requested ${end}, head ${logHead}`}}:{result:[]}};};
 const rpcCall=async(method,params)=>{
  if(method==='eth_chainId')return '0x38';if(method==='eth_blockNumber')return '0x69';
  if(method==='eth_getLogs')return __testables.executeBscGetLogsRequest(params,{history:false,rpcUrls:['https://head.test']});
  if(method==='eth_getStorageAt')return '0x'+'0'.repeat(24)+implementation.slice(2);
  if(method==='eth_getCode')return '0x6000';throw new Error('unexpected '+method);
 };
 try {
  const options={state,rpcCall,config:{confirmations:0,scanCatchup:false,scanAssets:false}};
  await runFactoryPoolScan(options);
  assert.equal(state.headLastScannedBlock,103);
  assert.equal(state.lastScannedBlock,103);
  assert.deepEqual(ranges,[105,103]);
  logHead=105;await new Promise(r=>setTimeout(r,550));
  await runFactoryPoolScan(options);
  assert.equal(state.headLastScannedBlock,105);
  assert.equal(state.lastScannedBlock,105);
 } finally {globalThis.fetch=original;__testables.resetBscRpcHealth();}
});


test('strict batch validation retries another node instead of accepting a partial response', async () => {
  const original = globalThis.fetch, urls = __testables.CONFIG.bscRpcUrls;
  __testables.CONFIG.bscRpcUrls = ['https://partial.test', 'https://complete.test'];
  __testables.resetBscRpcHealth();
  let count = 0;
  globalThis.fetch = async (url, options) => {
    count++;
    const payload = JSON.parse(options.body);
    return { ok: true, json: async () => payload.map(item => ({ id: item.id, result: url.includes('partial') && item.id === 2 ? null : '0x1' })) };
  };
  try {
    const result = await __testables.bscRpcBatch([{ method: 'eth_call', params: [1] }, { method: 'eth_call', params: [2] }], { requireAllResults: true });
    assert.deepEqual(result, ['0x1', '0x1']);
    assert.equal(count, 2);
  } finally { globalThis.fetch = original; __testables.CONFIG.bscRpcUrls = urls; __testables.resetBscRpcHealth(); }
});

test('a batch of optional reverted getters remains distinct from an unavailable RPC provider', async () => {
  const original = globalThis.fetch, urls = __testables.CONFIG.bscRpcUrls;
  __testables.CONFIG.bscRpcUrls = ['https://optional.test']; __testables.resetBscRpcHealth();
  globalThis.fetch = async (_url, options) => ({ ok: true, json: async () => JSON.parse(options.body).map(item => ({ id: item.id, error: { code: 3, message: 'execution reverted' } })) });
  try {
    const calls = [{ method: 'eth_call', params: [1] }, { method: 'eth_call', params: [2] }];
    assert.deepEqual(await __testables.bscRpcBatch(calls), [null, null]);
    await assert.rejects(__testables.bscRpcBatch(calls, { requireAllResults: true }), /空结果/);
  } finally { globalThis.fetch = original; __testables.CONFIG.bscRpcUrls = urls; __testables.resetBscRpcHealth(); }
});

test('simultaneous Flap head reads share a request and provider quota blocks the ordinary lane too', async () => {
  const original = globalThis.fetch, urls = __testables.CONFIG.bscRpcUrls;
  __testables.CONFIG.bscRpcUrls = ['https://quota.test']; __testables.resetBscRpcHealth();
  let count = 0;
  globalThis.fetch = async () => { count++; await new Promise(r => setTimeout(r, 5)); return { ok: true, json: async () => ({result:'0x64'}) }; };
  try {
    assert.deepEqual(await Promise.all([1,2,3].map(() => __testables.bscRpcCall('eth_blockNumber'))), ['0x64','0x64','0x64']);
    assert.equal(count, 1);
    __testables.rpcControl.failure('https://quota.test', new Error('HTTP 429'));
    await assert.rejects(__testables.bscRpcCall('eth_getCode', ['0x1', 'latest']), /冷却/);
    assert.equal(count, 1);
  } finally { globalThis.fetch = original; __testables.CONFIG.bscRpcUrls = urls; __testables.resetBscRpcHealth(); }
});

test('read, realtime logs and historical logs use isolated pools', async () => {
  const original = globalThis.fetch, pools = __testables.CONFIG.rpcPools;
  __testables.CONFIG.rpcPools = { block: ['https://blocks.test'], read: ['https://read.test'], realtime: ['https://live.test'], history: ['https://history-a.test', 'https://history-b.test'] };
  __testables.resetBscRpcHealth(); const calls = [];
  globalThis.fetch = async (url, opts) => {
    const payload = JSON.parse(opts.body); calls.push([url, payload.method]);
    return { ok: true, json: async () => ({ result: payload.method === 'eth_getLogs' ? [] : '0x100' }) };
  };
  try {
    await __testables.bscRpcCall('eth_blockNumber');
    await __testables.bscRpcCall('eth_getCode', ['0x1', 'latest']);
    await __testables.bscRpcCall('eth_getLogs', [{ fromBlock: '0x64', toBlock: '0x65' }], { history: false });
    await __testables.bscRpcCall('eth_getLogs', [{ fromBlock: '0x64', toBlock: '0x65' }], { history: true });
    assert.deepEqual(calls, [['https://blocks.test','eth_blockNumber'], ['https://read.test','eth_getCode'], ['https://live.test','eth_blockNumber'], ['https://live.test','eth_getLogs'], ['https://history-a.test','eth_getLogs']]);
  } finally { globalThis.fetch = original; __testables.CONFIG.rpcPools = pools; __testables.resetBscRpcHealth(); }
});


test('early signals reuse token metadata after delivery and patch names without changing signal evidence', async () => {
  const token = '0x46ceefda28dd7207059ed19b0acdc026955bb15c';
  const state = { pendingChanges: [{id:'name-first',token,kind:'observation',detail:'准备操作',observedAt:'2026-09-26'}], tokens:{[token]:{}}, events:{}, health:{} };
  let complete, calls = 0, original, patched;
  const options = { saveStateFn:()=>{}, sendCardFn:async (_title,content)=>{original=content;return 'name-card';},
    resolveMetadataFn:async addresses=>{calls++;assert.deepEqual(addresses,[token]);return new Promise(resolve=>{complete=resolve;});},
    patchCardFn:async (id,_title,content)=>{assert.equal(id,'name-card');patched=content;} };
  const result = await __testables.deliverFlapEarlySignals(state, options);
  assert.equal(result.sent,true);
  assert.equal(state.pendingChanges.length,0);
  assert.equal(patched,undefined);
  state.tokens[token].effectiveEnabled = true;
  complete({metadata:{[token]:{name:'Example Asset',symbol:'EX',source:'goplus'}}});
  await result.metadataPromise;
  assert.equal(patched.replace('[Example Asset]', '[0x46ce…b15c]'),original);
  assert.equal(state.tokens[token].name,'Example Asset');
  state.pendingChanges.push({id:'name-second',token,kind:'observation',detail:'后续操作'});
  await __testables.deliverFlapEarlySignals(state, options);
  assert.match(original,/资产：\[Example Asset\]/);
  assert.equal(calls,1);
});

test('failed early name lookups keep delivered signals and respect metadata retry cooldown', async () => {
  const token = '0x'+'1'.repeat(40);
  const state = {pendingChanges:[{id:'lookup-fail',token,kind:'observation',detail:'准备'}],tokens:{[token]:{}},events:{},health:{}};
  let calls=0, patches=0;
  const options={sendCardFn:async()=> 'delivered',saveStateFn:()=>{},now:()=>1000,
    resolveMetadataFn:async()=>{calls++;throw Error('name API unavailable');},patchCardFn:async()=>{patches++;}};
  const result=await __testables.deliverFlapEarlySignals(state,options);
  await result.metadataPromise;
  assert.equal(state.pendingChanges.length,0);
  assert.ok(Date.parse(state.tokens[token].nameNextRetryAt)>1000);
  state.pendingChanges.push({id:'lookup-next',token,kind:'observation',detail:'后续'});
  await __testables.deliverFlapEarlySignals(state,options);
  assert.equal(calls,1);
  assert.equal(patches,0);
});

test('multipart early signal cards enrich only their matching original part', async () => {
  const token='0x'+'3'.repeat(40), second='0x'+'4'.repeat(40);
  const state={pendingChanges:[{id:'long-one',token,kind:'observation',detail:'完整证据'.repeat(1200)},{id:'long-two',token:second,kind:'observation',detail:'第二资产'}],tokens:{[token]:{},[second]:{}},events:{},health:{}};
  let originals=[];const patched=[];
  const result=await __testables.deliverFlapEarlySignals(state,{saveStateFn:()=>{},
    sendCardFn:async (_title,content,_color,_file,opts)=>{originals=opts.cardParts.map(part=>part.content);originals.forEach((_,i)=>opts.sentParts.push('part-'+i));return 'part-0';},
    resolveMetadataFn:async()=>({metadata:{[token]:{name:'First Asset'},[second]:{name:'Second Asset'}}}),
    patchCardFn:async(id,title,content)=>patched.push({id,title,content})});
  await result.metadataPromise;
  assert.ok(originals.length>1);
  assert.equal(patched.length,2);
  for(const part of patched){const index=Number(part.id.split('-')[1]);assert.equal(part.content.replace('[First Asset]', '[0x3333…3333]').replace('[Second Asset]', '[0x4444…4444]'),originals[index]);}
});

test('history full blocks use the dedicated history block pool', async()=>{
 const original=globalThis.fetch,pools=__testables.CONFIG.rpcPools; const seen=[];
 __testables.CONFIG.rpcPools={read:[],block:['https://live.test'],historyblock:['https://history.test']};__testables.resetBscRpcHealth();
 globalThis.fetch=async url=>{seen.push(url);return {ok:true,json:async()=>({result:{hash:'block'}})};};
 try{await __testables.bscRpcCall('eth_getBlockByNumber',['0x1',true],{history:true});assert.deepEqual(seen,['https://history.test']);}
 finally{globalThis.fetch=original;__testables.CONFIG.rpcPools=pools;__testables.resetBscRpcHealth();}
});

test('early multipart restart resumes the persisted plan without acknowledging new arrivals', async () => {
  let state = { pendingChanges: [{ id: 'durable', kind: 'authority', detail: '重要证据'.repeat(2000) }], events: {}, tokens: {}, health: {} };
  let disk;
  const saveStateFn = (_path, value) => { disk = JSON.stringify(value); };
  await assert.rejects(__testables.deliverFlapEarlySignals(state, { saveStateFn,
    sendCardFn: async (_title, _content, _color, _file, opts) => {
      assert.ok(opts.cardParts.length > 1);
      opts.sentParts.push('sent-first');
      await opts.onPartSent(opts.sentParts);
      throw Error('second part failed');
    } }), /second part failed/);
  state = JSON.parse(disk);
  const originalParts = state.notificationDelivery.cardParts;
  assert.deepEqual(state.pendingChanges.map(e => e.id), ['durable']);
  state.pendingChanges.push({ id: 'new-arrival', kind: 'authority', detail: '新证据' });
  await __testables.deliverFlapEarlySignals(state, { saveStateFn,
    sendCardFn: async (_title, _content, _color, _file, opts) => {
      assert.deepEqual(opts.sentParts, ['sent-first']);
      assert.deepEqual(opts.cardParts, originalParts);
      assert.ok(opts.deliveryId);
      return 'sent-first';
    } });
  assert.deepEqual(state.pendingChanges.map(e => e.id), ['new-arrival']);
  assert.equal(state.notificationDelivery, undefined);
});

test('silent routine records never send a digest and important failed delivery survives restart', async () => {
  const now = Date.parse('2026-09-28T03:00:00Z');
  const state = { pendingChanges: [
    { id: 'small', kind: 'nativeBalance', deltaWei: '-1', observedAt: new Date(now).toISOString(), detail: '扣费' },
    { id: 'important', kind: 'configuration', detail: '停用' },
  ], events: {}, tokens: {}, health: {} };
  let disk;
  await assert.rejects(__testables.deliverFlapEarlySignals(state, { now: () => now,
    saveStateFn: (_path, value) => { disk = JSON.stringify(value); },
    sendCardFn: async (_title, content) => { assert.match(content, /停用/); assert.doesNotMatch(content, /扣费/); throw Error('offline'); } }), /offline/);
  const restart = JSON.parse(disk);
  assert.deepEqual(restart.pendingChanges.map(e => e.id), ['important']);
  assert.equal(restart.events.small.notificationDisposition, 'silent');
  let sends = 0;
  const opts = { now: () => now + 300001, saveStateFn: () => {}, sendCardFn: async title => {
    sends++; assert.notEqual(title, 'Flap 日常操作汇总'); return 'important';
  } };
  await __testables.deliverFlapEarlySignals(restart, opts);
  await __testables.deliverFlapEarlySignals(restart, opts);
  assert.equal(restart.pendingChanges.length, 0);
  assert.equal(sends, 1);
});

test('CoW notice and progress patch survive restart and only acknowledge the persisted selection', async () => {
  const { createEarlySignalState, ingestCowOrders } = await import('./early-signal-monitor.mjs');
  let state = createEarlySignalState(), disk, patches = 0, sends = 0;
  const owner = '0x81459cd6b1bdf55d01a824350a79a0c201530992';
  const order = { uid: '0x' + 'ab'.repeat(32) + owner.slice(2) + 'ffffffff', owner, sellToken: '0x' + '12'.repeat(20),
    buyToken: '0x55d398326f99059ff775485246999027b3197955', status: 'open', executedSellAmount: '100', executedBuyAmount: '500', validTo: Math.floor(Date.now() / 1000) + 600 };
  ingestCowOrders(state, owner, [order]);
  const opts = { saveStateFn: (_path, value) => { disk = JSON.stringify(value); },
    sendCardFn: async () => { sends++; return 'cow-card'; }, patchCardFn: async id => {
      assert.equal(id, 'cow-card'); patches++;
      ingestCowOrders(state, owner, [{ ...order, executedSellAmount: '300' }]);
      // Reproduce a concurrent chain commit replacing the root objects.
      Object.assign(state, structuredClone(state));
    } };
  await __testables.deliverFlapEarlySignals(state, opts);
  state = JSON.parse(disk);
  ingestCowOrders(state, owner, [{ ...order, executedSellAmount: '200' }]);
  await __testables.deliverFlapEarlySignals(state, opts);
  assert.equal(sends, 1); assert.equal(patches, 1);
  assert.equal(state.cowNotifications[order.uid].totals.executedSellAmount, '200');
  assert.equal(state.pendingChanges.length, 1);
  assert.equal(state.pendingChanges[0].executedSellAmount, '300');
  assert.equal(state.events[state.pendingChanges[0].id].notificationDisposition, undefined);
});

test('failed CoW edit retains events, retries without creating another message, and terminal status bypasses backoff', async () => {
  const { createEarlySignalState, ingestCowOrders } = await import('./early-signal-monitor.mjs');
  const state = createEarlySignalState(); let time = Date.now(), sends = 0;
  const owner = '0x81459cd6b1bdf55d01a824350a79a0c201530992';
  const order = { uid: '0x' + 'ab'.repeat(32) + owner.slice(2) + 'ffffffff', owner, sellToken: '0x' + '12'.repeat(20),
    buyToken: '0x55d398326f99059ff775485246999027b3197955', status: 'open', executedSellAmount: '100', validTo: Math.floor(time / 1000) + 600 };
  const opts = { now: () => time, saveStateFn: () => {}, sendCardFn: async () => { sends++; return 'cow-card'; }, patchCardFn: async () => { throw Error('temporary patch failure'); } };
  ingestCowOrders(state, owner, [order]);
  await __testables.deliverFlapEarlySignals(state, opts);
  ingestCowOrders(state, owner, [{ ...order, executedSellAmount: '200' }]);
  await assert.rejects(__testables.deliverFlapEarlySignals(state, opts), /temporary patch failure/);
  assert.equal(state.pendingChanges.length, 1); assert.equal(state.notificationDelivery, undefined);
  assert.equal((await __testables.deliverFlapEarlySignals(state, opts)).sent, false);
  time += 60000;
  await __testables.deliverFlapEarlySignals(state, { ...opts, patchCardFn: async () => {} });
  assert.equal(sends, 1); assert.equal(state.pendingChanges.length, 0);
  ingestCowOrders(state, owner, [{ ...order, executedSellAmount: '300' }]);
  await assert.rejects(__testables.deliverFlapEarlySignals(state, opts), /temporary patch failure/);
  ingestCowOrders(state, owner, [{ ...order, status: 'fulfilled', executedSellAmount: '400' }]);
  await __testables.deliverFlapEarlySignals(state, opts);
  assert.equal(sends, 2); assert.equal(state.pendingChanges.length, 0);
  assert.equal(state.cowNotifications[order.uid].status, 'fulfilled');
});

test('failed CoW initial send persists exact delivery and retries once across restart', async () => {
  const { createEarlySignalState, ingestCowOrders } = await import('./early-signal-monitor.mjs');
  let state = createEarlySignalState(), disk;
  const owner = '0x81459cd6b1bdf55d01a824350a79a0c201530992';
  ingestCowOrders(state, owner, [{ uid: '0x' + 'ab'.repeat(32) + owner.slice(2) + 'ffffffff', owner, sellToken: '0x' + '12'.repeat(20),
    buyToken: '0x55d398326f99059ff775485246999027b3197955', status: 'open', validTo: Math.floor(Date.now() / 1000) + 600 }]);
  const opts = { saveStateFn: (_path, value) => { disk = JSON.stringify(value); } };
  await assert.rejects(__testables.deliverFlapEarlySignals(state, { ...opts, sendCardFn: async () => { throw Error('offline'); } }), /offline/);
  state = JSON.parse(disk);
  const id = state.notificationDelivery.deliveryId;
  await __testables.deliverFlapEarlySignals(state, { ...opts, sendCardFn: async (_t, _c, _color, _file, plan) => {
    assert.equal(plan.deliveryId, id); return 'sent-card';
  } });
  assert.equal(state.pendingChanges.length, 0);
  assert.equal(Object.values(state.cowNotifications)[0].messageId, 'sent-card');
});

test('公共池通知重启后更新原卡，编辑失败保留事件且不阻挡真实撤池', async () => {
  const { createEarlySignalState } = await import('./early-signal-monitor.mjs');
  let state=createEarlySignalState(), time=Date.now(), sends=0, patches=0, disk;
  const token='0x'+'31'.repeat(20);
  const add=(id,relevance='public')=>{
    const event={id,kind:'liquidityRemoved',poolRelevance:relevance,token,transactionHash:'0x'+id.padStart(64,'0'),
      blockNumber:100+Number(id),logIndex:1,observedAt:new Date(time).toISOString(),detail:'V3 减少流动性｜'+token};
    state.events[id]=event;state.pendingChanges.push(event);
  };
  const opts={now:()=>time,saveStateFn:(_p,s)=>{disk=JSON.stringify(s);},
    sendCardFn:async()=>{sends++;return 'pool-card';},patchCardFn:async id=>{assert.equal(id,'pool-card');patches++;}};
  add('1');await __testables.deliverFlapEarlySignals(state,opts);
  state=JSON.parse(disk); add('2');
  assert.equal((await __testables.deliverFlapEarlySignals(state,opts)).sent,false);
  time+=11000;
  await assert.rejects(__testables.deliverFlapEarlySignals(state,{...opts,patchCardFn:async()=>{throw Error('edit offline');}}),/edit offline/);
  assert.equal(state.pendingChanges.length,1);
  add('3','related');await __testables.deliverFlapEarlySignals(state,opts);
  assert.equal(state.pendingChanges.length,1);assert.equal(sends,2);
  time+=60000;await __testables.deliverFlapEarlySignals(state,opts);
  assert.equal(patches,1);assert.equal(sends,2);assert.equal(state.pendingChanges.length,0);
  assert.equal(state.events['2'].notificationDisposition,'public-patch');
  assert.equal(state.notificationStats.cowPatchedCards,0);
});

test('公共池首次发送失败后按原计划恢复，发送中到达的新事件留待下次处理', async () => {
  const { createEarlySignalState } = await import('./early-signal-monitor.mjs');
  let state=createEarlySignalState(),disk;
  const token='0x'+'32'.repeat(20);
  const e={id:'public1',kind:'poolCreated',poolRelevance:'public',token,transactionHash:'tx',blockNumber:100,logIndex:1};
  state.events[e.id]=e;state.pendingChanges.push(e);
  const opts={saveStateFn:(_p,s)=>{disk=JSON.stringify(s);}};
  await assert.rejects(__testables.deliverFlapEarlySignals(state,{...opts,sendCardFn:async()=>{throw Error('offline');}}),/offline/);
  state=JSON.parse(disk);const deliveryId=state.notificationDelivery.deliveryId;
  await __testables.deliverFlapEarlySignals(state,{...opts,sendCardFn:async(_t,_c,_color,_file,plan)=>{
    assert.equal(plan.deliveryId,deliveryId);
    const next={...e,id:'public2',transactionHash:'next',blockNumber:101};state.events[next.id]=next;state.pendingChanges.push(next);
    Object.assign(state,structuredClone(state));return 'public-card';
  }});
  assert.equal(state.pendingChanges.length,1);assert.equal(state.pendingChanges[0].id,'public2');
  assert.equal(state.publicPoolNotifications[token].messageId,'public-card');
});

test('公共池历史仅归档纯公共事务，同笔关联保持即时，单份摘要重启可续发', async () => {
  const { createEarlySignalState } = await import('./early-signal-monitor.mjs');
  const { archivePublicPoolBacklog } = await import('./public-pool-notifications.mjs');
  const token = '0x' + '36'.repeat(20), tx = '0x' + '36'.repeat(32);
  const event = (id, kind, rel, hash) => ({ id, kind, poolRelevance: rel, token,
    transactionHash: hash, poolAddress: token, blockNumber: 20, observedAt: new Date(1000).toISOString() });
  const old = createEarlySignalState();
  const rows = [event('create', 'poolCreated', 'public', tx), event('add', 'liquidityAdded', 'public', tx),
    event('mixed-pub', 'liquidityRemoved', 'public', 'mixed'), event('mixed-related', 'liquidityRemoved', 'related', 'mixed')];
  old.pendingChanges = rows;
  old.events = Object.fromEntries(rows.map(e => [e.id, e]));
  old.pools[token] = { officialOperation: true };
  let state = archivePublicPoolBacklog(old, 2000);
  assert.deepEqual(Object.keys(state.publicPoolArchive.events), ['create', 'add']);
  assert.deepEqual(state.pendingChanges.map(e => e.id), ['mixed-pub', 'mixed-related']);
  assert.equal(archivePublicPoolBacklog(state, 2100), null);
  assert.equal(old.pendingChanges.length, 4);

  let disk, attempts = 0, firstPlan, clock = 2000;
  const opts = { now: () => clock, saveStateFn: (_file, next) => { disk = JSON.stringify(next); },
    sendCardFn: async (title, body, _color, _file, plan) => {
      if (!title.includes('历史重点摘要')) return 'immediate-id';
      assert.match(body, /同笔建池并加池 1 组/);
      if (++attempts === 1) { firstPlan = plan.deliveryId; throw Error('temporarily offline'); }
      assert.equal(plan.deliveryId, firstPlan);
      await plan.onPartSent(['summary-id']);
      return 'summary-id';
    } };
  await __testables.deliverFlapEarlySignals(state, opts);
  assert.equal(state.pendingChanges.length, 0);
  await assert.rejects(__testables.deliverFlapEarlySignals(state, opts), /temporarily offline/);
  state = JSON.parse(disk);
  assert.equal((await __testables.deliverFlapEarlySignals(state, opts)).sent, false);
  clock += 60_001;
  await __testables.deliverFlapEarlySignals(state, opts);
  assert.equal(state.publicPoolSummary.messageId, 'summary-id');
  state = JSON.parse(disk);
  assert.equal((await __testables.deliverFlapEarlySignals(state, opts)).sent, false);
  assert.equal(attempts, 2);
  assert.equal(Object.keys(state.publicPoolArchive.events).length, 2);
});

test('公共池确认飞书 230031 才停止旧卡重试，保留新活动并只续接一张卡', async () => {
  const { createEarlySignalState } = await import('./early-signal-monitor.mjs');
  const token = '0x' + '37'.repeat(20);
  let state = createEarlySignalState(), persisted, time = 20_000, patches = 0, creates = 0;
  const append = id => {
    const e = { id, token, kind: 'liquidityAdded', poolRelevance: 'public', blockNumber: Number(id), transactionHash: id };
    state.events[id] = e;
    state.pendingChanges.push(e);
  };
  state.publicPoolNotifications[token] = { messageId: 'expired', nextAttemptAtMs: 0 };
  append('1');
  const options = { now: () => time, saveStateFn: (_file, next) => { persisted = JSON.stringify(next); },
    patchCardFn: async id => {
      patches++;
      if (id === 'expired') throw Object.assign(Error('Request failed with status code 400'), { response: { data: { code: 230031 } } });
      assert.equal(id, 'new-card');
    },
    sendCardFn: async () => { creates++; return 'new-card'; } };
  assert.equal((await __testables.deliverFlapEarlySignals(state, options)).sent, false);
  state = JSON.parse(persisted);
  assert.equal(state.pendingChanges.length, 1);
  assert.equal(state.publicPoolNotifications[token].expiredMessageId, 'expired');
  assert.equal(creates, 0);
  await __testables.deliverFlapEarlySignals(state, options);
  assert.equal(state.publicPoolNotifications[token].messageId, 'new-card');
  assert.equal(state.pendingChanges.length, 0);
  time += 10_001;
  append('2');
  await __testables.deliverFlapEarlySignals(state, options);
  assert.equal(creates, 1);
  assert.equal(patches, 2);
});

test('history denial leaves same-provider live logs working',async()=>{
 const original=globalThis.fetch;__testables.resetBscRpcHealth();let denied=true;
 globalThis.fetch=async(_url,options)=>{const req=JSON.parse(options.body);if(denied)return {ok:false,status:403,body:{cancel:async()=>{}}};return {ok:true,json:async()=>({result:req.method==='eth_blockNumber'?'0x100':[]})};};
 try{
  await assert.rejects(__testables.executeBscGetLogsRequest([{fromBlock:'0x1',toBlock:'0x2'}],{history:true,rpcUrls:['https://scoped.test']}),/403/);
  denied=false;
  assert.deepEqual(await __testables.executeBscGetLogsRequest([{fromBlock:'0xfe',toBlock:'0xff'}],{history:false,rpcUrls:['https://scoped.test']}),[]);
 }finally{globalThis.fetch=original;__testables.resetBscRpcHealth();}
});

test('a one-block lag recovers after short cooldown without poisoning the range',async()=>{
 const original=globalThis.fetch;__testables.resetBscRpcHealth();let head='0x64';
 globalThis.fetch=async(_url,options)=>({ok:true,json:async()=>({result:JSON.parse(options.body).method==='eth_blockNumber'?head:[]})});
 try{
  const args=[[{fromBlock:'0x64',toBlock:'0x65'}],{history:false,rpcUrls:['https://lag.test']}];
  await assert.rejects(__testables.executeBscGetLogsRequest(...args),/尚未同步/);
  head='0x65';await new Promise(r=>setTimeout(r,550));
  assert.deepEqual(await __testables.executeBscGetLogsRequest(...args),[]);
 }finally{globalThis.fetch=original;__testables.resetBscRpcHealth();}
});

test('core integrity pass never awaits historical scans',async()=>{
 const state=createContractIntegrityState();const kinds=[];
 await __testables.runFlapContractIntegrityPass(state,{stateScanFn:async()=>({changed:false,changes:[]}),eventScanFn:async opts=>{kinds.push(opts.realtime);return {changed:false,changes:[],latest:100};},saveStateFn:()=>{}});
 assert.deepEqual(kinds,[true]);
});

test('optional single getter revert does not trigger a whole chunk replay',async()=>{
 const original=globalThis.fetch,urls=__testables.CONFIG.bscRpcUrls;let count=0;
 __testables.CONFIG.bscRpcUrls=['https://revert.test'];__testables.resetBscRpcHealth();
 globalThis.fetch=async()=>{count++;return {ok:true,json:async()=>({error:{message:'execution reverted'}})};};
 try{assert.deepEqual(await __testables.bscRpcBatch([{method:'eth_call',params:[{}]}]),[null]);assert.equal(count,1);await assert.rejects(__testables.bscRpcBatch([{method:'eth_call',params:[{}]}],{requireAllResults:true}),/execution reverted/);}
 finally{globalThis.fetch=original;__testables.CONFIG.bscRpcUrls=urls;__testables.resetBscRpcHealth();}
});

test('extended integrity batches yield to due core and live-event checks',async()=>{
 const state=createContractIntegrityState();let core=0,extended=0,events=0;const old=__testables.CONFIG.contractIntegrityMonitor.coreIntervalMs;
 __testables.CONFIG.contractIntegrityMonitor.coreIntervalMs=1;
 try{
 await __testables.runFlapContractIntegrityPass(state,{extended:true,saveStateFn:()=>{},
 stateScanFn:async options=>{if(options.excludeCore){extended++;await new Promise(r=>setTimeout(r,5));await options.beforeBatch();}else{core++;state.latestBlock=100+core;}return {changed:false,changes:[]};},
 eventScanFn:async options=>{assert.equal(options.realtime,true);events++;return {changed:false,changes:[]};}});
 assert.equal(core,2);assert.equal(extended,1);assert.equal(events,2);
 }finally{__testables.CONFIG.contractIntegrityMonitor.coreIntervalMs=old;}
});


function instantFactoryLog(hash = 'ab') {
  const token = '0x' + '12'.repeat(20);
  return { address: FLAP_FACTORY_PROXY, topics: [QUOTE_TOKEN_CONFIGURATION_V2_EVENT_TOPIC],
    data: '0x' + token.slice(2).padStart(64, '0') + [1, 35, 34, 7, 2].map(n => n.toString(16).padStart(64, '0')).join(''),
    transactionHash: '0x' + 'cd'.repeat(32), blockHash: '0x' + hash.repeat(32), blockNumber: '0x64', logIndex: '0x2' };
}

test('Factory instant event sends without RPC or metadata, survives restart and corrects a reorg', async () => {
  const state = createFactoryPoolState(), entry = instantFactoryLog(), cards = [], lifecycle = [];
  const opts = { awaitDelivery: true, saveStateFn: () => lifecycle.push('persist'),
    sendCardFn: async (_title, content) => { lifecycle.push('send'); cards.push(content); return 'mock'; },
    scheduleMetadataFn: () => { lifecycle.push('metadata'); } };
  await __testables.processFactoryPoolFeedEvent(state, entry, 'factory-wss', opts);
  assert.equal(cards.length, 1);
  assert.ok(lifecycle.indexOf('persist') < lifecycle.indexOf('send'));
  assert.ok(lifecycle.indexOf('send') < lifecycle.indexOf('metadata'));
  assert.match(cards[0], /当前状态待复核/);
  const token = '0x' + '12'.repeat(20);
  assert.equal(state.candidates[token].pendingVerification, true);
  assert.equal(state.assets[token].effectiveEnabled, undefined);
  const restored = migrateFactoryPoolState(JSON.parse(JSON.stringify(state)));
  assert.equal(restored.assets[token].effectiveEnabled, undefined);
  await __testables.processFactoryPoolFeedEvent(restored, entry, 'http-backfill', opts);
  assert.equal(cards.length, 1);
  await __testables.processFactoryPoolFeedEvent(restored, { ...entry, removed: true }, 'factory-wss', opts);
  assert.equal(cards.length, 2);
  assert.match(cards[1], /重组.*撤销/);
  await __testables.processFactoryPoolFeedEvent(restored, entry, 'factory-wss', opts);
  assert.equal(cards.length, 2, 'late old-fork log stays tombstoned');
  await __testables.processFactoryPoolFeedEvent(restored, instantFactoryLog('ef'), 'factory-wss', opts);
  assert.equal(cards.length, 3, 're-inclusion remains observable');
});

test('slow Factory scan cannot overwrite or delay a newer WSS event', async () => {
  const state = createFactoryPoolState(), entry = instantFactoryLog();
  let release, started;
  const begin = new Promise(resolve => { started = resolve; });
  const gate = new Promise(resolve => { release = resolve; });
  let sent = 0;
  const options = { awaitDelivery: true, saveStateFn: () => {}, scheduleMetadataFn: () => {}, sendCardFn: async () => { sent++; return 'mock'; } };
  const scan = __testables.checkFlapFactoryPools(state, { ...options, scanFn: async ({ state: draft }) => {
    started(); await gate;
    draft.assets['0x' + '12'.repeat(20)] = { quoteToken: '0x' + '12'.repeat(20), configured: false, fingerprint: 'old', lastVerifiedBlock: 100, lastVerifiedAtMs: Date.now() + 1000 };
    return { changes: [{ type: 'disabled', current: draft.assets['0x' + '12'.repeat(20)] }], state: draft };
  } });
  await begin;
  await __testables.processFactoryPoolFeedEvent(state, entry, 'factory-wss', options);
  assert.equal(sent, 1, 'event delivered while periodic RPC is blocked');
  release();
  assert.equal((await scan).stale, true);
  assert.equal(state.assets['0x' + '12'.repeat(20)].configured, true);
  assert.equal(sent, 1);
});

test('Factory upgrade sends before implementation code lookup and can be revoked', async () => {
  const state = createFactoryPoolState(), cards = [];
  state.currentImplementation = '0x' + '11'.repeat(20);
  const entry = { ...instantFactoryLog(), topics: [UPGRADED_EVENT_TOPIC, '0x' + '22'.repeat(20).padStart(64, '0')], data: '0x' };
  const options = { awaitDelivery: true, saveStateFn: () => {}, scheduleMetadataFn: () => {}, sendCardFn: async (_title, content) => { cards.push(content); return 'mock'; } };
  await __testables.processFactoryPoolFeedEvent(state, entry, 'factory-wss', options);
  assert.equal(state.currentImplementation, '0x' + '22'.repeat(20));
  assert.equal(state.implementationNeedsCodeRefresh, true);
  assert.match(cards[0], /Factory 已升级/);
  await __testables.processFactoryPoolFeedEvent(state, { ...entry, removed: true }, 'factory-wss', options);
  assert.equal(state.currentImplementation, '0x' + '11'.repeat(20));
  assert.match(cards[1], /升级事件已撤销/);
});

test('integrity baseline cannot swallow WSS alerts received while a state scan is blocked', async () => {
  const { ingestContractIntegrityEvent } = await import('./contract-integrity-monitor.mjs');
  const fixture = JSON.parse(readFileSync(new URL('./fixtures/vault-audit-stocks.json', import.meta.url), 'utf8'));
  const state = createContractIntegrityState();
  let release, started;
  const begin = new Promise(resolve => { started = resolve; });
  const gate = new Promise(resolve => { release = resolve; });
  const scan = __testables.runFlapContractIntegrityPass(state, { suppressNotifications: true, saveStateFn: () => {},
    stateScanFn: async () => { started(); await gate; return { changed: false, changes: [] }; },
    eventScanFn: async () => ({ changed: false, changes: [] }) });
  await begin;
  const { change } = ingestContractIntegrityEvent(state, fixture.event);
  let sent = false;
  await __testables.deliverFlapContractIntegrityChanges(state, { sendCardFn: async () => { sent = true; return 'mock'; }, saveStateFn: () => {} });
  assert.equal(sent, true);
  // A second event remains queued through baseline suppression.
  const next = ingestContractIntegrityEvent(state, { ...fixture.event, transactionHash: '0x' + 'fa'.repeat(32) }).change;
  release(); await scan;
  assert.equal(state.pendingChanges.some(item => item.id === next.id), true);
  assert.notEqual(change.id, next.id);
});


test('Factory removed route is not resurrected by merge or a late metadata task', async () => {
  const state = createFactoryPoolState();
  const options = { awaitDelivery: true, saveStateFn: () => {}, scheduleMetadataFn: () => {}, sendCardFn: async () => 'mock' };
  const route = { ...awdhRouteLog, blockHash: '0x' + 'ab'.repeat(32) };
  await __testables.processFactoryPoolFeedEvent(state, route, 'factory-wss', options);
  const token = extractFactoryLogCandidates(route)[0].quoteToken;
  assert.ok(state.assets[token].swapRoute);
  await __testables.processFactoryPoolFeedEvent(state, { ...route, removed: true }, 'factory-wss', options);
  assert.equal(state.assets[token].swapRoute, undefined);
  assert.equal(state.candidates[token].eventRoute, undefined);
  await __testables.processFactoryPoolFeedEvent(state, { ...route, blockHash: '0x' + 'cd'.repeat(32) }, 'factory-wss', options);
  assert.ok(state.assets[token].swapRoute);
  await __testables.processFactoryPoolFeedEvent(state, { ...route, removed: true }, 'factory-wss', options);
  assert.ok(state.assets[token].swapRoute, 'late duplicate removal cannot erase the replacement');
});

test('Factory malformed instant ABI cannot enter the notification queue', async () => {
  const state = createFactoryPoolState(), entry = instantFactoryLog();
  await assert.rejects(ingestFactoryPoolEvent({ state, eventOnly: true, logEntry: { ...entry, data: entry.data.slice(0, -64) }, rpcCall: async () => { throw new Error('must not query'); } }), /ABI/);
  assert.equal(Object.keys(state.recentEvents).length, 0);
  assert.equal(Object.keys(state.assets).length, 0);
});


test('Factory replacement fork arriving before removed stays active and sends its own signal', async () => {
  const state = createFactoryPoolState(), cards = [], first = instantFactoryLog();
  const options = { awaitDelivery: true, saveStateFn: () => {}, scheduleMetadataFn: () => {}, sendCardFn: async (_title, content) => { cards.push(content); return 'mock'; } };
  await __testables.processFactoryPoolFeedEvent(state, first, 'factory-wss', options);
  const replacement = instantFactoryLog('ef');
  await __testables.processFactoryPoolFeedEvent(state, replacement, 'factory-wss', options);
  assert.equal(cards.length, 2);
  await __testables.processFactoryPoolFeedEvent(state, { ...first, removed: true }, 'factory-wss', options);
  assert.equal(cards.length, 3);
  assert.equal(state.assets['0x' + '12'.repeat(20)].eventKey, factoryPoolEventKey(replacement));
});


test('registry only acknowledges available log height and preserves unread tail across restart', async () => {
  const snapshot = { registryMonitor: { lastBlock: 100, latestBlock: 105 } }; let logHead = 103;
  const rpcCallFn = async (method, params) => {
    if (method === 'eth_blockNumber') return '0x69';
    const end = Number(params[0].toBlock);
    if (end > logHead) throw Object.assign(Error('head lag'), { rpcHeadLag: true, availableHead: logHead });
    return [];
  };
  const opts = { rpcCallFn, persistStateFn: () => {}, sendCardFn: async () => { throw Error('unexpected send'); } };
  await __testables.checkFlapRegistryLogs(snapshot, opts);
  assert.equal(snapshot.registryMonitor.lastBlock, 103);
  const restored = JSON.parse(JSON.stringify(snapshot)); logHead = 105;
  await __testables.checkFlapRegistryLogs(restored, opts);
  assert.equal(restored.registryMonitor.lastBlock, 105);
});


test('PublicNode address limit routes the entire filter elsewhere and preserves small-query availability', async () => {
  const original = globalThis.fetch, calls = []; __testables.resetBscRpcHealth();
  globalThis.fetch = async (url, options) => { const request = JSON.parse(options.body); calls.push({ url, request }); return { ok: true, json: async () => ({ result: [] }) }; };
  const addresses = Array.from({ length: 11 }, (_, i) => '0x' + (i + 1).toString(16).padStart(40, '0'));
  try {
    const filter = { address: addresses, fromBlock: '0x1', toBlock: '0x2' };
    await __testables.executeBscGetLogsRequest([filter], { history: true, rpcUrls: ['https://wide.test'] });
    assert.equal(calls.length, 1); assert.equal(calls[0].url, 'https://wide.test');
    assert.deepEqual(calls[0].request.params[0].address, addresses);
    await __testables.executeBscGetLogsRequest([{ ...filter, address: addresses.slice(0, 10) }], { history: true, rpcUrls: ['https://bsc.publicnode.com'] });
    assert.equal(calls[1].url, 'https://bsc.publicnode.com');
    assert.equal(calls[1].request.params[0].address.length, 10);
  } finally { globalThis.fetch = original; __testables.resetBscRpcHealth(); }
});

test('历史日志保留显式归档和公共备用，实时配置不扩展', () => {
  const options = { configured: ['https://recent.test'], fallback: ['https://recent.test', 'https://archive.test'], archive: 'https://private.test' };
  assert.deepEqual(__testables.selectLogRpcUrls({ ...options, history: true }), ['https://private.test', 'https://recent.test', 'https://archive.test']);
  assert.deepEqual(__testables.selectLogRpcUrls({ ...options, history: false }), options.configured);
});

test('PublicNode 历史多地址分批完整覆盖，部分失败不返回成功窗口', async () => {
  const original = globalThis.fetch, calls = []; __testables.resetBscRpcHealth();
  const addresses = Array.from({ length: 21 }, (_, i) => '0x' + (i + 1).toString(16).padStart(40, '0'));
  let fail = false;
  globalThis.fetch = async (url, options) => {
    const filter = JSON.parse(options.body).params[0]; calls.push(filter);
    return { ok: true, json: async () => fail && filter.address.length === 1 ? { error: { message: 'archive unavailable' } } : { result: [] } };
  };
  try {
    const params = [{ address: addresses, fromBlock: '0x1', toBlock: '0x2', topics: ['0xtopic'] }];
    const opts = { history: true, rpcUrls: ['https://bsc.publicnode.com'] };
    assert.deepEqual(await __testables.executeBscGetLogsRequest(params, opts), []);
    assert.deepEqual(calls.flatMap(f => f.address), addresses);
    assert(calls.every(f => f.fromBlock === '0x1' && f.toBlock === '0x2' && f.topics[0] === '0xtopic'));
    fail = true; __testables.resetBscRpcHealth();
    await assert.rejects(__testables.executeBscGetLogsRequest(params, opts), /archive unavailable/);
  } finally { globalThis.fetch = original; __testables.resetBscRpcHealth(); }
});

test('Buffett 模块局部常量可解析，不借用其他模块或嵌套局部地址', () => {
  const factory = '0xDCd9Ee9294f27982C938a545C10947abee012221';
  const js = `1:(e,t,r)=>{let u="0x${'1'.repeat(40)}";},2:(e,t,r)=>{let u="${factory}",p="old";const a={vaultTypes:[{name:"Buffett",factory:u,enabled:!0,showInCAStore:!0},{name:"other",factory:"0x${'2'.repeat(40)}"}]};}`;
  const result = __testables.extractVaultFactories(js);
  assert.equal(result.unresolvedFactories, 0); assert.equal(result.factories[0].factory, factory);
  const missing = __testables.extractVaultFactories(js.replace(`let u="${factory}",p="old";`, `function inner(){let u="${factory}";}`));
  assert.equal(missing.unresolvedFactories, 1); assert.equal(missing.factories.length, 1);
  const f = { originalUrl: 'https://flap.sh/bnb/CAstore?lang=zh', assetContents: { one: { vaultFactories: missing } } };
  assert.throws(() => __testables.completeMechanismTemplates(f), /未解析工厂地址/);
});


test('新版 webpack 箭头导出和美元标识符可解析机制模板工厂', () => {
  const js = '1:(e,t,n)=>{n.d(t,{\$k:()=>f,Kl:()=>v});const f="0x1111111111111111111111111111111111111111",v="FOMOX";},2:(e,t,r)=>{var x=r(1);let a={vaultTypes:[{name:x.Kl,factory:x.\$k,enabled:!0,showInCAStore:!0}]};}';
  const result = __testables.extractVaultFactories(js);
  assert.equal(result.factories[0].name, 'FOMOX');
  assert.equal(result.factories[0].factory, '0x1111111111111111111111111111111111111111');
});

test('真实机制模板配置覆盖22项和第二页长说明，排序不误报、旧基线静默迁移', () => {
  const fixture = JSON.parse(readFileSync(new URL('./fixtures/templates-20261023.json', import.meta.url)));
  const features = __testables.extractPageFeatures('<h1>机制模板</h1>', { url: fixture.source });
  features.assetContents = { config: { vaultFactories: fixture.factories } };
  features.i18nStrings = fixture.strings;
  __testables.completeMechanismTemplates(features);
  assert.equal(features.caStoreVaults.length, 22);
  assert(features.caStoreVaults.some(v => v.name.includes('燃燒分紅')));
  assert(features.caStoreVaults.find(v => v.name.includes('模因')).description.includes('第一幕'));
  const next = structuredClone(features);
  next.assetContents.config.vaultFactories.factories.reverse();
  __testables.completeMechanismTemplates(next);
  assert.equal(next.caStoreVaultHash, features.caStoreVaultHash);
  next.i18nStrings['vaults.LivingMemeVault.longInfo'] += ' 新说明';
  __testables.completeMechanismTemplates(next);
  assert.equal(__testables.diffFeatures(features, next).meta.caStoreVaultDiffs.length, 1);
  const old = structuredClone(features); old.caStoreVaultSchemaVersion = 4;
  assert.equal(__testables.diffFeatures(old, next).meta.caStoreVaultDiffs.length, 0);
  delete next.i18nStrings;
  assert.throws(() => __testables.completeMechanismTemplates(next), /保留旧基线/);
});


test('工厂解析器迁移静默保存完整基线，随后新增仍即时提醒', async () => {
  for (const parserVersion of [4, __testables.ASSET_ANALYSIS_SCHEMA_VERSION]) {
  const factory = '0x1111111111111111111111111111111111111111';
  const snapshot = { vaultFactories: { old: { factory: 'old', name: '旧解析基线' } } }; let sends = 0, saves = 0;
  const options = { snapshot, roundVaultFactoryEntries: [{ url: 'https://flap.sh/bnb/CAstore', parserVersion, map: { [factory]: { factory, name: 'Existing' } } }], sendCardFn: async () => { sends++; return 'id'; }, saveSnapshotFn: () => { saves++; }, appendHistoryFn: () => {} };
  assert.equal((await __testables.sendRoundVaultFactoryChange(options)).initialized, true);
  assert.equal(sends, 0); assert.equal(saves, 1);
  assert.equal(snapshot.mechanismFactoryParserVersion, __testables.ASSET_ANALYSIS_SCHEMA_VERSION);
  const added = '0x2222222222222222222222222222222222222222';
  options.roundVaultFactoryEntries[0].map[added] = { factory: added, name: 'New' };
  assert.equal((await __testables.sendRoundVaultFactoryChange(options)).sent, true);
  assert.equal(sends, 1);
  }
});

test('扩展失败独立于代码和实时事件，核心成功不清空扩展故障', async () => {
  const state = createContractIntegrityState(), changes = [];
  let fail = true;
  const options = {
    saveStateFn: () => {},
    stateScanFn: async ({ extended, codeOnly }) => {
      if (extended && fail) throw Error('missing trie node');
      if (codeOnly) changes.push('code');
      return { changed: false, changes: [] };
    },
    eventScanFn: async () => { changes.push('events'); return { changed: false, changes: [] }; },
  };
  await assert.rejects(__testables.runFlapContractIntegrityPass(state, { ...options, extended: true, forceCodeAudit: true }), /missing trie/);
  assert.deepEqual(changes, ['code', 'events']);
  await __testables.runFlapContractIntegrityPass(state, options);
  assert.match(state.lastError, /extended: missing trie node/);
  assert.equal(state.scanHealth.extended.failures, 1);
  fail = false;
  await __testables.runFlapContractIntegrityPass(state, { ...options, extended: true });
  assert.equal(state.lastError, '');
  assert.equal(state.scanHealth.extended.completed, 1);
  assert.equal(state.scanHealth.core.completed, 3);
});

test('质量警告按页面合并，出现变化、到期或恢复时记录', () => {
  const lines = [];
  const report = (at, warnings) => __testables.reportPageWarnings('test-page', warnings, at, s => lines.push(s));
  report(0, ['old']); report(100, ['old']); report(200, ['new']); report(1800200, ['new']); report(1800201, []);
  assert.equal(lines.length, 4);
  assert.match(lines[1], /合并 1 次/);
  assert.match(lines[3], /恢复/);
});

test('公共池同池同方向仅合并普通更新，换向、新池和失败恢复不等五分钟', async () => {
  const { selectPublicPoolNotification: select } = await import('./public-pool-notifications.mjs');
  const token = '0x' + '36'.repeat(20);
  const old = { token, poolAddress: token, kind: 'liquidityAdded', poolRelevance: 'public',
    id: 'one', transactionHash: 'one', notificationDisposition: 'public-notice' };
  const next = { ...old, id: 'two', transactionHash: 'two', notificationDisposition: undefined };
  const previous = { messageId: 'current', expiredMessageId: 'old', lastUpdatedAt: new Date(1000).toISOString() };
  const state = { events: { one: old, two: next }, pendingChanges: [next], publicPoolNotifications: { [token]: previous } };
  assert.equal(select(state, 300999), null);
  assert.equal(select(state, 301000).patchMessageId, 'current');
  next.kind = 'liquidityRemoved';
  assert.equal(select(state, 12000).changes[0], next);
  next.kind = old.kind;
  next.poolAddress = 'other';
  assert.equal(select(state, 12000).changes[0], next);
  next.poolAddress = token;
  const burst = Array.from({length: 50}, (_, i) => ({ ...next, id: 'id' + i }));
  assert.equal(select({...state, pendingChanges:burst}, 12000).changes.length, 50);
  previous.failures = 1;
  assert.equal(select(state, 12000).changes[0], next);
  assert.equal(state.pendingChanges.length, 1);
});

test('证据分类型限量，保留其他文本和手工 HTML', async () => {
  const { readdirSync } = await import('node:fs');
  const dir = mkdtempSync(join(tmpdir(), 'fl-evidence-'));
  try {
    const keep = ['custom.html', 'history_old.txt', 'https___flap_2026-12-14T00-00-00-000Z_diff.txt'];
    for (const name of keep) writeFileSync(join(dir, name), '');
    for (const day of [12, 13, 14]) {
      const base = 'https___flap_cool_2026-12-' + day + 'T00-00-00-000Z';
      for (const name of [base + '.html', 'page_' + base + '_old.txt', 'page_' + base + '_diff.txt']) writeFileSync(join(dir, name), '');
    }
    __testables.cleanOldSnapshots(1, dir);
    const names = readdirSync(dir);
    assert.equal(names.length, keep.length + 3);
    for (const name of keep) assert.ok(names.includes(name));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('批间事件故障不污染扩展与代码核验，保留事件失败时间', async () => {
  const state = createContractIntegrityState();
  let events = 0;
  const original = Date.now;
  const ok = { changes: [], changed: false };
  try {
    await __testables.runFlapContractIntegrityPass(state, { extended: true, forceCodeAudit: true,
      saveStateFn() {}, stateScanFn: async ({ extended, beforeBatch }) => {
        if (extended) { Date.now = () => original() + 120000; await beforeBatch(); }
        return ok;
      }, eventScanFn: async () => { if (!events++) throw Error('429'); return ok; } });
  } finally { Date.now = original; }
  assert.equal(state.scanHealth.extended.completed, 1);
  assert.equal(state.scanHealth.code.completed, 1);
  assert.ok(state.scanHealth.events.lastFailureAt);
});

test('实时多地址备用节点分片，完整覆盖并拒绝尾片异常', async () => {
  const original = globalThis.fetch, calls = [];
  const address = Array.from({ length: 23 }, (_, i) => '0x' + (i + 1).toString(16).padStart(40,'0'));
  let fail = false;
  globalThis.fetch = async (_, options) => {
    const p = JSON.parse(options.body);
    if (p.method === 'eth_blockNumber') return { ok:true, json:async () => ({ result: '0x10' }) };
    calls.push(p.params[0]);
    return { ok:true, json:async () => fail && p.params[0].address.length===3 ? { error:{message:'tail failed'} } : {result:[]} };
  };
  const read = () => __testables.executeBscGetLogsRequest([{address,fromBlock:'0x2',toBlock:'0x8'}],
    {history:false,rpcUrls:['https://bsc.publicnode.com']});
  try {
    __testables.resetBscRpcHealth(); await read();
    assert.deepEqual(calls.flatMap(x=>x.address),address);
    assert(calls.every(x=>x.fromBlock==='0x2' && x.toBlock==='0x8'));
    fail=true; __testables.resetBscRpcHealth();
    await assert.rejects(read(), /tail failed/);
  } finally { globalThis.fetch=original; __testables.resetBscRpcHealth(); }
});
