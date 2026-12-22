/**
 * 轻量请求轨迹（内存环形缓冲）+ 会话跨轮 diff。
 *
 * 只保留最近 N 条请求的元信息摘要，用于排查超时/风控/工具调用异常与校验会话复用：
 * - 默认不保存 prompt 正文、messages、Cookie、API Key 等敏感内容
 * - 仅内存保存，重启清空，不落盘
 * - 按 sessionKey 记录上一轮快照（promptHash / 输入条数 / 工具清单 / cid），
 *   本轮完成时计算 diff，写入 trace.sessionDiff 与 deltaMessages
 * - 可选 DOB_TRACE_PAYLOAD：脱敏后保留少量正文预览（带 TTL，默认关闭）
 */
import crypto from "node:crypto";
import { config } from "./config.js";

const capacity = Math.max(0, Math.floor(Number(config.traceBufferSize) || 0));
const records = [];
let nextId = 1;

/** 每个会话只保留最近一轮成功快照（内存，LRU 上限 200） */
const MAX_SESSION_SNAPSHOTS = 200;
const sessionSnapshots = new Map();

/* ---------- 脱敏与哈希 ---------- */

/** 短哈希，只用于比对与展示，不可逆 */
export function shortHash(text, len = 16) {
  const n = Math.max(4, Math.min(64, Math.floor(Number(len) || 16)));
  return crypto.createHash("sha256").update(String(text ?? "")).digest("hex").slice(0, n);
}

/** 对预览文本做常见凭据脱敏（API Key / Bearer / cookie / 密码字段 / 邮箱） */
export function redactTraceText(text, maxChars = 1200) {
  const s0 = String(text ?? "");
  let s = s0
    .replace(/sk-[A-Za-z0-9_-]{8,}/g, "sk-***")
    .replace(/(Bearer\s+)[A-Za-z0-9._~+/-]{8,}=*/gi, "$1***")
    .replace(/((?:sessionid|sid_tt|session_id|cookie|authorization|token|password|passwd|secret|api[_-]?key)\s*[:=]\s*)[^\s;,&"']+/gi, "$1***")
    .replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, "***@***");
  const limit = Math.max(80, Math.floor(Number(maxChars) || 1200));
  if (s.length > limit) s = `${s.slice(0, limit)}…(已截断，原文 ${s0.length} 字符)`;
  return s;
}

/**
 * 构造可选的脱敏抓包预览（仅在 config.tracePayload=true 时调用）。
 * 带 expiresAt，listTraces 读取时会丢弃过期内容。
 */
export function buildTracePayload({ fullPrompt = "", sentPrompt = "" } = {}) {
  const now = Date.now();
  const ttl = Number(config.tracePayloadTtlMs) || 0;
  return {
    capturedAt: now,
    expiresAt: ttl > 0 ? now + ttl : null,
    fullPreview: redactTraceText(fullPrompt),
    sentPreview: redactTraceText(sentPrompt),
    fullChars: String(fullPrompt ?? "").length,
    sentChars: String(sentPrompt ?? "").length,
  };
}

/* ---------- 快照与 diff ---------- */

function clone(obj) {
  try {
    return JSON.parse(JSON.stringify(obj));
  } catch {
    return obj;
  }
}

function normalizeToolNames(tools) {
  if (!Array.isArray(tools)) return [];
  return [...new Set(tools.map((t) => String(t ?? "").trim()).filter(Boolean))].sort();
}

/** 计算本轮相对该会话上一轮成功请求的差异（纯函数，便于单测） */
export function computeTraceDiff(prev, cur) {
  if (!cur) return null;
  if (!prev) {
    return {
      hasPrev: false,
      turn: 1,
      prevTraceId: null,
      prevAt: null,
      inputCount: cur.inputCount ?? 0,
      deltaMessages: null,
      rawMessages: cur.rawMessages ?? 0,
      deltaPayloadMessages: null,
      promptChars: cur.promptChars ?? 0,
      deltaPromptChars: null,
      promptHashChanged: null,
      prevPromptHash: null,
      cidChanged: false,
      prevCid: null,
      modelChanged: false,
      prevModelKey: null,
      accountChanged: false,
      prevAccountId: null,
      systemChanged: false,
      toolsChanged: false,
      toolsAdded: [],
      toolsRemoved: [],
      prevToolsCount: (cur.tools || []).length,
      toolsCount: (cur.tools || []).length,
    };
  }

  const prevTools = normalizeToolNames(prev.tools);
  const curTools = normalizeToolNames(cur.tools);
  const curSet = new Set(curTools);
  const prevSet = new Set(prevTools);
  const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0);

  return {
    hasPrev: true,
    turn: num(prev.turn) + 1,
    prevTraceId: prev.lastTraceId ?? null,
    prevAt: prev.at ? new Date(prev.at).toISOString() : null,
    inputCount: cur.inputCount ?? 0,
    prevInputCount: num(prev.inputCount),
    deltaMessages: num(cur.inputCount) - num(prev.inputCount),
    rawMessages: cur.rawMessages ?? 0,
    prevRawMessages: num(prev.rawMessages),
    deltaPayloadMessages: num(cur.rawMessages) - num(prev.rawMessages),
    promptChars: num(cur.promptChars),
    prevPromptChars: num(prev.promptChars),
    deltaPromptChars: num(cur.promptChars) - num(prev.promptChars),
    promptHashChanged: prev.promptHash !== cur.promptHash,
    prevPromptHash: prev.promptHash || null,
    cidChanged: Boolean(prev.cid && cur.cid && prev.cid !== cur.cid),
    prevCid: prev.cid || null,
    modelChanged: Boolean(prev.modelKey && cur.modelKey && prev.modelKey !== cur.modelKey),
    prevModelKey: prev.modelKey || null,
    accountChanged: Boolean(prev.accountId && cur.accountId && prev.accountId !== cur.accountId),
    prevAccountId: prev.accountId || null,
    systemChanged: Boolean(prev.systemHash && cur.systemHash && prev.systemHash !== cur.systemHash),
    toolsChanged: prevTools.join(",") !== curTools.join(","),
    toolsAdded: curTools.filter((t) => !prevSet.has(t)),
    toolsRemoved: prevTools.filter((t) => !curSet.has(t)),
    prevToolsCount: prevTools.length,
    toolsCount: curTools.length,
  };
}

function captureSnapshot(rec) {
  return {
    inputCount: Number(rec.inputCount ?? 0),
    rawMessages: Number(rec.messages ?? 0),
    promptChars: Number(rec.promptChars ?? rec.fullPromptChars ?? 0),
    promptHash: rec.promptHash || null,
    systemHash: rec.systemHash || null,
    tools: normalizeToolNames(rec.toolNames),
    modelKey: rec.modelKey || rec.model || null,
    accountId: rec.accountId || null,
    cid: rec.conversationId || null,
  };
}

function finalizeTraceRecord(rec) {
  if (!rec.sessionKey || !rec.promptHash) return;
  const cur = captureSnapshot(rec);
  const prev = sessionSnapshots.get(rec.sessionKey) || null;
  const diff = computeTraceDiff(prev, cur);
  if (diff) {
    rec.sessionDiff = diff;
    rec.deltaMessages = diff.deltaMessages;
    rec.turn = diff.turn;
  }
  if (rec.status !== "ok") return; // 失败/中断不推进快照，避免下轮与失败轮对比
  const next = { ...cur, at: Date.now(), turn: diff?.turn ?? 1, lastTraceId: rec.id };
  sessionSnapshots.delete(rec.sessionKey);
  sessionSnapshots.set(rec.sessionKey, next);
  while (sessionSnapshots.size > MAX_SESSION_SNAPSHOTS) {
    const oldest = sessionSnapshots.keys().next().value;
    if (oldest === rec.sessionKey) break;
    sessionSnapshots.delete(oldest);
  }
}

/* ---------- 对外接口 ---------- */

export function resetTraces() {
  records.length = 0;
  nextId = 1;
  sessionSnapshots.clear();
}

/**
 * 开始记录一条请求轨迹。
 * @param {object} meta 初始元信息（路径、模型、工具数量等，不含敏感内容）
 * @returns {{ id: number, update: (patch?: object) => void, finish: (patch?: object) => void, snapshot: () => object }}
 */
export function startTrace(meta = {}) {
  const id = nextId++;
  const startedAt = Date.now();
  const rec = {
    id,
    startedAt: new Date(startedAt).toISOString(),
    status: "running",
    ...meta,
  };
  if (capacity > 0) {
    records.push(rec);
    while (records.length > capacity) records.shift();
  }
  return {
    id,
    update(patch = {}) {
      if (patch && typeof patch === "object") Object.assign(rec, patch);
    },
    finish(patch = {}) {
      if (patch && typeof patch === "object") Object.assign(rec, patch);
      rec.finishedAt = new Date().toISOString();
      rec.durationMs = Date.now() - startedAt;
      finalizeTraceRecord(rec);
    },
    snapshot() {
      return clone(rec);
    },
  };
}

/** 返回最近的轨迹（新的在前），可按住 sessionKey 过滤；过期抓包预览会被丢弃 */
export function listTraces(limit = 20, { sessionKey = "" } = {}) {
  if (capacity <= 0) return [];
  const n = Math.max(1, Math.min(Number(limit) || 20, capacity));
  const key = String(sessionKey || "").trim();
  const filtered = key ? records.filter((r) => r.sessionKey === key) : records;
  const now = Date.now();
  return filtered
    .slice(-n)
    .reverse()
    .map((r) => {
      if (r.tracePayload && r.tracePayload.expiresAt && now > r.tracePayload.expiresAt) {
        delete r.tracePayload;
      }
      return clone(r);
    });
}

/** 汇总最近窗口内的复用/重建/错误/估算节省，用于 S08 放量观察 */
export function summarizeTraces() {
  const stats = {
    total: records.length,
    ok: 0,
    error: 0,
    aborted: 0,
    running: 0,
    sessions: 0,
    reuseHit: 0,
    reuseMiss: 0,
    reuseHitRate: null,
    rebuildReasons: {},
    sentTokensApprox: 0,
    fullTokensApprox: 0,
    savedTokensApprox: 0,
    savedRatio: null,
  };
  const sessions = new Set();
  for (const r of records) {
    if (r.status === "ok") stats.ok++;
    else if (r.status === "error") stats.error++;
    else if (r.status === "aborted") stats.aborted++;
    else stats.running++;

    if (r.sessionKey) {
      sessions.add(r.sessionKey);
      if (r.reuseHit === true) stats.reuseHit++;
      else if (r.reuseHit === false) {
        stats.reuseMiss++;
        const reason = r.rebuildReason || "unknown";
        stats.rebuildReasons[reason] = (stats.rebuildReasons[reason] || 0) + 1;
      }
    }
    const sent = Number(r.sentPromptTokensApprox);
    const full = Number(r.fullPromptTokensApprox);
    if (Number.isFinite(sent)) stats.sentTokensApprox += sent;
    if (Number.isFinite(full)) stats.fullTokensApprox += full;
  }
  stats.sessions = sessions.size;
  const reuseTotal = stats.reuseHit + stats.reuseMiss;
  stats.reuseHitRate = reuseTotal > 0 ? stats.reuseHit / reuseTotal : null;
  stats.savedTokensApprox = Math.max(0, stats.fullTokensApprox - stats.sentTokensApprox);
  stats.savedRatio = stats.fullTokensApprox > 0 ? stats.savedTokensApprox / stats.fullTokensApprox : null;
  return stats;
}
