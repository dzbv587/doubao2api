/**
 * HTTP 服务：静态站点 + 登录 + 管理 API + 三套协议端点。
 *
 * 鉴权三条线：
 *   登录接口  /api/auth/**   → 用户名密码换 session
 *   管理 API  /api/admin/**  → session（部分接口要求 admin 角色）
 *   协议端点  /v1/**         → API Key（Authorization: Bearer / x-api-key）
 */
import http from "node:http";
import { once } from "node:events";
import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { config } from "./config.js";
import { log } from "./logger.js";
import { startTrace, listTraces, summarizeTraces } from "./trace.js";
import { listModels } from "./upstream/models.js";
import { checkAuth, fetchAccountCredits } from "./upstream/client.js";
import { verifyKey, recordUsage, listKeys, createKey, deleteKey, setKeyEnabled } from "./store/apikeys.js";
import {
  listAccounts,
  getActiveAccount,
  getAccount,
  getStrategy,
  setStrategy,
  getCreditsSummary,
  setActiveAccount,
  setAccountCredits,
  restoreAccount,
  removeAccount,
  upsertAccount,
  setAccountEnabled,
} from "./store/accounts.js";
import { listUsers, createUser, deleteUser, setPassword, setRole, findById, countAdmins } from "./store/users.js";
import { createQrSession, pollQrSession, fetchUserInfo } from "./auth/qrlogin.js";
import { importWorkClient } from "./auth/workclient.js";
import {
  login as doLogin,
  logout as doLogout,
  currentUser,
  requireAdmin,
  tokenFromRequest,
  revokeUserSessions,
  SESSION_TTL,
} from "./auth/session.js";
import { makeModelList, makeError } from "./translate/response.js";
import { handleChatCompletions } from "./protocols/openai-chat.js";
import { handleResponses } from "./protocols/openai-responses.js";
import { handleAnthropicMessages } from "./protocols/anthropic.js";
import { resolveSessionKey } from "./store/conversations.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.resolve(__dirname, "..", "public");
const MAX_BODY = 16 * 1024 * 1024;

// ---------- 工具 ----------

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on("data", (c) => {
      size += c.length;
      if (size > MAX_BODY) {
        reject(new Error("请求体过大"));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      if (!raw) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(new Error("请求体不是合法 JSON"));
      }
    });
    req.on("error", reject);
  });
}

function sendJson(res, status, obj, extraHeaders = {}) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(body),
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Headers": "*",
    "Access-Control-Allow-Methods": "GET,POST,PUT,DELETE,PATCH,OPTIONS",
    "Access-Control-Expose-Headers": "x-doubao-conversation-id",
    ...extraHeaders,
  });
  res.end(body);
}

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
};

function serveStatic(res, relPath) {
  const full = path.join(PUBLIC_DIR, relPath);
  if (!full.startsWith(PUBLIC_DIR)) {
    res.writeHead(403);
    return res.end("forbidden");
  }
  fs.readFile(full, (err, buf) => {
    if (err) {
      res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
      return res.end("404");
    }
    res.writeHead(200, {
      "Content-Type": MIME[path.extname(full)] || "application/octet-stream",
      "Cache-Control": "no-store, no-cache, must-revalidate, max-age=0",
    });
    res.end(buf);
  });
}

function cors(req, res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Headers", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET,POST,PUT,DELETE,PATCH,OPTIONS");
  res.setHeader("Access-Control-Expose-Headers", "x-doubao-conversation-id");
  if (req.method === "OPTIONS") {
    res.writeHead(204);
    res.end();
    return true;
  }
  return false;
}

function authApiKey(req) {
  const auth = req.headers.authorization || "";
  const bearer = auth.startsWith("Bearer ") ? auth.slice(7).trim() : "";
  const xkey = String(req.headers["x-api-key"] || "").trim();
  const plain = bearer || xkey;
  return { plain, ...verifyKey(plain) };
}

function sessionCookie(token) {
  return `dob_session=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${Math.floor(SESSION_TTL / 1000)}`;
}

// ---------- 协议端点 ----------

async function handleProtocol(req, res, kind) {
  const auth = authApiKey(req);
  if (!auth.ok) {
    if (kind === "anthropic") {
      return sendJson(res, 401, { type: "error", error: { type: "authentication_error", message: auth.reason } });
    }
    return sendJson(res, 401, makeError(auth.reason, { type: "invalid_request_error", code: "invalid_api_key", status: 401 }));
  }

  let payload;
  try {
    payload = await readBody(req);
  } catch (e) {
    if (res.destroyed) return;
    return sendJson(res, 400, makeError(e.message, { type: "invalid_request_error", status: 400 }));
  }

  if (res.destroyed) return;
  const abort = new AbortController();
  res.once("close", () => {
    if (!res.writableFinished) abort.abort();
  });

  const usage = recordUsage(auth.record.id);
  if (usage.over) {
    return sendJson(res, 429, makeError("已超出该 Key 的每日额度", { type: "rate_limit_error", code: "quota_exceeded", status: 429 }));
  }

  const trace = startTrace({
    protocol: kind,
    path: String(req.url || "").split("?")[0],
    modelRequested: payload?.model ?? null,
    stream: Boolean(payload?.stream),
    messages: Array.isArray(payload?.messages)
      ? payload.messages.length
      : Array.isArray(payload?.input)
        ? payload.input.length
        : 0,
    toolsRequested: Array.isArray(payload?.tools)
      ? payload.tools.length
      : Array.isArray(payload?.functions)
        ? payload.functions.length
        : 0,
  });

  const rawCidHeader = String(req.headers["x-doubao-conversation-id"] || "").trim();
  const keepHeader = String(req.headers["x-doubao-keep-conversation"] || "").trim().toLowerCase();
  const isNewReusable = rawCidHeader.toLowerCase() === "new";
  const conversationId = isNewReusable ? "" : rawCidHeader;
  const keepConversation = Boolean(conversationId) || isNewReusable || ["1", "true", "yes"].includes(keepHeader);

  // 自动会话复用（S06）：仅在未显式使用 x-doubao-conversation-id 时启用
  let sessionKey = "";
  if (!rawCidHeader) {
    const resolvedSession = resolveSessionKey({ headers: req.headers, payload, apiKey: auth.plain });
    sessionKey = resolvedSession.key;
    trace.update({
      sessionKey: sessionKey.length > 80 ? sessionKey.slice(0, 80) : sessionKey,
      sessionKeySource: resolvedSession.source,
    });
  }

  const protoOpts = { signal: abort.signal, conversationId, keepConversation, trace, sessionKey };

  let result;
  try {
    if (kind === "chat") result = await handleChatCompletions(payload, protoOpts);
    else if (kind === "responses") result = await handleResponses(payload, protoOpts);
    else result = await handleAnthropicMessages(payload, protoOpts);
  } catch (e) {
    if (abort.signal.aborted) {
      trace.finish({ status: "aborted" });
      return;
    }
    trace.finish({ status: "error", httpStatus: 500, error: e.message });
    log.error("协议处理异常:", e?.stack || e.message);
    return sendJson(res, 500, makeError(e.message, { type: "server_error", status: 500 }));
  }

  if (abort.signal.aborted) {
    trace.finish({ status: "aborted" });
    return;
  }
  if (result.error) {
    const { status = 400, body } = result.error;
    const errMsg = body?.error?.message || body?.message || "请求失败";
    trace.finish({ status: "error", httpStatus: status, error: errMsg });
    return sendJson(res, status, body);
  }

  const respHeaders = {};
  if (result.conversationId) {
    respHeaders["x-doubao-conversation-id"] = String(result.conversationId);
  }

  if (result.stream) {
    trace.update({ responseModel: result.model || null, conversationId: result.conversationId || null });
    res.writeHead(200, {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Expose-Headers": "x-doubao-conversation-id",
      ...respHeaders,
    });
    let chunks = 0;
    let bytes = 0;
    try {
      for await (const chunk of result.sse()) {
        if (abort.signal.aborted) break;
        chunks++;
        bytes += typeof chunk === "string" ? Buffer.byteLength(chunk) : chunk?.length || 0;
        if (!res.write(chunk)) await once(res, "drain", { signal: abort.signal });
      }
      trace.finish({ status: abort.signal.aborted ? "aborted" : "ok", chunks, bytes });
    } catch (e) {
      if (!abort.signal.aborted) log.error("流式转发异常:", e.message);
      trace.finish({
        status: abort.signal.aborted ? "aborted" : "error",
        error: abort.signal.aborted ? undefined : e.message,
        chunks,
        bytes,
      });
    }
    if (!res.destroyed) res.end();
    return;
  }

  trace.finish({ status: "ok", httpStatus: 200 });
  sendJson(res, 200, result.body, respHeaders);
}

// ---------- 登录 ----------

async function handleAuth(req, res, path) {
  if (path === "/api/auth/login" && req.method === "POST") {
    const body = await readBody(req).catch(() => ({}));
    const username = String(body.username || "").trim();
    const password = String(body.password || "");
    if (!username || !password) return sendJson(res, 400, { error: "请输入用户名和密码" });

    const result = doLogin(username, password);
    if (!result) return sendJson(res, 401, { error: "用户名或密码错误" });

    log.info(`用户登录：${result.user.username}（${result.user.role}）`);
    return sendJson(res, 200, { ok: true, user: result.user }, { "Set-Cookie": sessionCookie(result.token) });
  }

  if (path === "/api/auth/logout" && req.method === "POST") {
    const token = tokenFromRequest(req);
    if (token) doLogout(token);
    return sendJson(res, 200, { ok: true }, { "Set-Cookie": "dob_session=; Path=/; Max-Age=0" });
  }

  if (path === "/api/auth/me" && req.method === "GET") {
    const u = currentUser(req);
    if (!u) return sendJson(res, 401, { error: "未登录" });
    return sendJson(res, 200, { user: { id: u.id, username: u.username, role: u.role, createdAt: u.createdAt, lastLoginAt: u.lastLoginAt } });
  }

  return sendJson(res, 404, { error: `未知接口 ${path}` });
}

// ---------- 管理 API ----------

async function handleAdmin(req, res, path) {
  const me = currentUser(req);
  if (!me) return sendJson(res, 401, { error: "未登录" });
  const isAdmin = me.role === "admin";

  /* ---- 轻量请求轨迹（内存最近 N 条，不含正文/凭据；可选脱敏抓包预览） ---- */
  if (path === "/api/admin/traces" && req.method === "GET") {
    let limit = 20;
    let sessionKey = "";
    try {
      const sp = new URL(req.url, "http://localhost").searchParams;
      const q = sp.get("limit");
      if (q != null) limit = Number(q) || 20;
      sessionKey = String(sp.get("session") || "").trim().slice(0, 80);
    } catch {}
    return sendJson(res, 200, {
      traces: listTraces(limit, { sessionKey }),
      stats: summarizeTraces(),
      payloadEnabled: Boolean(config.tracePayload),
      payloadTtlMs: config.tracePayloadTtlMs,
      sessionKey: sessionKey || null,
    });
  }

  /* ---- 概览 ---- */
  if (path === "/api/admin/overview" && req.method === "GET") {
    const accounts = listAccounts();
    const active = getActiveAccount();
    const auth = active
      ? await checkAuth(active).catch((e) => ({ ok: false, reason: e.message }))
      : { ok: false, reason: accounts.length ? "没有启用的账号" : "无账号" };
    return sendJson(res, 200, {
      me: { id: me.id, username: me.username, role: me.role },
      accounts,
      activeId: active?.id || null,
      strategy: getStrategy(),
      creditsSummary: getCreditsSummary(),
      auth,
      keys: listKeys(),
      users: isAdmin ? listUsers() : undefined,
      endpoint: {
        openai: `http://${config.host}:${config.port}/v1`,
        anthropic: `http://${config.host}:${config.port}`,
        models: `http://${config.host}:${config.port}/v1/models`,
      },
    });
  }

  /* ---- 改自己的密码 ---- */
  if (path === "/api/admin/password" && req.method === "POST") {
    const body = await readBody(req).catch(() => ({}));
    try {
      setPassword(me.id, body.password);
      revokeUserSessions(me.id);
      return sendJson(res, 200, { ok: true }, { "Set-Cookie": "dob_session=; Path=/; Max-Age=0" });
    } catch (e) {
      return sendJson(res, 400, { error: e.message });
    }
  }

  /* ---- 用户管理（仅 admin） ---- */
  if (path === "/api/admin/users" && req.method === "GET") {
    if (!isAdmin) return sendJson(res, 403, { error: "需要管理员权限" });
    return sendJson(res, 200, { users: listUsers() });
  }

  if (path === "/api/admin/users" && req.method === "POST") {
    if (!isAdmin) return sendJson(res, 403, { error: "需要管理员权限" });
    const body = await readBody(req).catch(() => ({}));
    try {
      const u = createUser({ username: body.username, password: body.password, role: body.role });
      log.info(`管理员 ${me.username} 创建用户 ${u.username}`);
      return sendJson(res, 200, u);
    } catch (e) {
      return sendJson(res, 400, { error: e.message });
    }
  }

  const userMatch = path.match(/^\/api\/admin\/users\/([^/]+)(\/password)?$/);
  if (userMatch) {
    if (!isAdmin) return sendJson(res, 403, { error: "需要管理员权限" });
    const id = userMatch[1];

    if (req.method === "DELETE" && !userMatch[2]) {
      try {
        if (id === me.id) return sendJson(res, 400, { error: "不能删除自己" });
        deleteUser(id);
        revokeUserSessions(id);
        return sendJson(res, 200, { ok: true });
      } catch (e) {
        return sendJson(res, 400, { error: e.message });
      }
    }

    if (req.method === "POST" && userMatch[2]) {
      const body = await readBody(req).catch(() => ({}));
      try {
        setPassword(id, body.password);
        revokeUserSessions(id);
        return sendJson(res, 200, { ok: true });
      } catch (e) {
        return sendJson(res, 400, { error: e.message });
      }
    }

    if (req.method === "PATCH" && !userMatch[2]) {
      const body = await readBody(req).catch(() => ({}));
      try {
        setRole(id, body.role);
        revokeUserSessions(id);
        return sendJson(res, 200, { ok: true });
      } catch (e) {
        return sendJson(res, 400, { error: e.message });
      }
    }
  }

  /* ---- 扫码（登录豆包账号，属于系统内功能） ---- */
  if (path === "/api/admin/qr" && req.method === "POST") {
    try {
      return sendJson(res, 200, await createQrSession({}));
    } catch (e) {
      return sendJson(res, 502, { error: e.message });
    }
  }

  const qrMatch = path.match(/^\/api\/admin\/qr\/([^/]+)$/);
  if (qrMatch && req.method === "GET") {
    try {
      const r = await pollQrSession(decodeURIComponent(qrMatch[1]));
      if (r.status === "success") {
        const userInfo = await fetchUserInfo(r.cookies);
        const identity = {
          deviceId: r.deviceId,
          webId: String(Date.now()),
          webTabId: randomUUID(),
          userAgent:
            "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/147.0.0.0 Safari/537.36",
          capturedAt: Date.now(),
        };
        const acc = upsertAccount({ cookies: r.cookies, identity, userInfo, name: userInfo?.name });
        return sendJson(res, 200, { status: "success", account: { ...acc, cookies: undefined } });
      }
      return sendJson(res, 200, r);
    } catch (e) {
      return sendJson(res, 502, { error: e.message });
    }
  }

  /* ---- 账号 ---- */
  if (path === "/api/admin/accounts" && req.method === "GET") {
    return sendJson(res, 200, {
      accounts: listAccounts(),
      activeId: getActiveAccount()?.id || null,
      strategy: getStrategy(),
      creditsSummary: getCreditsSummary(),
    });
  }

  if (path === "/api/admin/accounts/strategy" && req.method === "PUT") {
    const body = await readBody(req).catch(() => ({}));
    try {
      const strategy = setStrategy(body.strategy);
      log.info(`用户 ${me.username} 切换账号调度策略：${strategy}`);
      return sendJson(res, 200, { ok: true, strategy });
    } catch (e) {
      return sendJson(res, 400, { error: e.message });
    }
  }

  /* ---- 从本机豆包工作客户端读取 Cookie 并导入 ---- */
  if (path === "/api/admin/accounts/import-client" && req.method === "POST") {
    try {
      const body = await readBody(req).catch(() => ({}));
      const r = await importWorkClient({
        userDataDir: body.userDataDir || undefined,
        profile: body.profile || "auto",
      });
      const acc = upsertAccount({
        name: `${r.userInfo.name}（豆包工作客户端）`,
        cookies: r.cookies,
        identity: r.identity,
        userInfo: r.userInfo,
      });
      log.info(`用户 ${me.username} 从豆包工作客户端导入账号：${acc.name}（profile=${r.profile}，cookies=${r.cookies.length}）`);
      return sendJson(res, 200, {
        ok: true,
        account: { ...acc, cookies: undefined },
        profile: r.profile,
        cookieCount: r.cookies.length,
      });
    } catch (e) {
      return sendJson(res, 400, { error: e.message });
    }
  }

  const accMatch = path.match(/^\/api\/admin\/accounts\/([^/]+)(\/(activate|refresh-credits|restore|credits))?$/);
  if (accMatch) {
    const id = accMatch[1];
    const sub = accMatch[3] || "";

    if (req.method === "POST" && sub === "activate") {
      try {
        setActiveAccount(id);
        return sendJson(res, 200, { ok: true });
      } catch (e) {
        return sendJson(res, String(e.message).includes("禁用") ? 400 : 404, { error: e.message });
      }
    }

    if (req.method === "PATCH" && !sub) {
      const body = await readBody(req).catch(() => ({}));
      try {
        const updated = setAccountEnabled(id, Boolean(body.enabled));
        log.info(`用户 ${me.username} ${updated.enabled ? "启用" : "禁用"}账号：${updated.name}`);
        return sendJson(res, 200, { ok: true, account: { ...updated, cookies: undefined } });
      } catch (e) {
        return sendJson(res, e.message === "账号不存在" ? 404 : 400, { error: e.message });
      }
    }

    if (req.method === "POST" && sub === "refresh-credits") {
      const acc = getAccount(id);
      if (!acc) return sendJson(res, 404, { error: "账号不存在" });
      if (acc.enabled === false) return sendJson(res, 400, { error: "账号已禁用，不能探测积分" });
      try {
        const info = await fetchAccountCredits(acc);
        const latest = listAccounts().find((a) => a.id === id) || null;
        return sendJson(res, 200, { ok: true, ...info, account: latest });
      } catch (e) {
        return sendJson(res, e.httpStatus || 502, { error: e.message, kind: e.kind || "upstream" });
      }
    }

    if ((req.method === "PATCH" || req.method === "PUT") && sub === "credits") {
      const body = await readBody(req).catch(() => ({}));
      try {
        const updated = setAccountCredits(id, body.credits, body.note);
        return sendJson(res, 200, { ok: true, account: { ...updated, cookies: undefined } });
      } catch (e) {
        return sendJson(res, e.message === "账号不存在" ? 404 : 400, { error: e.message });
      }
    }

    if (req.method === "POST" && sub === "restore") {
      try {
        const restored = restoreAccount(id);
        log.info(`用户 ${me.username} 恢复账号状态：${restored.name}`);
        return sendJson(res, 200, { ok: true, account: { ...restored, cookies: undefined } });
      } catch (e) {
        return sendJson(res, 404, { error: e.message });
      }
    }

    if (req.method === "DELETE" && !sub) {
      removeAccount(id);
      return sendJson(res, 200, { ok: true });
    }
  }

  /* ---- API Key ---- */
  if (path === "/api/admin/keys" && req.method === "GET") {
    return sendJson(res, 200, { keys: listKeys() });
  }
  if (path === "/api/admin/keys" && req.method === "POST") {
    const body = await readBody(req).catch(() => ({}));
    return sendJson(res, 200, createKey({ name: body.name, quotaPerDay: body.quotaPerDay }));
  }

  const keyMatch = path.match(/^\/api\/admin\/keys\/([^/]+)$/);
  if (keyMatch) {
    if (req.method === "DELETE") {
      deleteKey(keyMatch[1]);
      return sendJson(res, 200, { ok: true });
    }
    if (req.method === "PATCH") {
      const body = await readBody(req).catch(() => ({}));
      setKeyEnabled(keyMatch[1], body.enabled);
      return sendJson(res, 200, { ok: true });
    }
  }

  return sendJson(res, 404, { error: `未知管理接口 ${req.method} ${path}` });
}

// ---------- server ----------

export function createServer() {
  return http.createServer(async (req, res) => {
    const url = new URL(req.url, `http://${req.headers.host || "localhost"}`);
    const pathname = url.pathname.replace(/\/+$/, "") || "/";

    if (cors(req, res)) return;

    try {
      if (pathname === "/health") {
        return sendJson(res, 200, { ok: true, service: "doubao2api", version: "0.4.0" });
      }

      if (pathname.startsWith("/api/auth/")) return await handleAuth(req, res, pathname);
      if (pathname.startsWith("/api/")) return await handleAdmin(req, res, pathname);

      if (pathname === "/v1/models" && req.method === "GET") {
        const auth = authApiKey(req);
        if (!auth.ok) return sendJson(res, 401, makeError(auth.reason, { code: "invalid_api_key", status: 401 }));
        return sendJson(res, 200, makeModelList(await listModels()));
      }
      if (pathname === "/v1/chat/completions" && req.method === "POST") return await handleProtocol(req, res, "chat");
      if (pathname === "/v1/responses" && req.method === "POST") return await handleProtocol(req, res, "responses");
      if (pathname === "/v1/messages" && req.method === "POST") return await handleProtocol(req, res, "anthropic");

      if (pathname === "/" || pathname === "/login" || pathname === "/admin") return serveStatic(res, "index.html");
      if (pathname.startsWith("/static/")) return serveStatic(res, pathname.slice("/static/".length));

      if (req.method === "GET" && !pathname.startsWith("/v1")) {
        const ext = path.extname(pathname);
        if (ext) return serveStatic(res, pathname.slice(1));
        return serveStatic(res, "index.html");
      }

      return sendJson(res, 404, { error: `未知路由 ${req.method} ${pathname}` });
    } catch (e) {
      log.error("未捕获异常:", e?.stack || e.message);
      if (!res.headersSent) sendJson(res, 500, { error: e.message || "内部错误" });
      else res.end();
    }
  });
}
