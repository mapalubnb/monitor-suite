import { recordHealth, runtimeHealth, sample as timingSample, progressHealth } from '../shared/runtime-health.mjs';
import { formatBeijingTime, formatDisplayText } from "../shared/display-format.cjs";
import { createRpcControl, rpcReadLane, RPC_BATCH_SIZE, shareLiveBatches } from "../shared/rpc-control.mjs";
import { readSnapshot, createSnapshotStore } from "../shared/snapshot-store.cjs";
import { recoverLiveCursor } from "../shared/scan-recovery.mjs";
import { createActorStateCoordinator } from './actor-state.mjs';
import { createHttpRecovery, isFourmemeHttp } from "./http-recovery.mjs";
import { createGithubApi, createGithubMonitor, createGithubTransport, retireGithubDetails } from "./github-monitor.mjs";
import { createFourmemeSafeMonitor, readFourmemeSafeConfig } from "./safe-monitor.mjs";
import { deliverSafeExecutionCard } from "./safe-execution-delivery.mjs";
import { createFourmemeAddressMonitor } from './address-monitor.mjs';
import { createKeeperTransferPrices } from './keeper-transfer-prices.mjs';
import { readFourmemeAddressConfig } from './address-catalog.mjs';
import { createHeadReader } from './verified-head.mjs';
import { deploymentHints } from './deployment-hints.mjs';
import { createAddressRoundRpc } from './address-rpc.mjs';
import { discoverCreators } from "./creator-discovery.mjs";
import { withDeadline, withAbortSignal } from '../shared/request-deadline.mjs';
import { createRenderClient, createFrontendRenderMonitor, pageContentQuality, isInfrastructureRoute, PUBLIC_RENDER_URLS, RENDER_URLS } from './frontend-render.mjs';
import { createRenderScheduler } from './frontend-render-scheduler.mjs';
import { renderEvidence } from './frontend-render-policy.mjs';
import { createFrontendGuard, frontendSignal, assertFrontendActive, frontendStage, frontendRequest } from './frontend-lifecycle.mjs';
/**
 * Four.meme 全面监控脚本 v2 — 高频并行版
 *
 * 优化要点：
 *   1. 各模块独立定时器，互不阻塞
 *   2. BSC RPC batch 请求（模块 6/7 提速 ~10x）
 *   3. 前端/API 并行抓取（模块 2/3 提速 ~3-4x）
 *   4. 全面反风控：进程级稳定 UA、按域名自适应退避、请求抖动、GitHub 认证限速
 *
 * 模块与频率：
 *   模块1: 底池配置   — 每 2s（纯 API，轻量，退避保护）
 *   模块2: 前端代码   — 每 7s（统一页面池，含文案 diff、__NEXT_DATA__、i18n、路由/端点发现）
 *   模块3: API 结构    — 每 10s（多端点并行，含结构+值 diff）
 *   模块4: OpenFour模板 — 每 2s（新增模板 / 状态变化）
 *   模块5: GitHub     — 认证 GraphQL 默认分支检查每 2s；仓库发现 15s
 *   模块6: 智能合约   — 每 2s（RPC batch，单次请求）
 *   模块7: 链上参数   — 每 2s（RPC batch，单次请求）
 *   模块8: 创建者动作 — WebSocket 新区块驱动 + HTTP 兜底（只监听创建者/手动配置地址发起的交易）
 *
 * 用法：node monitor.mjs
 * 信号：kill -USR1 <PID>  立即触发全量检测
 */

import { createStartupNotifier, buildStartupCard } from "../shared/startup-notifier.mjs";
import { createTransactionalOutbox } from "../shared/transactional-outbox.mjs";
import { cardStatus, cardTime } from "./card-style.mjs";
import { resourceChange, resourceEvents } from "./frontend-resource-events.mjs";
import { prepareContractObservations, contractObservationTargets, reconcileContractObservations } from "./contract-observation.mjs";
import { createHash } from "node:crypto";
import { AsyncLocalStorage } from "node:async_hooks";
import { createHistoryLog } from "../shared/change-history.mjs";
import { readFileSync, writeFileSync, existsSync, renameSync, mkdirSync, readdirSync, unlinkSync, statSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import WebSocket from "ws";
import { parseHTML } from "linkedom";

import { sendCard, sendCardQueued, patchCard, waitQueueDrain, isMultiPartCard } from "../shared/feishu-client.mjs";

const __dirname = dirname(fileURLToPath(import.meta.url));
const IS_TEST_MODE = process.env.FOURMEME_MONITOR_TEST === "1";
// Only follow the shared file when it supplied the pool at startup.
let sharedSafePoolFromFile = false;

// 加载共享 .env + 本地 .env（兼容统一部署和独立部署）
for (const envPath of [join(__dirname, "..", ".env"), join(__dirname, ".env")]) {
  if (process.env.MONITOR_TEST_NO_ENV !== "1" && existsSync(envPath)) {
    for (const line of readFileSync(envPath, "utf-8").split("\n")) {
      const m = line.match(/^([A-Z_][A-Z0-9_]*)=(.*)$/);
      if (m && !(m[1] in process.env)) {
        process.env[m[1]] = m[2].replace(/^["']|["']$/g, "");
        if (m[1] === 'FLAP_SAFE_API_KEYS' && envPath === join(__dirname, '..', '.env')) sharedSafePoolFromFile = true;
      }
    }
  }
}

/* ══════════════════════════════════════════
   配置
   ══════════════════════════════════════════ */

function parseEnvAddressList(value) {
  return String(value || "")
    .split(/[,\s]+/)
    .map(v => v.trim().toLowerCase())
    .filter(v => /^0x[a-f0-9]{40}$/.test(v));
}

function readPositiveIntEnv(name, fallback) {
  const n = Number.parseInt(process.env[name] || "", 10);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

function readNonNegativeIntEnv(name, fallback) {
  const n = Number.parseInt(process.env[name] || "", 10);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}

function readClampedSecondsEnv(name, fallbackSeconds, minSeconds) {
  const n = readPositiveIntEnv(name, fallbackSeconds);
  return Math.max(n, minSeconds) * 1000;
}

function readBoolEnv(name, fallback) {
  const raw = process.env[name];
  if (raw == null || raw === "") return fallback;
  return !["0", "false", "no", "off"].includes(String(raw).trim().toLowerCase());
}

function earlyLog(msg) {
  const stamp = formatBeijingTime();
  console.log(`[${stamp}] ${formatDisplayText(msg)}`);
}

async function setupHttpKeepAlive() {
  try {
    const { Agent, setGlobalDispatcher } = await import("undici");
    setGlobalDispatcher(new Agent({
      connections: readPositiveIntEnv("HTTP_KEEPALIVE_CONNECTIONS", 16),
      keepAliveTimeout: readPositiveIntEnv("HTTP_KEEPALIVE_TIMEOUT_MS", 30_000),
      keepAliveMaxTimeout: readPositiveIntEnv("HTTP_KEEPALIVE_MAX_TIMEOUT_MS", 120_000),
      connect: {
        autoSelectFamily: true,
        autoSelectFamilyAttemptTimeout: readPositiveIntEnv("HTTP_AUTO_SELECT_FAMILY_ATTEMPT_TIMEOUT_MS", 250),
      },
    }));
    earlyLog("[HTTP] undici keep-alive dispatcher 已启用");
  } catch (err) {
    earlyLog(`[HTTP] undici keep-alive 不可用，降级为 Node 内置 fetch：${err.message}`);
  }
}

await setupHttpKeepAlive();

const GITHUB_INTERVAL_FALLBACK_SECONDS = 2;
const GITHUB_INTERVAL_MIN_SECONDS = 2;
const FOURMEME_AI_ANALYSIS_ENABLED = false;

const CONFIG = {
  // Four.meme
  apiBase: "https://four.meme/meme-api",
  siteUrl: "https://four.meme",
  monitorUrls: ['en', 'zh-TW'].flatMap(locale =>
    ['', '4stock', 'create-token', 'ranking', 'agentic', 'contract',
      'contract/collection', 'contract/create', 'contract/profile', 'announcement', 'campaign', 'bridge']
      .map(path => 'https://four.meme/' + locale + (path ? '/' + path : ''))),
  networkCode: "BSC",

  // GitHub 仓库监控
  githubToken: process.env.GITHUB_TOKEN || "",

  // 飞书 API（SDK 统一发送，只需 App 凭证 + Chat ID）
  feishuAppId: process.env.FEISHU_APP_ID || "",
  feishuAppSecret: process.env.FEISHU_APP_SECRET || "",
  feishuChatId: process.env.FEISHU_CHAT_ID || "",

  // ── 各模块独立间隔（毫秒）──
  intervals: {
    pool:     readClampedSecondsEnv("FOURMEME_POOL_INTERVAL_SECONDS", 2, 1),
    frontend: readClampedSecondsEnv("FOURMEME_FRONTEND_INTERVAL_SECONDS", 7, 5),
    api:      readClampedSecondsEnv("FOURMEME_API_INTERVAL_SECONDS", 10, 8),
    openfourTemplates: readClampedSecondsEnv("OPENFOUR_TEMPLATE_INTERVAL_SECONDS", 2, 1),
    github:   readClampedSecondsEnv("GITHUB_INTERVAL_SECONDS", GITHUB_INTERVAL_FALLBACK_SECONDS, GITHUB_INTERVAL_MIN_SECONDS),
    contract: readClampedSecondsEnv("FOURMEME_CONTRACT_INTERVAL_SECONDS", 2, 1),
    onchain:  readClampedSecondsEnv("FOURMEME_ONCHAIN_INTERVAL_SECONDS", 2, 1),
    actor:    3_000,   // 模块8: 合约创建者动作
  },
  githubRepoListIntervalMs: readClampedSecondsEnv("GITHUB_REPO_LIST_INTERVAL_SECONDS", 15, 15),

  // 快照文件
  snapshotFile: join(__dirname, "snapshot.json"),
  actorStateFile: join(__dirname, "actor-state.json"),
  runtimeMetricsFile: join(__dirname, "runtime-metrics.json"),
  frontendRouteDecisionsFile: join(__dirname, "frontend-route-decisions.json"),
  frontendAssetFailuresFile: join(__dirname, "frontend-asset-failures.json"),

  // ── 反风控 ──
  // 每次请求随机抖动范围（毫秒），叠加到间隔上
  jitterMs: readNonNegativeIntEnv("FOURMEME_MODULE_JITTER_MS", 100),
  // 默认 HTTP 超时
  defaultTimeoutMs: 10_000,
  // 退避：初始、最大、衰减因子
  backoff: {
    initialMs: 30_000,
    maxMs: 300_000,
    decayFactor: 0.5,  // 成功后退避时间 ×0.5
  },
  frontendDiscovery: {
    enabled: true,
    locale: "zh-TW",
    maxDiscoveredPages: 20,
    excludeRoutes: [
      /^\/(?:api|meme-api|mapi|v\d+)\//i,
      /^\/docs\//i,
      /^\/a\/i$/i,
      /^\/v\d+\/resolve-ens$/i,
    ],
  },
  frontendRouteRemovalConfirmRuns: readPositiveIntEnv("FOURMEME_FRONTEND_ROUTE_REMOVAL_CONFIRM_RUNS", 2),
  frontendStaticIndex: {
    enabled: readBoolEnv("FOURMEME_FRONTEND_STATIC_INDEX", true),
    maxAssets: readPositiveIntEnv("FOURMEME_FRONTEND_STATIC_INDEX_MAX_ASSETS", 400),
    maxRounds: readPositiveIntEnv("FOURMEME_FRONTEND_STATIC_INDEX_MAX_ROUNDS", 2),
    maxNewAssetsPerRun: readPositiveIntEnv("FOURMEME_FRONTEND_STATIC_INDEX_MAX_NEW_ASSETS_PER_RUN", 80),
    failureCooldownMs: readPositiveIntEnv("FOURMEME_FRONTEND_STATIC_INDEX_FAILURE_COOLDOWN_MINUTES", 60) * 60_000,
    maxFailedAssets: readPositiveIntEnv("FOURMEME_FRONTEND_STATIC_INDEX_MAX_FAILED_ASSETS", 200),
  },
  apiProbeStaggerMs: readNonNegativeIntEnv("FOURMEME_API_PROBE_STAGGER_MS", 150),
  hostRequestMinDelayMs: readNonNegativeIntEnv("FOURMEME_HOST_REQUEST_MIN_DELAY_MS", 60),

  // ── BSC RPC ──
  rpcPools: Object.fromEntries(['read', 'block', 'logs', 'historyblock', 'historyread'].map(lane => [lane,
    (process.env[`FOURMEME_RPC_${lane.toUpperCase()}_URLS`] || '').split(/[\s,]+/).filter(Boolean)])),
  addressRpcUrls: (process.env.FOURMEME_ADDRESS_RPC_URLS || '').split(',').map(s => s.trim()).filter(Boolean),
  bscRpcUrls: [...new Set((process.env.FOURMEME_BSC_RPC_URLS || [
    "https://bsc.rpc.blxrbdn.com",
    "https://rpc.48.club",
    "https://bnb-mainnet.g.alchemy.com/public",
    "https://bsc-rpc.publicnode.com",
  ].join(","))
    .split(/[\s,]+/)
    .map(s => s.trim())
    .filter(Boolean))],
  bscWsUrls: (process.env.BSC_WS_URLS || process.env.FOURMEME_BSC_WS_URLS || "wss://bsc-rpc.publicnode.com")
    .split(",")
    .map(s => s.trim())
    .filter(Boolean),
  contracts: {
    tokenManagerV1:  "0xEC4549caDcE5DA21Df6E6422d448034B5233bFbC",
    tokenManagerV2:  "0x5c952063c7fc8610FFDB798152D69F0B9550762b",
    helper3BSC:      "0xF251F83e40a78868FcfA3FA4599Dad6494E46034",
    agentIdentifier: "0x09B44A633de9F9EBF6FB9Bdd5b5629d3DD2cef13",
    openFourRegistry:"0x912cef0c3ae9ab6eb3ec87cab69371cfb317ab94",
  },
  helper3Cross: {
    ArbitrumOne: "0x02287dc3CcA964a025DAaB1111135A46C10D3A57",
    Base:        "0x1172FABbAc4Fe05f5a5Cebd8EBBC593A76c42399",
  },
  apiProbeEndpoints: [
    {
      key: "public_config",
      label: "/v1/public/config",
      url: "https://four.meme/meme-api/v1/public/config",
      method: "GET",
    },
    {
      key: "public_address",
      label: "/v1/public/address",
      url: "https://four.meme/meme-api/v1/public/address",
      method: "GET",
    },
    {
      key: "public_file_host",
      label: "/v1/public/file/host",
      url: "https://four.meme/meme-api/v1/public/file/host",
      method: "GET",
    },
    {
      key: "kol_teams",
      label: "/v1/public/kol/teams",
      url: "https://four.meme/meme-api/v1/public/kol/teams?tcs=fm25",
      method: "GET",
      sampleArrayItems: 2,
    },
    {
      key: "kol_traders",
      label: "/v1/public/kol/traders",
      url: "https://four.meme/meme-api/v1/public/kol/traders?tcs=fm25",
      method: "GET",
      sampleArrayItems: 1,
    },
    {
      key: "token_ranking_cap",
      label: "/v1/public/token/ranking CAP",
      url: "https://four.meme/meme-api/v1/public/token/ranking",
      method: "POST",
      body: { type: "CAP" },
    },
    {
      key: "token_ranking_binance",
      label: "/v1/public/token/ranking BINANCE",
      url: "https://four.meme/meme-api/v1/public/token/ranking",
      method: "POST",
      body: { rankingKind: "BINANCE", type: "VOL" },
    },
    {
      key: "token_search_new",
      label: "/v1/public/token/search NEW",
      url: "https://four.meme/meme-api/v1/public/token/search",
      method: "POST",
      body: { pageIndex: 1, pageSize: 20, type: "NEW" },
      sampleArrayItems: 10,
    },
    {
      key: "token_search_cap",
      label: "/v1/public/token/search CAP",
      url: "https://four.meme/meme-api/v1/public/token/search",
      method: "POST",
      body: { pageIndex: 1, pageSize: 20, type: "CAP", sort: "DESC", keyword: "BNB" },
      sampleArrayItems: 10,
    },
  ],
  eip1967Slot: "0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc",
  eip1967AdminSlot: "0xb53127684a568b3173ae13b9f8a6016e243e63b6e8ee1178d6a717850b5d6103",
  actorMonitor: {
    enabled: process.env.FOURMEME_ACTOR_MONITOR !== "false",
    wsEnabled: readBoolEnv("FOURMEME_ACTOR_WS_ENABLED", true),
    httpFallbackMs: readPositiveIntEnv("FOURMEME_ACTOR_HTTP_FALLBACK_MS", 8_000),
    confirmations: readPositiveIntEnv("FOURMEME_ACTOR_CONFIRMATIONS", 1),
    maxBlocksPerRun: readPositiveIntEnv("FOURMEME_ACTOR_MAX_BLOCKS", 80),
    catchupMaxBlocksPerRun: readPositiveIntEnv("FOURMEME_ACTOR_CATCHUP_MAX_BLOCKS", 800),
    maxRunMs: readPositiveIntEnv("FOURMEME_ACTOR_MAX_RUN_MS", 45_000),
    lagWarnBlocks: readPositiveIntEnv("FOURMEME_ACTOR_LAG_WARN_BLOCKS", 120),
    catchupLogIntervalMs: readPositiveIntEnv("FOURMEME_ACTOR_CATCHUP_LOG_MINUTES", 5) * 60_000,
    catchupLogMinDeltaBlocks: readPositiveIntEnv("FOURMEME_ACTOR_CATCHUP_LOG_DELTA_BLOCKS", 5_000),
    bootstrapLookbackBlocks: readPositiveIntEnv("FOURMEME_ACTOR_BOOTSTRAP_BLOCKS", 20),
    extraActors: parseEnvAddressList(`${process.env.FOURMEME_WATCH_ACTORS || ""},${process.env.FOURMEME_WATCH_CREATORS || ""}`),
    creatorChainLookupEnabled: readBoolEnv("FOURMEME_CREATOR_CHAIN_LOOKUP", true),
    creatorChainLookbackBlocks: readPositiveIntEnv("FOURMEME_CREATOR_CHAIN_LOOKBACK_BLOCKS", 30000),
    creatorChainMaxBlocksPerRun: readPositiveIntEnv("FOURMEME_CREATOR_CHAIN_MAX_BLOCKS_PER_RUN", 120),
    creatorPageLookupEnabled: readBoolEnv("FOURMEME_CREATOR_PAGE_LOOKUP", true),
    creatorPageMaxPerRun: readPositiveIntEnv("FOURMEME_CREATOR_PAGE_MAX_PER_RUN", 2),
    creatorLookupCooldownMs: readPositiveIntEnv("FOURMEME_CREATOR_LOOKUP_COOLDOWN_MINUTES", 30) * 60_000,
    creatorLookupEnabled: process.env.FOURMEME_CREATOR_LOOKUP === "true",
    explorerApiKey: process.env.ETHERSCAN_V2_API_KEY || process.env.ETHERSCAN_API_KEY || process.env.BSCSCAN_API_KEY || "",
    explorerApiBase: process.env.ETHERSCAN_API_BASE || "https://api.etherscan.io/v2/api",
    explorerPageBase: (process.env.BSCSCAN_WEB_BASE || "https://bscscan.com").replace(/\/+$/, ""),
  },
  openFourRegistryLogMonitor: {
    enabled: readBoolEnv("OPENFOUR_REGISTRY_LOG_MONITOR", true),
    discoveryDebounceMs: readPositiveIntEnv("OPENFOUR_REGISTRY_DISCOVERY_DEBOUNCE_MS", 1_000),
  },
};

/* ══════════════════════════════════════════
   反风控基础设施
   ══════════════════════════════════════════ */

// --- 进程级稳定 UA：同一监控进程模拟同一浏览器会话 ---
const UA_POOL = [
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/150.0.0.0 Safari/537.36",
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/150.0.0.0 Safari/537.36",
  "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/150.0.0.0 Safari/537.36",
];
const PROCESS_BROWSER_UA = UA_POOL[Math.floor(Math.random() * UA_POOL.length)];

// 兼容其他 HTTP 模块的既有调用，同时避免同一进程内 UA 持续变化。
function nextUA() {
  return PROCESS_BROWSER_UA;
}

function apiRequestHeaders() {
  return { Accept: 'application/json, text/plain, */*', Origin: CONFIG.siteUrl,
    Referer: `${CONFIG.siteUrl}/`, 'User-Agent': nextUA() };
}

function browserHeaders(userAgent = PROCESS_BROWSER_UA) {
  return {
    "User-Agent": userAgent,
    "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,image/apng,*/*;q=0.8",
    "Accept-Language": "en-US,en;q=0.9",
    "Accept-Encoding": "gzip, deflate, br",
    "Cache-Control": "no-cache",
    "Connection": "keep-alive",
    "Sec-Fetch-Dest": "document",
    "Sec-Fetch-Mode": "navigate",
    "Sec-Fetch-Site": "none",
    "Sec-Fetch-User": "?1",
    "Upgrade-Insecure-Requests": "1",
  };
}

function staticAssetHeaders(assetUrl, referer = "", userAgent = PROCESS_BROWSER_UA) {
  const parsed = new URL(assetUrl);
  const isStyle = parsed.pathname.endsWith(".css");
  return {
    "User-Agent": userAgent,
    "Accept": isStyle ? "text/css,*/*;q=0.1" : "*/*",
    "Accept-Language": "en-US,en;q=0.9",
    "Accept-Encoding": "gzip, deflate, br",
    "Cache-Control": "no-cache",
    "Referer": referer || `${parsed.origin}/`,
    "Sec-Fetch-Dest": isStyle ? "style" : "script",
    "Sec-Fetch-Mode": "no-cors",
    "Sec-Fetch-Site": "same-origin",
  };
}

// --- Per-domain 自适应退避 ---
const domainBackoff = new Map(); // domain -> { delayMs, lastFail }
let previousHttpState = {};
if (!IS_TEST_MODE) {
  try { previousHttpState = JSON.parse(readFileSync(CONFIG.runtimeMetricsFile, 'utf8')).http || {}; } catch {}
}
const fourmemeHttp = createHttpRecovery({ initial: previousHttpState, onRestriction: state => {
  log(`[HTTP 受限] ${state.scope} ${state.path}｜HTTP ${state.status}｜恢复探测 ${formatBeijingTime(state.until)}｜${JSON.stringify(state.headers)}｜${state.preview}`);
  scheduleRuntimeMetricsWrite();
} });
const frontendAssetWarningState = new Map();
const frontendAssetRetryState = new Map();
const FRONTEND_ASSET_WARNING_COOLDOWN_MS = 10 * 60_000;
const FRONTEND_ASSET_RETRY_INITIAL_MS = 30_000;
const FRONTEND_ASSET_RETRY_MAX_MS = 300_000;
const FRONTEND_ASSET_RETRY_MAX_ENTRIES = 500;
let frontendAssetDiagnosticsDirty = false;

function currentFrontendAssetRetry(url, now = Date.now()) {
  const state = frontendAssetRetryState.get(url);
  if (!state || state.nextRetryAt <= now) return null;
  return { ...state, remainingMs: state.nextRetryAt - now };
}

function describeAssetDownloadError(error) {
  if (!error) return "下载失败";
  if (isTransientNetworkError(error)) return formatNetworkError(error);
  return error?.message || String(error);
}

function recordFrontendAssetFailure(url, failure, now = Date.now()) {
  assertFrontendActive();
  if (!url) return null;
  const previous = frontendAssetRetryState.get(url);
  const failCount = (previous?.failCount || 0) + 1;
  const delayMs = Math.min(
    FRONTEND_ASSET_RETRY_INITIAL_MS * (2 ** Math.min(failCount - 1, 8)),
    FRONTEND_ASSET_RETRY_MAX_MS,
  );
  const state = {
    url,
    filename: failure?.filename || previous?.filename || "",
    reason: failure?.reason || "网络错误",
    message: failure?.message || "下载失败",
    referer: failure?.referer || previous?.referer || "",
    failCount,
    lastFailedAt: now,
    nextRetryAt: now + delayMs,
  };
  frontendAssetRetryState.set(url, state);
  if (frontendAssetRetryState.size > FRONTEND_ASSET_RETRY_MAX_ENTRIES) {
    const oldest = [...frontendAssetRetryState.entries()]
      .sort(([, a], [, b]) => a.lastFailedAt - b.lastFailedAt)
      .slice(0, frontendAssetRetryState.size - FRONTEND_ASSET_RETRY_MAX_ENTRIES);
    for (const [staleUrl] of oldest) frontendAssetRetryState.delete(staleUrl);
  }
  frontendAssetDiagnosticsDirty = true;
  return state;
}

function clearFrontendAssetFailure(url) {
  assertFrontendActive();
  if (!frontendAssetRetryState.delete(url)) return false;
  frontendAssetDiagnosticsDirty = true;
  return true;
}

function persistFrontendAssetFailureDiagnostics() {
  assertFrontendActive();
  if (IS_TEST_MODE || !frontendAssetDiagnosticsDirty) return false;
  try {
    const failures = [...frontendAssetRetryState.values()]
      .sort((a, b) => a.url.localeCompare(b.url))
      .map(item => ({
        ...item,
        lastFailedAt: new Date(item.lastFailedAt).toISOString(),
        nextRetryAt: new Date(item.nextRetryAt).toISOString(),
      }));
    const tmpFile = CONFIG.frontendAssetFailuresFile + ".tmp";
    writeFileSync(tmpFile, JSON.stringify({ updatedAt: new Date().toISOString(), failures }, null, 2), "utf-8");
    renameSync(tmpFile, CONFIG.frontendAssetFailuresFile);
    frontendAssetDiagnosticsDirty = false;
    return true;
  } catch (error) {
    log(`[前端资源] 失败诊断写入失败：${error.message}`);
    return false;
  }
}

function getDomain(url) {
  try { return new URL(url).hostname; } catch { return url; }
}

function currentBackoffState(domain) {
  const b = domainBackoff.get(domain);
  if (!b) return null;
  const remainingMs = Math.max(0, b.delayMs - (Date.now() - b.lastFail));
  return remainingMs > 0 ? { ...b, remainingMs } : null;
}

function recordFail(domain, statusCode) {
  const b = domainBackoff.get(domain) || { delayMs: 0, lastFail: 0 };
  if (statusCode === 429 || statusCode === 403) {
    b.delayMs = Math.min(
      Math.max(b.delayMs * 2, CONFIG.backoff.initialMs),
      CONFIG.backoff.maxMs
    );
  } else {
    b.delayMs = Math.min(b.delayMs + 5_000, CONFIG.backoff.maxMs);
  }
  b.lastFail = Date.now();
  b.lastStatusCode = statusCode || 0;
  b.failCount = (b.failCount || 0) + 1;
  domainBackoff.set(domain, b);
  log(`[退避] ${domain} → ${(b.delayMs / 1000).toFixed(0)}s`);
}

function recordSuccess(domain) {
  const b = domainBackoff.get(domain);
  if (!b || b.delayMs === 0) return;
  b.delayMs = Math.floor(b.delayMs * CONFIG.backoff.decayFactor);
  if (b.delayMs < 2_000) {
    domainBackoff.delete(domain);
  } else {
    domainBackoff.set(domain, b);
  }
}

function classifyFetchFailure(err) {
  const msg = err?.message || String(err || "");
  if (msg.includes("[退避中]")) return "backoff";
  if (/HTTP\s+(?:403|429)|风控|captcha|Cloudflare|verify you are human|access denied/i.test(msg)) return "rate_limited";
  if (/地区限制|restricted/i.test(msg)) return "restricted";
  if (/超时|timeout/i.test(msg)) return "timeout";
  return "error";
}

async function sleep(ms) {
  assertFrontendActive();
  let timer;
  try { return await withAbortSignal(() => new Promise(r => { timer = setTimeout(r, ms); }), frontendSignal()); }
  finally { clearTimeout(timer); }
}

function createHostLimiter({ minDelayMs = 0, maxConcurrent = 6, now = () => Date.now(), sleepFn = sleep } = {}) {
  const startChains = new Map();
  const lastStartedAt = new Map();
  const active = new Map();
  const waiters = new Map();
  const delayMs = Math.max(0, Number(minDelayMs) || 0);

  function hostKey(url) {
    try { return new URL(url).host; } catch { return String(url || ""); }
  }

  async function schedule(url, task, signal) {
    signal?.throwIfAborted();
    const host = hostKey(url);
    if ((active.get(host) || 0) >= maxConcurrent) {
      await new Promise((resolve, reject) => {
        if (!waiters.has(host)) waiters.set(host, []);
        const wake = () => { signal?.removeEventListener('abort', cancel); resolve(); };
        const cancel = () => {
          const queue = waiters.get(host);
          const index = queue?.indexOf(wake) ?? -1;
          if (index >= 0) queue.splice(index, 1);
          signal?.removeEventListener('abort', cancel);
          reject(signal.reason);
        };
        waiters.get(host).push(wake);
        signal?.addEventListener('abort', cancel, { once: true });
      });
    } else active.set(host, (active.get(host) || 0) + 1);
    try {
      const previousStart = startChains.get(host) || Promise.resolve();
      const start = previousStart.catch(() => {}).then(async () => {
        signal?.throwIfAborted();
        if (delayMs > 0 && lastStartedAt.has(host)) {
          const waitMs = delayMs - (now() - lastStartedAt.get(host));
          if (waitMs > 0) await withAbortSignal(() => sleepFn(waitMs), signal);
        }
        signal?.throwIfAborted();
        lastStartedAt.set(host, now());
      });
      startChains.set(host, start);
      void start.catch(() => {});
      await withAbortSignal(() => start, signal);
      if (startChains.get(host) === start) startChains.delete(host);
      return await withAbortSignal(() => task(), signal);
    } finally {
      const next = waiters.get(host)?.shift();
      if (next) next();
      else { active.set(host, (active.get(host) || 1) - 1); waiters.delete(host); }
    }
  }

  return { schedule };
}

const hostRequestLimiter = createHostLimiter({ minDelayMs: CONFIG.hostRequestMinDelayMs });

function shouldLimitHostRequest(url) {
  if (CONFIG.hostRequestMinDelayMs <= 0) return false;
  try {
    const hostname = new URL(url).hostname;
    return hostname === "four.meme" || hostname.endsWith(".four.meme");
  } catch {
    return false;
  }
}

function scheduleHostRequest(url, task, signal) {
  return shouldLimitHostRequest(url) ? hostRequestLimiter.schedule(url, task, signal) : withAbortSignal(task, signal);
}

const moduleMetricContext = new AsyncLocalStorage();
// Capture the module root once: diagnostic timers must not inherit a scan's
// cancelled transaction or frontend lifecycle after that scan has ended.
const runInMonitorRootContext = AsyncLocalStorage.snapshot();
let runtimeMetricsTimer = null;

function createModuleMetricsState() {
  return {};
}

function metricBucket(metrics, name) {
  if (!metrics[name]) {
    metrics[name] = {
      runs: 0,
      durations: [],
      lastDurationMs: 0,
      requestCount: 0,
      backoffCount: 0,
      errorCount: 0,
      lastRunAt: 0,
    };
  }
  return metrics[name];
}

function recordModuleMetric(metrics, name, sample = {}) {
  const bucket = metricBucket(metrics, name);
  const durationMs = Math.max(0, Math.round(Number(sample.durationMs) || 0));
  bucket.runs++;
  const finished = Date.now();
  bucket.intervals ||= [];
  if (bucket.finishedAt) {
    bucket.intervals.push(finished - bucket.finishedAt);
    if (bucket.intervals.length > 120) bucket.intervals.shift();
  }
  bucket.finishedAt = finished;
  timingSample('duration.' + name, durationMs);
  if (sample.errorCount || sample.backoffCount) {
    bucket.failures = (bucket.failures || 0) + 1;
    bucket.lastFailureAt = finished;
  } else if (sample.progress !== false) {
    bucket.failures = 0;
    bucket.lastSuccessAt = finished;
  }
  bucket.lastDurationMs = durationMs;
  bucket.lastRunAt = Date.now();
  bucket.requestCount += Math.max(0, Math.round(Number(sample.requestCount) || 0));
  bucket.backoffCount += Math.max(0, Math.round(Number(sample.backoffCount) || 0));
  bucket.errorCount += Math.max(0, Math.round(Number(sample.errorCount) || 0));
  bucket.durations.push(durationMs);
  if (bucket.durations.length > 120) bucket.durations.splice(0, bucket.durations.length - 120);
  scheduleRuntimeMetricsWrite();
  return summarizeModuleMetrics(metrics, name);
}

function scheduleRuntimeMetricsWrite() {
  if (IS_TEST_MODE || runtimeMetricsTimer) return;
  runtimeMetricsTimer = setTimeout(() => runInMonitorRootContext(() => {
    runtimeMetricsTimer = null;
    const memory = process.memoryUsage();
    const staleBefore = Date.now() - 2 * 60 * 60_000;
    for (const cache of [frontendInfoLogState, i18nParseLogState, apiEmptyArrayLogState]) {
      for (const [key, value] of cache) {
        const lastAt = value?.lastLogAt || value?.lastAt || 0;
        if (lastAt && lastAt < staleBefore) cache.delete(key);
      }
    }
    const modulesSummary = {};
    for (const name of Object.keys(moduleMetrics || {})) {
      modulesSummary[name] = summarizeModuleMetrics(moduleMetrics, name);
      const m = modulesSummary[name];
      m.intervalMs = modules.find(item => item.name === name)?.intervalMs || 0;
      m.health = progressHealth(m.lastSuccessAt, m.failures, m.intervalMs);
    }
    const payload = {
      updatedAt: new Date().toISOString(),
      performance: runtimeHealth(),
      uptimeSeconds: Math.round(process.uptime()),
      memory: { rss: memory.rss, heapUsed: memory.heapUsed, heapTotal: memory.heapTotal },
      modules: modulesSummary,
      rpc: rpcControl.summary(),
      reuse: { ...reuseMetrics },
      http: fourmemeHttp.snapshot(),
      github: githubMonitor.summary(),
      safe: fourmemeSafeMonitor.summary(),
      addresses: fourmemeAddressMonitor.summary(),
      ai: { enabled: FOURMEME_AI_ANALYSIS_ENABLED },
      creatorDiscovery: {
        lastRunAt: snapshot?.creatorDiscovery?.lastRunAt || 0,
        watchedCount: snapshot?.creatorDiscovery?.watchedCount || 0,
        missingCount: snapshot?.creatorDiscovery?.missingCount ?? null,
        pending: Object.entries(snapshot?.creatorDiscovery?.pending || {}).map(([address, item]) => ({ address, labels: item.labels, attempts: item.attempts, nextRetryAt: item.nextRetryAt, lastError: item.lastError })),
      },
      snapshotWrites: {
        ...snapshotWriteMetrics,
        averageDurationMs: snapshotWriteMetrics.writes
          ? Math.round(snapshotWriteMetrics.totalDurationMs / snapshotWriteMetrics.writes)
          : 0,
      },
      actorBlockFeed: {
        enabled: CONFIG.actorMonitor.wsEnabled, connected: actorBlockFeedState.connected,
        mode: actorBlockFeedMode(), latestHeadBlock: actorBlockFeedState.latestHeadBlock,
        lastHeadAt: actorBlockFeedState.lastHeadAt, httpHead: actorBlockFeedState.httpHead,
        httpCheckedAt: actorBlockFeedState.httpCheckedAt, feedLag: actorBlockFeedState.feedLag,
      },
      actorRealtimeBlock: snapshot?.chainActorMonitor?.realtime?.lastBlock || 0,
      actorHistoryBlock: snapshot?.chainActorHistory?.lastBlock || 0,
      actorHistoryError: snapshot?.chainActorHistory?.historyError || "",
      actorScanMode: actorRawScanState.lastMode || "validatedBlockBatch",
      actorFastSkips: actorRawScanState.fastSkips,
      actorFallbacks: actorRawScanState.fallbacks,
      frontend: {
        lifecycle: modules.find(m => m.name === 'frontend')?.health(),
        pages: Object.keys(snapshot?.frontendPages || {}).length,
        resources: Object.keys(snapshot?._frontendAssetStore || {}).length,
        lastRunAt: frontendMetrics.lastRunAt,
        successfulPages: frontendMetrics.success,
        failedPages: frontendMetrics.failed,
        skippedPages: frontendMetrics.skipped || 0,
        resourceEvents: { tracked: Object.keys(snapshot?._frontendResourceEvents || {}).length,
          sent: frontendMetrics.resourceSent, mergedPageChanges: frontendMetrics.resourceMerged,
          rollbacks: frontendMetrics.resourceRollbacks },
        pageHealth: frontendMetrics.pages,
        rendered: frontendRenderMonitor.summary(),
        shellPages: Object.values(frontendMetrics.pages).filter(p => p.contentQuality === "shell").length,
      },
    };
    runtimeMetricsWriteQueue = runtimeMetricsWriteQueue.then(() => {
      try {
        const tmpFile = CONFIG.runtimeMetricsFile + ".tmp";
        writeFileSync(tmpFile, JSON.stringify(payload), "utf-8");
        renameSync(tmpFile, CONFIG.runtimeMetricsFile);
        const { addresses: a, rpc, http, performance } = payload;
        recordHealth(__dirname, performance, { cursor: a.cursor, lag: a.lagBlocks, age: a.chainAgeMs,
          gaps: a.gaps.map(g => g.to - g.cursor), pending: a.pendingNotifications, fallback: a.receiptFallback, replayYields: a.replayYields,
          waits: rpc.budgetWaits, rejected: rpc.budgetRejected, throttled: rpc.upstream429,
          skipped: http.counters.skipped, serverErrors: http.counters.serverErrors });
      } catch (err) {
        log(`[性能] 指标写入失败：${err.message}`);
      }
    });
  }), 5_000);
  runtimeMetricsTimer.unref?.();
}

function summarizeModuleMetrics(metrics, name) {
  const bucket = metrics?.[name];
  if (!bucket) {
    return {
      runs: 0,
      lastDurationMs: 0,
      avgDurationMs: 0,
      requestCount: 0,
      backoffCount: 0,
      errorCount: 0,
    };
  }
  const durations = bucket.durations || [];
  const avgDurationMs = durations.length
    ? Math.round(durations.reduce((sum, value) => sum + value, 0) / durations.length)
    : 0;
  return {
    runs: bucket.runs || 0,
    finishedAt: bucket.finishedAt, failures: bucket.failures || 0,
    lastSuccessAt: bucket.lastSuccessAt, lastFailureAt: bucket.lastFailureAt,
    completionP95Ms: [...(bucket.intervals || [])].sort((a,b) => a-b)[Math.ceil((bucket.intervals?.length || 0)*0.95)-1] || 0,
    lastDurationMs: bucket.lastDurationMs || 0,
    avgDurationMs,
    requestCount: bucket.requestCount || 0,
    backoffCount: bucket.backoffCount || 0,
    errorCount: bucket.errorCount || 0,
  };
}

function recordCurrentModuleRequest() {
  const sample = moduleMetricContext.getStore();
  if (sample) sample.requestCount++;
}

/* ══════════════════════════════════════════
   工具函数
   ══════════════════════════════════════════ */
const ts = () => formatBeijingTime();

function formatInterval(ms) {
  const value = Number(ms || 0);
  if (!Number.isFinite(value) || value <= 0) return "未知";
  if (value % 60000 === 0) return `每 ${value / 60000} 分钟`;
  if (value % 1000 === 0) return `每 ${value / 1000} 秒`;
  return `每 ${(value / 1000).toFixed(1).replace(/\.0$/, "")} 秒`;
}

const log = (msg) => console.log(`[${ts()}] ${formatDisplayText(msg)}`);
const md5 = (str) => createHash("md5").update(str).digest("hex");
const jsonEqual = (a, b) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);

/* ── 快照读写（带异步互斥锁防并发读写冲突）── */
const CURRENT_SCHEMA_VERSION = 9;
let retiredGithubDetailsOnLoad = false;
let runtimeMetricsWriteQueue = Promise.resolve();
let frontendSnapshotRevision = 0;
let cachedFrontendDiskRevision = -1;
let cachedFrontendDiskSections = null;
let cachedFrontendDiskSourcePages = null;
const snapshotWriteMetrics = { writes: 0, actorWrites: 0, lastDurationMs: 0, totalDurationMs: 0 };

const retiredAdvanced = /^https:\/\/four\.meme\/(?:en|zh-TW)\/advanced\/*(?:[?#]|$)/i;
const REMOVED_FRONTEND_URLS = new Set([
  "https://four.meme",
  "https://four.meme/zh-TW/create-token?entry=X-mode",
  "https://four.meme/zh-TW/ja",
  "https://four.meme/zh-TW/vi",
].map(canonicalFrontendUrl));

/**
 * 简易异步互斥锁：保护 snapshot 的 read-mutate-save 周期，
 * 防止多个并发模块在 await 间隙互相覆盖数据。
 */
const snapshotMutex = {
  _locked: false,
  _queue: [],
  async acquire() {
    if (!this._locked) {
      this._locked = true;
      return;
    }
    await new Promise(resolve => this._queue.push(resolve));
  },
  release() {
    if (this._queue.length > 0) {
      this._queue.shift()();
    } else {
      this._locked = false;
    }
  },
};

function loadSnapshot() {
  try {
    if (existsSync(CONFIG.snapshotFile)) {
      const data = readSnapshot(CONFIG.snapshotFile);
      const migrated = migrateSnapshot(data);
      retiredGithubDetailsOnLoad = retireGithubDetails(migrated);
      try {
        if (!data._atomicNotifications && existsSync(CONFIG.actorStateFile)) {
          const actorState = JSON.parse(readFileSync(CONFIG.actorStateFile, "utf-8"));
          if (actorState?.chainActorMonitor) migrated.chainActorMonitor = actorState.chainActorMonitor;
        }
      } catch (err) {
        earlyLog(`[创建者] 独立状态读取失败，沿用主快照：${err.message}`);
      }
      return migrated;
    }
  } catch (err) { throw new Error(`快照读取失败，停止启动以保护待发送通知：${err.message}`); }
  return null;
}

/**
 * 快照版本迁移：确保旧快照兼容新代码
 */
function pruneFrontendSnapshot(data) {
  if (!data || !data.frontendPages) return false;

  let changed = false;
  if (data._frontendDiscoveredUrls) {
    delete data._frontendDiscoveredUrls;
    changed = true;
  }

  let retained;
  const retired = {};
  for (const [key, page] of Object.entries(data.frontendPages)) {
    const canonical = page?.originalUrl ? canonicalFrontendUrl(page.originalUrl) : "";
    const configured = CONFIG.monitorUrls.includes(canonical) && isConfiguredFrontendUrl(canonical);
    if (!canonical || (!configured && !isDiscoverableFrontendUrl(canonical))) {
      retained ??= { ...data.frontendPages };
      delete retained[key];
      if (retiredAdvanced.test(canonical)) retired[key] = page;
      if (data._frontendFailCounts) delete data._frontendFailCounts[key];
      changed = true;
    }
  }

  if (retained) data.frontendPages = retained;
  // Dropping a page is not a site change. Forget only references that
  // existed exclusively on retired pages, not shared or in-flight removals.
  if (Object.keys(retired).length && Array.isArray(data._frontendGlobalRoutes)) {
    const removed = new Set(collectFrontendRouteUnion(retired));
    for (const route of collectFrontendRouteUnion(retained)) removed.delete(route);
    data._frontendGlobalRoutes = data._frontendGlobalRoutes.filter(route =>
      !removed.has(route) || data._frontendGlobalRoutePendingRemovals?.[route]);
  }
  return changed;
}

function migrateSnapshot(data) {
  const ver = data._schemaVersion || 1;
  // Retire queued work, including old source-change and retry entries. Keep
  // route decisions, notification history and unrelated page baselines intact.
  for (const section of ['_frontendRendered', '_frontendRenderSchedule']) {
    const state = data[section];
    if (!state?.pages) continue;
    const removed = Object.keys(state.pages).filter(url => retiredAdvanced.test(url));
    if (!removed.length) continue;
    const field = section === '_frontendRendered' ? 'lastError' : 'probeError';
    const hadError = removed.some(url => state.pages[url]?.[field]);
    for (const url of removed) delete state.pages[url];
    if (hadError && state.health && !RENDER_URLS.some(url => state.pages[url]?.[field])) {
      state.health.alerted = false;
      state.health.firstFailureAt = null;
      state.health.healthySince = null;
    }
  }
  if (ver < 2) {
    // v1 → v2: 前端页面缺少 assets/routes 字段
    if (data.frontendPages) {
      for (const [key, page] of Object.entries(data.frontendPages)) {
        if (!page.assets) page.assets = {};
        if (!page.routes) page.routes = [];
      }
    }
    log("[快照迁移] v1 → v2：补充前端 assets/routes 字段");
  }
  if (ver < 3) {
    // v2 → v3: 新增 githubETag、moduleErrors 持久化
    if (!data.githubETag) data.githubETag = "";
    if (!data.apiValues) data.apiValues = {};
    log("[快照迁移] v2 → v3：补充 githubETag/apiValues 字段");
  }
  if (ver < 4) {
    if (data._frontendAssetPending) delete data._frontendAssetPending;
    log("[快照迁移] v3 → v4：清理旧资源待确认缓存");
  }
  if (ver < 5) {
    if (pruneFrontendSnapshot(data)) {
      log("[快照迁移] v4 → v5：清理过期前端页面");
    }
  } else {
    pruneFrontendSnapshot(data);
  }
  if (ver < 6) {
    if (!data.chainActorMonitor) data.chainActorMonitor = {};
    if (!data.chainActorMonitor.creators) data.chainActorMonitor.creators = {};
    if (!Array.isArray(data.chainActorMonitor.seenTxs)) data.chainActorMonitor.seenTxs = [];
    log("[快照迁移] v5 → v6：补充合约创建者动作监听字段");
  }
  if (ver < 7) {
    log("[快照迁移] v6 → v7：补充前端新路由确认状态字段");
  }
  if (ver < 8) {
    log("[快照迁移] v7 → v8：启用前端资源摘要去重存储");
  }
  if (ver < 9) {
    data._frontendGlobalRoutes = collectFrontendRouteUnion(data.frontendPages || {});
    data._frontendGlobalRoutePendingRemovals = {};
    log("[快照迁移] v8 → v9：启用全站路由引用聚合与移除确认");
  }
  ensureFrontendRouteState(data);
  if (!data._frontendDiscoveredHistory) data._frontendDiscoveredHistory = {};
  if (!data._frontendNotifyDedupe) data._frontendNotifyDedupe = {};
  if (!data._frontendWarmup) data._frontendWarmup = {};
  if (!Array.isArray(data._frontendGlobalRoutes)) data._frontendGlobalRoutes = collectFrontendRouteUnion(data.frontendPages || {});
  if (!data._frontendGlobalRoutePendingRemovals) data._frontendGlobalRoutePendingRemovals = {};
  hydrateFrontendSnapshotAssets(data);
  data._schemaVersion = CURRENT_SCHEMA_VERSION;
  return data;
}

function ensureFrontendRouteState(data) {
  if (!data || typeof data !== "object") return data;
  if (!data._frontendDiscoveredHistory) data._frontendDiscoveredHistory = {};
  if (!data._frontendPendingRoutes) data._frontendPendingRoutes = {};
  if (!data._frontendRouteApprovals) data._frontendRouteApprovals = {};
  if (!data._frontendIgnoredRoutes) data._frontendIgnoredRoutes = {};
  return data;
}

function routeDecisionTs(item = {}) {
  return Number(item.updatedAt || item.approvedAt || item.ignoredAt || item.failedDiscoveryAt || item.notifiedAt || item.lastSeenAt || item.firstSeenAt || 0);
}

function mergeRouteDecisionMap(target, source) {
  if (!source || typeof source !== "object") return false;
  let changed = false;
  for (const [rawUrl, sourceValue] of Object.entries(source)) {
    const canonical = canonicalFrontendUrl(sourceValue?.url || rawUrl);
    if (!canonical || !sourceValue || typeof sourceValue !== "object") continue;
    const targetValue = target[canonical];
    const nextValue = { ...targetValue, ...sourceValue, url: canonical };
    if (!targetValue) {
      target[canonical] = nextValue;
      changed = true;
      continue;
    }
    const sourceTs = routeDecisionTs(sourceValue);
    const targetTs = routeDecisionTs(targetValue);
    if (sourceTs < targetTs) continue;
    if (sourceTs > targetTs || !jsonEqual(nextValue, targetValue)) {
      target[canonical] = nextValue;
      changed = true;
    }
  }
  return changed;
}

function mergeExternalFrontendRouteStateFromFile(data, filePath) {
  if (!data || !filePath || !existsSync(filePath)) return false;
  if (filePath === CONFIG.snapshotFile && statSync(filePath).mtimeMs === lastWrittenSnapshotMtime) return false;
  let external;
  try {
    external = filePath === CONFIG.snapshotFile ? readSnapshot(filePath) : JSON.parse(readFileSync(filePath, "utf-8"));
  } catch {
    return false;
  }
  ensureFrontendRouteState(data);
  ensureFrontendRouteState(external);
  let changed = false;
  changed = mergeRouteDecisionMap(data._frontendPendingRoutes, external._frontendPendingRoutes) || changed;
  changed = mergeRouteDecisionMap(data._frontendRouteApprovals, external._frontendRouteApprovals) || changed;
  changed = mergeRouteDecisionMap(data._frontendIgnoredRoutes, external._frontendIgnoredRoutes) || changed;
  changed = mergeRouteDecisionMap(data._frontendDiscoveredHistory, external._frontendDiscoveredHistory) || changed;
  return changed;
}

function mergeExternalFrontendRouteState(data = snapshot) {
  if (!data) return false;
  let changed = false;
  changed = mergeExternalFrontendRouteStateFromFile(data, CONFIG.snapshotFile) || changed;
  changed = mergeExternalFrontendRouteStateFromFile(data, CONFIG.frontendRouteDecisionsFile) || changed;
  return changed;
}

let persistedFrontendPages;
let lastWrittenSnapshotMtime = -1;
const snapshotJsonCache = new Map();
const immutableFields = new Set(["frontendPages", "_frontendAssetStore", "_frontendStaticIndex", "_frontendFetchValidators",
  "_frontendRendered", "_frontendRenderSchedule", "openFourTemplates", "contractFingerprints", "_globalI18nResourceWatch"]);
function encodeSnapshotField(key, value) {
  const cached = snapshotJsonCache.get(key);
  const json = immutableFields.has(key) && cached?.value === value ? cached.json : JSON.stringify(value);
  if (immutableFields.has(key)) snapshotJsonCache.set(key, { value, json });
  return json;
}
let snapshotStore, snapshotStorePath;
function getSnapshotStore() {
  if (snapshotStorePath !== CONFIG.snapshotFile) {
    snapshotStorePath = CONFIG.snapshotFile;
    // Smaller atomic manifest. Unchanged fields keep their content-addressed blobs.
    snapshotStore = createSnapshotStore(snapshotStorePath, { threshold: 8192 });
  }
  return snapshotStore;
}
let templateHeartbeat;
function persistMonitorSnapshot(data) {
  if (data.frontendPages !== persistedFrontendPages) frontendSnapshotRevision++;
  const startedAt = Date.now();
  mergeExternalFrontendRouteState(data);
  data._schemaVersion = CURRENT_SCHEMA_VERSION;
  data._atomicNotifications = true;
  data.lastCheck = ts();
  if (templateHeartbeat && templateHeartbeat > (data.openFourTemplatesLastPollAt || '')) {
    data.openFourTemplatesLastPollAt = templateHeartbeat;
  }
  getSnapshotStore().write(compactFrontendSnapshotForDisk(data), encodeSnapshotField);
  lastWrittenSnapshotMtime = statSync(CONFIG.snapshotFile).mtimeMs;
  persistedFrontendPages = data.frontendPages;
  snapshotWriteMetrics.writes++;
  snapshotWriteMetrics.lastDurationMs = Date.now() - startedAt;
  snapshotWriteMetrics.totalDurationMs += snapshotWriteMetrics.lastDurationMs;
}
async function saveSnapshot() {
  assertFrontendActive();
  monitorStore.flush();
}

/* ── 飞书消息（SDK 统一通道） ── */

/**
 * 带重试的卡片发送（兼容旧接口 sendFeishu）
 */
async function sendFeishu(title, content, template = "red", _retries = 2) {
  for (let attempt = 0; attempt <= _retries; attempt++) {
    try {
      const messageId = await sendCardQueued(title, content, template);
      if (!messageId) throw new Error("飞书队列发送返回空 message_id");
      return;
    } catch (err) {
      log(`飞书推送异常（第${attempt + 1}次）：${err.message}`);
      if (attempt < _retries) {
        await sleep(3_000 * (attempt + 1));
      }
    }
  }
  log(`飞书推送最终失败（已重试 ${_retries} 次）`);
}

/**
 * 通过 IM API 发送卡片消息到群聊，返回 message_id
 */
async function sendCardViaApi(title, content, template = "red", diffFilePath, retries = 2, cardOpts = {}) {
  if (cardOpts.deliveryId) retries = 0;
  const opts = { ...cardOpts, diffFilePath };
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      return await sendCard(title, content, template, opts);
    } catch (err) {
      log(`[IM API] 发送失败（第${attempt + 1}次）：${err.message}`);
      if (attempt < retries) await sleep(2_000 * (attempt + 1));
    }
  }
  return null;
}

/**
 * 编辑已发送的卡片消息（用于更新同一事件）
 */
async function patchCardViaApi(messageId, title, content, template = "red", diffFilePath, cardOpts = {}) {
  await patchCard(messageId, title, content, template, { ...cardOpts, diffFilePath });
}

const isTooLongForSingleCard = isMultiPartCard;

function notificationUrlLine(url, cardOpts = {}) {
  return url && cardOpts.showDetailLink !== false ? `🔗 [查看详情](${url})\n\n` : "";
}

async function enqueueNotification(payload) { return monitorStore.enqueue(payload); }

async function deliverNotification({ title, content, template = "red", diffFilePath, url, cardOpts = {} }, send = sendCardViaApi) {
  const body = notificationUrlLine(url, cardOpts) + content;
  const messageId = await send(title, body, template, diffFilePath, 2, cardOpts);
  if (messageId || cardOpts.deliveryId) return messageId;
  return sendCardQueued(title, body, template, { ...cardOpts, diffFilePath });
}

/**
 * 保存 diff 详情到本地文件（不再直接发送到飞书群，改为卡片按钮触发下载）
 * @param {string} title - 通知标题（用于文件名）
 * @param {string} diffText - 完整 diff 文本内容
 * @returns {string|null} 本地文件路径（供卡片按钮引用），内容过短时返回 null
 */
function saveDiffLocally(title, diffText, diffDir = join(__dirname, "diffs")) {
  assertFrontendActive();
  if (!diffText || diffText.length < 50) return null;
  if (!hasMeaningfulFrontendDiffBody(diffText)) return null;
  try {
    if (!existsSync(diffDir)) mkdirSync(diffDir, { recursive: true });
    const safeName = title.replace(/[^a-zA-Z0-9\u4e00-\u9fff_-]/g, "_").slice(0, 40);
    const now = new Date();
    const dateStr = [
      now.getFullYear(),
      String(now.getMonth() + 1).padStart(2, "0"),
      String(now.getDate()).padStart(2, "0"),
      "_",
      String(now.getHours()).padStart(2, "0"),
      String(now.getMinutes()).padStart(2, "0"),
      String(now.getSeconds()).padStart(2, "0"),
    ].join("");
    const digest = createHash("sha256").update(diffText).digest("hex").slice(0, 16);
    const fileName = `diff_${safeName}_${dateStr}_${digest}.txt`;
    const filePath = join(diffDir, fileName);
    writeFileSync(filePath, diffText, "utf-8");
    log(`[diff文件] 已保存: ${filePath} (${diffText.length} 字)`);
    // 清理超过 7 天的旧 diff 文件
    try {
      const cutoff = Date.now() - 7 * 24 * 3600_000;
      for (const f of readdirSync(diffDir)) {
        const fp = join(diffDir, f);
        try { if (statSync(fp).mtimeMs < cutoff) unlinkSync(fp); } catch (_) {}
      }
    } catch (_) {}
    return filePath;
  } catch (err) {
    log(`[diff文件] 保存失败：${err.message}`);
    return null;
  }
}

/* ══════════════════════════════════════════
   变更历史记录（history.jsonl）
   ══════════════════════════════════════════ */

const writeHistory = createHistoryLog(join(__dirname, "history.jsonl"), { log });
function appendHistory(module, title, summary, diffSnippet) {
  assertFrontendActive();
  writeHistory(module, title, summary, diffSnippet, frontendSignal());
}

/* ── HTTP 请求工具（含反风控 + 5xx/超时/瞬时网络错误重试）── */
async function fetchWithTimeout(url, opts, timeoutMs) {
  assertFrontendActive();
  const parent = frontendSignal();
  const sources = [...new Set([parent, opts?.signal].filter(Boolean))];
  const linked = sources.length > 1 ? new AbortController() : null;
  const forwards = sources.map(source => {
    const forward = () => linked?.abort(source.reason);
    if (linked) {
      if (source.aborted) forward();
      else source.addEventListener('abort', forward, { once: true });
    }
    return () => source.removeEventListener('abort', forward);
  });
  const progress = frontendRequest(url);
  try { return await withDeadline(async signal => {
    const dispatch = async () => {
      signal.throwIfAborted();
      assertFrontendActive();
      progress('headers');
      recordCurrentModuleRequest();
      const res = await withAbortSignal(() => fetch(url, { ...opts, signal }), signal);
      signal.throwIfAborted();
      progress('body');
      const body = res.body ? await withAbortSignal(() => res.arrayBuffer(), signal) : null;
      signal.throwIfAborted();
      assertFrontendActive();
      return new Response(body, { status: res.status, statusText: res.statusText, headers: res.headers });
    };
    const schedule = task => scheduleHostRequest(url, task, signal);
    // An abortable round must not own a flight used by another module. Assets
    // within a round still share assetCache; uncancelled GET sharing is unchanged.
    const requestOpts = parent ? { ...opts, signal: parent } : opts;
    return isFourmemeHttp(url)
      ? fourmemeHttp.request(url, requestOpts, schedule, dispatch, timeoutMs)
      : schedule(dispatch);
  }, timeoutMs, linked?.signal || parent || opts?.signal, '请求超时（Abort）：含排队及响应体'); }
  finally { forwards.forEach(dispose => dispose()); progress(); }
}

const TRANSIENT_NETWORK_ERROR_CODES = new Set([
  "EAI_AGAIN",
  "ECONNREFUSED",
  "ECONNRESET",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "ENOTFOUND",
  "ETIMEDOUT",
  "UND_ERR_BODY_TIMEOUT",
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_HEADERS_TIMEOUT",
  "UND_ERR_SOCKET",
]);

function flattenErrorChain(err) {
  const result = [];
  const queue = [err];
  const seen = new Set();
  while (queue.length > 0) {
    const current = queue.shift();
    if (!current || typeof current !== "object" || seen.has(current)) continue;
    seen.add(current);
    result.push(current);
    if (current.cause) queue.push(current.cause);
    if (Array.isArray(current.errors)) queue.push(...current.errors);
  }
  return result;
}

function isTransientNetworkError(err) {
  const chain = flattenErrorChain(err);
  if (chain.some(item => TRANSIENT_NETWORK_ERROR_CODES.has(String(item.code || "").toUpperCase()))) return true;
  return chain.some(item => item?.name === "TypeError" && /fetch failed/i.test(item?.message || ""));
}

function formatNetworkError(err) {
  const chain = flattenErrorChain(err);
  const codes = [...new Set(chain.map(item => String(item.code || "").trim()).filter(Boolean))];
  const causes = [...new Set(chain
    .map(item => String(item.message || "").trim())
    .filter(message => message && !/^fetch failed$/i.test(message)))];
  const endpoints = [...new Set(chain
    .filter(item => item.address || item.port)
    .map(item => `${item.address || "未知地址"}${item.port ? `:${item.port}` : ""}`))];
  return [
    codes.length ? `错误码 ${codes.join("/")}` : "",
    endpoints.length ? `目标 ${endpoints.join("、")}` : "",
    causes.length ? `原因 ${causes.join("；")}` : "",
  ].filter(Boolean).join("，") || String(err?.message || err || "未知网络错误");
}

async function fetchSafe(url, opts = {}, timeoutMs = CONFIG.defaultTimeoutMs, requestFn = fetchWithTimeout, delayFn = sleep) {
  assertFrontendActive();
  const domain = getDomain(url);
  const backoffState = isFourmemeHttp(url) ? null : currentBackoffState(domain);
  if (backoffState) {
    const statusText = backoffState.lastStatusCode ? `，上次状态: ${backoffState.lastStatusCode}` : "";
    throw new Error(`[退避中] ${domain}，剩余 ${Math.ceil(backoffState.remainingMs / 1000)}s${statusText}`);
  }
  const maxRetries = 2; // 5xx、超时和瞬时网络错误最多重试 2 次（共 3 次尝试）
  let lastStatus = 0;
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    assertFrontendActive();
    try {
      const res = await requestFn(url, opts, timeoutMs);
      if (res.status === 429 || res.status === 403) {
        try { await res.text(); } catch {}
        recordFail(domain, res.status);
        throw new Error(`HTTP ${res.status} (风控)`);
      }
      if (res.status >= 500) {
        let errorBody = '';
        try { errorBody = await res.text(); } catch {}
        lastStatus = res.status;
        if (attempt < maxRetries) {
          await delayFn(1_000 * (attempt + 1));
          continue;
        }
        if (isFourmemeHttp(url)) fourmemeHttp.recordFailure(url, res, errorBody);
        recordFail(domain, res.status);
        throw new Error(`HTTP ${res.status} (服务端错误，重试${maxRetries}次仍失败)`);
      }
      if (res.status === 304) {
        try { await res.text(); } catch {}
        return res;
      }
      if (res.ok && !isFourmemeHttp(url)) recordSuccess(domain);
      return res;
    } catch (err) {
      assertFrontendActive();
      if (err.name === "AbortError" || err.name === "TimeoutError") {
        lastStatus = -1;
        if (attempt < maxRetries) {
          await delayFn(1_000 * (attempt + 1));
          continue;
        }
        if (isFourmemeHttp(url)) fourmemeHttp.recordFailure(url, { status: 408, headers: new Headers() }, '本地请求超时');
        throw new Error(`请求超时 ${timeoutMs}ms (重试${maxRetries}次): ${url}`);
      }
      if (isTransientNetworkError(err)) {
        const detail = formatNetworkError(err);
        if (attempt < maxRetries) {
          log(`[HTTP] 瞬时网络异常，${attempt + 1}/${maxRetries} 次重试：${domain}（${detail}）`);
          await delayFn(1_000 * (attempt + 1));
          continue;
        }
        throw new Error(`网络请求失败（重试${maxRetries}次）：${url}；${detail}`, { cause: err });
      }
      throw err;
    }
  }
}

/**
 * API 探测专用 fetch — 不触发域级退避
 * 用于用非法参数探测 API 结构的场景，4xx/5xx 是预期行为，
 * 不应影响同域其他模块（前端、底池）的正常请求。
 * 仅对 429/403（真正的风控）触发退避。
 */
async function fetchProbe(url, opts = {}, timeoutMs = CONFIG.defaultTimeoutMs) {
  const domain = getDomain(url);
  const backoffState = isFourmemeHttp(url) ? null : currentBackoffState(domain);
  if (backoffState) {
    const statusText = backoffState.lastStatusCode ? `，上次状态: ${backoffState.lastStatusCode}` : "";
    throw new Error(`[退避中] ${domain}，剩余 ${Math.ceil(backoffState.remainingMs / 1000)}s${statusText}`);
  }
  try {
    const res = await fetchWithTimeout(url, opts, timeoutMs);
    if (res.status === 429 || res.status === 403) {
      try { await res.text(); } catch {}
      recordFail(domain, res.status);
      throw new Error(`HTTP ${res.status} (风控)`);
    }
    // 对非风控错误码：直接返回响应，不触发退避，让调用方决定如何处理
    if (!isFourmemeHttp(url) && (res.ok || res.status < 500)) recordSuccess(domain);
    return res;
  } catch (err) {
    if (err.name === "AbortError") {
      throw new Error(`请求超时 ${timeoutMs}ms: ${url}`);
    }
    throw err;
  }
}

/* ══════════════════════════════════════════
   BSC JSON-RPC 工具（含 Batch）
   ══════════════════════════════════════════ */

function createRpcEndpointPool(urls, {
  now = () => Date.now(),
  isBackedOff = url => Boolean(currentBackoffState(getDomain(url))),
  failureCooldownMs = 30_000,
} = {}) {
  const endpoints = [...new Set(urls || [])].map((url, index) => ({
    url,
    index,
    inFlight: 0,
    consecutiveFailures: 0,
    ewmaLatencyMs: null,
    lastSelectedAt: 0,
    successCount: 0,
    failureCount: 0,
    lastFailureAt: 0,
  }));

  function acquire(excludedUrls = new Set(), { pressure = () => 0, available = () => true } = {}) {
    const currentTime = now();
    for (const endpoint of endpoints) {
      if (endpoint.consecutiveFailures > 0 && currentTime - endpoint.lastFailureAt >= failureCooldownMs) {
        endpoint.consecutiveFailures = 0;
      }
    }
    const scores = new Map();
    const score = url => {
      if (!scores.has(url)) scores.set(url, pressure(url));
      return scores.get(url);
    };
    const candidates = endpoints
      .filter(endpoint => !excludedUrls.has(endpoint.url) && !isBackedOff(endpoint.url) && available(endpoint.url))
      .sort((left, right) => (
        score(left.url) - score(right.url)
        || left.inFlight - right.inFlight
        || left.consecutiveFailures - right.consecutiveFailures
        || left.lastSelectedAt - right.lastSelectedAt
        || (left.ewmaLatencyMs ?? Number.MAX_SAFE_INTEGER) - (right.ewmaLatencyMs ?? Number.MAX_SAFE_INTEGER)
        || left.index - right.index
      ));
    const endpoint = candidates[0];
    if (!endpoint) return null;
    endpoint.inFlight++;
    endpoint.lastSelectedAt = now();
    return { endpoint, startedAt: now() };
  }

  function release(lease, succeeded) {
    if (!lease?.endpoint) return;
    const endpoint = lease.endpoint;
    endpoint.inFlight = Math.max(0, endpoint.inFlight - 1);
    if (succeeded === null) return;
    const latencyMs = Math.max(0, now() - lease.startedAt);
    if (succeeded) {
      endpoint.successCount++;
      endpoint.consecutiveFailures = 0;
      endpoint.ewmaLatencyMs = endpoint.ewmaLatencyMs == null
        ? latencyMs
        : endpoint.ewmaLatencyMs * 0.7 + latencyMs * 0.3;
    } else {
      endpoint.failureCount++;
      endpoint.consecutiveFailures++;
      endpoint.lastFailureAt = now();
    }
  }

  return {
    size: endpoints.length,
    acquire,
    succeed: lease => release(lease, true),
    fail: lease => release(lease, false),
    defer: lease => release(lease, null),
    snapshot: () => endpoints.map(endpoint => ({ ...endpoint })),
  };
}

function createAllRpcBackoffError() {
  const error = new Error("[退避中] 所有 BSC RPC 节点均处于退避状态");
  error.code = "BSC_RPC_ALL_BACKED_OFF";
  return error;
}

const rpcControl = createRpcControl({ directory: IS_TEST_MODE ? "" : join(__dirname, "..", ".rpc-cooldowns") });
const bscRpcEndpointPool = createRpcEndpointPool(CONFIG.bscRpcUrls, { isBackedOff: url => Boolean(currentBackoffState(getDomain(url))) || Boolean(rpcControl.cooldown(url)) });
const bscRpcInflight = new Map();
const routedRpcPools = new Map();
function rpcRequestPolicy(payload, moduleName = moduleMetricContext.getStore()?.moduleName) {
  const calls = Array.isArray(payload) ? payload : [payload];
  return { payload, cost: calls.length, history: ['creatorDiscovery', 'actorHistory', 'addressHistory'].includes(moduleName),
    critical: (moduleName === 'addresses' && !calls.some(c => c.params?.[1] === true)) || calls.length > 0 && calls.every(call => ['eth_getStorageAt', 'eth_getCode'].includes(call.method)) };
}
function rpcLaneUrls(payload, moduleName = moduleMetricContext.getStore()?.moduleName) {
  const base = (Array.isArray(payload) ? payload : [payload]).some(item => item.method === 'eth_getLogs') ? 'logs' : rpcReadLane(payload);
  const history = rpcRequestPolicy(payload, moduleName).history;
  const configured = history ? CONFIG.rpcPools['history' + base] : null;
  const fallback = CONFIG.rpcPools[base]?.length ? CONFIG.rpcPools[base] : base === 'block' ? CONFIG.rpcPools.read : [];
  const urls = configured?.length ? configured : fallback?.length ? fallback : CONFIG.bscRpcUrls;
  // Wallet-only log topics are unsupported by PublicNode. Keep this capability
  // filter local to the new module, without cooling down other users of RPC.
  if (['addresses', 'addressHistory'].includes(moduleName) && base === 'logs') {
    const lanes = CONFIG.addressRpcUrls;
    const compatible = [...new Set([...lanes, ...urls])].filter(url => !/(^|\.)publicnode\.com$/.test(new URL(url).hostname));
    if (!compatible.length) throw Error('地址监控需要支持钱包topic查询的日志RPC，当前节点要求指定合约地址');
    return compatible;
  }
  // This public endpoint returns null for old blocks. Keep it available to the live lane.
  return history && base === 'block' && !configured?.length
    ? urls.filter(url => new URL(url).hostname !== 'bsc.rpc.blxrbdn.com') : urls;
}
function rpcPoolFor(payload) {
  const urls = rpcLaneUrls(payload);
  if (!urls.length) return bscRpcEndpointPool;
  const key = JSON.stringify([rpcRequestPolicy(payload).history, urls]);
  if (!routedRpcPools.has(key)) routedRpcPools.set(key, createRpcEndpointPool(urls,
    { isBackedOff: url => Boolean(currentBackoffState(getDomain(url))) || Boolean(rpcControl.cooldown(url)) }));
  return routedRpcPools.get(key);
}

async function requestBscRpcPayload(payload, timeoutMs, {
  pool = rpcPoolFor(payload),
  inflight = bscRpcInflight,
  fetchFn = fetchWithTimeout,
  parseResponse = response => response.json(),
  dedupeKeySuffix = "json",
  control = rpcControl,
} = {}) {
  const calls = Array.isArray(payload) ? payload : [payload];
  // Code and proxy-slot checks may consume the reserve also used by Flap core
  // checks. Ordinary reads and block backfill must leave that reserve intact.
  const requestOptions = rpcRequestPolicy(payload);
  const dedupeKey = `${requestOptions.history}:${timeoutMs}:${dedupeKeySuffix}:${JSON.stringify(payload)}`;
  const existing = inflight.get(dedupeKey);
  if (existing) return existing;

  const request = (async () => {
    const attempted = new Set();
    let lastErr;
    while (attempted.size < pool.size) {
      const lease = pool.acquire(attempted, {
        pressure: url => control.pressure(url, requestOptions),
        available: url => !control.cooldown(url, requestOptions),
      });
      if (!lease) {
        if (attempted.size === 0) throw createAllRpcBackoffError();
        break;
      }
      const rpcUrl = lease.endpoint.url;
      attempted.add(rpcUrl);
      try {
        const parsed = await control.withEndpoint(rpcUrl, async () => {
        const response = await fetchFn(rpcUrl, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(payload),
        }, timeoutMs);
        if (!response.ok) control.failure(rpcUrl, new Error(`HTTP ${response.status}`), response, requestOptions);
        const parsed = await parseResponse(response, rpcUrl);
        for (const item of Array.isArray(parsed) ? parsed : [parsed]) if (item?.error) {
          const error = new Error(item.error.message || "RPC error");
          control.failure(rpcUrl, error, undefined, requestOptions);
          if (/rate.?limit|compute units|too many requests|usage limit|resource.*not available|method.*not (found|supported)/i.test(error.message)) throw error;
        }
        return parsed;
        }, AbortSignal.timeout(timeoutMs + 2000), requestOptions);
        pool.succeed(lease);
        return parsed;
      } catch (err) {
        control.failure(rpcUrl, err, undefined, requestOptions);
        if (err.rpcBudget || err.rpcCooldown) pool.defer(lease);
        else pool.fail(lease);
        lastErr = err;
      }
    }
    if (lastErr) throw lastErr;
    throw createAllRpcBackoffError();
  })();

  inflight.set(dedupeKey, request);
  try {
    return await request;
  } finally {
    if (inflight.get(dedupeKey) === request) inflight.delete(dedupeKey);
  }
}

// --- 单次 RPC ---
async function bscRpcCall(method, params, requireResult = false) {
  const json = await requestBscRpcPayload({ jsonrpc: "2.0", id: 1, method, params }, 8_000, {
    dedupeKeySuffix: requireResult ? 'creator-proof' : 'json',
    parseResponse: async response => {
      const value = await response.json();
      if (value?.error) throw new Error(`RPC error: ${value.error.message || JSON.stringify(value.error)}`);
      if (!value || !("result" in value)) throw new Error("RPC 返回缺少 result");
      if (requireResult && value.result == null) throw Error("RPC 暂无历史创建证据");
      if (method === "eth_getBlockByNumber" && !value.result?.hash) throw new Error("RPC 尚未提供请求区块");
      return value;
    },
  });
  return json.result;
}

const rpcItemErrorLogState = new Map();
const RPC_ITEM_ERROR_LOG_COOLDOWN_MS = 30 * 60_000;

function formatRpcCallSample(call) {
  const method = call?.method || "未知方法";
  const params = Array.isArray(call?.params) ? call.params.slice(0, 2).join(",") : "";
  return params ? `${method} ${params}` : method;
}

function shouldLogRpcItemError(call, message) {
  const key = `${call?.method || "未知方法"}:${message}`;
  const now = Date.now();
  const state = rpcItemErrorLogState.get(key) || { lastLogAt: 0, suppressed: 0 };
  const shouldLog = !state.lastLogAt || now - state.lastLogAt >= RPC_ITEM_ERROR_LOG_COOLDOWN_MS;
  if (shouldLog) {
    const suppressed = state.suppressed;
    rpcItemErrorLogState.set(key, { lastLogAt: now, suppressed: 0 });
    if (rpcItemErrorLogState.size > 200) {
      const oldest = rpcItemErrorLogState.keys().next().value;
      if (oldest) rpcItemErrorLogState.delete(oldest);
    }
    return { shouldLog: true, suppressed };
  }
  state.suppressed++;
  rpcItemErrorLogState.set(key, state);
  return { shouldLog: false, suppressed: state.suppressed };
}

// --- Batch RPC：一次 HTTP 调用执行多个 RPC ---
async function bscRpcBatch(calls, { strictIdentity = false } = {}) {
  if (calls.length === 0) return [];
  if (calls.length > RPC_BATCH_SIZE) {
    const results = [];
    for (let i = 0; i < calls.length; i += RPC_BATCH_SIZE) {
      if (i && rpcRequestPolicy(calls).history) await new Promise(resolve => setImmediate(resolve));
      results.push(...await bscRpcBatch(calls.slice(i, i + RPC_BATCH_SIZE), { strictIdentity }));
    }
    return results;
  }
  // 单条也走 batch 逻辑，保持统一的错误语义（失败返回 null 而非抛异常）
  if (calls.length === 1 && !strictIdentity) {
    try {
      const result = await bscRpcCall(calls[0].method, calls[0].params);
      return [result];
    } catch (err) {
      if (err?.code === "BSC_RPC_ALL_BACKED_OFF" || err?.rpcBudget || err?.rpcCooldown) throw err;
      const info = shouldLogRpcItemError(calls[0], err.message);
      if (info.shouldLog) {
        const suffix = info.suppressed ? `（已合并 ${info.suppressed} 条同类错误）` : "";
        log(`[RPC] 单次调用 ${formatRpcCallSample(calls[0])} 失败：${err.message}${suffix}`);
      }
      return [null];
    }
  }
  const payload = calls.map((c, i) => ({
    jsonrpc: "2.0",
    id: i + 1,
    method: c.method,
    params: c.params,
  }));

  const results = await requestBscRpcPayload(payload, 15_000, {
    parseResponse: async response => {
      const json = await response.json();
      if (!Array.isArray(json)) {
        throw new Error("Batch RPC 返回非数组: " + JSON.stringify(json).slice(0, 200));
      }
      if (strictIdentity && calls.some((_, i) => {
        const row = json.find(item => Number(item.id) === i + 1);
        return !row || row.error || !row.result || row.result === '0x';
      })) throw Error('Safe 身份同高度批次不完整，切换备用节点');
      return json;
    },
    dedupeKeySuffix: strictIdentity ? "safe-identity" : "batch-json",
  });
  return normalizeBscRpcBatchResults(calls, results);
}

function normalizeBscRpcBatchResults(calls, results) {
  const byId = new Map(results.map(result => [Number(result.id), result]));
  return calls.map((call, index) => {
    const id = index + 1;
    const result = byId.get(id);
    if (!result) throw new Error(`Batch RPC 返回缺少 id=${id}`);
    if (result.error) {
      const message = result.error.message || JSON.stringify(result.error);
      const info = shouldLogRpcItemError(call, message);
      if (info.shouldLog) {
        const suffix = info.suppressed ? `（已合并 ${info.suppressed} 条同类错误）` : "";
        log(`[RPC] 批量第 ${id} 项 ${formatRpcCallSample(call)} 失败：${message}${suffix}`);
      }
      return null;
    }
    return result.result;
  });
}

function encodeUint256(n) {
  return BigInt(n).toString(16).padStart(64, "0");
}
function decodeUint256(hex, offset = 0) {
  const clean = hex.startsWith("0x") ? hex.slice(2) : hex;
  const chunk = clean.slice(offset * 64, offset * 64 + 64);
  if (!chunk || chunk.length === 0) return 0n;
  return BigInt("0x" + chunk);
}
function decodeAddress(hex, offset = 0) {
  const clean = hex.startsWith("0x") ? hex.slice(2) : hex;
  return "0x" + clean.slice(offset * 64 + 24, offset * 64 + 64);
}
function decodeUintArray(hex) {
  if (!hex || hex === "0x") return [];
  const clean = hex.startsWith("0x") ? hex.slice(2) : hex;
  if (clean.length < 128) return [];
  const offset = Number(BigInt("0x" + clean.slice(0, 64)));
  const lengthStart = offset * 2;
  if (clean.length < lengthStart + 64) return [];
  const length = Number(BigInt("0x" + clean.slice(lengthStart, lengthStart + 64)));
  const values = [];
  for (let i = 0; i < length; i++) {
    const start = lengthStart + 64 + i * 64;
    const chunk = clean.slice(start, start + 64);
    if (chunk.length === 64) values.push(BigInt("0x" + chunk).toString());
  }
  return values;
}

const SEL = {
  nftCount:       "0x0af2c6ca",
  nftAt:          "0x496c3079",
  isAgent:        "0x1ffbb064",
  getTokenInfo:   "0x1f69565f",
  _tokenInfos:    "0xe684626b",
  _tokenInfoEx1s: "0x9f266331",
  templates:      "0xbc525652",
};

/* ══════════════════════════════════════════
   模块 1：底池配置监控
   ══════════════════════════════════════════ */

async function fetchPoolConfig() {
  const res = await fetchSafe(`${CONFIG.apiBase}/v1/public/config`, {
    headers: apiRequestHeaders(),
  }, 15_000);
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const json = await res.json();
  if (json?.code !== 0 && json?.code !== "0") {
    throw new Error(`API code=${json?.code}：${json?.message || json?.msg}`);
  }
  if (!Array.isArray(json.data)) throw new Error("底池配置响应缺少列表");
  return json.data;
}

function buildPoolMap(list) {
  const map = new Map();
  if (!Array.isArray(list)) return map;
  for (const item of list) {
    if (item?.networkCode === CONFIG.networkCode) {
      // 优先用 symbolAddress 做 key；仅在无 address 时 fallback 到 symbol
      const addr = (item.symbolAddress || "").toLowerCase();
      const key = addr || (item.symbol || "").toLowerCase();
      if (key) map.set(key, item);
    }
  }
  return map;
}

const WATCH_FIELDS = [
  "symbol", "nativeSymbol", "status", "deployCost", "buyFee", "sellFee",
  "b0Amount", "totalBAmount", "totalAmount", "saleRate", "reservedNumber",
  "tradeLevel", "minTradeFee",
];

const POOL_PUBLISH_GUARD_MS = 30_000;
const REMOVED_POOLS_TTL = 600_000;

function observeStableValue(previous, value, now, maxGapMs) {
  if (!previous || previous.value !== value || now < previous.lastAt || now - previous.lastAt > maxGapMs) {
    return { value, since: now, lastAt: now, samples: 1 };
  }
  return now === previous.lastAt ? previous : { ...previous, lastAt: now, samples: previous.samples + 1 };
}

function stableValueConfirmed(sample) {
  return sample.samples >= 3 && sample.lastAt - sample.since >= 10_000;
}

function comparePublishedPoolStatus(guards, key, oldStatus, status, now) {
  const guard = guards[key];
  if (guard && (now < guard.until || guard.rollback)) {
    if (status === "INIT") {
      guard.rollback = observeStableValue(guard.rollback, status, now, Math.max(5_000, CONFIG.intervals.pool * 3));
      if (!stableValueConfirmed(guard.rollback)) return ["PUBLISH", "PUBLISH"];
    }
    // An observed return to PUBLISH cancels the candidate without a second card.
    if (status === "PUBLISH" && guard.rollback) {
      log(`[底池] ${key.slice(5)} 上线状态短暂回摆已静默，持续 ${now - guard.rollback.since}ms`);
    }
    if (status === "PUBLISH" && now < guard.until) delete guard.rollback;
    else delete guards[key];
    return ["PUBLISH", status];
  }
  if (status === "PUBLISH" && oldStatus !== "PUBLISH") guards[key] = { until: now + POOL_PUBLISH_GUARD_MS };
  else if (guard) delete guards[key];
  return [oldStatus, status];
}

function diffPoolConfigs(oldList, newList, { state, now = Date.now() } = {}) {
  const oldMap = buildPoolMap(oldList);
  const newMap = buildPoolMap(newList);
  const additions = [], parameters = [], removals = [];
  const guards = state ? (state._poolPublishGuards ||= {}) : null;
  const pendingRemovals = state ? (state._pendingPoolRemovals ||= {}) : null;

  for (const [key, item] of newMap) {
    const guardKey = `pool:${key}`;
    const oldItem = oldMap.get(key);
    const cached = !oldItem && pendingRemovals && Object.hasOwn(pendingRemovals, key) ? pendingRemovals[key] : null;
    const returned = cached && now <= cached.expireAt;
    const previous = returned ? cached.data : oldItem;
    const symbol = item.symbol || item.nativeSymbol || key, address = item.symbolAddress || "";
    if (returned) {
      delete pendingRemovals[key];
      if (cached.publishUntil > now) guards[guardKey] = { until: cached.publishUntil };
    }
    const oldStatus = returned && cached.publishUntil ? "PUBLISH" : previous?.status;
    const [before, after] = guards ? comparePublishedPoolStatus(guards, guardKey, oldStatus, item.status, now) : [oldStatus, item.status];
    if (!previous) {
      additions.push({ type: "新增底池", symbol, address, status: item.status || "", details: item });
      continue;
    }
    const fc = [];
    for (const f of WATCH_FIELDS) {
      // Keep the existing comparisons for a pool recovered from the removal cache.
      if (f === "totalBAmount" && !returned) continue;
      const ov = JSON.stringify((f === "status" ? before : previous[f]) ?? "");
      const nv = JSON.stringify((f === "status" ? after : item[f]) ?? "");
      if (ov !== nv) fc.push(`${f}: ${ov} → ${nv}`);
    }
    if (fc.length) parameters.push({ type: "参数变更", symbol, address, fieldChanges: fc });
    if (returned) log(`[底池] ${symbol} 短暂缺失后恢复，${fc.length ? "检测到参数变更" : "无需推送"}`);
  }
  let deferred = 0;
  for (const [key, item] of oldMap) {
    if (newMap.has(key)) continue;
    if (!pendingRemovals) {
      removals.push({ type: "移除底池", symbol: item.symbol || item.nativeSymbol || key, address: item.symbolAddress || "", details: item });
      continue;
    }
    const guardKey = `pool:${key}`;
    const publishUntil = guards[guardKey]?.until;
    // Disappearance interrupts rollback confirmation. Preserve the reported
    // PUBLISH baseline for a reappearance from the existing removal cache.
    const cached = { data: item, expireAt: now + REMOVED_POOLS_TTL, ...(publishUntil ? { publishUntil } : {}) };
    Object.defineProperty(pendingRemovals, key, { value: cached, enumerable: true, configurable: true, writable: true });
    delete guards[guardKey];
    deferred++;
  }
  if (deferred) {
    log(`[底池] ${deferred} 个移除事件已缓存，等待确认`);
  }
  return [...additions, ...removals, ...parameters];
}

// 底池字段的中文语义注释，帮助 AI 和人类理解参数含义
const POOL_FIELD_LABELS = {
  symbol:         "交易对符号",
  nativeSymbol:   "原生代币符号",
  status:         "上线状态（PUBLISH=已上线）",
  deployCost:     "部署费用",
  buyFee:         "买入手续费率",
  sellFee:        "卖出手续费率",
  b0Amount:       "初始底池金额",
  totalBAmount:   "目标募集总量（满池阈值）",
  totalAmount:    "代币总供应量",
  saleRate:       "公售比例",
  reservedNumber: "团队预留数量",
  tradeLevel:     "交易等级/层级",
  minTradeFee:    "最小交易手续费",
  networkCode:    "所在链",
  symbolAddress:  "代币合约地址",
};

function annotateField(fieldName) {
  return POOL_FIELD_LABELS[fieldName] || "";
}

function escapeCardText(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

function diffSnippet(value, max = 180) {
  return escapeCardText(frontendDisplaySnippet(String(value ?? ""), max));
}

function colorText(value, color, max = 180) {
  return `<font color="${color}">${diffSnippet(value, max)}</font>`;
}

function addedText(value, max = 180) {
  return colorText(value, "green", max);
}

function removedText(value, max = 180) {
  return colorText(value, "red", max);
}

function changedText(value, max = 180) {
  return colorText(value, "orange", max);
}

function formatAddedLine(label, value = "", max = 180) {
  const suffix = value === "" || value === undefined || value === null ? "" : `: ${addedText(value, max)}`;
  return `- ${addedText(label, 120)}${suffix}`;
}

function formatRemovedLine(label, value = "", max = 180) {
  const suffix = value === "" || value === undefined || value === null ? "" : `: ${removedText(value, max)}`;
  return `- ${removedText(label, 120)}${suffix}`;
}

function formatValueChangeLine(label, oldValue, newValue, max = 180) {
  return `- ${diffSnippet(label, 120)}：${removedText(oldValue, max)} → ${addedText(newValue, max)}`;
}

function isEvmAddress(value) {
  return /^0x[a-fA-F0-9]{40}$/.test(String(value || ""));
}

function formatLinkedLine(label, markdownLink) {
  return `- ${diffSnippet(label, 120)}：${markdownLink}`;
}

function formatLinkedAddedLine(label, markdownLink) {
  return `- ${addedText(label, 120)}：${markdownLink}`;
}

function formatLinkedRemovedLine(label, markdownLink) {
  return `- ${removedText(label, 120)}：${markdownLink}`;
}

function shortAddress(value) {
  const text = String(value || "");
  return text;
}

function cardLink(label, url) {
  return `[${diffSnippet(label)}](${url})`;
}

function bscAddressLink(address, label = "") {
  return cardLink(label || shortAddress(address), `https://bscscan.com/address/${address}`);
}

function formatAddressLine(label, address) {
  return isEvmAddress(address)
    ? formatLinkedLine(label, bscAddressLink(address))
    : `- ${diffSnippet(label, 120)}：${diffSnippet(address)}`;
}

function formatAddressChangeLine(label, oldAddress, newAddress) {
  if (isEvmAddress(oldAddress) && isEvmAddress(newAddress)) {
    return `- ${diffSnippet(label, 120)}：${removedText(shortAddress(oldAddress))} → ${addedText(shortAddress(newAddress))}（${bscAddressLink(oldAddress, "旧地址")} / ${bscAddressLink(newAddress, "新地址")}）`;
  }
  return formatValueChangeLine(label, oldAddress, newAddress);
}

function addressWithMeta(address, meta = "") {
  const link = isEvmAddress(address) ? bscAddressLink(address) : diffSnippet(address);
  return meta ? `${link} ${diffSnippet(meta, 80)}` : link;
}

function bscTxLink(txHash, label = "查看交易") {
  return cardLink(`${label} ${txHash}`.trim(), `https://bscscan.com/tx/${txHash}`);
}

function bscBlockLink(blockNumber, label = "") {
  return cardLink(label || `区块 ${blockNumber}`, `https://bscscan.com/block/${blockNumber}`);
}

function pageLink(url, label = "") {
  return cardLink(label || url, url);
}

function formatPoolChanges(changes) {
  const lines = [];
  for (const c of changes) {
    if (c.type === "新增底池") {
      const asset = isEvmAddress(c.address) ? bscAddressLink(c.address, c.symbol) : diffSnippet(c.symbol);
      lines.push(`## ${asset}`, cardStatus('added', `新增底池 / 状态 ${diffSnippet(c.status || '未知')}`));
      lines.push(/^0x[a-fA-F0-9]{40}$/.test(String(c.address || ""))
        ? `地址：${diffSnippet(c.address)}`
        : formatAddedLine("地址", c.address));
      // 输出所有 WATCH_FIELDS 中有值的字段，附带中文注释
      const d = c.details || {};
      for (const f of WATCH_FIELDS) {
        if (f === "symbol" || f === "status") continue; // 已在上面输出
        const val = d[f];
        if (val === undefined || val === null || val === "") continue;
        const label = annotateField(f);
        lines.push(`${formatAddedLine(f, val)}${label ? `  ← ${diffSnippet(label)}` : ""}`);
      }
      // 输出 WATCH_FIELDS 之外的额外字段（如未来 API 新增的字段）
      const watchSet = new Set(WATCH_FIELDS);
      const extraFields = Object.entries(d).filter(([k]) =>
        !watchSet.has(k) && k !== "symbolAddress" && k !== "networkCode"
        && typeof d[k] !== "object"
      );
      for (const [k, v] of extraFields) {
        if (v === undefined || v === null || v === "") continue;
        lines.push(formatAddedLine(k, v));
      }
      lines.push("---");
    } else if (c.type === "移除底池") {
      const asset = isEvmAddress(c.address) ? bscAddressLink(c.address, c.symbol) : diffSnippet(c.symbol);
      lines.push(`## ${asset}`, cardStatus('removed', '移除底池'));
      lines.push(/^0x[a-fA-F0-9]{40}$/.test(String(c.address || ""))
        ? `地址：${diffSnippet(c.address)}`
        : formatRemovedLine("地址", c.address));
      if (c.details) {
        for (const f of ["buyFee", "sellFee", "b0Amount", "totalBAmount", "status"]) {
          if (c.details[f] !== undefined) lines.push(`${formatRemovedLine(f, c.details[f])}${annotateField(f) ? `  ← ${diffSnippet(annotateField(f))}` : ""}`);
        }
      }
      lines.push("---");
    } else if (c.type === "参数变更") {
      lines.push(`## ${diffSnippet(c.symbol)}`, cardStatus('changed', '参数变更'));
      for (const fc of c.fieldChanges) {
        // fc 格式: "buyFee: "0.01" → "0.02""
        const fieldName = fc.split(":")[0].trim();
        const label = annotateField(fieldName);
        const parsed = fc.match(/^([^:]+):\s*(.*?)\s*→\s*(.*)$/);
        if (parsed) {
          lines.push(`${formatValueChangeLine(parsed[1].trim(), parsed[2], parsed[3])}${label ? `  ← ${diffSnippet(label)}` : ""}`);
        } else {
          lines.push(`- ${changedText(fc)}`);
        }
      }
      lines.push("---");
    }
  }
  return lines.join("\n");
}

function printPoolList(list) {
  const map = buildPoolMap(list);
  log(`── 当前 BSC 底池（共 ${map.size} 个）──`);
  let i = 1;
  for (const [, item] of map) {
    const status = item.status === "PUBLISH" ? "✓" : item.status || "?";
    console.log(`  ${String(i++).padStart(2)}. ${(item.symbol || "?").padEnd(8)} [${status}]  底池余额=${item.b0Amount || "-"}  总量=${item.totalBAmount || "-"}  手续费=${item.buyFee || "-"}/${item.sellFee || "-"}  地址=${(item.symbolAddress || "").slice(0, 10)}...`);
  }
  log(`────────────────────────`);
}

/* ══════════════════════════════════════════
   模块 2：前端代码监控（并行抓取）
   ══════════════════════════════════════════ */

function urlToKey(url) {
  return url.replace(/[^a-zA-Z0-9]/g, "_");
}

function urlLabel(url) {
  try {
    const u = new URL(url);
    const path = u.pathname === "/" ? "首页" : u.pathname;
    return u.search ? path + u.search : path;
  } catch { return url; }
}

function canonicalFrontendUrl(url) {
  try {
    const u = new URL(url, CONFIG.siteUrl);
    if (!["http:", "https:"].includes(u.protocol)) return "";
    if (u.protocol === "http:" && u.port === "80") u.port = "";
    if (u.protocol === "https:" && u.port === "443") u.port = "";
    u.hash = "";
    if (u.pathname !== "/" && u.pathname.endsWith("/")) u.pathname = u.pathname.replace(/\/+$/, "");
    const params = [...u.searchParams.entries()]
      .filter(([key]) => !/^utm_/i.test(key) && !["fbclid", "gclid", "_t", "_ts", "timestamp", "cacheBust"].includes(key))
      .sort(([ak, av], [bk, bv]) => ak === bk ? av.localeCompare(bv) : ak.localeCompare(bk));
    const search = params.length
      ? "?" + params.map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`).join("&")
      : "";
    return u.origin + (u.pathname === "/" ? "" : u.pathname) + search;
  } catch {
    return url;
  }
}

function getFrontendMonitorUrls() {
  const configured = CONFIG.monitorUrls
    .map(canonicalFrontendUrl)
    .filter(isConfiguredFrontendUrl);
  const configuredSet = new Set(configured);
  const discovered = Object.values(snapshot?.frontendPages || {})
    .map(page => page?.originalUrl)
    .filter(Boolean)
    .map(canonicalFrontendUrl)
    .filter(url => !configuredSet.has(url))
    .filter(isDiscoverableFrontendUrl);
  const approved = Object.entries(snapshot?._frontendRouteApprovals || {})
    .filter(([, item]) => item?.status === "approved")
    .map(([url, item]) => canonicalFrontendUrl(item.url || url))
    .filter(url => !configuredSet.has(url))
    .filter(isDiscoverableFrontendUrl);
  return [...new Set([...configured, ...approved, ...discovered])].filter(url => getFrontendRouteDecision(url) !== "ignored");
}

function getFrontendRouteDecision(url) {
  const canonical = canonicalFrontendUrl(url);
  if (!canonical) return "unknown";
  if (snapshot?._frontendRouteApprovals?.[canonical]?.status === "approved") return "approved";
  if (snapshot?._frontendIgnoredRoutes?.[canonical]?.status === "ignored") return "ignored";
  if (snapshot?._frontendPendingRoutes?.[canonical]?.status === "pending") return "pending";
  return "new";
}

function shouldSkipDiscoveredFrontendUrl(url) {
  const decision = getFrontendRouteDecision(url);
  return decision === "approved" || decision === "ignored" || decision === "pending";
}

function isConfiguredFrontendUrl(url) {
  const canonical = canonicalFrontendUrl(url);
  if (!canonical || retiredAdvanced.test(canonical) || REMOVED_FRONTEND_URLS.has(canonical)) return false;
  try {
    const u = new URL(canonical);
    if (u.origin !== CONFIG.siteUrl) return false;
    const route = normalizeRouteString(canonical).split("?")[0].replace(/\/+$/, "") || "/";
    if (isApiOrEndpointRoute(route)) return false;
    if (route.startsWith("/_next/") || route.startsWith("/static/")) return false;
    return true;
  } catch {
    return false;
  }
}

function isDiscoverableFrontendUrl(url) {
  const canonical = canonicalFrontendUrl(url);
  if (!isConfiguredFrontendUrl(canonical)) return false;
  const route = normalizeRouteString(canonical).split("?")[0].replace(/\/+$/, "") || "/";
  if (isInfrastructureRoute(route)) return false;
  if (!isTrackableRouteString(route)) return false;
  if (isApiOrEndpointRoute(route)) return false;
  if (isUnsupportedLocalePrefixedRoute(route)) return false;
  if (CONFIG.frontendDiscovery.excludeRoutes.some(re => re.test(route))) return false;
  return true;
}

function normalizeRouteString(raw) {
  if (typeof raw !== "string") return "";
  const s = raw.trim();
  if (!s || s.includes("${") || s.includes("[object")) return "";
  try {
    if (/^https?:\/\//i.test(s)) {
      const u = new URL(s);
      if (u.origin !== CONFIG.siteUrl) return "";
      return u.pathname + u.search;
    }
  } catch {
    return "";
  }
  return s.split("#")[0];
}

function isTrackableRouteString(route) {
  if (!route || route[0] !== "/" || isInfrastructureRoute(route)) return false;
  if (route === "/") return false;
  if (route.startsWith("//")) return false;
  if (isPlaceholderFrontendRoute(route)) return false;
  if (route.startsWith("/_next/") || route.startsWith("/static/")) return false;
  if (/\.(js|css|png|svg|ico|jpg|jpeg|gif|webp|woff2?|ttf|eot|map)$/i.test(route.split("?")[0])) return false;
  if (isLocaleRootRoute(route)) return false;
  if (isDynamicFrontendRoute(route)) return false;
  if (/^\/docs(?:\/|$)/i.test(route) || /^\/a\/i$/i.test(route) || /^\/v\d+\/resolve-ens$/i.test(route)) return false;
  return true;
}

function isApiOrEndpointRoute(route) {
  return /^\/(?:api|meme-api|mapi|v\d+|blog\/v\d+)\//i.test(route);
}

function isLocaleRootRoute(route) {
  return /^\/[a-z]{2}(?:-[a-z]{2})?$/i.test((route || "").split("?")[0].replace(/\/+$/, ""));
}

function isPlaceholderFrontendRoute(route) {
  const path = normalizeRouteString(route).split("?")[0].replace(/\/+$/, "");
  return /\/(?:null|undefined)(?:\/|$)/i.test(path);
}

function isUnsupportedLocalePrefixedRoute(route) {
  const path = (route || "").split("?")[0];
  return /^\/[a-z]{2}(?:-[a-z]{2})?(?:\/|$)/i.test(path) && !/^\/(?:en|zh-TW)(?:\/|$)/i.test(path);
}

function isDynamicFrontendRoute(route) {
  const path = normalizeRouteString(route).split("?")[0].replace(/\/+$/, "");
  return /^\/(?:[a-z]{2}(?:-[a-z]{2})?\/)?token\/0x[a-f0-9]{40}$/i.test(path)
    || /^\/(?:[a-z]{2}(?:-[a-z]{2})?\/)?token\/undefined$/i.test(path)
    || /^\/(?:[a-z]{2}(?:-[a-z]{2})?\/)?contract\/\d+$/i.test(path)
    || /^\/(?:[a-z]{2}(?:-[a-z]{2})?\/)?competition\/[^/?#]+$/i.test(path);
}

function routeToFrontendUrl(route) {
  if (!CONFIG.frontendDiscovery.enabled) return null;
  const normalized = normalizeRouteString(route).split("?")[0].replace(/\/+$/, "") || "/";
  if (!isTrackableRouteString(normalized)) return null;
  if (isApiOrEndpointRoute(normalized)) return null;
  if (isUnsupportedLocalePrefixedRoute(normalized)) return null;
  if (CONFIG.frontendDiscovery.excludeRoutes.some(re => re.test(normalized))) return null;
  let candidate;
  if (/^\/(?:en|zh-TW)(?:\/|$)/i.test(normalized)) {
    candidate = canonicalFrontendUrl(CONFIG.siteUrl + normalized);
  } else {
    candidate = canonicalFrontendUrl(`${CONFIG.siteUrl}/${CONFIG.frontendDiscovery.locale}${normalized}`);
  }
  return isDiscoverableFrontendUrl(candidate) ? candidate : null;
}

function isSuppressedDiscoveredFrontendUrl(url) {
  const canonical = canonicalFrontendUrl(url);
  const state = snapshot?._frontendDiscoveredHistory?.[canonical];
  if (!state?.failedDiscoveryAt) return false;
  const cooldownMs = readPositiveIntEnv("FOURMEME_FRONTEND_DISCOVERY_FAIL_COOLDOWN_MINUTES", 360) * 60_000;
  return Date.now() - state.failedDiscoveryAt < cooldownMs;
}

function recordFailedDiscoveredFrontendUrls(failedUrls = [], failedDetails = []) {
  if (!failedUrls.length) return false;
  if (!snapshot) snapshot = {};
  if (!snapshot._frontendDiscoveredHistory) snapshot._frontendDiscoveredHistory = {};
  const detailByUrl = new Map(
    (failedDetails || [])
      .filter(item => item?.url)
      .map(item => [canonicalFrontendUrl(item.url), item])
  );
  const now = Date.now();
  let changed = false;
  for (const url of failedUrls) {
    const canonical = canonicalFrontendUrl(url);
    if (!canonical) continue;
    const prev = snapshot._frontendDiscoveredHistory[canonical] || {};
    const detail = detailByUrl.get(canonical) || {};
    snapshot._frontendDiscoveredHistory[canonical] = {
      ...prev,
      failedDiscoveryAt: now,
      failedDiscoveryCount: (prev.failedDiscoveryCount || 0) + 1,
      lastFailureReason: detail.reason || prev.lastFailureReason || "error",
      lastFailureMessage: detail.message || prev.lastFailureMessage || "",
      lastFailureStatus: detail.status || detail.statusCode || prev.lastFailureStatus || "",
    };
    changed = true;
  }
  return changed;
}

function discoverFrontendUrlsFromPages(pages, knownUrls = []) {
  const known = new Set(knownUrls.map(canonicalFrontendUrl));
  const discovered = [];
  for (const page of Object.values(pages || {})) {
    for (const route of page.routes || []) {
      const url = routeToFrontendUrl(route);
      if (!url || known.has(url)) continue;
      if (shouldSkipDiscoveredFrontendUrl(url)) {
        known.add(url);
        continue;
      }
      if (isSuppressedDiscoveredFrontendUrl(url)) {
        known.add(url);
        continue;
      }
      known.add(url);
      discovered.push(url);
      if (discovered.length >= CONFIG.frontendDiscovery.maxDiscoveredPages) return discovered;
    }
  }
  return discovered;
}

function extractTextContent(html, ranking = false, parsed = null) {
  const raw = String(html || "");
  const fallback = () => stripHtmlTagsPreservingQuotedGt(raw
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, " ")
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, " ")
    .replace(/<!\[CDATA\[[\s\S]*?\]\]>/g, " "))
    .replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"').replace(/&#x27;/g, "'").replace(/&#39;/g, "'")
    .replace(/&nbsp;/g, " ").replace(/\s+/g, " ").trim();
  try {
    const { document } = parsed || parseHTML(raw);
    for (const node of document.querySelectorAll("script,style,noscript,template,svg,canvas")) {
      node.remove();
    }
    if (ranking) {
      // Next streams both mobile and desktop ranking panels outside <main>.
      // Drop only market rows with a token overlay; retain controls and copy.
      for (const a of document.querySelectorAll('a[href*="/token/"]')) {
        if (/\/token\/0x[a-f\d]{40}(?:[/?#]|$)/i.test(a.getAttribute('href'))
          && a.matches('.absolute.inset-0') && a.parentElement?.matches('.group.relative')) a.parentElement.remove();
      }
    }
    const root = document.body || document.documentElement || document;
    const texts = [];
    const visit = (node) => {
      if (!node) return;
      if (node.nodeType === 3) {
        const text = String(node.nodeValue || "").replace(/\s+/g, " ").trim();
        if (text) texts.push(text);
        return;
      }
      for (const child of node.childNodes || []) visit(child);
    };
    visit(root);
    const content = texts.join(" ").replace(/\s+/g, " ").trim();
    return content || fallback();
  } catch {
    return fallback();
  }
}

function stripHtmlTagsPreservingQuotedGt(input) {
  const text = String(input || "");
  let out = "";
  let inTag = false;
  let quote = "";
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inTag) {
      if (quote) {
        if (ch === quote) quote = "";
        continue;
      }
      if (ch === '"' || ch === "'") {
        quote = ch;
        continue;
      }
      if (ch === ">") {
        inTag = false;
        out += " ";
      }
      continue;
    }
    if (ch === "<") {
      inTag = true;
      quote = "";
      out += " ";
      continue;
    }
    out += ch;
  }
  return out;
}

function extractHrefRoutesFromHtml(html, parsed = null) {
  const routes = [];
  const raw = String(html || "");
  const maxLinks = readPositiveIntEnv("FOURMEME_FRONTEND_MAX_HREFS", 500);
  try {
    const { document } = parsed || parseHTML(raw);
    for (const a of document.querySelectorAll("a[href]")) {
      if (routes.length >= maxLinks) break;
      const href = a.getAttribute("href");
      if (href) routes.push(href);
    }
    return routes;
  } catch {
    const hrefRe = /<a\b[^>]*\bhref=["']([^"']+)["']/gi;
    let m;
    while ((m = hrefRe.exec(raw)) !== null && routes.length < maxLinks) routes.push(m[1]);
    return routes;
  }
}

/* ── 构建噪音过滤（移植自 flap-monitor） ── */
const NOISE_PATTERNS = [
  /^dpl_[A-Za-z0-9]+$/,                        // Vercel 部署 ID
  /^[a-f0-9]{16,}$/i,                          // 纯 hex hash
  /^\),\w+=Symbol\./,                           // React 内部符号
  /^\.prototype\.\w+=function/,                 // prototype 方法赋值
  /^[)}],\w\.prototype=/,                       // prototype 赋值
  /^\+[a-z]\.key\)\.replace\(/,                 // React key 处理
  /^\+[a-z]\.key\),[a-z]\)/,                    // React key 处理
  /^[)}][a-z]\?[a-z]\.enqueue\(/,              // React enqueue 调用
  /enqueueForceUpdate/,                         // React updater
  /\.Component=[a-z],.*\.Fragment=/,            // React exports
  /^&dpl=dpl_/,                                 // 内联部署 ID 参数
  /^\)',[A-Z$]=\w+\?\{backgroundSize/,         // Next/Image 样式
  /^\)\)&&\(\w+=!0,\w+=!1\)/,                  // 布尔赋值链
  /^;let \w+=\w+\(\w+\),\w+=Object\.assign/,   // Object.assign 模式
  /^;let \w+=\w+\.loader\|\|/,                  // loader fallback
  /getImageBlurSvg/,                            // Next/Image blur 处理
  /blurWidth.*blurHeight.*blurData/,            // Next/Image blur 参数
  /^[+),]src:\w+\(\{config:\w+,src:\w+/,       // Next/Image src 构造
  /^__turbopack_/,                              // Turbopack 内部标识
  /^webpack[/\\]/,                              // Webpack 内部路径
  /^\(self\.__next_f=/,                         // Next.js flight 数据
];

function isNoiseString(s) {
  return NOISE_PATTERNS.some(p => p.test(s));
}

function isMinifierValue(val) {
  const s = String(val || "").trim();
  if (!s) return true;
  if (/^[a-zA-Z_$]$/.test(s)) return true;
  if (/^[a-zA-Z_$]{2}$/.test(s)) return true;
  if (/^[a-zA-Z_$]\.[\w$]{1,16}$/.test(s)) return true;
  if (/^[a-zA-Z_$][\w$]?\?\.[\w$]+$/.test(s)) return true;
  if (/^(void\s+0|null|undefined)$/.test(s)) return true;
  return false;
}

function isConcreteConfigValue(val) {
  const s = String(val || "").trim();
  if (!s || isMinifierValue(s)) return false;
  if (/[{}]/.test(s)) {
    const hasConcreteObjectValue = /:\s*(?:["']|0x[a-fA-F0-9]{40}\b|-?\d+(?:\.\d+)?\b|true\b|false\b|![01]\b)/.test(s);
    if (!hasConcreteObjectValue) return false;
    return /(fee|tax|burn|liquidity|recipient|holder|founder|vault|dividend|staking|router|manager|address|rate|amount)/i.test(s)
      && !/[`$]/.test(s);
  }
  return /^["'][^"']{2,}["']$/.test(s)
    || /^0x[a-fA-F0-9]{40}$/.test(s)
    || /^-?\d+(?:\.\d+)?$/.test(s)
    || /^(true|false|![01]|[01])$/.test(s)
    || /^[A-Z_]{3,32}$/.test(s);
}

function isReadableFrontendSignalString(value) {
  const s = String(value || "").replace(/\\x([0-9a-fA-F]{2})/g, (_, h) => String.fromCharCode(parseInt(h, 16))).trim();
  if (s.length > 240) return false;
  if (/[\u4e00-\u9fff]/.test(s) && s.length <= 2) return true;
  if (/^(AI|OK|ON|OFF|APY|APR|TVL|KYC)$/i.test(s)) return true;
  if (/^(Tax|Fee|Buy|Sell|Swap|Burn|Claim|Create|Launch|Token|Agent|Vault|Pool|User|Team|Status)$/i.test(s)) return true;
  if (s.length < 3) return false;
  if (isNoiseString(s)) return false;
  if (/^static\/chunks\//i.test(s) || /\/_next\/static\//i.test(s) || /\.(?:js|css|map|png|svg|webp|woff2?)$/i.test(s)) return false;
  if (/webpack|turbopack|__next_f|loadableGenerated|prototype|constructor|children:|className:|onClick|function|=>/.test(s)) return false;
  if (/^[\w$.[\]{}(),:;'"`+\-*/%!<>=?\\|&\s]+$/.test(s) && !/[A-Za-z]{3,}\s+[A-Za-z]{2,}/.test(s) && !/[\u4e00-\u9fff]/.test(s)) return false;
  const punct = (s.match(/[{}()[\];,:`=<>|\\]/g) || []).length;
  if (punct / Math.max(s.length, 1) > 0.22 && !/[\u4e00-\u9fff]/.test(s)) return false;
  return /[\u4e00-\u9fff]/.test(s) || /[A-Za-z][A-Za-z\s'’&/.-]{2,}/.test(s);
}

function frontendDisplaySnippet(value, max = 120) {
  return String(value || "").replace(/\s+/g, " ").trim();
}

/* ── 配置参数结构化提取（移植自 flap-monitor，按 four.meme 业务调整） ── */
const CONFIG_BUSINESS_KEYS = new Set([
  // 费率 / 底池
  "enabled", "fee", "feeRate", "feeBps", "buyFee", "sellFee", "tradeFee", "commission",
  "tax", "enableTax", "taxEnabled", "taxFee", "taxFeeSell", "feeBurn", "buyTax", "sellTax",
  "b0Amount", "totalBAmount", "totalAmount", "minAmount", "maxAmount",
  // 代币创建
  "quickAmounts", "usePermit", "constraints", "showInCAStore",
  // 功能开关
  "supportSubscription", "supportSub", "status", "symbol",
  // 网络 / 合约
  "networkCode", "chainId", "rpcUrl", "contractAddress",
  // Agentic / 代理
  "agentNft", "agentIdentifier",
  // Vault / Dividend
  "Vault", "vault", "Dividend", "dividendBps", "minDividendBps", "maxDividendBps",
  "Staking", "staking", "Lista", "lista",
  // 路由
  "descriptionI18nKey", "nameI18nKey",
]);

const CONFIG_NOISE_KEYS = /^([a-z]|[A-Z]{1,2}|prototype|constructor|Component|Fragment|Profiler|StrictMode|children|className|ref|displayName|props|isPureReactComponent|enqueue\w+|default|mounted|isMounted)$/;

// Compare all concrete values of each field, including fields added or
// removed in isolation. Do not pair unrelated minified snippets by position.
function extractConfigDiffs(removedStrings, addedStrings) {
  const collect = strings => {
    const fields = new Map();
    for (const str of strings) {
      for (const [, key, value] of str.matchAll(/["']?(\w+)["']?\s*:\s*(\{[^{}]+\}|![01]|"[^"]*"|'[^']*'|-?[\w.]+)/g)) {
        if (!CONFIG_BUSINESS_KEYS.has(key) || CONFIG_NOISE_KEYS.test(key) || !isConcreteConfigValue(value)) continue;
        if (!fields.has(key)) fields.set(key, new Set());
        fields.get(key).add(value);
      }
    }
    return fields;
  };
  const before = collect(removedStrings), after = collect(addedStrings), changes = [];
  for (const field of new Set([...before.keys(), ...after.keys()])) {
    const removed = [...(before.get(field) || [])].filter(v => !after.get(field)?.has(v));
    const added = [...(after.get(field) || [])].filter(v => !before.get(field)?.has(v));
    if (removed.length === 1 && added.length === 1) {
      changes.push({ field, oldVal: removed[0], newVal: added[0] });
    } else {
      for (const oldVal of removed) changes.push({ field, oldVal, newVal: "(移除)" });
      for (const newVal of added) changes.push({ field, oldVal: "(新增)", newVal });
    }
  }
  return changes;
}

const CRITICAL_FRONTEND_STRING_PATTERNS = [
  /\bEnable\s+Tax\b/i,
  /\bToken\s+Tax(?:es)?\b/i,
  /\bTax\b/i,
  /\btax(?:Fee|FeeSell|Enabled)?\b/i,
  /\benableTax\b/i,
  /\b(?:buyFee|sellFee|feeRate|feeBps|tradeFee|commission|feeBurn)\b/i,
  /\bCreate\s+Token\b/i,
  /\bLaunch\s+Token\b/i,
  /create-token/i,
];

function isCriticalFrontendString(s) {
  return CRITICAL_FRONTEND_STRING_PATTERNS.some(re => re.test(String(s || "")));
}

function prioritizeFrontendStrings(strings, limit = 240) {
  const unique = [...new Set(strings || [])];
  const readable = [], rest = [];
  for (const s of unique) {
    (isCriticalFrontendString(s) || isAssetCopy(s) || /\b\w+["']?\s*:/.test(s) && extractConfigDiffs([], [s]).length
      ? readable : rest).push(s);
  }
  return [...readable.sort(), ...rest.sort().slice(0, Math.max(0, limit - readable.length))];
}

/**
 * 从 JS/CSS 文件内容中提取有意义的字符串（用于内容级 diff）
 * - JS: 保留短标签、业务配置与可读文案
 * - CSS: 提取自定义属性名 + 长选择器
 */
function extractStrings(content, ext) {
  const strings = new Set();
  if (ext === "js") {
    const re = /(?:"((?:[^"\\]|\\.){2,})")|(?:'((?:[^'\\]|\\.){2,})')/g;
    let m;
    while ((m = re.exec(content)) !== null) {
      const s = (m[1] || m[2] || "").replace(/\\u([\da-f]{4})|\\x([\da-f]{2})/gi, (_, u, x) => String.fromCharCode(parseInt(u || x, 16))).trim();
      if (!s) continue;
      // 过滤纯 hex hash、纯数字、base64-like、sourcemap、webpack 内部路径
      if (/^[a-f0-9]{20,}$/i.test(s)) continue;
      if (/^[\d.eE+\-\s,]+$/.test(s)) continue;
      if (/^data:/.test(s)) continue;
      if (/\.map$/.test(s)) continue;
      if (/^webpack/.test(s)) continue;
      if (s.length < 6 && !isAssetCopy(s) && !isCriticalFrontendString(s)) continue;
      strings.add(s);
    }
    // Concrete inline literals are otherwise lost by the quoted-string scanner.
    for (const [, key, value] of content.matchAll(/(?:^|[,{])\s*["']?(\w+)["']?\s*:\s*(![01]|true|false|-?\d+(?:\.\d+)?|["']0x[\da-f]{40}["'])(?=\s*[,}])/gi)) {
      if (CONFIG_BUSINESS_KEYS.has(key)) strings.add(key + ':' + value);
    }
    const criticalKeyRe = /\b(?:enableTax|taxEnabled|taxFee|taxFeeSell|feeBurn|buyFee|sellFee|feeRate|feeBps|tradeFee|commission|create-token)\b/g;
    while ((m = criticalKeyRe.exec(content)) !== null) strings.add(m[0]);
  } else if (ext === "css") {
    // CSS 自定义属性
    const propRe = /--[\w-]{4,}/g;
    let m;
    while ((m = propRe.exec(content)) !== null) strings.add(m[0]);
    // 长选择器
    const selRe = /([.#][\w-]{6,})/g;
    while ((m = selRe.exec(content)) !== null) strings.add(m[0]);
  }
  return [...strings].sort();
}

async function fetchStaticAssetSafe(url, opts, timeoutMs = 8_000, requestFn = fetchWithTimeout, delayFn = sleep) {
  assertFrontendActive();
  let lastError;
  for (let attempt = 0; attempt < 2; attempt++) {
    assertFrontendActive();
    try {
      const response = await requestFn(url, opts, timeoutMs);
      if (response.status >= 500 && attempt === 0) {
        try { await response.text(); } catch {}
        await delayFn(500);
        continue;
      }
      return response;
    } catch (error) {
      assertFrontendActive();
      lastError = error;
      if (attempt === 0 && (error?.name === "AbortError" || error?.name === "TimeoutError" || isTransientNetworkError(error))) {
        await delayFn(500);
        continue;
      }
      throw error;
    }
  }
  throw lastError || new Error(`静态资源请求失败：${url}`);
}

function classifyAssetDownloadFailure(error, status = 0) {
  if (status === 403 || status === 429) return `HTTP ${status}`;
  if (status >= 400) return `HTTP ${status}`;
  const kind = classifyFetchFailure(error);
  return { backoff: "退避", rate_limited: "限流", timeout: "超时", error: "网络错误" }[kind] || "网络错误";
}

/**
 * 批量下载资源文件内容（带并发控制和错开延迟）。
 * diagnostics=true 时同时返回逐资源失败原因。
 */
async function downloadAssetContents(assetUrls, sharedCache = null, {
  diagnostics = false,
  fetchFn = fetchStaticAssetSafe,
} = {}) {
  frontendStage('assets');
  const results = {};
  const failures = [];
  const BATCH = readPositiveIntEnv("FOURMEME_FRONTEND_ASSET_CONCURRENCY", 6);
  const STAGGER = 80;     // 批内请求间隔 ms
  const entries = [...assetUrls.entries()]; // [[filename, url], ...]

  async function fetchAsset(assetKey, asset) {
    assertFrontendActive();
    const url = typeof asset === "string" ? asset : asset.url;
    const previous = typeof asset === "object" ? asset.previous : null;
    const referer = typeof asset === "object" ? asset.referer : "";
    const userAgent = typeof asset === "object" ? asset.userAgent : PROCESS_BROWSER_UA;
    if (sharedCache?.has(url)) {
      const cached = await sharedCache.get(url).catch(error => ({ error }));
      assertFrontendActive();
      return cached?.data
        ? { data: { ...cached.data, filename: assetKey } }
        : { failure: {
          filename: assetKey,
          url,
          referer,
          reason: cached?.reason || classifyAssetDownloadFailure(cached?.error),
          message: cached?.message || describeAssetDownloadError(cached?.error) || "共享下载失败",
        } };
    }

    const retryState = currentFrontendAssetRetry(url);
    if (retryState) {
      const outcome = {
        reason: "退避",
        message: `${retryState.message}；${Math.ceil(retryState.remainingMs / 1000)} 秒后重试`,
      };
      if (sharedCache) sharedCache.set(url, Promise.resolve(outcome));
      return { failure: { filename: assetKey, url, referer, ...outcome } };
    }

    const promise = (async () => {
      try {
        const headers = staticAssetHeaders(url, referer, userAgent);
        if (previous?.etag) headers["If-None-Match"] = previous.etag;
        if (previous?.lastModified) headers["If-Modified-Since"] = previous.lastModified;
        const res = await fetchFn(url, {
          headers,
        }, 8_000);
        if (res.status === 304 && previous) {
          return { data: { ...previous, url: previous.url || url, fromCache: true } };
        }
        if (!res.ok) {
          return { reason: classifyAssetDownloadFailure(null, res.status), error: new Error(`HTTP ${res.status}`) };
        }
        const content = await res.text();
        const ext = assetKey.endsWith(".css") ? "css" : "js";
        let strings;
        try {
          strings = prioritizeFrontendStrings(extractStrings(content, ext));
        } catch (error) {
          return { reason: "解析错误", error };
        }
        return { data: {
          url,
          contentHash: md5(content),
          size: content.length,
          strings,
          ext,
          etag: res.headers.get("etag") || "",
          lastModified: res.headers.get("last-modified") || "",
        } };
      } catch (error) {
        return { reason: classifyAssetDownloadFailure(error), error };
      }
    })().catch(error => ({ reason: classifyAssetDownloadFailure(error), error }));

    if (sharedCache) sharedCache.set(url, promise);
    const outcome = await promise;
    assertFrontendActive();
    if (outcome?.data) {
      clearFrontendAssetFailure(url);
      return { data: { ...outcome.data, filename: assetKey } };
    }
    const failure = {
      filename: assetKey,
      url,
      referer,
      reason: outcome?.reason || "网络错误",
      message: describeAssetDownloadError(outcome?.error),
    };
    recordFrontendAssetFailure(url, failure);
    return { failure };
  }

  for (let i = 0; i < entries.length; i += BATCH) {
    const batch = entries.slice(i, i + BATCH);
    const tasks = batch.map(([assetKey, asset], idx) =>
      sleep(idx * STAGGER).then(() => fetchAsset(assetKey, asset))
    );
    const batchResults = await Promise.allSettled(tasks);
    assertFrontendActive();
    for (const r of batchResults) {
      if (r.status === "fulfilled" && r.value?.data) {
        results[r.value.data.filename] = r.value.data;
      } else if (r.status === "fulfilled" && r.value?.failure) {
        failures.push(r.value.failure);
      } else if (r.status === "rejected") {
        failures.push({ filename: "未知资源", url: "", reason: classifyAssetDownloadFailure(r.reason), message: r.reason?.message || String(r.reason) });
      }
    }
  }
  persistFrontendAssetFailureDiagnostics();
  return diagnostics ? { contents: results, failures } : results;
}

function frontendAssetContentsHash(assetContents) {
  const items = Object.entries(assetContents || {})
    .map(([file, data]) => `${file}:${data?.contentHash || ""}:${data?.size || 0}`)
    .sort();
  return items.length ? md5(items.join("\n")) : null;
}

function normalizeFrontendAssetSummary(assetKey, data, fallbackHash = "") {
  if (!data || typeof data !== "object") return null;
  const contentHash = data.contentHash || fallbackHash;
  if (!contentHash) return null;
  const summary = {
    contentHash,
    size: data.size || 0,
    strings: Array.isArray(data.strings) ? data.strings : [],
    ext: data.ext || (String(assetKey).endsWith(".css") ? "css" : "js"),
  };
  if (data.url) summary.url = data.url;
  if (data.etag) summary.etag = data.etag;
  if (data.lastModified) summary.lastModified = data.lastModified;
  return summary;
}

function compactFrontendAssetContents(assetContents, store = {}) {
  const refs = {};
  for (const [assetKey, data] of Object.entries(assetContents || {})) {
    const summary = normalizeFrontendAssetSummary(assetKey, data);
    if (!summary) continue;
    refs[assetKey] = summary.contentHash;
    if (!store[summary.contentHash]) store[summary.contentHash] = summary;
  }
  return refs;
}

function hydrateFrontendAssetContents(refs, store = {}) {
  const assetContents = {};
  for (const [assetKey, ref] of Object.entries(refs || {})) {
    const contentHash = typeof ref === "string" ? ref : ref?.contentHash;
    if (!contentHash) continue;
    const summary = normalizeFrontendAssetSummary(assetKey, store[contentHash], contentHash);
    if (!summary) continue;
    if (typeof ref === "object" && ref?.url) summary.url = ref.url;
    assetContents[assetKey] = summary;
  }
  return assetContents;
}

const requestFields = ['htmlHash', 'htmlEtag', 'htmlLastModified', 'fetchMeta'];
function hydrateFrontendSnapshotAssets(data) {
  if (!data?.frontendPages) return data;
  for (const [key, page] of Object.entries(data.frontendPages)) {
    const meta = data._frontendFetchValidators?.[key];
    // Inline values from a previous release always win after rollback.
    if (page && meta && !Object.hasOwn(page, 'htmlHash')) {
      for (const field of requestFields) if (Object.hasOwn(meta, field)) page[field] = meta[field];
    }
    if (!data._frontendAssetStore) continue;
    if (!page?.assetContents && page?.assetContentRefs) {
      const hydrated = hydrateFrontendAssetContents(page.assetContentRefs, data._frontendAssetStore);
      if (Object.keys(hydrated).length > 0) page.assetContents = hydrated;
    }
    if (!page?.assetDownloadPending && page?.assetDownloadPendingRefs) {
      const hydrated = hydrateFrontendAssetContents(page.assetDownloadPendingRefs, data._frontendAssetStore);
      if (Object.keys(hydrated).length > 0) page.assetDownloadPending = hydrated;
    }
  }
  delete data._frontendFetchValidators;
  return data;
}

function compactFrontendSnapshotForDisk(data) {
  if (!data?.frontendPages) return data;
  const diskData = { ...data, frontendPages: {}, _frontendAssetStore: {}, _frontendFetchValidators: {} };
  if (cachedFrontendDiskSections && cachedFrontendDiskRevision === frontendSnapshotRevision && cachedFrontendDiskSourcePages === data.frontendPages) {
    diskData.frontendPages = cachedFrontendDiskSections.frontendPages;
    diskData._frontendAssetStore = cachedFrontendDiskSections.assetStore;
    diskData._frontendFetchValidators = cachedFrontendDiskSections.validators;
    return diskData;
  }
  const sourceStore = data._frontendAssetStore || {};

  for (const [key, page] of Object.entries(data.frontendPages)) {
    const diskPage = { ...page };
    // Request metadata changes even on semantically identical HTML. Commit
    // it in the same manifest without churning the multi-MiB baseline blob.
    const meta = {};
    for (const field of requestFields) {
      if (!Object.hasOwn(diskPage, field)) continue;
      meta[field] = diskPage[field];
      delete diskPage[field];
    }
    if (Object.keys(meta).length) diskData._frontendFetchValidators[key] = meta;
    const assetContents = page?.assetContents
      || hydrateFrontendAssetContents(page?.assetContentRefs, sourceStore);
    if (assetContents && Object.keys(assetContents).length > 0) {
      diskPage.assetContentRefs = compactFrontendAssetContents(assetContents, diskData._frontendAssetStore);
      delete diskPage.assetContents;
    }
    if (page?.assetDownloadPending && Object.keys(page.assetDownloadPending).length > 0) {
      diskPage.assetDownloadPendingRefs = compactFrontendAssetContents(page.assetDownloadPending, diskData._frontendAssetStore);
      delete diskPage.assetDownloadPending;
    } else {
      delete diskPage.assetDownloadPendingRefs;
    }
    diskData.frontendPages[key] = diskPage;
  }

  cachedFrontendDiskRevision = frontendSnapshotRevision;
  cachedFrontendDiskSourcePages = data.frontendPages;
  cachedFrontendDiskSections = {
    frontendPages: diskData.frontendPages,
    assetStore: diskData._frontendAssetStore,
    validators: diskData._frontendFetchValidators,
  };

  return diskData;
}

function isCreateTokenFrontendUrl(url) {
  try {
    const path = new URL(url, CONFIG.siteUrl).pathname.replace(/\/+$/, "");
    return /^\/(?:en|zh-TW)\/create-token$/i.test(path);
  } catch {
    return false;
  }
}

function shouldReuseFrontendAssetContents(_url, oldFeatures, features) {
  return Boolean(
    oldFeatures?.assetHash
    && features?.assetHash
    && oldFeatures.assetHash === features.assetHash
    && oldFeatures.assetContents
    && Object.keys(oldFeatures.assetContents).length > 0
    && isAssetDownloadComplete(features.assetUrlMap, oldFeatures.assetContents)
  );
}

function normalizeFrontendSignalSnippet(text, index = 0, length = 0) {
  const raw = String(text || "").replace(/\s+/g, " ").trim();
  if (!raw) return "";
  const start = Math.max(0, index - 60);
  const end = Math.min(raw.length, index + Math.max(length, 1) + 80);
  return raw.slice(start, end).trim();
}

function normalizeFrontendSignalText(value) {
  return String(value || "")
    .replace(/\\x([0-9a-fA-F]{2})/g, (_, h) => String.fromCharCode(parseInt(h, 16)))
    .replace(/\\u([0-9a-fA-F]{4})/g, (_, h) => String.fromCharCode(parseInt(h, 16)))
    .replace(/\\"/g, "\"")
    .replace(/\\'/g, "'")
    .replace(/\\n|\\r|\\t/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function stripFrontendSignalSourcePrefix(value) {
  let s = normalizeFrontendSignalText(value);
  for (let i = 0; i < 2; i++) {
    const m = s.match(/^((?:page|nextData|i18n|asset)|(?:static\/chunks\/)?[^:\s]{1,120}\.(?:js|css)):\s*(.+)$/i);
    if (!m) break;
    s = m[2].trim();
  }
  return s;
}

function isCodeLikeFrontendSignalSnippet(value) {
  const s = stripFrontendSignalSourcePrefix(value);
  if (!s) return true;
  if (/^(?:字段|文案键|文案|路由):\s*/.test(s)) return false;
  if (/^tax\.[A-Za-z][A-Za-z0-9 &'()\/.+-]{0,90}$/.test(s)) return false;
  if (/^(?:enableTax|taxEnabled|taxFee|taxFeeSell|feeBurn|buyFee|sellFee|feeRateSell|feeRate|feeBps|tradeFee|commission)$/.test(s)) return false;
  if (/(?:\?\.|===|!==|=>|\(0,|function\b|useAtom|className|onClick|children:|webpack|turbopack|__next_f)/.test(s)) return true;
  const punct = (s.match(/[{}()[\];,`=<>|\\]/g) || []).length;
  if (punct >= 3 && punct / Math.max(s.length, 1) > 0.08) return true;
  if (s.length > 180 && !isReadableFrontendSignalString(s)) return true;
  return false;
}

function addFrontendSignal(out, kind, value) {
  if (!out || out.size >= 160) return;
  const clean = normalizeFrontendSignalText(value).replace(/\s+([:,.])/g, "$1").trim();
  if (!clean) return;
  out.add(`${kind}: ${frontendDisplaySnippet(clean, 160)}`);
}

function collectNormalizedFrontendSignalsFromSnippet(snippet, source, out) {
  const clean = stripFrontendSignalSourcePrefix(snippet);
  if (!clean || out.size >= 160) return;

  const typed = clean.match(/^(字段|文案键|文案|路由):\s*(.+)$/);
  if (typed) {
    addFrontendSignal(out, typed[1] === "文案键" ? "文案" : typed[1], typed[2]);
    return;
  }

  const pair = clean.match(/^([A-Za-z][\w.-]{1,80})\s*:\s*(.{1,180})$/);
  if (pair && (source === "i18n" || isCriticalFrontendString(pair[1]) || isCriticalFrontendString(pair[2]))) {
    const key = pair[1].trim();
    const value = normalizeFrontendSignalText(pair[2]);
    if (value && !isCodeLikeFrontendSignalSnippet(value)) addFrontendSignal(out, "文案", `${key} = ${value}`);
    else addFrontendSignal(out, "文案键", key);
  }

  const textKeyRe = /\b(?:tax|fee|token|createToken|launchToken|common)\.[A-Za-z][A-Za-z0-9 &'()\/.+-]{0,90}/g;
  let m;
  while ((m = textKeyRe.exec(clean)) !== null && out.size < 160) {
    const key = m[0].replace(/[.,;:)\]}]+$/g, "").trim();
    if (key && isCriticalFrontendString(key)) addFrontendSignal(out, "文案", key);
  }

  if (!/^(?:tax|fee|token|createToken|launchToken|common)\./.test(clean)
    && !isCodeLikeFrontendSignalSnippet(clean)
    && isReadableFrontendSignalString(clean)
    && isCriticalFrontendString(clean)) {
    addFrontendSignal(out, "文案", clean);
  }

  const fieldRe = /\b(?:enableTax|taxEnabled|taxFee|taxFeeSell|feeBurn|buyFee|sellFee|feeRateSell|feeRate|feeBps|tradeFee|commission)\b/g;
  while ((m = fieldRe.exec(clean)) !== null && out.size < 160) addFrontendSignal(out, "字段", m[0]);

  if (/\bcreate-token\b/i.test(clean) && !isCodeLikeFrontendSignalSnippet(clean)) addFrontendSignal(out, "路由", "create-token");
}

function canonicalFrontendSignal(value) {
  const s = stripFrontendSignalSourcePrefix(value);
  const normalized = s.replace(/\s+/g, " ").trim();
  if (!normalized) return "";
  const typed = normalized.match(/^(字段|文案键|文案|路由):\s*(.+)$/);
  if (typed) {
    const kind = typed[1] === "文案键" ? "文案" : typed[1];
    return `${kind}:${typed[2].trim()}`;
  }

  const signals = new Set();
  collectNormalizedFrontendSignalsFromSnippet(normalized, "snapshot", signals);
  if (signals.size === 1) return canonicalFrontendSignal([...signals][0]);
  if (signals.size > 1) return "";
  if (isCodeLikeFrontendSignalSnippet(normalized)) return "";
  if (!isCriticalFrontendString(normalized)) return "";
  if (isReadableFrontendSignalString(normalized)) return `文案:${normalized}`;
  return "";
}

function normalizeFrontendSignalsForDiff(signals) {
  const map = new Map();
  for (const raw of signals || []) {
    const expanded = new Set();
    collectNormalizedFrontendSignalsFromSnippet(raw, "snapshot", expanded);
    if (expanded.size === 0) {
      const canonical = canonicalFrontendSignal(raw);
      if (canonical && !map.has(canonical)) map.set(canonical, stripFrontendSignalSourcePrefix(raw));
      continue;
    }
    for (const display of expanded) {
      const canonical = canonicalFrontendSignal(display);
      if (canonical && !map.has(canonical)) map.set(canonical, display);
    }
  }
  return map;
}

function collectCriticalFrontendSignals(text, source, out) {
  const raw = String(text || "");
  if (!raw) return;
  for (const re of CRITICAL_FRONTEND_STRING_PATTERNS) {
    if (out.size >= 160) return;
    const flags = re.flags.includes("g") ? re.flags : re.flags + "g";
    const scan = new RegExp(re.source, flags);
    let match;
    let matchedForPattern = 0;
    while ((match = scan.exec(raw)) !== null) {
      const snippet = normalizeFrontendSignalSnippet(raw, match.index, match[0].length);
      collectNormalizedFrontendSignalsFromSnippet(snippet, source, out);
      matchedForPattern++;
      if (matchedForPattern >= 20 || out.size >= 160) break;
      if (match.index === scan.lastIndex) scan.lastIndex++;
    }
  }
}

function extractCreateTokenSignals(features, url) {
  if (!isCreateTokenFrontendUrl(url)) return null;
  const signals = new Set();
  collectCriticalFrontendSignals(features.textContent, "page", signals);
  if (features.nextData) collectCriticalFrontendSignals(JSON.stringify(features.nextData), "nextData", signals);
  for (const [key, value] of Object.entries(features.i18nStrings || {})) {
    collectCriticalFrontendSignals(`${key}: ${value}`, "i18n", signals);
  }
  return [...signals].sort();
}

function diffFrontendSignals(oldSignals, newSignals) {
  const oldMap = normalizeFrontendSignalsForDiff(oldSignals);
  const newMap = normalizeFrontendSignalsForDiff(newSignals);
  return {
    added: [...newMap.entries()].filter(([key]) => !oldMap.has(key)).map(([, value]) => value).sort(),
    removed: [...oldMap.entries()].filter(([key]) => !newMap.has(key)).map(([, value]) => value).sort(),
  };
}

function formatFrontendSignalChanges(diff, label = "关键业务指纹") {
  const added = diff?.added || [];
  const removed = diff?.removed || [];
  if (added.length === 0 && removed.length === 0) return "";
  const lines = [`**🔎 ${label}变化：**`];
  if (removed.length > 0) lines.push("", "**移除：**");
  for (const s of removed) lines.push(formatRemovedLine(s, "", 160));
  if (added.length > 0) lines.push("", "**新增：**");
  for (const s of added) lines.push(formatAddedLine(s, "", 160));
  return lines.join("\n");
}

/* ── __NEXT_DATA__ 提取与对比 ── */

function extractNextData(html) {
  const match = html.match(/<script id="__NEXT_DATA__"[^>]*>([\s\S]*?)<\/script>/);
  if (!match) return null;
  try {
    const data = JSON.parse(match[1]);
    return stableNextData({
      props: data.props || {},
      page: data.page || "",
      query: data.query || {},
      buildId: data.buildId || "",
      runtimeConfig: data.runtimeConfig || data.publicRuntimeConfig || null,
      locale: data.locale || null,
      locales: data.locales || null,
    });
  } catch { return null; }
}

const NEXT_DATA_REDACT_KEY_RE = /(?:nonce|timestamp|requestId|traceId|buildTimestamp|serverTime|currentTime|random|sessionId)$/i;

function stableObject(value, depth = 0) {
  if (depth > 12) return "[depth]";
  if (value === null || value === undefined) return value ?? null;
  if (Array.isArray(value)) return value.map(item => stableObject(item, depth + 1));
  if (typeof value !== "object") return value;
  const out = {};
  for (const key of Object.keys(value).sort()) {
    if (NEXT_DATA_REDACT_KEY_RE.test(key)) continue;
    out[key] = stableObject(value[key], depth + 1);
  }
  return out;
}

function stableJsonHash(value) {
  return md5(JSON.stringify(stableObject(value)));
}

function stableNextData(data) {
  if (!data || typeof data !== "object") return data;
  return {
    props: stableObject(data.props || {}),
    page: data.page || "",
    query: stableObject(data.query || {}),
    buildId: data.buildId || "",
    runtimeConfig: stableObject(data.runtimeConfig || null),
    locale: stableObject(data.locale || null),
    locales: stableObject(data.locales || null),
  };
}

function flattenObject(obj, prefix = "", depth = 0) {
  const result = {};
  if (depth > 10) return result;
  if (obj === null || obj === undefined) return result;
  if (typeof obj !== "object") { result[prefix] = obj; return result; }
  if (Array.isArray(obj)) {
    result[prefix] = JSON.stringify(obj);
    return result;
  }
  for (const [k, v] of Object.entries(obj)) {
    const path = prefix ? `${prefix}.${k}` : k;
    if (typeof v === "object" && v !== null && !Array.isArray(v)) {
      Object.assign(result, flattenObject(v, path, depth + 1));
    } else {
      result[path] = typeof v === "object" ? JSON.stringify(v) : v;
    }
  }
  return result;
}

function diffNextData(oldData, newData) {
  if (!oldData || !newData) return [];
  const changes = [];

  if (oldData.buildId && newData.buildId && oldData.buildId !== newData.buildId) {
    changes.push({ type: "buildId", old: oldData.buildId, new: newData.buildId });
  }
  if (oldData.page !== newData.page) {
    changes.push({ type: "page", old: oldData.page, new: newData.page });
  }
  if (JSON.stringify(oldData.locale) !== JSON.stringify(newData.locale)) {
    changes.push({ type: "locale", old: oldData.locale, new: newData.locale });
  }
  if (JSON.stringify(oldData.locales) !== JSON.stringify(newData.locales)) {
    changes.push({ type: "locales", old: oldData.locales, new: newData.locales });
  }

  // runtimeConfig 逐字段对比
  if (oldData.runtimeConfig && newData.runtimeConfig) {
    const oldFlat = flattenObject(oldData.runtimeConfig, "runtimeConfig");
    const newFlat = flattenObject(newData.runtimeConfig, "runtimeConfig");
    for (const [k, v] of Object.entries(newFlat)) {
      if (!(k in oldFlat)) changes.push({ type: "runtimeConfig.added", key: k, value: v });
      else if (String(oldFlat[k]) !== String(v)) changes.push({ type: "runtimeConfig.changed", key: k, old: oldFlat[k], new: v });
    }
    for (const k of Object.keys(oldFlat)) {
      if (!(k in newFlat)) changes.push({ type: "runtimeConfig.removed", key: k, value: oldFlat[k] });
    }
  }

  // props 结构 + 值变更（关注 pageProps 下的 feature flags 等）
  const oldProps = flattenObject(oldData.props, "props");
  const newProps = flattenObject(newData.props, "props");
  for (const [k, v] of Object.entries(newProps)) {
    if (!(k in oldProps)) changes.push({ type: "props.added", key: k, value: String(v) });
    else if (String(oldProps[k]) !== String(v)) {
      changes.push({ type: "props.changed", key: k, old: String(oldProps[k]), new: String(v) });
    }
  }
  for (const k of Object.keys(oldProps)) {
    if (!(k in newProps)) changes.push({ type: "props.removed", key: k, value: String(oldProps[k]) });
  }

  return changes;
}

function formatNextDataChanges(changes) {
  if (changes.length === 0) return "";
  const lines = ["**📋 __NEXT_DATA__ 变更：**"];
  for (const c of changes) {
    switch (c.type) {
      case "buildId":
        lines.push(`  🔄 Build ID: \`${c.old}\` → \`${c.new}\``); break;
      case "page":
        lines.push(`  📄 路由: \`${c.old}\` → \`${c.new}\``); break;
      case "locale":
        lines.push(`  🌐 locale: ${JSON.stringify(c.old)} → ${JSON.stringify(c.new)}`); break;
      case "locales":
        lines.push(`  🌐 locales: ${JSON.stringify(c.old)} → ${JSON.stringify(c.new)}`); break;
      case "runtimeConfig.added":
        lines.push(formatAddedLine(`配置 ${c.key}`, c.value)); break;
      case "runtimeConfig.changed":
        lines.push(formatValueChangeLine(`配置 ${c.key}`, c.old, c.new)); break;
      case "runtimeConfig.removed":
        lines.push(formatRemovedLine(`配置 ${c.key}`, c.value)); break;
      case "props.added":
        lines.push(formatAddedLine(c.key, c.value)); break;
      case "props.changed":
        lines.push(formatValueChangeLine(c.key, c.old, c.new)); break;
      case "props.removed":
        lines.push(formatRemovedLine(c.key, c.value)); break;
    }
  }
  return lines.join("\n");
}

/* ── i18n 国际化监控 ── */

/**
 * 从 JS chunk 中提取 i18n 语言包（兼容双语言包格式）
 * 优先提取中文包（包含中文字符的那个），fallback 取最后一个块
 */
function parseI18nFromChunk(jsContent) {
  // 提取所有 JSON.parse('...') 块
  const blocks = [];
  let searchFrom = 0;
  while (true) {
    const idx = jsContent.indexOf("JSON.parse('", searchFrom);
    if (idx === -1) break;
    const start = idx + 12;
    let end = start;
    let escaped = false;
    for (let i = start; i < jsContent.length; i++) {
      if (escaped) { escaped = false; continue; }
      if (jsContent[i] === "\\") { escaped = true; continue; }
      if (jsContent[i] === "'") { end = i; break; }
    }
    if (end > start) {
      blocks.push(jsContent.slice(start, end));
    }
    searchFrom = end + 1;
  }
  if (blocks.length === 0) return null;

  // 优先选包含中文字符的块
  // 注意：中文可能是原始 UTF-8 字符，也可能是 \uXXXX 转义形式
  const hasChinese = (raw) => {
    if (/[\u4e00-\u9fff\u3400-\u4dbf]/.test(raw.slice(0, 3000))) return true;
    const escapeMatch = raw.slice(0, 5000).match(/\\u([0-9a-fA-F]{4})/g);
    if (escapeMatch) {
      for (const m of escapeMatch.slice(0, 50)) {
        const code = parseInt(m.slice(2), 16);
        if (code >= 0x4e00 && code <= 0x9fff) return true;
      }
    }
    return false;
  };
  for (const raw of blocks) {
    if (hasChinese(raw)) {
      const parsed = _parseRawI18nString(raw);
      if (_isValidI18nObject(parsed)) {
        return parsed;
      }
    }
  }
  // fallback: 从后往前找有效 i18n 对象
  for (let i = blocks.length - 1; i >= 0; i--) {
    const parsed = _parseRawI18nString(blocks[i]);
    if (_isValidI18nObject(parsed)) {
      return parsed;
    }
  }
  return null;
}

/**
 * 验证解析结果是否为合法的 i18n 对象（排除 ABI 数组、合约数据等）
 */
function _isValidI18nObject(parsed) {
  if (!parsed || typeof parsed !== "object") return false;
  if (Array.isArray(parsed)) return false;
  const keys = Object.keys(parsed);
  if (keys.length < 10) return false;
  const numericKeyRatio = keys.filter(k => /^\d+$/.test(k)).length / keys.length;
  if (numericKeyRatio > 0.5) return false;
  let stringOrObjCount = 0;
  for (const v of Object.values(parsed).slice(0, 20)) {
    if (typeof v === "string" || (typeof v === "object" && v !== null && !Array.isArray(v))) stringOrObjCount++;
  }
  return stringOrObjCount / Math.min(keys.length, 20) > 0.5;
}

/** 解析 JS 字符串转义后的 JSON 原始文本 */
function _parseRawI18nString(raw) {
  // raw 是 JS 单引号字符串内容，需转为合法 JSON
  // 处理顺序：先处理 \\\\ → PLACEHOLDER → 处理其他 → 还原为 \\
  // 这样 \\" 不会被错误处理
  const BACKSLASH_PLACEHOLDER = "\x00BS\x00";
  raw = raw.replace(/\\\\/g, BACKSLASH_PLACEHOLDER);
  raw = raw.replace(/\\'/g, "'");
  raw = raw.replace(/\\"/g, '"');
  raw = raw.replace(/\\x([0-9a-fA-F]{2})/g, (_, hex) => String.fromCharCode(parseInt(hex, 16)));
  raw = raw.replace(/\\u([0-9a-fA-F]{4})/g, (_, hex) => String.fromCharCode(parseInt(hex, 16)));
  // 还原占位符为 JSON 合法的转义反斜杠
  raw = raw.replace(/\x00BS\x00/g, "\\\\");
  try { return JSON.parse(raw); } catch {
    try {
      raw = raw.replace(/\\n/g, "\n").replace(/\\t/g, "\t").replace(/\\r/g, "\r");
      return JSON.parse(raw);
    } catch { return null; }
  }
}

const i18nParseLogState = new Map();
const frontendInfoLogState = new Map();

function shouldLogI18nExtraction(oldFeatures, i18nResult) {
  if (!i18nResult?.i18nHash) return false;
  return !oldFeatures?.i18nHash || oldFeatures.i18nHash !== i18nResult.i18nHash;
}

function i18nExtractionReason(oldFeatures) {
  return oldFeatures?.i18nHash ? "hash 变化" : "首次";
}

function logI18nExtractionResult(oldFeatures, i18nResult, source = "streaming HTML") {
  assertFrontendActive();
  if (!shouldLogI18nExtraction(oldFeatures, i18nResult)) return;
  const count = Object.keys(i18nResult.i18nStrings || {}).length;
  const key = `i18n-extract:${oldFeatures?.i18nHash || "none"}:${i18nResult.i18nHash}:${count}`;
  logFrontendInfoRateLimited(
    key,
    `  [i18n] 从 ${source} 提取到 ${count} 个翻译字符串（${i18nExtractionReason(oldFeatures)}）`
  );
}

function logFrontendInfoRateLimited(key, message, cooldownSeconds = readPositiveIntEnv("FOURMEME_FRONTEND_INFO_LOG_COOLDOWN_SECONDS", 300)) {
  assertFrontendActive();
  const now = Date.now();
  const cooldownMs = Math.max(1, cooldownSeconds) * 1000;
  const state = frontendInfoLogState.get(key) || { lastLogAt: 0, suppressed: 0 };
  if (!state.lastLogAt || now - state.lastLogAt >= cooldownMs) {
    const suffix = state.suppressed > 0 ? `（已抑制 ${state.suppressed} 条同类日志）` : "";
    log(message + suffix);
    state.lastLogAt = now;
    state.suppressed = 0;
  } else {
    state.suppressed++;
  }
  frontendInfoLogState.set(key, state);
}

/**
 * 从 Next.js streaming HTML 中提取 i18n 翻译（适配 four.meme App Router 架构）
 * 匹配 self.__next_f.push 中的 "resources":{"common":{...},...} 结构
 * 返回 { i18nStrings: {flatKey: value}, i18nHash: string } 或 null
 */
function extractI18nFromStreamingHtml(html) {
  const chunks = extractNextFlightPushPayloads(html);
  const candidates = [];
  for (const payload of chunks) {
    try {
      const parsed = JSON.parse(payload);
      for (const item of parsed) {
        if (typeof item === "string" && item.includes("resources")) candidates.push({ text: item, decode: false });
      }
    } catch {
      if (payload.includes('\\"resources\\"') || payload.includes('"resources"')) candidates.push({ text: payload, decode: true });
    }
  }
  if (candidates.length === 0) return null;

  let best = null;
  for (const candidate of candidates) {
    const result = parseI18nResourcesCandidate(candidate.text, { decode: candidate.decode });
    if (result && (!best || Object.keys(result.i18nStrings).length > Object.keys(best.i18nStrings).length)) {
      best = result;
    }
  }
  if (best) return best;

  // Last-resort fallback: combine chunks, but do not let one truncated chunk spam logs.
  return parseI18nResourcesCandidate(candidates.map(item => item.text).join(""), { logFailure: true, decode: true });
}

function extractNextFlightPushPayloads(html) {
  const text = String(html || "");
  const marker = "self.__next_f.push(";
  const payloads = [];
  let searchFrom = 0;
  while (true) {
    const markerIdx = text.indexOf(marker, searchFrom);
    if (markerIdx === -1) break;
    const start = markerIdx + marker.length;
    const end = findBalancedExpressionEnd(text, start, "(", ")");
    if (end > start) payloads.push(text.slice(start, end));
    searchFrom = (end > start ? end : start) + 1;
  }
  return payloads;
}

function findBalancedExpressionEnd(text, start, open = "(", close = ")") {
  let depth = 1;
  let quote = "";
  let escaped = false;
  for (let i = start; i < text.length; i++) {
    const ch = text[i];
    if (quote) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === quote) quote = "";
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") {
      quote = ch;
      continue;
    }
    if (ch === open) depth++;
    else if (ch === close) {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

const reuseMetrics = { dictionaries: 0, routes: 0, documents: 0, rpcItems: 0 };
const dictionaryCache = new Map();
function parseI18nResourcesCandidate(rawCandidate, { logFailure = false, decode = false } = {}) {
  const original = String(rawCandidate || "");
  const variants = [decode ? decodeJsStringFragment(original) : original];
  if (!decode && !original.includes('"resources":{') && original.includes('\\"resources\\"')) {
    variants.push(decodeJsStringFragment(original));
  }

  for (const unescaped of variants) {
  let searchFrom = 0;
  while (true) {
    const resIdx = unescaped.indexOf('"resources":{', searchFrom);
    if (resIdx === -1) break;
    const objStart = resIdx + '"resources":'.length;
    const objEnd = findJsonObjectEnd(unescaped, objStart);
    if (objEnd <= objStart) {
      searchFrom = objStart + 1;
      continue;
    }
    const resourcesJson = unescaped.slice(objStart, objEnd);
    // Exact JS payload, before normalization. Never hide changes to raw copy.
    const cacheKey = md5(resourcesJson);
    if (dictionaryCache.has(cacheKey)) {
      reuseMetrics.dictionaries++;
      return dictionaryCache.get(cacheKey);
    }
    try {
      const sanitized = resourcesJson.replace(/[\x00-\x1f]/g, (ch) => {
        const map = {'\n': '\\n', '\r': '\\r', '\t': '\\t', '\b': '\\b', '\f': '\\f'};
        return map[ch] || `\\u${ch.charCodeAt(0).toString(16).padStart(4, '0')}`;
      });
      const resources = JSON.parse(sanitized);
      const allStrings = {};
      for (const [namespace, content] of Object.entries(resources)) {
        if (typeof content === "object" && content !== null) {
          Object.assign(allStrings, flattenI18n(content, namespace));
        }
      }
      if (Object.keys(allStrings).length < 20) return null;
      const result = Object.freeze({ i18nStrings: Object.freeze(allStrings), i18nHash: stableI18nHash(allStrings) });
      if (dictionaryCache.size >= 12) dictionaryCache.delete(dictionaryCache.keys().next().value);
      dictionaryCache.set(cacheKey, result);
      return result;
    } catch (err) {
      if (logFailure) logI18nParseFailure(err, resourcesJson);
      searchFrom = objEnd;
    }
  }
  }
  return null;
}

function logI18nParseFailure(err, sample) {
  const key = md5(`${err.message}:${String(sample || "").slice(0, 256)}`);
  const state = i18nParseLogState.get(key) || { count: 0, lastLogAt: 0 };
  state.count++;
  const now = Date.now();
  if (state.count === 1 || now - state.lastLogAt > 300_000) {
    log(`  [i18n] streaming 解析失败（同类第 ${state.count} 次）：${err.message}`);
    state.lastLogAt = now;
  }
  i18nParseLogState.set(key, state);
}

function decodeJsStringFragment(raw) {
  const wrapped = `"${String(raw || "").replace(/"/g, '\\"')}"`;
  try {
    return JSON.parse(wrapped);
  } catch {
    return String(raw || "")
      .replace(/\\\\/g, "\\")
      .replace(/\\"/g, '"')
      .replace(/\\u([0-9a-fA-F]{4})/g, (_, h) => String.fromCharCode(parseInt(h, 16)))
      .replace(/\\n/g, "\n")
      .replace(/\\r/g, "\r")
      .replace(/\\t/g, "\t");
  }
}

function findJsonObjectEnd(text, start) {
  let depth = 0;
  let quote = "";
  let escaped = false;
  for (let i = start; i < text.length; i++) {
    const ch = text[i];
    if (quote) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === quote) quote = "";
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === "{") depth++;
    else if (ch === "}") {
      depth--;
      if (depth === 0) return i + 1;
    }
  }
  return -1;
}

function stableI18nHash(strings) {
  const sortedKeys = Object.keys(strings || {}).sort();
  const sortedObj = {};
  for (const k of sortedKeys) sortedObj[k] = normalizeI18nValue(strings[k]);
  return md5(JSON.stringify(sortedObj));
}

function applyI18nResult(features, i18nResult, oldFeatures = null) {
  if (i18nResult) {
    features.i18nStrings = i18nResult.i18nStrings;
    features.i18nHash = i18nResult.i18nHash;
    features.i18nMissCount = 0;
    return true;
  }
  const missCount = (oldFeatures?.i18nMissCount || 0) + 1;
  features.i18nMissCount = missCount;
  if (oldFeatures?.i18nHash && missCount < readPositiveIntEnv("FOURMEME_I18N_REUSE_MAX_MISSES", 3)) {
    features.i18nStrings = oldFeatures.i18nStrings;
    features.i18nHash = oldFeatures.i18nHash;
    return false;
  }
  return false;
}

function flattenI18n(obj, prefix) {
  const result = {};
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) return result;
  for (const [k, v] of Object.entries(obj)) {
    const path = prefix ? prefix + "." + k : k;
    if (typeof v === "string") result[path] = v;
    else if (typeof v === "object" && v !== null && !Array.isArray(v)) Object.assign(result, flattenI18n(v, path));
  }
  return result;
}

async function fetchI18nStrings(assetUrlMap, baseUrl = "https://four.meme") {
  frontendStage('i18n');
  // 注意：i18n 解析需要原始 JS 源码（搜索 JSON.parse('...')），
  // 而 downloadAssetContents 只保留了提取后的 strings/hash，无法复用。
  // 因此这里需要单独下载 chunk 候选文件。
  const candidateUrls = [];
  if (assetUrlMap instanceof Map) {
    for (const [, url] of assetUrlMap) {
      if (/\/_next\/static\/chunks\/[^?#]+\.js(?:\?|$)/i.test(url)) candidateUrls.push(url);
    }
  }
  if (candidateUrls.length === 0) return null;

  const tasks = candidateUrls.map(async (url, idx) => {
    await sleep(idx * 100);  // stagger
    try {
      const res = await fetchStaticAssetSafe(url, {
        headers: staticAssetHeaders(url, `${String(baseUrl).replace(/\/+$/, "")}/`),
      }, 8_000);
      if (!res.ok) return null;
      const jsContent = await res.text();
      if (!jsContent.includes("JSON.parse('")) return null;
      const data = parseI18nFromChunk(jsContent);
      if (!data || typeof data !== "object") return null;
      const strings = flattenI18n(data, "");
      if (Object.keys(strings).length < 20) return null;
      return { i18nStrings: strings, i18nHash: stableI18nHash(strings), i18nChunk: url };
    } catch { return null; }
  });

  const results = await Promise.allSettled(tasks);
  assertFrontendActive();
  // 选择包含最多翻译键的结果（而非第一个），避免返回不完整的子集
  let best = null;
  for (const r of results) {
    if (r.status === "fulfilled" && r.value) {
      if (!best || Object.keys(r.value.i18nStrings).length > Object.keys(best.i18nStrings).length) {
        best = r.value;
      }
    }
  }
  if (best) {
    const chunkName = best.i18nChunk.split("/").pop();
    log(`  [i18n] 从 ${chunkName} 提取到 ${Object.keys(best.i18nStrings).length} 个 UI 字符串`);
    return best;
  }
  return null;
}

/**
 * 归一化 i18n 值：将 React Server Components 内部序列化指针 ($11, $L12, $Sreact.suspense 等)
 * 替换为统一占位符，避免 SSR 渲染时指针编号抖动产生假阳性 diff。
 * 只归一化 $+数字 和 $L+数字 形式（RSC 引用指针），保留 $100 这种可能是真实金额的模式。
 * 判断依据：如果 $ 后跟 1-3 位数字且前后无其他数字/字母上下文，视为 RSC 指针。
 */
function normalizeI18nValue(value) {
  if (typeof value !== "string") return value;
  // $L11, $L12 等 RSC lazy 引用 → $L_REF
  // $11, $12 等 RSC chunk 引用（仅匹配独立出现的，如 "$11" 或 "...$11..."，排除 "$100.00" 这种金额）
  return value
    .replace(/\$L\d{1,4}/g, "$L_REF")
    .replace(/\$S[a-z][a-z0-9.]+/g, "$S_REF")
    .replace(/(?<![0-9.])\$(\d{1,3})(?!\d|\.?\d)/g, "$_REF");
}

function diffI18nStrings(oldStrings, newStrings) {
  if (!oldStrings || !newStrings) return [];
  const changes = [];
  const oldKeys = new Set(Object.keys(oldStrings));
  const newKeys = new Set(Object.keys(newStrings));
  for (const key of oldKeys) {
    if (newKeys.has(key) && oldStrings[key] !== newStrings[key]) {
      // 归一化后再比较：过滤 RSC 指针编号抖动
      const oldNorm = normalizeI18nValue(oldStrings[key]);
      const newNorm = normalizeI18nValue(newStrings[key]);
      if (oldNorm !== newNorm) {
        changes.push({ type: "modified", key, oldValue: oldStrings[key], newValue: newStrings[key] });
      }
    }
  }
  for (const key of newKeys) {
    if (!oldKeys.has(key)) changes.push({ type: "added", key, value: newStrings[key] });
  }
  for (const key of oldKeys) {
    if (!newKeys.has(key)) changes.push({ type: "removed", key, value: oldStrings[key] });
  }
  return changes;
}

function formatI18nChanges(changes) {
  if (changes.length === 0) return "";
  const added = changes.filter(c => c.type === "added");
  const modified = changes.filter(c => c.type === "modified");
  const removed = changes.filter(c => c.type === "removed");

  const lines = ["### 📝 UI 文案（i18n）变更"];

  if (added.length > 0) {
    lines.push(cardStatus('added', `新增 ${added.length}`));
    for (const c of added) {
      lines.push(formatAddedLine(c.key, c.value));
    }
  }
  if (modified.length > 0) {
    lines.push(cardStatus('changed', `修改 ${modified.length}`));
    for (const c of modified) {
      lines.push(formatValueChangeLine(c.key, c.oldValue, c.newValue));
    }
  }
  if (removed.length > 0) {
    lines.push(cardStatus('removed', `移除 ${removed.length}`));
    for (const c of removed) {
      lines.push(formatRemovedLine(c.key, c.value));
    }
  }
  return lines.join("\n");
}

function normalizeI18nSearchText(value) {
  return String(value || "")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
}

function i18nValueIsSearchable(value) {
  const normalized = normalizeI18nSearchText(value);
  if (!normalized) return false;
  if (/[\u4e00-\u9fff]/.test(normalized)) return normalized.length >= 2;
  return normalized.length >= 4;
}

function pageTextContainsI18nValue(pageText, value) {
  if (!i18nValueIsSearchable(value)) return false;
  return normalizeI18nSearchText(pageText).includes(normalizeI18nSearchText(value));
}

function isI18nChangeVisibleOnPage(change, oldText = "", newText = "") {
  if (!change) return false;
  if (change.type === "added") return pageTextContainsI18nValue(newText, change.value);
  if (change.type === "removed") return pageTextContainsI18nValue(oldText, change.value);
  if (change.type === "modified") {
    return pageTextContainsI18nValue(oldText, change.oldValue)
      || pageTextContainsI18nValue(newText, change.newValue);
  }
  return false;
}

function partitionI18nChangesByPageVisibility(changes, oldText = "", newText = "") {
  const visible = [];
  const resourceOnly = [];
  for (const change of changes || []) {
    if (isI18nChangeVisibleOnPage(change, oldText, newText)) visible.push(change);
    else resourceOnly.push(change);
  }
  return { visible, resourceOnly };
}

function i18nChangeValue(change) {
  if (!change) return "";
  if (change.type === "modified") return change.newValue ?? change.value ?? "";
  return change.value ?? change.newValue ?? "";
}

function i18nNamespace(key = "") {
  const parts = String(key || "").split(".").filter(Boolean);
  return parts[0] || "global";
}

function namespaceLabel(namespace = "") {
  return namespace || "global";
}

function i18nChangeSignature(changes) {
  const payload = (changes || []).map(c => ({
    type: c.type,
    key: c.key,
    oldValue: c.oldValue ?? c.value ?? "",
    newValue: c.newValue ?? c.value ?? "",
  })).sort((a, b) => `${a.type}:${a.key}`.localeCompare(`${b.type}:${b.key}`));
  return md5(JSON.stringify(payload));
}

function i18nChangeTypeCounts(changes) {
  return {
    added: (changes || []).filter(c => c.type === "added").length,
    modified: (changes || []).filter(c => c.type === "modified").length,
    removed: (changes || []).filter(c => c.type === "removed").length,
  };
}

function isLikelyTransientI18nRemoval(changes, oldStrings, newStrings) {
  const counts = i18nChangeTypeCounts(changes);
  if (counts.removed === 0 || counts.added > 0 || counts.modified > 0) return false;
  const oldCount = Object.keys(oldStrings || {}).length;
  const newCount = Object.keys(newStrings || {}).length;
  if (!oldCount || newCount >= oldCount) return false;
  const maxRemoved = readPositiveIntEnv("FOURMEME_I18N_REMOVAL_JITTER_MAX_KEYS", 5);
  const maxRatio = Number(process.env.FOURMEME_I18N_REMOVAL_JITTER_MAX_RATIO || "0.02");
  const ratio = counts.removed / oldCount;
  return counts.removed <= maxRemoved || ratio <= maxRatio;
}

function shouldConfirmI18nRemoval(snapshotState, pageKey, changes, oldStrings, newStrings) {
  if (!isLikelyTransientI18nRemoval(changes, oldStrings, newStrings)) {
    if (snapshotState?._frontendI18nPendingRemovals) delete snapshotState._frontendI18nPendingRemovals[pageKey];
    return true;
  }
  if (!snapshotState._frontendI18nPendingRemovals) snapshotState._frontendI18nPendingRemovals = {};
  const signature = i18nChangeSignature(changes);
  const prev = snapshotState._frontendI18nPendingRemovals[pageKey] || {};
  const count = prev.signature === signature ? (prev.count || 0) + 1 : 1;
  snapshotState._frontendI18nPendingRemovals[pageKey] = {
    signature,
    count,
    firstSeenAt: prev.signature === signature ? (prev.firstSeenAt || Date.now()) : Date.now(),
    lastSeenAt: Date.now(),
  };
  return count >= readPositiveIntEnv("FOURMEME_I18N_REMOVAL_CONFIRM_RUNS", 3);
}

function preserveOldI18nSnapshot(newData, oldData) {
  newData.i18nStrings = oldData.i18nStrings;
  newData.i18nHash = oldData.i18nHash;
  newData.i18nMissCount = oldData.i18nMissCount || 0;
}

const I18N_RESOURCE_SETTLE_MS = 90_000;
const I18N_REMOVAL_EVIDENCE_MAX_AGE_MS = 30 * 60_000;

function frontendResourceLocale(url) {
  return String(url || "").match(/^https:\/\/four\.meme\/(en|zh-TW)(?:[/?#]|$)/)?.[1] || "";
}

function globalI18nWatchLocale(item) {
  if (item?.locale) return item.locale;
  const locales = new Set((item?.pages || []).map(page => frontendResourceLocale(page.url)));
  return locales.size === 1 ? [...locales][0] : "";
}

function addGlobalI18nResourceChange(groups, page, changes) {
  if (!changes?.length) return;
  const signature = i18nChangeSignature(changes);
  if (!signature) return;
  const url = page?.originalUrl || "";
  const locale = frontendResourceLocale(url);
  const groupKey = `${locale}:${signature}`;
  let group = groups.get(groupKey);
  if (!group) {
    group = { signature, locale, changes, pages: [] };
    groups.set(groupKey, group);
  }
  const pageKey = canonicalFrontendUrl(url) || url || urlLabel(url);
  if (!group.pages.some(p => p.key === pageKey)) {
    group.pages.push({
      key: pageKey,
      label: url ? urlLabel(url) : "未知页面",
      url,
    });
  }
}

function normalizeGlobalI18nResourceGroup(group = {}) {
  const changes = group.changes || [];
  const namespaceSet = new Set(changes.map(c => i18nNamespace(c.key)).filter(Boolean));
  const namespaces = [...namespaceSet].sort();
  return {
    signature: group.signature || i18nChangeSignature(changes),
    locale: group.locale || "",
    namespaces,
    primaryNamespace: namespaces.length === 1 ? namespaces[0] : "mixed",
    changes,
    pages: compactFrontendUrlList(group.pages || []),
  };
}

function globalI18nWatchKey(group = {}) {
  const normalized = normalizeGlobalI18nResourceGroup(group);
  if (!normalized.signature) return "";
  const legacyKey = `${normalized.primaryNamespace}:${normalized.signature}`;
  return normalized.locale ? `${legacyKey}:${normalized.locale}` : legacyKey;
}

function ensureGlobalI18nResourceWatchState(state = snapshot) {
  if (!state._globalI18nResourceWatch) state._globalI18nResourceWatch = {};
  return state._globalI18nResourceWatch;
}

function mergeGlobalI18nPages(existingPages = [], nextPages = []) {
  const byKey = new Map();
  for (const page of [...existingPages, ...nextPages]) {
    const key = page?.key || canonicalFrontendUrl(page?.url || "") || page?.label || "";
    if (!key) continue;
    byKey.set(key, {
      key,
      label: page.label || urlLabel(page.url || key),
      url: page.url || "",
    });
  }
  return [...byKey.values()];
}

function registerGlobalI18nResourceWatch(state, group) {
  const watch = ensureGlobalI18nResourceWatchState(state);
  const normalized = normalizeGlobalI18nResourceGroup(group);
  const watchKey = globalI18nWatchKey(normalized);
  if (!watchKey) return { item: null, isNew: false, changed: false };

  const now = Date.now();
  let prev = watch[watchKey];
  const legacyKey = `${normalized.primaryNamespace}:${normalized.signature}`;
  if (!prev && normalized.locale && globalI18nWatchLocale(watch[legacyKey]) === normalized.locale) {
    prev = watch[legacyKey];
    delete watch[legacyKey];
  }
  if (prev?.revertedKeys?.length && now - prev.lastSeenAt >= I18N_RESOURCE_SETTLE_MS) prev = undefined;
  const item = {
    ...(prev || {}),
    key: watchKey,
    signature: normalized.signature,
    locale: normalized.locale,
    namespaces: normalized.namespaces,
    primaryNamespace: normalized.primaryNamespace,
    changes: normalized.changes,
    pages: mergeGlobalI18nPages(prev?.pages || [], normalized.pages),
    status: prev?.status || "pending",
    firstSeenAt: prev?.firstSeenAt || now,
    lastSeenAt: now,
    lastCheckedAt: prev?.lastCheckedAt || 0,
    resourceNotifiedAt: prev?.resourceNotifiedAt || 0,
    confirmedAt: prev?.confirmedAt || 0,
    confirmationNotifiedAt: prev?.confirmationNotifiedAt || 0,
    evidence: prev?.evidence || [],
  };
  watch[watchKey] = item;
  return { item, isNew: !prev, changed: true };
}

function i18nSearchIndex(strings, cache) {
  if (!cache.has(strings)) {
    cache.set(strings, { lowerText: strings.join("\n").toLowerCase() });
  }
  return cache.get(strings);
}
function globalI18nWatchKeywords(item = {}) {
  const namespaces = item.namespaces?.length ? item.namespaces : [item.primaryNamespace].filter(Boolean);
  const keys = (item.changes || []).map(c => c.key).filter(Boolean);
  const values = (item.changes || []).map(i18nChangeValue).filter(i18nValueIsSearchable);
  return {
    namespaces,
    keys,
    values,
    sampleValues: values.slice(0, 8),
  };
}

function routeMatchesGlobalI18nWatch(route, item) {
  const normalized = normalizeRouteString(route).toLowerCase();
  if (!normalized) return false;
  const namespaces = item.namespaces?.length ? item.namespaces : [item.primaryNamespace];
  return namespaces.some(ns => ns && normalized.includes(ns.toLowerCase()));
}

function assetStringsMatchGlobalI18nWatch(strings = [], item, cache = new Map()) {
  const index = i18nSearchIndex(strings, cache);
  const { lowerText } = index;
  if (!lowerText) return null;
  const { namespaces, keys, sampleValues } = globalI18nWatchKeywords(item);
  const namespaceHits = namespaces.filter(ns => ns && lowerText.includes(ns.toLowerCase()));
  if (!namespaceHits.length) return null;
  const normalizedText = index.normalizedText ??= normalizeI18nSearchText(lowerText);
  const keyHits = keys.filter(key => lowerText.includes(String(key).toLowerCase())).slice(0, 5);
  const valueHits = sampleValues.filter(value => normalizedText.includes(normalizeI18nSearchText(value))).slice(0, 5);
  if (namespaceHits.length > 0 && (keyHits.length > 0 || valueHits.length > 0)) {
    return { namespaceHits, keyHits, valueHits };
  }
  return null;
}

function finishSearchSteps(iterator) {
  let step;
  do { step = iterator.next(); } while (!step.done);
  return step.value;
}
function* globalI18nResourceSteps(item, pages = {}, cache = new Map(), at = Date.now()) {
  const evidence = [];
  const seen = new Set();
  const locale = globalI18nWatchLocale(item);
  const recent = isRecentI18nRemoval(item, at);
  const sources = new Set(recent ? (item.pages || []).map(page => canonicalFrontendUrl(page.url || "")) : []);

  function addEvidence(type, page, detail, strength = "strong") {
    const url = page?.originalUrl || "";
    const key = `${type}:${canonicalFrontendUrl(url)}:${detail}`;
    if (seen.has(key)) return;
    seen.add(key);
    evidence.push({
      type,
      strength,
      pageLabel: url ? urlLabel(url) : "未知页面",
      url,
      detail,
      detectedAt: Date.now(),
    });
  }

  for (const page of Object.values(pages || {})) {
    yield;
    if (!page || (locale && frontendResourceLocale(page.originalUrl) !== locale)) continue;
    const pageText = page.textContent || "";
    const sourceStrings = page.i18nHash && !page.i18nMissCount && sources.has(canonicalFrontendUrl(page.originalUrl))
      && Object.keys(page.i18nStrings || {}).length ? page.i18nStrings : null;
    for (const change of item.changes || []) {
      if (isI18nChangeVisibleOnPage(change, "", pageText)) {
        addEvidence("visible_text", page, `${change.key}: ${frontendDisplaySnippet(i18nChangeValue(change), 100)}`, "strong");
      } else if (change.type === "removed" && sourceStrings && !Object.hasOwn(sourceStrings, change.key)) {
        addEvidence("resource_absent", page, change.key, "strong");
      }
    }
    for (const route of page.routes || []) {
      if (routeMatchesGlobalI18nWatch(route, item)) {
        const type = isApiOrEndpointRoute(route) ? "api_endpoint" : "route";
        addEvidence(type, page, route, "medium");
      }
    }
    let allStrings = cache.get(page);
    if (!allStrings) {
      allStrings = Object.values(page.assetContents || {}).flatMap(data => data?.strings || []);
      cache.set(page, allStrings);
    }
    const assetHit = assetStringsMatchGlobalI18nWatch(allStrings, item, cache);
    if (assetHit) {
      const parts = [];
      if (assetHit.namespaceHits.length) parts.push(`namespace=${assetHit.namespaceHits.join(",")}`);
      if (assetHit.keyHits.length) parts.push(`keys=${assetHit.keyHits.join(",")}`);
      if (assetHit.valueHits.length) parts.push(`values=${assetHit.valueHits.map(v => frontendDisplaySnippet(v, 50)).join(" | ")}`);
      addEvidence("asset_usage", page, parts.join("; "), "medium");
    }
  }

  return evidence;
}

function isGlobalI18nResourceEvidenceSufficient(evidence = []) {
  return evidence.some(e => e.strength === "strong");
}

function isRecentI18nRemoval(item, at) {
  const elapsed = at - (item.lastSeenAt || item.firstSeenAt || 0);
  return elapsed >= 0 && elapsed <= I18N_REMOVAL_EVIDENCE_MAX_AGE_MS;
}

function confirmedI18nChanges(item, evidence, at) {
  const changes = item.changes || [];
  const removed = changes.filter(change => change.type === "removed");
  if (removed.length) {
    const absentKeys = new Set(evidence.filter(e => e.type === "resource_absent" && e.strength === "strong").map(e => e.detail));
    if (!isRecentI18nRemoval(item, at) || !removed.every(change => absentKeys.has(change.key))) return false;
  }
  return removed.length === changes.length
    ? removed.length > 0
    : isGlobalI18nResourceEvidenceSufficient(evidence.filter(e => e.type !== "resource_absent"));
}

function effectiveI18nWatch(item) {
  return item.revertedKeys?.length
    ? { ...item, changes: item.changes.filter(change => !item.revertedKeys.includes(change.key)) }
    : item;
}

function buildGlobalI18nResourceConfirmNotification(item) {
  const namespace = namespaceLabel(item.primaryNamespace);
  const evidence = item.evidence || [];
  const strongCount = evidence.filter(e => e.strength === "strong").length;
  const elapsedMin = item.firstSeenAt ? Math.max(0, Math.round((Date.now() - item.firstSeenAt) / 60_000)) : 0;
  const lines = [
    cardStatus('healthy', `已确认 / 确认依据 ${evidence.length} 条（强证据 ${strongCount}）`),
    `命名空间：\`${namespace}\` / 确认耗时 ${elapsedMin} 分钟`,
    ...(item.locale ? [`语言：${item.locale === "zh-TW" ? "繁中" : "英文"}`] : []),
    `资源首次发现：${item.firstSeenAt ? formatBeijingTime(item.firstSeenAt) : "未知"}`,
  ];
  for (const e of evidence.slice(0, 12)) {
    const label = e.url ? `[${e.pageLabel}](${e.url})` : e.pageLabel;
    const typeLabel = {
      visible_text: "页面可见文案",
      route: "可访问路由信号",
      api_endpoint: "API 端点信号",
      static_asset: "静态资源代码信号",
      static_route: "静态资源路由信号",
      asset_usage: "JS 资源使用信号",
      resource_absent: "资源键已移除",
    }[e.type] || e.type;
    lines.push(`- ${typeLabel}：${label} — ${e.detail}`);
  }
  if (evidence.length > 12) lines.push(`- ... 还有 ${evidence.length - 12} 条依据`);
  lines.push("");
  lines.push(formatI18nChanges(item.changes || []));

  const fullDiff = buildFullDiffText(
    `${namespace} i18n 资源上线确认`,
    null,
    null,
    null,
    null,
    [],
    null,
    null,
    CONFIG.siteUrl,
    item.changes || [],
    { i18nTitle: `${namespace} i18n 资源上线确认`, affectedPages: item.pages || [] },
  );

  return {
    title: `前端功能上线确认：${namespace}`,
    content: lines.join("\n"),
    template: "red",
    fullDiff,
    url: CONFIG.siteUrl,
    pageLabel: `${namespace} 上线确认`,
    dedupeKey: `frontend:i18n-resource-confirmed:${item.key}`,
  };
}

function confirmGlobalI18nResourceWatches(state, pages = {}, options = {}) {
  return finishSearchSteps(globalI18nWatchSteps(state, pages, options));
}
async function confirmGlobalI18nResourceWatchesAsync(state, pages = {}, options = {}) {
  const iterator = globalI18nWatchSteps(state, pages, options);
  let deadline = Date.now() + 15;
  while (true) {
    const step = iterator.next();
    if (step.done) return step.value;
    if (Date.now() >= deadline) {
      await new Promise(resolve => setImmediate(resolve));
      deadline = Date.now() + 15;
    }
  }
}
function reconcileGlobalI18nReversals(pending, now) {
  const byChange = new Map(), reversed = new Map();
  for (const item of pending) {
    const locale = globalI18nWatchLocale(item);
    if (!locale || !Number.isFinite(item.firstSeenAt)) continue;
    for (const change of item.changes || []) {
      if (!["added", "removed"].includes(change.type) || item.revertedKeys?.includes(change.key)) continue;
      const key = JSON.stringify([locale, change.key, change.value]);
      if (!byChange.has(key)) byChange.set(key, { added: [], removed: [] });
      byChange.get(key)[change.type].push({ item, key: change.key });
    }
  }
  for (const group of byChange.values()) {
    if (!group.added.length || !group.removed.length) continue;
    for (const type of ["added", "removed"]) {
      const opposite = group[type === "added" ? "removed" : "added"];
      for (const { item, key } of group[type]) {
        if (!opposite.some(other => Math.abs(other.item.firstSeenAt - item.firstSeenAt) <= I18N_RESOURCE_SETTLE_MS)) continue;
        if (!reversed.has(item)) reversed.set(item, new Set(item.revertedKeys || []));
        reversed.get(item).add(key);
      }
    }
  }
  for (const [item, keys] of reversed) {
    item.revertedKeys = [...keys];
    if (item.changes.every(change => keys.has(change.key))) {
      item.status = "reverted";
      item.revertedAt = now;
    }
  }
  return reversed.size > 0;
}

function* globalI18nWatchSteps(state, pages = {}, { maxItems = Infinity, at = Date.now() } = {}) {
  const cache = new Map();
  const watch = ensureGlobalI18nResourceWatchState(state);
  const notifications = [];
  const pendingItems = [];
  let changed = false;
  for (const item of Object.values(watch)) {
    if (!item || item.status === "reverted") continue;
    if (item.status === "confirmed") {
      // Early deployments may have accepted one absence as proof of a full
      // batch. Keep the resource observation and reopen only that case.
      if (!item.evidence?.some(e => e.type === "resource_absent")) continue;
      const confirmedObservation = { ...effectiveI18nWatch(item), lastSeenAt: item.confirmedResourceSeenAt || item.lastSeenAt };
      if (confirmedI18nChanges(confirmedObservation, item.evidence, item.confirmedAt)) continue;
      Object.assign(item, { status: "pending", confirmedAt: 0, confirmationNotifiedAt: 0,
        evidence: item.evidence.filter(e => e.type !== "resource_absent") });
      delete item.confirmedResourceSeenAt;
      changed = true;
    }
    pendingItems.push(item);
  }
  if (reconcileGlobalI18nReversals(pendingItems, at)) changed = true;
  const pending = pendingItems.filter(item => item.status !== "reverted"
    && (!item.locale || at - (item.firstSeenAt || 0) >= I18N_RESOURCE_SETTLE_MS));
  const start = (state._globalI18nWatchCursor || 0) % Math.max(1, pending.length);
  const selected = [...pending.slice(start), ...pending.slice(0, start)].slice(0, maxItems);
  if (Number.isFinite(maxItems)) state._globalI18nWatchCursor = start + selected.length;
  for (const item of selected) {
    item.lastCheckedAt = at;
    const effective = effectiveI18nWatch(item);
    const evidence = [
      ...(yield* globalI18nResourceSteps(effective, pages, cache, at)),
      ...(yield* globalI18nStaticSteps(effective, state, cache)),
    ];
    if (!confirmedI18nChanges(effective, evidence, at)) {
      item.evidence = evidence;
      changed = true;
      continue;
    }
    item.status = "confirmed";
    item.confirmedAt = item.confirmedAt || at;
    if (evidence.some(e => e.type === "resource_absent")) item.confirmedResourceSeenAt = item.lastSeenAt || item.firstSeenAt;
    item.evidence = evidence;
    changed = true;
    if (!item.confirmationNotifiedAt) {
      item.confirmationNotifiedAt = at;
      notifications.push(buildGlobalI18nResourceConfirmNotification({ ...effective, evidence }));
    }
  }
  return { notifications, changed };
}

function canonicalStaticAssetPath(value = "") {
  const raw = String(value || "").split("?")[0].replace(/^\/+/, "");
  if (/^static\/.+\.(?:js|css)$/i.test(raw)) {
    return `/_next/${raw}`;
  }
  try {
    const url = new URL(value, CONFIG.siteUrl);
    if (url.origin !== CONFIG.siteUrl) return "";
    if (!/^\/_next\/static\/.+\.(?:js|css)$/i.test(url.pathname)) return "";
    return url.pathname;
  } catch {
    const path = String(value || "").split("?")[0];
    return /^\/_next\/static\/.+\.(?:js|css)$/i.test(path) ? path : "";
  }
}

function staticAssetUrl(path = "") {
  const canonical = canonicalStaticAssetPath(path);
  return canonical ? CONFIG.siteUrl + canonical : "";
}

function extractStaticAssetPathsFromText(text = "") {
  const paths = new Set();
  const re = /(?:https?:\/\/four\.meme)?((?:\/_next\/)?static\/[^"'<>)\s\\]+?\.(?:js|css))(?:\?[^"'<>)\s\\]*)?/gi;
  let m;
  while ((m = re.exec(String(text || ""))) !== null) {
    const path = canonicalStaticAssetPath(m[1]);
    if (path) paths.add(path);
  }
  return [...paths];
}

function staticAssetKind(path = "") {
  if (/\/_next\/static\/[^/]+\/_buildManifest\.js$/i.test(path)) return "build-manifest";
  if (/\/_next\/static\/[^/]+\/_ssgManifest\.js$/i.test(path)) return "ssg-manifest";
  if (/\/_next\/static\/chunks\/app\//i.test(path)) return "app-chunk";
  if (/\/_next\/static\/chunks\//i.test(path)) return "chunk";
  if (/\/_next\/static\/css\//i.test(path)) return "css";
  return "asset";
}

function extractRouteLikeStringsFromStaticStrings(strings = []) {
  return [...new Set((strings || [])
    .map(s => normalizeRouteString(s).split("?")[0])
    .filter(route => isTrackableRouteString(route) || isApiOrEndpointRoute(route))
  )].sort();
}

function buildStaticAssetSummary(path, data = {}) {
  const strings = Array.isArray(data.strings) ? data.strings : [];
  return {
    path,
    url: data.url || staticAssetUrl(path),
    kind: staticAssetKind(path),
    contentHash: data.contentHash || "",
    size: data.size || 0,
    strings,
    routes: extractRouteLikeStringsFromStaticStrings(strings),
    discoveredAt: Date.now(),
  };
}

function ensureFrontendStaticIndex(state) {
  if (!state._frontendStaticIndex) state._frontendStaticIndex = { assets: {}, lastUpdatedAt: 0 };
  const index = state._frontendStaticIndex;
  if (!index.assets) index.assets = {};
  if (!index.failedAssets) index.failedAssets = {};
  return index;
}

function isStaticAssetFailureCooling(index, path, now = Date.now()) {
  const failed = index?.failedAssets?.[path];
  return !!failed && Number(failed.retryAfter || 0) > now;
}

function trimStaticAssetFailures(index) {
  const entries = Object.entries(index.failedAssets || {});
  const max = CONFIG.frontendStaticIndex.maxFailedAssets;
  if (entries.length <= max) return false;
  entries
    .sort((a, b) => Number(a[1]?.lastFailAt || 0) - Number(b[1]?.lastFailAt || 0))
    .slice(0, entries.length - max)
    .forEach(([path]) => delete index.failedAssets[path]);
  return true;
}

function recordStaticAssetExpansionResults(state, attemptedPaths = [], contents = {}) {
  const index = ensureFrontendStaticIndex(state);
  const now = Date.now();
  const contentKeys = new Set(Object.keys(contents || {}).map(canonicalStaticAssetPath).filter(Boolean));
  let changed = false;

  for (const rawPath of attemptedPaths || []) {
    const path = canonicalStaticAssetPath(rawPath);
    if (!path) continue;
    if (contentKeys.has(path)) {
      if (index.failedAssets[path]) {
        delete index.failedAssets[path];
        changed = true;
      }
      continue;
    }
    const prev = index.failedAssets[path] || {};
    index.failedAssets[path] = {
      path,
      url: staticAssetUrl(path),
      count: (prev.count || 0) + 1,
      firstFailAt: prev.firstFailAt || now,
      lastFailAt: now,
      retryAfter: now + CONFIG.frontendStaticIndex.failureCooldownMs,
    };
    changed = true;
  }

  if (trimStaticAssetFailures(index)) changed = true;
  return changed;
}

function mergeStaticAssetIndexFromPages(state, pages = {}) {
  if (!CONFIG.frontendStaticIndex.enabled) return false;
  const index = ensureFrontendStaticIndex(state);
  let changed = false;

  for (const page of Object.values(pages || {})) {
    for (const path of page.assetFiles || []) {
      const canonical = canonicalStaticAssetPath(path);
      if (!canonical) continue;
      const data = page.assetContents?.[canonical] || page.assetContents?.[path] || {};
      const prev = index.assets[canonical];
      if (!prev || prev.contentHash !== (data.contentHash || '') || prev.size !== (data.size || 0)) {
        const summary = buildStaticAssetSummary(canonical, data);
        summary.strings = [...summary.strings];
        index.assets[canonical] = {
          ...prev,
          ...summary,
          seenOnPages: mergeGlobalI18nPages(prev?.seenOnPages || [], [{ key: canonicalFrontendUrl(page.originalUrl), label: urlLabel(page.originalUrl), url: page.originalUrl }]),
          lastSeenAt: Date.now(),
        };
        if (index.failedAssets?.[canonical]) delete index.failedAssets[canonical];
        changed = true;
      } else {
        const seenOnPages = mergeGlobalI18nPages(prev.seenOnPages || [], [{ key: canonicalFrontendUrl(page.originalUrl), label: urlLabel(page.originalUrl), url: page.originalUrl }]);
        if (seenOnPages.length !== (prev.seenOnPages || []).length) {
          index.assets[canonical] = { ...prev, seenOnPages, lastSeenAt: Date.now() };
          if (index.failedAssets?.[canonical]) delete index.failedAssets[canonical];
          changed = true;
        }
      }
    }
  }
  if (changed) index.lastUpdatedAt = Date.now();
  return changed;
}

function collectStaticAssetExpansionPaths(state, pages = {}) {
  if (!CONFIG.frontendStaticIndex.enabled) return [];
  const index = ensureFrontendStaticIndex(state);
  const known = new Set(Object.keys(index.assets || {}));
  const now = Date.now();
  for (const page of Object.values(pages || {})) {
    for (const path of page.assetFiles || []) {
      const canonical = canonicalStaticAssetPath(path);
      if (canonical) known.add(canonical);
    }
  }

  const candidates = [];
  const addCandidate = (path) => {
    const canonical = canonicalStaticAssetPath(path);
    if (!canonical || known.has(canonical)) return;
    if (isStaticAssetFailureCooling(index, canonical, now)) return;
    known.add(canonical);
    candidates.push(canonical);
  };

  for (const page of Object.values(pages || {})) {
    for (const path of page.assetFiles || []) {
      const canonical = canonicalStaticAssetPath(path);
      if (!canonical) continue;
      if (/\/_next\/static\/chunks\/(?:webpack|framework|main|app|pages)\b/i.test(canonical)) {
        for (const data of Object.values(page.assetContents || {})) {
          for (const discovered of extractStaticAssetPathsFromText((data?.strings || []).join("\n"))) {
            addCandidate(discovered);
          }
        }
      }
    }
    for (const discovered of extractStaticAssetPathsFromText(page.html || "")) addCandidate(discovered);
  }

  for (const asset of Object.values(index.assets || {})) {
    for (const discovered of extractStaticAssetPathsFromText((asset.strings || []).join("\n"))) addCandidate(discovered);
  }

  const buildIds = new Set();
  for (const path of known) {
    const m = path.match(/^\/_next\/static\/([^/]+)\//);
    if (m && !["chunks", "css", "media"].includes(m[1])) buildIds.add(m[1]);
  }
  for (const buildId of buildIds) {
    addCandidate(`/_next/static/${buildId}/_buildManifest.js`);
    addCandidate(`/_next/static/${buildId}/_ssgManifest.js`);
  }

  return candidates.slice(0, CONFIG.frontendStaticIndex.maxNewAssetsPerRun);
}

async function refreshFrontendStaticIndex(state, pages = {}, assetCache = null) {
  if (!CONFIG.frontendStaticIndex.enabled) return { changed: false, assetsFetched: 0 };
  let changed = mergeStaticAssetIndexFromPages(state, pages);
  let fetched = 0;

  for (let round = 0; round < CONFIG.frontendStaticIndex.maxRounds; round++) {
    const remaining = CONFIG.frontendStaticIndex.maxAssets - Object.keys(state._frontendStaticIndex?.assets || {}).length;
    if (remaining <= 0) break;
    const candidates = collectStaticAssetExpansionPaths(state, pages);
    if (candidates.length === 0) break;
    const selected = candidates.slice(0, remaining);
    const assetMap = new Map(selected.map(path => [path, staticAssetUrl(path)]));
    const contents = await downloadAssetContents(assetMap, assetCache);
    if (recordStaticAssetExpansionResults(state, selected, contents)) changed = true;
    const syntheticPages = {};
    for (const [path, data] of Object.entries(contents || {})) {
      syntheticPages[path] = {
        originalUrl: CONFIG.siteUrl,
        assetFiles: [path],
        assetContents: { [path]: data },
      };
      fetched++;
    }
    if (Object.keys(syntheticPages).length > 0) log(`[前端] 静态资源索引扩展：${Object.keys(syntheticPages).length} 个构建产物`);
    if (Object.keys(syntheticPages).length === 0) break;
    if (mergeStaticAssetIndexFromPages(state, syntheticPages)) changed = true;
  }

  return { changed, assetsFetched: fetched };
}

function detectGlobalI18nStaticEvidence(item, state = snapshot, cache = new Map()) {
  return finishSearchSteps(globalI18nStaticSteps(item, state, cache));
}
function* globalI18nStaticSteps(item, state = snapshot, cache = new Map()) {
  const index = state?._frontendStaticIndex;
  if (!index?.assets) return [];
  const evidence = [];
  const seen = new Set();
  const positive = (item.changes || []).filter(change => change.type !== "removed");
  if (!positive.length) return [];
  const { namespaces, keys, sampleValues } = globalI18nWatchKeywords({ ...item, changes: positive });

  function add(type, asset, detail, strength = "strong") {
    const key = `${type}:${asset.path}:${detail}`;
    if (seen.has(key)) return;
    seen.add(key);
    evidence.push({
      type,
      strength,
      pageLabel: asset.kind || "静态资源",
      url: asset.url || staticAssetUrl(asset.path),
      detail,
      detectedAt: Date.now(),
    });
  }

  for (const asset of Object.values(index.assets)) {
    yield;
    const strings = asset.strings || [];
    const search = i18nSearchIndex(strings, cache);
    const { lowerText } = search;
    const keyHits = keys.filter(key => lowerText.includes(String(key).toLowerCase())).slice(0, 5);
    if (!keyHits.length) continue;
    const normalizedText = search.normalizedText ??= normalizeI18nSearchText(lowerText);
    const valueHits = sampleValues.filter(value => normalizedText.includes(normalizeI18nSearchText(value))).slice(0, 5);
    const routeHits = (asset.routes || []).filter(route => routeMatchesGlobalI18nWatch(route, item)).slice(0, 5);
    const pathHit = namespaces.some(ns => ns && asset.path.toLowerCase().includes(ns.toLowerCase()));

    if (routeHits.length > 0 && keyHits.length > 0 && valueHits.length > 0) {
      add("static_route", asset, `routes=${routeHits.join(", ")}${keyHits.length ? `; keys=${keyHits.join(",")}` : ""}`, "strong");
    } else if (pathHit && keyHits.length > 0 && valueHits.length > 0) {
      add("static_asset", asset, `${asset.path}${keyHits.length ? `; keys=${keyHits.join(",")}` : ""}${valueHits.length ? `; values=${valueHits.map(v => frontendDisplaySnippet(v, 50)).join(" | ")}` : ""}`, "strong");
    } else if (keyHits.length >= 2 || (keyHits.length > 0 && valueHits.length > 0)) {
      add("static_asset", asset, `keys=${keyHits.join(",")}${valueHits.length ? `; values=${valueHits.map(v => frontendDisplaySnippet(v, 50)).join(" | ")}` : ""}`, "medium");
    }
  }

  return evidence;
}

function formatI18nChangesForFullDiff(changes, title = "i18n 国际化字符串变更") {
  if (!changes?.length) return "";
  const added = changes.filter(c => c.type === "added");
  const modified = changes.filter(c => c.type === "modified");
  const removed = changes.filter(c => c.type === "removed");
  const lines = [
    `[ ${title} ]`,
    `  统计: 新增 ${added.length} | 修改 ${modified.length} | 删除 ${removed.length}`,
  ];

  if (added.length > 0) {
    lines.push("");
    lines.push("--- 新增翻译 ---");
    for (const c of added) lines.push(`  + ${c.key}: ${c.value}`);
  }
  if (modified.length > 0) {
    lines.push("");
    lines.push("--- 修改翻译 ---");
    for (const c of modified) {
      lines.push(`  ~ ${c.key}`);
      lines.push(`    - ${c.oldValue}`);
      lines.push(`    + ${c.newValue}`);
    }
  }
  if (removed.length > 0) {
    lines.push("");
    lines.push("--- 删除翻译 ---");
    for (const c of removed) lines.push(`  - ${c.key}: ${c.value}`);
  }
  return lines.join("\n");
}

function buildGlobalI18nResourceNotification(group) {
  const normalized = normalizeGlobalI18nResourceGroup(group);
  const pages = normalized.pages;
  const pageCount = pages.length;
  const namespaceText = normalized.namespaces.length > 0
    ? normalized.namespaces.map(ns => `\`${namespaceLabel(ns)}\``).join("、")
    : "`global`";
  const title = pageCount > 1
    ? `前端 i18n 资源变更（影响 ${pageCount} 页）`
    : `前端 i18n 资源变更：${pages[0]?.label || "全局资源"}`;
  const lines = [
    cardStatus('warning', '仅资源变更 / 已入上线确认队列'),
    `命名空间：${namespaceText}`,
    "翻译来自 Next streaming resources。后续将通过页面文案、路由/API 或 JS 使用信号核验。",
    "",
  ];
  if (pageCount > 0) {
    lines.push(`**关联页面：** ${pageCount} 个`);
    for (const p of pages) lines.push(`- ${p.url ? pageLink(p.url, p.label) : diffSnippet(p.label)}`);
    lines.push("");
  }
  lines.push(formatI18nChanges(normalized.changes));

  const fullDiff = buildFullDiffText(
    "全局 i18n 资源",
    null,
    null,
    null,
    null,
    [],
    null,
    null,
    CONFIG.siteUrl,
    normalized.changes,
    { i18nTitle: "全局 i18n 资源变更", affectedPages: pages },
  );

  return {
    title,
    content: lines.join("\n"),
    template: "orange",
    fullDiff,
    url: CONFIG.siteUrl,
    pageLabel: "全局 i18n 资源",
    dedupeKey: `frontend:i18n-resource:${normalized.signature}${normalized.locale ? `:${normalized.locale}` : ""}`,
  };
}

function frontendRouteActionToken(url) {
  return md5(`${canonicalFrontendUrl(url)}:${process.env.FEISHU_APP_SECRET || process.env.FEISHU_APP_ID || "fourmeme"}`).slice(0, 16);
}

function buildFrontendNewPageNotification(page) {
  const label = urlLabel(page.originalUrl);
  const fileCount = (page.assetFiles || []).length;
  const textLen = (page.textContent || "").length;
  const i18nCount = page.i18nStrings ? Object.keys(page.i18nStrings).length : 0;
  const routeCount = (page.routes || []).length;
  const lines = [
    `**页面：${label}**`,
    `链接：${pageLink(page.originalUrl, "查看页面")}`,
    "",
    "**类型：前端新路由发现**",
    `已抓取页面结构，但尚未加入前端监控池。发送 \`route add ${page.originalUrl}\` 加入监控，或发送 \`route ignore ${page.originalUrl}\` 忽略。`,
    `确认加入后，脚本会在下一轮前端检查建立基线，并按每 ${CONFIG.intervals.frontend / 1000}s 检查页面变化。`,
    "",
    `资源文件：${fileCount} 个`,
    `页面文案：${textLen} 字`,
    `i18n：${i18nCount} 条`,
    `路由/端点：${routeCount} 个`,
  ];
  const preview = frontendDisplaySnippet(page.textContent || "", 240);
  if (preview) {
    lines.push("");
    lines.push("**页面文案预览：**");
    lines.push(preview);
  }
  return {
    title: `前端新路由发现：${label}`,
    content: lines.join("\n"),
    compactContent: [
      `## 📍 ${pageLink(page.originalUrl, label)}`,
      cardStatus('warning', '已抓取 / 尚未加入前端监控池'),
      `加入：\`route add ${page.originalUrl}\`\n忽略：\`route ignore ${page.originalUrl}\``,
      `资源 ${fileCount} / 文案 ${textLen} 字 / 翻译 ${i18nCount} / 路由与端点 ${routeCount}`,
      `加入后下一轮建基线，检查间隔 ${CONFIG.intervals.frontend / 1000} 秒。`,
      preview || null,
    ].filter(Boolean).join("\n"),
    template: "orange",
    url: page.originalUrl,
    pageLabel: label,
    dedupeKey: `frontend:new-page:${canonicalFrontendUrl(page.originalUrl)}`,
  };
}

function groupActivityRouteNotifications(notifications) {
  const groups = new Map();
  for (const notification of notifications) {
    const path = new URL(notification.url).pathname;
    const event = path.match(/^\/(?:en|zh-TW)\/((?:presale|competition)\/\d+)$/)?.[1];
    const key = event || notification.url;
    const group = groups.get(key) || [];
    group.push(notification);
    groups.set(key, group);
  }
  return [...groups.values()].map(([first, ...peers]) => {
    if (!peers.length) return first;
    const all = [first, ...peers];
    return { ...first, content: all.map(n => n.content).join('\n\n---\n\n'),
      compactContent: first.compactContent ? all.map(n => n.compactContent ?? n.content).join('\n\n') : undefined };
  });
}

/* ── 路由/端点发现 ── */

const assetRouteCache = new Map();
function extractRouteSignals(html, assetContents, nextData, hrefs) {
  const pageRoutes = new Set();
  const apiEndpoints = new Set();

  // 1. 从已解析的 __NEXT_DATA__ 中提取页面路由和 manifest
  if (nextData) {
    if (nextData.page) {
      const pageRoute = normalizeRouteString(nextData.page).split("?")[0];
      if (isTrackableRouteString(pageRoute)) pageRoutes.add(pageRoute);
    }
    if (nextData.props?.pageProps?.pages) {
      for (const p of nextData.props.pageProps.pages) {
        const pageRoute = normalizeRouteString(p).split("?")[0];
        if (isTrackableRouteString(pageRoute)) pageRoutes.add(pageRoute);
      }
    }
  }

  // 2. 从 HTML 中提取内部链接（排除静态资源路径）
  for (const href of hrefs ?? extractHrefRoutesFromHtml(html)) {
    const path = normalizeRouteString(href).split("?")[0];
    if (isTrackableRouteString(path)) {
      pageRoutes.add(path);
    }
  }

  // 3. 从 JS 资源字符串中提取路由模式和 API 端点
  if (assetContents) {
    for (const [, data] of Object.entries(assetContents)) {
      if (!data.strings) continue;
      let signals = data.contentHash && assetRouteCache.get(data.contentHash);
      if (signals) reuseMetrics.routes++;
      else {
        signals = extractAssetRoutes(data.strings);
        if (data.contentHash) {
          if (assetRouteCache.size >= 384) assetRouteCache.delete(assetRouteCache.keys().next().value);
          assetRouteCache.set(data.contentHash, signals);
        }
      }
      for (const route of signals.routes) pageRoutes.add(route);
      for (const endpoint of signals.endpoints) apiEndpoints.add(endpoint);
    }
  }

  function extractAssetRoutes(strings) {
    const pageRoutes = new Set(), apiEndpoints = new Set();
    for (const s of strings) {
      const normalized = normalizeRouteString(s);
      if (!normalized) continue;
      // API 端点: /api/xxx, /meme-api/xxx, /mapi/xxx, /v1/xxx, /blog/v1/xxx
      if (isApiOrEndpointRoute(normalized) && normalized.length < 220) {
        apiEndpoints.add(normalized);
        continue;
      }
      // Next.js 页面路由: /xxx or /xxx/[param]
      if (/^\/[a-zA-Z][\w-]*(\/[\w[\]-]*)*$/.test(normalized) && normalized.length < 100 && isTrackableRouteString(normalized)) {
        pageRoutes.add(normalized);
      }
    }
    return { routes: pageRoutes, endpoints: apiEndpoints };
  }

  const routes = [...pageRoutes].sort();
  const endpoints = [...apiEndpoints].sort();
  return {
    routes,
    endpoints,
    combined: [...new Set([...routes, ...endpoints])].sort(),
  };
}

function sanitizeRouteListForDiff(routes) {
  return [...new Set((routes || [])
    .map(route => normalizeRouteString(route).split("?")[0].replace(/\/+$/, "") || "/")
    .filter(route => isApiOrEndpointRoute(route) || isTrackableRouteString(route))
  )].sort();
}

function collectFrontendRouteUnion(pages = {}) {
  const routes = new Set();
  for (const page of Object.values(pages || {})) {
    for (const route of sanitizeRouteListForDiff(page?.routes || [])) routes.add(route);
  }
  return [...routes].sort();
}

function frontendPagesReferencingRoutes(pages = {}, routes = []) {
  const targets = new Set(routes || []);
  if (targets.size === 0) return [];
  const result = [];
  for (const page of Object.values(pages || {})) {
    const pageRoutes = sanitizeRouteListForDiff(page?.routes || []);
    if (!pageRoutes.some(route => targets.has(route))) continue;
    const url = canonicalFrontendUrl(page?.originalUrl || "");
    result.push({ label: url ? urlLabel(url) : "未知页面", url });
  }
  return compactFrontendUrlList(result);
}

function reconcileGlobalFrontendRoutes(state, oldPages = {}, newPages = {}) {
  const effectivePages = { ...(oldPages || {}), ...(newPages || {}) };
  const currentRoutes = collectFrontendRouteUnion(effectivePages);
  const currentSet = new Set(currentRoutes);
  const stableRoutes = sanitizeRouteListForDiff(
    Array.isArray(state?._frontendGlobalRoutes)
      ? state._frontendGlobalRoutes
      : collectFrontendRouteUnion(oldPages),
  );
  const stableSet = new Set(stableRoutes);
  const added = currentRoutes.filter(route => !stableSet.has(route));
  const pending = state?._frontendGlobalRoutePendingRemovals && typeof state._frontendGlobalRoutePendingRemovals === "object"
    ? { ...state._frontendGlobalRoutePendingRemovals }
    : {};
  const removed = [];
  const confirmedRemovedPages = [];
  let stateChanged = added.length > 0;
  const now = Date.now();

  for (const route of stableRoutes) {
    if (currentSet.has(route)) {
      if (pending[route]) {
        delete pending[route];
        stateChanged = true;
        log(`[前端路由] ${route} 已恢复，取消移除确认`);
      }
      continue;
    }
    const prev = pending[route] || {};
    const count = (Number(prev.count) || 0) + 1;
    const sourcePages = Array.isArray(prev.pages) && prev.pages.length > 0
      ? prev.pages
      : frontendPagesReferencingRoutes(oldPages, [route]);
    pending[route] = {
      count,
      firstSeenAt: prev.firstSeenAt || now,
      lastSeenAt: now,
      pages: sourcePages,
    };
    stateChanged = true;
    if (count >= CONFIG.frontendRouteRemovalConfirmRuns) {
      removed.push(route);
      confirmedRemovedPages.push(...sourcePages);
      delete pending[route];
    }
  }

  for (const route of Object.keys(pending)) {
    if (!stableSet.has(route) || currentSet.has(route)) {
      delete pending[route];
      stateChanged = true;
    }
  }

  const removedSet = new Set(removed);
  const nextStableRoutes = [...new Set([
    ...stableRoutes.filter(route => !removedSet.has(route)),
    ...added,
  ])].sort();
  if (!jsonEqual(state?._frontendGlobalRoutes || [], nextStableRoutes)) stateChanged = true;
  state._frontendGlobalRoutes = nextStableRoutes;
  state._frontendGlobalRoutePendingRemovals = pending;

  return {
    added,
    removed,
    stateChanged,
    currentRoutes,
    addedPages: frontendPagesReferencingRoutes(effectivePages, added),
    removedPages: compactFrontendUrlList(confirmedRemovedPages),
  };
}

function buildGlobalFrontendRouteNotification(change = {}) {
  const routeDiff = { added: change.added || [], removed: change.removed || [] };
  if (routeDiff.added.length === 0 && routeDiff.removed.length === 0) return null;
  const lines = [
    "页面与前端资源引用变化，不代表对应功能或 API 已下线。真实 API 状态由独立探针确认。",
  ];
  for (const [kind, routes, label] of [['added', routeDiff.added, '新增'], ['removed', routeDiff.removed, '确认消失']]) {
    if (!routes.length) continue;
    lines.push(cardStatus(kind, `${label} ${routes.length} 项引用`));
    for (const route of routes) lines.push(`${isApiOrEndpointRoute(route) ? 'API 引用' : '页面路由'}${label}：${route}`);
  }
  const pages = compactFrontendUrlList([...(change.addedPages || []), ...(change.removedPages || [])]);
  if (pages.length > 0) {
    lines.push("", `**关联页面：${pages.length} 个**`);
    for (const page of pages) lines.push(page.url ? pageLink(page.url, page.label) : page.label);
  }
  const signature = md5(JSON.stringify({
    added: [...routeDiff.added].sort(),
    removed: [...routeDiff.removed].sort(),
  }));
  return {
    title: "前端全站路由/API 引用变更",
    content: lines.join("\n"),
    template: "orange",
    fullDiff: buildFullDiffText(
      "全站路由/API 引用",
      null,
      null,
      routeDiff,
      null,
      [],
      null,
      null,
      CONFIG.siteUrl,
      null,
      { affectedPages: pages },
    ),
    url: CONFIG.siteUrl,
    dedupeKey: `frontend:global-routes:${signature}`,
    skipAi: true,
  };
}

/**
 * 第一层：纯 HTML 解析，零网络请求。
 * 从 HTML 中提取所有可离线分析的特征（资源文件列表、文案、nextData 等）。
 * 类似 Flap 的 extractPageFeatures()。
 */
const documentCache = new Map();
function extractPageFeatures(html, url, htmlHash = md5(html)) {
  const baseUrl = new URL(url).origin;
  const features = {
    assetFiles: [],   // 排序后的资源路径列表（不含 query）
    assetHash: null,  // 资源路径列表的 md5（轻量级变更检测）
    assetUrlMap: new Map(), // filename -> full url（供后续下载用）
    contentHash: null,
    textContent: null,
    nextData: null,
    nextDataHash: null,
    html,             // 保留原始 HTML 供路由提取等用
    htmlHash,
  };

  // __NEXT_DATA__
  features.nextData = extractNextData(html);
  if (features.nextData) features.nextDataHash = stableJsonHash(features.nextData);

  // 资源文件列表（从 HTML 标签提取，支持 _next/static 和 CDN 路径）
  const assetMatches = html.matchAll(/(?:src|href)=["']((?:https?:\/\/[^"']*?)?\/\_next\/static\/[^"']+\.(?:js|css)(?:\?[^"']*)?)["']/g);
  const pathSet = new Set();
  for (const m of assetMatches) {
    const raw = m[1];
    const fullUrl = raw.startsWith("http") ? raw : baseUrl + raw;
    const parsed = new URL(fullUrl);
    parsed.hash = "";
    const path = parsed.pathname;
    pathSet.add(path);
    features.assetUrlMap.set(path, parsed.href);
  }
  features.assetFiles = [...pathSet].sort();
  features.assetHash = md5(features.assetFiles.join("\n"));

  // 页面文案
  const ranking = /\/ranking\/?$/.test(new URL(url).pathname);
  if (ranking) features.rankingTextVersion = 1;
  // Key only the text/link pass. The complete HTML still feeds the build,
  // Next data, asset and i18n checks. Keep the current hidden challenge URL.
  const challenge = html.match(/<body><a href="(https:\/\/four\.meme\/cdn-cgi\/content\?id=[\w.-]+)" aria-hidden="true"/)?.[1];
  const markup = html.replace(/<script\b[^<>]*>[\s\S]*?<\/script>/gi, '<script></script>')
    .replace(/<meta name="(?:sentry-trace|baggage)" content="[^"<>]*"\s*\/?>/gi, '<meta>')
    .replace(/(<body><a href="https:\/\/four\.meme\/cdn-cgi\/content\?id=)[\w.-]+(" aria-hidden="true")/, '$1$2');
  const key = md5(markup);
  const cached = documentCache.get(url);
  if (cached?.key === key && cached.hasChallenge === Boolean(challenge)) {
    reuseMetrics.documents++;
    features.hrefs = [...cached.hrefs];
    if (challenge) features.hrefs[0] = challenge;
    features.textContent = cached.text;
  } else {
    let parsed;
    try { parsed = parseHTML(html); } catch { /* Both extractors have independent fallbacks. */ }
    // Collect links before removing hidden elements and market rows.
    features.hrefs = extractHrefRoutesFromHtml(html, parsed);
    features.textContent = extractTextContent(html, ranking, parsed);
    if (parsed && features.textContent.length <= 65536 && (!challenge || features.hrefs[0] === challenge)) {
      if (documentCache.size >= 64) documentCache.delete(documentCache.keys().next().value);
      documentCache.set(url, { key, hasChallenge: Boolean(challenge), hrefs: [...features.hrefs], text: features.textContent });
    }
  }
  features.contentHash = md5(features.textContent);

  return features;
}

function validateFrontendPageFeatures(url, html, features) {
  const text = features?.textContent || "";
  if (/Due to your current location,\s*access to our services is restricted/i.test(text)) {
    const err = new Error("页面返回地区限制提示，拒绝更新前端快照");
    err.transient = true;
    throw err;
  }
  if (/(access denied|forbidden|cf-ray|captcha|verify you are human)/i.test(text) && (features?.assetFiles || []).length === 0) {
    const err = new Error("页面疑似风控/拦截页，拒绝更新前端快照");
    err.transient = true;
    throw err;
  }
  if ((features?.assetFiles || []).length < 5) {
    const err = new Error(`页面资源数量异常(${(features?.assetFiles || []).length})，可能不是正常 Next.js 页面`);
    err.transient = true;
    throw err;
  }
  if (html.length < 1000) {
    const err = new Error(`响应过短(${html.length} 字节)，拒绝更新前端快照`);
    err.transient = true;
    throw err;
  }
}

function isAssetDownloadComplete(assetUrlMap, assetContents) {
  if (!assetUrlMap?.size) return false;
  return [...assetUrlMap].every(([assetKey, url]) => {
    const cached = assetContents?.[assetKey];
    return Boolean(cached?.url && cached.url === url);
  });
}

function sameStaticAssetResource(cachedUrl, currentUrl) {
  if (!cachedUrl || !currentUrl) return false;
  try {
    const cached = new URL(cachedUrl);
    const current = new URL(currentUrl);
    for (const url of [cached, current]) url.searchParams.delete("dpl");
    return cached.origin === current.origin && cached.pathname === current.pathname && cached.search === current.search;
  } catch {
    return false;
  }
}

function planFrontendAssetRefresh(assetUrlMap, oldFeatures = null, requestContext = {}) {
  const reusable = {};
  const downloads = new Map();
  const available = {
    ...(oldFeatures?.assetContents || {}),
    ...(oldFeatures?.assetDownloadPending || {}),
  };
  for (const [assetKey, url] of assetUrlMap || []) {
    const cached = available[assetKey];
    if (sameStaticAssetResource(cached?.url, url)) {
      reusable[assetKey] = cached.url === url ? cached : { ...cached, url };
    } else {
      downloads.set(assetKey, { url, previous: null, ...requestContext });
    }
  }
  return { reusable, downloads };
}

function summarizeAssetDownloadFailures(failures = []) {
  const counts = new Map();
  for (const failure of failures) {
    const reason = failure?.reason || "未知错误";
    counts.set(reason, (counts.get(reason) || 0) + 1);
  }
  return [...counts.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([reason, count]) => `${reason} ${count} 个`)
    .join("；");
}

function logFrontendAssetWarning(url, { requested, expected, available, failures }, now = Date.now(), logger = log) {
  assertFrontendActive();
  const label = urlLabel(url);
  if (!failures?.length) {
    frontendAssetWarningState.delete(label);
    return false;
  }
  const failureSummary = summarizeAssetDownloadFailures(failures);
  const firstFailure = failures.find(failure => failure?.url) || failures[0];
  const firstDetail = firstFailure
    ? `｜首项 ${firstFailure.filename || "未知资源"}：${firstFailure.message || firstFailure.reason || "下载失败"}${firstFailure.url ? `｜${firstFailure.url}` : ""}`
    : "";
  const signature = `${requested}/${expected}:${available}:${failureSummary}:${firstFailure?.url || ""}:${firstFailure?.message || ""}`;
  const previous = frontendAssetWarningState.get(label);
  if (previous?.signature === signature && now - previous.loggedAt < FRONTEND_ASSET_WARNING_COOLDOWN_MS) return false;
  frontendAssetWarningState.set(label, { signature, loggedAt: now });
  logger(`  [${label}] 新资源下载未完成 ${requested - failures.length}/${requested}｜全量缓存 ${available}/${expected}｜${failureSummary}${firstDetail}；保留旧快照，下轮只重试失败资源`);
  return true;
}

async function runLimited(taskFactories, limit) {
  const results = new Array(taskFactories.length);
  let next = 0;
  async function worker() {
    while (next < taskFactories.length) {
      assertFrontendActive();
      const idx = next++;
      try {
        results[idx] = { status: "fulfilled", value: await taskFactories[idx]() };
      } catch (reason) {
        results[idx] = { status: "rejected", reason };
      }
    }
  }
  const workers = Array.from({ length: Math.max(1, Math.min(limit, taskFactories.length)) }, worker);
  await Promise.all(workers);
  assertFrontendActive();
  return results;
}

function frontendPageQuality(page) {
  if (!page) return -1;
  return (page.assetFiles?.length || 0)
    + Object.keys(page.assetContents || {}).length
    + (page.i18nStrings ? Math.min(20, Object.keys(page.i18nStrings).length / 20) : 0)
    + (page.routes?.length || 0) / 10
    + ((page.textContent || "").length > 100 ? 5 : 0);
}

function chooseBetterFrontendPage(existing, candidate) {
  if (!existing) return candidate;
  if (!candidate) return existing;
  if (frontendPageQuality(candidate) > frontendPageQuality(existing)) return candidate;
  log(`[前端] 同一 canonical key 重复抓取，保留质量更高的结果：${urlLabel(existing.originalUrl || candidate.originalUrl)}`);
  return existing;
}

/**
 * 抓取单个页面：HTML 解析 + 按需下载资源。
 * oldFeatures: 上一轮的快照数据（用于 assetHash 比对决定是否跳过下载）
 */
async function fetchFrontendData(url, oldFeatures = null, assetCache = null) {
  frontendStage('html');
  let features = null;
  const startedAt = Date.now();
  const pageUserAgent = PROCESS_BROWSER_UA;
  try {
    const headers = browserHeaders(pageUserAgent);
    // 有未完成资源时必须重新取得 HTML 中的资源清单，不能被 304 短路掉重试。
    if (!oldFeatures?.assetDownloadPending) {
      if (oldFeatures?.htmlEtag) headers["If-None-Match"] = oldFeatures.htmlEtag;
      if (oldFeatures?.htmlLastModified) headers["If-Modified-Since"] = oldFeatures.htmlLastModified;
    }
    const res = await fetchSafe(url, { headers });
    if (res.status === 304 && oldFeatures) {
      return {
        data: {
          ...oldFeatures,
          fetchMeta: { status: 304, durationMs: Date.now() - startedAt, reused: true },
        },
        error: null,
      };
    }
    if (!res.ok) throw new Error(`HTTP ${res.status} ${res.statusText}`);
    const html = await res.text();
    if (html.length < 1000) throw new Error(`响应过短（${html.length} 字节），可能被拦截`);

    frontendRenderMonitor.confirmSource(url, html, res);
    const htmlHash = md5(html);
    if (oldFeatures?.htmlHash && oldFeatures.htmlHash === htmlHash && !oldFeatures.assetDownloadPending) {
      return {
        data: {
          ...oldFeatures,
          htmlEtag: res.headers.get("etag") || oldFeatures.htmlEtag || "",
          htmlLastModified: res.headers.get("last-modified") || oldFeatures.htmlLastModified || "",
          fetchMeta: { status: res.status, durationMs: Date.now() - startedAt, reused: true, reason: "htmlHash" },
        },
        error: null,
      };
    }

    // 第一层：纯解析
    features = extractPageFeatures(html, url, htmlHash);
    features.htmlEtag = res.headers.get("etag") || "";
    features.htmlLastModified = res.headers.get("last-modified") || "";
    features.fetchMeta = { status: res.status, durationMs: Date.now() - startedAt };
    validateFrontendPageFeatures(url, html, features);
    features.contentQuality = pageContentQuality(url, features.textContent);
  } catch (err) {
    if (classifyFetchFailure(err) !== 'backoff') log(`  [${urlLabel(url)}] HTML 抓取失败：${err.message}`);
    return { data: null, error: { url, reason: classifyFetchFailure(err), message: err.message || String(err), durationMs: Date.now() - startedAt } };
  }

  // A valid HTTP response can contain only the SSR loading shell. Keep the
  // previous usable body while still comparing fresh JS/i18n; rendered DOM has
  // its own baseline, health and transaction in frontendRender.
  if (features.contentQuality === "shell" && oldFeatures?.textContent && pageContentQuality(url, oldFeatures.textContent) === "complete") {
    features.textContent = oldFeatures.textContent;
    features.contentHash = oldFeatures.contentHash;
  }

  // 第二层：按需下载资源（仅当 assetHash 变化时）
  const baseUrl = new URL(url).origin;
  if (shouldReuseFrontendAssetContents(url, oldFeatures, features)) {
    // assetHash 未变 → 复用缓存，跳过下载
    features.assetContents = oldFeatures.assetContents;
    delete features.assetDownloadPending;
    delete features.assetDownloadPendingRefs;
    logFrontendAssetWarning(url, { requested: 0, expected: features.assetUrlMap?.size || 0, available: Object.keys(features.assetContents || {}).length, failures: [] });
    // i18n: 每次都从 streaming HTML 重新提取，因为 i18n 可能随 SSR 内容变化而非静态资源变化
    try {
      let i18nResult = extractI18nFromStreamingHtml(features.html);
      if (!i18nResult && (!oldFeatures.i18nHash || (oldFeatures.i18nMissCount || 0) + 1 >= readPositiveIntEnv("FOURMEME_I18N_REUSE_MAX_MISSES", 3))) {
        i18nResult = await fetchI18nStrings(features.assetUrlMap, baseUrl);
      }
      const freshI18n = applyI18nResult(features, i18nResult, oldFeatures);
      if (freshI18n) {
        logI18nExtractionResult(oldFeatures, i18nResult);
      } else if (features.i18nMissCount >= readPositiveIntEnv("FOURMEME_I18N_REUSE_MAX_MISSES", 3)) {
        log(`  [i18n] 连续 ${features.i18nMissCount} 次未提取到 i18n，不再无限复用旧缓存`);
      }
    } catch (err) { log(`  [i18n] 提取异常（非致命）：${err.message}`); }
  } else {
    // assetHash 变了（或首次）→ 复用未变化资源，仅下载新增或 URL 变化的资源。
    try {
      const refresh = planFrontendAssetRefresh(features.assetUrlMap, oldFeatures, {
        referer: url,
        userAgent: pageUserAgent,
      });
      const downloaded = await downloadAssetContents(refresh.downloads, assetCache, { diagnostics: true });
      const merged = { ...refresh.reusable, ...downloaded.contents };
      if (!isAssetDownloadComplete(features.assetUrlMap, merged)) {
        const expected = features.assetUrlMap?.size || 0;
        logFrontendAssetWarning(url, {
          requested: refresh.downloads.size,
          expected,
          available: Object.keys(merged).length,
          failures: downloaded.failures,
        });
        if (oldFeatures?.assetContents && Object.keys(oldFeatures.assetContents).length > 0) {
          features.assetContents = oldFeatures.assetContents;
          features.assetDownloadPending = {};
          for (const [assetKey, data] of Object.entries(oldFeatures.assetDownloadPending || {})) {
            const currentUrl = features.assetUrlMap.get(assetKey);
            if (currentUrl && data?.url === currentUrl) features.assetDownloadPending[assetKey] = data;
          }
          Object.assign(features.assetDownloadPending, downloaded.contents);
          features.assetContentHash = oldFeatures.assetContentHash || frontendAssetContentsHash(oldFeatures.assetContents);
          features.assetHash = oldFeatures.assetHash || features.assetHash;
          features.assetFiles = oldFeatures.assetFiles || features.assetFiles;
        } else {
          throw new Error(`资源下载不完整 ${Object.keys(merged).length}/${expected}`);
        }
      } else {
        features.assetContents = merged;
        delete features.assetDownloadPending;
        delete features.assetDownloadPendingRefs;
        logFrontendAssetWarning(url, { requested: 0, expected: features.assetUrlMap?.size || 0, available: Object.keys(merged).length, failures: [] });
      }
    } catch (err) {
      features.assetContents = null;
      log(`  [${urlLabel(url)}] 资源下载异常：${err.message}`);
      return { data: null, error: { url, reason: classifyFetchFailure(err), message: err.message || String(err), durationMs: Date.now() - startedAt } };
    }
    // 提取 i18n（优先从 streaming HTML 中直接获取中文翻译）
    try {
      let i18nResult = extractI18nFromStreamingHtml(features.html);
      if (!i18nResult) {
        // fallback: 尝试从 JS chunk 中提取
        i18nResult = await fetchI18nStrings(features.assetUrlMap, baseUrl);
      }
      if (applyI18nResult(features, i18nResult, oldFeatures)) {
        logI18nExtractionResult(oldFeatures, i18nResult);
      }
    } catch (err) { log(`  [i18n] 提取异常（非致命）：${err.message}`); }
  }

  // 提取路由/端点（利用 HTML + nextData，assetContents 为可选增强）
  const routeSignals = extractRouteSignals(features.html, features.assetContents, features.nextData, features.hrefs);
  delete features.hrefs;
  features.pageRoutes = routeSignals.routes;
  features.apiEndpoints = routeSignals.endpoints;
  features.routes = routeSignals.combined;
  features.assetContentHash = frontendAssetContentsHash(features.assetContents);
  const createTokenSignals = extractCreateTokenSignals(features, url);
  if (createTokenSignals) {
    features.createTokenSignals = createTokenSignals;
    features.createTokenSignalHash = md5(JSON.stringify(createTokenSignals));
  }

  // 清除不需要持久化的大字段
  delete features.html;
  delete features.assetUrlMap; // Map 不可序列化

  return { data: features, error: null };
}

/**
 * 并行扫描所有监控页面（加随机延迟错开请求，降低同一 IP 并发触发风控的风险）
 * oldPages: 上一轮的快照（用于 assetHash 缓存决策）
 */
async function fetchAllFrontendData(oldPages = {}, urls = getFrontendMonitorUrls(), assetCache = null) {
  const pages = {};
  const failedUrls = [];
  const failedDetails = [];
  const limit = readPositiveIntEnv("FOURMEME_FRONTEND_HTML_CONCURRENCY", 6);
  const tasks = urls.map((url, i) => async () => {
    // Stagger the initial wave only. The shared per-host limiter also
    // spaces subsequent starts without sleeping inside every worker slot.
    if (i < limit) await sleep(i * 300);
      const key = urlToKey(url);
      const oldFeatures = oldPages[key] || null;
      const { data, error } = await fetchFrontendData(url, oldFeatures, assetCache);
      if (!data) {
        failedUrls.push(url);
        failedDetails.push(error || { url, reason: "error", message: "unknown" });
        return { key, data: null };
      }
      return { key, data: { ...data, originalUrl: url } };
  });
  const results = await runLimited(tasks, limit);
  for (const r of results) {
    if (r.status === "fulfilled" && r.value.data) {
      pages[r.value.key] = chooseBetterFrontendPage(pages[r.value.key], r.value.data);
    }
  }
  return { pages, failedUrls, failedDetails };
}

async function fetchFrontendDataWithDiscovery(oldPages = {}) {
  frontendStage('pages');
  const assetCache = new Map();
  const baseUrls = getFrontendMonitorUrls();
  const result = await fetchAllFrontendData(oldPages, baseUrls, assetCache);
  const discoveryPages = { ...result.pages };
  const knownUrls = new Set([
    ...baseUrls,
    ...Object.values(discoveryPages).map(p => p.originalUrl),
  ].map(canonicalFrontendUrl));
  const pendingRoutePages = [];
  const allDiscoveredUrls = [];

  for (let depth = 0; depth < 2; depth++) {
    const discoveredUrls = discoverFrontendUrlsFromPages(discoveryPages, [...knownUrls]);
    if (discoveredUrls.length === 0) break;
    log(`[前端] 从路由发现 ${discoveredUrls.length} 个新页面，发送待确认通知：${discoveredUrls.map(urlLabel).join(", ")}`);
    for (const url of discoveredUrls) knownUrls.add(canonicalFrontendUrl(url));
    const extra = await fetchAllFrontendData(oldPages, discoveredUrls, assetCache);
    for (const [key, page] of Object.entries(extra.pages)) {
      discoveryPages[key] = chooseBetterFrontendPage(discoveryPages[key], page);
      pendingRoutePages.push(discoveryPages[key]);
    }
    if (extra.failedUrls.length > 0) {
      log(`[前端] 路由发现候选页抓取失败，暂不通知：${extra.failedUrls.map(urlLabel).join(", ")}`);
      if (recordFailedDiscoveredFrontendUrls(extra.failedUrls, extra.failedDetails || [])) {
        result.discoveryHistoryChanged = true;
      }
    }
    result.failedDetails = [...(result.failedDetails || []), ...(extra.failedDetails || [])];
    allDiscoveredUrls.push(...discoveredUrls.filter(url => extra.pages[urlToKey(url)]));
  }

  result.discoveredUrls = allDiscoveredUrls;
  result.pendingRoutePages = pendingRoutePages;
  return result;
}

/**
 * 计算两个字符串数组的 Jaccard 相似度 (0~1)
 */
function jaccard(a, b) {
  if (!a.length && !b.length) return 1;
  if (Math.abs(a.length - b.length) > Math.max(a.length, b.length) * 0.8) return 0;
  const setA = new Set(a);
  const setB = new Set(b);
  let inter = 0;
  for (const s of setA) if (setB.has(s)) inter++;
  const union = setA.size + setB.size - inter;
  return union === 0 ? 1 : inter / union;
}

/**
 * 内容级前端资源 diff
 *
 * 匹配策略：
 *   1. 文件名相同且 contentHash 相同 → 无变化（跳过）
 *   2. 文件名相同但 contentHash 不同 → 直接配对为「修改」
 *   3. 剩余文件按 contentHash 精确匹配 → 同内容重命名（跳过）
 *   4. 剩余文件按 strings Jaccard > 0.4 最优匹配 → 配对为「修改」
 *   5. 未匹配 → 新增 / 移除
 *
 * 返回: { matched, added, removed, unchanged, renamed }
 *   matched: [{ oldFile, newFile, addedStrings, removedStrings }]
 */
function diffFrontendAssets(oldAssets, newAssets) {
  oldAssets = oldAssets || {};
  newAssets = newAssets || {};
  const result = { matched: [], added: [], removed: [], unchanged: 0, renamed: 0 };

  const unmatchedOld = new Map(); // filename -> asset data
  const unmatchedNew = new Map();

  // Phase 1: 同名文件
  for (const [file, newData] of Object.entries(newAssets)) {
    if (file in oldAssets) {
      if (oldAssets[file].contentHash === newData.contentHash) {
        result.unchanged++;
      } else {
        // 同名但内容变了
        const oldStrSet = new Set(oldAssets[file].strings || []);
        const newStrSet = new Set(newData.strings || []);
        const addedStrings = (newData.strings || []).filter(s => !oldStrSet.has(s));
        const removedStrings = (oldAssets[file].strings || []).filter(s => !newStrSet.has(s));
        result.matched.push({ oldFile: file, newFile: file, addedStrings, removedStrings });
      }
    } else {
      unmatchedNew.set(file, newData);
    }
  }
  for (const [file, oldData] of Object.entries(oldAssets)) {
    if (!(file in newAssets)) {
      unmatchedOld.set(file, oldData);
    }
  }

  // Phase 2: contentHash 精确匹配（同内容换了文件名）
  const oldByHash = new Map();
  for (const [file, data] of unmatchedOld) {
    if (data.contentHash) {
      if (!oldByHash.has(data.contentHash)) oldByHash.set(data.contentHash, []);
      oldByHash.get(data.contentHash).push(file);
    }
  }
  for (const [newFile, newData] of [...unmatchedNew]) {
    if (newData.contentHash && oldByHash.has(newData.contentHash)) {
      const candidates = oldByHash.get(newData.contentHash);
      if (candidates.length > 0) {
        const oldFile = candidates.shift();
        unmatchedOld.delete(oldFile);
        unmatchedNew.delete(newFile);
        result.renamed++;
        if (candidates.length === 0) oldByHash.delete(newData.contentHash);
      }
    }
  }

  // Phase 2.5: webpack chunk ID 前缀匹配（如 6538-xxx.js → 6538-yyy.js）
  // 同一 chunk ID 的文件即使内容差异大（Jaccard < 0.4）也应配对
  if (unmatchedOld.size > 0 && unmatchedNew.size > 0) {
    const chunkIdRe = /^(\d+)-[a-f0-9]+\.(js|css)$/;
    // 按 chunk ID 分组旧文件
    const oldByChunk = new Map(); // "chunkId.ext" -> [filename]
    for (const [file] of unmatchedOld) {
      const m = chunkIdRe.exec(file);
      if (m) {
        const key = m[1] + "." + m[2];
        if (!oldByChunk.has(key)) oldByChunk.set(key, []);
        oldByChunk.get(key).push(file);
      }
    }
    for (const [newFile, newData] of [...unmatchedNew]) {
      const m = chunkIdRe.exec(newFile);
      if (!m) continue;
      const key = m[1] + "." + m[2];
      const candidates = oldByChunk.get(key);
      if (!candidates || candidates.length === 0) continue;
      const oldFile = candidates.shift();
      if (candidates.length === 0) oldByChunk.delete(key);
      const oldData = unmatchedOld.get(oldFile);
      // contentHash 相同 → 仅重命名
      if (oldData.contentHash === newData.contentHash) {
        result.renamed++;
      } else {
        const oldStrSet = new Set(oldData.strings || []);
        const newStrSet = new Set(newData.strings || []);
        result.matched.push({
          oldFile, newFile,
          addedStrings: (newData.strings || []).filter(s => !oldStrSet.has(s)),
          removedStrings: (oldData.strings || []).filter(s => !newStrSet.has(s)),
        });
      }
      unmatchedOld.delete(oldFile);
      unmatchedNew.delete(newFile);
    }
  }

  // Phase 3: strings Jaccard 最优匹配
  if (unmatchedOld.size > 0 && unmatchedNew.size > 0) {
    const pairs = [];
    for (const [newFile, newData] of unmatchedNew) {
      for (const [oldFile, oldData] of unmatchedOld) {
        // 只匹配同类型文件
        const newExt = newFile.endsWith(".css") ? "css" : "js";
        const oldExt = oldFile.endsWith(".css") ? "css" : "js";
        if (newExt !== oldExt) continue;
        const oldSize = Number(oldData.size || 0);
        const newSize = Number(newData.size || 0);
        if (oldSize && newSize && Math.abs(oldSize - newSize) / Math.max(oldSize, newSize) > 0.7) continue;
        const sim = jaccard(oldData.strings || [], newData.strings || []);
        if (sim > 0.4) pairs.push({ oldFile, newFile, sim });
      }
    }
    // 贪心匹配：按相似度降序
    pairs.sort((a, b) => b.sim - a.sim);
    const usedOld = new Set();
    const usedNew = new Set();
    for (const p of pairs) {
      if (usedOld.has(p.oldFile) || usedNew.has(p.newFile)) continue;
      usedOld.add(p.oldFile);
      usedNew.add(p.newFile);
      const oldData = unmatchedOld.get(p.oldFile);
      const newData = unmatchedNew.get(p.newFile);
      const oldStrSet = new Set(oldData.strings || []);
      const newStrSet = new Set(newData.strings || []);
      const addedStrings = (newData.strings || []).filter(s => !oldStrSet.has(s));
      const removedStrings = (oldData.strings || []).filter(s => !newStrSet.has(s));
      result.matched.push({ oldFile: p.oldFile, newFile: p.newFile, addedStrings, removedStrings });
      unmatchedOld.delete(p.oldFile);
      unmatchedNew.delete(p.newFile);
    }
  }

  // Phase 4: 剩余 → 新增 / 移除
  result.added = [...unmatchedNew.keys()];
  result.removed = [...unmatchedOld.keys()];

  return result;
}

function diffTextContent(oldText, newText) {
  if (oldText == null || newText == null) return null;
  if (oldText === newText) return null;
  const split = (text) => {
    const segments = text.split(/(?<=[.!?。！？])\s+/).map(s => s.trim()).filter(s => s.length > 0);
    if (segments.length <= 1) return text.split(/\s+/).filter(s => s.length > 0);
    return segments;
  };
  const oldParts = split(oldText);
  const newParts = split(newText);
  const maxParts = readPositiveIntEnv("FOURMEME_TEXT_DIFF_MAX_PARTS", 100);
  // Count duplicates too. For long pages skip quadratic similarity matching,
  // never replace the changed copy with just the two paragraph counts.
  const extra = (parts, other) => {
    const counts = new Map();
    for (const part of other) counts.set(part, (counts.get(part) || 0) + 1);
    return parts.filter(part => {
      const n = counts.get(part) || 0;
      if (!n) return true;
      counts.set(part, n - 1);
      return false;
    });
  };
  const rawAdded = extra(newParts, oldParts), rawRemoved = extra(oldParts, newParts);
  if (!rawAdded.length && !rawRemoved.length) return { changes: [], reordered: true };
  if (oldParts.length > maxParts || newParts.length > maxParts) {
    return { changes: [...rawAdded.map(text => ({ type: "added", text })),
      ...rawRemoved.map(text => ({ type: "removed", text }))], reordered: false };
  }
  const changes = [];
  const matchedAdded = new Set();
  const matchedRemoved = new Set();
  for (let ri = 0; ri < rawRemoved.length; ri++) {
    const rWords = rawRemoved[ri].split(/\s+/);
    let bestMatch = -1, bestScore = 0;
    for (let ai = 0; ai < rawAdded.length; ai++) {
      if (matchedAdded.has(ai)) continue;
      const aWords = rawAdded[ai].split(/\s+/);
      const rSet = new Set(rWords);
      const common = aWords.filter(w => rSet.has(w)).length;
      const score = common / Math.max(rWords.length, aWords.length);
      if (score > bestScore && score > 0.6) { bestScore = score; bestMatch = ai; }
    }
    if (bestMatch >= 0) {
      const aWords = rawAdded[bestMatch].split(/\s+/);
      const rSet = new Set(rWords);
      const aSet = new Set(aWords);
      changes.push({
        type: "modified",
        summary: `"${rWords.filter(w => !aSet.has(w)).join(" ")}" → "${aWords.filter(w => !rSet.has(w)).join(" ")}"`,
        oldText: rawRemoved[ri],
        newText: rawAdded[bestMatch],
      });
      matchedAdded.add(bestMatch);
      matchedRemoved.add(ri);
    }
  }
  for (let ai = 0; ai < rawAdded.length; ai++) {
    if (!matchedAdded.has(ai)) changes.push({ type: "added", text: rawAdded[ai] });
  }
  for (let ri = 0; ri < rawRemoved.length; ri++) {
    if (!matchedRemoved.has(ri)) changes.push({ type: "removed", text: rawRemoved[ri] });
  }
  return { changes, reordered: false };
}

function formatFrontendTextChanges(changes = []) {
  const selected = changes || [];
  if (selected.length === 0) return "";
  const added = selected.filter(c => c.type === "added");
  const removed = selected.filter(c => c.type === "removed");
  const modified = selected.filter(c => c.type === "modified");
  const lines = ["### 📝 页面文案变更"];

  if (modified.length > 0) {
    lines.push(cardStatus('changed', `修改 ${modified.length}`));
    for (const c of modified) {
      lines.push(`- 原：${removedText(c.oldText)} → 新：${addedText(c.newText)}`);
    }
  }
  if (added.length > 0) {
    lines.push(cardStatus('added', `新增 ${added.length}`));
    for (const c of added) lines.push(`- ${addedText(c.text)}`);
  }
  if (removed.length > 0) {
    lines.push(cardStatus('removed', `移除 ${removed.length}`));
    for (const c of removed) lines.push(`- ${removedText(c.text)}`);
  }
  return lines.join("\n");
}

function frontendAssetStats(assetDiff) {
  const parts = [];
  if (assetDiff?.unchanged) parts.push(`不变 ${assetDiff.unchanged}`);
  if (assetDiff?.renamed) parts.push(`重命名 ${assetDiff.renamed}`);
  if (assetDiff?.matched?.length) parts.push(`内容变化 ${assetDiff.matched.length}`);
  if (assetDiff?.added?.length) parts.push(`新增 ${assetDiff.added.length}`);
  if (assetDiff?.removed?.length) parts.push(`移除 ${assetDiff.removed.length}`);
  return parts.join(" | ") || "无资源变化";
}

const frontendPriority = /(?:\b(?:tax|fees?|agent|vault|mint|burn|launch|airdrop|mining|staking|rewards?|pool|treasury|liquidity|claim|presale|referral|wallet|buyback|swap)\b|稅|税|費率|费率|金庫|金库|挖礦|挖矿|回購|回购|空投|獎勵|奖励|流動性|流动性)/i;
function isAssetCopy(s) {
  // Contract addresses must not be classified as opaque bundle hashes.
  if (/^0x[a-f0-9]{40}$/i.test(s)) return true;
  return !isCodeLikeFrontendSignalSnippet(s) && !isNoiseString(s)
    && (isReadableFrontendSignalString(s) || /^[A-Z][a-zA-Z0-9]{2,30}$/.test(s)
      || (isCriticalFrontendString(s) || frontendPriority.test(s)) && /^[\w. -]+$/.test(s));
}

function analyzeFrontendAssetDiff(assetDiff, oldAssets = {}, newAssets = {}) {
  // Compare the union across chunks. Moving text between bundles is not an edit.
  const inventory = assets => {
    const set = new Set();
    for (const [file, asset] of Object.entries(assets)) {
      if (!/\.css(?:\?|$)/i.test(file)) for (const s of asset?.strings || []) set.add(s);
    }
    return set;
  };
  const before = inventory(oldAssets), after = inventory(newAssets);
  const added = [...after].filter(s => !before.has(s)), removed = [...before].filter(s => !after.has(s));
  const copy = list => [...new Set(list.filter(isAssetCopy).map(s => frontendDisplaySnippet(s)))]
    .sort((a, b) => Number(frontendPriority.test(b)) - Number(frontendPriority.test(a)) || a.localeCompare(b));
  const changedHashes = pattern => {
    const hashes = assets => new Set(Object.entries(assets).filter(([file]) => pattern.test(file))
      .map(([, data]) => data.contentHash).filter(Boolean));
    const old = hashes(oldAssets), next = hashes(newAssets);
    return { added: [...next].filter(hash => !old.has(hash)).sort(),
      removed: [...old].filter(hash => !next.has(hash)).sort() };
  };
  const styles = changedHashes(/\.css(?:\?|$)/i);
  const scripts = changedHashes(/\.js(?:\?|$)/i);
  return { stats: frontendAssetStats(assetDiff), styles, scripts, configDiffs: extractConfigDiffs(removed, added),
    added: copy(added), removed: copy(removed) };
}

function hasMeaningfulFrontendAssetChange(summary) {
  return !!(summary?.configDiffs.length || summary?.added?.length || summary?.removed?.length
    || [summary?.styles, summary?.scripts].some(delta => delta?.added.length || delta?.removed.length));
}

function formatFrontendAssetBrief(summary) {
  if (!hasMeaningfulFrontendAssetChange(summary)) return "";
  const lines = ["### 🧩 前端资源 · 待页面核验"];
  for (const [label, delta] of [['样式表', summary.styles], ['脚本', summary.scripts]]) {
    if (delta?.added.length || delta?.removed.length) lines.push(label + '内容 · 新增 ' + delta.added.length + ' / 移除 ' + delta.removed.length);
  }
  if (summary.configDiffs.length) {
    lines.push(cardStatus('changed', '配置 ' + summary.configDiffs.length));
    for (const cd of summary.configDiffs) lines.push(formatValueChangeLine(cd.field, cd.oldVal, cd.newVal, 80));
  }
  for (const [key, label] of [['added', '新增'], ['removed', '移除']]) {
    const list = summary[key] || [];
    if (!list.length) continue;
    lines.push(cardStatus(key, label + ' ' + list.length));
    for (const s of list.slice(0, 10)) lines.push('- ' + diffSnippet(s).replace(/\[/g, '［').replace(/\]/g, '］').replace(/\*\*/g, '＊＊'));
    if (list.length > 10) lines.push('另有 ' + (list.length - 10) + ' 项，见完整差异附件');
  }
  return lines.join("\n");
}

function normalizeFrontendNotificationTitle(title, fallbackUrl = "") {
  const raw = String(title || "");
  if (/^Four\.meme 前端资源(?:更新|回滚)$/.test(raw)) return raw;
  if (/^前端(?:文案|路由\/端点)?变更：/.test(raw) || /^前端变更（影响 \d+ 页）$/.test(raw)
    || /^前端全站路由\/API 引用变更$/.test(raw) || /^前端 i18n 资源变更/.test(raw)
    || /^前端(?:新路由发现|功能上线确认|抓取恢复)：/.test(raw) || /^⚠️ 前端(?:抓取受限|页面不可达)：/.test(raw)) return raw;
  const m = raw.match(/\/(?:en|zh-TW)\/[A-Za-z0-9/_-]+/);
  const label = m?.[0] || (fallbackUrl ? urlLabel(fallbackUrl) : "未知页面");
  return `前端变更：${label}`;
}

function frontendNotificationTitle(label, { textDiff = null, i18nChanged = false, routeChanged = false } = {}) {
  if (i18nChanged || (textDiff && !textDiff.reordered && textDiff.changes?.length > 0)) {
    return `前端文案变更：${label}`;
  }
  if (routeChanged) return `前端路由/端点变更：${label}`;
  return `前端变更：${label}`;
}

function frontendSemanticChangeSignature({ assetSummary = null, businessSignalDiff = null, i18nChanges = null, textDiff = null, routeDiff = null } = {}) {
  const payload = {};
  if (assetSummary && hasMeaningfulFrontendAssetChange(assetSummary)) {
    payload.asset = {
      added: assetSummary.added, removed: assetSummary.removed, styles: assetSummary.styles, scripts: assetSummary.scripts,
      configDiffs: assetSummary.configDiffs.map(({ field, oldVal, newVal }) => ({ field, oldVal, newVal })).sort((a, b) => a.field.localeCompare(b.field)),
    };
  }
  if (businessSignalDiff && ((businessSignalDiff.added || []).length || (businessSignalDiff.removed || []).length)) {
    payload.signals = {
      added: [...(businessSignalDiff.added || [])].sort(),
      removed: [...(businessSignalDiff.removed || [])].sort(),
    };
  }
  if (i18nChanges?.length) {
    payload.i18n = i18nChanges.map(c => ({
      type: c.type,
      key: c.key,
      oldValue: c.oldValue ?? c.value ?? "",
      newValue: c.newValue ?? c.value ?? "",
    })).sort((a, b) => `${a.type}:${a.key}`.localeCompare(`${b.type}:${b.key}`));
  }
  if (textDiff && !textDiff.reordered && textDiff.changes?.length) {
    payload.text = textDiff.changes.map(c => ({
      type: c.type,
      text: c.text || "",
      oldText: c.oldText || "",
      newText: c.newText || "",
    }));
  }
  if (routeDiff && ((routeDiff.added || []).length || (routeDiff.removed || []).length)) {
    payload.routes = {
      added: [...(routeDiff.added || [])].sort(),
      removed: [...(routeDiff.removed || [])].sort(),
    };
  }
  return Object.keys(payload).length ? md5(JSON.stringify(payload)) : "";
}

function compactFrontendUrlList(pages) {
  const seen = new Set();
  const result = [];
  for (const p of pages || []) {
    const url = p?.url || "";
    const label = p?.label || (url ? urlLabel(url) : "未知页面");
    const key = url || label;
    if (!key || seen.has(key)) continue;
    seen.add(key);
    result.push({ label, url });
  }
  return result;
}

function compactFrontendPageCard({ title, content, pageLabel }) {
  if (!pageLabel || !title.endsWith(`：${pageLabel}`)) return content;
  for (const heading of [`**页面：${pageLabel}**\n`, `**📄 ${pageLabel}**\n`]) {
    if (content.startsWith(heading)) return content.slice(heading.length).trimStart();
  }
  return content;
}

function buildMergedFrontendAssetNotification(group) {
  const pages = compactFrontendUrlList(group.pages);
  const pageCount = pages.length;
  const title = pageCount > 1
    ? `前端变更（影响 ${pageCount} 页）`
    : `前端变更：${pages[0]?.label || "未知页面"}`;
  const lines = [];
  const sections = new Map();
  for (const item of group.items) {
    if (!item.pageContent) continue;
    if (!sections.has(item.pageContent)) sections.set(item.pageContent, []);
    sections.get(item.pageContent).push(item.pageLabel || urlLabel(item.url));
  }
  for (const [body, labels] of sections) {
    if (sections.size > 1) lines.push('### 📍 ' + labels.map(s => diffSnippet(s)).join(' · '));
    lines.push(body);
  }
  if (group.assetContent) lines.push(group.assetContent);
  if (pageCount > 1) lines.push('📍 ' + pages.map(p => p.url ? pageLink(p.url, p.label) : diffSnippet(p.label)).join(' · '));

  return {
    title,
    content: lines.join("\n"),
    template: group.template || "orange",
    pageLabel: pageCount === 1 ? pages[0].label : undefined,
    fullDiff: group.fullDiffs.filter(Boolean).join("\n\n"),
    url: pages[0]?.url || CONFIG.siteUrl,
    dedupeKey: group.signature ? `frontend:asset:${group.signature}:${md5(JSON.stringify(pages.map(p => p.url).sort()))}` : undefined,
    skipAi: true,
  };
}

function mergeFrontendNotifications(notifications) {
  const merged = [];
  const assetGroups = new Map();
  const contentGroups = new Map();

  for (const n of notifications || []) {
    if (n.assetSignature) {
      let group = assetGroups.get(n.assetSignature);
      if (!group) {
        group = {
          signature: n.assetSignature,
          assetContent: n.assetContent || "",
          template: n.template,
          pages: [],
          items: [],
          fullDiffs: [],
        };
        assetGroups.set(n.assetSignature, group);
        merged.push({ type: "asset", group });
      }
      group.pages.push({ label: n.pageLabel, url: n.url });
      group.items.push(n);
      if (n.fullDiff) group.fullDiffs.push(n.fullDiff);
      log(`[前端] 同轮资源合并：${n.pageLabel || urlLabel(n.url)} → ${n.assetSignature.slice(0, 8)}`);
      continue;
    }

    const contentHash = md5(n.content || "");
    if (contentGroups.has(contentHash)) {
      const existing = contentGroups.get(contentHash);
      const existingLabel = existing.title.replace("前端变更：", "");
      const newLabel = n.title.replace("前端变更：", "");
      if (!existing.title.includes(newLabel)) {
        existing.mergedPages = existing.mergedPages || [existingLabel];
        existing.mergedPages.push(newLabel);
        existing.title = `前端变更：${existing.mergedPages.join("、")}`;
      }
      if (n.fullDiff) existing.fullDiff = (existing.fullDiff || "") + "\n\n" + n.fullDiff;
      log(`[前端] 同轮内容合并：${newLabel} → 已合并到 ${existingLabel}`);
      continue;
    }
    contentGroups.set(contentHash, n);
    merged.push({ type: "single", notification: n });
  }

  return merged.map(item => item.type === "asset"
    ? buildMergedFrontendAssetNotification(item.group)
    : item.notification);
}

function frontendNotificationDedupeKey(n) {
  if (n.dedupeKey) return n.dedupeKey;
  if (n.assetSignature) return `frontend:asset:${n.assetSignature}`;
  return md5(JSON.stringify({
    title: n.title || "",
    url: canonicalFrontendUrl(n.url || ""),
    content: md5(n.content || ""),
  }));
}

const frontendDedupeWindow = () => readPositiveIntEnv("FOURMEME_FRONTEND_DEDUPE_MINUTES", 30) * 60_000;

function collectFrontendNotices(notifications, state, newPages, now = Date.now()) {
  const regular = [], opaque = [];
  for (const n of notifications) (n.resource ? opaque : regular).push(n);
  const windowMs = frontendDedupeWindow();
  const { notices, archived } = resourceEvents(state, opaque, newPages, now, windowMs);
  // Confirmed rollbacks and fresh deployments have already passed their
  // own state machine. A second title/page dedupe could swallow a redeploy.
  const normal = filterFrontendDedupe(mergeFrontendNotifications(regular), state, windowMs);
  return { outgoing: normal.concat(notices), archived, notices };
}

function filterFrontendDedupe(notifications, state, windowMs = frontendDedupeWindow()) {
  const now = Date.now();
  const dedupe = state._frontendNotifyDedupe || {};
  for (const [key, tsVal] of Object.entries(dedupe)) {
    if (now - Number(tsVal || 0) > windowMs * 4) delete dedupe[key];
  }
  const out = [];
  for (const n of notifications || []) {
    const key = frontendNotificationDedupeKey(n);
    if (dedupe[key] && now - dedupe[key] < windowMs) {
      frontendMetrics.suppressed++;
      log(`[前端] 去重窗口内抑制重复通知：${n.title}`);
      continue;
    }
    dedupe[key] = now;
    out.push(n);
  }
  state._frontendNotifyDedupe = dedupe;
  return out;
}

function buildFrontendFailureNotifications(failedUrls = [], state = snapshot, now = Date.now()) {
  const groups = new Map();
  const FAIL_THRESHOLD = 3;
  for (const url of failedUrls) {
    const key = urlToKey(url);
    const failState = state?._frontendFailCounts?.[key] || {};
    const count = typeof failState === "object" ? (failState.count || 0) : failState;
    const reason = typeof failState === "object" ? failState.reason : "error";
    const isBackoffLike = ["backoff", "rate_limited", "restricted"].includes(reason);
    const threshold = isBackoffLike ? FAIL_THRESHOLD * 2 : FAIL_THRESHOLD;
    if (!(count >= threshold || (failState.firstUnavailableAt && now - failState.firstUnavailableAt >= 30_000))) continue;

    const domain = getDomain(url);
    const groupKey = domain;
    if (!groups.has(groupKey)) {
      groups.set(groupKey, {
        domain,
        reason,
        isBackoffLike,
        count,
        messages: new Set(),
        urls: [],
      });
    }
    const group = groups.get(groupKey);
    group.count = Math.max(group.count, count);
    if (failState.message) group.messages.add(failState.message);
    group.urls.push(url);
  }

  const incidents = state._frontendFetchIncidents ||= {};
  const notifications = [...groups.values()].flatMap(group => {
    const incident = incidents[group.domain] ||= { firstSeenAt: now };
    if (incident.notifiedAt) return [];
    incident.notifiedAt = now;
    const backoffState = currentBackoffState(group.domain);
    const lines = [
      cardStatus('failed', `检查未完成 / 影响 ${group.urls.length} 个页面`),
      `原因：${group.reason === 'backoff' ? '请求冷却中，暂未发送请求' : group.reason}`,
      `实际请求连续失败：最多 ${group.count} 次；冷却跳过不计入失败。`,
    ];
    if (backoffState) {
      lines.push(`当前退避: 剩余 ${Math.ceil(backoffState.remainingMs / 1000)}s${backoffState.lastStatusCode ? `，上次状态 ${backoffState.lastStatusCode}` : ""}`);
    }
    const latestMessages = [...group.messages];
    if (latestMessages.length) {
      lines.push(`最近错误: ${latestMessages.join(" | ")}`);
    }
    lines.push("");
    lines.push("影响页面:");
    for (const url of group.urls) {
      lines.push(`- ${pageLink(url)}`);
    }
    return {
      title: group.isBackoffLike ? `⚠️ 前端抓取受限：${group.domain}` : `⚠️ 前端页面不可达：${group.domain}`,
      content: [...lines, cardTime(now)].join("\n"),
      template: "red",
      url: CONFIG.siteUrl,
      skipAi: true,
      dedupeKey: `frontend:failure:${group.domain}:${incident.firstSeenAt}`,
    };
  });
  for (const [domain, incident] of Object.entries(incidents)) {
    if (!incident.healthySince || now - incident.healthySince < 60_000) continue;
    if (incident.notifiedAt) notifications.push({ title: `前端抓取恢复：${domain}`, template: 'green', skipAi: true,
      url: CONFIG.siteUrl, content: `${cardStatus('healthy', '监控页面已连续正常检查至少 60 秒')}\n沿用原快照比较，受限期间的短暂变化可能未捕获。\n${cardTime(now)}`,
      dedupeKey: `frontend:recovery:${domain}:${incident.firstSeenAt}` });
    delete incidents[domain];
  }
  return notifications;
}

function updateFrontendFetchHealth(state, failedDetails, pages, now = Date.now()) {
  state._frontendFailCounts ||= {};
  state._frontendFetchIncidents ||= {};
  for (const detail of failedDetails) {
    const key = urlToKey(detail.url), previous = state._frontendFailCounts[key];
    const old = typeof previous === 'object' ? previous : { count: previous || 0 };
    const oldCount = old?.reason === 'backoff' && !old.firstUnavailableAt ? 0 : old?.count || 0;
    state._frontendFailCounts[key] = { ...old,
      count: oldCount + (detail.reason === 'backoff' ? 0 : 1),
      skipped: (old?.skipped || 0) + (detail.reason === 'backoff' ? 1 : 0),
      firstUnavailableAt: old?.firstUnavailableAt || now,
      reason: detail.reason, message: detail.message, lastFailAt: now };
    const domain = getDomain(detail.url);
    const incident = state._frontendFetchIncidents[domain] ||= { firstSeenAt: now };
    incident.healthySince = 0;
  }
  for (const key of Object.keys(pages)) delete state._frontendFailCounts[key];
  const failedDomains = new Set(failedDetails.map(d => getDomain(d.url)));
  for (const [domain, incident] of Object.entries(state._frontendFetchIncidents)) {
    if (!incident.lastObservedAt || now - incident.lastObservedAt > 60_000) incident.healthySince = 0;
    incident.lastObservedAt = now;
    if (!failedDomains.has(domain) && Object.values(pages).some(p => getDomain(p.originalUrl) === domain)) incident.healthySince ||= now;
  }
}

/**
 * 构建完整 diff 详情文本（用于文件附件）
 * 保留资源的可读差异、配置和文件信息，过滤框架代码。
 */
function hasMeaningfulFrontendDiffBody(diffText) {
  if (!diffText) return false;
  const bodyLines = String(diffText).split(/\r?\n/).map(line => line.trim()).filter(Boolean);
  return bodyLines.some(line => {
    if (/^=+$/.test(line)) return false;
    if (/^-+$/.test(line)) return false;
    if (/^时间:/.test(line)) return false;
    if (/^前端变更详细 Diff/.test(line)) return false;
    return true;
  });
}

function buildFullDiffText(label, assetDiff, textDiff, routeDiff, businessSignalDiff, recoveredAssets, oldAssets, newAssets, pageUrl = "", i18nChanges = null, options = {}) {
  const lines = [];
  lines.push("=".repeat(60));
  lines.push(`前端变更详细 Diff — ${label}`);
  lines.push(`时间: ${ts()}`);
  lines.push("=".repeat(60));

  if (options.affectedPages?.length > 0) {
    lines.push("");
    lines.push("[ 影响页面 ]");
    for (const p of options.affectedPages) lines.push(`  - ${p.label}${p.url ? `：${p.url}` : ""}`);
  }

  // ── 资源变更概览 ──
  if (assetDiff) {
    lines.push("");
    lines.push("[ 资源文件变更 ]");
    const summary = options.assetSummary || analyzeFrontendAssetDiff(assetDiff, oldAssets, newAssets);
    lines.push("  " + summary.stats);
    for (const { field, oldVal, newVal } of summary.configDiffs) lines.push("  * " + field + ": " + oldVal + " → " + newVal);
    for (const s of summary.added) lines.push("  + " + s);
    for (const s of summary.removed) lines.push("  - " + s);
    for (const m of assetDiff.matched || []) lines.push("  文件 " + m.oldFile + " → " + m.newFile);

    // 新增文件：只列文件名和字符串数量，不展开压缩内容。
    if (assetDiff.added?.length > 0) {
      lines.push("");
      lines.push("--- 新增文件 ---");
      for (const f of assetDiff.added) {
        const assetData = newAssets?.[f];
        const strCount = (assetData?.strings || []).length;
        lines.push(`  + ${f}  (${strCount} 个字符串)`);
      }
    }

    // 移除文件：只列文件名和字符串数量，不展开压缩内容。
    if (assetDiff.removed?.length > 0) {
      lines.push("");
      lines.push("--- 移除文件 ---");
      for (const f of assetDiff.removed) {
        const assetData = oldAssets?.[f];
        const strCount = (assetData?.strings || []).length;
        lines.push(`  - ${f}  (${strCount} 个字符串)`);
      }
    }
  }

  // ── 路由变更 ──
  if (routeDiff) {
    const hasRouteChange = routeDiff.added?.length > 0 || routeDiff.removed?.length > 0;
    if (hasRouteChange) {
      lines.push("");
      lines.push("[ 路由/端点变更 ]");
      for (const r of routeDiff.added || []) lines.push(`  + 新增: ${r}`);
      for (const r of routeDiff.removed || []) lines.push(`  - 移除: ${r}`);
    }
  }

  // ── 关键业务指纹 ──
  if ((businessSignalDiff?.added || []).length > 0 || (businessSignalDiff?.removed || []).length > 0) {
    lines.push("");
    lines.push("[ 关键业务指纹变更 ]");
    for (const s of businessSignalDiff.removed || []) lines.push(`  - ${s}`);
    for (const s of businessSignalDiff.added || []) lines.push(`  + ${s}`);
  }

  if (i18nChanges?.length > 0) {
    lines.push("");
    lines.push(formatI18nChangesForFullDiff(i18nChanges, options.i18nTitle || "i18n 国际化字符串变更"));
  }

  // ── 部署抖动恢复 ──
  if (recoveredAssets?.length > 0) {
    lines.push("");
    lines.push("[ 部署抖动恢复 ]");
    for (const ra of recoveredAssets) {
      const ago = ra.removedSecondsAgo ? `${ra.removedSecondsAgo}s 前` : "稍早前";
      lines.push(`  ${ra.file} — ${ago}被移除，现已恢复${ra.changed ? "（内容有变）" : "（内容不变）"}`);
    }
  }

  // ── 文案变更 ──
  if (textDiff && !textDiff.reordered && textDiff.changes?.length > 0) {
    lines.push("");
    lines.push("[ 页面文案变更 ]");
    for (const c of textDiff.changes) {
      if (c.type === "modified") {
        lines.push(`  - ${c.oldText}`);
        lines.push(`  + ${c.newText}`);
      } else if (c.type === "added") {
        lines.push(`  + ${c.text}`);
      } else if (c.type === "removed") {
        lines.push(`  - ${c.text}`);
      }
    }
  }

  lines.push("");
  lines.push("=".repeat(60));
  return lines.join("\n");
}

/* ══════════════════════════════════════════
   模块 3：多端点 API 结构监控（并行探测）
   ══════════════════════════════════════════ */

function extractStructure(obj, prefix = "", endpoint = "") {
  const result = {};
  if (obj === null || obj === undefined) return result;
  if (Array.isArray(obj)) {
    result[prefix + "[]"] = "array";
    for (const item of obj.slice(0, 10)) {
      for (const [field, type] of Object.entries(extractStructure(item, prefix + "[0].", endpoint))) {
        result[field] = [...new Set([...(result[field] || "").split("|"), ...type.split("|")].filter(Boolean))].sort().join("|");
      }
    }
  } else if (typeof obj === "object") {
    for (const [k, v] of Object.entries(obj)) {
      const path = prefix + k;
      result[path] = normalizeApiStructureValueType(endpoint, path, v);
      if (typeof v === "object" && v !== null && !Array.isArray(v)) {
        Object.assign(result, extractStructure(v, path + ".", endpoint));
      } else if (Array.isArray(v)) {
        Object.assign(result, extractStructure(v, path, endpoint));
      }
    }
  }
  return result;
}

function apiEndpointLabel(endpointKey) {
  const ep = CONFIG.apiProbeEndpoints.find(item => item.key === endpointKey);
  return ep?.label || endpointKey;
}

function apiEndpointUrl(endpointKey) {
  const ep = CONFIG.apiProbeEndpoints.find(item => item.key === endpointKey);
  return ep?.url || "";
}

function apiEndpointLink(endpointKey) {
  const label = apiEndpointLabel(endpointKey);
  const url = apiEndpointUrl(endpointKey);
  return url ? `[${label}](${url})` : label;
}

function activeApiProbeKeys() {
  return new Set(CONFIG.apiProbeEndpoints.map(ep => ep.key));
}

function pruneInactiveApiSnapshots(target) {
  const activeKeys = activeApiProbeKeys();
  const removed = new Set();
  for (const section of ["apiStructure", "apiValues"]) {
    const data = target?.[section];
    if (!data || typeof data !== "object") continue;
    for (const key of Object.keys(data)) {
      if (activeKeys.has(key)) continue;
      delete data[key];
      removed.add(key);
    }
  }
  return [...removed].sort();
}

function tryParseJson(text) {
  if (typeof text !== "string" || !text.trim()) return null;
  try { return JSON.parse(text); } catch { return null; }
}

/**
 * 有些 Four.meme API 会把真实列表包在 data 字符串里返回
 * （例如 KOL 排行接口前端会 JSON.parse(response.data)）。
 * 这里递归解析这类 JSON 字符串，确保结构 diff 看到内部字段。
 */
function normalizeApiPayload(payload, depth = 0, sampleArrayItems = 0) {
  if (payload === null || payload === undefined || depth > 4) return payload;
  if (typeof payload === "string") {
    const parsed = tryParseJson(payload);
    return parsed === null ? payload : normalizeApiPayload(parsed, depth + 1, sampleArrayItems);
  }
  if (Array.isArray(payload)) {
    const items = sampleArrayItems > 0 && payload.length > sampleArrayItems
      ? payload.slice(0, sampleArrayItems)
      : payload;
    return items.map(item => normalizeApiPayload(item, depth + 1, sampleArrayItems));
  }
  if (typeof payload === "object") {
    const out = {};
    for (const [k, v] of Object.entries(payload)) {
      out[k] = normalizeApiPayload(v, depth + 1, sampleArrayItems);
    }
    return out;
  }
  return payload;
}

function buildNonJsonApiPayload(res, text) {
  const compact = (text || "").replace(/\s+/g, " ").trim();
  const cloudflareCode = compact.match(/error code:\s*(\d+)/i)?.[1] || "";
  return {
    _http: {
      status: res?.status || 0,
      ok: !!res?.ok,
      contentType: (res?.headers?.get?.("content-type") || "").split(";")[0] || "",
      bodyKind: "non_json",
      errorCode: cloudflareCode || "",
      bodyPreview: cloudflareCode ? `cloudflare_${cloudflareCode}` : compact.slice(0, 120),
    },
  };
}

function buildApiProbeErrorPayload(err) {
  return {
    _probeError: {
      message: (err?.message || String(err)).slice(0, 200),
      name: err?.name || "Error",
    },
  };
}

function hasTransientApiErrorMarkers(obj) {
  if (!obj || typeof obj !== "object") return false;
  const keys = new Set(Object.keys(obj).map(k => normalizeStructureFieldName(k)));
  return keys.has("_probeError.message")
    || keys.has("_probeError.name")
    || keys.has("_http.status")
    || keys.has("_http.errorCode")
    || keys.has("cloudflare_error")
    || keys.has("ray_id")
    || keys.has("error_category")
    || keys.has("owner_action_required")
    || keys.has("retry_after")
    || keys.has("footer");
}

function isTransientApiProbePayload(payload, res) {
  if (!payload || typeof payload !== "object") return true;
  if (payload._probeError) return true;
  const status = Number(res?.status || payload._http?.status || payload.status || payload.error_code || 0);
  if (status === 408 || status === 425 || status === 429 || status >= 500) return true;
  if (payload._http?.bodyKind === "non_json") return true;
  if (payload.cloudflare_error === true) return true;
  if (payload.error_category === "origin" || payload.ray_id) return true;
  if (typeof payload.title === "string" && /^Error\s+\d+:/i.test(payload.title)) return true;
  if (typeof payload.type === "string" && /cloudflare.*5xx|error-\d+/i.test(payload.type)) return true;
  return false;
}

/**
 * 并行探测所有 API 端点（加随机延迟错开，降低同域并发风控风险）
 * 返回 { structures, values } — 结构类型 + 实际响应值
 */
async function fetchApiData() {
  const structures = {};
  const values = {};

  const tasks = CONFIG.apiProbeEndpoints.map((ep, i) => {
    return sleep(i * CONFIG.apiProbeStaggerMs).then(async () => {  // 错开请求，避免同域并发触发风控
      let payload;
      let isSuccess = false;
      let res = null;
      try {
        const opts = {
          method: ep.method || "GET",
          headers: { ...apiRequestHeaders(), ...(ep.method === 'POST' ? { 'Content-Type': 'application/json' } : {}), ...(ep.headers || {}) },
        };
        if (ep.method === "POST" && ep.body) opts.body = JSON.stringify(ep.body);
        res = await fetchProbe(ep.url, opts, 15_000);
        const text = await res.text();
        const json = tryParseJson(text);
        payload = json === null ? buildNonJsonApiPayload(res, text) : normalizeApiPayload(json, 0, ep.sampleArrayItems || 0);
        if (payload?._http?.errorCode === "1015" && !isFourmemeHttp(ep.url)) recordFail(getDomain(ep.url), 429);
        const hasCode = payload && typeof payload === "object" && !Array.isArray(payload) && Object.prototype.hasOwnProperty.call(payload, "code");
        isSuccess = !!payload && (hasCode ? (payload.code === 0 || payload.code === "0") : res.ok);
      } catch (err) {
        payload = buildApiProbeErrorPayload(err);
        const sample = moduleMetricContext.getStore();
        if (sample) sample[classifyFetchFailure(err) === 'backoff' ? 'backoffCount' : 'errorCount']++;
      }
      // 公共 API 只用成功响应更新结构/值，避免短暂超时、风控页、非 JSON 响应污染快照。
      // 私有探针只记录稳定的业务错误 envelope；Cloudflare/5xx/429/网络异常不污染 API 快照。
      const transientError = !isSuccess && isTransientApiProbePayload(payload, res);
      const shouldRecordErrorStructure = !!ep.recordErrorStructure && !transientError;
      if (ep.recordErrorStructure && transientError) {
        const status = res?.status || payload?._http?.status || payload?.status || payload?.error_code || payload?._probeError?.name || "transient";
        log(`  [API] ${ep.label} 临时错误已忽略，不更新结构快照：${status}`);
      }
      const shouldRecordStructure = isSuccess || shouldRecordErrorStructure;
      const shouldRecordValues = isSuccess || shouldRecordErrorStructure;
      return {
        key: ep.key,
        label: ep.label,
        structure: shouldRecordStructure ? extractStructure(payload, "", ep.key) : null,
        apiValues: shouldRecordValues ? extractApiValues(payload) : null,
        success: isSuccess,
      };
    });
  });

  const results = await Promise.allSettled(tasks);
  for (const r of results) {
    if (r.status === "fulfilled") {
      // 结构：仅成功响应纳入对比，失败时保留上次快照结构
      if (r.value.structure) {
        structures[r.value.key] = r.value.structure;
      }
      if (r.value.apiValues) {
        values[r.value.key] = r.value.apiValues;
      }
    } else {
      log(`  [API] 探测失败：${r.reason?.message || r.reason}`);
    }
  }
  return { structures, values };
}

// 结构不稳定的端点：成功响应的字段集合本身不固定，跳过结构对比
const API_STRUCTURE_SKIP_ENDPOINTS = new Set();

const API_TOKEN_LIST_ENDPOINTS = new Set([
  "token_ranking_cap",
  "token_ranking_binance",
  "token_search_new",
  "token_search_cap",
]);

const API_TOKEN_TEXT_FIELD_RE = /^data\[0\]\.(?:name|shortName|symbol)$/;
const API_NUMERIC_STRING_RE = /^-?(?:\d+|\d*\.\d+)(?:e[+-]?\d+)?$/i;

function isNumericLikeString(value) {
  return typeof value === "string" && API_NUMERIC_STRING_RE.test(value.trim());
}

function normalizeApiStructureFieldType(endpoint, field, type) {
  if (type.includes("|")) return [...new Set(type.split("|").map(t => normalizeApiStructureFieldType(endpoint, field, t)))].sort().join("|");
  const name = normalizeStructureFieldName(field);
  if (API_TOKEN_LIST_ENDPOINTS.has(endpoint)) {
    if (API_TOKEN_TEXT_FIELD_RE.test(name) && (type === "string" || type === "number")) return "string";
    if (type === "number" || type === "numeric-string") return "number";
  }
  return type;
}

function normalizeApiStructureValueType(endpoint, field, value) {
  if (Array.isArray(value)) return "array";
  const rawType = typeof value;
  const normalizedType = isNumericLikeString(value) ? "numeric-string" : rawType;
  return normalizeApiStructureFieldType(endpoint, field, normalizedType);
}

const TOKEN_LIST_VOLATILE_FIELD_PATTERNS = [
  /^data\[0\]\.(?:min|min\d+|hour|hour\d+|day\d+)Increase$/,
  /^data\[0\]\.(?:min|min\d+|hour|hour\d+|day\d+)Vol$/,
  /^data\[0\]\.(?:taxFee|taxFeeSell|feeBurn)$/,
  /^data\[0\]\.(?:hold|shortName|templateId)$/,
];

const API_STRUCTURE_VOLATILE_FIELD_PATTERNS = new Map([
  ["token_ranking_cap", TOKEN_LIST_VOLATILE_FIELD_PATTERNS],
  ["token_ranking_binance", TOKEN_LIST_VOLATILE_FIELD_PATTERNS],
  ["token_search_new", TOKEN_LIST_VOLATILE_FIELD_PATTERNS],
  ["token_search_cap", TOKEN_LIST_VOLATILE_FIELD_PATTERNS],
]);

function normalizeStructureFieldName(field) {
  return String(field || "")
    .replace(/\s*\([^)]*\)$/, "")
    .replace(/:\s*.+$/, "");
}

function isVolatileApiStructureField(endpoint, field) {
  const patterns = API_STRUCTURE_VOLATILE_FIELD_PATTERNS.get(endpoint);
  if (!patterns) return false;
  const name = normalizeStructureFieldName(field);
  return patterns.some(re => re.test(name));
}

function isOptionalApiStructureField(endpoint, field) {
  // 实测同一批代币仅部分携带 filterId；进入/离开前十条样本不代表接口变更。
  // 仅忽略出现与消失，仍保留最近类型基线和连续三轮类型变化检测。
  return API_TOKEN_LIST_ENDPOINTS.has(endpoint) && normalizeStructureFieldName(field) === 'data[0].filterId';
}

function mergeOldArrayItemFieldsForEmptySamples(oldFields, newFields) {
  const merged = { ...newFields };
  const newKeys = Object.keys(newFields || {});
  const oldKeys = Object.keys(oldFields || {});
  const prefixes = [];
  let preserved = 0;

  for (const key of newKeys) {
    if (!key.endsWith("[]")) continue;
    const arrayPrefix = key.slice(0, -2);
    const itemPrefix = `${arrayPrefix}[0].`;
    const oldItemKeys = oldKeys.filter(k => k.startsWith(itemPrefix));
    if (oldItemKeys.length === 0) continue;
    const newHasItemSample = newKeys.some(k => k.startsWith(itemPrefix));
    if (newHasItemSample) continue;
    prefixes.push(arrayPrefix);
    for (const itemKey of oldItemKeys) {
      if (!(itemKey in merged)) {
        merged[itemKey] = oldFields[itemKey];
        preserved++;
      }
    }
  }

  return { fields: merged, preserved, prefixes };
}

function stabilizeApiStructuresForEmptyArrays(oldStruct, newStruct) {
  const structures = {};
  const suppressed = [];
  for (const [endpoint, newFields] of Object.entries(newStruct || {})) {
    const oldFields = oldStruct?.[endpoint];
    if (!oldFields) {
      structures[endpoint] = newFields;
      continue;
    }
    const result = mergeOldArrayItemFieldsForEmptySamples(oldFields, newFields);
    structures[endpoint] = result.fields;
    if (result.preserved > 0) {
      suppressed.push({ endpoint, preserved: result.preserved, prefixes: result.prefixes });
    }
  }
  return { structures, suppressed };
}

function shouldLogApiEmptyArrayPreserve(item) {
  const key = `${item.endpoint}:${(item.prefixes || []).join("/") || "array"}`;
  const now = Date.now();
  const minIntervalMs = Number.parseInt(process.env.API_EMPTY_ARRAY_LOG_INTERVAL_MS || "", 10) || 600_000;
  const last = apiEmptyArrayLogState.get(key) || 0;
  if (now - last < minIntervalMs) return false;
  apiEmptyArrayLogState.set(key, now);
  return true;
}

function diffApiStructures(oldStruct, newStruct) {
  const changes = [];
  if (!oldStruct || !newStruct) return changes;
  for (const [endpoint, newFields] of Object.entries(newStruct)) {
    if (API_STRUCTURE_SKIP_ENDPOINTS.has(endpoint)) continue;
    const oldFields = oldStruct[endpoint];
    if (!oldFields) {
      const allFields = Object.entries(newFields).map(([k, t]) => `${k} (${t})`);
      changes.push({ type: "新接口结构", endpoint, added: allFields, removed: [], changed: [] });
      continue;
    }
    if (hasTransientApiErrorMarkers(oldFields) && !hasTransientApiErrorMarkers(newFields)) {
      log(`  [API] ${apiEndpointLabel(endpoint)} 旧快照为临时错误结构，已静默恢复`);
      continue;
    }
    if (hasTransientApiErrorMarkers(newFields)) {
      log(`  [API] ${apiEndpointLabel(endpoint)} 临时错误结构已忽略`);
      continue;
    }
    const added = [], removed = [], changed = [];
    for (const [key, type] of Object.entries(newFields)) {
      // [] 是提取器生成的容器标记，不是接口新增字段；类型由父字段报告。
      if (key.endsWith("[]") && key.slice(0, -2) in newFields) continue;
      if (isVolatileApiStructureField(endpoint, key)) continue;
      const normalizedNewType = normalizeApiStructureFieldType(endpoint, key, type);
      if (!(key in oldFields)) {
        if (!isOptionalApiStructureField(endpoint, key)) added.push(`${key} (${type})`);
      }
      else {
        const normalizedOldType = normalizeApiStructureFieldType(endpoint, key, oldFields[key]);
        if (normalizedOldType !== normalizedNewType) changed.push(`${key}: ${oldFields[key]} → ${type}`);
      }
    }
    for (const key of Object.keys(oldFields)) {
      if (key.endsWith("[]") && key.slice(0, -2) in oldFields) continue;
      if (isVolatileApiStructureField(endpoint, key)) continue;
      if (isOptionalApiStructureField(endpoint, key)) continue;
      if (!(key in newFields)) removed.push(key);
    }
    if (added.length || removed.length || changed.length) {
      changes.push({ type: "结构变更", endpoint, added, removed, changed });
    }
  }
  return changes;
}

const apiTypeConfirmations = new Map();
function stabilizeApiListTypes(oldStruct, newStruct, pending = apiTypeConfirmations) {
  const structures = structuredClone(newStruct);
  const seen = new Set();
  for (const [endpoint, fields] of Object.entries(structures)) {
    if (!API_TOKEN_LIST_ENDPOINTS.has(endpoint)) continue;
    for (const [field, rawType] of Object.entries(fields)) {
      const key = `${endpoint}:${field}`;
      seen.add(key);
      const previous = oldStruct?.[endpoint]?.[field];
      if (!previous || field.endsWith("[]")) { pending.delete(key); continue; }
      const type = normalizeApiStructureFieldType(endpoint, field, rawType);
      const oldType = normalizeApiStructureFieldType(endpoint, field, previous);
      // 混合样本无法证明接口类型整体改变；必须连续三轮出现同一单一新类型。
      if (type === oldType || type.includes("|")) {
        pending.delete(key);
        fields[field] = previous;
        continue;
      }
      const last = pending.get(key);
      const count = last?.type === type ? last.count + 1 : 1;
      if (count >= 3) pending.delete(key);
      else { pending.set(key, { type, count }); fields[field] = previous; }
    }
    for (const [field, previous] of Object.entries(oldStruct?.[endpoint] || {})) {
      if (!(field in fields) && isOptionalApiStructureField(endpoint, field)) fields[field] = previous;
    }
  }
  // 失败/缺失的样本中断连续确认，不能跨失败轮次累计。
  for (const key of pending.keys()) if (!seen.has(key)) pending.delete(key);
  return structures;
}

/**
 * 从 API 字段名列表推断端点的业务用途
 * 返回推断描述字符串，无法推断时返回 null
 */
function inferEndpointPurpose(endpoint, fields, values) {
  const allFieldNames = (fields || []).map(f => f.replace(/\s*\(.*$/, "").toLowerCase());
  const allValues = values || {};
  const hints = [];

  // ── 关键词 → 业务语义映射 ──
  const FIELD_SEMANTICS = [
    { keywords: ["fee", "buyFee", "sellFee", "tradeFee", "commission"],        meaning: "交易手续费配置" },
    { keywords: ["pool", "liquidity", "b0Amount", "totalBAmount", "reserve"],  meaning: "底池/流动性参数" },
    { keywords: ["price", "rate", "saleRate", "exchangeRate"],                 meaning: "价格/汇率信息" },
    { keywords: ["token", "symbol", "decimals", "tokenAddress", "mint"],       meaning: "代币信息" },
    { keywords: ["network", "chain", "chainId", "rpc", "networkCode"],         meaning: "链/网络配置" },
    { keywords: ["user", "account", "address", "wallet", "balance"],           meaning: "用户/账户相关" },
    { keywords: ["nft", "agent", "agentNft", "identifier"],                    meaning: "NFT/Agent 相关" },
    { keywords: ["contract", "deploy", "implementation", "proxy"],             meaning: "合约部署相关" },
    { keywords: ["swap", "trade", "order", "buy", "sell"],                     meaning: "交易/兑换功能" },
    { keywords: ["stake", "staking", "reward", "claim", "dividend", "yield"],  meaning: "质押/收益功能" },
    { keywords: ["vault", "lend", "borrow", "collateral", "leverage"],         meaning: "金库/借贷功能" },
    { keywords: ["whitelist", "blacklist", "ban", "restrict", "permission"],   meaning: "权限/黑白名单" },
    { keywords: ["announcement", "notice", "banner", "popup", "campaign"],     meaning: "公告/运营活动" },
    { keywords: ["config", "setting", "param", "option", "flag", "enable"],    meaning: "系统配置/功能开关" },
    { keywords: ["airdrop", "distribute", "allocation"],                       meaning: "空投/分发" },
    { keywords: ["referral", "invite", "inviteCode", "affiliate"],             meaning: "邀请/推荐机制" },
    { keywords: ["level", "tier", "vip", "rank", "grade"],                     meaning: "等级/分层体系" },
    { keywords: ["limit", "max", "min", "threshold", "cap", "ceiling"],        meaning: "限额/阈值设定" },
    { keywords: ["status", "state", "phase", "stage"],                         meaning: "状态/阶段标记" },
    { keywords: ["create", "launch", "deploy", "publish", "issue"],            meaning: "创建/发行流程" },
    { keywords: ["template", "preset", "model"],                               meaning: "模板/预设配置" },
  ];

  const matched = new Set();
  for (const fieldName of allFieldNames) {
    for (const sem of FIELD_SEMANTICS) {
      if (matched.has(sem.meaning)) continue;
      for (const kw of sem.keywords) {
        if (fieldName.includes(kw.toLowerCase())) {
          matched.add(sem.meaning);
          break;
        }
      }
    }
  }
  if (matched.size > 0) hints.push(...matched);

  // ── 从 URL 路径推断 ──
  const URL_HINTS = [
    { re: /config/i,        hint: "平台配置" },
    { re: /user|account/i,  hint: "用户服务" },
    { re: /token/i,         hint: "代币管理" },
    { re: /trade|swap/i,    hint: "交易接口" },
    { re: /nonce|login/i,   hint: "认证/登录" },
    { re: /create|launch/i, hint: "创建/发行" },
    { re: /pool/i,          hint: "底池管理" },
  ];
  for (const uh of URL_HINTS) {
    if (uh.re.test(endpoint) && !hints.includes(uh.hint)) {
      hints.unshift(uh.hint);
    }
  }

  // ── 从实际响应值中提取关键样本 ──
  const sampleLines = [];
  const valueEntries = Object.entries(allValues);
  // 挑选有辨识度的值（布尔、短字符串、小数字），最多展示 15 个
  const meaningful = valueEntries.filter(([k, v]) => {
    if (isDynamicField(k)) return false;
    if (typeof v === "boolean") return true;
    if (typeof v === "number") return true;
    if (typeof v === "string" && v.length > 0 && v.length <= 100 && !v.startsWith("[hash:")) return true;
    return false;
  });
  for (const [k, v] of meaningful) {
    sampleLines.push(`  ${k}: ${v}`);
  }

  if (hints.length === 0 && sampleLines.length === 0) return null;

  const parts = [];
  if (hints.length > 0) {
    parts.push(`**🔍 推断用途：** ${hints.slice(0, 5).join("、")}`);
  }
  if (sampleLines.length > 0) {
    parts.push(`**📎 关键字段样本：**`);
    for (const line of sampleLines) parts.push(`- ${diffSnippet(line, 160)}`);
  }
  return parts.join("\n");
}

function formatApiChanges(changes, apiValues, inline = false) {
  const lines = [];
  for (const c of changes) {
    const label = apiEndpointLabel(c.endpoint);
    const link = apiEndpointLink(c.endpoint);
    lines.push(inline ? cardStatus('changed', `结构 / ${c.type}`) : `**📡 API ${c.type}：${link}**`);
    if (!inline && label !== c.endpoint) lines.push(`  key: \`${c.endpoint}\``);
    if (c.added?.length || c.removed?.length || c.changed?.length) {
      if (c.added?.length) {
        lines.push("**新增字段：**");
        for (const f of c.added) lines.push(formatAddedLine(f, "", 180));
      }
      if (c.removed?.length) {
        lines.push("**删除字段：**");
        for (const f of c.removed) lines.push(formatRemovedLine(f, "", 180));
      }
      if (c.changed?.length) {
        lines.push("**类型变化：**");
        for (const f of c.changed) {
          const parsed = String(f).match(/^([^:]+):\s*(.*?)\s*→\s*(.*)$/);
          lines.push(parsed ? formatValueChangeLine(parsed[1], parsed[2], parsed[3]) : `- ${changedText(f)}`);
        }
      }
    }
    // 对新接口 / 有新增字段的变更，尝试推断业务用途
    if (c.type === "新接口结构" || (c.added && c.added.length > 0)) {
      const endpointValues = apiValues?.[c.endpoint] || {};
      const purpose = inferEndpointPurpose(c.endpoint, c.added, endpointValues);
      if (purpose) lines.push(purpose);
    }
    if (!inline) lines.push("---");
  }
  return lines.join("\n");
}

/* ── API 响应值监控（不仅仅是结构） ── */

// 不适合做值对比的端点（每次请求返回不同数据）
const API_VALUE_SKIP_ENDPOINTS = new Set([
  "token_ranking_cap",      // 排行数据高频变化，结构监控即可
  "token_ranking_binance",
  "token_search_new",       // 列表内容高频变化，结构监控即可
  "token_search_cap",
  "kol_teams",              // 活动积分榜高频变化，结构监控即可
  "kol_traders",
]);

// 每次请求可能变化的动态字段名模式（不区分端点的通用过滤）
const DYNAMIC_VALUE_PATTERNS = [
  /nonce/i, /timestamp/i, /(?:create|update|server|request|response|current|login|access)Time$/i,
  /(?:access|refresh|auth|bearer|session|tenant)[_-]?[Tt]oken$/,  // 只匹配认证类 token，不匹配 tokenAddress 等
  /session[_-]?[Ii]d$/i, /requestId/i, /traceId/i,
  /(?:^|_)signature$/i, /^sign$/i,  // 精确匹配 sign/signature，不匹配 design/assign 等
  /expir(?:e[ds]?|ation|y)(?:At|Time|Date)?$/i,  // 只匹配过期时间类字段
  /random/i,
];

function isDynamicField(key) {
  return DYNAMIC_VALUE_PATTERNS.some(re => re.test(key));
}

function stableApiValuesForSnapshot(endpoint, values) {
  if (!values || API_VALUE_SKIP_ENDPOINTS.has(endpoint)) return null;
  const stable = {};
  for (const [key, value] of Object.entries(values)) {
    if (!isDynamicField(key)) stable[key] = value;
  }
  return stable;
}

function stableApiValuesSnapshot(valuesByEndpoint) {
  const result = {};
  for (const [endpoint, values] of Object.entries(valuesByEndpoint || {})) {
    const stableValues = stableApiValuesForSnapshot(endpoint, values);
    if (stableValues !== null) result[endpoint] = stableValues;
  }
  return result;
}

function extractApiValues(obj, prefix = "", depth = 0) {
  const result = {};
  if (obj === null || obj === undefined || depth > 6) return result;
  if (Array.isArray(obj)) {
    if (obj.length <= 10) {
      result[prefix + "[]"] = JSON.stringify(obj);
    } else {
      result[prefix + "[].length"] = obj.length;
    }
    return result;
  }
  if (typeof obj === "object") {
    for (const [k, v] of Object.entries(obj)) {
      const path = prefix ? `${prefix}.${k}` : k;
      if (typeof v === "boolean" || typeof v === "number") {
        result[path] = v;
      } else if (typeof v === "string") {
        result[path] = v.length > 200 ? `[hash:${md5(v).slice(0, 8)}]` : v;
      } else if (Array.isArray(v)) {
        Object.assign(result, extractApiValues(v, path, depth + 1));
      } else if (typeof v === "object" && v !== null) {
        Object.assign(result, extractApiValues(v, path, depth + 1));
      }
    }
  }
  return result;
}

function stabilizePublicConfigLength(state, values, now) {
  const key = "data[].length";
  const baseline = state.apiValues?.public_config?.[key];
  const observed = values.public_config?.[key];
  if (!Number.isInteger(baseline) || !Number.isInteger(observed) || observed === baseline) {
    delete state._publicConfigLengthCandidate;
    return values;
  }
  const candidate = observeStableValue(state._publicConfigLengthCandidate, observed, now, CONFIG.intervals.api * 3);
  if (stableValueConfirmed(candidate)) {
    delete state._publicConfigLengthCandidate;
    return values;
  }
  state._publicConfigLengthCandidate = candidate;
  return { ...values, public_config: { ...values.public_config, [key]: baseline } };
}

function diffApiValues(oldValues, newValues) {
  if (!oldValues || !newValues) return [];
  const changes = [];
  for (const [endpoint, newVals] of Object.entries(newValues)) {
    // 跳过已知的动态端点
    if (API_VALUE_SKIP_ENDPOINTS.has(endpoint)) continue;
    if (hasTransientApiErrorMarkers(newVals)) {
      log(`  [API] ${apiEndpointLabel(endpoint)} 临时错误响应值已忽略`);
      continue;
    }
    const oldVals = oldValues[endpoint];
    if (!oldVals) { changes.push({ type: "新端点值", endpoint, values: newVals }); continue; }
    if (hasTransientApiErrorMarkers(oldVals) && !hasTransientApiErrorMarkers(newVals)) {
      log(`  [API] ${apiEndpointLabel(endpoint)} 旧响应值为临时错误，已静默恢复`);
      continue;
    }
    const fieldChanges = [];
    for (const [key, val] of Object.entries(newVals)) {
      // 跳过已知的动态字段
      if (isDynamicField(key)) continue;
      if (!(key in oldVals)) {
        fieldChanges.push({ action: "added", key, value: val });
      } else if (String(oldVals[key]) !== String(val)) {
        fieldChanges.push({ action: "changed", key, old: oldVals[key], new: val });
      }
    }
    for (const key of Object.keys(oldVals)) {
      if (isDynamicField(key)) continue;
      if (!(key in newVals)) fieldChanges.push({ action: "removed", key, value: oldVals[key] });
    }
    if (fieldChanges.length > 0) {
      changes.push({ type: "值变更", endpoint, fieldChanges });
    }
  }
  return changes;
}

function formatApiValueChanges(changes, inline = false) {
  if (changes.length === 0) return "";
  const displayValue = value => value === null ? "null" : value;
  const lines = [];
  for (const c of changes) {
    if (c.type === "新端点值" && c.values) {
      const label = apiEndpointLabel(c.endpoint);
      const link = apiEndpointLink(c.endpoint);
      lines.push(inline ? cardStatus('added', '新端点响应值') : `**📊 API 新端点响应值：${link}**`);
      if (!inline && label !== c.endpoint) lines.push(`  key: \`${c.endpoint}\``);
      const entries = Object.entries(c.values).filter(([k]) => !isDynamicField(k));
      if (entries.length > 0) {
        for (const [k, v] of entries) {
          lines.push(`- ${diffSnippet(k)}: ${diffSnippet(displayValue(v))}`);
        }
      }
    } else {
      const label = apiEndpointLabel(c.endpoint);
      const link = apiEndpointLink(c.endpoint);
      lines.push(inline ? cardStatus('changed', '响应值变更') : `**📊 API 响应值变更：${link}**`);
      if (!inline && label !== c.endpoint) lines.push(`  key: \`${c.endpoint}\``);
      if (c.fieldChanges) {
        for (const fc of c.fieldChanges) {
          if (fc.action === "added") lines.push(formatAddedLine(fc.key, displayValue(fc.value)));
          else if (fc.action === "removed") lines.push(formatRemovedLine(fc.key, displayValue(fc.value)));
          else if (fc.action === "changed") lines.push(formatValueChangeLine(fc.key, displayValue(fc.old), displayValue(fc.new)));
        }
      }
    }
    if (!inline) lines.push("---");
  }
  return lines.join("\n");
}

function formatApiCard(apiChanges, valueChanges, apiValues) {
  const endpoints = new Map();
  for (const [kind, changes] of [['shape', apiChanges], ['values', valueChanges]]) {
    for (const change of changes) {
      if (!endpoints.has(change.endpoint)) endpoints.set(change.endpoint, { shape: [], values: [] });
      endpoints.get(change.endpoint)[kind].push(change);
    }
  }
  return [...endpoints].map(([endpoint, { shape, values }]) => [
    `## 📡 ${apiEndpointLink(endpoint)}`,
    apiEndpointLabel(endpoint) !== endpoint ? `接口键 \`${endpoint}\`` : '',
    formatApiChanges(shape, apiValues, true),
    formatApiValueChanges(values, true),
  ].filter(Boolean).join('\n')).join('\n\n');
}

/* ── OpenFour 业务模板监控（新模板 / 状态变化）── */

const OPENFOUR_TEMPLATE_STABLE_FIELDS = [
  "id",
  "name",
  "tag",
  "userAddress",
  "userImg",
  "codeType",
  "amount",
  "descr",
  "status",
  "time",
  "imgUrl",
];

function normalizeOpenFourTemplate(item) {
  const id = item?.id == null ? "" : String(item.id);
  if (!id) return null;
  const out = { id };
  for (const key of OPENFOUR_TEMPLATE_STABLE_FIELDS) {
    if (key === "id") continue;
    const value = item?.[key];
    out[key] = value == null ? "" : String(value);
  }
  return out;
}

function normalizeOpenFourTemplates(items) {
  const map = {};
  const normalizedItems = (items || [])
    .map(item => normalizeOpenFourTemplate(item))
    .filter(Boolean)
    .sort((a, b) => String(a.id).localeCompare(String(b.id)));
  for (const item of normalizedItems) {
    map[item.id] = item;
  }
  return map;
}

async function fetchOpenFourTemplates() {
  const url = `${CONFIG.apiBase}/v1/public/token_template/search`;
  const res = await fetchProbe(url, {
    method: "POST",
    headers: {
      "Accept": "application/json, text/plain, */*",
      "Content-Type": "application/json",
      "Origin": CONFIG.siteUrl,
      "Referer": `${CONFIG.siteUrl}/`,
      "User-Agent": nextUA(),
    },
    body: JSON.stringify({ sort: "LAST" }),
  }, 10_000);
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const json = await res.json();
  if (json?.code !== 0 && json?.code !== "0") {
    throw new Error(`API code=${json?.code}: ${json?.message || json?.msg || ""}`);
  }
  if (!Array.isArray(json.data)) throw new Error("template search data is not an array");
  return normalizeOpenFourTemplates(json.data);
}

function diffOpenFourTemplates(oldMap = {}, newMap = {}) {
  const added = [];
  const statusChanged = [];
  for (const [id, item] of Object.entries(newMap)) {
    const old = oldMap[id];
    if (!old) {
      added.push(item);
      continue;
    }
    const oldStatus = String(old.status || "");
    const newStatus = String(item.status || "");
    if (oldStatus !== newStatus) statusChanged.push({ old, item, oldStatus, newStatus });
  }
  return { added, statusChanged };
}

function formatOpenFourTemplate(item) {
  const lines = [];
  lines.push(`id: ${item.id}`);
  lines.push(`name: ${item.name || "未知"}`);
  lines.push(`status: ${item.status || "未知"}`);
  if (item.tag) lines.push(`tag: ${item.tag}`);
  if (item.codeType) lines.push(`codeType: ${item.codeType}`);
  if (item.amount) lines.push(`amount: ${item.amount}`);
  if (item.userAddress) lines.push(`author: ${item.userAddress}`);
  if (item.time) lines.push(`time: ${item.time}`);
  if (item.imgUrl) lines.push(`imgUrl: ${item.imgUrl}`);
  if (item.descr) {
    lines.push(`descr: ${item.descr}`);
  }
  return lines.join("\n");
}

function openFourTemplateDetailUrl(item) {
  if (!/^\d+$/.test(item?.id || '') || !/^(?:PUBLISHED|CREATE_PAUSED)$/i.test(item.status || '')) return '';
  return `${CONFIG.siteUrl}/zh-TW/contract/${item.id}`;
}

function openFourTemplateNoticeUrl(changes) {
  const items = [...changes.added, ...changes.statusChanged.map(change => change.item)];
  return (items.length === 1 ? openFourTemplateDetailUrl(items[0]) : '') || `${CONFIG.siteUrl}/zh-TW/contract`;
}

function formatOpenFourTemplateChanges(changes) {
  const lines = [`新增模板 ${changes.added.length} / 状态变化 ${changes.statusChanged.length}`];

  for (const item of changes.added) {
    const target = openFourTemplateDetailUrl(item);
    const label = item.name || item.id;
    lines.push(`## ${target ? pageLink(target, label) : diffSnippet(label)}`,
      cardStatus('added', String(item.status).toUpperCase() === "PUBLISHED" ? "新模板上线" : "新模板"));
    for (const line of formatOpenFourTemplate(item).split("\n")) {
      const [key, ...rest] = line.split(":");
      if (key !== 'name') lines.push(formatAddedLine(key.trim(), rest.join(":").trim(), 180));
    }
  }

  for (const c of changes.statusChanged) {
    const target = openFourTemplateDetailUrl(c.item);
    const label = c.item.name || c.item.id;
    lines.push(`## ${target ? pageLink(target, label) : diffSnippet(label)}`,
      cardStatus('changed', String(c.newStatus).toUpperCase() === "PUBLISHED" ? "模板已发布" : "模板状态变化"));
    lines.push(`- id: ${diffSnippet(c.item.id)}`);
    lines.push(formatValueChangeLine("status", c.oldStatus || "空", c.newStatus || "空"));
    if (c.item.tag) lines.push(`- tag: ${diffSnippet(c.item.tag)}`);
    if (c.item.userAddress) lines.push(`- author: ${diffSnippet(c.item.userAddress)}`);
  }

  lines.push('来源：`POST /v1/public/token_template/search`');
  return lines.join("\n");
}

function sortPresetIds(ids = []) {
  return [...new Set((ids || []).map(id => String(id)).filter(Boolean))].sort((a, b) => {
    try {
      const ai = BigInt(a), bi = BigInt(b);
      return ai < bi ? -1 : ai > bi ? 1 : 0;
    } catch {
      return a.localeCompare(b);
    }
  });
}

async function runOpenFourTemplateCheck() {
  const templates = await fetchOpenFourTemplates();
  if (!snapshot) snapshot = {};
  if (!snapshot.openFourTemplates) {
    snapshot.openFourTemplates = templates;
    snapshot.openFourTemplatesLastPollAt = new Date().toISOString();
    await saveSnapshot(snapshot);
    log(`[OpenFour模板] 首次记录：${Object.keys(templates).length} 个模板`);
    return;
  }

  const changes = diffOpenFourTemplates(snapshot.openFourTemplates, templates);
  const hasChanges = changes.added.length > 0 || changes.statusChanged.length > 0;
  const snapshotChanged = !jsonEqual(snapshot.openFourTemplates, templates);
  if (snapshotChanged) snapshot.openFourTemplates = templates;
  if (snapshotChanged || hasChanges) snapshot.openFourTemplatesLastPollAt = new Date().toISOString();
  else templateHeartbeat = new Date().toISOString(); // piggyback on the next atomic commit

  if (hasChanges) {
    const count = changes.added.length + changes.statusChanged.length;
    log(`[OpenFour模板] 检测到 ${count} 项变化（新增 ${changes.added.length}，状态 ${changes.statusChanged.length}）`);
    const title = `OpenFour 模板变更（${count}项）`;
    const content = formatOpenFourTemplateChanges(changes);
    await saveSnapshot(snapshot);
    appendHistory("openfour", title, content.slice(0, 300), content);
    const url = openFourTemplateNoticeUrl(changes);
    await enqueueNotification({ title, content, template: "orange", moduleContext: "Four.meme OpenFour 业务模板变更", url,
      cardOpts: { showDetailLink: url.endsWith('/contract') } });
  }

  if (snapshotChanged || hasChanges) {
    await saveSnapshot(snapshot);
  }
}

/* ── OpenFour Registry 日志触发的新模块发现 ── */

const OPEN_FOUR_REGISTRY_SELECTORS = {
  getPresetIdsCount: "0x40f985a9",
  getPresetIdsByBatch: "0x35a9d950",
  resolvePresetImplementations: "0x6c512d72",
  getPresetTokenImpl: "0x07632308",
};

const OPEN_FOUR_MODULE_ROLES = [
  "tokenModule",
  "vaultModule",
  "curveModule",
  "tradeModule",
  "migrateModule",
  "customDataModule",
];

function openFourRegistryCallData(selector, ...uintArgs) {
  return selector + uintArgs.map(arg => encodeUint256(arg)).join("");
}

function nonZeroAddress(addr) {
  const normalized = normalizeAddress(addr);
  return normalized && normalized !== ZERO_ADDRESS ? normalized : "";
}

async function fetchOpenFourPresetIds(rpcBatchFn = bscRpcBatch) {
  const registry = normalizeAddress(CONFIG.contracts.openFourRegistry);
  if (!registry) return [];
  const [countHex] = await rpcBatchFn([{
    method: "eth_call",
    params: [{ to: registry, data: OPEN_FOUR_REGISTRY_SELECTORS.getPresetIdsCount }, "latest"],
  }]);
  if (!isValidRpcHex(countHex, { bytes: 32 })) throw new Error("OpenFour preset 数量读取失败");
  const count = Number(decodeUint256(countHex));
  if (!Number.isSafeInteger(count) || count < 0 || count > 100_000) throw new Error("OpenFour preset 数量无效");
  if (count === 0) return [];

  const calls = [];
  const batchSize = 50;
  for (let index = 0; index < count; index += batchSize) {
    calls.push({
      method: "eth_call",
      params: [{
        to: registry,
        data: openFourRegistryCallData(
          OPEN_FOUR_REGISTRY_SELECTORS.getPresetIdsByBatch,
          index,
          Math.min(batchSize, count - index)
        ),
      }, "latest"],
    });
  }
  const results = await rpcBatchFn(calls);
  if (results.length !== calls.length || results.some(r => !isValidRpcHex(r) || r.length < 130)) throw new Error("OpenFour preset 列表读取失败");
  const ids = results.flatMap(r => decodeUintArray(r));
  if (ids.length !== count || new Set(ids).size !== count) throw new Error("OpenFour preset 列表不完整");
  return [...new Set(ids)].sort((a, b) => {
    const ai = BigInt(a), bi = BigInt(b);
    return ai < bi ? -1 : ai > bi ? 1 : 0;
  });
}

function addOpenFourModuleEntry(map, address, role, presetId) {
  const addr = nonZeroAddress(address);
  if (!addr) return;
  if (!map[addr]) map[addr] = { address: addr, roles: [], presetIds: [] };
  if (!map[addr].roles.includes(role)) map[addr].roles.push(role);
  const preset = String(presetId);
  if (!map[addr].presetIds.includes(preset)) map[addr].presetIds.push(preset);
}

function decodeOpenFourResolvedModules(hex) {
  if (!hex || hex === "0x") return {};
  const out = {};
  for (let i = 0; i < OPEN_FOUR_MODULE_ROLES.length; i++) {
    const addr = nonZeroAddress(decodeAddress(hex, i + 1));
    if (addr) out[OPEN_FOUR_MODULE_ROLES[i]] = addr;
  }
  return out;
}

async function fetchOpenFourDiscoveredModules() {
  const registry = normalizeAddress(CONFIG.contracts.openFourRegistry);
  const presetIds = await fetchOpenFourPresetIds();
  const byAddress = {};
  if (!registry || presetIds.length === 0) {
    return { registry, presetIds, byAddress };
  }

  const calls = [];
  const callMeta = [];
  for (const presetId of presetIds) {
    calls.push({
      method: "eth_call",
      params: [{ to: registry, data: openFourRegistryCallData(OPEN_FOUR_REGISTRY_SELECTORS.resolvePresetImplementations, presetId) }, "latest"],
    });
    callMeta.push({ presetId, type: "modules" });
    calls.push({
      method: "eth_call",
      params: [{ to: registry, data: openFourRegistryCallData(OPEN_FOUR_REGISTRY_SELECTORS.getPresetTokenImpl, presetId) }, "latest"],
    });
    callMeta.push({ presetId, type: "tokenImpl" });
  }

  const results = await bscRpcBatch(calls);
  if (results.length !== calls.length) throw new Error("OpenFour 模块批量响应不完整");
  for (let i = 0; i < results.length; i++) {
    const hex = results[i];
    if (!isValidRpcHex(hex) || hex.length < (callMeta[i].type === "tokenImpl" ? 66 : 2 + 64 * (OPEN_FOUR_MODULE_ROLES.length + 1))) throw new Error("OpenFour 模块实现读取失败");
    const meta = callMeta[i];
    if (meta.type === "tokenImpl") {
      addOpenFourModuleEntry(byAddress, decodeAddress(hex, 0), "tokenImpl", meta.presetId);
      continue;
    }
    const modules = decodeOpenFourResolvedModules(hex);
    for (const [role, address] of Object.entries(modules)) {
      addOpenFourModuleEntry(byAddress, address, role, meta.presetId);
    }
  }

  for (const item of Object.values(byAddress)) {
    item.roles.sort();
    item.presetIds.sort((a, b) => {
      const ai = BigInt(a), bi = BigInt(b);
      return ai < bi ? -1 : ai > bi ? 1 : 0;
    });
  }

  return { registry, presetIds, byAddress };
}

function diffOpenFourModules(oldState, newState) {
  const oldMap = oldState?.byAddress || {};
  const newModules = [];
  for (const [address, item] of Object.entries(newState.byAddress || {})) {
    if (!oldMap[address]) newModules.push(item);
  }
  return newModules.sort((a, b) => a.address.localeCompare(b.address));
}

function diffOpenFourPresetIds(oldState, newState) {
  const oldSet = new Set(sortPresetIds(oldState?.presetIds || []));
  const newSet = new Set(sortPresetIds(newState?.presetIds || []));
  return {
    added: sortPresetIds([...newSet].filter(id => !oldSet.has(id))),
    removed: sortPresetIds([...oldSet].filter(id => !newSet.has(id))),
  };
}

function openFourRegistryEvidence(context) {
  return [
    context.reason ? `触发：${context.reason}` : '',
    context.txHash ? cardLink('查看交易', `https://bscscan.com/tx/${context.txHash}`) : '',
    context.blockNumber ? bscBlockLink(context.blockNumber) : '',
  ].filter(Boolean).join(' / ');
}

function formatOpenFourNewModules(newModules, context = {}) {
  const lines = [
    `## ${bscAddressLink(CONFIG.contracts.openFourRegistry, 'Open Four Registry')}`,
    cardStatus('added', `新增模块实现 ${newModules.length} 个`),
  ];
  if (context.presetIds?.length) lines.push(`本轮链上 presetIds：${context.presetIds.join(" / ")}`);

  for (const item of newModules) {
    const roles = item.roles.map(role => diffSnippet(role)).join(' / ') || '-';
    const ids = item.presetIds.map(id => diffSnippet(id)).join(' / ') || '-';
    lines.push(bscAddressLink(item.address), `角色：${roles} · presetIds：${ids}`);
  }

  return [...lines, openFourRegistryEvidence(context)].filter(Boolean).join("\n");
}

function formatOpenFourPresetIdChanges(changes, context = {}) {
  const lines = [`## ${bscAddressLink(CONFIG.contracts.openFourRegistry, 'Open Four Registry')}`,
    `链上 presetIds 总数：${context.presetIds?.length ?? 0} 个`];

  if (changes.added.length > 0) {
    lines.push(cardStatus('added', "新增 presetIds"), changes.added.map(id => diffSnippet(id)).join(' / '));
  }
  if (changes.removed.length > 0) {
    lines.push(cardStatus('removed', "移除 presetIds"), changes.removed.map(id => diffSnippet(id)).join(' / '));
  }
  return [...lines, openFourRegistryEvidence(context)].filter(Boolean).join("\n");
}

async function runOpenFourModuleDiscoveryCheck(context = {}) {
  const discovered = await fetchOpenFourDiscoveredModules();
  if (!snapshot) snapshot = {};
  const oldState = snapshot.openFourModules || null;
  const newModules = oldState ? diffOpenFourModules(oldState, discovered) : [];
  const presetIdChanges = oldState ? diffOpenFourPresetIds(oldState, discovered) : { added: [], removed: [] };
  const moduleSnapshotChanged = !oldState || !jsonEqual(
    { registry: oldState.registry, presetIds: oldState.presetIds, byAddress: oldState.byAddress },
    { registry: discovered.registry, presetIds: discovered.presetIds, byAddress: discovered.byAddress }
  );
  snapshot.openFourModules = {
    registry: discovered.registry,
    presetIds: discovered.presetIds,
    byAddress: discovered.byAddress,
    lastPollAt: new Date().toISOString(),
  };

  if (!oldState) {
    await saveSnapshot(snapshot);
    log(`[OpenFour模块] 首次记录：${Object.keys(discovered.byAddress).length} 个模块实现，${discovered.presetIds.length} 个 preset`);
    return;
  }

  if (moduleSnapshotChanged) {
    await saveSnapshot(snapshot);
  }

  if (newModules.length > 0) {
    log(`[OpenFour模块] 发现 ${newModules.length} 个新模块实现`);
    const title = `OpenFour 新模块发现（${newModules.length}个）`;
    const content = formatOpenFourNewModules(newModules, { ...context, presetIds: discovered.presetIds });
    appendHistory("openfour", title, content.slice(0, 300), content);
    await enqueueNotification({ title, content, template: "orange", moduleContext: "Four.meme OpenFour Registry 新模块发现", url: `https://bscscan.com/address/${CONFIG.contracts.openFourRegistry}`, cardOpts: { showDetailLink: false } });
  }

  if (presetIdChanges.added.length > 0 || presetIdChanges.removed.length > 0) {
    const count = presetIdChanges.added.length + presetIdChanges.removed.length;
    log(`[OpenFour presetIds] 检测到 ${count} 项变化（新增 ${presetIdChanges.added.length}，移除 ${presetIdChanges.removed.length}）`);
    const title = presetIdChanges.added.length > 0
      ? `OpenFour presetIds 注册（${presetIdChanges.added.length}个）`
      : `OpenFour presetIds 变化（${count}项）`;
    const content = formatOpenFourPresetIdChanges(presetIdChanges, { ...context, presetIds: discovered.presetIds });
    appendHistory("openfour", title, content.slice(0, 300), content);
    await enqueueNotification({ title, content, template: "orange", moduleContext: "Four.meme OpenFour presetIds 注册", url: `https://bscscan.com/address/${CONFIG.contracts.openFourRegistry}`, cardOpts: { showDetailLink: false } });
  }
}

/* ══════════════════════════════════════════
   模块 6：智能合约代码监控（RPC Batch）
   ══════════════════════════════════════════ */

/**
 * 用 RPC Batch 获取所有合约的 bytecode + EIP-1967 implementation。
 */
/**
 * 从 bytecode 中提取 4 字节函数选择器 (function selectors)
 * EVM bytecode 中 PUSH4 指令 (0x63) 后的 4 字节通常是函数选择器
 */
function extractSelectors(bytecode) {
  if (!bytecode || bytecode.length < 10) return [];
  const code = bytecode.startsWith("0x") ? bytecode.slice(2) : bytecode;
  const selectors = new Set();
  for (let i = 0; i < code.length - 8; i += 2) {
    // PUSH4 = 0x63
    if (code.slice(i, i + 2) === "63") {
      const sel = "0x" + code.slice(i + 2, i + 10);
      // 过滤掉明显不是选择器的值（全 0、全 f 等）
      if (sel !== "0x00000000" && sel !== "0xffffffff" && !/^0x0{7}/.test(sel)) {
        selectors.add(sel);
      }
    }
  }
  return [...selectors];
}

// 常见 ERC/DeFi 函数选择器 → 可读名称
const KNOWN_SELECTORS = {
  "0xa9059cbb": "transfer(address,uint256)",
  "0x23b872dd": "transferFrom(address,address,uint256)",
  "0x095ea7b3": "approve(address,uint256)",
  "0x70a08231": "balanceOf(address)",
  "0x18160ddd": "totalSupply()",
  "0xdd62ed3e": "allowance(address,address)",
  "0x313ce567": "decimals()",
  "0x06fdde03": "name()",
  "0x95d89b41": "symbol()",
  "0x8da5cb5b": "owner()",
  "0x715018a6": "renounceOwnership()",
  "0xf2fde38b": "transferOwnership(address)",
  "0x3659cfe6": "upgradeTo(address)",
  "0x4f1ef286": "upgradeToAndCall(address,bytes)",
  "0x5c60da1b": "implementation()",
  "0xf851a440": "admin()",
  "0x8f283970": "changeAdmin(address)",
  "0x3ccfd60b": "withdraw()",
  "0xd0e30db0": "deposit()",
  "0x2e1a7d4d": "withdraw(uint256)",
  "0xa694fc3a": "stake(uint256)",
  "0x2e17de78": "unstake(uint256)",
  "0xe9fad8ee": "exit()",
  "0x372500ab": "claimReward()",
  "0x38ed1739": "swapExactTokensForTokens",
  "0x7ff36ab5": "swapExactETHForTokens",
  "0x791ac947": "swapExactTokensForETH",
  "0xe8e33700": "addLiquidity",
  "0xf305d719": "addLiquidityETH",
  "0xbaa2abde": "removeLiquidity",
  "0x02751cec": "removeLiquidityETH",
  "0x40c10f19": "mint(address,uint256)",
  "0x42966c68": "burn(uint256)",
  "0x79cc6790": "burnFrom(address,uint256)",
  "0x5c975abb": "paused()",
  "0x8456cb59": "pause()",
  "0x3f4ba83a": "unpause()",
  "0x01ffc9a7": "supportsInterface(bytes4)",
  "0x6352211e": "ownerOf(uint256)",
  "0x42842e0e": "safeTransferFrom(address,address,uint256)",
  "0xb88d4fde": "safeTransferFrom(address,address,uint256,bytes)",
  [SEL.nftCount.toLowerCase()]:   "nftCount()",
  [SEL.nftAt.toLowerCase()]:      "nftAt(uint256)",
  [SEL.isAgent.toLowerCase()]:    "isAgent(address)",
  [SEL.getTokenInfo.toLowerCase()]:   "getTokenInfo(address)",
  [SEL._tokenInfos.toLowerCase()]:    "_tokenInfos(address)",
  [SEL._tokenInfoEx1s.toLowerCase()]: "_tokenInfoEx1s(address)",
  [SEL.templates.toLowerCase()]:      "templates()",
  "0x7ba9413c": "openFourCore()",
  "0x7b103999": "registry()",
  "0xf29ebf61": "feeRouter()",
  "0xf2f4eb26": "core()",
};

function isValidAddress(addr) {
  return /^0x[a-fA-F0-9]{40}$/.test(String(addr || ""));
}

function normalizeAddress(addr) {
  return isValidAddress(addr) ? String(addr).toLowerCase() : "";
}

const ZERO_ADDRESS = "0x" + "0".repeat(40);
const OPEN_FOUR_LABELS = {
  registry: "OpenFourRegistry",
  core: "OpenFourCore",
  feeRouter: "OpenFourFeeRouter",
  tools: "OpenFourTools",
};
const OPEN_FOUR_SELECTORS = {
  openFourCore: "0x7ba9413c", // openFourCore()
  registry:     "0x7b103999", // registry()
  feeRouter:    "0xf29ebf61", // feeRouter()
  core:         "0xf2f4eb26", // core()
};

function decodeRpcAddress(hex, offset = 0) {
  const clean = typeof hex === "string" && hex.startsWith("0x") ? hex.slice(2) : "";
  const start = offset * 64;
  if (clean.length < start + 64) return "";
  const addr = normalizeAddress("0x" + clean.slice(start + 24, start + 64));
  return addr && addr !== ZERO_ADDRESS ? addr : "";
}

function normalizeContractLabel(name) {
  return String(name || "")
    .trim()
    .replace(/[^\w.-]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 80);
}

function staticContractTargets() {
  return [
    { label: "TokenManager_V1",  addr: CONFIG.contracts.tokenManagerV1, source: "static" },
    { label: "TokenManager2_V2", addr: CONFIG.contracts.tokenManagerV2, source: "static" },
    { label: "Helper3_BSC",      addr: CONFIG.contracts.helper3BSC, source: "static" },
    { label: "AgentIdentifier",  addr: CONFIG.contracts.agentIdentifier, source: "static" },
  ].map(c => ({ ...c, addr: normalizeAddress(c.addr) })).filter(c => c.addr);
}

async function fetchPublicAddressContractTargets() {
  const res = await fetchSafe(`${CONFIG.apiBase}/v1/public/address`, {
    headers: { "User-Agent": nextUA(), "Accept": "application/json" },
  }, 3_000);
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const json = await res.json();
  if (json?.code !== 0 && json?.code !== "0") {
    throw new Error(`API code=${json?.code}: ${json?.message || json?.msg || ""}`);
  }
  if (!Array.isArray(json.data)) throw new Error("public address data is not an array");

  const targets = [];
  for (const item of json.data) {
    if (item?.networkCode && item.networkCode !== CONFIG.networkCode) continue;
    const addr = normalizeAddress(item?.address);
    const label = normalizeContractLabel(item?.name);
    if (!addr || !label) continue;
    targets.push({
      label,
      addr,
      source: "public_address",
      networkCode: item.networkCode || CONFIG.networkCode,
    });
  }
  return targets;
}

function previousPublicAddressContractTargets() {
  const oldFp = snapshot?.contractFingerprints || {};
  return Object.entries(oldFp)
    .filter(([label, data]) => {
      const source = String(data?.source || "");
      return isValidAddress(data?.address)
        && (source.startsWith("public_address")
          || source.startsWith("onchain")
          || label.startsWith("OpenFour"));
    })
    .map(([label, data]) => ({
      label,
      addr: normalizeAddress(data.address),
      source: data.source || "public_address",
      networkCode: data.networkCode || CONFIG.networkCode,
      cached: true,
    }));
}

function findContractTargetByLabel(targets, label) {
  return targets.find(t => t?.label === label && normalizeAddress(t.addr));
}

function previousContractTargetByLabel(label) {
  const data = snapshot?.contractFingerprints?.[label];
  const addr = normalizeAddress(data?.address);
  if (!addr) return null;
  return {
    label,
    addr,
    source: data.source || "snapshot",
    networkCode: data.networkCode || CONFIG.networkCode,
  };
}

function setContractTarget(targets, target) {
  const addr = normalizeAddress(target?.addr);
  const label = target?.label;
  if (!addr || !label) return;
  const normalized = { ...target, addr, networkCode: target.networkCode || CONFIG.networkCode };
  const idx = targets.findIndex(t => t.label === label);
  if (idx >= 0) targets[idx] = { ...targets[idx], ...normalized };
  else targets.push(normalized);
}

function addUniqueContractTarget(targets, seenLabels, seenAddresses, target) {
  const addr = normalizeAddress(target?.addr);
  const label = target?.label;
  if (!addr || !label) return false;
  if (seenLabels.has(label) || seenAddresses.has(addr)) return false;
  targets.push({ ...target, addr, networkCode: target.networkCode || CONFIG.networkCode });
  seenLabels.add(label);
  seenAddresses.add(addr);
  return true;
}

async function fetchOnchainOpenFourTargets(publicTargets = []) {
  const targets = [];
  const publicRegistry = findContractTargetByLabel(publicTargets, OPEN_FOUR_LABELS.registry);
  const cachedRegistry = previousContractTargetByLabel(OPEN_FOUR_LABELS.registry);
  const configuredRegistry = normalizeAddress(CONFIG.contracts.openFourRegistry);
  const registryAddr = normalizeAddress(publicRegistry?.addr || cachedRegistry?.addr || configuredRegistry);
  if (!registryAddr) return targets;
  const registrySource = publicRegistry ? (publicRegistry.cached ? "snapshot_seed" : "public_address_seed") : (cachedRegistry ? "snapshot_seed" : "configured_registry_seed");
  const registryVia = publicRegistry ? (publicRegistry.cached ? "snapshot seed" : "/v1/public/address seed") : (cachedRegistry ? "snapshot seed" : "CONFIG.contracts.openFourRegistry");

  setContractTarget(targets, {
    label: OPEN_FOUR_LABELS.registry,
    addr: registryAddr,
    source: registrySource,
    discoveredVia: registryVia,
  });

  const fallbackCore = findContractTargetByLabel(publicTargets, OPEN_FOUR_LABELS.core)
    || previousContractTargetByLabel(OPEN_FOUR_LABELS.core);
  const fallbackFeeRouter = findContractTargetByLabel(publicTargets, OPEN_FOUR_LABELS.feeRouter)
    || previousContractTargetByLabel(OPEN_FOUR_LABELS.feeRouter);
  const fallbackTools = findContractTargetByLabel(publicTargets, OPEN_FOUR_LABELS.tools)
    || previousContractTargetByLabel(OPEN_FOUR_LABELS.tools);

  const [coreHex] = await bscRpcBatch([{
    method: "eth_call",
    params: [{ to: registryAddr, data: OPEN_FOUR_SELECTORS.openFourCore }, "latest"],
  }]);
  let coreAddr = decodeRpcAddress(coreHex);
  if (coreAddr) {
    setContractTarget(targets, {
      label: OPEN_FOUR_LABELS.core,
      addr: coreAddr,
      source: "onchain_registry",
      discoveredVia: "OpenFourRegistry.openFourCore()",
      linkedRegistry: registryAddr,
    });
  } else if (fallbackCore?.addr) {
    coreAddr = normalizeAddress(fallbackCore.addr);
    setContractTarget(targets, {
      ...fallbackCore,
      source: `${fallbackCore.source || "public_address"}_fallback`,
      discoveredVia: "fallback: OpenFourRegistry.openFourCore() unavailable",
    });
  }

  let feeRouterAddr = "";
  if (coreAddr) {
    const [coreRegistryHex, feeRouterHex] = await bscRpcBatch([
      { method: "eth_call", params: [{ to: coreAddr, data: OPEN_FOUR_SELECTORS.registry }, "latest"] },
      { method: "eth_call", params: [{ to: coreAddr, data: OPEN_FOUR_SELECTORS.feeRouter }, "latest"] },
    ]);
    const linkedRegistry = decodeRpcAddress(coreRegistryHex);
    feeRouterAddr = decodeRpcAddress(feeRouterHex);
    const coreTarget = findContractTargetByLabel(targets, OPEN_FOUR_LABELS.core);
    if (coreTarget) {
      if (linkedRegistry) coreTarget.linkedRegistry = linkedRegistry;
      if (feeRouterAddr) coreTarget.linkedFeeRouter = feeRouterAddr;
    }

    if (feeRouterAddr) {
      setContractTarget(targets, {
        label: OPEN_FOUR_LABELS.feeRouter,
        addr: feeRouterAddr,
        source: "onchain_core",
        discoveredVia: "OpenFourCore.feeRouter()",
        linkedCore: coreAddr,
        linkedRegistry: linkedRegistry || registryAddr,
      });
    }
  }

  if (!feeRouterAddr && fallbackFeeRouter?.addr) {
    feeRouterAddr = normalizeAddress(fallbackFeeRouter.addr);
    setContractTarget(targets, {
      ...fallbackFeeRouter,
      source: `${fallbackFeeRouter.source || "public_address"}_fallback`,
      discoveredVia: "fallback: OpenFourCore.feeRouter() unavailable",
    });
  }

  if (feeRouterAddr) {
    const [routerCoreHex, routerRegistryHex] = await bscRpcBatch([
      { method: "eth_call", params: [{ to: feeRouterAddr, data: OPEN_FOUR_SELECTORS.core }, "latest"] },
      { method: "eth_call", params: [{ to: feeRouterAddr, data: OPEN_FOUR_SELECTORS.registry }, "latest"] },
    ]);
    const routerCore = decodeRpcAddress(routerCoreHex);
    const routerRegistry = decodeRpcAddress(routerRegistryHex);
    const routerTarget = findContractTargetByLabel(targets, OPEN_FOUR_LABELS.feeRouter);
    if (routerTarget) {
      if (routerCore) routerTarget.linkedCore = routerCore;
      if (routerRegistry) routerTarget.linkedRegistry = routerRegistry;
      if (!routerTarget.source?.startsWith("onchain") && routerCore && coreAddr && routerCore === coreAddr) {
        routerTarget.source = "public_address_onchain_verified";
        routerTarget.discoveredVia = "OpenFourFeeRouter.core() -> OpenFourCore";
      }
    }
  }

  if (fallbackTools?.addr) {
    let toolsCore = "";
    if (coreAddr) {
      const [toolsCoreHex] = await bscRpcBatch([{
        method: "eth_call",
        params: [{ to: normalizeAddress(fallbackTools.addr), data: OPEN_FOUR_SELECTORS.core }, "latest"],
      }]);
      toolsCore = decodeRpcAddress(toolsCoreHex);
    }
    const verified = Boolean(toolsCore && coreAddr && toolsCore === coreAddr);
    setContractTarget(targets, {
      ...fallbackTools,
      source: verified ? "public_address_onchain_verified" : (fallbackTools.source || "public_address"),
      discoveredVia: verified ? "OpenFourTools.core() -> OpenFourCore" : "public address fallback",
      linkedCore: toolsCore || undefined,
    });
  }

  return targets;
}

async function buildContractTargets() {
  const targets = [];
  const seenLabels = new Set();
  const seenAddresses = new Set();
  for (const target of staticContractTargets()) {
    addUniqueContractTarget(targets, seenLabels, seenAddresses, target);
  }
  const cachedPublicTargets = previousPublicAddressContractTargets();
  const publicTargetsPromise = fetchPublicAddressContractTargets().catch(err => {
    log(`[合约] 公共地址接口获取失败，复用 ${cachedPublicTargets.length} 个缓存目标：${err.message}`);
    return cachedPublicTargets;
  });
  let onchainTargets = [];

  try {
    onchainTargets = await fetchOnchainOpenFourTargets(cachedPublicTargets);
  } catch (err) {
    log(`[合约] OpenFour 链上发现失败，改用公共/缓存目标：${err.message}`);
  }

  const publicTargets = await publicTargetsPromise;
  const discoveredRegistry = findContractTargetByLabel(onchainTargets, OPEN_FOUR_LABELS.registry);
  const publicRegistry = findContractTargetByLabel(publicTargets, OPEN_FOUR_LABELS.registry);
  const hasVerifiedTools = Boolean(findContractTargetByLabel(onchainTargets, OPEN_FOUR_LABELS.tools));
  const hasPublicTools = Boolean(findContractTargetByLabel(publicTargets, OPEN_FOUR_LABELS.tools));
  const shouldRefreshFromPublic = (publicRegistry?.addr && publicRegistry.addr !== discoveredRegistry?.addr)
    || (hasPublicTools && !hasVerifiedTools);
  if (shouldRefreshFromPublic) {
    try {
      onchainTargets = await fetchOnchainOpenFourTargets(publicTargets);
    } catch (err) {
      log(`[合约] OpenFour 公共地址补种发现失败，保留缓存/配置发现结果：${err.message}`);
    }
  }

  for (const target of onchainTargets) {
    addUniqueContractTarget(targets, seenLabels, seenAddresses, target);
  }

  for (const target of publicTargets) {
    addUniqueContractTarget(targets, seenLabels, seenAddresses, target);
  }

  return targets;
}

function isValidRpcHex(value, { bytes } = {}) {
  if (typeof value !== "string" || !/^0x(?:[a-fA-F0-9]{2})*$/.test(value)) return false;
  return bytes == null || value.length === 2 + bytes * 2;
}

const contractCodeCache = new Map();
const contractCodeSummaries = new Map();
async function cachedContractBatch(calls, rpcBatchFn, cache, now = Date.now()) {
  const pending = [], indexes = [], result = [];
  calls.forEach((call, i) => {
    const key = call.params[0]?.toLowerCase();
    const entry = call.method === "eth_getCode" ? cache.get(key) : null;
    if (entry && now - entry.at < 600_000) result[i] = entry.code;
    else { pending.push(call); indexes.push(i); }
  });
  if (pending.length) {
    const values = await rpcBatchFn(pending);
    if (values.length !== pending.length) throw new Error("合约 RPC 批量响应不完整");
    values.forEach((value, j) => {
      const call = pending[j];
      result[indexes[j]] = value;
      if (call.method === "eth_getCode" && isValidRpcHex(value) && value !== "0x") {
        cache.set(call.params[0].toLowerCase(), { code: value, at: now });
      }
    });
  }
  while (cache.size > 512) cache.delete(cache.keys().next().value);
  return result;
}
function summarizeContractCode(code) {
  let summary = contractCodeSummaries.get(code);
  if (!summary) {
    summary = { hash: md5(code), size: Math.floor((code.length - 2) / 2), selectors: extractSelectors(code) };
    contractCodeSummaries.set(code, summary);
    while (contractCodeSummaries.size > 512) contractCodeSummaries.delete(contractCodeSummaries.keys().next().value);
  }
  return summary;
}

async function fetchContractFingerprintsForTargets(bscContracts, rpcBatchFn = bscRpcBatch, cache = rpcBatchFn === bscRpcBatch ? contractCodeCache : new Map()) {
  const result = {};

  // 主合约代码与代理槽在同一批读取，避免不兼容的 eth_getProof 增加一次往返。
  const calls = [];
  for (const c of bscContracts) {
    calls.push({ method: "eth_getStorageAt", params: [c.addr, CONFIG.eip1967Slot, "latest"] });
    calls.push({ method: "eth_getCode", params: [c.addr, "latest"] });
  }
  const batchResults = await cachedContractBatch(calls, rpcBatchFn, cache);

  for (let i = 0; i < bscContracts.length; i++) {
    const c = bscContracts[i];
    const rawSlot = batchResults[i * 2];
    const code = batchResults[i * 2 + 1];
    if (!isValidRpcHex(rawSlot, { bytes: 32 })) {
      throw new Error(`合约 ${c.label} 代理槽读取失败，保留上一轮快照`);
    }
    if (!isValidRpcHex(code)) {
      throw new Error(`合约 ${c.label} 字节码读取失败，保留上一轮快照`);
    }
    result[c.label] = {
      codeHash: summarizeContractCode(code).hash,
      codeSize: summarizeContractCode(code).size,
      address: c.addr,
      selectors: summarizeContractCode(code).selectors,
      source: c.source || "static",
      networkCode: c.networkCode || CONFIG.networkCode,
    };
    for (const field of ["discoveredVia", "linkedRegistry", "linkedCore", "linkedFeeRouter"]) {
      if (c[field]) result[c.label][field] = c[field];
    }
    const impl = normalizeAddress("0x" + rawSlot.slice(-40));
    if (impl && impl !== ZERO_ADDRESS) {
      result[c.label].implAddress = impl;
    }
  }

  const implItems = Object.entries(result).filter(([, item]) => item.implAddress);
  const implCodes = implItems.length > 0
    ? await cachedContractBatch(implItems.map(([, item]) => ({ method: "eth_getCode", params: [item.implAddress, "latest"] })), rpcBatchFn, cache)
    : [];
  for (let i = 0; i < implItems.length; i++) {
    const [label, item] = implItems[i];
    const code = implCodes[i];
    if (!isValidRpcHex(code)) {
      throw new Error(`合约 ${label} implementation 字节码读取失败，保留上一轮快照`);
    }
    item.implCodeHash = summarizeContractCode(code).hash;
    item.implCodeSize = summarizeContractCode(code).size;
    item.implSelectors = summarizeContractCode(code).selectors;
  }

  return result;
}

function diffContractFingerprints(oldFp, newFp) {
  const changes = [];
  if (!oldFp || !newFp) return changes;

  function selectorDiff(oldSels, newSels) {
    const oldSet = new Set(oldSels || []);
    const newSet = new Set(newSels || []);
    return {
      added: (newSels || []).filter(s => !oldSet.has(s)),
      removed: (oldSels || []).filter(s => !newSet.has(s)),
    };
  }
  function withContractMeta(entry, data) {
    for (const field of ["discoveredVia", "linkedRegistry", "linkedCore", "linkedFeeRouter"]) {
      if (data?.[field]) entry[field] = data[field];
    }
    return entry;
  }

  for (const [label, newData] of Object.entries(newFp)) {
    const oldData = oldFp[label];
    if (!oldData) {
      const entry = { type: "新合约", label, address: newData.address };
      // 对新合约也展示其函数选择器，帮助理解用途
      entry.source = newData.source;
      withContractMeta(entry, newData);
      const sels = newData.selectors || newData.implSelectors || [];
      if (sels.length > 0) {
        entry.selectorDiff = { added: sels, removed: [] };
      }
      changes.push(entry);
      continue;
    }
    if (normalizeAddress(oldData.address) !== normalizeAddress(newData.address)) {
      changes.push(withContractMeta({
        type: "合约地址变更", label,
        oldAddress: oldData.address,
        address: newData.address,
        source: newData.source,
      }, newData));
      continue; // Different addresses are different code baselines, not upgrades.
    }
    if (oldData.codeHash !== newData.codeHash) {
      const entry = withContractMeta({
        type: "Bytecode 变更", label, address: newData.address,
        source: newData.source,
        oldHash: oldData.codeHash, newHash: newData.codeHash,
        oldSize: oldData.codeSize, newSize: newData.codeSize,
        selectorDiff: selectorDiff(oldData.selectors, newData.selectors),
      }, newData);
      changes.push(entry);
    }
    if ((oldData.implAddress || ZERO_ADDRESS) !== (newData.implAddress || ZERO_ADDRESS)) {
      changes.push(withContractMeta({
        type: "代理升级（Implementation 变更）", label, address: newData.address,
        source: newData.source,
        oldImpl: oldData.implAddress || ZERO_ADDRESS, newImpl: newData.implAddress || ZERO_ADDRESS,
        oldSize: oldData.implCodeSize, newSize: newData.implCodeSize,
        selectorDiff: selectorDiff(oldData.implSelectors, newData.implSelectors),
      }, newData));
    }
    if (oldData.implCodeHash && newData.implCodeHash && oldData.implCodeHash !== newData.implCodeHash
        && oldData.implAddress === newData.implAddress) {
      changes.push(withContractMeta({
        type: "Implementation Bytecode 变更", label,
        address: newData.implAddress || newData.address,
        source: newData.source,
        oldHash: oldData.implCodeHash, newHash: newData.implCodeHash,
        oldSize: oldData.implCodeSize, newSize: newData.implCodeSize,
        selectorDiff: selectorDiff(oldData.implSelectors, newData.implSelectors),
      }, newData));
    }

    for (const [field, title] of [
      ["linkedRegistry", "linkedRegistry"],
      ["linkedCore", "linkedCore"],
      ["linkedFeeRouter", "linkedFeeRouter"],
    ]) {
      const oldValue = normalizeAddress(oldData[field]);
      const newValue = normalizeAddress(newData[field]);
      if (oldValue && newValue && oldValue !== newValue) {
        changes.push(withContractMeta({
          type: "链上关系变更",
          label,
          address: newData.address,
          source: newData.source,
          relationField: title,
          oldRelation: oldValue,
          relation: newValue,
        }, newData));
      }
    }
  }
  for (const label of Object.keys(oldFp)) {
    if (!(label in newFp)) changes.push({ type: "合约消失", label, address: oldFp[label].address, source: oldFp[label].source });
  }
  return changes;
}

function formatContractChanges(changes) {
  const lines = [];
  for (const c of changes) {
    const status = /恢复稳定/.test(c.type) ? 'healthy' : /候选|不稳定|异常/.test(c.type) ? 'warning' : 'changed';
    lines.push(`## 🔧 ${diffSnippet(c.label)}`, cardStatus(status, diffSnippet(c.type)));
    if (c.oldAddress) {
      lines.push(formatAddressChangeLine("address", c.oldAddress, c.address));
    } else {
      lines.push(formatAddressLine("address", c.address));
    }
    if (c.source) lines.push(`- source: ${diffSnippet(c.source)}`);
    if (c.note) lines.push(c.note);
    if (c.discoveredVia) lines.push(`- via: ${diffSnippet(c.discoveredVia)}`);
    if (c.oldRelation && c.relation) {
      lines.push(formatAddressChangeLine(c.relationField, c.oldRelation, c.relation));
    }
    if (c.linkedRegistry) lines.push(formatAddressLine("linkedRegistry", c.linkedRegistry));
    if (c.linkedCore) lines.push(formatAddressLine("linkedCore", c.linkedCore));
    if (c.linkedFeeRouter) lines.push(formatAddressLine("linkedFeeRouter", c.linkedFeeRouter));
    if (c.oldHash && c.newHash) lines.push(formatValueChangeLine("codeHash", c.oldHash, c.newHash));
    if (c.oldImpl && c.newImpl) lines.push(formatAddressChangeLine("impl", c.oldImpl, c.newImpl));
    if (c.oldSize !== undefined && c.newSize !== undefined) {
      const delta = c.newSize - c.oldSize;
      const sign = delta > 0 ? "+" : "";
      lines.push(`${formatValueChangeLine("bytecode 大小", `${c.oldSize} bytes`, `${c.newSize} bytes`)} (${sign}${delta})`);
    }

    // 函数选择器 diff — 揭示合约接口的增减
    if (c.selectorDiff) {
      const sd = c.selectorDiff;
      if (sd.added.length > 0 || sd.removed.length > 0) {
        lines.push("**候选选择器差异（字节码扫描，未验证 ABI，可能包含常量或元数据）：**");
        for (const s of sd.added) {
          const name = KNOWN_SELECTORS[s.toLowerCase()];
          lines.push(formatAddedLine(s, name || ""));
        }
        for (const s of sd.removed) {
          const name = KNOWN_SELECTORS[s.toLowerCase()];
          lines.push(formatRemovedLine(s, name || ""));
        }
        // 生成可读摘要供 AI 分析
        const addedNames = sd.added.map(s => KNOWN_SELECTORS[s.toLowerCase()]).filter(Boolean);
        const removedNames = sd.removed.map(s => KNOWN_SELECTORS[s.toLowerCase()]).filter(Boolean);
        if (addedNames.length > 0) lines.push(`**新增候选签名（不代表已确认新增功能）：** ${addedNames.join("、")}`);
        if (removedNames.length > 0) lines.push(`**移除候选签名（不代表已确认移除功能）：** ${removedNames.join("、")}`);
        if (sd.added.length > addedNames.length) {
          lines.push(`**未识别的候选值：** ${sd.added.length - addedNames.length} 个（需 ABI 或分发逻辑核验）`);
        }
      } else {
        lines.push("候选选择器集合一致；不能据此判断接口或内部逻辑是否不变");
      }
    }
  }
  return lines.join("\n");
}

/* ══════════════════════════════════════════
   模块 7：链上参数监控（RPC Batch）
   ══════════════════════════════════════════ */

/**
 * 用 RPC Batch 读取 AgentIdentifier NFT 列表
 * 第一步 batch 拿 nftCount，第二步 batch 拿所有 nftAt(i)
 */
async function fetchAgentNftList() {
  const ai = CONFIG.contracts.agentIdentifier;

  // Step 1: nftCount
  const countHex = await bscRpcCall("eth_call", [{ to: ai, data: SEL.nftCount }, "latest"]);
  const count = Number(decodeUint256(countHex));

  if (count === 0) return { nftCount: 0, nfts: [] };

  // Step 2: batch nftAt(0..count-1)，上限 50
  const limit = Math.min(count, 50);
  const calls = [];
  for (let i = 0; i < limit; i++) {
    calls.push({
      method: "eth_call",
      params: [{ to: ai, data: SEL.nftAt + encodeUint256(i) }, "latest"],
    });
  }
  const results = await bscRpcBatch(calls);
  const nfts = results.map(r => r ? decodeAddress(r) : "0x" + "0".repeat(40)).filter(a => a !== "0x" + "0".repeat(40));

  return { nftCount: count, nfts };
}

async function fetchOnchainParams() {
  const params = {};
  try {
    const agentData = await fetchAgentNftList();
    params.agentNftCount = agentData.nftCount;
    params.agentNfts = agentData.nfts;
  } catch (err) {
    log(`  [链上] AgentIdentifier 读取失败：${err.message}`);
    params._fetchError = err.message;
  }
  return params;
}

function diffOnchainParams(oldParams, newParams) {
  // 读取失败时不产生变更，避免空通知和快照污染
  if (newParams._fetchError) return [];
  const changes = [];
  if (!oldParams || !newParams) return changes;
  if (oldParams.agentNftCount !== undefined && newParams.agentNftCount !== undefined) {
    if (oldParams.agentNftCount !== newParams.agentNftCount) {
      changes.push({ type: "Agent NFT 数量变更", old: oldParams.agentNftCount, new: newParams.agentNftCount });
    }
    const oldSet = new Set(oldParams.agentNfts || []);
    const newSet = new Set(newParams.agentNfts || []);
    const added = (newParams.agentNfts || []).filter(a => !oldSet.has(a));
    const removed = (oldParams.agentNfts || []).filter(a => !newSet.has(a));
    if (added.length > 0) changes.push({ type: "新增 Agent NFT 合约", addresses: added });
    if (removed.length > 0) changes.push({ type: "移除 Agent NFT 合约", addresses: removed });
  }
  return changes;
}

function formatOnchainChanges(changes) {
  if (!changes.length) return "";
  const lines = [`## ${bscAddressLink(CONFIG.contracts.agentIdentifier, 'AgentIdentifier')}`];
  for (const c of changes) {
    if (c.type === "Agent NFT 数量变更") {
      const delta = c.new - c.old;
      const sign = delta > 0 ? "+" : "";
      lines.push(cardStatus('changed', c.type));
      lines.push(`${formatValueChangeLine("nftCount", c.old, c.new)} (${sign}${delta})`);
      if (delta > 0) lines.push(`说明：AgentIdentifier 合约中注册的 Agent NFT 合约数量增加了 ${delta} 个，通常意味着有新的 AI Agent 代币创建流程被注册。`);
      else lines.push(`说明：Agent NFT 合约数量减少了 ${Math.abs(delta)} 个，可能有 Agent 被注销或迁移。`);
    } else if (c.type === "新增 Agent NFT 合约") {
      lines.push(cardStatus('added', `${c.type} / ${c.addresses.length} 个`));
      for (const addr of c.addresses) {
        lines.push(isEvmAddress(addr)
          ? formatLinkedAddedLine("合约", bscAddressLink(addr))
          : formatAddedLine("合约", addr));
      }
    } else if (c.type === "移除 Agent NFT 合约") {
      lines.push(cardStatus('removed', `${c.type} / ${c.addresses.length} 个`));
      for (const addr of c.addresses) {
        lines.push(isEvmAddress(addr)
          ? formatLinkedRemovedLine("合约", bscAddressLink(addr))
          : formatRemovedLine("合约", addr));
      }
    }
  }
  return lines.join("\n");
}

/* ══════════════════════════════════════════
   模块 8：合约创建者动作监听
   ══════════════════════════════════════════ */

const ACTOR_SELECTOR_INFO = {
  "0x3659cfe6": { name: "upgradeTo(address)", risk: "high" },
  "0x4f1ef286": { name: "upgradeToAndCall(address,bytes)", risk: "high" },
  "0x8f283970": { name: "changeAdmin(address)", risk: "high" },
  "0xf2fde38b": { name: "transferOwnership(address)", risk: "high" },
  "0x2f2ff15d": { name: "grantRole(bytes32,address)", risk: "high" },
  "0xd547741f": { name: "revokeRole(bytes32,address)", risk: "high" },
  "0x8456cb59": { name: "pause()", risk: "high" },
  "0x3f4ba83a": { name: "unpause()", risk: "high" },
  "0x6a761202": { name: "Safe.execTransaction(...)", risk: "high" },
  "0x610b5925": { name: "execTransactionFromModule(address,uint256,bytes,uint8)", risk: "high" },
};

function blockTag(n) {
  return "0x" + BigInt(n).toString(16);
}

function hexToNumber(hex) {
  if (!hex) return 0;
  return Number(BigInt(hex));
}

function txSelector(input) {
  return typeof input === "string" && input.length >= 10 ? input.slice(0, 10).toLowerCase() : "";
}

function addActorRole(actorMap, address, role, label, source = "") {
  const addr = normalizeAddress(address);
  if (!addr) return;
  if (!actorMap.has(addr)) {
    actorMap.set(addr, { address: addr, roles: [], labels: [], sources: [] });
  }
  const actor = actorMap.get(addr);
  if (role && !actor.roles.includes(role)) actor.roles.push(role);
  if (label && !actor.labels.includes(label)) actor.labels.push(label);
  if (source && !actor.sources.includes(source)) actor.sources.push(source);
}

function isCreatorActionActor(actor) {
  return Boolean(actor?.roles?.some(role => role === "creator" || role === "manual"));
}

function addContractEntry(contractMap, label, address, source = "") {
  const addr = normalizeAddress(address);
  if (!addr) return;
  const old = contractMap.get(addr);
  if (old) {
    if (label && !old.labels.includes(label)) old.labels.push(label);
    if (source && !old.sources.includes(source)) old.sources.push(source);
  } else {
    contractMap.set(addr, { address: addr, labels: label ? [label] : [], sources: source ? [source] : [] });
  }
}

function buildWatchedContractEntries() {
  const contracts = new Map();
  for (const c of staticContractTargets()) addContractEntry(contracts, c.label, c.addr, c.source || "static");
  for (const [label, data] of Object.entries(snapshot?.contractFingerprints || {})) {
    addContractEntry(contracts, label, data.address, data.source || "snapshot");
    if (data.implAddress) addContractEntry(contracts, `${label}.implementation`, data.implAddress, "implementation");
    for (const field of ["linkedRegistry", "linkedCore", "linkedFeeRouter"]) {
      if (data[field]) addContractEntry(contracts, `${label}.${field}`, data[field], "linked");
    }
  }
  return [...contracts.values()];
}

function cachedCreatorMap(state) {
  const result = {};
  for (const [contract, data] of Object.entries(state.creators || {})) {
    if (normalizeAddress(data?.creator)) result[contract] = data;
  }
  return result;
}

function missingCreatorAddresses(contractEntries, state) {
  const seen = new Set();
  const missing = [];
  for (const c of contractEntries || []) {
    const addr = normalizeAddress(c.address);
    if (!addr || seen.has(addr)) continue;
    seen.add(addr);
    if (!normalizeAddress(state.creators?.[addr]?.creator)) missing.push(addr);
  }
  return missing;
}

function decodeHtmlEntities(input) {
  return String(input || "").replace(/&(#x[0-9a-f]+|#\d+|amp|lt|gt|quot|apos|nbsp);/gi, (match, entity) => {
    const key = String(entity || "").toLowerCase();
    if (key === "amp") return "&";
    if (key === "lt") return "<";
    if (key === "gt") return ">";
    if (key === "quot") return '"';
    if (key === "apos") return "'";
    if (key === "nbsp") return " ";
    if (key.startsWith("#x")) {
      const code = Number.parseInt(key.slice(2), 16);
      return Number.isFinite(code) ? String.fromCodePoint(code) : match;
    }
    if (key.startsWith("#")) {
      const code = Number.parseInt(key.slice(1), 10);
      return Number.isFinite(code) ? String.fromCodePoint(code) : match;
    }
    return match;
  });
}

function creatorCandidateFromSnippet(snippet, contractAddress) {
  const contract = normalizeAddress(contractAddress);
  const addresses = [];
  const seen = new Set();
  const addressRe = /(?:\/address\/|address=|data-clipboard-text=["'])(0x[a-fA-F0-9]{40})/gi;
  let match;
  while ((match = addressRe.exec(snippet))) {
    const addr = normalizeAddress(match[1]);
    if (!addr || addr === contract || addr === ZERO_ADDRESS || seen.has(addr)) continue;
    seen.add(addr);
    addresses.push(addr);
  }
  if (addresses.length === 0) {
    const rawAddressRe = /(^|[^a-fA-F0-9])(0x[a-fA-F0-9]{40})(?![a-fA-F0-9])/g;
    while ((match = rawAddressRe.exec(snippet))) {
      const addr = normalizeAddress(match[2]);
      if (!addr || addr === contract || addr === ZERO_ADDRESS || seen.has(addr)) continue;
      seen.add(addr);
      addresses.push(addr);
    }
  }
  if (addresses.length === 0) return null;

  const txMatch = snippet.match(/(?:\/tx\/|txnHash=)(0x[a-fA-F0-9]{64})/i) || snippet.match(/0x[a-fA-F0-9]{64}/);
  return {
    creator: addresses[0],
    txHash: String(txMatch?.[1] || txMatch?.[0] || "").toLowerCase(),
  };
}

function extractCreatorFromBscScanHtml(html, contractAddress) {
  const compact = decodeHtmlEntities(html).replace(/\s+/g, " ");
  const snippets = [];
  const labelRe = /(Contract\s*Creator|Creator\s*Address|Created\s*by)/ig;
  let match;
  while ((match = labelRe.exec(compact)) && snippets.length < 6) {
    snippets.push(compact.slice(match.index, match.index + 6_000));
  }
  if (snippets.length === 0) return null;

  for (const snippet of snippets) {
    const candidate = creatorCandidateFromSnippet(snippet, contractAddress);
    if (candidate?.creator) return candidate;
  }
  return null;
}

async function fetchCreatorViaBscScanPage(contractAddress) {
  const contract = normalizeAddress(contractAddress);
  if (!contract) return null;
  const url = `${CONFIG.actorMonitor.explorerPageBase}/address/${contract}`;
  const res = await fetchSafe(url, { headers: browserHeaders() }, 8_000);
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const html = await res.text();
  const creator = extractCreatorFromBscScanHtml(html, contract);
  if (!creator?.creator) throw new Error(`creator not found on page ${contract.slice(0, 10)}...`);
  return creator;
}

function logCreatorLookupError(lookupState, scope, message, now) {
  const logMessageKey = `${scope}LastLoggedError`;
  const logAtKey = `${scope}LastLogAt`;
  const cooldownMs = CONFIG.actorMonitor.creatorLookupCooldownMs;
  if (lookupState[logMessageKey] !== message || now - (lookupState[logAtKey] || 0) > cooldownMs) {
    const scopeLabel = { rpc: "RPC 反查", page: "BscScan 页面抓取", api: "Etherscan API" }[scope] || scope;
    log(`[创建者] ${scopeLabel}失败，暂停 ${Math.round(cooldownMs / 60_000)} 分钟：${message}`);
    lookupState[logMessageKey] = message;
    lookupState[logAtKey] = now;
  }
}

function creatorMissingKey(missing) {
  return [...missing].sort().join(",");
}

// Stream bounded groups of full blocks, then fetch only actual deployment
// receipts. Downloading every receipt for 120 busy blocks caused huge responses.
async function findCreatorsInRange(fromBlock, toBlock, missing, rpcBatchFn) {
  const targets = new Set(missing), discovered = {};
  for (let start = fromBlock; start <= toBlock; start += 8) {
    const count = Math.min(8, toBlock - start + 1);
    const blocks = await rpcBatchFn(Array.from({ length: count }, (_, i) => ({ method: "eth_getBlockByNumber", params: [blockTag(start + i), true] })));
    if (blocks.length !== count || blocks.some(block => !Array.isArray(block?.transactions))) throw new Error("创建者反查区块不完整，保留历史游标");
    const creations = blocks.flatMap(block => block.transactions.filter(tx => !tx.to).map(tx => ({ ...tx, blockNumber: tx.blockNumber || block.number })));
    for (let offset = 0; offset < creations.length; offset += 8) {
      const batch = creations.slice(offset, offset + 8);
      const receipts = await rpcBatchFn(batch.map(tx => ({ method: "eth_getTransactionReceipt", params: [tx.hash] })));
      if (receipts.length !== batch.length || receipts.some(receipt => !receipt)) throw new Error("创建者反查回执不完整，保留历史游标");
      for (const [i, receipt] of receipts.entries()) {
        const contract = normalizeAddress(receipt.contractAddress);
        if (!contract || !targets.has(contract)) continue;
        const tx = batch[i];
        if (!normalizeAddress(tx.from)) continue;
        discovered[contract] = { creator: normalizeAddress(tx.from), txHash: tx.hash.toLowerCase(),
          blockNumber: hexToNumber(tx.blockNumber), source: "rpc_recent_creation", updatedAt: ts() };
      }
    }
    if (Object.keys(discovered).length === targets.size) break;
  }
  return discovered;
}

async function fetchCreatorsViaRecentChain(missing, state, lookupState, now) {
  if (!CONFIG.actorMonitor.creatorChainLookupEnabled || missing.length === 0) return;
  if (lookupState.chainNextRetryAt && now < lookupState.chainNextRetryAt) return;

  const missingKey = creatorMissingKey(missing);
  try {
    const latestHex = await bscRpcCall("eth_blockNumber", []);
    const latest = hexToNumber(latestHex);
    const safeLatest = Math.max(0, latest - CONFIG.actorMonitor.confirmations);
    const lowerBound = Math.max(0, safeLatest - CONFIG.actorMonitor.creatorChainLookbackBlocks + 1);

    if (lookupState.chainMissingKey !== missingKey) {
      lookupState.chainMissingKey = missingKey;
      lookupState.chainCursorBlock = safeLatest;
      lookupState.chainNextRetryAt = 0;
    }

    let cursor = Number.isFinite(lookupState.chainCursorBlock) ? lookupState.chainCursorBlock : safeLatest;
    if (cursor > safeLatest || cursor < lowerBound) cursor = safeLatest;
    const toBlock = cursor;
    const fromBlock = Math.max(lowerBound, toBlock - CONFIG.actorMonitor.creatorChainMaxBlocksPerRun + 1);
    if (toBlock < fromBlock) return;

    const discovered = await findCreatorsInRange(fromBlock, toBlock, missing, bscRpcBatch);
    Object.assign(state.creators, discovered);
    const found = Object.keys(discovered).length;

    if (found > 0) {
      lookupState.chainLastSuccessAt = ts();
      lookupState.chainFoundCount = (lookupState.chainFoundCount || 0) + found;
      log(`[创建者] RPC 反查找到 ${found}/${missing.length} 个创建者，区块 ${fromBlock}-${toBlock}`);
    }
    if (fromBlock <= lowerBound) {
      lookupState.chainCursorBlock = 0;
      lookupState.chainExhaustedAt = ts();
      lookupState.chainNextRetryAt = Date.now() + CONFIG.actorMonitor.creatorLookupCooldownMs;
    } else {
      lookupState.chainCursorBlock = fromBlock - 1;
      lookupState.chainNextRetryAt = 0;
    }
    lookupState.chainLastRange = `${fromBlock}-${toBlock}`;
    lookupState.chainLastError = "";
  } catch (err) {
    const message = err.message || String(err);
    const nextNow = Date.now();
    lookupState.chainLastError = message;
    lookupState.chainLastErrorAt = ts();
    lookupState.chainNextRetryAt = nextNow + CONFIG.actorMonitor.creatorLookupCooldownMs;
    logCreatorLookupError(lookupState, "rpc", message, nextNow);
  }
}

async function fetchCreatorsViaBscScanPages(missing, state, lookupState, now) {
  if (!CONFIG.actorMonitor.creatorPageLookupEnabled || missing.length === 0) return;
  if (lookupState.pageNextRetryAt && now < lookupState.pageNextRetryAt) return;

  const targets = missing.slice(0, CONFIG.actorMonitor.creatorPageMaxPerRun);
  let found = 0;
  let firstError = "";
  for (const contract of targets) {
    try {
      const data = await fetchCreatorViaBscScanPage(contract);
      if (!data?.creator) continue;
      state.creators[contract] = {
        creator: data.creator,
        txHash: data.txHash || "",
        source: "bscscan_page",
        updatedAt: ts(),
      };
      found++;
    } catch (err) {
      firstError ||= err.message || String(err);
    }
    await sleep(250);
  }

  const nextNow = Date.now();
  if (found > 0) {
    lookupState.pageLastSuccessAt = ts();
    lookupState.pageFoundCount = (lookupState.pageFoundCount || 0) + found;
    log(`[创建者] BscScan 页面抓取找到 ${found}/${targets.length} 个创建者`);
  }
  if (firstError) {
    lookupState.pageLastError = firstError;
    lookupState.pageLastErrorAt = ts();
    lookupState.pageNextRetryAt = nextNow + CONFIG.actorMonitor.creatorLookupCooldownMs;
    logCreatorLookupError(lookupState, "page", firstError, nextNow);
  } else if (missing.length > targets.length) {
    lookupState.pageNextRetryAt = nextNow + 60_000;
  } else {
    lookupState.pageNextRetryAt = 0;
    lookupState.pageLastError = "";
  }
}

async function fetchCreatorsViaExplorerApi(missing, state, lookupState, now) {
  const apiKey = CONFIG.actorMonitor.explorerApiKey;
  if (!CONFIG.actorMonitor.creatorLookupEnabled || !apiKey || missing.length === 0) return;
  const nextRetryAt = lookupState.apiNextRetryAt || lookupState.nextRetryAt || 0;
  if (nextRetryAt && now < nextRetryAt) return;

  const chunkSize = 5;
  for (let i = 0; i < missing.length; i += chunkSize) {
    const chunk = missing.slice(i, i + chunkSize);
    try {
      const url = new URL(CONFIG.actorMonitor.explorerApiBase);
      url.searchParams.set("chainid", "56");
      url.searchParams.set("module", "contract");
      url.searchParams.set("action", "getcontractcreation");
      url.searchParams.set("contractaddresses", chunk.join(","));
      url.searchParams.set("apikey", apiKey);
      const res = await fetchSafe(url.toString(), { headers: { "User-Agent": nextUA(), "Accept": "application/json" } }, 5_000);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const json = await res.json();
      if (json?.status === "0" && !Array.isArray(json.result)) {
        const detail = typeof json.result === "string" ? json.result : JSON.stringify(json.result || "");
        throw new Error(`${json?.message || "NOTOK"}${detail ? `: ${detail.slice(0, 160)}` : ""}`);
      }
      for (const item of Array.isArray(json.result) ? json.result : []) {
        const contract = normalizeAddress(item.contractAddress || item.contractaddress);
        const creator = normalizeAddress(item.contractCreator || item.contractCreatorAddress || item.creator);
        if (!contract || !creator) continue;
        state.creators[contract] = {
          creator,
          txHash: String(item.txHash || item.transactionHash || "").toLowerCase(),
          source: "etherscan_v2_api",
          updatedAt: ts(),
        };
      }
    } catch (err) {
      const message = err.message || String(err);
      const nextNow = Date.now();
      lookupState.apiLastError = message;
      lookupState.apiLastErrorAt = ts();
      lookupState.apiNextRetryAt = nextNow + CONFIG.actorMonitor.creatorLookupCooldownMs;
      lookupState.nextRetryAt = lookupState.apiNextRetryAt;
      logCreatorLookupError(lookupState, "api", message, nextNow);
      break;
    }
  }
}

async function fetchContractCreatorActors(contractEntries, state, options = {}) {
  if (contractEntries.length === 0) return cachedCreatorMap(state);
  if (options.refresh === false) return cachedCreatorMap(state);

  const lookupState = state.creatorLookup || (state.creatorLookup = {});
  let missing = missingCreatorAddresses(contractEntries, state);
  if (!missing.length) return cachedCreatorMap(state);
  const offset = (lookupState.targetCursor || 0) % missing.length;
  const rotated = [...missing.slice(offset), ...missing.slice(0, offset)];
  await fetchCreatorsViaExplorerApi(rotated.slice(0, 5), state, lookupState, Date.now());

  missing = missingCreatorAddresses(contractEntries, state);
  await fetchCreatorsViaBscScanPages(rotated.filter(address => missing.includes(address)), state, lookupState, Date.now());
  lookupState.targetCursor = (offset + Math.max(1, CONFIG.actorMonitor.creatorPageMaxPerRun)) % Math.max(1, missing.length);

  missing = missingCreatorAddresses(contractEntries, state);
  await fetchCreatorsViaRecentChain(missing, state, lookupState, Date.now());

  return cachedCreatorMap(state);
}

async function runCreatorDiscoveryCheck() {
  if (!CONFIG.actorMonitor.enabled || monitorStopping) return;
  const contracts = buildWatchedContractEntries();
  if (!contracts.length) return;
  const previous = snapshot.creatorDiscovery || { lookup: structuredClone(snapshot.chainActorHistory?.creatorLookup || snapshot.chainActorMonitor?.realtime?.creatorLookup || {}) };
  const known = {
    ...snapshot.chainActorMonitor?.creators,
    ...snapshot.chainActorHistory?.creators,
    ...snapshot.chainActorMonitor?.realtime?.creators,
    ...previous.creators,
  };
  const next = await discoverCreators({
    previous, contracts, known, hints: CONFIG.actorMonitor.creatorChainLookupEnabled ? deploymentHints : {},
    lookup: (targets, local) => fetchContractCreatorActors(targets, local),
    rpc: calls => Promise.all(calls.map(({method, params}) => bscRpcCall(method, params, true))),
  });
  if (monitorStopping) return;
  await monitorStore.transaction(() => { snapshot.creatorDiscovery = next; });
  const added = Object.keys(next.creators).length - Object.keys(previous.creators || {}).length;
  if (added || previous.missingCount !== next.missingCount) log(`[创建者补全] 新核验 ${added} 个；覆盖 ${next.watchedCount - next.missingCount}/${next.watchedCount}，剩余地址保留待办`);
}

async function fetchActorContext(contractEntries, state, options = {}) {
  const creatorMap = await fetchContractCreatorActors(contractEntries, state, options);
  const signature = md5(JSON.stringify({
    contracts: contractEntries.map(item => [item.address, item.labels, item.sources]),
    creators: creatorMap,
    extraActors: CONFIG.actorMonitor.extraActors,
  }));
  if (actorContextCache.signature === signature && actorContextCache.context) return actorContextCache.context;

  const actorMap = new Map();
  const contractMap = new Map();
  for (const c of contractEntries) addContractEntry(contractMap, c.labels?.[0] || "", c.address, c.sources?.[0] || "");
  for (const addr of CONFIG.actorMonitor.extraActors) addActorRole(actorMap, addr, "manual", "FOURMEME_WATCH_ACTORS", "env");
  for (const c of contractEntries) {
    const creator = creatorMap[normalizeAddress(c.address)];
    if (creator?.creator) addActorRole(actorMap, creator.creator, "creator", c.labels.join("/"), "explorer");
  }

  actorContextCache = { signature, context: { actors: actorMap, contracts: contractMap } };
  return actorContextCache.context;
}

let actorContextCache = { signature: "", context: null };

function decodeSafeExecTransaction(input) {
  if (txSelector(input) !== "0x6a761202") return null;
  const clean = input.startsWith("0x") ? input.slice(2) : input;
  const args = clean.slice(8);
  if (args.length < 64 * 3) return null;
  const word = n => args.slice(n * 64, n * 64 + 64);
  const to = normalizeAddress("0x" + word(0).slice(24));
  let dataOffset;
  try {
    dataOffset = Number(BigInt("0x" + word(2)));
  } catch {
    return { to, selector: "" };
  }
  const lenStart = dataOffset * 2;
  if (args.length < lenStart + 64) return { to, selector: "" };
  let dataLen = 0;
  try {
    dataLen = Number(BigInt("0x" + args.slice(lenStart, lenStart + 64)));
  } catch {
    return { to, selector: "" };
  }
  const dataStart = lenStart + 64;
  const dataHex = args.slice(dataStart, dataStart + dataLen * 2);
  return { to, selector: dataHex.length >= 8 ? "0x" + dataHex.slice(0, 8).toLowerCase() : "" };
}

function classifyActorTx(tx, context) {
  const from = normalizeAddress(tx.from);
  const to = normalizeAddress(tx.to);
  const isDeployment = !to;
  const selector = isDeployment ? "" : txSelector(tx.input);
  const fromActor = context.actors.get(from);
  const toContract = context.contracts.get(to);
  if (!isCreatorActionActor(fromActor)) return null;

  const selectorInfo = ACTOR_SELECTOR_INFO[selector] || (selector ? { name: KNOWN_SELECTORS[selector] || selector, risk: "medium" } : null);
  const safeExec = isDeployment ? null : decodeSafeExecTransaction(tx.input || "");
  const safeTarget = safeExec?.to ? context.contracts.get(safeExec.to) : null;
  const safeSelectorInfo = safeExec?.selector ? (ACTOR_SELECTOR_INFO[safeExec.selector] || { name: KNOWN_SELECTORS[safeExec.selector] || safeExec.selector, risk: "medium" }) : null;

  let risk = "low";
  let reason = "";
  if (isDeployment) {
    risk = "info";
    reason = "已监听创建者部署新合约";
  } else if (safeExec && (safeTarget || safeSelectorInfo?.risk === "high")) {
    risk = "high";
    reason = `已监听控制合约执行 execTransaction → ${safeTarget?.labels.join("/") || safeExec.to}`;
  } else if (toContract && fromActor) {
    risk = "high";
    reason = `已监听创建者调用受监控合约 ${toContract.labels.join("/")}`;
  } else if (selectorInfo?.risk === "high") {
    risk = "high";
    reason = "已监听创建者使用高风险函数选择器";
  } else if (fromActor && selector) {
    risk = "medium";
    reason = "已监听创建者调用外部合约";
  } else {
    return null;
  }

  return {
    isDeployment,
    risk,
    reason,
    hash: String(tx.hash || "").toLowerCase(),
    blockNumber: hexToNumber(tx.blockNumber),
    from,
    to: to || "",
    fromActor,
    toContract,
    selector,
    method: isDeployment ? "部署新合约" : selectorInfo?.name || "",
    safeTarget: safeExec?.to || "",
    safeTargetLabel: safeTarget?.labels.join("/") || "",
    safeSelector: safeExec?.selector || "",
    safeMethod: safeSelectorInfo?.name || "",
    value: tx.value || "0x0",
  };
}

const actorRawScanState = { lastMode: "validatedBlockBatch", fastSkips: 0, fallbacks: 0 };

async function fetchValidatedActorBlocks(
  blockCalls,
  actorAddresses,
  rpcRequestFn = requestBscRpcPayload,
  rpcBatchFn = bscRpcBatch,
) {
  if (actorAddresses.length === 0) return [];
  if (blockCalls.length > RPC_BATCH_SIZE) {
    const blocks = [];
    for (let i = 0; i < blockCalls.length; i += RPC_BATCH_SIZE) blocks.push(...await fetchValidatedActorBlocks(blockCalls.slice(i, i + RPC_BATCH_SIZE), actorAddresses, rpcRequestFn, rpcBatchFn));
    validateActorBlocks(blockCalls, blocks);
    return blocks;
  }
  const payload = blockCalls.map((call, index) => ({
    jsonrpc: "2.0",
    id: index + 1,
    method: call.method,
    params: call.params,
  }));
  try {
    return await rpcRequestFn(payload, 15_000, {
      parseResponse: async res => {
        const raw = await res.text();
        const parsed = JSON.parse(raw);
        if (!Array.isArray(parsed) || parsed.length !== blockCalls.length || new Set(parsed.map(item => item.id)).size !== blockCalls.length) throw new Error("区块 RPC 批量响应不完整");
        const blocks = normalizeBscRpcBatchResults(blockCalls, parsed);
        validateActorBlocks(blockCalls, blocks);
        actorRawScanState.lastMode = "validatedBlockBatch";
        return blocks;
      },
      dedupeKeySuffix: `actor-raw:${[...actorAddresses].sort().join(",")}`,
    });
  } catch (err) {
    // Production request already validated and tried every eligible provider.
    // A second, permissive batch would repeat the load and accept null blocks.
    if (rpcRequestFn === requestBscRpcPayload || err?.code === "BSC_RPC_ALL_BACKED_OFF" || err?.rpcBudget || err?.rpcCooldown) throw err;
    actorRawScanState.lastMode = "batchFallback";
    actorRawScanState.fallbacks++;
    log(`[创建者] 区块读取或校验失败，回退标准 RPC：${err?.message || "未知错误"}`);
    const blocks = await rpcBatchFn(blockCalls);
    validateActorBlocks(blockCalls, blocks);
    return blocks;
  }
}

function validateActorBlocks(calls, blocks) {
  if (!Array.isArray(blocks) || blocks.length !== calls.length) throw new Error("区块 RPC 缺块，保留游标");
  blocks.forEach((block, i) => {
    if (!block || !Array.isArray(block.transactions) || !/^0x[0-9a-f]{64}$/i.test(block.hash || "") || BigInt(block.number || -1) !== BigInt(calls[i].params[0])) throw new Error("区块 RPC 数据不完整，保留游标");
    if (i && block.parentHash !== blocks[i - 1].hash) throw new Error("区块 RPC 分叉不一致，保留游标");
  });
}

// Only validated, unpinned live block bodies can overlap. Every consumer
// still validates chain continuity and reads its own final boundary.
function createLiveBlockReader(onReuse = () => {}) {
  const join = shareLiveBatches(async (calls, options) => {
    options.fresh = calls.length;
    // An already pending middle height can split the fresh subset. Keep
    // the native validator's contiguous-range contract on each transport.
    const blocks = [];
    for (let first = 0; first < calls.length;) {
      let end = first + 1;
      while (end < calls.length && BigInt(calls[end].params[0]) === BigInt(calls[end - 1].params[0]) + 1n) end++;
      const group = calls.slice(first, end);
      const rows = await options.read(group);
      validateActorBlocks(group, rows);
      blocks.push(...rows);
      first = end;
    }
    return blocks;
  });
  return async (calls, read, history = false) => {
    if (history || !calls.length || !calls.every(c => c.method === 'eth_getBlockByNumber'
        && c.params?.[1] === true && /^0x[\da-f]+$/i.test(c.params[0]))) return read(calls);
    const blocks = [];
    for (let i = 0; i < calls.length; i += RPC_BATCH_SIZE) {
      const chunk = calls.slice(i, i + RPC_BATCH_SIZE);
      const options = { read, requireAllResults: true, fresh: 0 };
      const rows = await join(chunk, options);
      validateActorBlocks(chunk, rows);
      onReuse(chunk.length - options.fresh);
      blocks.push(...rows);
    }
    validateActorBlocks(calls, blocks);
    return blocks;
  };
}
const readLiveBlocks = createLiveBlockReader(n => { reuseMetrics.rpcItems += n; });

async function fetchActorBlockActions(fromBlock, toBlock, context, state, rpcBatchFn = bscRpcBatch) {
  const blockCalls = [];
  for (let n = fromBlock; n <= toBlock; n++) {
    blockCalls.push({ method: "eth_getBlockByNumber", params: [blockTag(n), true] });
  }
  const actorAddresses = [...context.actors.entries()]
    .filter(([, actor]) => isCreatorActionActor(actor))
    .map(([address]) => normalizeAddress(address))
    .filter(Boolean);
  let blocks = [];
  if (rpcBatchFn !== bscRpcBatch) {
    blocks = await rpcBatchFn(blockCalls);
    validateActorBlocks(blockCalls, blocks);
  } else if (actorAddresses.length) {
    blocks = await readLiveBlocks(blockCalls, calls => fetchValidatedActorBlocks(calls, actorAddresses),
      rpcRequestPolicy(blockCalls).history);
  }
  if (state.lastBlockHash && blocks[0] && blocks[0].parentHash !== state.lastBlockHash) throw new Error("创建者批次与游标分叉不一致");
  const seen = new Set(state.seenTxs || []);
  const actions = [];
  for (const block of blocks) {
    if (!block?.transactions) continue;
    for (const tx of block.transactions) {
      const hash = String(tx.hash || "").toLowerCase();
      const seenKey = `${hash}:${block.hash}`;
      if (!hash || seen.has(hash) || seen.has(seenKey)) continue;
      const action = classifyActorTx(tx, context);
      if (!action) continue;
      action.blockNumber = hexToNumber(block.number);
      action.blockTimestamp = hexToNumber(block.timestamp);
      action.blockHash = block.hash;
      actions.push(action);
      seen.add(seenKey);
    }
  }

  if (actions.length > 0) {
    const receiptResults = await rpcBatchFn(actions.map(a => ({ method: "eth_getTransactionReceipt", params: [a.hash] })));
    for (let i = 0; i < actions.length; i++) {
      const receipt = receiptResults[i];
      if (!receipt || !["0x0", "0x1"].includes(receipt.status) || receipt.transactionHash?.toLowerCase() !== actions[i].hash || receipt.blockHash !== actions[i].blockHash || hexToNumber(receipt.blockNumber) !== actions[i].blockNumber) {
        throw new Error(`创建者交易回执${receipt ? '与目标交易/区块不一致' : '缺失'}：${actions[i].hash}，预期区块 ${actions[i].blockNumber}，保留游标`);
      }
      actions[i].status = receipt.status;
      actions[i].contractAddress = normalizeAddress(receipt?.contractAddress);
      actions[i].logsCount = Array.isArray(receipt?.logs) ? receipt.logs.length : 0;
    }
  }
  Object.defineProperty(actions, "blockHash", { value: blocks.at(-1)?.hash });
  return actions;
}

function rememberActorTxs(state, actions) {
  const merged = [...(state.seenTxs || []), ...actions.map(a => a.hash && `${a.hash}:${a.blockHash}`).filter(Boolean)];
  state.seenTxs = [...new Set(merged)].slice(-500);
}

// 独立顶层字段由事务快照与 outbox 一起提交；并发通道冲突时整轮回滚重试。
// 不从 history.jsonl 迁移：它可能包含提交前日志，不能作为已经入队的凭证。
function ensureActorNotificationLedger(target) {
  if (!target.actorNotificationLedger) {
    const entries = {};
    for (const lane of [target.chainActorMonitor, target.chainActorMonitor?.realtime, target.chainActorHistory]) {
      for (const key of lane?.seenTxs || []) {
        if (/^0x[0-9a-f]{64}(?::0x[0-9a-f]{64})?$/i.test(key)) entries[key.toLowerCase()] = 0;
      }
    }
    target.actorNotificationLedger = { entries };
  }
  return target.actorNotificationLedger;
}

function rememberActorNotifications(target, actions) {
  const ledger = ensureActorNotificationLedger(target);
  for (const a of actions) ledger.entries[`${a.hash}:${a.blockHash}`] = a.blockNumber;
  const live = target.chainActorMonitor?.realtime;
  const history = target.chainActorHistory;
  const cursors = [live?.lastBlock, history?.lastBlock,
    ...(live?.realtimeGaps || []).map(r => r.from - 1)];
  // 缺少任一通道时不推断已经完成；保留所有待补扫区间之前的去重凭证。
  if (!Number.isSafeInteger(live?.lastBlock) || !Number.isSafeInteger(history?.lastBlock)) return;
  const floor = Math.min(...cursors.filter(Number.isSafeInteger)) - 64;
  const recent = new Set(Object.keys(ledger.entries).slice(-500));
  for (const [key, block] of Object.entries(ledger.entries)) {
    if (block > 0 && block < floor && !recent.has(key)) delete ledger.entries[key];
  }
}

function formatActorWatchList(context) {
  return [...context.actors.values()].map(actor => ({
    address: actor.address,
    roles: actor.roles,
    labels: actor.labels,
    sources: actor.sources,
    actionWatched: isCreatorActionActor(actor),
  }));
}

function formatActorActions(actions, { historical = false, toBlock } = {}) {
  const riskIcon = { high: "🚨", medium: "⚠️", low: "ℹ️", info: "🆕" };
  const riskLabel = { high: "高风险", medium: "中风险", low: "低风险", info: "动作提醒" };
  const lines = [historical ? "📚 历史补扫｜以下交易发生于过去，本次补充发现。" : "⚡ 实时监测"];
  for (const a of actions) {
    lines.push(`## ${riskIcon[a.risk] || "⚠️"} ${riskLabel[a.risk] || "未知风险"} · ${a.method || "已监听地址交易"}`);
    if (a.status) {
      const kind = a.status === "0x1" ? 'healthy' : a.status === "0x0" ? 'failed' : 'warning';
      lines.push(cardStatus(kind, `状态：${diffSnippet(a.status === "0x1" ? "成功" : a.status === "0x0" ? "执行失败" : a.status)}`));
    }
    lines.push(formatLinkedLine("发起地址", addressWithMeta(a.from)));
    if (a.fromActor) lines.push(`- 角色: ${diffSnippet(`${a.fromActor.roles.join(",")} (${a.fromActor.labels.join("/")})`)}`);
    if (a.to) lines.push(formatLinkedLine("目标地址", addressWithMeta(a.to, a.toContract ? `(${a.toContract.labels.join("/")})` : "")));
    if (a.selector && !a.isDeployment) lines.push(`- 函数选择器: ${diffSnippet(a.selector)}`);
    if (a.safeTarget) lines.push(formatLinkedLine("内部目标", addressWithMeta(a.safeTarget, a.safeTargetLabel ? `(${a.safeTargetLabel})` : "")));
    if (a.safeSelector) lines.push(`- 内部选择器: ${diffSnippet(`${a.safeSelector}${a.safeMethod ? ` ${a.safeMethod}` : ""}`)}`);
    if (a.contractAddress) lines.push(isEvmAddress(a.contractAddress)
      ? formatLinkedAddedLine("新合约", bscAddressLink(a.contractAddress))
      : formatAddedLine("新合约", a.contractAddress));
    lines.push(`- 原因: ${diffSnippet(a.reason)}`);
    if (a.isDeployment) lines.push("说明：创建者地址关联不代表新合约已经纳入 Four.meme，也不单凭部署判断风险。");
    lines.push(`${bscTxLink(a.hash)} / ${bscBlockLink(a.blockNumber)}`);
    lines.push(`链上时间：${a.blockTimestamp ? formatBeijingTime(a.blockTimestamp * 1000) : '未知'}`);
  }
  if (toBlock && !actions.some(action => action.blockNumber === toBlock)) lines.push(`本轮扫描至 ${bscBlockLink(toBlock)}`);
  lines.push(`${cardTime()}（本次发现时间）`);
  return lines.join("\n");
}

const openFourRegistryLogState = {
  enabled: CONFIG.openFourRegistryLogMonitor.enabled,
  connected: false,
  urlIndex: 0,
  reconnectAttempts: 0,
  lastLogAt: 0,
  lastLogBlock: 0,
  lastTxHash: "",
  lastError: "",
  subscriptionId: "",
  ws: null,
  reconnectTimer: null,
  discoveryTimer: null,
  discoveryRunning: false,
  pendingContext: null,
  stopping: false,
};

function scheduleOpenFourRegistryReconnect(reason) {
  if (openFourRegistryLogState.stopping || !openFourRegistryLogState.enabled) return;
  if (openFourRegistryLogState.reconnectTimer) return;
  const delay = Math.min(60_000, 2_000 * Math.max(1, ++openFourRegistryLogState.reconnectAttempts));
  openFourRegistryLogState.lastError = reason || "";
  log(`[OpenFourRegistry] WebSocket 将在 ${delay / 1000}s 后重连：${reason || "unknown"}`);
  openFourRegistryLogState.reconnectTimer = setTimeout(() => {
    openFourRegistryLogState.reconnectTimer = null;
    connectOpenFourRegistryLogFeed();
  }, delay);
}

function stopOpenFourRegistryLogFeed() {
  openFourRegistryLogState.stopping = true;
  if (openFourRegistryLogState.reconnectTimer) clearTimeout(openFourRegistryLogState.reconnectTimer);
  if (openFourRegistryLogState.discoveryTimer) clearTimeout(openFourRegistryLogState.discoveryTimer);
  openFourRegistryLogState.reconnectTimer = null;
  openFourRegistryLogState.discoveryTimer = null;
  try { openFourRegistryLogState.ws?.close(); } catch {}
  openFourRegistryLogState.ws = null;
}

function scheduleOpenFourModuleDiscovery(context) {
  openFourRegistryLogState.pendingContext = context;
  if (openFourRegistryLogState.discoveryTimer || openFourRegistryLogState.discoveryRunning) return;
  openFourRegistryLogState.discoveryTimer = setTimeout(async () => {
    openFourRegistryLogState.discoveryTimer = null;
    openFourRegistryLogState.discoveryRunning = true;
    openFourRegistryLogState.pendingContext = null;
    try {
      await openFourDiscoveryRunner.run();
    } catch (err) {
      openFourRegistryLogState.lastError = err.message || String(err);
      log(`[OpenFourRegistry] 新模块发现检查失败：${openFourRegistryLogState.lastError}`);
    } finally {
      openFourRegistryLogState.discoveryRunning = false;
      if (openFourRegistryLogState.pendingContext) scheduleOpenFourModuleDiscovery(openFourRegistryLogState.pendingContext);
    }
  }, CONFIG.openFourRegistryLogMonitor.discoveryDebounceMs);
}

function handleOpenFourRegistryLogMessage(raw) {
  let msg;
  try { msg = JSON.parse(String(raw)); } catch { return; }
  if (msg.id === 1 && msg.result) {
    openFourRegistryLogState.subscriptionId = msg.result;
    openFourRegistryLogState.connected = true;
    openFourRegistryLogState.reconnectAttempts = 0;
    log(`[OpenFourRegistry] 已订阅 Registry logs：${msg.result}`);
    scheduleOpenFourModuleDiscovery({ reason: "connected" });
    return;
  }
  const event = msg.params?.result;
  if (!event) return;
  const blockNumber = hexToNumber(event.blockNumber || "0x0");
  openFourRegistryLogState.lastLogAt = Date.now();
  openFourRegistryLogState.lastLogBlock = blockNumber;
  openFourRegistryLogState.lastTxHash = event.transactionHash || "";
  log(`[OpenFourRegistry] 捕获 Registry 日志，触发新模块发现检查：block=${blockNumber}`);
  scheduleOpenFourModuleDiscovery({
    reason: "OpenFourRegistry 链上日志",
    blockNumber,
    txHash: event.transactionHash || "",
  });
}

function connectOpenFourRegistryLogFeed() {
  if (!openFourRegistryLogState.enabled || openFourRegistryLogState.stopping) return;
  const registry = normalizeAddress(CONFIG.contracts.openFourRegistry);
  if (!registry) {
    log("[OpenFourRegistry] 未配置 Registry 地址，跳过链上日志监听");
    return;
  }
  const urls = CONFIG.bscWsUrls || [];
  if (urls.length === 0) {
    log("[OpenFourRegistry] 未配置 BSC WebSocket URL，跳过 Registry 日志监听");
    return;
  }

  const url = urls[openFourRegistryLogState.urlIndex % urls.length];
  openFourRegistryLogState.urlIndex++;
  openFourRegistryLogState.lastError = "";
  log(`[OpenFourRegistry] 正在连接 WebSocket 日志订阅：${url.replace(/\/\/[^/@]+@/, "//***@")}`);

  const ws = new WebSocket(url, { handshakeTimeout: 10_000 });
  openFourRegistryLogState.ws = ws;

  ws.on("open", () => {
    openFourRegistryLogState.connected = true;
    openFourRegistryLogState.lastError = "";
    ws.send(JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "eth_subscribe",
      params: ["logs", { address: registry }],
    }));
  });

  ws.on("message", handleOpenFourRegistryLogMessage);

  ws.on("close", (code, reason) => {
    if (openFourRegistryLogState.ws === ws) openFourRegistryLogState.ws = null;
    openFourRegistryLogState.connected = false;
    openFourRegistryLogState.subscriptionId = "";
    scheduleOpenFourRegistryReconnect(`close ${code}${reason ? ` ${reason}` : ""}`);
  });

  ws.on("error", (err) => {
    openFourRegistryLogState.lastError = err.message || String(err);
    log(`[OpenFourRegistry] WebSocket 日志订阅异常：${openFourRegistryLogState.lastError}`);
  });
}

function startOpenFourRegistryLogFeed() {
  openFourRegistryLogState.stopping = false;
  connectOpenFourRegistryLogFeed();
  const healthTimer = setInterval(() => {
    const ws = openFourRegistryLogState.ws;
    if (ws?.readyState === WebSocket.OPEN) {
      try { ws.ping(); } catch {}
    }
  }, 30_000);
  return { stop: stopOpenFourRegistryLogFeed, healthTimer };
}

const actorBlockFeedState = {
  enabled: CONFIG.actorMonitor.wsEnabled,
  connected: false,
  urlIndex: 0,
  reconnectAttempts: 0,
  latestHeadBlock: 0,
  lastHeadAt: 0,
  lastError: "",
  subscriptionId: "",
  ws: null,
  reconnectTimer: null,
  stopping: false,
};

function actorBlockFeedMode() {
  if (!CONFIG.actorMonitor.wsEnabled) return "http_fallback";
  if (actorBlockFeedState.connected && Date.now() - actorBlockFeedState.lastHeadAt < 120_000) return "websocket";
  return "http_fallback";
}

function actorBlockFeedSnapshot() {
  return {
    enabled: CONFIG.actorMonitor.wsEnabled,
    mode: actorBlockFeedMode(),
    connected: actorBlockFeedState.connected,
    latestHeadBlock: actorBlockFeedState.latestHeadBlock || 0,
    lastHeadAt: actorBlockFeedState.lastHeadAt ? new Date(actorBlockFeedState.lastHeadAt).toISOString() : "",
    lastError: actorBlockFeedState.lastError || "",
    httpHead: actorBlockFeedState.httpHead || 0,
    httpCheckedAt: actorBlockFeedState.httpCheckedAt || 0,
    feedLag: actorBlockFeedState.feedLag || 0,
    subscriptionId: actorBlockFeedState.subscriptionId || "",
  };
}

const fetchLatestBlockForActorCheck = createHeadReader({
  feed: () => actorBlockFeedState,
  read: async () => hexToNumber(await bscRpcCall('eth_blockNumber', [])),
});

function shouldLogActorCatchup(state, lagBefore, lagAfter) {
  if (lagBefore < CONFIG.actorMonitor.lagWarnBlocks && lagAfter < CONFIG.actorMonitor.lagWarnBlocks) {
    if (state.catchupLog?.active) {
      state.catchupLog = { active: false, lastLogAt: Date.now(), lastLagBlocks: lagAfter };
      return { ok: true, reason: "done" };
    }
    return { ok: false, reason: "" };
  }

  const now = Date.now();
  const prev = state.catchupLog || {};
  const first = !prev.active;
  const elapsed = now - (prev.lastLogAt || 0);
  const delta = Math.max(0, (prev.lastLagBlocks ?? lagBefore) - lagAfter);
  const ok = first
    || elapsed >= CONFIG.actorMonitor.catchupLogIntervalMs
    || delta >= CONFIG.actorMonitor.catchupLogMinDeltaBlocks
    || lagAfter <= CONFIG.actorMonitor.maxBlocksPerRun;
  if (ok) {
    state.catchupLog = { active: true, lastLogAt: now, lastLagBlocks: lagAfter };
  }
  return { ok, reason: first ? "start" : "progress" };
}

async function runActorCheck() {
  await runActorScan(true);
}
function deferActorHistory(history, error, now = Date.now()) {
  history.historyError = error.rpcBudget ? `本地 RPC 预算等待：${error.message}` : error.message;
  // Backpressure is not a provider failure; keep the existing ten-second cadence.
  history.historyNextAt = now + (error.rpcBudget ? 10_000 : Math.max(60_000, Number(error.retryAfterMs) || 0));
}
async function runActorHistoryCheck() {
  await runActorScan(false);
}
function buildActorNotification(actions, realtime, toBlock) {
  const highCount = actions.filter(a => a.risk === 'high').length;
  return {
    title: `链上创建者动作${realtime ? '' : ' · 历史补扫'}（${actions.length}项）`,
    content: formatActorActions(actions, { historical: !realtime, toBlock }),
    template: highCount > 0 ? 'red' : actions.some(a => a.risk === 'medium') ? 'yellow' : 'blue',
    moduleContext: 'Four.meme 合约创建者动作', url: `https://bscscan.com/block/${toBlock}`, cardOpts: { showDetailLink: false },
  };
}
async function runActorScan(realtime) {
  if (!CONFIG.actorMonitor.enabled || monitorStopping) return;
  const work = await actorState.prepare(realtime);
  if (!work) return;
  const history = work.snapshot.chainActorHistory;
  try {
    await runActorLane(work);
    if (!realtime) {
      history.historyError = '';
      history.historyNextAt = Date.now() + 10_000;
    }
  } catch (error) {
    if (realtime) throw error;
    deferActorHistory(history, error);
    log('[创建者补扫] ' + history.historyError);
  }
  const notifications = await actorState.commit(work);
  for (const payload of notifications) appendHistory('actor', payload.title, payload.content.slice(0, 300), payload.content);
  if (notifications.length) {
    log('[创建者] 创建者动作已提交，立即复查合约状态');
    // Reuse the contract runner's transaction and no-reentry guard.
    await modules.find(module => module.name === 'contract').run();
  }
}
async function runActorLane(work) {
  if (!CONFIG.actorMonitor.enabled) return;
  const { realtime, snapshot: target } = work;
  const root = target.chainActorMonitor;
  const state = realtime ? root.realtime : target.chainActorHistory;
  if (realtime) state.creators = { ...state.creators, ...target.chainActorHistory?.creators };
  state.creators = { ...state.creators, ...target.creatorDiscovery?.creators };
  const contractEntries = buildWatchedContractEntries();
  if (contractEntries.length === 0) {
    log("[创建者] 尚无合约指纹，等待合约模块建立基线");
    return;
  }

  const latest = await fetchLatestBlockForActorCheck();
  const safeLatest = Math.min(Math.max(0, latest - CONFIG.actorMonitor.confirmations), realtime ? Infinity : state.historyEndBlock ?? root.historyEndBlock ?? Infinity);
  const previousBlock = state.lastBlock;
  if (realtime && recoverLiveCursor(state, {head: safeLatest, cursorKey: 'lastBlock', hashKey: 'lastBlockHash'})) {
    work.addedGaps.push({ from: previousBlock + 1, to: state.lastBlock });
    state.lastBlockTimestamp = 0;
    log('[创建者] 已保留积压区间，恢复近期实时扫描');
  }
  if (!state.lastBlock) {
    state.lastBlock = Math.max(0, safeLatest - CONFIG.actorMonitor.bootstrapLookbackBlocks);
    if (realtime && root.historyEndBlock == null) root.historyEndBlock = state.lastBlock;
    log(`[创建者] 初始化区块游标：${state.lastBlock}（最新块=${latest}，确认块=${safeLatest}）`);
  }

  if (state.lastBlockHash && state.lastBlock) {
    const [anchor] = await bscRpcBatch([{ method: "eth_getBlockByNumber", params: [blockTag(state.lastBlock), false] }]);
    if (!anchor?.hash) throw new Error("创建者游标区块校验失败");
    if (anchor.hash !== state.lastBlockHash) {
      state.lastBlock = Math.max(0, state.lastBlock - 64);
      state.lastBlockHash = "";
      state.lastBlockTimestamp = 0;
      log("[创建者] 检测到链重组，回退 64 块重新扫描");
    }
  }
  state.latestBlock = latest;
  state.safeLatestBlock = safeLatest;
  state.actorLagBlocks = Math.max(0, safeLatest - state.lastBlock);
  state.actorLagSecondsApprox = Number.isFinite(state.blockIntervalSeconds) ? Math.round(state.actorLagBlocks * state.blockIntervalSeconds) : null;
  state.contractCount = contractEntries.length;
  state.creatorChainLookupEnabled = CONFIG.actorMonitor.creatorChainLookupEnabled;
  state.creatorPageLookupEnabled = CONFIG.actorMonitor.creatorPageLookupEnabled;
  state.creatorApiLookupEnabled = CONFIG.actorMonitor.creatorLookupEnabled;
  state.creatorLookupEnabled = CONFIG.actorMonitor.creatorChainLookupEnabled || CONFIG.actorMonitor.creatorPageLookupEnabled || CONFIG.actorMonitor.creatorLookupEnabled;
  state.blockFeed = actorBlockFeedSnapshot();

  const cachedCreatorCount = Object.keys(cachedCreatorMap(state)).length;
  const bootstrapCreatorRefresh = cachedCreatorCount === 0 && CONFIG.actorMonitor.extraActors.length === 0;
  if (bootstrapCreatorRefresh) {
    log("[创建者] 尚无创建者缓存，等待独立补全建立监听地址");
  }

  let context = await fetchActorContext(contractEntries, state, { refresh: false });
  let actorList = formatActorWatchList(context);
  state.actors = Object.fromEntries(actorList.map(actor => [actor.address, actor]));
  state.actionActorCount = actorList.filter(actor => actor.actionWatched).length;
  if (!state.actionActorCount) return;

  const lagBefore = Math.max(0, safeLatest - state.lastBlock);

  const runStart = Date.now();
  const maxBlocksThisRun = realtime ? CONFIG.actorMonitor.maxBlocksPerRun : Math.min(80, CONFIG.actorMonitor.maxBlocksPerRun);
  let remainingBlocks = maxBlocksThisRun;
  let scannedBlocks = 0;
  let scannedBatches = 0;
  const notificationLedger = ensureActorNotificationLedger(target);

  while (state.lastBlock < safeLatest && remainingBlocks > 0) {
    const fromBlock = state.lastBlock + 1;
    const batchSize = Math.min(
      CONFIG.actorMonitor.maxBlocksPerRun,
      remainingBlocks,
      safeLatest - state.lastBlock
    );
    const toBlock = fromBlock + batchSize - 1;
    const actions = await fetchActorBlockActions(fromBlock, toBlock, context, {
      ...state, seenTxs: [...(state.seenTxs || []), ...Object.keys(notificationLedger.entries)],
    });

    const [anchor] = await bscRpcBatch([{ method: "eth_getBlockByNumber", params: [blockTag(toBlock), false] }]);
    if (!anchor?.hash) throw new Error("创建者扫描结束区块缺失");
    if (actions.blockHash && anchor.hash !== actions.blockHash) throw new Error("创建者扫描期间发生重组，保留游标");
    if (state.lastBlockTimestamp && toBlock > state.lastBlock) {
      const interval = (hexToNumber(anchor.timestamp || "0x0") - state.lastBlockTimestamp) / (toBlock - state.lastBlock);
      if (interval > 0 && interval < 60) state.blockIntervalSeconds = interval;
    }
    state.lastBlockTimestamp = hexToNumber(anchor.timestamp || "0x0");
    state.lastBlockHash = anchor.hash;
    state.lastBlock = toBlock;
    state.lastBlockAt = ts();
    state.actorLagBlocks = Math.max(0, safeLatest - state.lastBlock);
    state.actorLagSecondsApprox = Number.isFinite(state.blockIntervalSeconds) ? Math.round(state.actorLagBlocks * state.blockIntervalSeconds) : null;
    state.lastRunScannedBlocks = scannedBlocks + batchSize;
    state.lastRunBatches = scannedBatches + 1;
    state.lastRunAt = ts();
    rememberActorTxs(state, actions);
    rememberActorNotifications(target, actions);
    work.batches.push({ actions, toBlock });

    scannedBlocks += batchSize;
    scannedBatches++;
    remainingBlocks -= batchSize;

    if (actions.length > 0) {
      const highCount = actions.filter(a => a.risk === "high").length;
      log(`[创建者${realtime ? '实时' : '补扫'}] 捕获 ${actions.length} 条创建者动作（高风险 ${highCount} 条），区块 ${fromBlock}-${toBlock}`);
    }

    if (Date.now() - runStart >= CONFIG.actorMonitor.maxRunMs && state.lastBlock < safeLatest) {
      log(`[创建者] 本轮已扫描 ${scannedBlocks} 块，用时接近上限，剩余延迟 ${safeLatest - state.lastBlock} 块留待下一轮继续追赶`);
      break;
    }
  }

  state.actorLagBlocks = Math.max(0, safeLatest - state.lastBlock);
  state.actorLagSecondsApprox = Number.isFinite(state.blockIntervalSeconds) ? Math.round(state.actorLagBlocks * state.blockIntervalSeconds) : null;
  state.lastRunScannedBlocks = scannedBlocks;
  state.lastRunBatches = scannedBatches;
  state.lastRunAt = ts();

  const catchupLog = shouldLogActorCatchup(state, lagBefore, state.actorLagBlocks);
  if (catchupLog.ok) {
    if (catchupLog.reason === "done") {
      log(`[创建者] 追块完成：当前延迟 ${state.actorLagBlocks} 块，恢复创建者补全`);
    } else {
      log(`[创建者] 追块${catchupLog.reason === "start" ? "启动" : "进度"}：延迟 ${lagBefore} → ${state.actorLagBlocks} 块，本轮 ${scannedBatches} 批 / ${scannedBlocks} 块，模式 ${state.blockFeed?.mode || "unknown"}`);
    }
  }

}

function stopActorBlockFeed() {
  actorBlockFeedState.stopping = true;
  if (actorBlockFeedState.reconnectTimer) {
    clearTimeout(actorBlockFeedState.reconnectTimer);
    actorBlockFeedState.reconnectTimer = null;
  }
  if (actorBlockFeedState.ws) {
    try { actorBlockFeedState.ws.close(); } catch {}
    actorBlockFeedState.ws = null;
  }
  actorBlockFeedState.connected = false;
}

function scheduleActorBlockFeedReconnect(actorRunner, reason) {
  if (!CONFIG.actorMonitor.wsEnabled || actorBlockFeedState.stopping || actorBlockFeedState.reconnectTimer) return;
  actorBlockFeedState.connected = false;
  actorBlockFeedState.lastError = reason || "";
  const delay = Math.min(60_000, 1_000 * (2 ** Math.min(actorBlockFeedState.reconnectAttempts, 6)));
  actorBlockFeedState.reconnectAttempts++;
  log(`[创建者] WebSocket 新区块订阅将在 ${Math.round(delay / 1000)}s 后重连${reason ? `：${reason}` : ""}`);
  actorBlockFeedState.reconnectTimer = setTimeout(() => {
    actorBlockFeedState.reconnectTimer = null;
    connectActorBlockFeed(actorRunner);
  }, delay);
}

function handleActorBlockFeedMessage(actorRunner, raw) {
  let msg;
  try {
    msg = JSON.parse(String(raw));
  } catch {
    return;
  }
  if (msg.id === 1 && msg.result) {
    actorBlockFeedState.subscriptionId = String(msg.result);
    log(`[创建者] WebSocket 新区块订阅已建立：${actorBlockFeedState.subscriptionId}`);
    return;
  }
  const headHex = msg?.params?.result?.number;
  if (!headHex) return;
  const headBlock = hexToNumber(headHex);
  if (!headBlock || (headBlock === actorBlockFeedState.latestHeadBlock && msg.params.result.hash === actorBlockFeedState.latestHeadHash)) return;
  actorBlockFeedState.chainTime = Number(msg.params.result.timestamp || 0) * 1000;
  actorBlockFeedState.latestHeadHash = msg.params.result.hash;

  actorBlockFeedState.latestHeadBlock = headBlock;
  actorBlockFeedState.lastHeadAt = Date.now();
  actorBlockFeedState.reconnectAttempts = 0;
  addressRunner?.run().catch(err => log(`[Four.meme 地址 WSS] ${err.message}`));
  actorRunner.run().catch(err => {
    log(`[创建者] WebSocket 触发检测异常：${err.message}`);
  });
}

function connectActorBlockFeed(actorRunner) {
  const urls = CONFIG.bscWsUrls || [];
  if (!CONFIG.actorMonitor.wsEnabled) {
    log("[创建者] WebSocket 新区块订阅已关闭（FOURMEME_ACTOR_WS_ENABLED=false）");
    return;
  }
  if (urls.length === 0) {
    log("[创建者] 未配置 BSC WebSocket URL，创建者动作使用 HTTP 轮询兜底");
    return;
  }

  const url = urls[actorBlockFeedState.urlIndex % urls.length];
  actorBlockFeedState.urlIndex++;
  actorBlockFeedState.lastError = "";
  log(`[创建者] 正在连接 WebSocket 新区块订阅：${url.replace(/\/\/[^/@]+@/, "//***@")}`);

  const ws = new WebSocket(url, { handshakeTimeout: 10_000 });
  actorBlockFeedState.ws = ws;

  ws.on("open", () => {
    actorBlockFeedState.connected = true;
    actorBlockFeedState.connectedAt = Date.now();
    actorBlockFeedState.lastHeadAt = 0;
    actorBlockFeedState.lastError = "";
    ws.send(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_subscribe", params: ["newHeads"] }));
  });

  ws.on("message", raw => {
    if (actorBlockFeedState.ws === ws) handleActorBlockFeedMessage(actorRunner, raw);
  });

  ws.on("close", (code, reason) => {
    if (actorBlockFeedState.ws !== ws) return;
    actorBlockFeedState.ws = null;
    actorBlockFeedState.connected = false;
    actorBlockFeedState.subscriptionId = "";
    scheduleActorBlockFeedReconnect(actorRunner, `close ${code}${reason ? ` ${reason}` : ""}`);
  });

  ws.on("error", (err) => {
    actorBlockFeedState.lastError = err.message || String(err);
    log(`[创建者] WebSocket 新区块订阅异常：${actorBlockFeedState.lastError}`);
  });

  ws.on("pong", () => {
    actorBlockFeedState.lastPongAt = Date.now();
  });
}

function startActorBlockFeed(actorRunner) {
  actorBlockFeedState.stopping = false;
  connectActorBlockFeed(actorRunner);
  const healthTimer = setInterval(() => {
    const ws = actorBlockFeedState.ws;
    if (ws?.readyState === WebSocket.OPEN) {
      try { ws.ping(); } catch {}
    }
    const feed = actorBlockFeedState;
    if (feed.connected && !feed.subscriptionId && Date.now() - feed.connectedAt > 15000) {
      log('[创建者] 新区块订阅确认超时，切换连接');
      ws?.terminate();
    } else if (feed.connected && Date.now() - feed.connectedAt > 15000 && feed.feedLag > 32 && Date.now() - feed.httpCheckedAt < 15000
      && feed.httpHead - feed.latestHeadBlock > 32) {
      log('[创建者] 订阅高度持续落后于 HTTP，切换连接');
      ws?.terminate();
    } else if (feed.connected && Date.now() - (feed.lastHeadAt || feed.connectedAt) > 45_000) {
      actorBlockFeedState.lastError = "45s 内未收到新区块事件";
      log("[创建者] WebSocket 新区块订阅长时间无事件，切换连接");
      try { ws?.terminate(); } catch {}
    }
  }, 10_000);
  return { stop: stopActorBlockFeed, healthTimer };
}

/* ══════════════════════════════════════════
   模块运行器（独立定时器 + 防重入）
   ══════════════════════════════════════════ */

/* ── 全局状态 ── */
const monitorStore = createTransactionalOutbox({
  initial: loadSnapshot() || {},
  immutableFields,
  persist: persistMonitorSnapshot,
  deliver: async (payload, deliveryOptions) => {
    const entry = monitorStore.state._notificationOutbox?.find(item => item.id === deliveryOptions.deliveryId);
    const started = Date.now();
    const send = (p, options) => deliverNotification({ ...p, cardOpts: { ...p.cardOpts, ...options } });
    const id = payload.fourmemeAddress?.safeExecution || payload.fourmemeSafe?.changes?.length === 1
      ? await deliverSafeExecutionCard({ store: monitorStore, payload, options: deliveryOptions, send, log,
        fitsSingleCard: p => !isMultiPartCard(notificationUrlLine(p.url, p.cardOpts) + p.content, p.title, p.template, p.cardOpts),
        edit: (messageId, p) => patchCardViaApi(messageId, p.title, notificationUrlLine(p.url, p.cardOpts) + p.content, p.template, p.diffFilePath, p.cardOpts),
      })
      : await send(payload, deliveryOptions);
    if (id && entry) {
      const channel = /前端/.test(payload.moduleContext || '') ? 'frontend' : payload.github ? 'github'
        : payload.fourmemeAddress ? 'addresses' : payload.fourmemeSafe ? 'safe' : 'other';
      log(`[投递计时] ${channel} 入队至回执 ${Date.now() - entry.createdAt}ms，本次发送 ${Date.now() - started}ms，已重试 ${entry.attempts} 次`);
    }
    if (id && payload.github) {
      githubMonitor.recordDelivery(payload);
      log(`[GitHub 送达] ${payload.github.repo} ${payload.github.kind}｜发现至送达 ${Date.now() - payload.github.detectedAt}ms`);
    }
    if (id && payload.fourmemeSafe) log(`[Four.meme Safe 送达] 发现至送达 ${Date.now() - payload.fourmemeSafe.detectedAt}ms`);
    if (id && payload.fourmemeAddress) timingSample('address.delivery', Date.now() - payload.fourmemeAddress.detectedAt);
    if (id && payload.fourmemeAddress) log(`[Four.meme 地址 送达] ${payload.fourmemeAddress.txHash || '状态通知'}｜发现至送达 ${Date.now() - payload.fourmemeAddress.detectedAt}ms`);
    return id;
  },
  onError: err => log(`[待发送] 发送失败，已保留并退避重试：${err.message}`),
});
let snapshot = monitorStore.state;
const actorState = createActorStateCoordinator({ store: monitorStore,
  ensureLedger: ensureActorNotificationLedger, rememberNotifications: rememberActorNotifications,
  buildNotification: buildActorNotification, isStopping: () => monitorStopping });
let outboxTimer = null;
let startupNotifier = null;
let monitorStopping = false;
let startTime = Date.now();
const moduleMetrics = createModuleMetricsState();
const apiEmptyArrayLogState = new Map();
const frontendMetrics = {
  lastRunAt: 0,
  success: 0,
  failed: 0,
  suppressed: 0,
  resourceSent: 0, resourceMerged: 0, resourceRollbacks: 0,
  notifications: 0,
  pages: {},
};

/* ── 已移除底池缓存（防止 API 短暂返回不完整数据导致误报）── */
async function flushExpiredPoolRemovals() {
  await snapshotMutex.acquire();
  try {
    const now = Date.now();
    const expired = [];
    for (const [key, entry] of Object.entries(snapshot._pendingPoolRemovals || {})) {
      if (now > entry.expireAt) {
        expired.push({ type: "移除底池", symbol: entry.data.symbol || entry.data.nativeSymbol || key, address: entry.data.symbolAddress || key, details: entry.data });
        delete snapshot._pendingPoolRemovals[key];
      }
    }
    if (expired.length > 0) {
      log(`[底池] ${expired.length} 个移除事件已确认（缓存过期）`);
      const content = formatPoolChanges(expired);
      appendHistory("pool", `底池移除（${expired.length}项）`, content.slice(0, 300), content);
      await enqueueNotification({ title: `底池移除（${expired.length}项）`, content, template: "red", moduleContext: "Four.meme 底池配置变更", url: CONFIG.siteUrl });
    }
  } finally {
    snapshotMutex.release();
  }
}

// 定期刷新过期移除缓存
if (!IS_TEST_MODE) {
  setInterval(() => { (monitorStopping ? Promise.resolve() : monitorStore.transaction(flushExpiredPoolRemovals)).catch(e => log(`[底池] 移除缓存刷新异常：${e.message}`)); }, 120_000);
}

/* ── [已移除] 资源/路由抖动缓存和去重缓存 ──
   重构后采用 Flap 架构：assetHash 轻量检测 + fallback 文件列表 diff，
   不再需要 removedAssetsCache / removedRoutesCache / pendingRemovals / frontendNotifyDedup。
*/

/* ── 模块错误计数与告警 ── */
const moduleErrors = {};  // name -> { consecutive, total, lastMsg, lastFailTime, hourlyErrors, alerted }
const ERROR_ALERT_THRESHOLD = 5;  // 连续失败 N 次后推送告警

function recordModuleError(name, errMsg) {
  if (!moduleErrors[name]) moduleErrors[name] = { consecutive: 0, total: 0, lastMsg: "", lastFailTime: 0, hourlyErrors: [], alerted: false };
  const e = moduleErrors[name];
  e.consecutive++;
  e.total++;
  e.lastMsg = errMsg;
  e.lastFailTime = Date.now();
  e.healthySince = 0;
  e.httpRestricted = /HTTP (?:403|429)/.test(errMsg);
  // 记录最近 2 小时内的错误时间戳（用于状态汇总）
  const now = Date.now();
  e.hourlyErrors.push(now);
  e.hourlyErrors = e.hourlyErrors.filter(time => now - time <= 2 * 60 * 60_000).slice(-2_000);
  if (e.consecutive >= ERROR_ALERT_THRESHOLD && !e.alerted) {
    e.alerted = true;
    log(`[告警] 模块 ${name} 连续失败 ${e.consecutive} 次：${errMsg}`);
    sendFeishu(`模块异常告警：${name}`,
      `${cardStatus('failed', `连续失败 ${e.consecutive} 次 / 累计 ${e.total} 次`)}\n最近错误：${errMsg}\n${cardTime()}`,
      "red"
    ).catch(err => { log(`[飞书] 模块告警推送失败：${err.message}`); });
  }
}

function clearModuleError(name) {
  if (!moduleErrors[name]) return;
  const e = moduleErrors[name];
  if (e.httpRestricted && e.consecutive > 0) {
    e.healthySince ||= Date.now();
    if (Date.now() - e.healthySince < 60_000) return;
  }
  if (e.alerted && e.consecutive >= ERROR_ALERT_THRESHOLD) {
    log(`[恢复] 模块 ${name} 已恢复正常（曾连续失败 ${e.consecutive} 次）`);
    sendFeishu(`模块恢复：${name}`,
      `${cardStatus('healthy', `已恢复正常 / 曾连续失败 ${e.consecutive} 次`)}\n${cardTime()}`,
      "green"
    ).catch(err => { log(`[飞书] 模块恢复推送失败：${err.message}`); });
  }
  e.consecutive = 0;
  e.alerted = false;
}

/**
 * 创建防重入的模块运行器
 */
let lastPollWrittenAt = 0;
function createModuleRunner(name, fn, intervalMs, transactional = true, options = {}) {
  const guard = name === 'frontend' ? createFrontendGuard({
    timeoutMs: 180_000, changed: scheduleRuntimeMetricsWrite,
    initiallyAlerted: snapshot._frontendWatchdogIncident?.active === true,
    isSuccessful: () => fn !== runFrontendCheck || (frontendMetrics.success > 0 && frontendMetrics.failed === 0 && !frontendMetrics.skipped),
    notify: async event => {
      await monitorStore.transaction(async () => {
        const old = snapshot._frontendWatchdogIncident;
        if (event.type === 'stalled' && old?.active) return;
        if (event.type === 'recovered' && !old?.active) return;
        snapshot._frontendWatchdogIncident = { active: event.type === 'stalled', at: Date.now(), lastFailure: event.lastFailure };
        await enqueueNotification({
          title: event.type === 'stalled' ? '前端监控停滞：已取消超时轮次' : '前端监控已恢复',
          content: event.type === 'stalled'
            ? `${cardStatus('failed', '整轮超过180秒 / 已取消并回滚')}\n未提交的快照和通知不生效，原5秒调度继续重试。\n阶段：${event.lastFailure?.stage}\n最近请求：${event.lastFailure?.requests?.map(r => `${r.stage} ${r.url}`).join('\n') || '无活动请求'}\n${cardTime()}`
            : `${cardStatus('healthy', '前端采集已恢复')}\n继续比较旧有效基线，停滞期间的瞬态变化可能无法补回。\n${cardTime()}`,
          template: event.type === 'stalled' ? 'red' : 'green', skipAi: true,
        });
      });
    }, ...options,
  }) : null;
  let firstRunStatus = "pending";
  let resolveFirstRun;
  const firstRun = new Promise(resolve => { resolveFirstRun = resolve; });
  let running = false;
  let pending = false;
  let backoffSkips = 0;
  const githubTask = ["github", "githubDiscovery"].includes(name);
  let githubFailures = 0;
  let githubLastLogAt = 0;
  let githubLastFailureKind = "";
  let githubCooldownLogAt = 0;
  let addressWaitLogAt = 0;
  const run = async () => {
    if (monitorStopping) return;
    if (running) {
      pending = true;
      return;
    }
    running = true;
    let consecutive = 0;
    try {
      do {
        pending = false;
        consecutive++;
        const metricSample = { moduleName: name, durationMs: 0, requestCount: 0, backoffCount: 0, errorCount: 0 };
        const startedAt = Date.now();
        try {
          const invoke = signal => transactional ? monitorStore.transaction(async () => {
            const result = await fn();
            if (signal) assertFrontendActive();
            return result;
          }, { signal }) : fn();
          const result = await moduleMetricContext.run(metricSample, () => guard ? guard.run(invoke) : invoke());
          if (result === false) metricSample.progress = false;
          if (firstRunStatus === "pending") firstRunStatus = "complete";
          metricSample.durationMs = Date.now() - startedAt;
          recordModuleMetric(moduleMetrics, name, metricSample);
          const githubCompleted = name !== "github" || result?.checked > 0;
          if (githubTask && githubFailures > 0 && githubCompleted) {
            log(`[${name}] 请求恢复：此前 ${githubLastFailureKind} 失败 ${githubFailures} 次，本轮检查完成`);
            githubFailures = 0;
            githubCooldownLogAt = 0;
          }
          // warn if recovering from backoff skips (only notify if significant)
          if (backoffSkips > 0 && !['addresses', 'addressHistory'].includes(name)) {
            const skipped = backoffSkips;
            backoffSkips = 0;
            log(`[${name}] 退避恢复：此前因风控跳过 ${skipped} 次检测，本轮已完成全量比对`);
            // 仅连续跳过 3 次以上才推送通知，避免短暂退避（如 5s）产生噪音
            if (skipped >= 3 && !['pool', 'api', 'openfourTemplates'].includes(name)) {
              sendFeishu(
                `模块恢复：${name}`,
                `${cardStatus('healthy', `退避结束 / 已恢复检测 / 跳过 ${skipped} 次`)}\n退避期间的中间状态变更可能未被捕获。\n${cardTime()}`,
                "yellow"
              ).catch(err => { log(`[飞书] 退避恢复推送失败：${err.message}`); });
            }
          }
          if (githubCompleted) clearModuleError(name);
          if (!IS_TEST_MODE && Date.now() - lastPollWrittenAt >= 1000) {
            try { writeFileSync(join(__dirname, "lastpoll.txt"), ts(), "utf-8"); lastPollWrittenAt = Date.now(); } catch (_) {}
          }
        } catch (err) {
          if (err.code === 'FRONTEND_DEADLINE') pending = false;
          if (firstRunStatus === "pending" && err.code !== "GITHUB_BUDGET_WAIT") firstRunStatus = "failed";
          metricSample.durationMs = Date.now() - startedAt;
          if (err.code === "GITHUB_BUDGET_WAIT") {
            metricSample.backoffCount = 1;
            recordModuleMetric(moduleMetrics, name, metricSample);
          } else if (githubTask && err.code === "GITHUB_COOLDOWN") {
            if (moduleErrors[name]) moduleErrors[name].healthySince = 0;
            metricSample.backoffCount = 1;
            recordModuleMetric(moduleMetrics, name, metricSample);
            if (!githubCooldownLogAt || Date.now() - githubCooldownLogAt >= 60_000) {
              log(`[${name}] ${err.message}`);
              githubCooldownLogAt = Date.now();
            }
          } else if (['addresses', 'addressHistory'].includes(name) && ['budget_wait', 'cooldown', 'rate_limit', 'head_not_ready'].includes(err.addressFailureKind)) {
            metricSample.backoffCount = 1;
            if (snapshot.fourmemeAddresses?.health?.status === 'stalled') metricSample.errorCount = 1;
            recordModuleMetric(moduleMetrics, name, metricSample);
            // The address scanner owns persisted incident/recovery cards.
            // Keep actionable diagnostics without the generic skip/recovery pair.
            if (!addressWaitLogAt || Date.now() - addressWaitLogAt >= 30_000) {
              log(`[addresses] 等待重试（${err.addressFailureKind}）：${err.message}；失败游标保留`);
              addressWaitLogAt = Date.now();
            }
          } else if (err.message?.includes("[退避中]")) {
            if (moduleErrors[name]) moduleErrors[name].healthySince = 0;
            metricSample.backoffCount = 1;
            recordModuleMetric(moduleMetrics, name, metricSample);
            backoffSkips++;
            if (backoffSkips === 1 || backoffSkips % 10 === 0) {
              log(`[${name}] 退避中，已跳过 ${backoffSkips} 次`);
            }
          } else {
            metricSample.errorCount = 1;
            recordModuleMetric(moduleMetrics, name, metricSample);
            if (!githubTask || err.code !== "GITHUB_REQUEST_FAILED") {
              log(`[${name}] 异常：${err.message}`);
            } else {
              githubFailures++;
              if (githubFailures === 1 || githubLastFailureKind !== err.kind || Date.now() - githubLastLogAt >= 60_000) {
                log(`[${name}] 异常：${err.message}，本次故障累计失败 ${githubFailures} 次`);
                githubLastLogAt = Date.now();
              }
              githubLastFailureKind = err.kind;
            }
            // Safe owns a persisted, atomic incident/recovery notification pair.
            // Keep runtime error metrics without a second generic alert stream.
            if (!['safe', 'addresses', 'addressHistory', 'frontendRender'].includes(name)) recordModuleError(name, err.message);
          }
        } finally {
          // A first pass is complete even if WSS has already queued another pass.
          resolveFirstRun(firstRunStatus);
        }
        // Coalesce queued ticks and WSS wakes while giving pending I/O and
        // notification callbacks a turn before a saturated runner repeats.
        if (pending && consecutive > 1 && !monitorStopping) await new Promise(resolve => setImmediate(resolve));
      } while (pending && !monitorStopping);
    } finally {
      running = false;
    }
  };
  return { name, run, get intervalMs() { return options.interval?.() ?? intervalMs; }, firstRun, health: () => guard?.snapshot(), checkHealth: () => guard?.check(), get firstRunStatus() { return firstRunStatus; } };
}

/* ══════════════════════════════════════════
   各模块检测逻辑
   ══════════════════════════════════════════ */

async function runPoolCheck({ fetchConfig = fetchPoolConfig, now = Date.now, history = appendHistory } = {}) {
  const poolData = await fetchConfig();
  if (!snapshot || !snapshot.poolConfig) {
    snapshot = snapshot || {};
    snapshot.poolConfig = poolData;
    await saveSnapshot(snapshot);
    const count = buildPoolMap(poolData).size;
    log(`[底池] 首次记录：${count} 个`);
    printPoolList(poolData);
    return;
  }
  const poolChanges = diffPoolConfigs(snapshot.poolConfig, poolData, { state: snapshot, now: now() });

  if (poolChanges.length > 0) {
    log(`[底池] 检测到 ${poolChanges.length} 项变化！`);
    const content = formatPoolChanges(poolChanges);
    console.log(content);
    printPoolList(poolData);
    snapshot.poolConfig = poolData;
    await saveSnapshot(snapshot);
    history("pool", `底池变更（${poolChanges.length}项）`, content.slice(0, 300), content);
    await enqueueNotification({ title: `底池变更（${poolChanges.length}项）`, content, template: "red", moduleContext: "Four.meme 底池配置变更", url: CONFIG.siteUrl });
  } else {
    if (!jsonEqual(snapshot.poolConfig, poolData)) {
      snapshot.poolConfig = poolData;
      await saveSnapshot(snapshot);
    }
  }
}

async function runFrontendCheck() {
  if (!snapshot) snapshot = {};
  if (!snapshot._frontendFailCounts) snapshot._frontendFailCounts = {};
  ensureFrontendRouteState(snapshot);
  if (mergeExternalFrontendRouteState(snapshot)) {
    log("[前端] 已合并飞书交互产生的新路由确认状态");
  }
  // Explicitly authorized fixed 4Stock coverage supersedes its old pending
  // discovery status; retain the original discovery/decision audit fields.
  for (const url of CONFIG.monitorUrls.filter(url => /\/4stock$/.test(url))) {
    const pending = snapshot._frontendPendingRoutes[url];
    if (pending?.status === 'pending') {
      snapshot._frontendPendingRoutes[url] = { ...pending, status: 'approved', approvedAt: Date.now(), source: 'configured-monitor' };
      snapshot._frontendRouteApprovals[url] = { ...pending, status: 'approved', approvedAt: Date.now(), source: 'configured-monitor' };
    }
  }
  if (!snapshot._frontendNotifyDedupe) snapshot._frontendNotifyDedupe = {};
  if (!snapshot._frontendWarmup) snapshot._frontendWarmup = {};
  frontendMetrics.lastRunAt = Date.now();
  const prunedBeforeRun = pruneFrontendSnapshot(snapshot);
  const oldPages = snapshot.frontendPages || {};
  const updatedPages = { ...oldPages };
  const { pages: newPages, failedUrls, failedDetails = [], discoveryHistoryChanged = false, pendingRoutePages = [] } = await fetchFrontendDataWithDiscovery(oldPages);
  frontendStage('compare');
  frontendMetrics.success = Object.keys(newPages).length;
  frontendMetrics.skipped = failedDetails.filter(d => d.reason === 'backoff').length;
  frontendMetrics.failed = failedUrls.length - frontendMetrics.skipped;
  const metricSample = moduleMetricContext.getStore();
  if (metricSample) {
    metricSample.backoffCount += frontendMetrics.skipped;
    metricSample.errorCount += frontendMetrics.failed;
  }

  // Cooldown skips are visible, but are not counted as failed network requests.
  const failCountChanged = failedUrls.length > 0 || Object.keys(newPages).some(key => snapshot._frontendFailCounts[key])
    || Object.keys(snapshot._frontendFetchIncidents || {}).length > 0;
  updateFrontendFetchHealth(snapshot, failedDetails, newPages);
  for (const detail of failedDetails) {
    const key = urlToKey(detail.url);
    frontendMetrics.pages[key] = { ...frontendMetrics.pages[key], lastFailureAt: Date.now(),
      status: detail.reason, message: detail.message };
  }
  // 重置成功页面的失败计数
  for (const key of Object.keys(newPages)) {
    frontendMetrics.pages[key] = {
      lastSuccessAt: Date.now(),
      durationMs: newPages[key]?.fetchMeta?.durationMs || 0,
      status: newPages[key]?.fetchMeta?.status || 200,
      contentQuality: newPages[key].contentQuality || pageContentQuality(newPages[key].originalUrl, newPages[key].textContent),
    };
  }

  if (!snapshot.frontendPages) {
    const configuredKeys = new Set(CONFIG.monitorUrls.map(url => urlToKey(canonicalFrontendUrl(url))));
    const configuredSuccess = Object.keys(newPages).filter(key => configuredKeys.has(key)).length;
    const minSuccessRatio = Number(process.env.FOURMEME_FRONTEND_BASELINE_MIN_SUCCESS_RATIO || "0.8");
    const successRatio = CONFIG.monitorUrls.length ? configuredSuccess / CONFIG.monitorUrls.length : 1;
    if (successRatio < minSuccessRatio) {
      log(`[前端] 首次基线成功率不足：固定入口 ${configuredSuccess}/${CONFIG.monitorUrls.length}，暂不保存基线`);
      await saveSnapshot(snapshot);
      return;
    }
    snapshot.frontendPages = newPages;
    for (const page of Object.values(newPages)) {
      snapshot._frontendDiscoveredHistory[canonicalFrontendUrl(page.originalUrl)] = { firstSeenAt: Date.now(), baselineOnly: true };
    }
    await saveSnapshot(snapshot);
    const pageDetails = Object.values(newPages).map(p => {
      const label = urlLabel(p.originalUrl);
      const fileCount = (p.assetFiles || []).length;
      const dlCount = Object.keys(p.assetContents || {}).length;
      const textLen = (p.textContent || "").length;
      const hasNextData = p.nextDataHash ? "yes" : "no";
      const i18nCount = p.i18nStrings ? Object.keys(p.i18nStrings).length : 0;
      const routeCount = (p.routes || []).length;
      return `  ${label}: ${fileCount} 个文件（已下载 ${dlCount}），文案 ${textLen} 字，nextData: ${hasNextData}，i18n: ${i18nCount} 键，路由: ${routeCount} 个`;
    });
    log(`[前端] 首次记录：${Object.keys(newPages).length} 个页面\n${pageDetails.join("\n")}`);
    return;
  }

  const notifications = [];
  const routeDiscoveryNotifications = [];
  const globalI18nResourceGroups = new Map();
  let snapshotDirty = prunedBeforeRun || discoveryHistoryChanged;

  for (const page of pendingRoutePages) {
    const canonical = canonicalFrontendUrl(page.originalUrl);
    if (!canonical || getFrontendRouteDecision(canonical) !== "new") continue;
    const now = Date.now();
    snapshot._frontendPendingRoutes[canonical] = {
      url: canonical,
      status: "pending",
      token: frontendRouteActionToken(canonical),
      firstSeenAt: now,
      lastSeenAt: now,
      notifiedAt: now,
      updatedAt: now,
      title: page.nextData?.page || urlLabel(canonical),
      textPreview: frontendDisplaySnippet(page.textContent || "", 500),
      assetCount: (page.assetFiles || []).length,
      i18nCount: page.i18nStrings ? Object.keys(page.i18nStrings).length : 0,
      routeCount: (page.routes || []).length,
    };
    snapshot._frontendDiscoveredHistory[canonical] = {
      ...(snapshot._frontendDiscoveredHistory[canonical] || {}),
      firstSeenAt: snapshot._frontendDiscoveredHistory[canonical]?.firstSeenAt || now,
      lastSeenAt: now,
      pendingApproval: true,
    };
    routeDiscoveryNotifications.push(buildFrontendNewPageNotification(page));
    snapshotDirty = true;
  }

  if (routeDiscoveryNotifications.length > 0) {
    const dedupedRouteNotifications = groupActivityRouteNotifications(filterFrontendDedupe(routeDiscoveryNotifications, snapshot));
    frontendMetrics.notifications += dedupedRouteNotifications.length;
    await saveSnapshot(snapshot);
    for (const n of dedupedRouteNotifications) {
      n.title = normalizeFrontendNotificationTitle(n.title, n.url);
      appendHistory("frontend", n.title, n.content.slice(0, 300), n.content);
      await enqueueNotification({ title: n.title, content: n.compactContent ?? n.content, template: n.template, moduleContext: `Four.meme 前端新路由 ${n.title}`, url: n.url,
        cardOpts: n.compactContent ? { ...n.cardOpts, showDetailLink: false } : n.cardOpts });
    }
  }

  const failureNotifications = buildFrontendFailureNotifications(failedUrls, snapshot);
  if (failureNotifications.length > 0) {
    notifications.push(...failureNotifications);
    snapshotDirty = true;
  }

  const comparableRoutePages = Object.fromEntries(
    Object.entries(newPages).filter(([key]) => Boolean(oldPages[key])),
  );
  const globalRouteChange = reconcileGlobalFrontendRoutes(snapshot, oldPages, comparableRoutePages);
  if (globalRouteChange.stateChanged) snapshotDirty = true;
  const globalRouteNotification = buildGlobalFrontendRouteNotification(globalRouteChange);
  if (globalRouteNotification) notifications.push(globalRouteNotification);

  for (const [key, newData] of Object.entries(newPages)) {
    const oldData = oldPages[key];
    if (!oldData) {
      const label = urlLabel(newData.originalUrl);
      const fileCount = (newData.assetFiles || []).length;
      const routeCount = (newData.routes || []).length;
      log(`[前端] 新增监控页面 warm-up 基线：${label}（资源 ${fileCount} 个，路由/端点 ${routeCount} 个）`);
      snapshot._frontendDiscoveredHistory[canonicalFrontendUrl(newData.originalUrl)] = {
        firstSeenAt: Date.now(),
        lastSeenAt: Date.now(),
        baselineOnly: true,
      };
      snapshot._frontendWarmup[key] = { stableRuns: 1, firstSeenAt: Date.now() };
      snapshot._frontendGlobalRoutes = [...new Set([
        ...(snapshot._frontendGlobalRoutes || []),
        ...sanitizeRouteListForDiff(newData.routes || []),
      ])].sort();
      updatedPages[key] = newData;
      snapshotDirty = true;
      continue;
    }
    const canonicalPageUrl = canonicalFrontendUrl(newData.originalUrl);
    if (snapshot._frontendDiscoveredHistory[canonicalPageUrl]) {
      snapshot._frontendDiscoveredHistory[canonicalPageUrl].lastSeenAt = Date.now();
    }
    if (snapshot._frontendWarmup[key]) {
      const stableRuns = (snapshot._frontendWarmup[key].stableRuns || 0) + 1;
      if (stableRuns < readPositiveIntEnv("FOURMEME_FRONTEND_WARMUP_STABLE_RUNS", 1)) {
        snapshot._frontendWarmup[key] = { ...snapshot._frontendWarmup[key], stableRuns };
        updatedPages[key] = newData;
        snapshotDirty = true;
        continue;
      }
      delete snapshot._frontendWarmup[key];
      log(`[前端] ${urlLabel(newData.originalUrl)} warm-up 完成，后续变更将正常告警`);
    }

    const contentParts = [];
    const assetContentParts = [];
    const pageContentParts = [];
    let cachedAssetDiff = null; // 缓存资源 diff 结果，避免重复计算
    let assetSummary = null;
    let businessSignalDiff = null;
    let i18nChanges = null;
    let pageI18nChanges = null;
    let i18nChanged = false;

    // ── 1. 资源文件 diff（独立于下载成功与否）──
    // assetHash 监控文件列表；assetContentHash 补充监控创建页资源原地替换。
    const oldAssetContentHash = oldData.assetContentHash || frontendAssetContentsHash(oldData.assetContents);
    const newAssetContentHash = newData.assetContentHash || frontendAssetContentsHash(newData.assetContents);
    const assetListChanged = oldData.assetHash && newData.assetHash && oldData.assetHash !== newData.assetHash;
    const assetContentChanged = oldAssetContentHash && newAssetContentHash && oldAssetContentHash !== newAssetContentHash;
    if (assetListChanged || assetContentChanged) {
      const hasOldContents = oldData.assetContents && Object.keys(oldData.assetContents).length > 0;
      const hasNewContents = newData.assetContents && Object.keys(newData.assetContents).length > 0;

      if (hasOldContents && hasNewContents) {
        // 深度 diff：基于下载的资源内容
        cachedAssetDiff = diffFrontendAssets(oldData.assetContents, newData.assetContents);
        const hasAssetChange = cachedAssetDiff.matched.length > 0 || cachedAssetDiff.added.length > 0 || cachedAssetDiff.removed.length > 0;
        if (hasAssetChange) {
          assetSummary = analyzeFrontendAssetDiff(cachedAssetDiff, oldData.assetContents, newData.assetContents);
          const assetContent = formatFrontendAssetBrief(assetSummary);
          if (hasMeaningfulFrontendAssetChange(assetSummary) && assetContent) {
            contentParts.push(assetContent);
            assetContentParts.push(assetContent);
          } else {
            logFrontendInfoRateLimited(
              `asset-noise:${canonicalFrontendUrl(newData.originalUrl)}`,
              `[前端] ${urlLabel(newData.originalUrl)} 仅检测到构建产物/压缩变量噪音，更新快照但不推送`
            );
          }
        }
      } else {
        // 内容不完整时不推送文件列表 diff，避免 CDN/风控/短暂下载失败造成 chunk 噪声反复报警。
        const oldSet = new Set(oldData.assetFiles || []);
        const newSet = new Set(newData.assetFiles || []);
        const added = [...newSet].filter(f => !oldSet.has(f));
        const removed = [...oldSet].filter(f => !newSet.has(f));
        cachedAssetDiff = { matched: [], added, removed, unchanged: 0, renamed: 0 };
        log(`[前端] ${urlLabel(newData.originalUrl)} 资源内容下载不完整，已跳过文件列表变更推送（新增 ${added.length}，移除 ${removed.length}）`);
      }
    }

    // ── 1.5 创建页关键业务指纹 diff（税收按钮/费率开关/创建表单配置）──
    const isCreateTokenPage = isCreateTokenFrontendUrl(newData.originalUrl);
    if (isCreateTokenPage && (newData.createTokenSignals || oldData.createTokenSignals)) {
      businessSignalDiff = diffFrontendSignals(oldData.createTokenSignals, newData.createTokenSignals);
      const signalContent = formatFrontendSignalChanges(businessSignalDiff, "创建页重点文案/功能信号");
      if (signalContent) {
        contentParts.push(signalContent);
        pageContentParts.push(signalContent);
      }
    } else if (isCreateTokenPage && newData.createTokenSignalHash) {
      const signalContent = `**🔎 创建页重点文案/功能信号首次建立：** ${(newData.createTokenSignals || []).length} 项`;
      contentParts.push(signalContent);
      pageContentParts.push(signalContent);
    } else if (!isCreateTokenPage && oldData.createTokenSignals) {
      delete newData.createTokenSignals;
      delete newData.createTokenSignalHash;
      log(`[前端] ${urlLabel(newData.originalUrl)} 清理历史创建页业务指纹快照，不推送`);
    }

    // ── 2. i18n diff（优先展示，中文内容最具可读性）──
    if (oldData.i18nHash && newData.i18nHash && oldData.i18nHash !== newData.i18nHash) {
      i18nChanges = diffI18nStrings(oldData.i18nStrings, newData.i18nStrings);
      if (!shouldConfirmI18nRemoval(snapshot, key, i18nChanges, oldData.i18nStrings, newData.i18nStrings)) {
        const counts = i18nChangeTypeCounts(i18nChanges);
        logFrontendInfoRateLimited(
          `i18n-removal-jitter:${key}:${i18nChangeSignature(i18nChanges)}`,
          `[前端] ${urlLabel(newData.originalUrl)} 检测到疑似 i18n 资源集短暂缺 key（删除 ${counts.removed}），等待连续确认，暂不推送`
        );
        preserveOldI18nSnapshot(newData, oldData);
        i18nChanges = null;
      } else if (snapshot._frontendI18nPendingRemovals) {
        delete snapshot._frontendI18nPendingRemovals[key];
      }
    }

    if (i18nChanges?.length) {
      const { visible, resourceOnly } = partitionI18nChangesByPageVisibility(
        i18nChanges,
        oldData.textContent || "",
        newData.textContent || "",
      );
      pageI18nChanges = visible;
      addGlobalI18nResourceChange(globalI18nResourceGroups, newData, resourceOnly);
      const i18nFormatted = formatI18nChanges(visible);
      if (i18nFormatted) {
        contentParts.push(i18nFormatted);
        pageContentParts.push(i18nFormatted);
        i18nChanged = true;
      } else if (resourceOnly.length > 0) {
        logFrontendInfoRateLimited(
          `i18n-resource-only:${i18nChangeSignature(resourceOnly)}`,
          `[前端] 检测到 ${resourceOnly.length} 条 i18n 资源变更，未匹配到页面可见 DOM，改为全局汇总`
        );
      }
    } else if (!oldData.i18nHash && newData.i18nHash && newData.i18nStrings) {
      // 首次出现 i18n 数据
      const keyCount = Object.keys(newData.i18nStrings).length;
      const pageContent = `**📝 i18n 国际化字符串首次检测到：** ${keyCount} 条翻译`;
      contentParts.push(pageContent);
      pageContentParts.push(pageContent);
      i18nChanged = true;
    } else if (oldData.i18nHash && !newData.i18nHash) {
      const pageContent = "**📝 i18n 国际化字符串被移除**";
      contentParts.push(pageContent);
      pageContentParts.push(pageContent);
      i18nChanged = true;
    }

    // ── 3. 页面文案 diff（独立，不依赖资源下载）──
    let textDiff = null;
    const adoptingRankingText = newData.rankingTextVersion === 1 && !oldData.rankingTextVersion;
    if (!adoptingRankingText && newData.contentQuality !== "shell" && oldData.contentHash && newData.contentHash && oldData.contentHash !== newData.contentHash) {
      textDiff = diffTextContent(oldData.textContent, newData.textContent);
      if (textDiff) {
        if (textDiff.reordered) {
          const pageContent = "**📝 页面文案顺序调整（内容不变）**";
          contentParts.push(pageContent);
          pageContentParts.push(pageContent);
        } else if (textDiff.changes.length > 0) {
          const pageContent = formatFrontendTextChanges(textDiff.changes);
          contentParts.push(pageContent);
          pageContentParts.push(pageContent);
        }
      }
    }

    // ── 4. __NEXT_DATA__ diff（独立）──
    if (oldData.nextDataHash && newData.nextDataHash && oldData.nextDataHash !== newData.nextDataHash) {
      const nextDataChanges = diffNextData(oldData.nextData, newData.nextData);
      const nextDataFormatted = formatNextDataChanges(nextDataChanges);
      if (nextDataFormatted) {
        contentParts.push(nextDataFormatted);
        pageContentParts.push(nextDataFormatted);
      }
    } else if (oldData.nextDataHash && !newData.nextDataHash) {
      const pageContent = "**📋 __NEXT_DATA__ 被移除**";
      contentParts.push(pageContent);
      pageContentParts.push(pageContent);
    } else if (!oldData.nextDataHash && newData.nextDataHash) {
      const pageContent = "**📋 __NEXT_DATA__ 新出现**";
      contentParts.push(pageContent);
      pageContentParts.push(pageContent);
    }

    // ── 5. 路由/API 引用按全站集合统一比较 ──
    // 页面级快照仍保留完整引用，用于下一轮生成全站集合；不再逐页重复推送共享资源变化。
    newData.routes = sanitizeRouteListForDiff(newData.routes);

    // ── 汇总：只要有任何变更就推送 ──
    const label = urlLabel(newData.originalUrl);
    // Compare complete content hashes in this round. A shared build must not
    // block other pages on one serial confirmation sleep per changed URL.

    if (contentParts.length > 0) {
      log(`[前端] ${label} 变化！`);

      // 构建详细 diff 文件（复用已计算的 assetDiff）
      const fullDiff = buildFullDiffText(label, cachedAssetDiff, textDiff, null, businessSignalDiff, [], oldData.assetContents, newData.assetContents, newData.originalUrl, pageI18nChanges, { assetSummary });
      const signature = frontendSemanticChangeSignature({ assetSummary, businessSignalDiff, i18nChanges: pageI18nChanges, textDiff });
      const semanticSignature = md5(JSON.stringify([signature, pageContentParts, textDiff?.reordered && newData.contentHash]));
      const contentV2 = [
        `**页面：${label}**`,
        "",
        contentParts.join("\n\n"),
      ].join("\n");

      notifications.push({
        title: frontendNotificationTitle(label, { textDiff, i18nChanged }),
        content: contentV2,
        template: "orange",
        fullDiff,
        url: newData.originalUrl,
        pageLabel: label,
        pageKey: key,
        resource: resourceChange(assetSummary, oldData.assetContents, newData.assetContents, pageContentParts),
        assetSignature: semanticSignature,
        assetContent: assetContentParts.join("\n\n"),
        pageContent: pageContentParts.join("\n\n"),
      });
    }

    // 在所有 diff 完成后更新快照
    const evidence = renderEvidence(oldData, newData, Date.now());
    if (evidence) newData.renderEvidence = evidence;
    else if (oldData.renderEvidence?.at > Date.now() - 180000) newData.renderEvidence = oldData.renderEvidence;
    updatedPages[key] = newData;
    snapshotDirty = true;
  }
  if (Object.keys(newPages).length) snapshot.frontendPages = updatedPages;

  // Watch updates replace nested evidence arrays. Copy just the records,
  // keeping historical change payloads frozen and shared until publication.
  const watchDraft = { _globalI18nResourceWatch: { ...snapshot._globalI18nResourceWatch } };
  for (const group of globalI18nResourceGroups.values()) {
    const { item } = registerGlobalI18nResourceWatch(watchDraft, group);
    if (item) snapshotDirty = true;
    if (item && !item.resourceNotifiedAt) {
      item.resourceNotifiedAt = Date.now();
      notifications.push(buildGlobalI18nResourceNotification(item));
    }
  }

  const confirmationPages = { ...newPages };
  for (const [url, rendered] of Object.entries(snapshot._frontendRendered?.pages || {})) {
    if (!rendered.hash || rendered.lastError || Date.now() - rendered.lastSuccessAt > 60_000) continue;
    const key = urlToKey(url);
    confirmationPages[key] = { ...confirmationPages[key], originalUrl: url,
      textContent: (confirmationPages[key]?.textContent || '') + '\n' + rendered.signals.join('\n') };
  }
  for (const page of pendingRoutePages) {
    if (page?.originalUrl) confirmationPages[urlToKey(page.originalUrl)] = page;
  }
  // Only replace the index when a record changed. All existing records are
  // immutable, including string lists used by the evidence search.
  const previousIndex = snapshot._frontendStaticIndex;
  const indexDraft = { _frontendStaticIndex: { ...previousIndex, assets: { ...previousIndex?.assets },
    failedAssets: { ...previousIndex?.failedAssets } } };
  const staticIndexResult = await refreshFrontendStaticIndex(indexDraft, confirmationPages);
  if (staticIndexResult.changed) {
    snapshot._frontendStaticIndex = indexDraft._frontendStaticIndex;
    snapshotDirty = true;
  }
  let globalI18nConfirm = { notifications: [], changed: false };
  if (Date.now() - (snapshot._globalI18nConfirmAt || 0) >= 30_000) {
    for (const [key, item] of Object.entries(watchDraft._globalI18nResourceWatch)) {
      if (item && item.status !== 'reverted') watchDraft._globalI18nResourceWatch[key] = { ...item };
    }
    watchDraft._globalI18nWatchCursor = snapshot._globalI18nWatchCursor;
    watchDraft._frontendStaticIndex = snapshot._frontendStaticIndex;
    globalI18nConfirm = await confirmGlobalI18nResourceWatchesAsync(watchDraft, confirmationPages, { maxItems: 4 });
    snapshot._globalI18nWatchCursor = watchDraft._globalI18nWatchCursor;
  }
  if (globalI18nResourceGroups.size || globalI18nConfirm.changed) snapshot._globalI18nResourceWatch = watchDraft._globalI18nResourceWatch;
  if (globalI18nConfirm.changed) snapshot._globalI18nConfirmAt = Date.now();
  if (globalI18nConfirm.changed) snapshotDirty = true;
  if (globalI18nConfirm.notifications.length > 0) {
    notifications.push(...globalI18nConfirm.notifications);
  }

  if (notifications.length || Object.keys(snapshot._frontendResourceEvents || {}).length) {
    const { outgoing: dedupedNotifications, archived, notices } = collectFrontendNotices(notifications, snapshot, newPages);
    frontendMetrics.resourceSent += notices.length;
    frontendMetrics.resourceMerged += archived.length;
    frontendMetrics.resourceRollbacks += notices.filter(n => n.title.endsWith("回滚")).length;
    if (archived.length) {
      // Preserve every raw delta in the existing seven-day local archive.
      // Never append an unissued card to the notification history.
      saveDiffLocally("前端资源合并记录", archived.map(n => n.fullDiff).filter(Boolean).join("\n\n"));
      log("[前端资源] 合并 " + archived.length + " 项页面切换，保留原始差异");
    }
    frontendMetrics.notifications += dedupedNotifications.length;

    await saveSnapshot(snapshot);
    for (const n of dedupedNotifications) {
      n.title = normalizeFrontendNotificationTitle(n.title, n.url);
      const content = compactFrontendPageCard(n);
      appendHistory("frontend", n.title, n.content.slice(0, 300), n.content);
      const diffFilePath = n.fullDiff ? saveDiffLocally(n.title, n.fullDiff) : null;
      await enqueueNotification({ title: n.title, content, template: n.template, moduleContext: `Four.meme 前端变更 ${n.title}`, diffFilePath, url: n.url, cardOpts: n.cardOpts || {}, skipAi: n.skipAi });
    }
  } else if (snapshotDirty || failCountChanged) {
    await saveSnapshot(snapshot);
  }
}

async function runApiCheck({ fetchData = fetchApiData, now = Date.now, history = appendHistory } = {}) {
  const { structures: rawNewStruct, values: observedValues } = await fetchData();
  if (!snapshot) snapshot = {};
  const newValues = stabilizePublicConfigLength(snapshot, observedValues, now());
  const prunedApiKeys = pruneInactiveApiSnapshots(snapshot);
  if (prunedApiKeys.length > 0) {
    log(`[API] 已清理停用端点快照：${prunedApiKeys.join(", ")}`);
  }
  const { structures: sampledStruct, suppressed: suppressedEmptyArrayStructs } =
    stabilizeApiStructuresForEmptyArrays(snapshot.apiStructure || {}, rawNewStruct);
  const newStruct = stabilizeApiListTypes(snapshot.apiStructure || {}, sampledStruct);
  if (suppressedEmptyArrayStructs.length > 0) {
    const loggableEmptyArrayStructs = suppressedEmptyArrayStructs.filter(shouldLogApiEmptyArrayPreserve);
    const summary = loggableEmptyArrayStructs
      .map(item => `${item.endpoint}:${item.prefixes.join("/") || "array"}(${item.preserved})`)
      .join(", ");
    if (summary) log(`[API] 空数组样本保护：已保留上一轮数组项结构 ${summary}`);
  }
  if (!snapshot.apiStructure) {
    snapshot.apiStructure = newStruct;
    snapshot.apiValues = stableApiValuesSnapshot(newValues);
    await saveSnapshot(snapshot);
    const epDetails = Object.entries(newStruct).map(([key, fields]) =>
      `  ${key}: ${Object.keys(fields).length} 个字段，${Object.keys(snapshot.apiValues[key] || {}).length} 个稳定值`
    );
    log(`[API] 首次记录：${Object.keys(newStruct).length} 个端点\n${epDetails.join("\n")}`);
    return;
  }
  const notifications = [];

  // 除已核验的可选字段外，新增/删除字段即时检测；列表类型变化经过连续确认。
  const apiChanges = diffApiStructures(snapshot.apiStructure, newStruct);
  if (apiChanges.length > 0) {
    log(`[API] 检测到结构变化！`);
    notifications.push(formatApiChanges(apiChanges, newValues));
  }

  // 响应值变更检测
  const valueChanges = diffApiValues(snapshot.apiValues || {}, newValues);
  if (valueChanges.length > 0) {
    log(`[API] 检测到响应值变化！`);
    notifications.push(formatApiValueChanges(valueChanges));
  }

  // 仅保存稳定结构/稳定值，避免动态字段和高频列表导致快照每轮漂移。
  if (!snapshot.apiStructure) snapshot.apiStructure = {};
  if (!snapshot.apiValues) snapshot.apiValues = {};
  let apiSnapshotChanged = prunedApiKeys.length > 0;
  for (const [key, val] of Object.entries(newStruct)) {
    if (!jsonEqual(snapshot.apiStructure[key], val)) {
      snapshot.apiStructure[key] = val;
      apiSnapshotChanged = true;
    }
  }
  for (const [key, val] of Object.entries(newValues)) {
    const stableValues = stableApiValuesForSnapshot(key, val);
    if (stableValues !== null && !jsonEqual(snapshot.apiValues[key], stableValues)) {
      snapshot.apiValues[key] = stableValues;
      apiSnapshotChanged = true;
    }
  }

  if (notifications.length > 0) {
    const content = notifications.join("\n\n");
    await saveSnapshot(snapshot);
    history("api", "API 变更", content.slice(0, 300), content);
    await enqueueNotification({ title: "API 变更", content: formatApiCard(apiChanges, valueChanges, newValues), template: "purple",
      moduleContext: "Four.meme API 变更", url: CONFIG.apiBase, cardOpts: { showDetailLink: false } });
  } else if (apiSnapshotChanged) {
    await saveSnapshot(snapshot);
  }
}


async function runContractCheck({ buildTargets = buildContractTargets, fetchFingerprints = fetchContractFingerprintsForTargets,
  now = Date.now, history = appendHistory } = {}) {
  const selected = await buildTargets();
  const oldFp = snapshot?.contractFingerprints;
  const previous = snapshot?.contractObservations;
  const state = prepareContractObservations(previous, oldFp);
  const sampled = await fetchFingerprints(contractObservationTargets(selected, state));
  const result = reconcileContractObservations({ previous, oldFp, selected, sampled, now: now(), diff: diffContractFingerprints });
  const newFp = result.selectedFp;
  if (!snapshot) snapshot = {};
  snapshot.contractObservations = result.state;
  if (!oldFp) {
    snapshot.contractFingerprints = newFp;
    await saveSnapshot(snapshot);
    const labels = Object.entries(newFp).map(([label, data]) =>
      `  ${label} code=${data.codeHash.slice(0, 8)}${data.implAddress ? ` impl=${data.implAddress.slice(0, 10)}...` : ""}`
    );
    log(`[合约] 首次记录：${Object.keys(newFp).length} 个合约\n${labels.join("\n")}`);
    return;
  }
  const contractChanges = result.changes;
  if (contractChanges.length > 0) {
    log(`[合约] 检测到 ${contractChanges.length} 项变化！`);
    const content = formatContractChanges(contractChanges);
    snapshot.contractFingerprints = newFp;
    await saveSnapshot(snapshot);
    history("contract", `合约变更（${contractChanges.length}项）`, content.slice(0, 300), content);
    await enqueueNotification({ title: `合约变更（${contractChanges.length}项）`, content, template: "red", moduleContext: "Four.meme 智能合约变更",
      url: CONFIG.siteUrl, cardOpts: { showDetailLink: false } });
  } else {
    if (!jsonEqual(snapshot.contractFingerprints, newFp)) {
      snapshot.contractFingerprints = newFp;
      await saveSnapshot(snapshot);
    }
  }
}

async function runOnchainCheck() {
  const newParams = await fetchOnchainParams();
  if (!snapshot) snapshot = {};
  // 读取失败时不更新快照，保留上次正常数据
  if (newParams._fetchError) {
    log(`[链上] 读取失败：${newParams._fetchError}（保留旧快照）`);
    return;
  }
  if (!snapshot.onchainParams) {
    snapshot.onchainParams = newParams;
    await saveSnapshot(snapshot);
    log(`[链上] 首次记录：AgentIdentifier ${newParams.agentNftCount ?? 0} 个 NFT 合约`);
    return;
  }
  const paramChanges = diffOnchainParams(snapshot.onchainParams, newParams);
  if (paramChanges.length > 0) {
    log(`[链上] 检测到 ${paramChanges.length} 项参数变化！`);
    const content = formatOnchainChanges(paramChanges);
    snapshot.onchainParams = newParams;
    await saveSnapshot(snapshot);
    appendHistory("onchain", `链上参数变更（${paramChanges.length}项）`, content.slice(0, 300), content);
    await enqueueNotification({ title: `链上参数变更（${paramChanges.length}项）`, content, template: "yellow", moduleContext: "Four.meme 链上参数变更",
      url: CONFIG.siteUrl, cardOpts: { showDetailLink: false } });
  } else {
    if (!jsonEqual(snapshot.onchainParams, newParams)) {
      snapshot.onchainParams = newParams;
      await saveSnapshot(snapshot);
    }
  }
}

/* ══════════════════════════════════════════
   启动 & 信号处理
   ══════════════════════════════════════════ */

const githubTransport = createGithubTransport();
const githubApi = createGithubApi({
  token: CONFIG.githubToken,
  transport: githubTransport,
  onRequest: () => {
    const sample = moduleMetricContext.getStore();
    if (sample) sample.requestCount++;
  },
});
const githubMonitor = createGithubMonitor({
  store: monitorStore,
  api: githubApi,
  stopped: () => monitorStopping,
  wake: () => {
    if (!IS_TEST_MODE && !monitorStopping) void monitorStore.drain().catch(error => log(`[GitHub 推送] ${error.message}`));
  },
});

const fourmemeSafeConfig = readFourmemeSafeConfig();
const fourmemeSafeMonitor = createFourmemeSafeMonitor({
  ...fourmemeSafeConfig, store: monitorStore, rpcBatch: bscRpcBatch,
  readSharedPool: sharedSafePoolFromFile && !IS_TEST_MODE
    ? () => readFileSync(join(__dirname, '..', '.env'), 'utf8') : undefined,
  stopped: () => monitorStopping,
  onRequest: () => { const sample = moduleMetricContext.getStore(); if (sample) sample.requestCount++; },
  wake: () => { if (!IS_TEST_MODE && !monitorStopping) void monitorStore.drain().catch(error => log(`[Four.meme Safe 推送] ${error.message}`)); },
});

const fourmemeAddressConfig = readFourmemeAddressConfig();
const fourmemeAddressMonitor = createFourmemeAddressMonitor({
  ...fourmemeAddressConfig, receiptRecovery: true, store: monitorStore, rpcBatch: bscRpcBatch,
  verifyBoundary: height => bscRpcCall('eth_getBlockByNumber', [blockTag(height), false]),
  keeperTransferPrices: IS_TEST_MODE ? undefined : createKeeperTransferPrices(),
  mergeSafeExecutions: fourmemeSafeConfig.enabled && fourmemeSafeConfig.apiKeys.length > 0,
  rpcFactory: round => {
    const read = createAddressRoundRpc({ signal: round.signal, id: round.startedAt, batchSize: RPC_BATCH_SIZE,
      control: rpcControl, history: Boolean(round.history), receiptsMode: round.receiptsMode,
      blockPool: rpcPoolFor([{ method: 'eth_getBlockByNumber', params: ['latest', true] }]),
      pool: round.receiptsMode ? rpcPoolFor([{method:'eth_getBlockByNumber'}])
        : rpcPoolFor([{ method: 'eth_getLogs', params: [{}] }]), request: requestBscRpcPayload,
      makePool: urls => createRpcEndpointPool(urls, { isBackedOff: url => Boolean(currentBackoffState(getDomain(url))) || Boolean(rpcControl.cooldown(url)) }),
    });
    return calls => readLiveBlocks(calls, read, round.history);
  },
  stopped: () => monitorStopping,
  actorCovered: () => CONFIG.actorMonitor.enabled ? Object.keys(snapshot.chainActorMonitor?.realtime?.actors || {}).filter(a => snapshot.chainActorMonitor.realtime.actors[a]?.roles?.includes('creator')) : [],
  feed: () => ({ connected: actorBlockFeedState.connected, lastHeadAt: actorBlockFeedState.lastHeadAt, latestHeadBlock: Math.max(actorBlockFeedState.latestHeadBlock, actorBlockFeedState.httpHead || 0), mode: actorBlockFeedMode() }),
  wake: () => { if (!IS_TEST_MODE && !monitorStopping) void monitorStore.drain().catch(error => log(`[Four.meme 地址 推送] ${error.message}`)); },
});
const frontendRenderClient = createRenderClient();
const frontendRenderer = createFrontendRenderMonitor({
  store: monitorStore, client: frontendRenderClient, stopped: () => monitorStopping, log,
  evidenceFor: url => monitorStore.state.frontendPages?.[urlToKey(url)]?.renderEvidence,
  optionalUrls: PUBLIC_RENDER_URLS,
  wake: () => { if (!IS_TEST_MODE && !monitorStopping) void monitorStore.drain().catch(error => log(`[前端渲染 推送] ${error.message}`)); },
});
const routeDictionaries = new WeakMap();
// Only classify explicit foreign namespaces on known catalogue pages.
// Unrecognised keys, new builds and never-verified variants always get a DOM pass.
function renderRouteFingerprint(page, url) {
  const route = url.split('/').at(-1);
  if (!['ranking', 'contract'].includes(route) || !page?.i18nHash || !page.i18nStrings
      || page.i18nMissCount || !page.assetHash || !page.contentHash) return '';
  const strings = page.i18nStrings;
  const cached = routeDictionaries.get(strings) || {};
  if (!cached[route]) {
    const relevant = Object.keys(strings).filter(key => {
      if (/^agent[.]/i.test(key)) return false;
      return route !== 'ranking' || !/^common[.]ui_mechanism[.]\d+[.]/i.test(key);
    });
    cached[route] = md5(JSON.stringify(relevant.sort().map(key => [key, strings[key]])));
    if (Object.isFrozen(strings)) routeDictionaries.set(strings, cached);
  }
  return md5(JSON.stringify([page.assetHash, page.assetContentHash, page.contentHash, page.nextDataHash, cached[route]]));
}
const detailDictionaries = new WeakMap();
function renderStaticFingerprint(page, target = '', catalogue = {}) {
  if (!page) return '';
  const id = target.match(/\/(?:contract|token)\/(\d+|0x[a-f0-9]{40})$/i)?.[1];
  if (!id) return md5(JSON.stringify([page.assetContentHash, page.i18nHash, page.contentHash]));
  // Still audit every detail on builds. Catalogue text and global dictionary
  // changes stay on their source page; route only matching evidence to details.
  const strings = page.i18nStrings || {};
  let groups = detailDictionaries.get(strings);
  if (!groups) {
    groups = new Map();
    for (const key of Object.keys(strings).sort()) {
      const ids = key.match(/0x[a-f0-9]{40}|\d+/gi) || [];
      if (/(?:^|[._-])(?:token|trade|swap|buy|sell|chart|order|comment)/i.test(key)) ids.push('token');
      for (const part of new Set(ids)) {
        if (!groups.has(part)) groups.set(part, []);
        groups.get(part).push([key, strings[key]]);
      }
    }
    if (Object.isFrozen(strings)) detailDictionaries.set(strings, groups);
  }
  const labels = Object.keys(catalogue.signalUrls || {}).filter(label => catalogue.signalUrls[label] === target).sort();
  return md5(JSON.stringify([page.assetHash, page.assetContentHash, labels, groups.get(id),
    target.includes('/token/') ? groups.get('token') : null]));
}
const frontendRenderMonitor = createRenderScheduler({
  store: monitorStore, renderer: frontendRenderer, stopped: () => monitorStopping, log,
  optionalUrls: PUBLIC_RENDER_URLS,
  optionalFallbackUrls: PUBLIC_RENDER_URLS.filter(url => /\/(?:contract|campaign|announcement)$/.test(url)),
  wake: () => { if (!IS_TEST_MODE && !monitorStopping) void monitorStore.drain().catch(error => log(`[前端轻量 推送] ${error.message}`)); },
  overlapSettle: true,
  routeFingerprint: url => renderRouteFingerprint(monitorStore.state.frontendPages?.[urlToKey(url)], url),
  staticFingerprint: (url, target) => {
    const p = monitorStore.state.frontendPages?.[urlToKey(url)];
    return renderStaticFingerprint(p, target, monitorStore.state._frontendRendered?.pages?.[url]);
  },
});
const modules = [
  createModuleRunner("pool",     runPoolCheck,     CONFIG.intervals.pool),
  createModuleRunner("frontend", runFrontendCheck,  CONFIG.intervals.frontend),
  createModuleRunner("frontendRender", frontendRenderMonitor.poll, CONFIG.intervals.frontend, false),
  createModuleRunner("api",      runApiCheck,       CONFIG.intervals.api),
  createModuleRunner("openfourTemplates", runOpenFourTemplateCheck, CONFIG.intervals.openfourTemplates),
  createModuleRunner("github", githubMonitor.pollHeads, CONFIG.intervals.github, false),
  createModuleRunner("githubDiscovery", githubMonitor.discover, CONFIG.githubRepoListIntervalMs, false),
  createModuleRunner("contract", runContractCheck,  CONFIG.intervals.contract),
  createModuleRunner("onchain",  runOnchainCheck,   CONFIG.intervals.onchain),
  createModuleRunner("actor",    runActorCheck,     CONFIG.actorMonitor.wsEnabled ? CONFIG.actorMonitor.httpFallbackMs : CONFIG.intervals.actor, false),
];
modules.push(createModuleRunner("actorHistory", runActorHistoryCheck, 10_000, false));
const actorRunner = modules.find(m => m.name === "actor");
const openFourDiscoveryRunner = createModuleRunner("openfourDiscovery", () => CONFIG.openFourRegistryLogMonitor.enabled ? runOpenFourModuleDiscoveryCheck() : undefined, 30_000);
modules.push(openFourDiscoveryRunner);
modules.push(createModuleRunner("creatorDiscovery", runCreatorDiscoveryCheck, 30_000, false));
if (fourmemeSafeConfig.enabled) modules.push(createModuleRunner("safe", async () => {
  const completed = await fourmemeSafeMonitor.poll();
  if (!completed && fourmemeSafeMonitor.summary().lastError) throw Error(fourmemeSafeMonitor.summary().lastError);
  return completed;
}, fourmemeSafeConfig.intervalMs, false, { interval: fourmemeSafeMonitor.interval }));
const addressRunner = fourmemeAddressConfig.enabled ? createModuleRunner('addresses', fourmemeAddressMonitor.poll, 1000, false) : null;
if (addressRunner) modules.push(addressRunner,
  createModuleRunner('addressHistory', fourmemeAddressMonitor.backfill, 10_000, false));

function calculateNextModuleDueAt(nextDueAt, intervalMs, now = Date.now()) {
  let next = nextDueAt + intervalMs;
  if (next <= now) {
    const missedTicks = Math.floor((now - next) / intervalMs) + 1;
    next += missedTicks * intervalMs;
  }
  return next;
}

function buildFourmemeRestartCard() {
  const card = buildStartupCard("Four.meme", Object.fromEntries(modules.map(m => [m.name, m.firstRunStatus])), [
    `底池 ${buildPoolMap(snapshot?.poolConfig).size} 个｜页面 ${Object.keys(snapshot?.frontendPages || {}).length} 个｜合约 ${Object.keys(snapshot?.contractFingerprints || {}).length} 个`,
    `前端：${formatInterval(CONFIG.intervals.frontend)}｜API：${formatInterval(CONFIG.intervals.api)}`,
  ]);
  const [, progress, ...details] = card.content.split('\n');
  return { ...card, content: [
    cardStatus(card.template === 'green' ? 'healthy' : 'warning', `进程已启动 / ${progress}`),
    ...details,
  ].join('\n') };
}

async function startAllModules() {
  if (retiredGithubDetailsOnLoad) {
    await saveSnapshot();
    log("[GitHub] 已完成旧详情队列迁移");
  }
  log("Four.meme 全面监控 v2 启动中...");
  log("[AI] Four.meme 自动分析已关闭，仅推送原始监控结果和 diff");
  log("模块频率：");
  for (const m of modules) {
    log(`  ${m.name.padEnd(12)} ${(m.intervalMs / 1000).toFixed(0)}s`);
  }

  if (snapshot) {
    const poolCount = buildPoolMap(snapshot.poolConfig).size;
    const pageCount = Object.keys(snapshot.frontendPages || {}).length;
    log(`已加载历史快照（底池 ${poolCount} 个，前端 ${pageCount} 个页面），开始监控...`);
    printPoolList(snapshot.poolConfig);
  }

  startupNotifier = createStartupNotifier({
    render: () => buildFourmemeRestartCard(),
    send: (card, opts) => sendCard(card.title, card.content, card.template, opts),
    patch: (id, card) => patchCard(id, card.title, card.content, card.template),
    onError: error => log(`[启动通知] 发送／更新状态：${error.message}`),
  });
  void startupNotifier.refresh();
  outboxTimer = setInterval(() => {
    void monitorStore.drain().catch(err => log(`[待发送] 落盘失败：${err.message}`));
  }, 1_000);
  void monitorStore.drain().catch(err => log(err.message));
  if (actorRunner && (CONFIG.actorMonitor.enabled || fourmemeAddressConfig.enabled)) global.__actorBlockFeed = startActorBlockFeed(actorRunner);
  if (CONFIG.openFourRegistryLogMonitor.enabled) global.__openFourRegistryLogFeed = startOpenFourRegistryLogFeed();
  startModuleTimers();
  for (const [index, module] of modules.entries()) {
    void sleep(index * 100).then(() => module.run()).catch(err => log(err.message));
    void module.firstRun.then(() => startupNotifier.refresh());
  }

}

// Offset periodic work within each second. WSS wakes, startup scans,
// configured jitter and subsequent due times are independent of this phase.
function modulePhase(name, intervalMs, random = Math.random) {
  const slots = ['actor', 'addresses', 'pool', 'contract', 'github', 'onchain',
    'openfourTemplates', 'frontendRender', 'frontend', 'safe'];
  const slot = slots.indexOf(name);
  return slot < 0 ? random() * Math.min(intervalMs, 2000)
    : (slot + random() / 2) * Math.min(intervalMs, 1000) / slots.length;
}

function startModuleTimers() {
  // This timer does not depend on any scan Promise completing.
  global.__frontendHealthTimer = setInterval(() => {
    modules.find(m => m.name === 'frontend')?.checkHealth();
  }, 5_000);
  // 启动各模块独立定时器（递归 setTimeout 实现 per-tick 抖动）
  const moduleTimers = []; // 存储定时器 ID，供优雅退出时清理
  for (const m of modules) {
    const initialDelay = modulePhase(m.name, m.intervalMs);
    let nextDueAt = Date.now() + m.intervalMs + initialDelay;
    function upsertModuleTimer(timerId) {
      const idx = moduleTimers.findIndex(t => t.name === m.name);
      if (idx >= 0) moduleTimers[idx].timerId = timerId;
      else moduleTimers.push({ name: m.name, timerId });
    }
    function scheduleModule(delayMs = 0) {
      if (monitorStopping) return;
      const timerId = setTimeout(async () => {
        try {
          if (['frontend', 'contract', 'github'].includes(m.name)) void m.run().catch(err => log(`[${m.name}] 调度异常：${err.message}`));
          else await m.run();
        } finally {
          nextDueAt = calculateNextModuleDueAt(nextDueAt, m.intervalMs);
          const jitter = !m.name.startsWith("github") && CONFIG.jitterMs > 0 ? Math.random() * CONFIG.jitterMs : 0;
          scheduleModule(Math.max(0, nextDueAt - Date.now()) + jitter);
        }
      }, delayMs);
      upsertModuleTimer(timerId);
    }
    // 初始延迟的 timer 也要跟踪，防止退出时遗漏
    scheduleModule(m.intervalMs + initialDelay);
  }

  // 暴露给 gracefulShutdown 使用
  global.__moduleTimers = moduleTimers;

}

if (!IS_TEST_MODE) {
  // SIGUSR1 信号：立即触发所有模块执行一次
  process.on("SIGUSR1", () => {
    log("收到 SIGUSR1，触发全量检测...");
    (async () => {
      for (const m of modules) {
        try { await m.run(); } catch (err) { log(`[SIGUSR1] ${m.name} 异常：${err.message}`); }
      }
      // 检查是否有模块因防重入被跳过（run 内部 running=true 时直接 return）
      // 等待 2s 后重试一次被跳过的模块
      await new Promise(r => setTimeout(r, 2000));
      for (const m of modules) {
        try { await m.run(); } catch (err) { log(`[SIGUSR1] ${m.name} 重试仍异常：${err.message}`); }
      }
      log("SIGUSR1 全量检测完成");
    })();
  });

  startAllModules().catch(err => {
    log(`启动异常：${err.message}`);
    log(`[启动异常详情]\n${err?.stack || err}`);
    process.exit(1);
  });
}

async function gracefulShutdown(signal) {
  if (monitorStopping) return;
  monitorStopping = true;
  clearInterval(global.__frontendHealthTimer);
  frontendRenderMonitor.close();
  log(`收到 ${signal}，正在优雅退出...`);
  // 停止所有模块定时器，防止退出期间继续生产新通知
  if (global.__moduleTimers) {
    for (const t of global.__moduleTimers) {
      clearTimeout(t.timerId);
    }
    log(`已停止 ${global.__moduleTimers.length} 个模块定时器`);
  }
  if (global.__actorBlockFeed) {
    clearInterval(global.__actorBlockFeed.healthTimer);
    global.__actorBlockFeed.stop();
    log("已停止创建者 WebSocket 新区块订阅");
  }
  if (global.__openFourRegistryLogFeed) {
    clearInterval(global.__openFourRegistryLogFeed.healthTimer);
    global.__openFourRegistryLogFeed.stop();
    log("已停止 OpenFourRegistry WebSocket 日志订阅");
  }
  startupNotifier?.stop();
  if (outboxTimer) clearInterval(outboxTimer);
  await githubTransport.close();
  // 等待消息队列排空（最多等 30s）
  await waitQueueDrain(30_000);
  // 保存最终快照
  try {
    persistFrontendAssetFailureDiagnostics();
    await saveSnapshot(snapshot);
    await runtimeMetricsWriteQueue;
  } catch {}
  process.exit(0);
}
if (!IS_TEST_MODE) {
  process.on("SIGTERM", () => gracefulShutdown("SIGTERM"));
  process.on("SIGINT", () => gracefulShutdown("SIGINT"));
}

function setSnapshotForTests(value) {
  if (!IS_TEST_MODE) return snapshot;
  monitorStore.replace(migrateSnapshot(value || {}));
  return snapshot;
}

export const __testables = {
  runInMonitorRootContext,
  deliverNotification,
  CONFIG,
  diffPoolConfigs,
  runPoolCheck,
  runApiCheck,
  buildFourmemeRestartCard,
  createModuleRunner,
  enqueueNotification,
  saveSnapshot,
  encodeSnapshotField,
  findCreatorsInRange,
  loadSnapshot,
  cachedContractBatch,
  diffContractFingerprints,
  runContractCheck,
  validateActorBlocks,
  fetchWithTimeout,
  fetchOpenFourPresetIds,
  urlToKey,
  canonicalFrontendUrl,
  getFrontendMonitorUrls,
  isConfiguredFrontendUrl,
  isDiscoverableFrontendUrl,
  isSuppressedDiscoveredFrontendUrl,
  recordFailedDiscoveredFrontendUrls,
  mergeRouteDecisionMap,
  getFrontendRouteDecision,
  setSnapshotForTests,
  discoverFrontendUrlsFromPages,
  extractTextContent,
  extractPageFeatures,
  reuseMetrics,
  extractHrefRoutesFromHtml,
  extractNextData,
  stableJsonHash,
  extractI18nFromStreamingHtml,
  shouldLogI18nExtraction,
  extractRouteSignals,
  renderStaticFingerprint, renderRouteFingerprint,
  diffI18nStrings,
  partitionI18nChangesByPageVisibility,
  i18nChangeSignature,
  i18nChangeTypeCounts,
  normalizeGlobalI18nResourceGroup,
  globalI18nWatchKey,
  registerGlobalI18nResourceWatch,
  confirmGlobalI18nResourceWatches,
  confirmGlobalI18nResourceWatchesAsync,
  extractStaticAssetPathsFromText,
  mergeStaticAssetIndexFromPages,
  collectStaticAssetExpansionPaths,
  recordStaticAssetExpansionResults,
  detectGlobalI18nStaticEvidence,
  buildGlobalI18nResourceNotification,
  buildGlobalI18nResourceConfirmNotification,
  isGlobalI18nResourceEvidenceSufficient,
  shouldConfirmI18nRemoval,
  frontendNotificationDedupeKey,
  normalizeFrontendNotificationTitle,
  notificationUrlLine,
  compactFrontendPageCard,
  isTooLongForSingleCard,
  buildFrontendFailureNotifications,
  updateFrontendFetchHealth,
  buildFrontendNewPageNotification,
  formatPoolChanges,
  formatApiChanges,
  formatApiValueChanges,
  formatApiCard,
  formatFrontendSignalChanges,
  formatOpenFourTemplateChanges,
  openFourTemplateNoticeUrl,
  groupActivityRouteNotifications,
  diffOpenFourPresetIds,
  formatOpenFourPresetIdChanges,
  formatOpenFourNewModules,
  formatI18nChangesForFullDiff,
  formatI18nChanges,
  formatContractChanges,
  fetchContractFingerprintsForTargets,
  formatOnchainChanges,
  formatActorActions,
  classifyActorTx,
  ensureActorNotificationLedger,
  rememberActorNotifications,
  buildFullDiffText,
  analyzeFrontendAssetDiff, formatFrontendAssetBrief, frontendSemanticChangeSignature,
  diffTextContent, extractStrings, prioritizeFrontendStrings, diffFrontendAssets,
  hasMeaningfulFrontendDiffBody,
  saveDiffLocally,
  collectFrontendRouteUnion,
  reconcileGlobalFrontendRoutes,
  buildGlobalFrontendRouteNotification,
  mergeFrontendNotifications, filterFrontendDedupe, collectFrontendNotices,
  classifyFetchFailure,
  classifyAssetDownloadFailure,
  isTransientNetworkError,
  formatNetworkError,
  fetchSafe,
  createRpcEndpointPool,
  requestBscRpcPayload,
  bscRpcCall,
  bscRpcBatch,
  normalizeBscRpcBatchResults,
  fetchValidatedActorBlocks,
  createLiveBlockReader,
  rpcRequestPolicy,
  deferActorHistory,
  rpcLaneUrls,
  fetchStaticAssetSafe,
  nextUA,
  browserHeaders,
  staticAssetHeaders,
  downloadAssetContents,
  isAssetDownloadComplete,
  planFrontendAssetRefresh,
  summarizeAssetDownloadFailures,
  logFrontendAssetWarning,
  resetFrontendAssetWarningsForTests: () => frontendAssetWarningState.clear(),
  currentFrontendAssetRetry,
  recordFrontendAssetFailure,
  clearFrontendAssetFailure,
  resetFrontendAssetRetriesForTests: () => {
    frontendAssetRetryState.clear();
    frontendAssetDiagnosticsDirty = false;
  },
  shouldReuseFrontendAssetContents,
  compactFrontendAssetContents,
  hydrateFrontendAssetContents,
  createModuleMetricsState,
  recordModuleMetric,
  summarizeModuleMetrics,
  createHostLimiter,
  calculateNextModuleDueAt,
  modulePhase,
  fetchActorBlockActions,
  diffApiStructures,
  extractStructure,
  normalizeApiPayload,
  stabilizeApiListTypes,
  buildMergedFrontendAssetNotification,
  formatFrontendTextChanges,
};

if (!IS_TEST_MODE) {
  process.on("unhandledRejection", (err) => {
    log(`[未捕获异常] ${err?.message || err}`);
  });
}
