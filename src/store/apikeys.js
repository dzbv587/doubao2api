/**
 * API Key 存储与校验。
 *
 * Key 明文只生成时返回一次，落盘存 sha256，校验时比对哈希。
 */
import { randomBytes, createHash } from "node:crypto";
import { readStore, mutateStore } from "./db.js";

const STORE = "apikeys";
const PREFIX = "sk-dob-";

function init() {
  return { keys: [] };
}

function hash(key) {
  return createHash("sha256").update(key).digest("hex");
}

function mask(key) {
  if (!key) return "";
  return `${key.slice(0, 10)}…${key.slice(-4)}`;
}

export function listKeys() {
  const { keys } = readStore(STORE, init);
  return keys.map(({ keyHash, ...rest }) => rest);
}

/** 生成新 key，返回明文（只此一次） */
export function createKey({ name, quotaPerDay = 0 } = {}) {
  const plain = PREFIX + randomBytes(24).toString("base64url");
  const record = {
    id: randomBytes(8).toString("hex"),
    name: name || `key-${new Date().toISOString().slice(0, 10)}`,
    keyHash: hash(plain),
    masked: mask(plain),
    createdAt: Date.now(),
    lastUsedAt: null,
    usageCount: 0,
    quotaPerDay: Number(quotaPerDay) || 0,
    dayUsage: {},
    enabled: true,
  };
  mutateStore(STORE, init, (state) => {
    state.keys.push(record);
    return state;
  });
  return { ...record, keyHash: undefined, key: plain };
}

export function deleteKey(id) {
  return mutateStore(STORE, init, (state) => {
    state.keys = state.keys.filter((k) => k.id !== id);
    return state;
  });
}

export function setKeyEnabled(id, enabled) {
  return mutateStore(STORE, init, (state) => {
    const k = state.keys.find((x) => x.id === id);
    if (k) k.enabled = !!enabled;
    return state;
  });
}

/** 校验 key，返回 { ok, reason, record } */
export function verifyKey(plain) {
  if (!plain) return { ok: false, reason: "缺少 API Key" };
  const h = hash(plain);
  const { keys } = readStore(STORE, init);
  const rec = keys.find((k) => k.keyHash === h);
  if (!rec) return { ok: false, reason: "API Key 无效" };
  if (!rec.enabled) return { ok: false, reason: "API Key 已禁用" };
  return { ok: true, record: rec };
}

function todayKey(d = new Date()) {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

/** 记录一次调用，顺带做每日额度检查 */
export function recordUsage(id) {
  const today = todayKey();
  let over = false;
  mutateStore(STORE, init, (state) => {
    const k = state.keys.find((x) => x.id === id);
    if (!k) return state;
    k.lastUsedAt = Date.now();
    k.usageCount = (k.usageCount || 0) + 1;
    k.dayUsage = k.dayUsage || {};
    k.dayUsage[today] = (k.dayUsage[today] || 0) + 1;
    // 只保留最近 30 天
    const days = Object.keys(k.dayUsage).sort();
    while (days.length > 30) delete k.dayUsage[days.shift()];
    if (k.quotaPerDay > 0 && k.dayUsage[today] > k.quotaPerDay) over = true;
    return state;
  });
  return { over };
}
