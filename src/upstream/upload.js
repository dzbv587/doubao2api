/**
 * 图片输入的上游链路：拉取（data URL / 远程 URL，带 SSRF 防护）→ 缩放归一化（sharp）
 * → 上传豆包图片接口换取 TOS URI（带内存 LRU 缓存与并发去重）。
 *
 * 上传接口为 2026-12-23 实测确认的两步流程：
 *   1) POST /samantha/pages/upload_image（multipart：data + file_type）
 *   2) POST /alice/message/get_file_url（换完整 uri 与 CDN url）
 * 附件在 /chat/completion 中以 block_type 10052（type=1 图片）发送。
 */
import { createHash } from "node:crypto";
import dns from "node:dns/promises";
import net from "node:net";
import { config } from "../config.js";
import { buildQuery } from "./params.js";
import { UpstreamError } from "./client.js";
import { normalizeImage } from "./image.js";
import { ImageError, sniffImage, decodeBase64Image } from "../translate/media.js";
import { cookieHeader } from "../util.js";

const sha256 = (buf) => createHash("sha256").update(buf).digest("hex");

// ---------- SSRF 防护 ----------

function isPrivateIPv4(ip) {
  const parts = ip.split(".").map((n) => Number(n));
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return true;
  const [a, b] = parts;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 198 && (b === 18 || b === 19)) return true;
  if (a >= 224) return true;
  return false;
}

export function isPrivateAddress(ip) {
  const addr = String(ip || "").trim().toLowerCase().replace(/^\[|\]$/g, "");
  if (!addr) return true;
  const mapped = addr.startsWith("::ffff:") ? addr.slice(7) : addr;
  if (net.isIPv4(mapped)) return isPrivateIPv4(mapped);
  if (net.isIPv6(addr)) {
    if (addr === "::1" || addr === "::") return true;
    const first = parseInt(addr.split(":")[0] || "0", 16);
    if ((first & 0xfe00) === 0xfc00) return true; // fc00::/7 ULA
    if ((first & 0xffc0) === 0xfe80) return true; // fe80::/10 link-local
    if ((first & 0xff00) === 0xff00) return true; // ff00::/8 multicast
    return false;
  }
  return true;
}

async function assertPublicUrl(rawUrl) {
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new ImageError("图片 URL 非法", { code: "IMAGE_FETCH_FAILED", httpStatus: 400 });
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new ImageError("图片地址仅支持 http(s) 或 data:image/...;base64", {
      code: "IMAGE_FETCH_FAILED",
      httpStatus: 400,
    });
  }
  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  const rejectPrivate = () =>
    new ImageError("禁止访问内网或回环地址的图片 URL", { code: "IMAGE_FETCH_FAILED", httpStatus: 400 });
  if (host === "localhost" || host.endsWith(".localhost")) throw rejectPrivate();
  if (net.isIP(host)) {
    if (isPrivateAddress(host)) throw rejectPrivate();
    return parsed;
  }
  let addrs;
  try {
    addrs = await dns.lookup(host, { all: true, verbatim: true });
  } catch {
    throw new ImageError("图片域名解析失败", { code: "IMAGE_FETCH_FAILED", httpStatus: 502 });
  }
  if (!addrs.length || addrs.some((a) => isPrivateAddress(a.address))) throw rejectPrivate();
  return parsed;
}

async function fetchRemoteImage(url, { maxBytes, timeoutMs, signal }, redirectsLeft = 3) {
  await assertPublicUrl(url);
  const timeout = AbortSignal.timeout(Math.max(1, timeoutMs || 15000));
  const composed = signal ? AbortSignal.any([signal, timeout]) : timeout;
  let res;
  try {
    res = await fetch(url, {
      method: "GET",
      redirect: "manual",
      signal: composed,
      headers: { "User-Agent": "Mozilla/5.0 (compatible; doubao2api-image-fetch)", Accept: "image/*,*/*;q=0.8" },
    });
  } catch (e) {
    if (signal?.aborted) throw e;
    throw new ImageError("下载远程图片失败或超时", { code: "IMAGE_FETCH_FAILED", httpStatus: 502 });
  }
  if ([301, 302, 303, 307, 308].includes(res.status)) {
    const location = res.headers.get("location");
    if (!location || redirectsLeft <= 0) {
      throw new ImageError("图片 URL 重定向次数过多", { code: "IMAGE_FETCH_FAILED", httpStatus: 502 });
    }
    const next = new URL(location, url).toString();
    return fetchRemoteImage(next, { maxBytes, timeoutMs, signal }, redirectsLeft - 1);
  }
  if (!res.ok) {
    throw new ImageError(`远程图片下载失败（HTTP ${res.status}）`, {
      code: "IMAGE_FETCH_FAILED",
      httpStatus: 502,
    });
  }
  const declared = Number(res.headers.get("content-length") || 0);
  if (declared > maxBytes) {
    try {
      await res.body?.cancel?.();
    } catch {}
    throw new ImageError(`图片过大（超过 ${Math.round(maxBytes / 1024 / 1024)}MB 上限）`, {
      code: "IMAGE_TOO_LARGE",
      httpStatus: 413,
    });
  }
  if (!res.body) {
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length > maxBytes) {
      throw new ImageError(`图片过大（超过 ${Math.round(maxBytes / 1024 / 1024)}MB 上限）`, {
        code: "IMAGE_TOO_LARGE",
        httpStatus: 413,
      });
    }
    return buf;
  }
  const reader = res.body.getReader();
  const chunks = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value?.length || 0;
      if (total > maxBytes) {
        try {
          await reader.cancel();
        } catch {}
        throw new ImageError(`图片过大（超过 ${Math.round(maxBytes / 1024 / 1024)}MB 上限）`, {
          code: "IMAGE_TOO_LARGE",
          httpStatus: 413,
        });
      }
      if (value?.length) chunks.push(Buffer.from(value));
    }
  } catch (e) {
    if (e instanceof ImageError) throw e;
    if (signal?.aborted) throw e;
    throw new ImageError("读取远程图片失败或超时", { code: "IMAGE_FETCH_FAILED", httpStatus: 502 });
  }
  const buf = Buffer.concat(chunks, total);
  if (!buf.length) throw new ImageError("远程图片内容为空", { code: "IMAGE_FETCH_FAILED", httpStatus: 502 });
  return buf;
}

/** 读取图片原始字节（data URL 解码或远程 URL 拉取） */
export async function loadImageBytes(source, opts = {}) {
  const maxBytes = opts.maxBytes ?? config.imageMaxBytes;
  const timeoutMs = opts.timeoutMs ?? config.imageFetchTimeoutMs;
  const signal = opts.signal;
  if (source?.kind === "data") return decodeBase64Image(source.data, { maxBytes });
  if (source?.kind === "url") return fetchRemoteImage(source.url, { maxBytes, timeoutMs, signal });
  throw new ImageError("不支持的图片来源", { code: "IMAGE_INVALID_DATA" });
}

// ---------- 上传豆包图片接口 ----------

const UPLOAD_TIMEOUT_MS = 60000;

function uploadHeaders(account) {
  const cookie = cookieHeader(account.cookies);
  const csrf =
    (account.cookies || []).find((c) => c.name === "passport_csrf_token")?.value ||
    (account.cookies || []).find((c) => c.name === "passport_csrf_token_default")?.value ||
    "";
  return {
    "User-Agent":
      account.identity?.userAgent ||
      "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/147.0.0.0 Safari/537.36",
    Cookie: cookie,
    Origin: "https://www.doubao.com",
    Referer: "https://www.doubao.com/chat",
    "x-tt-passport-csrf-token": csrf,
    "Accept-Language": "zh-CN,zh;q=0.9",
  };
}

async function readJsonSafe(res) {
  const text = await res.text();
  try {
    return JSON.parse(text);
  } catch {
    return { _raw: text.slice(0, 300) };
  }
}

/**
 * 上传单张归一化后的图片，返回 { uri, cdnUrl, width, height, format, filename }。
 * uri 形如 "ocean-cloud-tos/pages_upload_image_xxx.png"，直接用于 10052 附件块。
 */
export async function uploadImage(
  buffer,
  { account, width = 0, height = 0, format = "png", filename = "", signal, _fetch = fetch } = {},
) {
  if (!account?.identity || !account?.cookies?.length) {
    throw new UpstreamError("图片上传缺少账号信息", { code: "NO_ACCOUNT", kind: "auth", httpStatus: 503 });
  }
  const qs = buildQuery(account.identity);
  const headers = uploadHeaders(account);
  const timeout = AbortSignal.timeout(UPLOAD_TIMEOUT_MS);
  const composed = signal ? AbortSignal.any([signal, timeout]) : timeout;
  const ext = format === "jpeg" ? "jpeg" : format;
  const name = filename || `image.${ext}`;

  const form = new FormData();
  form.append("data", new Blob([buffer], { type: `image/${ext}` }), name);
  form.append("file_type", ext);

  let upRes;
  try {
    upRes = await _fetch(`${config.baseUrl}/samantha/pages/upload_image?${qs}`, {
      method: "POST",
      headers,
      body: form,
      signal: composed,
    });
  } catch (e) {
    if (signal?.aborted) throw e;
    throw new ImageError("图片上传失败：网络异常或超时", { code: "IMAGE_UPLOAD_FAILED", httpStatus: 502 });
  }
  const upBody = await readJsonSafe(upRes);
  if (upRes.status !== 200 || upBody?.code !== 0 || !upBody?.data?.uri) {
    const codeNum = Number(upBody?.code);
    if (codeNum === 710022004 || codeNum === 710022002 || upRes.status === 401 || upRes.status === 403) {
      throw new UpstreamError(`图片上传失败（${upBody?.code ?? upRes.status}）：${upBody?.msg || "账号受限或登录态失效"}`, {
        status: upRes.status,
        code: upBody?.code,
        body: upBody,
      });
    }
    throw new ImageError(
      `图片上传失败（${upBody?.code ?? upRes.status}）：${upBody?.msg || "上游未返回有效 uri"}`,
      { code: "IMAGE_UPLOAD_FAILED", httpStatus: 502 },
    );
  }
  const shortUri = String(upBody.data.uri);

  // 第二步：换取完整 TOS uri 与 CDN url（附件块使用 get_file_url 返回的 uri，已实测可被模型识别）
  let fileUrlRes;
  try {
    fileUrlRes = await _fetch(`${config.baseUrl}/alice/message/get_file_url?${qs}`, {
      method: "POST",
      headers: { ...headers, "Content-Type": "application/json" },
      body: JSON.stringify({ uris: [shortUri], type: "image", format: ext, expire_second: 3600 }),
      signal: composed,
    });
  } catch (e) {
    if (signal?.aborted) throw e;
    throw new ImageError("图片上传失败：换取图片地址超时", { code: "IMAGE_UPLOAD_FAILED", httpStatus: 502 });
  }
  const fileUrlBody = await readJsonSafe(fileUrlRes);
  const fileInfo = fileUrlBody?.data?.file_urls?.[0];
  if (fileUrlRes.status !== 200 || fileUrlBody?.code !== 0 || !fileInfo) {
    throw new ImageError(
      `图片上传失败（换取图片地址 ${fileUrlBody?.code ?? fileUrlRes.status}）：${fileUrlBody?.msg || "无 file_urls"}`,
      { code: "IMAGE_UPLOAD_FAILED", httpStatus: 502 },
    );
  }
  return {
    uri: String(fileInfo.uri || `ocean-cloud-tos/${shortUri}`),
    cdnUrl: String(fileInfo.main_url || upBody.data.url || ""),
    width: Number(width) || 0,
    height: Number(height) || 0,
    format,
    filename: name,
  };
}

// ---------- URI 缓存（按账号 + 归一化内容 sha256） ----------

const uriCache = new Map();
const pendingUploads = new Map();

function cacheGet(key) {
  const entry = uriCache.get(key);
  if (!entry) return null;
  if (entry.expiresAt && Date.now() > entry.expiresAt) {
    uriCache.delete(key);
    return null;
  }
  uriCache.delete(key);
  uriCache.set(key, entry);
  return entry.value;
}

function cacheSet(key, value) {
  uriCache.delete(key);
  uriCache.set(key, {
    value,
    expiresAt: config.sessionTtlMs > 0 ? Date.now() + config.sessionTtlMs : 0,
  });
  const max = Math.max(1, config.imageCacheMax);
  while (uriCache.size > max) uriCache.delete(uriCache.keys().next().value);
}

export function clearImageCache() {
  uriCache.clear();
}

/**
 * 准备本轮图片附件：拉取 → 校验 → 归一化 → 上传/缓存。
 * 单张上传失败即中止（调用方错误不重试）；账号级错误以 UpstreamError(risk/rate/auth) 抛出，沿用现有 failover。
 */
export async function prepareAttachments(
  images,
  account,
  {
    signal,
    loadImage = loadImageBytes,
    normalize = normalizeImage,
    upload = uploadImage,
    maxConcurrency = 2,
  } = {},
) {
  const list = Array.isArray(images) ? images : [];
  if (!list.length) {
    return { attachments: [], stats: { requested: 0, uploaded: 0, cached: 0, bytes: 0, sentBytes: 0 } };
  }
  const prepared = new Array(list.length);
  const stats = { requested: list.length, uploaded: 0, cached: 0, bytes: 0, sentBytes: 0 };
  let next = 0;
  let failed = false;

  async function worker() {
    while (!failed) {
      const idx = next++;
      if (idx >= list.length) return;
      try {
        const raw = await loadImage(list[idx].source, {
          maxBytes: config.imageMaxBytes,
          timeoutMs: config.imageFetchTimeoutMs,
          signal,
        });
        stats.bytes += raw.length;
        sniffImage(raw);
        const norm = await normalize(raw, {
          maxEdge: config.imageMaxEdge,
          targetBytes: config.imageTargetBytes,
        });
        stats.sentBytes += norm.buffer.length;
        const digest = sha256(norm.buffer);
        const key = `${account?.id || ""}:${digest}`;
        const hit = cacheGet(key);
        if (hit) {
          stats.cached += 1;
          prepared[idx] = { attachment: hit, fromCache: true };
          continue;
        }
        let promise = pendingUploads.get(key);
        const creator = !promise;
        if (!promise) {
          promise = (async () => {
            const uploaded = await upload(norm.buffer, {
              account,
              width: norm.width,
              height: norm.height,
              format: norm.format,
              filename: `image-${idx + 1}.${norm.format === "jpeg" ? "jpeg" : norm.format}`,
              signal,
            });
            cacheSet(key, uploaded);
            return uploaded;
          })().finally(() => pendingUploads.delete(key));
          pendingUploads.set(key, promise);
        }
        const uploaded = await promise;
        if (creator) stats.uploaded += 1;
        else stats.cached += 1;
        prepared[idx] = { attachment: uploaded, fromCache: !creator };
      } catch (e) {
        failed = true;
        throw e;
      }
    }
  }

  const n = Math.min(Math.max(1, maxConcurrency), list.length);
  await Promise.all(Array.from({ length: n }, () => worker()));

  return {
    attachments: prepared.map((p) => p.attachment),
    stats,
  };
}
