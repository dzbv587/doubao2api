/**
 * 模型列表。
 *
 * 新版豆包工作客户端（2.41.x）从 `POST /alice/slot/mode_model/menu`
 * （body: {"page_scene":"web_conversation"}）获取；菜单在 data.menu_conf /
 * data.menu_conf_v2 里，旧版在 /alice/slot/action_bar_v3/brief_list 的
 * entry_list[].active_switch_conf，二者结构一致，这里都做兼容。
 * 携带模型菜单（menu_conf.item_list / menu_conf_v2），模型标识字段是 model_item_key，
 * 路由档位标识字段是 item_id（自动=9、豆包Pro=5、第三方/Lite模型=10001）。
 */
import { upstreamJson } from "./client.js";
import { CLIENT_VERSIONS } from "./params.js";
import { config, loadModelCache, saveModelCache } from "../config.js";
import { log } from "../logger.js";

/** 真实桌面客户端调用菜单接口时带的 query 参数 */
const CLIENT_MENU_QUERY = {
  aid: CLIENT_VERSIONS.aid,
  real_aid: CLIENT_VERSIONS.aid,
  doubao_device_platform: "desktop",
  web_platform: "desktop",
  pc_version: CLIENT_VERSIONS.pcVersion,
  doubao_pc_version: CLIENT_VERSIONS.pcVersion,
  runtime: "web",
  runtime_version: CLIENT_VERSIONS.runtimeVersion,
  chromium_version: CLIENT_VERSIONS.chromiumVersion,
  channel: "win",
  client_platform: "pc_client",
  os: "windows",
};

const CACHE_TTL_MS = 10 * 60 * 1000;
let modelCache;
let refreshInFlight;

const THIRD_PARTY_EXTRA = { memory_profile: "300k_230", total_window_size: "300000" };
const DEFAULT_EXTRA = { total_window_size: "256000" };
const CONTEXT_PROFILES_1M = ["256k", "300k", "1m"];

export function inferItemId(key) {
  const k = String(key ?? "").trim();
  if (k === "9") return 9;
  if (k === "5") return 5;
  return 10001;
}

/**
 * 普通对话模式模型（agent_mode=2，经实测在 aid=1044603 下可用，
 * 不注入豆包工作办公系统提示词与个人工作人设）。
 */
export const NORMAL_CHAT_MODELS = [
  {
    key: "doubao-fast",
    modelItemKey: "0",
    itemId: 0,
    name: "豆包极速（普通对话）",
    levels: [0],
    defaultLevel: 0,
    agentMode: 2,
    modeId: "1",
    conversationMode: "1",
    modelExtraParams: {},
  },
  {
    key: "doubao-expert",
    modelItemKey: "3",
    itemId: 0,
    name: "豆包专家（普通对话）",
    levels: [0],
    defaultLevel: 0,
    agentMode: 2,
    modeId: "1",
    conversationMode: "1",
    modelExtraParams: {},
  },
];

/** 内置兜底表：上游接口挂了也能用 */
export const BUILTIN_MODELS = [
  { key: "person-deepseek-v4-1-flash-261017", itemId: 10001, name: "DeepSeek V4.1 Flash", levels: [3, 4, 5, 6, 7], defaultLevel: 4, agentMode: 1, modeId: "3", conversationMode: "office", modelExtraParams: THIRD_PARTY_EXTRA, memoryProfileKey: "300k", contextProfiles: CONTEXT_PROFILES_1M },
  { key: "person-deepseek-v4-pro-ga-260813", itemId: 10001, name: "DeepSeek V4 Pro", levels: [3, 4, 5, 6, 7], defaultLevel: 4, agentMode: 1, modeId: "3", conversationMode: "office", modelExtraParams: THIRD_PARTY_EXTRA, memoryProfileKey: "300k", contextProfiles: CONTEXT_PROFILES_1M },
  { key: "person-kimi-k3-1-pro-261111", itemId: 10001, name: "Kimi K3.1 Pro", levels: [3, 4, 5, 6, 7], defaultLevel: 4, agentMode: 1, modeId: "3", conversationMode: "office", modelExtraParams: THIRD_PARTY_EXTRA, memoryProfileKey: "300k", contextProfiles: CONTEXT_PROFILES_1M },
  { key: "person-kimi-k3-1-pro-highspeed-261111", itemId: 10001, name: "Kimi K3.1 Pro 高速", levels: [3, 4, 5, 6, 7], defaultLevel: 4, agentMode: 1, modeId: "3", conversationMode: "office", modelExtraParams: THIRD_PARTY_EXTRA, memoryProfileKey: "300k", contextProfiles: CONTEXT_PROFILES_1M },
  { key: "person-kimi-k3-261111", itemId: 10001, name: "Kimi K3", levels: [3, 4, 5, 6, 7], defaultLevel: 4, agentMode: 1, modeId: "3", conversationMode: "office", modelExtraParams: THIRD_PARTY_EXTRA, memoryProfileKey: "300k", contextProfiles: CONTEXT_PROFILES_1M },
  { key: "person-kimi-k3-2-flash", itemId: 10001, name: "Kimi K3.2 Flash", levels: [3, 5, 7], defaultLevel: 5, agentMode: 1, modeId: "3", conversationMode: "office", modelExtraParams: THIRD_PARTY_EXTRA, memoryProfileKey: "300k", contextProfiles: CONTEXT_PROFILES_1M },
  { key: "person-glm-5-3-261111", itemId: 10001, name: "GLM 5.3", levels: [3, 5, 7], defaultLevel: 5, agentMode: 1, modeId: "3", conversationMode: "office", modelExtraParams: THIRD_PARTY_EXTRA, memoryProfileKey: "300k", contextProfiles: CONTEXT_PROFILES_1M },
  { key: "person-glm-5-3-flash-261111", itemId: 10001, name: "GLM 5.3 Flash", levels: [3, 5, 7], defaultLevel: 5, agentMode: 1, modeId: "3", conversationMode: "office", modelExtraParams: THIRD_PARTY_EXTRA, memoryProfileKey: "300k", contextProfiles: CONTEXT_PROFILES_1M },
  { key: "person-qwen4-max", itemId: 10001, name: "Qwen 4 Max", levels: [3, 5, 6], defaultLevel: 5, agentMode: 1, modeId: "3", conversationMode: "office", modelExtraParams: THIRD_PARTY_EXTRA, memoryProfileKey: "300k", contextProfiles: CONTEXT_PROFILES_1M },
  { key: "person-qwen3-8-max", itemId: 10001, name: "Qwen 3.8 Max", levels: [3, 5, 6], defaultLevel: 5, agentMode: 1, modeId: "3", conversationMode: "office", modelExtraParams: THIRD_PARTY_EXTRA },
  { key: "person-qwen3-8-flash", itemId: 10001, name: "Qwen 3.8 Flash", levels: [3, 5, 6], defaultLevel: 5, agentMode: 1, modeId: "3", conversationMode: "office", modelExtraParams: THIRD_PARTY_EXTRA },
  { key: "person-mimo-v2-6-pro", itemId: 10001, name: "MiMo V2.6 Pro", levels: [3, 4, 5], defaultLevel: 5, agentMode: 1, modeId: "3", conversationMode: "office", modelExtraParams: THIRD_PARTY_EXTRA },
  { key: "person-mimo-v2-6-flash", itemId: 10001, name: "MiMo V2.6 Flash", levels: [3, 4, 5], defaultLevel: 5, agentMode: 1, modeId: "3", conversationMode: "office", modelExtraParams: THIRD_PARTY_EXTRA },
  { key: "5", itemId: 5, name: "豆包 2.1 Pro", levels: [3, 4, 5], defaultLevel: 4, agentMode: 1, modeId: "3", conversationMode: "office", modelExtraParams: DEFAULT_EXTRA },
  { key: "seed-lite-7b", itemId: 10001, name: "豆包 2.1 Lite", levels: [3, 4, 5], defaultLevel: 4, agentMode: 1, modeId: "3", conversationMode: "office", modelExtraParams: { memory_profile: "256k", total_window_size: "256000" } },
  { key: "9", itemId: 9, name: "自动", levels: [3, 4, 5], defaultLevel: 4, agentMode: 1, modeId: "3", conversationMode: "office", modelExtraParams: DEFAULT_EXTRA },
  ...NORMAL_CHAT_MODELS,
];

function mergeNormalChatModels(models) {
  const existing = new Set(models.map((m) => m.key));
  const merged = [...models];
  for (const m of NORMAL_CHAT_MODELS) {
    if (!existing.has(m.key)) merged.push(m);
  }
  return merged;
}

function normalizeItem(item, modeCtx = {}) {
  const key = String(item.model_item_key ?? item.item_id ?? "").trim();
  if (!key) return null;
  const rawItemId = Number(item.item_id);
  const itemId = Number.isFinite(rawItemId) ? rawItemId : inferItemId(key);
  const conf = item.reasoning_effort_config || {};
  const levels = (conf.option_list || []).map((o) => Number(o.level)).filter((n) => Number.isFinite(n));
  const agentMode = Number.isFinite(Number(item.agent_mode))
    ? Number(item.agent_mode)
    : Number.isFinite(Number(modeCtx.agentMode))
      ? Number(modeCtx.agentMode)
      : 1;
  const modeId = String(item.default_mode || modeCtx.modeId || "3");
  const conversationMode = modeCtx.conversationMode || item.conversation_mode_list?.[0] || "office";
  const modelExtraParams =
    item.model_extra_params && typeof item.model_extra_params === "object"
      ? item.model_extra_params
      : { total_window_size: "256000" };
  const optionKeys = Array.isArray(item.context_length_config?.option_list)
    ? item.context_length_config.option_list
        .map((o) => String(o?.key ?? "").trim().toLowerCase())
        .filter((k) => CONTEXT_PROFILES_1M.includes(k))
    : [];
  const contextProfiles = optionKeys.length ? [...new Set(optionKeys)] : undefined;
  const memoryProfileKey = contextProfiles?.includes("300k")
    ? "300k"
    : contextProfiles?.includes("1m")
      ? "1m"
      : undefined;

  return {
    key,
    itemId,
    name: item.name || key,
    levels: levels.length ? levels : [3, 5, 7],
    defaultLevel: Number(conf.default_level ?? (levels[0] || 5)),
    agentMode,
    modeId,
    conversationMode,
    modelExtraParams,
    ...(memoryProfileKey ? { memoryProfileKey } : {}),
    ...(contextProfiles ? { contextProfiles } : {}),
  };
}

function collectModelsFromConf(conf, out) {
  if (!conf) return;

  // 老结构：扁平模型菜单
  for (const item of conf?.menu_conf?.item_list || []) {
    const m = normalizeItem(item);
    if (m) out.set(m.key, m);
  }

  // 新结构：mode -> model_list（信息更全，覆盖老结构）
  const modes = conf?.menu_conf_v2?.mode_list?.item_list || [];
  for (const mode of modes) {
    const modeCtx = {
      agentMode: mode.agent_mode,
      modeId: mode.mode_id,
      conversationMode: mode.default_conversation_mode,
    };
    for (const item of mode?.model_list?.item_list || []) {
      const m = normalizeItem(item, modeCtx);
      if (m) out.set(m.key, m);
    }
  }
}

function extractFromMenu(json) {
  const out = new Map();
  const data = json?.data || {};
  // 新版接口 /alice/slot/mode_model/menu 直接把菜单放在 data 根上
  if (data.menu_conf || data.menu_conf_v2) collectModelsFromConf(data, out);
  // 兼容旧接口 /alice/slot/action_bar_v3/brief_list 的 entry_list 结构
  for (const entry of data.entry_list || []) {
    collectModelsFromConf(entry?.active_switch_conf, out);
  }
  return [...out.values()];
}

function getCachedModels() {
  if (modelCache === undefined) {
    const disk = loadModelCache();
    const validSchema = Array.isArray(disk?.models) && disk.models.length && disk.models.every(
      (m) => m?.itemId != null && typeof m.key === "string" && typeof m.name === "string",
    );
    modelCache = validSchema ? { savedAt: disk.savedAt, models: mergeNormalChatModels(disk.models) } : null;
  }
  return modelCache && Date.now() - modelCache.savedAt < CACHE_TTL_MS ? modelCache.models : null;
}

async function refreshModelList() {
  try {
    const json = await upstreamJson("/alice/slot/mode_model/menu", {
      body: { page_scene: "web_conversation" },
      query: CLIENT_MENU_QUERY,
    });
    const models = extractFromMenu(json);
    if (models.length) {
      const merged = mergeNormalChatModels(models);
      modelCache = { savedAt: Date.now(), models: merged };
      try {
        saveModelCache(merged);
      } catch (e) {
        log.warn("写入模型列表缓存失败:", e.message);
      }
      log.info(`模型列表已更新，共 ${merged.length} 个`);
      return merged;
    }
    log.warn("模型列表为空，使用内置表");
  } catch (e) {
    log.warn("拉取模型列表失败，使用内置表:", e.message);
  }
  return BUILTIN_MODELS;
}

/** 白名单过滤：按 allowedModels 顺序返回，未配置白名单时原样返回 */
function filterAllowedModels(models) {
  const allow = config.allowedModels;
  if (!Array.isArray(allow) || !allow.length) return models;
  const byKey = new Map(models.map((m) => [m.key, m]));
  return allow.map((k) => byKey.get(k)).filter(Boolean);
}

/** 10 分钟内优先使用内存缓存，并发刷新共享同一次上游请求。 */
export async function listModels({ force = false } = {}) {
  if (!force) {
    const cached = getCachedModels();
    if (cached) return filterAllowedModels(cached);
  }

  refreshInFlight ??= refreshModelList().finally(() => {
    refreshInFlight = undefined;
  });
  return filterAllowedModels(await refreshInFlight);
}

/** 把用户传来的 model 名解析成 model_item_key */
export async function resolveModel(requested) {
  const models = await listModels();
  const allow = Array.isArray(config.allowedModels) && config.allowedModels.length ? new Set(config.allowedModels) : null;
  const trimmed = requested == null ? "" : String(requested).trim();
  if (!trimmed) {
    let key = config.defaultModel;
    if (allow && !allow.has(key)) key = models[0]?.key || key;
    return { key, model: models.find((m) => m.key === key) };
  }

  const lower = trimmed.toLowerCase();
  // 1) 精确匹配 key
  let hit = models.find((m) => m.key.toLowerCase() === lower);
  // 2) 精确匹配名字
  if (!hit) hit = models.find((m) => m.name.toLowerCase() === lower);
  // 3) 模糊匹配名字
  if (!hit) hit = models.find((m) => m.name.toLowerCase().includes(lower) || lower.includes(m.name.toLowerCase()));
  // 4) 别名
  if (!hit) {
    const alias = {
      "deepseek": "person-deepseek-v4-1-flash-261017",
      "deepseek-flash": "person-deepseek-v4-1-flash-261017",
      "deepseek-v4.1-flash": "person-deepseek-v4-1-flash-261017",
      "deepseek-v4-pro": "person-deepseek-v4-pro-ga-260813",
      "kimi": "person-kimi-k3-1-pro-261111",
      "kimi-flash": "person-kimi-k3-2-flash",
      "kimi-k3.2-flash": "person-kimi-k3-2-flash",
      "glm": "person-glm-5-3-261111",
      "qwen": "person-qwen4-max",
      "mimo": "person-mimo-v2-6-pro",
      "mimo-pro": "person-mimo-v2-6-pro",
      "mimo-flash": "person-mimo-v2-6-flash",
      "doubao": "5",
      "auto": "9",
      "0": "doubao-fast",
      "fast": "doubao-fast",
      "3": "doubao-expert",
      "expert": "doubao-expert",
    }[lower];
    if (alias) hit = models.find((m) => m.key === alias) || { key: alias, itemId: inferItemId(alias) };
  }
  if (hit) {
    if (allow && !allow.has(hit.key)) {
      throw new Error(`模型不可用：${trimmed}（当前仅开放：${models.map((m) => m.key).join("、")}）`);
    }
    return { key: hit.key, model: hit };
  }
  if (allow) {
    throw new Error(`模型不可用：${trimmed}（当前仅开放：${models.map((m) => m.key).join("、")}）`);
  }
  // 未知模型（未配置白名单时）：直接透传，并按 key 推算 itemId
  return { key: trimmed, model: { key: trimmed, itemId: inferItemId(trimmed) } };
}
