/**
 * 会话级增量复用状态（data/conversations.json）与会话锁。
 *
 * 仅保存元数据与消息哈希（prefixHashes），不保存消息正文、Cookie 或 API Key：
 *   { [sessionKey]: { cid, accountId, modelKey, prefixHashes: string[], updatedAt, createdAt } }
 *
 * 会话键优先级：
 *   1. 请求头 x-session-affinity / session_id（pi 开启 sendSessionAffinityHeaders 后发送）
 *   2. 请求体 prompt_cache_key
 *   3. 指纹 sha256(apiKey + model + 首条 user + system 哈希)
 */
import { createHash } from "node:crypto";
import { config } from "../config.js";
import { readStore, writeStore } from "./db.js";
import { contentToText } from "../translate/request.js";

const STORE_NAME = "conversations";
const MAX_KEY_LEN = 128;
const sha256 = (text) => createHash("sha256").update(String(text)).digest("hex");

function createAbortError(signal) {
  if (signal?.reason instanceof Error) return signal.reason;
  const err = new Error("请求已取消");
  err.name = "AbortError";
  return err;
}

function readMap() {
  const raw = readStore(STORE_NAME, {});
  return raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
}

function cloneRecord(rec) {
  if (!rec || typeof rec !== "object" || Array.isArray(rec)) return null;
  return {
    ...rec,
    prefixHashes: Array.isArray(rec.prefixHashes) ? [...rec.prefixHashes] : [],
  };
}

/** 读取单个会话记录（副本） */
export function getConversationRecord(sessionKey) {
  if (!sessionKey) return null;
  const map = readMap();
  return cloneRecord(map[sessionKey]);
}

/** 读取全部会话记录（副本） */
export function listConversationRecords() {
  const map = readMap();
  return Object.entries(map).map(([sessionKey, rec]) => ({ sessionKey, ...(cloneRecord(rec) || {}) }));
}

/** 写入/覆盖会话记录 */
export function saveConversationRecord(sessionKey, record) {
  if (!sessionKey) return null;
  const map = { ...readMap() };
  map[sessionKey] = {
    cid: String(record?.cid || ""),
    accountId: String(record?.accountId || ""),
    modelKey: String(record?.modelKey || ""),
    prefixHashes: Array.isArray(record?.prefixHashes) ? [...record.prefixHashes] : [],
    updatedAt: Number(record?.updatedAt) || Date.now(),
    createdAt: Number(record?.createdAt) || Number(record?.updatedAt) || Date.now(),
  };
  writeStore(STORE_NAME, map);
  return cloneRecord(map[sessionKey]);
}

/** 删除单个会话记录 */
export function deleteConversationRecord(sessionKey) {
  if (!sessionKey) return false;
  const map = readMap();
  if (!(sessionKey in map)) return false;
  const next = { ...map };
  delete next[sessionKey];
  writeStore(STORE_NAME, next);
  return true;
}

/** 清空全部会话记录（测试用） */
export function clearConversationRecords() {
  writeStore(STORE_NAME, {});
}

/**
 * 清理过期与超量会话记录，返回被移除的记录列表（供调用方删除上游会话）。
 * - ttlMs > 0 时：updatedAt 距 now 超过 ttlMs（或记录不完整）视为过期
 * - max > 0 时：保留 updatedAt 最新的 max 条，其余按最旧优先淘汰
 * - excludeKey：当前请求正在使用/即将覆盖的会话，不参与本次过期与淘汰，由调用方处理
 * @returns {Array<{sessionKey:string,cid:string,accountId:string,reason:string}>}
 */
export function pruneConversationRecords({
  now = Date.now(),
  ttlMs = config.sessionTtlMs,
  max = config.sessionMax,
  excludeKey = "",
} = {}) {
  const map = readMap();
  const removed = [];
  const kept = [];
  const pinned = [];

  for (const [sessionKey, raw] of Object.entries(map)) {
    if (excludeKey && sessionKey === excludeKey) {
      if (raw && typeof raw === "object" && !Array.isArray(raw)) pinned.push([sessionKey, raw]);
      continue;
    }
    const rec = cloneRecord(raw);
    const invalid = !rec || !rec.cid || !rec.updatedAt || !rec.prefixHashes.length;
    const expired = rec && ttlMs > 0 && now - rec.updatedAt > ttlMs;
    if (invalid || expired) {
      removed.push({
        sessionKey,
        cid: rec?.cid || "",
        accountId: rec?.accountId || "",
        reason: invalid ? "invalid" : "expired",
      });
    } else {
      kept.push([sessionKey, rec]);
    }
  }

  const limit = Number(max);
  if (Number.isFinite(limit) && limit > 0 && kept.length + pinned.length > limit) {
    kept.sort((a, b) => (a[1].updatedAt || 0) - (b[1].updatedAt || 0));
    const overflowCount = kept.length + pinned.length - limit;
    const overflow = kept.splice(0, Math.min(overflowCount, kept.length));
    for (const [sessionKey, rec] of overflow) {
      removed.push({ sessionKey, cid: rec.cid, accountId: rec.accountId, reason: "evicted" });
    }
  }

  if (removed.length) {
    const next = {};
    for (const [sessionKey, rec] of [...kept, ...pinned]) next[sessionKey] = rec;
    writeStore(STORE_NAME, next);
  }
  return removed;
}

// ---------- 会话键解析 ----------

function pickHeader(headers, name) {
  if (!headers || typeof headers !== "object") return "";
  const lower = name.toLowerCase();
  const raw = headers[lower] ?? headers[name];
  if (Array.isArray(raw)) return String(raw[0] || "").trim();
  return typeof raw === "string" ? raw.trim() : "";
}

function clampKeyPart(raw) {
  const s = String(raw || "").trim();
  if (!s) return "";
  return s.length <= MAX_KEY_LEN ? s : `sha256:${sha256(s)}`;
}

function extractSystemText(payload) {
  if (!payload || typeof payload !== "object") return "";
  const parts = [];
  if (typeof payload.system === "string") parts.push(payload.system);
  else if (Array.isArray(payload.system)) {
    parts.push(
      ...payload.system.map((b) => (typeof b === "string" ? b : b?.text || "")).filter(Boolean),
    );
  }
  if (typeof payload.instructions === "string") parts.push(payload.instructions);
  if (Array.isArray(payload.messages)) {
    parts.push(
      ...payload.messages
        .filter((m) => m?.role === "system" || m?.role === "developer")
        .map((m) => contentToText(m.content)),
    );
  }
  return parts.filter(Boolean).join("\n\n");
}

function extractFirstUserText(payload) {
  if (!payload || typeof payload !== "object") return "";
  if (typeof payload.input === "string") return payload.input;
  const arr = Array.isArray(payload.messages)
    ? payload.messages
    : Array.isArray(payload.input)
      ? payload.input
      : [];
  for (const m of arr) {
    if (typeof m === "string") {
      if (m) return m;
      continue;
    }
    if (!m || typeof m !== "object") continue;
    const role = m.role || (m.type === "message" ? "user" : "");
    if (role !== "user") continue;
    const text = contentToText(m.content ?? m.text ?? "");
    if (text) return text;
  }
  return "";
}

/**
 * 从请求推导会话键。
 * @returns {{ key: string, source: "header"|"body"|"fallback" }}
 */
export function resolveSessionKey({ headers = {}, payload = {}, apiKey = "" } = {}) {
  const h =
    pickHeader(headers, "x-session-affinity") ||
    pickHeader(headers, "session_id") ||
    pickHeader(headers, "x-session-id");
  if (h) return { key: `hdr:${clampKeyPart(h)}`, source: "header" };

  const bodyKey = typeof payload?.prompt_cache_key === "string" ? payload.prompt_cache_key.trim() : "";
  if (bodyKey) return { key: `body:${clampKeyPart(bodyKey)}`, source: "body" };

  const model = typeof payload?.model === "string" ? payload.model : "";
  const systemText = extractSystemText(payload);
  const firstUserText = extractFirstUserText(payload);
  const digest = sha256(
    `fallback\0${apiKey}\0${model}\0${sha256(systemText)}\0${firstUserText}`,
  );
  return { key: `fp:${digest.slice(0, 32)}`, source: "fallback" };
}

// ---------- 会话级互斥锁 ----------

const locks = new Map(); // key -> { locked: boolean, queue: Array }

function makeReleaser(key) {
  let released = false;
  return () => {
    if (released) return;
    released = true;
    const lock = locks.get(key);
    if (!lock) return;
    while (lock.queue.length) {
      const next = lock.queue.shift();
      if (next.cancelled) continue;
      if (next.signal && next.onAbort) next.signal.removeEventListener("abort", next.onAbort);
      next.resolve(makeReleaser(key));
      return;
    }
    lock.locked = false;
    locks.delete(key);
  };
}

/**
 * 获取会话级互斥锁（同一 sessionKey 的请求串行执行，避免并发读写同一上游会话）。
 * 返回 release 函数；等待期间 signal 中止会抛出 AbortError。
 */
export function acquireConversationLock(key, { signal } = {}) {
  const k = String(key || "__default__");
  if (signal?.aborted) return Promise.reject(createAbortError(signal));
  let lock = locks.get(k);
  if (!lock) {
    lock = { locked: false, queue: [] };
    locks.set(k, lock);
  }
  if (!lock.locked) {
    lock.locked = true;
    return Promise.resolve(makeReleaser(k));
  }
  return new Promise((resolve, reject) => {
    const waiter = { resolve, reject, signal, onAbort: null, cancelled: false };
    if (signal) {
      waiter.onAbort = () => {
        waiter.cancelled = true;
        const idx = lock.queue.indexOf(waiter);
        if (idx >= 0) lock.queue.splice(idx, 1);
        if (!lock.locked && lock.queue.length === 0) locks.delete(k);
        reject(createAbortError(signal));
      };
      signal.addEventListener("abort", waiter.onAbort, { once: true });
    }
    lock.queue.push(waiter);
  });
}

/** 仅测试用：重置所有会话锁 */
export function resetConversationLocks() {
  locks.clear();
}
