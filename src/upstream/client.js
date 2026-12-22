/**
 * 上游 HTTP 客户端、错误分级分类器与真实积分探测。
 *
 * 实测（2026-11）：www.doubao.com 这些接口不校验 a_bogus，带登录 cookie + 正确 query 即可。
 */
import { config } from "../config.js";
import { getActiveAccount, setAccountCredits, markAccountFailure } from "../store/accounts.js";
import { buildQuery, buildCompletionQuery, CLIENT_VERSIONS } from "./params.js";
import { log } from "../logger.js";

const CLIENT_ORIGIN = "https://www.doubao.com";
const FALLBACK_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/147.0.0.0 Safari/537.36";

/** /chat/completion 与其它管理接口区分：只有前者需要对齐真实桌面客户端外形 */
export function isCompletionPath(path) {
  const p = String(path || "");
  return p === "/chat/completion" || p.startsWith("/chat/completion?");
}

/** 真实客户端 UA 末尾带 SamanthaDoubaoWork/<pc_version> */
export function completionUserAgent(identity) {
  const base = String(identity?.userAgent || "").trim() || FALLBACK_UA;
  return /SamanthaDoubaoWork\//.test(base) ? base : `${base} SamanthaDoubaoWork/${CLIENT_VERSIONS.pcVersion}`;
}

/**
 * 构造上游请求头。
 * - /chat/completion：对齐真实豆包工作客户端（无 Referer、agw-js-conv: str、带 sec-fetch-*）
 * - 其它接口：保持原有探测/清理请求的形状，避免影响已验证通过的调用
 */
export function buildUpstreamHeaders(acc, path, extraHeaders = {}) {
  const cookie = (acc.cookies || []).map((c) => `${c.name}=${c.value}`).join("; ");
  if (isCompletionPath(path)) {
    return {
      "User-Agent": completionUserAgent(acc.identity),
      Cookie: cookie,
      "Content-Type": "application/json; encoding=utf-8",
      "agw-js-conv": "str",
      Accept: "text/event-stream",
      "Accept-Language": "*",
      Origin: CLIENT_ORIGIN,
      "Sec-Fetch-Site": "same-origin",
      // 注：Node 内置 fetch(undici) 会在发出时强制写 sec-fetch-mode: cors，
      // 这里显式设置会被覆盖，因此留给 undici 处理。
      "Sec-Fetch-Dest": "empty",
      ...extraHeaders,
    };
  }
  return {
    "User-Agent": acc.identity.userAgent,
    Cookie: cookie,
    "Content-Type": "application/json",
    "agw-js-conv": "str, str",
    Referer: "chrome://doubaowork-chat/",
    Origin: config.baseUrl,
    ...extraHeaders,
  };
}

const AUTH_TEXT_RE = /user\s*invalid|login\s*expired|not\s*login|未登录|登录已过期|登录态失效/i;
const EXHAUSTED_TEXT_RE = /积分|额度|余额|credit|quota|insufficient/i;

function bodyToText(body) {
  if (!body) return "";
  if (typeof body === "string") return body;
  try {
    return JSON.stringify(body);
  } catch {
    return String(body);
  }
}

/**
 * 上游错误统一分类器：
 *   auth      -> 401, retryable=false（标记账号失效）
 *   risk      -> 503, retryable=false（风控/滑块 710022004）
 *   rate      -> 429, retryable=true （频控 710022002 / HTTP 429）
 *   exhausted -> 429, retryable=false（积分/额度耗尽，触发切号）
 *   transport -> 502, retryable=true （网络/超时异常，连接前可重试）
 *   upstream  -> 502, retryable=false（其他业务报错）
 */
export function classifyUpstreamError({ status, code, message = "", body, isTransport = false } = {}) {
  const numStatus = Number(status);
  const numCode = code === null || code === undefined || code === "" ? NaN : Number(code);
  const combined = `${message || ""} ${bodyToText(body)}`;

  if (numCode === 710012000) {
    return { kind: "auth", httpStatus: 401, retryable: false };
  }
  if (numCode === 710022004) {
    return { kind: "risk", httpStatus: 503, retryable: false };
  }
  if (numCode === 710022002) {
    return { kind: "rate", httpStatus: 429, retryable: true };
  }
  if (numCode === 710020702) {
    return { kind: "upstream", httpStatus: 502, retryable: false };
  }
  if (numStatus === 401 || numStatus === 403 || AUTH_TEXT_RE.test(combined)) {
    return { kind: "auth", httpStatus: 401, retryable: false };
  }
  if (EXHAUSTED_TEXT_RE.test(combined)) {
    return { kind: "exhausted", httpStatus: 429, retryable: false };
  }
  if (numStatus === 429) {
    return { kind: "rate", httpStatus: 429, retryable: true };
  }
  if (isTransport) {
    return { kind: "transport", httpStatus: 502, retryable: true };
  }
  return { kind: "upstream", httpStatus: 502, retryable: false };
}

/**
 * 把上游原始报错翻译成对调用方有指导意义的中文消息，
 * 避免风控/频控/登录失效都被统一显示成模糊的 "rate limited"。
 */
export function describeUpstreamError({ kind, code, message, httpStatus } = {}) {
  const codePart = code !== null && code !== undefined && code !== "" ? `（${code}）` : "";
  const raw = String(message || "").trim();
  const suffix = raw && !/^(rate limited|system error)$/i.test(raw) ? `；上游原文：${raw}` : "";
  if (kind === "risk") {
    return `豆包风控验证${codePart}：请用该账号在豆包工作客户端正常发一条消息完成验证，账号冷却结束后再试${suffix}`;
  }
  if (kind === "rate") {
    return `豆包频控${codePart}：请求过于频繁，账号短暂冷却中，请稍后重试${suffix}`;
  }
  if (kind === "auth") {
    return `登录态失效${codePart}：请先从豆包工作客户端重新读取账号${suffix}`;
  }
  if (kind === "exhausted") {
    return `豆包积分/额度不足${codePart}${raw ? `：${raw}` : "：请充值或切换账号"}`;
  }
  if (Number(code) === 710020702) {
    return `上游系统错误（710020702）：可能是请求重放/一致性校验失败，请稍后重试${suffix}`;
  }
  if (httpStatus === 504) {
    return raw || "上游响应超时";
  }
  return raw || "上游调用失败";
}

export class UpstreamError extends Error {
  constructor(message, { status, code, body, kind, httpStatus, retryable, isTransport, cause } = {}) {
    super(message, cause ? { cause } : undefined);
    this.name = "UpstreamError";
    this.status = status;
    this.code = code;
    this.body = body;
    const classified = classifyUpstreamError({ status, code, message, body, isTransport });
    this.kind = kind ?? classified.kind;
    this.httpStatus = httpStatus ?? classified.httpStatus;
    this.retryable = retryable ?? classified.retryable;
    this.displayMessage = describeUpstreamError({
      kind: this.kind,
      code,
      message,
      httpStatus: this.httpStatus,
    });
  }
}

function cookieHeader(cookies) {
  return (cookies || []).map((c) => `${c.name}=${c.value}`).join("; ");
}

export function getMsToken(cookies) {
  return (cookies || []).find((c) => c.name === "msToken")?.value || "";
}

/** 取当前账号，没有就抛 */
export function requireAccount() {
  const acc = getActiveAccount();
  if (!acc) throw new UpstreamError("没有可用账号，请先在管理台扫码登录", { code: "NO_ACCOUNT", kind: "auth", httpStatus: 503, retryable: false });
  if (!acc.cookies?.length) throw new UpstreamError("账号缺少 cookie，请重新登录", { code: "NO_COOKIE", kind: "auth", httpStatus: 401, retryable: false });
  if (!acc.identity?.deviceId) throw new UpstreamError("账号缺少设备信息，请重新登录", { code: "NO_IDENTITY", kind: "auth", httpStatus: 401, retryable: false });
  return acc;
}

export async function upstreamFetch(path, opts = {}) {
  const { method = "POST", query = {}, body, headers = {}, signal, account, timeoutMs } = opts;
  const acc = account || requireAccount();

  const completion = isCompletionPath(path);
  const qs = completion
    ? buildCompletionQuery(acc.identity, query)
    : buildQuery(acc.identity, { msToken: getMsToken(acc.cookies), ...query });
  const url = `${config.baseUrl}${path}?${qs}`;

  const finalHeaders = buildUpstreamHeaders(acc, path, headers);

  const timeoutSignal = AbortSignal.timeout(timeoutMs || config.requestTimeoutMs);
  const composed = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;

  log.debug("upstream", method, path);
  try {
    return await fetch(url, {
      method,
      headers: finalHeaders,
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: composed,
    });
  } catch (e) {
    // 客户端主动断开/取消，不归类为上游传输错误，直接抛出
    if (signal?.aborted) throw e;
    const msg = timeoutSignal.aborted ? `上游请求超时（${timeoutMs || config.requestTimeoutMs}ms）` : `上游网络异常: ${e.message}`;
    throw new UpstreamError(msg, { isTransport: true, cause: e });
  }
}

export async function upstreamJson(path, opts = {}) {
  const res = await upstreamFetch(path, opts);
  const text = await res.text();
  let json;
  try {
    json = JSON.parse(text);
  } catch {
    throw new UpstreamError(`上游返回非 JSON（${res.status}）`, { status: res.status, body: text.slice(0, 500) });
  }
  if (!res.ok) throw new UpstreamError(`上游 HTTP ${res.status}`, { status: res.status, body: json });
  if (json.code !== undefined && json.code !== 0) {
    throw new UpstreamError(`上游业务错误 ${json.code}: ${json.msg || ""}`, { code: json.code, body: json });
  }
  if (json.status_code !== undefined && json.status_code !== 0) {
    throw new UpstreamError(`上游状态错误 ${json.status_code}: ${json.status_desc || ""}`, { code: json.status_code, body: json });
  }
  return json;
}

/** 用指定账号或 cookie 校验登录态 */
export async function checkAuth(accountOrCookies) {
  let acc;
  if (Array.isArray(accountOrCookies)) {
    acc = { cookies: accountOrCookies, identity: { deviceId: "0", userAgent: "Mozilla/5.0", webId: "0", webTabId: "0" } };
  } else if (accountOrCookies && typeof accountOrCookies === "object") {
    acc = accountOrCookies;
  }
  try {
    const res = await upstreamFetch("/passport/account/info/v2/", {
      method: "GET",
      query: { account_sdk_source: "web", sdk_version: "2.2.11-doubao.0" },
      account: acc,
      timeoutMs: 15000,
    });
    if (res.status === 401 || res.status === 403) return { ok: false, reason: `HTTP ${res.status}` };
    const j = await res.json().catch(() => null);
    if (j?.data) {
      return {
        ok: true,
        uid: j.data.user_id_str || j.data.user_id,
        name: j.data.screen_name || j.data.name,
      };
    }
    return { ok: false, reason: "无 data 字段" };
  } catch (e) {
    return { ok: false, reason: e.message };
  }
}

/**
 * 探测指定账号的真实豆包工作额度余额。
 * 参考 magpie-doubao-work-auth：使用订阅额度汇总接口，返回 quota_remaining_amount。
 * 成功时同步写回账号存储；若遇到 auth 错误，自动将账号标记为 invalid。
 */
export async function fetchAccountCredits(account) {
  const acc = account || requireAccount();
  if (acc.enabled === false) throw new Error("账号已禁用，不能探测积分");
  const parseAmount = (v) => {
    if (v === null || v === undefined || v === "") return NaN;
    if (typeof v === "number") return v;
    return Number(String(v).replace(/[,\s]/g, ""));
  };
  try {
    const json = await upstreamJson("/alice/commerce/sale/subscription/quota/summary/", {
      account: acc,
      body: { product_line: "membership" },
      timeoutMs: 15000,
    });
    const data = json?.data || {};
    const rawNum = data.quota_remaining_amount ?? data.quota_balance_overview?.total_remaining_amount;
    const parsedRemain = parseAmount(rawNum);
    const credits = Number.isFinite(parsedRemain) ? Math.floor(parsedRemain) : null;
    const usage = Array.isArray(data.quota_blance_usage) ? data.quota_blance_usage : [];
    const parts = usage
      .map((g) => {
        const total = parseAmount(g?.total_amount);
        const used = parseAmount(g?.used_amount);
        if (!Number.isFinite(total)) return "";
        const remain = Number.isFinite(used) ? Math.max(0, total - used) : total;
        return `${g?.title || "额度"}剩余 ${Math.floor(remain)}/${Math.floor(total)}`;
      })
      .filter(Boolean);
    const note = parts.join("；");
    if (acc.id) {
      setAccountCredits(acc.id, credits, note);
    }
    return { credits, pendingTasks: 0, note };
  } catch (e) {
    if (acc.id && e instanceof UpstreamError && e.kind === "auth") {
      markAccountFailure(acc.id, e);
    }
    throw e;
  }
}
