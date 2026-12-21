/**
 * 豆包扫码登录（网页版同源 passport 流程）。
 *
 * 链路：
 *   1. GET  www.doubao.com/passport/safe/csrf_token/?aid=497858
 *      → 下发 passport_csrf_token
 *   2. GET  www.doubao.com/passport/web/get_qrcode/?aid=497858&next=https://www.doubao.com
 *      → data.qrcode (base64 png) / data.token / data.expire_time（unix 秒）
 *   3. GET  www.doubao.com/passport/web/check_qrconnect/?token=xxx&next=...&aid=497858
 *      → new / scanned / confirmed(带 redirect_url) / expired / refused
 *   4. 手机豆包 App 确认后，跟随 redirect_url 获取 sessionid 等登录 cookie
 */
import { randomUUID } from "node:crypto";
import { CookieJar } from "./cookiejar.js";

const WWW_BASE = "https://www.doubao.com";
const QR_AID = "497858";
const QR_NEXT = "https://www.doubao.com/";

async function warmUpHome(jar) {
  let url = `${WWW_BASE}/`;
  for (let hop = 0; hop < 4; hop++) {
    const r = await fetch(url, {
      headers: baseHeaders(jar, { Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8" }),
      redirect: "manual",
    });
    jar.absorb(r, ".doubao.com");
    const loc = r.headers.get("location");
    try {
      await r.body?.cancel();
    } catch {}
    if (!loc) break;
    url = new URL(loc, url).toString();
  }
}

function csrfOf(jar, json) {
  return (
    json?.data?.passport_csrf_token ||
    jar.get("passport_csrf_token") ||
    jar.get("passport_csrf_token_default") ||
    ""
  );
}

const UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/147.0.0.0 Safari/537.36";

/** 扫码会话内存表：token -> { jar, createdAt, expireAt, deviceId } */
const sessions = new Map();
const SESSION_TTL = 10 * 60 * 1000;

function qs(extra = {}) {
  const p = {
    aid: QR_AID,
    pkg_type: "release_version",
    version_code: "20800",
    device_platform: "web",
    language: "zh",
    region: "CN",
    sys_region: "CN",
    next: QR_NEXT,
    ...extra,
  };
  const sp = new URLSearchParams();
  for (const [k, v] of Object.entries(p)) if (v != null && v !== "") sp.set(k, String(v));
  return sp.toString();
}

function baseHeaders(jar, extra = {}) {
  return {
    "User-Agent": UA,
    Accept: "application/json, text/plain, */*",
    Referer: "https://www.doubao.com/",
    "Accept-Language": "zh-CN,zh;q=0.9",
    ...(jar.header() ? { Cookie: jar.header() } : {}),
    ...extra,
  };
}

async function passportFetch(jar, url, extraHeaders = {}) {
  const res = await fetch(url, { headers: baseHeaders(jar, extraHeaders), redirect: "manual" });
  jar.absorb(res, ".doubao.com");
  return res;
}

function parseExpireAt(expireTime, fallbackMs = 60 * 1000) {
  const n = Number(expireTime);
  if (!Number.isFinite(n) || n <= 0) return Date.now() + fallbackMs;
  // 上游 expire_time 为 Unix 秒时间戳
  return n > 1e12 ? n : n * 1000;
}

function gcSessions() {
  const now = Date.now();
  for (const [k, v] of sessions) if (now - v.createdAt > SESSION_TTL) sessions.delete(k);
}

/**
 * 创建扫码会话，返回二维码。
 * @returns {{ token, qrcode, expireAt, indexUrl }}
 */
export async function createQrSession({ deviceId } = {}) {
  gcSessions();
  const jar = new CookieJar();
  const devId = deviceId || String(Math.floor(Math.random() * 1e15));

  // 先访问首页（跟随 302 拿 ttwid 等基础 Cookie）、获取 CSRF，再取扫码 token
  try {
    await warmUpHome(jar);
  } catch {}
  const csrfRes = await passportFetch(jar, `${WWW_BASE}/passport/safe/csrf_token/?${qs()}`);
  const csrfJson = await csrfRes.json().catch(() => null);
  const csrf = csrfOf(jar, csrfJson);
  if (!csrf && process.env.DOB_QR_DEBUG === "1") {
    console.log("[qr-debug] csrf missing", csrfRes.status);
  }

  const res = await passportFetch(jar, `${WWW_BASE}/passport/web/get_qrcode/?${qs()}`);
  let json;
  try {
    json = await res.json();
  } catch {
    throw new Error(`获取二维码失败: 上游返回非 JSON（HTTP ${res.status}）`);
  }
  if (json?.data?.error_code !== 0) {
    throw new Error(`获取二维码失败: ${json?.data?.description || json?.message || "unknown"}`);
  }

  const d = json.data;
  const expireAt = parseExpireAt(d.expire_time);
  sessions.set(d.token, {
    jar,
    csrf,
    createdAt: Date.now(),
    expireAt,
    deviceId: devId,
  });

  return {
    token: d.token,
    qrcode: d.qrcode,
    expireAt,
    indexUrl: d.qrcode_index_url || d.index_url,
  };
}

/**
 * 轮询扫码状态。
 * @returns {{ status, cookies?, userInfo?, message }}
 */
export async function pollQrSession(token) {
  const sess = sessions.get(token);
  if (!sess) return { status: "expired", message: "扫码会话不存在或已过期，请刷新二维码" };
  if (Date.now() > sess.expireAt) {
    sessions.delete(token);
    return { status: "expired", message: "二维码已过期，请刷新" };
  }

  const pollCookie = sess.jar.header();
  const csrfHeaders = sess.csrf ? { "x-tt-passport-csrf-token": sess.csrf } : {};

  const res = await fetch(`${WWW_BASE}/passport/web/check_qrconnect/?${qs({ token })}`, {
    headers: {
      "User-Agent": UA,
      Accept: "application/json, text/plain, */*",
      Referer: "https://www.doubao.com/",
      Origin: "https://www.doubao.com",
      ...(pollCookie ? { Cookie: pollCookie } : {}),
      ...csrfHeaders,
    },
  });
  sess.jar.absorb(res, ".doubao.com");

  let json;
  try {
    json = await res.json();
  } catch {
    return { status: "error", message: "上游返回非 JSON" };
  }

  const d = json?.data || {};
  const status = d.status || "unknown";
  if (process.env.DOB_QR_DEBUG === "1") {
    console.log(
      "[qr-debug] poll",
      JSON.stringify({
        status,
        error_code: d.error_code,
        description: d.description,
        hasRedirect: Boolean(d.redirect_url),
        cookieNames: sess.jar.toArray().map((c) => c.name),
      }),
    );
  }

  if (status === "new" || status === "scanning" || status === "scanned") {
    return { status, message: d.description || "" };
  }

  if (status === "expired") {
    sessions.delete(token);
    return { status: "expired", message: "二维码已过期，请刷新" };
  }

  if (status === "canceled" || status === "refused") {
    sessions.delete(token);
    return { status: "canceled", message: "已取消登录" };
  }

  // 确认登录：跟随 redirect_url 捞登录态（可能跨多跳，逐跳吸收 Set-Cookie）
  if (status === "confirmed" || status === "success") {
    let nextUrl = d.redirect_url || "";
    for (let hop = 0; nextUrl && hop < 6 && !sess.jar.hasSession(); hop++) {
      try {
        const absUrl = new URL(nextUrl, WWW_BASE).toString();
        const r2 = await fetch(absUrl, {
          headers: { "User-Agent": UA, Referer: "https://www.doubao.com/", Cookie: sess.jar.header() },
          redirect: "manual",
        });
        sess.jar.absorb(r2, ".doubao.com");
        if (process.env.DOB_QR_DEBUG === "1") {
          console.log("[qr-debug] redirect hop", hop, absUrl, "http", r2.status, "cookieNames", sess.jar.toArray().map((c) => c.name));
        }
        const loc = r2.headers.get("location");
        nextUrl = loc ? new URL(loc, absUrl).toString() : "";
      } catch (e) {
        if (process.env.DOB_QR_DEBUG === "1") console.log("[qr-debug] redirect error", e.message);
        break;
      }
    }

    if (!sess.jar.hasSession()) {
      // 再试一次：直接用 jar 访问主站，让服务端补发
      try {
        const r3 = await fetch(`${WWW_BASE}/chat/`, {
          headers: { "User-Agent": UA, Cookie: sess.jar.header() },
          redirect: "manual",
        });
        sess.jar.absorb(r3, ".doubao.com");
      } catch {}
    }

    if (process.env.DOB_QR_DEBUG === "1") {
      console.log(
        "[qr-debug] confirm",
        JSON.stringify({
          cookieNames: sess.jar.toArray().map((c) => c.name),
          hasSession: sess.jar.hasSession(),
        }),
      );
    }

    if (!sess.jar.hasSession()) {
      return {
        status: "confirmed_no_cookie",
        message: "扫码已确认，但没拿到登录态，请重试或改用凭证导入",
      };
    }

    sessions.delete(token);
    return {
      status: "success",
      cookies: sess.jar.toArray(),
      deviceId: sess.deviceId,
    };
  }

  if (d.error_code !== undefined && d.error_code !== null && Number(d.error_code) !== 0) {
    return {
      status: "error",
      code: d.error_code,
      message: d.description || d.message || `扫码状态查询失败（${d.error_code}）`,
    };
  }

  return { status, message: d.description || "" };
}

/** 用 cookie 查账号信息，顺便验证登录态 */
export async function fetchUserInfo(cookies) {
  const jar = new CookieJar(cookies);
  const res = await fetch(
    `${WWW_BASE}/passport/account/info/v2/?${qs({
      account_sdk_source: "web",
      sdk_version: "2.2.11-doubao.0",
    })}`,
    { headers: { "User-Agent": UA, Cookie: jar.header(), Referer: "https://www.doubao.com/" } },
  );
  const json = await res.json().catch(() => null);
  if (!json?.data) return null;
  const d = json.data;
  return {
    uid: d.user_id_str || d.user_id || null,
    name: d.screen_name || d.name || null,
    avatar: d.avatar_url || null,
  };
}
