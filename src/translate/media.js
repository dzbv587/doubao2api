/**
 * 协议无关的图片抽取与校验（OpenAI Chat / Anthropic Messages / OpenAI Responses）。
 *
 * - extractImages() 只抽取「最后一条 user 消息」中的图片作为本轮附件（最多 imageMaxCount 张），
 *   历史其他 user 消息中的图片计入 historyImageCount 并仍以 [图片] 占位保留在提示词中。
 * - 同时返回 imageKeys（按原始 messages 下标），供会话复用计划把图片摘要混入对应用户输入的哈希。
 * - 本模块不依赖 sharp / 网络，只做 URL 解析、base64 解码前校验与 magic number 判断。
 */
import { createHash } from "node:crypto";

const ALLOWED_MEDIA_TYPES = new Set(["image/png", "image/jpeg", "image/jpg", "image/webp", "image/gif"]);

export class ImageError extends Error {
  constructor(message, { code = "IMAGE_INVALID_DATA", httpStatus = 400 } = {}) {
    super(message);
    this.name = "ImageError";
    this.code = code;
    this.httpStatus = httpStatus;
    this.kind = "image";
    this.isImage = true;
    this.retryable = false;
    this.displayMessage = message;
  }
}

/** 解析 data:image/...;base64,...，返回 { mediaType, data }（data 为 base64 文本） */
export function parseDataUrl(url) {
  const raw = String(url || "");
  if (!/^data:/i.test(raw)) throw new ImageError("图片 data URL 格式非法", { code: "IMAGE_INVALID_DATA" });
  const comma = raw.indexOf(",");
  if (comma < 0) throw new ImageError("图片 data URL 缺少内容分隔符", { code: "IMAGE_INVALID_DATA" });
  const meta = raw.slice(5, comma).split(";").map((s) => s.trim()).filter(Boolean);
  const mediaType = String(meta[0] || "").toLowerCase();
  const isBase64 = meta.slice(1).some((s) => s.toLowerCase() === "base64");
  if (!ALLOWED_MEDIA_TYPES.has(mediaType)) {
    throw new ImageError("不支持的图片类型（仅支持 PNG/JPEG/WebP/GIF）", {
      code: "IMAGE_UNSUPPORTED_FORMAT",
      httpStatus: 415,
    });
  }
  if (!isBase64) throw new ImageError("图片 data URL 必须使用 base64 编码", { code: "IMAGE_INVALID_DATA" });
  const data = raw.slice(comma + 1);
  if (!data) throw new ImageError("图片 data URL 内容为空", { code: "IMAGE_INVALID_DATA" });
  return { mediaType, data };
}

/** 校验并解码 base64 图片数据（保留错误码，便于上层区分 413 / 400） */
export function decodeBase64Image(data, { maxBytes = 0 } = {}) {
  const clean = String(data || "").replace(/\s+/g, "");
  if (!clean || !/^[A-Za-z0-9+/]+={0,2}$/.test(clean)) {
    throw new ImageError("图片 base64 数据非法", { code: "IMAGE_INVALID_DATA" });
  }
  if (maxBytes > 0 && Math.floor((clean.length * 3) / 4) - (clean.endsWith("==") ? 2 : clean.endsWith("=") ? 1 : 0) > maxBytes) {
    throw new ImageError(`图片过大（超过 ${Math.round(maxBytes / 1024 / 1024)}MB 上限）`, {
      code: "IMAGE_TOO_LARGE",
      httpStatus: 413,
    });
  }
  const bytes = Buffer.from(clean, "base64");
  if (!bytes.length) throw new ImageError("图片数据为空", { code: "IMAGE_INVALID_DATA" });
  if (maxBytes > 0 && bytes.length > maxBytes) {
    throw new ImageError(`图片过大（超过 ${Math.round(maxBytes / 1024 / 1024)}MB 上限）`, {
      code: "IMAGE_TOO_LARGE",
      httpStatus: 413,
    });
  }
  return bytes;
}

/** 通过 magic number 判断图片格式，返回 png / jpeg / webp / gif；不支持或伪装格式抛出 IMAGE_UNSUPPORTED_FORMAT */
export function sniffImage(buffer) {
  const b = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer || []);
  if (b.length >= 8 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47 && b[4] === 0x0d && b[5] === 0x0a && b[6] === 0x1a && b[7] === 0x0a) {
    return "png";
  }
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return "jpeg";
  if (b.length >= 6) {
    const sig = b.subarray(0, 6).toString("ascii");
    if (sig === "GIF87a" || sig === "GIF89a") return "gif";
  }
  if (b.length >= 12 && b.subarray(0, 4).toString("ascii") === "RIFF" && b.subarray(8, 12).toString("ascii") === "WEBP") {
    return "webp";
  }
  throw new ImageError("不支持的图片格式（仅支持 PNG/JPEG/WebP/GIF，不支持 SVG 或其它文件）", {
    code: "IMAGE_UNSUPPORTED_FORMAT",
    httpStatus: 415,
  });
}

function sourceFromUrl(url) {
  const u = String(url || "").trim();
  if (!u) throw new ImageError("图片地址为空", { code: "IMAGE_INVALID_DATA" });
  if (/^data:/i.test(u)) {
    const parsed = parseDataUrl(u);
    return { kind: "data", mediaType: parsed.mediaType, data: parsed.data };
  }
  let parsed;
  try {
    parsed = new URL(u);
  } catch {
    throw new ImageError("图片 URL 非法", { code: "IMAGE_FETCH_FAILED", httpStatus: 400 });
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new ImageError("图片地址仅支持 http(s) 或 data:image/...;base64", {
      code: "IMAGE_FETCH_FAILED",
      httpStatus: 400,
    });
  }
  return { kind: "url", url: parsed.toString() };
}

function imagesFromContent(content) {
  const out = [];
  if (!Array.isArray(content)) return out;
  for (let i = 0; i < content.length; i++) {
    const part = content[i];
    if (!part || typeof part !== "object") continue;
    let url = null;
    if (part.type === "image_url" || part.type === "input_image") {
      const raw = part.type === "image_url" ? part.image_url : part.image_url ?? part.url;
      if (typeof raw === "string") url = raw;
      else if (raw && typeof raw === "object") url = raw.url;
    } else if (part.type === "image") {
      // 兼容未经转换的 Anthropic image 块（source.base64 / source.url）
      const src = part.source || {};
      if (src.type === "base64" && src.data) {
        const mediaType = String(src.media_type || "image/png").toLowerCase();
        if (!ALLOWED_MEDIA_TYPES.has(mediaType)) {
          throw new ImageError("不支持的图片类型（仅支持 PNG/JPEG/WebP/GIF）", {
            code: "IMAGE_UNSUPPORTED_FORMAT",
            httpStatus: 415,
          });
        }
        out.push({ source: { kind: "data", mediaType, data: String(src.data) }, partIndex: i });
      } else if (src.type === "url" && src.url) {
        out.push({ source: sourceFromUrl(src.url), partIndex: i });
      }
      continue;
    }
    if (!url) continue;
    out.push({ source: sourceFromUrl(url), partIndex: i });
  }
  return out;
}

/** 图片来源的稳定描述，用于会话复用哈希（不下载/不解码） */
export function describeSource(source) {
  if (!source) return "";
  if (source.kind === "url") return `url:${source.url}`;
  const h = createHash("sha256").update(String(source.data || "")).digest("hex");
  return `data:${source.mediaType}:${h}`;
}

export function describeImagesForPlan(images) {
  if (!Array.isArray(images) || !images.length) return "";
  return images.map((i) => describeSource(i.source)).join("|");
}

/**
 * 抽取本轮附件图片与历史图片计数。
 * @param {Array} messages OpenAI 风格 messages（Anthropic / Responses 已转换为该结构）
 * @param {{ maxCount?: number }} [opts]
 * @returns {{ images: Array<{source: object, messageIndex: number, partIndex: number}>, historyImageCount: number, imageKeys: Map<number, string> }}
 */
export function extractImages(messages, { maxCount = 8 } = {}) {
  const images = [];
  const imageKeys = new Map();
  let historyImageCount = 0;
  if (!Array.isArray(messages) || !messages.length) {
    return { images, historyImageCount, imageKeys };
  }

  let lastUserIndex = -1;
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i]?.role === "user") {
      lastUserIndex = i;
      break;
    }
  }
  if (lastUserIndex < 0) return { images, historyImageCount, imageKeys };

  for (let i = 0; i < messages.length; i++) {
    const m = messages[i];
    if (!m || m.role !== "user") continue;
    const found = imagesFromContent(m.content);
    if (!found.length) continue;
    imageKeys.set(i, createHash("sha256").update(found.map((x) => describeSource(x.source)).join("|")).digest("hex"));
    if (i === lastUserIndex) {
      for (const item of found) images.push({ ...item, messageIndex: i });
    } else {
      historyImageCount += found.length;
    }
  }

  if (images.length > maxCount) {
    throw new ImageError(`单次请求最多支持 ${maxCount} 张图片（当前 ${images.length} 张）`, {
      code: "IMAGE_LIMIT_EXCEEDED",
      httpStatus: 400,
    });
  }
  return { images, historyImageCount, imageKeys };
}
