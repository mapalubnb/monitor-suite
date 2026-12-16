import { acknowledged } from './runtime-health.mjs';
import { formatBeijingTime, formatDisplayText } from "./display-format.cjs";
import { splitCardMarkdown, splitUnicodeText } from './card-markdown.mjs';
/**
 * 共享飞书 SDK 客户端 — 统一消息通道
 *
 * 使用 @larksuiteoapi/node-sdk 替代所有 Webhook 调用，
 * 通过 client.im.message.create() 统一发送消息到同一个群。
 *
 * 用法：
 *   import { sendCard, sendText, replyText, replyCard, patchCard,
 *            uploadFile, sendFile, replyFile,
 *            getClient, lark } from "../shared/feishu-client.mjs";
 */

import * as lark from "@larksuiteoapi/node-sdk";
import { createHash } from "node:crypto";
import { readFileSync, existsSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));

export function isAuthorizedSender(senderId, allowedSenders) {
  return typeof senderId === "string" && senderId.length > 0
    && allowedSenders.map(id => String(id).trim()).filter(Boolean).includes(senderId);
}

const ts = () => formatBeijingTime();
const log = (msg) => console.log(`[${ts()}] ${formatDisplayText(msg)}`);

/* ── .env 加载（多路径搜索，确保各种部署方式下都能正确加载）── */
const ENV_PATHS = [
  join(__dirname, "..", ".env"),           // 相对路径（跟随 __dirname 解析）
  "/root/monitor-suite/.env",             // 源码/部署目录
  "/opt/monitor-suite/.env",              // 兼容旧的 /opt 部署
];

for (const envPath of ENV_PATHS) {
  if (process.env.MONITOR_TEST_NO_ENV !== "1" && existsSync(envPath)) {
    try {
      for (const line of readFileSync(envPath, "utf-8").split("\n")) {
        const m = line.match(/^([A-Z_][A-Z0-9_]*)=(.*)$/);
        if (m) {
          // 始终从文件加载（覆盖可能错误的已有值）
          const val = m[2].replace(/^["']|["']$/g, "").trim();
          if (val) process.env[m[1]] = val;
        }
      }
      log(`[环境 ENV] 已加载：${envPath}`);
    } catch { /* ignore */ }
    break; // 找到第一个存在的 .env 就停止
  }
}

const APP_ID = process.env.FEISHU_APP_ID || "";
const APP_SECRET = process.env.FEISHU_APP_SECRET || "";
const CHAT_ID = process.env.FEISHU_CHAT_ID || "";

/* ══════════════════════════════════════════
   SDK Client 单例
   ══════════════════════════════════════════ */
let _client = null;

/* ── 手动 Token 管理（绕过 SDK 内部 tokenManager 的兼容性问题）── */
let _tenantToken = "";
let _tokenExpireAt = 0;

/**
 * 手动获取 tenant_access_token
 * 某些版本的 SDK 内部 token manager 存在兼容问题，
 * 此方法直接调用飞书 API 获取 token，确保稳定性。
 */
async function ensureTenantToken() {
  const now = Date.now();
  // token 有效期内直接复用（提前 5 分钟刷新）
  if (_tenantToken && now < _tokenExpireAt - 300_000) {
    return _tenantToken;
  }
  try {
    const res = await fetch("https://open.feishu.cn/open-apis/auth/v3/tenant_access_token/internal", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ app_id: APP_ID, app_secret: APP_SECRET }),
      signal: AbortSignal.timeout(10_000),
    });
    const json = await res.json();
    if (json.code === 0 && json.tenant_access_token) {
      _tenantToken = json.tenant_access_token;
      _tokenExpireAt = now + json.expire * 1000;
      log(`[飞书 SDK] token 已刷新（有效期 ${json.expire}s）`);
      return _tenantToken;
    }
    log(`[飞书 SDK] token 获取失败：code=${json.code} msg=${json.msg}`);
    return "";
  } catch (err) {
    log(`[飞书 SDK] token 获取网络异常：${err.message}`);
    return "";
  }
}

/**
 * 获取飞书 SDK Client 单例
 * @returns {lark.Client|null}
 */
export function getClient() {
  if (_client) return _client;
  if (!APP_ID || !APP_SECRET) {
    log("[飞书 SDK] 警告：FEISHU_APP_ID / FEISHU_APP_SECRET 未配置");
    return null;
  }
  _client = new lark.Client({
    appId: APP_ID,
    appSecret: APP_SECRET,
    appType: lark.AppType.SelfBuild,
    domain: lark.Domain.Feishu,
    disableTokenCache: true,  // 禁用 SDK 内部 token 缓存，使用我们自己的管理
    loggerLevel: lark.LoggerLevel.error,
  });
  log("[飞书 SDK] Client 已初始化（手动 token 管理模式）");
  return _client;
}

/**
 * 获取 SDK 调用时的 token 选项
 * 使用 lark.withTenantToken 将手动获取的 token 注入请求
 */
async function withToken() {
  const token = await ensureTenantToken();
  if (!token) throw new Error("无法获取 tenant_access_token，请检查飞书凭证");
  return lark.withTenantToken(token);
}

/**
 * 启动时主动验证飞书凭证
 */
async function verifyCredentials() {
  if (!APP_ID || !APP_SECRET) return;
  const token = await ensureTenantToken();
  if (token) {
    log(`[飞书 SDK] 凭证验证通过 ✓`);
  } else {
    log(`[飞书 SDK] ⚠ 凭证验证失败，请检查 FEISHU_APP_ID(${APP_ID.slice(0,8)}...) 和 FEISHU_APP_SECRET`);
  }
}

// 启动时异步验证（不阻塞模块加载）
verifyCredentials();

export { lark };

export function assertFeishuResponse(res, action = "飞书请求") {
  if (res?.code !== 0) {
    throw new Error(`${action}失败：code=${res?.code ?? "未知"}: ${res?.msg || res?.message || "未知错误"}`);
  }
  return res;
}

/* ══════════════════════════════════════════
   卡片 JSON 构建
   ══════════════════════════════════════════ */
function normalizeCardOptions(diffFilePathOrOpts) {
  if (diffFilePathOrOpts && typeof diffFilePathOrOpts === "object" && !Array.isArray(diffFilePathOrOpts)) {
    return diffFilePathOrOpts;
  }
  return { diffFilePath: diffFilePathOrOpts };
}

function buildDiffButton(opts = {}) {
  if (!opts.diffFilePath) return null;
  return {
    tag: "button",
    element_id: "download_diff",
    text: { tag: "plain_text", content: opts.diffButtonText || "下载完整 DIFF" },
    type: "default",
    size: "small",
    width: "default",
    behaviors: [{
      type: "callback",
      value: { action: "download_diff", file: opts.diffFilePath },
    }],
  };
}

function sectionHeading(content, elementId, { minor = false } = {}) {
  return {
    tag: "div",
    element_id: elementId,
    margin: minor ? "4px 0 2px 0" : "8px 0 4px 0",
    text: {
      tag: "lark_md",
      content,
      text_size: minor ? "normal" : "heading",
      text_align: "left",
    },
  };
}

function markdownBlock(content, elementId, margin = "0") {
  return {
    tag: "markdown",
    element_id: elementId,
    content: String(content || "").trim() || "-",
    text_align: "left",
    text_size: "normal",
    margin,
  };
}

function normalizeMentionId(value) {
  const id = String(value || "").trim();
  return /^ou_[A-Za-z0-9_-]{1,125}$/.test(id) ? id : "";
}

function parseNumberedTableRow(line) {
  if (!/^\d{2}[　\s]/.test(line) || !line.includes("｜")) return null;
  // Delimiters inside links/code are content, not table columns.
  if (/\[[^\]]*｜[^\]]*\]\([^)]+\)|`[^`]*｜[^`]*`/.test(line)) return null;
  const parts = line.split("｜").map(part => part.trim()).filter(Boolean);
  if (parts.length < 2) return null;
  const values = Object.create(null);
  values.项目 = parts.shift();
  for (let index = 0; index < parts.length; index++) {
    const part = parts[index];
    const match = part.match(/^([^：:\s]{1,16})[：:\s]+([\s\S]+)$/);
    const label = match?.[1] || `信息${index + 1}`;
    if (Object.hasOwn(values, label)) return null;
    values[label] = match?.[2] || part;
  }
  return values;
}

function tableTextLength(value) {
  const text = String(value ?? "")
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .replace(/<[^>]+>/g, "")
    .replace(/[*_`~]/g, "")
    .trim();
  let length = 0;
  for (const char of text) length += /[\u2e80-\u9fff\uff00-\uffef]/u.test(char) ? 2 : 1;
  return length;
}

function tableColumnWidth(label, rows) {
  const longest = Math.max(tableTextLength(label), ...rows.map(row => tableTextLength(row[label] ?? "-")));
  const preferred = Math.round(longest * 7 + 24);
  const limits = /地址|URL|链接|页面/i.test(label)
    ? [180, 360]
    : /状态|符号|ID|数量/i.test(label)
      ? [80, 140]
      : label === "项目"
        ? [90, 240]
        : [80, 260];
  return `${Math.min(limits[1], Math.max(limits[0], preferred))}px`;
}

function buildTable(lines, elementId) {
  const rows = lines.map(parseNumberedTableRow);
  if (rows.some(row => !row)) return null;
  const labels = [...new Set(rows.flatMap(row => Object.keys(row)))];
  if (labels.length > 50) return null;
  const columns = labels.map((label, index) => ({
    name: `col_${index + 1}`,
    display_name: label,
    data_type: "markdown",
    horizontal_align: "left",
    vertical_align: "top",
    width: tableColumnWidth(label, rows),
  }));
  return {
    tag: "table",
    element_id: elementId,
    margin: "2px 0 8px 0",
    page_size: Math.min(10, Math.max(1, rows.length)),
    row_height: "auto",
    row_max_height: "999px",
    freeze_first_column: true,
    header_style: {
      text_align: "left",
      text_size: "normal",
      background_style: "grey",
      text_color: "default",
      bold: true,
      lines: 2,
    },
    columns,
    rows: rows.map(row => Object.fromEntries(labels.map((label, index) => [`col_${index + 1}`, row[label] ?? "-"]))),
  };
}

function parseSimpleMetric(line) {
  const match = line.match(/^([^：\n]{1,24})：([\s\S]+)$/);
  if (!match) return null;
  return { label: match[1].trim(), value: match[2].trim() };
}

function buildMetricRows(lines, idPrefix) {
  const metrics = lines.map(parseSimpleMetric);
  if (metrics.some(metric => !metric) || metrics.length < 2 || metrics.length > 8) return null;
  // Long errors, links and descriptions need the full card width.
  if (metrics.some(metric => tableTextLength(metric.value) > 72)) return null;
  const elements = [];
  for (let index = 0; index < metrics.length; index += 2) {
    const pair = metrics.slice(index, index + 2);
    elements.push({
      tag: "column_set",
      element_id: `${idPrefix}_${index / 2 + 1}`,
      flex_mode: "bisect",
      horizontal_spacing: "medium",
      margin: "2px 0",
      columns: pair.map((metric, columnIndex) => ({
        tag: "column",
        element_id: `${idPrefix}_${index / 2 + 1}_${columnIndex + 1}`,
        width: "weighted",
        weight: 1,
        background_style: "grey",
        padding: "8px 10px 8px 10px",
        vertical_spacing: "2px",
        elements: [{
          tag: "markdown",
          content: `${metric.label}\n${metric.value}`,
          text_size: "normal",
        }],
      })),
    });
  }
  return elements;
}

function formatCardDisplay(value) {
  if (Array.isArray(value)) return value.map(formatCardDisplay);
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(Object.entries(value).map(([key, child]) => [key,
    typeof child === "string" && (key === "content" || key === "display_name" || /^col_\d+$/.test(key))
      ? formatDisplayText(child) : formatCardDisplay(child)]));
}

export function buildCardBodyElements(content, opts = {}) {
  const lines = String(content || "").trim().split("\n");
  const contentHasTimestamp = lines.some(line => /^更新时间：/.test(line.trim()));
  const elements = [];
  let markdownLines = [];
  let elementIndex = 0;
  let tableCount = 0;
  let currentHeading = "";
  let codeFence = null;
  let codeLines = [];
  const nextId = (prefix) => `${prefix}_${++elementIndex}`;
  const mentionId = normalizeMentionId(opts.mentionOpenId);
  if (mentionId) elements.push(markdownBlock(`<at id=${mentionId}></at>`, nextId("mention"), "0 0 4px 0"));
  const divider = () => {
    if (elements.length && elements.at(-1).tag !== "hr") {
      elements.push({ tag: "hr", element_id: nextId("divider"), margin: "6px 0" });
    }
  };
  const flushMarkdown = () => {
    while (markdownLines.length > 0 && !markdownLines[0].trim()) markdownLines.shift();
    while (markdownLines.length > 0 && !markdownLines.at(-1).trim()) markdownLines.pop();
    if (markdownLines.length === 0) return;

    const compactLines = markdownLines.filter(line => line.trim());
    const metricElements = /^(?:0[12]｜|运行状态|总览)/.test(currentHeading)
      ? buildMetricRows(compactLines, nextId("metrics"))
      : null;
    if (metricElements) {
      elements.push(...metricElements);
      markdownLines = [];
      return;
    }

    let plain = [];
    const flushPlain = () => {
      if (plain.some(line => line.trim())) {
        elements.push(markdownBlock(plain.join("\n"), nextId("text"), "2px 0 4px 0"));
      }
      plain = [];
    };
    for (let index = 0; index < markdownLines.length;) {
      const tableLines = [];
      while (index < markdownLines.length && parseNumberedTableRow(markdownLines[index])) {
        tableLines.push(markdownLines[index]);
        index++;
      }
      if (tableLines.length >= 1 && tableCount < 5) {
        flushPlain();
        const table = buildTable(tableLines, nextId("table"));
        if (table) {
          elements.push(table);
          tableCount++;
        } else plain.push(...tableLines);
      } else if (tableLines.length > 0) {
        plain.push(...tableLines);
      } else {
        // Keep paragraphs in the same Markdown block: a font/span may cross
        // an empty line, and splitting it would change the original styling.
        plain.push(markdownLines[index]);
        index++;
      }
    }
    flushPlain();
    markdownLines = [];
  };

  for (const line of lines) {
    const fence = line.match(/^\s{0,3}(`{3,}|~{3,})(.*)$/);
    if (codeFence) {
      codeLines.push(line);
      if (fence && fence[1][0] === codeFence.char && fence[1].length >= codeFence.length && !fence[2].trim()) {
        elements.push(markdownBlock(codeLines.join("\n"), nextId("code"), "4px 0"));
        codeFence = null;
        codeLines = [];
      }
      continue;
    }
    if (fence) {
      flushMarkdown();
      codeFence = { char: fence[1][0], length: fence[1].length };
      codeLines = [line];
      continue;
    }
    if (line.trim() === "---") {
      flushMarkdown();
      divider();
      continue;
    }
    const heading = line.match(/^\*\*([^*\n]+)\*\*$/) || line.match(/^#{1,3}\s+(.+?)\s*$/) || line.match(/^(\d{2}｜.+)$/);
    if (heading) {
      flushMarkdown();
      currentHeading = heading[1].trim();
      const minor = /[：:]$/.test(currentHeading) || /^###\s/.test(line);
      if (!minor && elements.some(element => element.element_id?.startsWith("section_"))) divider();
      elements.push(sectionHeading(currentHeading, nextId("section"), { minor }));
    } else if (/^(?:更新时间|最后检测|快照更新|本次进程启动)：/.test(line)) {
      flushMarkdown();
      elements.push({ tag: "div", element_id: nextId("timestamp"), margin: "2px 0",
        text: { tag: "plain_text", content: line, text_size: "notation", text_color: "grey" } });
    } else {
      markdownLines.push(line);
    }
  }
  if (codeLines.length) elements.push(markdownBlock(codeLines.join("\n"), nextId("code"), "4px 0"));
  flushMarkdown();

  const diffButton = buildDiffButton(opts);
  if (diffButton) {
    elements.push({ tag: "hr", element_id: nextId("divider"), margin: "6px 0" });
    elements.push(diffButton);
  }
  const showTimestamp = !contentHasTimestamp && opts.showUpdatedAt !== false;
  if (opts.footerText || showTimestamp) {
    elements.push({ tag: "hr", element_id: nextId("divider"), margin: "6px 0 2px 0" });
    elements.push({
      tag: "div",
      element_id: nextId("footer"),
      text: {
        tag: "plain_text",
        content: [opts.footerText, showTimestamp ? `更新时间：${ts()}` : ""].filter(Boolean).join("｜"),
        text_size: "notation",
        text_color: "grey",
        text_align: "left",
      },
    });
  }
  return formatCardDisplay(elements);
}

export function buildCardJson(title, content, template, diffFilePathOrOpts) {
  const opts = normalizeCardOptions(diffFilePathOrOpts);
  return JSON.stringify({
    schema: "2.0",
    config: {
      update_multi: true,
      width_mode: "default",
      enable_forward: true,
      summary: { content: formatDisplayText(title || "监控通知") },
    },
    header: {
      title: { tag: "plain_text", content: formatDisplayText(title) },
      template,
      padding: "12px 16px 12px 16px",
    },
    body: {
      direction: "vertical",
      padding: "12px 16px 12px 16px",
      vertical_spacing: "small",
      elements: buildCardBodyElements(content, opts),
    },
  });
}

const FEISHU_TEXT_CHUNK_LIMIT = normalizeChunkLimit(process.env.FEISHU_TEXT_CHUNK_LIMIT, 3500);
const FEISHU_CARD_CHUNK_LIMIT = normalizeChunkLimit(process.env.FEISHU_CARD_CHUNK_LIMIT, 3500);

function normalizeChunkLimit(value, fallback) {
  const n = Number(value);
  return Number.isFinite(n) && n >= 500 ? Math.floor(n) : fallback;
}

// Official limits: 200 tagged elements and a 30 KB serialized request body.
// Reserve room for transport identifiers and timestamps before sending anything.
export function cardCapacity(cardJson, envelope = {}) {
  const card = JSON.parse(cardJson);
  const count = value => !value || typeof value !== 'object' ? 0
    : (typeof value.tag === 'string' ? 1 : 0) + Object.values(value).reduce((sum, child) => sum + count(child), 0);
  return { elements: count(card), bytes: Buffer.byteLength(JSON.stringify({ ...envelope, content: cardJson }), 'utf8') };
}

function assertCardCapacity(cardJson, envelope = {}) {
  const capacity = cardCapacity(cardJson, envelope);
  if (capacity.elements > 200 || capacity.bytes > 30_000) {
    throw new Error(`飞书卡片超过容量：${capacity.elements} 个元素，${capacity.bytes} 字节`);
  }
}

export function planCardParts(title, content, template = 'red', opts = {}) {
  const chunks = splitCardMarkdown(content, FEISHU_CARD_CHUNK_LIMIT - 40, fragment => {
    const capacity = cardCapacity(buildCardJson(`${title} (999999/999999)`, fragment, template, opts));
    return capacity.elements <= 190 && capacity.bytes <= 28_000;
  });
  return chunks.map((fragment, index) => ({ title: partTitle(title, index + 1, chunks.length), content: fragment }));
}

export function isMultiPartCard(content, title = '监控通知', template = 'red', opts = {}) {
  try { return planCardParts(title, content, template, opts).length > 1; }
  catch { return true; }
}

export function splitMessageContent(value, limit) {
  return splitUnicodeText(value, limit);
}

function splitLegacyMessageContent(value, limit) {
  const text = String(value ?? "");
  if (text.length <= limit) return [text];

  const chunks = [];
  let current = "";
  const pushCurrent = () => {
    if (current !== "") chunks.push(current);
    current = "";
  };
  const appendPiece = (piece, separator = "") => {
    const next = current ? `${current}${separator}${piece}` : piece;
    if (next.length <= limit) {
      current = next;
      return;
    }
    pushCurrent();
    if (piece.length <= limit) {
      current = piece;
      return;
    }
    let rest = piece;
    while (rest.length > limit) {
      let splitAt = Math.max(
        rest.lastIndexOf(" ", limit),
        rest.lastIndexOf("，", limit),
        rest.lastIndexOf("。", limit),
        rest.lastIndexOf("；", limit),
        rest.lastIndexOf("、", limit),
      );
      if (splitAt < Math.floor(limit * 0.6)) splitAt = limit;
      else splitAt += 1;
      chunks.push(rest.slice(0, splitAt));
      rest = rest.slice(splitAt);
    }
    current = rest;
  };

  const paragraphs = text.split(/(\n{2,})/);
  for (const paragraph of paragraphs) {
    if (!paragraph) continue;
    if (/^\n{2,}$/.test(paragraph)) {
      appendPiece(paragraph);
      continue;
    }
    if (paragraph.length <= limit) {
      appendPiece(paragraph);
      continue;
    }
    const lines = paragraph.split(/(\n)/);
    for (const line of lines) {
      if (line === "") continue;
      appendPiece(line);
    }
  }
  pushCurrent();
  if (chunks.length === 0) chunks.push("");
  const merged = [];
  let pendingWhitespace = "";
  for (const chunk of chunks) {
    if (/^\s+$/.test(chunk)) {
      pendingWhitespace += chunk;
      continue;
    }
    if (pendingWhitespace) {
      if (merged.length > 0 && merged[merged.length - 1].length + pendingWhitespace.length <= limit) {
        merged[merged.length - 1] += pendingWhitespace;
      } else {
        const available = Math.max(0, limit - pendingWhitespace.length);
        merged.push(pendingWhitespace + chunk.slice(0, available));
        if (chunk.length > available) merged.push(chunk.slice(available));
        pendingWhitespace = "";
        continue;
      }
      pendingWhitespace = "";
    }
    merged.push(chunk);
  }
  if (pendingWhitespace) {
    if (merged.length > 0) merged[merged.length - 1] += pendingWhitespace;
    else merged.push(pendingWhitespace);
  }
  return merged;
}

export function balanceCardFontTags(chunks) {
  let activeTag = "";
  return chunks.map(chunk => {
    let content = activeTag ? `${activeTag}${chunk}` : chunk;
    const tokens = chunk.match(/<font\b[^>]*>|<\/font>/gi) || [];
    for (const token of tokens) {
      if (/^<\/font/i.test(token)) activeTag = "";
      else activeTag = token;
    }
    if (activeTag) content += "</font>";
    return content;
  });
}

function partTitle(title, index, total) {
  return total > 1 ? `${title} (${index}/${total})` : title;
}

function partText(text, index, total) {
  return total > 1 ? `(${index}/${total})\n${text}` : text;
}

async function pauseBetweenChunks(index, total) {
  if (total > 1 && index < total) {
    await new Promise(resolve => setTimeout(resolve, 260));
  }
}

/* ══════════════════════════════════════════
   消息发送 API
   ══════════════════════════════════════════ */

/**
 * 发送卡片消息到群聊，返回 message_id
 *
 * @param {string} title - 卡片标题
 * @param {string} content - 卡片 markdown 内容
 * @param {string} [template="red"] - 卡片颜色
 * @param {Object} [opts] - 选项
 * @param {string} [opts.chatId] - 目标群聊 ID（默认 FEISHU_CHAT_ID）
 * @param {string} [opts.diffFilePath] - Diff 文件路径（卡片内嵌下载按钮）
 * @returns {Promise<string>} message_id
 */
export async function sendCard(title, content, template = "red", opts = {}, transport = {}) {
  const assertFresh = () => {
    if (opts.expiresAt && Date.now() >= opts.expiresAt) throw new Error("启动通知已过期，取消发送");
  };
  assertFresh();
  const client = transport.client || getClient();
  if (!client) throw new Error("飞书 SDK 未初始化");
  const targetChatId = opts.chatId || CHAT_ID;
  if (!targetChatId) throw new Error("FEISHU_CHAT_ID 未配置");

  const sentParts = opts.sentParts || (opts.sentParts = []);
  // Persist the exact plan before the first send, so restarts/retries never move
  // content between message IDs. Older partially sent outboxes retain old cuts.
  if (!opts.cardParts?.length) {
    opts.cardParts = sentParts.length
      ? balanceCardFontTags(splitLegacyMessageContent(content, FEISHU_CARD_CHUNK_LIMIT - 40))
        .map((fragment, index, all) => ({ title: partTitle(title, index + 1, all.length), content: fragment }))
      : planCardParts(title, content, template, opts);
  }
  const parts = opts.cardParts;
  if (sentParts.length > parts.length) throw new Error('飞书卡片分片记录不一致，停止发送以避免漏发');
  const cards = parts.map((part, index) => buildCardJson(part.title, part.content, template,
    index === 0 ? opts : { ...opts, mentionOpenId: '' }));
  cards.forEach(card => assertCardCapacity(card, { receive_id: targetChatId, msg_type: 'interactive', uuid: '0'.repeat(40) }));
  if (opts.onPlan) await opts.onPlan(parts);
  const tokenOpt = await (transport.withToken || withToken)();
  let firstMessageId = sentParts[0] || "";
  for (let i = 0; i < parts.length; i++) {
    assertFresh();
    if (sentParts[i]) continue;
    const cardJson = cards[i];
    const res = await client.im.message.create({
      params: { receive_id_type: "chat_id" },
      data: {
        receive_id: targetChatId,
        content: cardJson,
        msg_type: "interactive",
        ...(opts.deliveryId ? { uuid: createHash("sha256").update(`${opts.deliveryId}:${i}`).digest("hex").slice(0, 40) } : {}),
      },
    }, tokenOpt);
    if (res.code !== 0) throw new Error(`code=${res.code}: ${res.msg}`);
    const messageId = res.data?.message_id;
    if (!messageId) throw new Error("飞书发送成功响应缺少 message_id");
    acknowledged();
    sentParts[i] = messageId;
    if (opts.onPartSent) await opts.onPartSent(sentParts);
    if (!firstMessageId) firstMessageId = messageId;
    log(`[飞书 SDK] 卡片已发送${parts.length > 1 ? ` (${i + 1}/${parts.length})` : ""} → ${messageId}`);
    await (transport.pause || pauseBetweenChunks)(i + 1, parts.length);
  }
  return firstMessageId;
}

/**
 * 发送文本消息到群聊
 */
export async function sendText(text, opts = {}) {
  const client = getClient();
  if (!client) throw new Error("飞书 SDK 未初始化");
  const targetChatId = opts.chatId || CHAT_ID;
  if (!targetChatId) throw new Error("FEISHU_CHAT_ID 未配置");

  const chunks = splitUnicodeText(formatDisplayText(text), FEISHU_TEXT_CHUNK_LIMIT);
  const tokenOpt = await withToken();
  let firstMessageId = "";
  for (let i = 0; i < chunks.length; i++) {
    const res = await client.im.message.create({
      params: { receive_id_type: "chat_id" },
      data: {
        receive_id: targetChatId,
        content: JSON.stringify({ text: partText(chunks[i], i + 1, chunks.length) }),
        msg_type: "text",
      },
    }, tokenOpt);
    if (res.code !== 0) throw new Error(`code=${res.code}: ${res.msg}`);
    if (!firstMessageId) firstMessageId = res.data?.message_id;
    await pauseBetweenChunks(i + 1, chunks.length);
  }
  return firstMessageId;
}

/**
 * 回复文本消息
 */
export async function replyText(messageId, text) {
  const client = getClient();
  if (!client) throw new Error("飞书 SDK 未初始化");
  const chunks = splitUnicodeText(formatDisplayText(text), FEISHU_TEXT_CHUNK_LIMIT);
  const tokenOpt = await withToken();
  let firstRes = null;
  for (let i = 0; i < chunks.length; i++) {
    const res = await client.im.message.reply({
      path: { message_id: messageId },
      data: {
        content: JSON.stringify({ text: partText(chunks[i], i + 1, chunks.length) }),
        msg_type: "text",
      },
    }, tokenOpt);
    if (!firstRes) firstRes = res;
    assertFeishuResponse(res, "回复文本");
    await pauseBetweenChunks(i + 1, chunks.length);
  }
  return firstRes;
}

/**
 * 回复卡片消息
 */
export async function replyCard(messageId, title, content, color = "blue") {
  const client = getClient();
  if (!client) throw new Error("飞书 SDK 未初始化");
  const parts = planCardParts(title, content, color);
  const cards = parts.map(part => buildCardJson(part.title, part.content, color));
  cards.forEach(card => assertCardCapacity(card, { msg_type: 'interactive' }));
  const tokenOpt = await withToken();
  let firstRes = null;
  for (let i = 0; i < parts.length; i++) {
    const card = cards[i];
    const res = await client.im.message.reply({
      path: { message_id: messageId },
      data: {
        content: card,
        msg_type: "interactive",
      },
    }, tokenOpt);
    if (!firstRes) firstRes = res;
    assertFeishuResponse(res, "回复卡片");
    await pauseBetweenChunks(i + 1, parts.length);
  }
  return firstRes;
}

/**
 * 编辑已发送的卡片消息（用于补充 AI 摘要）
 */
export async function patchCard(messageId, title, content, template = "red", opts = {}) {
  const cardJson = buildCardJson(title, content, template, opts);
  assertCardCapacity(cardJson);
  const client = getClient();
  if (!client) throw new Error("飞书 SDK 未初始化");
  const tokenOpt = await withToken();
  const res = await client.im.message.patch({
    path: { message_id: messageId },
    data: {
      content: cardJson,
    },
  }, tokenOpt);
  if (res.code !== 0) throw new Error(`code=${res.code}: ${res.msg}`);
}

/**
 * 上传文件到飞书，返回 file_key
 */
export async function uploadFile(fileName, content) {
  const client = getClient();
  if (!client) throw new Error("飞书 SDK 未初始化");
  const buf = typeof content === "string" ? Buffer.from(content, "utf-8") : content;
  // 飞书 SDK 要求 file 字段为 ReadableStream，不能直接传 Buffer
  const { Readable } = await import("node:stream");
  const stream = Readable.from(buf);
  const tokenOpt = await withToken();
  const res = await client.im.file.create({
    data: {
      file_type: "stream",
      file_name: fileName,
      file: stream,
    },
  }, tokenOpt);
  // 飞书 SDK im.file.create 返回结构不统一：
  // 成功时可能直接返回 { file_key: "..." } 或 { code: 0, data: { file_key: "..." } }
  const fileKey = res.file_key || res.data?.file_key;
  if (fileKey) return fileKey;
  // 有明确错误码的情况
  if (res.code !== undefined && res.code !== 0) {
    const errMsg = res.msg || res.message || JSON.stringify(res).slice(0, 200);
    throw new Error(`文件上传失败 code=${res.code}: ${errMsg}`);
  }
  // 兜底：无 file_key 也无错误码
  log(`[飞书 SDK] 文件上传响应异常：${JSON.stringify(res).slice(0, 300)}`);
  throw new Error("文件上传失败：响应中无 file_key");
}

/**
 * 发送文件消息到群聊
 */
export async function sendFile(fileKey, opts = {}) {
  const client = getClient();
  if (!client) throw new Error("飞书 SDK 未初始化");
  const targetChatId = opts.chatId || CHAT_ID;
  if (!targetChatId) throw new Error("FEISHU_CHAT_ID 未配置");

  const tokenOpt = await withToken();
  const res = await client.im.message.create({
    params: { receive_id_type: "chat_id" },
    data: {
      receive_id: targetChatId,
      content: JSON.stringify({ file_key: fileKey }),
      msg_type: "file",
    },
  }, tokenOpt);
  if (res.code !== 0) throw new Error(`发送文件消息失败: ${res.msg}`);
  return res.data?.message_id;
}

/**
 * 回复文件消息
 */
export async function replyFile(messageId, fileKey) {
  const client = getClient();
  if (!client) throw new Error("飞书 SDK 未初始化");
  const tokenOpt = await withToken();
  const res = await client.im.message.reply({
    path: { message_id: messageId },
    data: {
      content: JSON.stringify({ file_key: fileKey }),
      msg_type: "file",
    },
  }, tokenOpt);
  return assertFeishuResponse(res, "回复文件");
}

/* ══════════════════════════════════════════
   节流器（IM API 限制：同群 5 QPS）
   ══════════════════════════════════════════ */
const messageThrottle = {
  timestamps: [],        // 最近 1s 内的发送时间戳
  maxPerSecond: 4,       // 预留 1 条余量（飞书限 5 QPS）
  queue: [],
  processing: false,
};

let _processingPromise = null;

async function processQueue() {
  if (_processingPromise) return _processingPromise;
  _processingPromise = _doProcessQueue();
  return _processingPromise;
}

async function _doProcessQueue() {
  try {
    while (messageThrottle.queue.length > 0) {
      const now = Date.now();
      messageThrottle.timestamps = messageThrottle.timestamps.filter(t => now - t < 1_000);
      if (messageThrottle.timestamps.length >= messageThrottle.maxPerSecond) {
        const waitMs = 1_000 - (now - messageThrottle.timestamps[0]) + 100;
        await new Promise(r => setTimeout(r, waitMs));
        continue;
      }
      const task = messageThrottle.queue.shift();
      messageThrottle.timestamps.push(Date.now());
      await task();
    }
  } finally {
    _processingPromise = null;
  }
}

/**
 * 带节流的卡片发送（排队机制，防止突发超限）
 * @returns {Promise<string|null>} message_id 或 null
 */
export async function sendCardQueued(title, content, template = "red", opts = {}) {
  return new Promise((resolve) => {
    const task = async () => {
      try {
        const msgId = await sendCard(title, content, template, opts);
        resolve(msgId);
      } catch (err) {
        log(`[飞书] 发送失败：${err.message}`);
        resolve(null);
      }
    };
    messageThrottle.queue.push(task);
    processQueue().catch(err => {
      log(`[飞书] 消息队列处理异常：${err.message}`);
    });
  });
}

/**
 * 等待消息队列排空
 * @param {number} [timeoutMs=30000]
 */
export async function waitQueueDrain(timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs;
  while ((messageThrottle.queue.length > 0 || _processingPromise) && Date.now() < deadline) {
    log(`等待通知发送完成（排队 ${messageThrottle.queue.length} 条${_processingPromise ? "，发送中" : ""}）……`);
    await new Promise(r => setTimeout(r, 200));
  }
  if (messageThrottle.queue.length > 0 || _processingPromise) {
    log(`超时退出，仍有 ${messageThrottle.queue.length} 条排队通知或正在发送的任务`);
  }
}

/* ── 启动日志 ── */
if (APP_ID) {
  log(`[飞书 SDK] 应用：${APP_ID}  群聊：${CHAT_ID || "(未配置)"}`);
} else {
  log("[飞书 SDK] 警告：FEISHU_APP_ID 未配置，飞书通知不可用");
}
