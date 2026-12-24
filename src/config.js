import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const ROOT = path.resolve(__dirname, "..");
export const DATA_DIR = process.env.DOB_DATA_DIR || path.join(ROOT, "data");

function readJson(p, fallback = null) {
  try {
    return JSON.parse(fs.readFileSync(p, "utf8"));
  } catch {
    return fallback;
  }
}

function ensureDir(p) {
  fs.mkdirSync(p, { recursive: true });
}

function parseBool(envVal, fallback) {
  if (envVal === undefined || envVal === null || envVal === "") return Boolean(fallback);
  const s = String(envVal).trim().toLowerCase();
  if (["0", "false", "no", "off"].includes(s)) return false;
  if (["1", "true", "yes", "on"].includes(s)) return true;
  return Boolean(fallback);
}

function parseIntOpt(envVal, fileVal, fallback, { min = 0 } = {}) {
  const raw = envVal !== undefined && envVal !== null && envVal !== "" ? envVal : fileVal;
  if (raw === undefined || raw === null || raw === "") return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.floor(n));
}

const fileCfg = readJson(path.join(DATA_DIR, "config.json"), {}) || {};

const cfg = {
  // 服务监听
  host: process.env.DOB_HOST || fileCfg.host || "127.0.0.1",
  port: Number(process.env.DOB_PORT || fileCfg.port || 8787),

  // 管理台口令（首次启动自动生成并写回 data/config.json）
  adminPassword: process.env.DOB_ADMIN_PASSWORD || fileCfg.adminPassword || null,

  // 上游
  baseUrl: process.env.DOB_BASE_URL || fileCfg.baseUrl || "https://www.doubao.com",
  botId: process.env.DOB_BOT_ID || fileCfg.botId || "7338286299411103781",

  // 默认模型
  defaultModel: process.env.DOB_DEFAULT_MODEL || fileCfg.defaultModel || "person-kimi-k3-1-pro-highspeed-261111",
  defaultReasoningEffort: Number(process.env.DOB_REASONING || fileCfg.defaultReasoningEffort || 5),

  // 对外开放的模型白名单（数组或逗号分隔字符串；留空/不配表示不限制）
  allowedModels: (() => {
    const raw = process.env.DOB_ALLOWED_MODELS ?? fileCfg.allowedModels;
    if (raw == null || raw === "") return null;
    const list = Array.isArray(raw) ? raw : String(raw).split(",");
    const keys = list.map((s) => String(s).trim()).filter(Boolean);
    return keys.length ? keys : null;
  })(),

  // 请求超时
  requestTimeoutMs: Number(process.env.DOB_TIMEOUT_MS || fileCfg.requestTimeoutMs || 300000),

  // cookie 保活：每隔多久探一次登录态（0 = 关闭）
  keepAliveIntervalMs: Number(process.env.DOB_KEEPALIVE_MS ?? fileCfg.keepAliveIntervalMs ?? 30 * 60 * 1000),

  // 对话结束后自动删除豆包侧新建的临时会话，避免污染豆包工作历史记录（默认开启）
  autoDeleteConversation: parseBool(process.env.DOB_AUTO_DELETE_CONVERSATION, fileCfg.autoDeleteConversation ?? true),

  // 单账号最大并发数（默认 1，避免高并发触发风控）
  maxConcurrencyPerAccount: parseIntOpt(process.env.DOB_MAX_CONCURRENCY, fileCfg.maxConcurrencyPerAccount, 1, { min: 1 }),

  // 可重试错误（频控/网络抖动）的最大重试次数（默认 2）
  maxRetries: parseIntOpt(process.env.DOB_MAX_RETRIES, fileCfg.maxRetries, 2, { min: 0 }),

  // 风控（710022004）后账号冷却时长（默认 10 分钟，期间不再打上游，避免反复触发）
  riskCooldownMs: parseIntOpt(process.env.DOB_RISK_COOLDOWN_MS, fileCfg.riskCooldownMs, 10 * 60 * 1000, { min: 0 }),

  // 频控（710022002 / HTTP 429）后账号冷却时长（默认 30 秒）
  rateCooldownMs: parseIntOpt(process.env.DOB_RATE_COOLDOWN_MS, fileCfg.rateCooldownMs, 30 * 1000, { min: 0 }),

  // 单账号最小请求间隔与随机抖动（避免 agent 工具循环连续请求被判定为脚本）
  minRequestIntervalMs: parseIntOpt(
    process.env.DOB_MIN_REQUEST_INTERVAL_MS,
    fileCfg.minRequestIntervalMs,
    1200,
    { min: 0 },
  ),
  requestJitterMs: parseIntOpt(process.env.DOB_REQUEST_JITTER_MS, fileCfg.requestJitterMs, 800, { min: 0 }),

  // 流式守卫：等待首个有效输出的最长时间、已有输出后的停滞时长
  firstTokenTimeoutMs: parseIntOpt(
    process.env.DOB_FIRST_TOKEN_TIMEOUT_MS,
    fileCfg.firstTokenTimeoutMs,
    120 * 1000,
    { min: 0 },
  ),
  stallTimeoutMs: parseIntOpt(process.env.DOB_STALL_TIMEOUT_MS, fileCfg.stallTimeoutMs, 60 * 1000, { min: 0 }),

  // 工具调用兜底：模型首段正文声称工具不可用/格式错误时，抑制该段并按纠偏提示重试一次
  toolNudgeRetry: parseBool(process.env.DOB_TOOL_NUDGE_RETRY, fileCfg.toolNudgeRetry ?? true),

  // 工具列表提示词字符预算：超出后按 compact → minimal → namesOnly 降级（0 = 不限制）
  toolPromptBudgetChars: parseIntOpt(
    process.env.DOB_TOOL_PROMPT_BUDGET_CHARS,
    fileCfg.toolPromptBudgetChars,
    50000,
    { min: 0 },
  ),

  // 第三方模型（person-*）默认走普通对话模式：避开豆包工作上游自带插件/工具体系对本地工具调用的干扰
  thirdPartyNormalChat: parseBool(process.env.DOB_THIRD_PARTY_NORMAL_CHAT, fileCfg.thirdPartyNormalChat ?? true),

  // 轻量请求轨迹：内存环形缓冲保留最近 N 条请求摘要（不含正文/Cookie/Key），0 关闭
  traceBufferSize: parseIntOpt(process.env.DOB_TRACE_SIZE, fileCfg.traceBufferSize, 50, { min: 0 }),
  // 可选脱敏抓包预览（S07，默认关闭）：开启后在轨迹里保留截断+脱敏后的 prompt 预览
  tracePayload: parseBool(process.env.DOB_TRACE_PAYLOAD, fileCfg.tracePayload ?? false),
  // 抓包预览保留期（毫秒，默认 10 分钟；0 = 跟随轨迹缓冲生命周期）
  tracePayloadTtlMs: parseIntOpt(
    process.env.DOB_TRACE_PAYLOAD_TTL_MS,
    fileCfg.tracePayloadTtlMs,
    10 * 60 * 1000,
    { min: 0 },
  ),

  // 会话增量复用（S06）：同会话后续轮只发新增的 user/tool 消息，依赖豆包服务端按 cid 保留的上下文
  sessionReuse: parseBool(process.env.DOB_SESSION_REUSE, fileCfg.sessionReuse ?? false),
  // 会话空闲过期时长（默认 30 分钟，0 = 不过期）
  sessionTtlMs: parseIntOpt(process.env.DOB_SESSION_TTL_MS, fileCfg.sessionTtlMs, 30 * 60 * 1000, { min: 0 }),
  // 最多保留的会话数量（超出后淘汰最久未用的会话）
  sessionMax: parseIntOpt(process.env.DOB_SESSION_MAX, fileCfg.sessionMax, 20, { min: 1 }),

  // 图片输入（默认关闭：关闭时图片仍退化为 "[图片]" 文本占位，不产生任何上传/额外请求）
  imageInput: parseBool(process.env.DOB_IMAGE_INPUT, fileCfg.imageInput ?? false),
  imageMaxCount: parseIntOpt(process.env.DOB_IMAGE_MAX_COUNT, fileCfg.imageMaxCount, 8, { min: 1 }),
  // 单张原始输入字节上限（data URL 解码后 / 远程 URL 拉取后），默认 20MB
  imageMaxBytes: parseIntOpt(process.env.DOB_IMAGE_MAX_BYTES, fileCfg.imageMaxBytes, 20 * 1024 * 1024, { min: 1 }),
  // 缩放后最长边（像素）与目标体积上限（默认 1568px / 约 1.2MB）
  imageMaxEdge: parseIntOpt(process.env.DOB_IMAGE_MAX_EDGE, fileCfg.imageMaxEdge, 1568, { min: 16 }),
  imageTargetBytes: parseIntOpt(process.env.DOB_IMAGE_TARGET_BYTES, fileCfg.imageTargetBytes, 1258291, { min: 1024 }),
  imageFetchTimeoutMs: parseIntOpt(process.env.DOB_IMAGE_FETCH_TIMEOUT_MS, fileCfg.imageFetchTimeoutMs, 15000, { min: 1 }),
  imageCacheMax: parseIntOpt(process.env.DOB_IMAGE_CACHE_MAX, fileCfg.imageCacheMax, 32, { min: 1 }),

  logLevel: process.env.DOB_LOG_LEVEL || fileCfg.logLevel || "info",

  dataDir: DATA_DIR,
};

export const PATHS = {
  accounts: path.join(DATA_DIR, "accounts.json"),
  apikeys: path.join(DATA_DIR, "apikeys.json"),
  settings: path.join(DATA_DIR, "settings.json"),
  modelsCache: path.join(DATA_DIR, "models.cache.json"),
  config: path.join(DATA_DIR, "config.json"),
  legacyCookies: path.join(DATA_DIR, "cookies.json"),
  legacyIdentity: path.join(DATA_DIR, "identity.json"),
};

export function loadModelCache() {
  return readJson(PATHS.modelsCache, null);
}

export function saveModelCache(models) {
  ensureDir(DATA_DIR);
  fs.writeFileSync(PATHS.modelsCache, JSON.stringify({ savedAt: Date.now(), models }, null, 2));
}

export function ensureDataDir() {
  ensureDir(DATA_DIR);
}

export function loadConfigFile() {
  return readJson(PATHS.config, {}) || {};
}

export function saveConfigFile(patch) {
  ensureDir(DATA_DIR);
  const cur = loadConfigFile();
  const next = { ...cur, ...patch };
  fs.writeFileSync(PATHS.config, JSON.stringify(next, null, 2));
  return next;
}

export const config = cfg;
export { readJson };
