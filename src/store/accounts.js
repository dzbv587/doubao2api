/**
 * 账号存储与多账号调度池。
 *
 * 一个账号 = 一份 cookie + 一份设备指纹 + 状态与积分元数据。
 * 支持多账号路由策略：
 *   - credits     积分高优先（未查积分排后，同分按 lastUsedAt 最早优先）
 *   - round_robin 轮询（按 lastUsedAt 最早优先）
 *   - manual      手动指定（仅使用 activeId）
 */
import { randomUUID } from "node:crypto";
import { readStore, mutateStore } from "./db.js";
import { config } from "../config.js";

const STORE = "accounts";
export const STRATEGIES = ["credits", "round_robin", "manual"];
const DEFAULT_STRATEGY = "credits";

function init() {
  return { accounts: [], activeId: null, strategy: DEFAULT_STRATEGY };
}

function normalizeStrategy(s) {
  return STRATEGIES.includes(s) ? s : DEFAULT_STRATEGY;
}

/** 兼容存量 accounts.json，读取时为缺失字段补齐默认值 */
function normalizeAccount(a) {
  if (!a || typeof a !== "object") return a;
  return {
    ...a,
    enabled: a.enabled !== false,
    status: a.status === "invalid" || a.status === "exhausted" ? a.status : "ok",
    lastError: a.lastError ?? null,
    lastCheckedAt: a.lastCheckedAt ?? null,
    credits: typeof a.credits === "number" && Number.isFinite(a.credits) ? a.credits : null,
    creditsUpdatedAt: a.creditsUpdatedAt ?? null,
    creditsNote: a.creditsNote ?? null,
    lastUsedAt: Number.isFinite(Number(a.lastUsedAt)) ? Number(a.lastUsedAt) : 0,
    requests: Number.isFinite(Number(a.requests)) ? Number(a.requests) : 0,
    failures: Number.isFinite(Number(a.failures)) ? Number(a.failures) : 0,
    cooldownUntil: Number.isFinite(Number(a.cooldownUntil)) ? Number(a.cooldownUntil) : 0,
    cooldownKind: a.cooldownKind === "risk" || a.cooldownKind === "rate" ? a.cooldownKind : null,
  };
}

export function isAccountCooling(a, now = Date.now()) {
  return Boolean(a && Number(a.cooldownUntil) > now);
}

function isUsableAccount(a, now = Date.now()) {
  return (
    a &&
    a.enabled !== false &&
    a.status === "ok" &&
    !isAccountCooling(a, now) &&
    Array.isArray(a.cookies) &&
    a.cookies.length > 0 &&
    Boolean(a.identity?.deviceId)
  );
}

/** 读取指定账号是否处于冷却中（供上游调用前二次校验） */
export function getAccountCooldown(id, now = Date.now()) {
  const { accounts = [] } = readStore(STORE, init);
  const raw = accounts.find((a) => a.id === id);
  if (!raw) return null;
  const a = normalizeAccount(raw);
  if (!isAccountCooling(a, now)) return null;
  return { until: a.cooldownUntil, kind: a.cooldownKind || "risk", name: a.name || a.id };
}

/** 所有启用账号里最早恢复的一个冷却信息，用于在没有候选账号时给用户明确原因 */
export function getCooldownInfo(now = Date.now()) {
  const { accounts = [] } = readStore(STORE, init);
  let earliest = null;
  for (const raw of accounts) {
    const a = normalizeAccount(raw);
    if (a.enabled === false || !isAccountCooling(a, now)) continue;
    if (!earliest || a.cooldownUntil < earliest.until) {
      earliest = { id: a.id, name: a.name, until: a.cooldownUntil, kind: a.cooldownKind || "risk" };
    }
  }
  return earliest;
}

export function getStrategy() {
  const state = readStore(STORE, init);
  return normalizeStrategy(state.strategy);
}

export function setStrategy(strategy) {
  if (!STRATEGIES.includes(strategy)) {
    throw new Error(`不支持的调度策略：${strategy}（可选：${STRATEGIES.join(" / ")}）`);
  }
  mutateStore(STORE, init, (state) => {
    state.strategy = strategy;
    return state;
  });
  return strategy;
}

export function listAccounts() {
  const { accounts = [], activeId } = readStore(STORE, init);
  return accounts.map((raw) => {
    const a = normalizeAccount(raw);
    return { ...a, active: a.id === activeId && a.enabled !== false, cookies: undefined };
  });
}

export function getActiveAccount() {
  const { accounts = [], activeId } = readStore(STORE, init);
  const normalized = accounts.map(normalizeAccount);
  const found =
    normalized.find((a) => a.id === activeId && a.enabled !== false) ||
    normalized.find((a) => a.enabled !== false) ||
    null;
  return found;
}

export function getAccount(id) {
  const { accounts = [] } = readStore(STORE, init);
  const found = accounts.find((a) => a.id === id) || null;
  return found ? normalizeAccount(found) : null;
}

/**
 * 按当前路由策略返回可用于本次请求的候选账号列表（含完整 cookies）。
 * 仅包含状态为 ok 且凭证完整的账号。
 */
export function getCandidateAccounts() {
  const state = readStore(STORE, init);
  const strategy = normalizeStrategy(state.strategy);
  const normalized = (state.accounts || []).map(normalizeAccount);
  const now = Date.now();

  if (strategy === "manual") {
    const active =
      normalized.find((a) => a.id === state.activeId && a.enabled !== false) ||
      normalized.find((a) => a.enabled !== false) ||
      null;
    return active && isUsableAccount(active, now) ? [active] : [];
  }

  const usable = normalized.filter((a) => isUsableAccount(a, now));
  if (strategy === "round_robin") {
    return usable.sort((a, b) => {
      if (a.lastUsedAt !== b.lastUsedAt) return a.lastUsedAt - b.lastUsedAt;
      return (a.createdAt || 0) - (b.createdAt || 0);
    });
  }

  // credits: 已知积分优先且从高到低，未查积分排后，同分按 lastUsedAt 最早优先
  return usable.sort((a, b) => {
    const aKnown = a.credits !== null;
    const bKnown = b.credits !== null;
    if (aKnown !== bKnown) return aKnown ? -1 : 1;
    if (aKnown && bKnown && a.credits !== b.credits) return b.credits - a.credits;
    if (a.lastUsedAt !== b.lastUsedAt) return a.lastUsedAt - b.lastUsedAt;
    return (a.createdAt || 0) - (b.createdAt || 0);
  });
}

/** 积分与状态汇总（供管理台概览/账号页使用；禁用账号不计入可用与总额度） */
export function getCreditsSummary() {
  const accounts = listAccounts();
  let total = 0;
  let knownCount = 0;
  let okCount = 0;
  let invalidCount = 0;
  let exhaustedCount = 0;
  let disabledCount = 0;
  for (const a of accounts) {
    if (a.enabled === false) {
      disabledCount++;
      continue;
    }
    if (a.status === "ok") okCount++;
    else if (a.status === "invalid") invalidCount++;
    else if (a.status === "exhausted") exhaustedCount++;
    if (typeof a.credits === "number" && Number.isFinite(a.credits)) {
      total += a.credits;
      knownCount++;
    }
  }
  return {
    total,
    knownCount,
    okCount,
    invalidCount,
    exhaustedCount,
    disabledCount,
    enabledCount: accounts.length - disabledCount,
    totalCount: accounts.length,
  };
}

export function upsertAccount({ id, name, cookies, identity, userInfo }) {
  let saved = null;
  mutateStore(STORE, init, (state) => {
    state.strategy = normalizeStrategy(state.strategy);
    const existing = id ? state.accounts.find((a) => a.id === id) : null;
    if (existing) {
      Object.assign(existing, {
        name: name || existing.name,
        cookies,
        identity,
        userInfo: userInfo || existing.userInfo,
        updatedAt: Date.now(),
        status: "ok",
        lastError: null,
        cooldownUntil: 0,
        cooldownKind: null,
      });
      state.activeId = existing.id;
      saved = normalizeAccount(existing);
      return state;
    }
    const account = {
      id: id || randomUUID(),
      name: name || (userInfo?.name ? `${userInfo.name}` : `账号 ${state.accounts.length + 1}`),
      enabled: true,
      cookies,
      identity,
      userInfo: userInfo || null,
      createdAt: Date.now(),
      updatedAt: Date.now(),
      status: "ok",
      lastError: null,
      lastCheckedAt: null,
      credits: null,
      creditsUpdatedAt: null,
      creditsNote: null,
      lastUsedAt: 0,
      requests: 0,
      failures: 0,
      cooldownUntil: 0,
      cooldownKind: null,
    };
    state.accounts.push(account);
    state.activeId = account.id;
    saved = normalizeAccount(account);
    return state;
  });
  return saved;
}

export function setActiveAccount(id) {
  return mutateStore(STORE, init, (state) => {
    const target = state.accounts.find((a) => a.id === id);
    if (!target) throw new Error("账号不存在");
    if (target.enabled === false) throw new Error("账号已禁用，无法设为当前");
    state.activeId = id;
    return state;
  });
}

export function setAccountEnabled(id, enabled) {
  let updated = null;
  mutateStore(STORE, init, (state) => {
    const a = state.accounts.find((x) => x.id === id);
    if (!a) throw new Error("账号不存在");
    const next = Boolean(enabled);
    a.enabled = next;
    if (!next) {
      if (state.activeId === id) {
        const fallback = state.accounts.find((x) => x.id !== id && x.enabled !== false);
        state.activeId = fallback?.id || null;
      }
    } else {
      if (!state.activeId) state.activeId = id;
      // 用户显式重新启用账号时，视为人工解除冷却
      a.cooldownUntil = 0;
      a.cooldownKind = null;
    }
    updated = normalizeAccount(a);
    return state;
  });
  return updated;
}

export function removeAccount(id) {
  return mutateStore(STORE, init, (state) => {
    state.accounts = state.accounts.filter((a) => a.id !== id);
    if (state.activeId === id) {
      const fallback = state.accounts.find((x) => x.enabled !== false);
      state.activeId = fallback?.id || null;
    }
    return state;
  });
}

export function markAccountStatus(id, { status, error }) {
  return mutateStore(STORE, init, (state) => {
    const a = state.accounts.find((x) => x.id === id);
    if (a) {
      a.status = status;
      a.lastError = error || null;
      a.lastCheckedAt = Date.now();
    }
    return state;
  });
}

export function markAccountSuccess(id) {
  return mutateStore(STORE, init, (state) => {
    const a = state.accounts.find((x) => x.id === id);
    if (a) {
      a.lastUsedAt = Date.now();
      a.requests = (Number(a.requests) || 0) + 1;
      a.status = "ok";
      a.lastError = null;
      a.cooldownUntil = 0;
      a.cooldownKind = null;
    }
    return state;
  });
}

export function markAccountFailure(id, err) {
  return mutateStore(STORE, init, (state) => {
    const a = state.accounts.find((x) => x.id === id);
    if (!a) return state;
    const now = Date.now();
    a.failures = (Number(a.failures) || 0) + 1;
    a.lastError = err?.displayMessage || err?.message || String(err || "请求失败");
    a.lastCheckedAt = now;
    if (err?.kind === "auth") {
      a.status = "invalid";
    } else if (err?.kind === "exhausted") {
      a.status = "exhausted";
      a.credits = 0;
      a.creditsUpdatedAt = now;
    } else if (err?.kind === "risk") {
      // 风控验证：冷却期间不再请求上游，等人工在客户端完成验证或冷却自然过期
      a.cooldownUntil = Math.max(Number(a.cooldownUntil) || 0, now + config.riskCooldownMs);
      a.cooldownKind = "risk";
    } else if (err?.kind === "rate") {
      a.cooldownUntil = Math.max(Number(a.cooldownUntil) || 0, now + config.rateCooldownMs);
      a.cooldownKind = "rate";
    }
    return state;
  });
}

export function setAccountCredits(id, credits, note) {
  let updated = null;
  mutateStore(STORE, init, (state) => {
    const a = state.accounts.find((x) => x.id === id);
    if (!a) throw new Error("账号不存在");
    let val = null;
    if (credits !== null && credits !== undefined && credits !== "") {
      const n = Number(credits);
      if (!Number.isFinite(n) || n < 0) throw new Error("积分必须是非负数字");
      val = Math.floor(n);
    }
    a.credits = val;
    a.creditsUpdatedAt = Date.now();
    if (note !== undefined) a.creditsNote = note ? String(note) : null;
    if (val !== null && val > 0 && a.status === "exhausted") {
      a.status = "ok";
      a.lastError = null;
    }
    updated = normalizeAccount(a);
    return state;
  });
  return updated;
}

export function restoreAccount(id) {
  let restored = null;
  mutateStore(STORE, init, (state) => {
    const a = state.accounts.find((x) => x.id === id);
    if (!a) throw new Error("账号不存在");
    a.status = "ok";
    a.lastError = null;
    a.failures = 0;
    a.cooldownUntil = 0;
    a.cooldownKind = null;
    a.lastCheckedAt = Date.now();
    restored = normalizeAccount(a);
    return state;
  });
  return restored;
}

export function updateAccountCookies(id, cookies) {
  return mutateStore(STORE, init, (state) => {
    const a = state.accounts.find((x) => x.id === id);
    if (a) {
      a.cookies = cookies;
      a.updatedAt = Date.now();
    }
    return state;
  });
}

/** 兼容旧版：单账号时直接返回 cookie 数组 */
export function legacyCookies() {
  const a = getActiveAccount();
  return a?.cookies || null;
}
