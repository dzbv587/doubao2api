/**
 * 三套协议（OpenAI Chat / OpenAI Responses / Anthropic Messages）共用的
 * Tool / Function Calling 适配层：
 *   1. 归一化各协议的 tools 与 tool_choice 定义
 *   2. 生成紧凑的 Prompt 工具协议说明（<tool_call>...</tool_call>）
 *   3. 提供非流式与流式状态机解析器，将模型输出还原为标准工具调用事件，
 *      同时避免 <tool_call> 前缀在流式输出中泄漏到正文。
 */
import { randomBytes } from "node:crypto";

const OPEN_TAG = "<tool_call>";
const CLOSE_TAG = "</tool_call>";

export function newToolCallId(prefix = "call") {
  return `${prefix}_${randomBytes(12).toString("hex")}`;
}

/**
 * 归一化三种协议的 tools（及 OpenAI 旧版 functions）数组。
 * @returns {Array<{ name: string, description: string, parameters: object }>}
 */
export function normalizeTools(tools, functions) {
  const raw = [];
  if (Array.isArray(tools)) raw.push(...tools);
  if (Array.isArray(functions)) {
    for (const fn of functions) {
      if (fn && typeof fn === "object") raw.push({ type: "function", function: fn });
    }
  }

  const out = [];
  const seen = new Set();
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    // OpenAI Chat: { type: "function", function: { name, description, parameters } }
    // OpenAI Responses: { type: "function", name, description, parameters }
    // Anthropic: { name, description, input_schema }
    const fn = item.type === "function" && item.function && typeof item.function === "object" ? item.function : item;
    const name = typeof fn.name === "string" ? fn.name.trim() : "";
    if (!name || seen.has(name)) continue;
    seen.add(name);
    const description = typeof fn.description === "string" ? fn.description.trim() : "";
    const parameters = fn.parameters ?? fn.input_schema ?? { type: "object", properties: {} };
    out.push({ name, description, parameters });
  }
  return out;
}

/**
 * 归一化三种协议的 tool_choice。
 * @returns {{ mode: "auto" | "none" | "required" | "specific", name?: string }}
 */
export function normalizeToolChoice(toolChoice, functionCall) {
  const raw = toolChoice ?? functionCall;
  if (!raw) return { mode: "auto" };

  if (typeof raw === "string") {
    const s = raw.trim().toLowerCase();
    if (s === "none") return { mode: "none" };
    if (s === "required" || s === "any") return { mode: "required" };
    return { mode: "auto" };
  }

  if (typeof raw === "object") {
    const t = String(raw.type || "").toLowerCase();
    if (t === "none") return { mode: "none" };
    if (t === "any" || t === "required") return { mode: "required" };
    if (t === "auto") return { mode: "auto" };
    const name =
      (typeof raw.function?.name === "string" && raw.function.name.trim()) ||
      (typeof raw.name === "string" && raw.name.trim()) ||
      "";
    if (name) return { mode: "specific", name };
  }

  return { mode: "auto" };
}

/** 根据工具 schema 生成一条具体的调用示例（供纠偏提示词使用，避免模型照抄 {...} 占位符） */
export function buildToolCallExample(tools) {
  if (!Array.isArray(tools) || !tools.length) return "";
  const t = tools.find((x) => x && x.name);
  if (!t) return "";
  const schema = t.parameters && typeof t.parameters === "object" ? t.parameters : {};
  const props = schema.properties && typeof schema.properties === "object" ? schema.properties : {};
  const required = Array.isArray(schema.required) ? schema.required.filter((k) => props[k]) : [];
  const keys = required.length ? required : Object.keys(props).slice(0, 3);
  const sampleValue = (key, p) => {
    const k = String(key).toLowerCase();
    if (/^(command|cmd|script|shell)$/.test(k)) return "ls -la";
    if (/(path|file|filename|dir)/.test(k)) return "notes.txt";
    if (/(content|text|body|code)/.test(k)) return "hello";
    if (/(url|link)/.test(k)) return "https://example.com";
    if (/(timeout)/.test(k)) return 30;
    const type = p?.type || "string";
    if (type === "number" || type === "integer") return 1;
    if (type === "boolean") return true;
    if (type === "array") return [];
    if (type === "object") return {};
    return "sample";
  };
  const args = {};
  for (const k of keys) args[k] = sampleValue(k, props[k]);
  return `<tool_call>${JSON.stringify({ name: t.name, arguments: args })}</tool_call>`;
}

export const DEFAULT_TOOL_PROMPT_BUDGET_CHARS = 50000;

function truncateText(s, max) {
  const str = String(s || "");
  if (str.length <= max) return str;
  return `${str.slice(0, Math.max(0, max - 1)).trimEnd()}…`;
}

const SCHEMA_NOISE_KEYS = new Set(["$schema", "$id", "$comment", "title", "default", "examples"]);

/** 压缩工具 JSON Schema：去掉噪声字段、截断嵌套 description，保留类型/必填/枚举等关键信息 */
function shrinkSchemaForPrompt(value, { depth = 0, descLimit = 60 } = {}) {
  if (Array.isArray(value)) return value.map((v) => shrinkSchemaForPrompt(v, { depth: depth + 1, descLimit }));
  if (value && typeof value === "object") {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      if (SCHEMA_NOISE_KEYS.has(k)) continue;
      if (k === "description" && typeof v === "string") out[k] = truncateText(v, descLimit);
      else if (v && typeof v === "object" && depth >= 6) continue;
      else out[k] = shrinkSchemaForPrompt(v, { depth: depth + 1, descLimit });
    }
    return out;
  }
  return value;
}

function schemaTypeName(t) {
  return Array.isArray(t) ? t.join("|") : t || "any";
}

/** 极简参数摘要：参数名(类型,必填) */
function summarizeToolParams(schema) {
  if (!schema || typeof schema !== "object") return "无参数";
  const props = schema.properties && typeof schema.properties === "object" ? schema.properties : null;
  if (!props) return "无参数";
  const required = new Set(Array.isArray(schema.required) ? schema.required : []);
  const keys = Object.keys(props);
  if (!keys.length) return "无参数";
  const parts = keys.map((k) => {
    const p = props[k] && typeof props[k] === "object" ? props[k] : {};
    return `${k}(${schemaTypeName(p.type)}${required.has(k) ? ",必填" : ""})`;
  });
  return truncateText(parts.join("、"), 400);
}

function buildToolListEntries(tools, tier) {
  return tools.map((t) => {
    const schema = t.parameters && typeof t.parameters === "object" ? t.parameters : { type: "object", properties: {} };
    const desc = String(t.description || "").trim();
    if (tier === "namesOnly") return `- ${t.name}`;
    if (tier === "minimal") {
      const d = desc ? ` - ${truncateText(desc, 120)}` : "";
      return `- ${t.name}${d}\n  参数：${summarizeToolParams(schema)}`;
    }
    if (tier === "compact") {
      const d = desc ? ` - ${truncateText(desc, 200)}` : "";
      const shrunk = shrinkSchemaForPrompt(schema, { descLimit: 60 });
      return `- ${t.name}${d}\n  参数 JSON Schema: ${JSON.stringify(shrunk)}`;
    }
    const d = desc ? ` - ${truncateText(desc, 1000)}` : "";
    return `- ${t.name}${d}\n  参数 JSON Schema: ${JSON.stringify(schema)}`;
  });
}

/**
 * 按总字符预算选择工具列表的详细程度：full → compact → minimal → namesOnly。
 * 无论预算多紧都保留全部工具名，绝不静默丢工具。
 */
export function buildToolListWithBudget(tools, budgetChars = DEFAULT_TOOL_PROMPT_BUDGET_CHARS) {
  const budget = Number.isFinite(Number(budgetChars)) ? Number(budgetChars) : DEFAULT_TOOL_PROMPT_BUDGET_CHARS;
  const full = buildToolListEntries(tools, "full");
  if (budget <= 0) return { tier: "full", entries: full };
  const total = (list) => list.reduce((n, e) => n + e.length + 1, 0);
  if (total(full) <= budget) return { tier: "full", entries: full };
  const compact = buildToolListEntries(tools, "compact");
  if (total(compact) <= budget) return { tier: "compact", entries: compact };
  const minimal = buildToolListEntries(tools, "minimal");
  if (total(minimal) <= budget) return { tier: "minimal", entries: minimal };
  // 极小预算下退化为仅工具名（附加每个名字的极短首句），确保模型仍知道有哪些工具可用
  return { tier: "namesOnly", entries: buildToolListEntries(tools, "namesOnly") };
}

/** 构造注入系统指令的工具调用协议说明 */
export function buildToolsSystemPrompt(tools, toolChoice, options = {}) {
  if (!Array.isArray(tools) || !tools.length) return "";
  const choice = toolChoice?.mode ? toolChoice : normalizeToolChoice(toolChoice);
  if (choice.mode === "none") {
    return "本轮禁止调用任何外部工具，请直接用纯文本回答用户。";
  }

  const examples = tools
    .filter((t) => t && t.name)
    .slice(0, 2)
    .map((t) => buildToolCallExample([t]))
    .filter(Boolean);
  const exampleName = tools.find((t) => t && t.name)?.name || "函数名";

  const lines = [
    "[外部工具调用协议]",
    "客户端为你提供以下外部函数。若需要调用工具，必须严格使用如下格式输出调用请求：",
    '<tool_call>{"name":"函数名","arguments":{"参数名":"参数值"}}</tool_call>',
    "格式要求（必须全部满足）：",
    "1. 标签内必须是严格合法的 JSON，包含 name（字符串）和 arguments（JSON 对象）两个字段；name 必须与下方可用工具列表中的函数名完全一致（区分大小写）；",
    "2. 调用工具时直接输出 <tool_call>...</tool_call>，不要用 Markdown 代码块包裹，不要伪造工具执行结果；",
    "2.1 一次需要调用多个相互独立的工具时，连续输出多个 <tool_call> 标签，每个标签内只放一个调用（不要把多个调用包进 JSON 数组，也不要把一个调用拆到多个标签）；",
    "3. 严格 JSON 转义：JSON 字符串里的反斜杠必须双写，例如 shell 的 \\; 要写成 \\\\;，正则 \\d 要写成 \\\\d；双引号必须写成 \\\"；",
    "4. 花括号必须严格配对，arguments 对象结束后只保留一个 } 闭合外层对象，禁止多写或漏写括号；字符串内不得出现裸换行；",
    "5. 收到 [工具返回 ...] 后，再结合返回内容回答用户或继续调用其他工具。",
    "",
    "正确示例：",
    ...examples,
    "错误示例（禁止，含非法转义 \\; 和多写的闭合花括号）：",
    `<tool_call>{"name":"${exampleName}","arguments":{"command":"find . -exec ls \\;","timeout":30}}}</tool_call>`,
  ];

  if (choice.mode === "required") {
    lines.push("6. 本轮必须至少调用一个已声明的外部工具，不要省略工具调用。");
  } else if (choice.mode === "specific" && choice.name) {
    lines.push(`6. 本轮必须调用外部工具 "${choice.name}"。`);
  } else {
    lines.push("6. 仅在确实需要外部工具时输出 <tool_call>；若无需调用工具，直接正常文本作答，不要输出该标签。");
  }

  lines.push(
    "",
    "[禁止调用内置工具]",
    "客户端只支持上面声明的外部函数（即 <tool_call> 协议）。你没有任何豆包内置工具（shell、文件读写/编辑、目录浏览、沙盒、浏览器/联网搜索、截图、任务/定时任务、应用发布、技能或插件等），也没有 /home/user/Doubao/... 之类的沙盒目录。",
    "禁止调用、模拟或依赖任何内置工具；禁止在正文中声称已创建文件、已执行命令、已截图或已发布应用/链接。所有文件与命令操作必须通过外部函数完成；若本轮外部函数中没有能完成请求的工具，直接用文本说明缺少什么工具，不要改用内置能力。",
    "涉及修改文件、写代码、制作或优化网页/前端效果时，只能通过下方实际声明的外部工具（如 Edit、Write、Read、Bash 等，名称与参数以可用工具列表为准）操作客户端当前工作区里的真实文件。严禁使用豆包内置浏览器、沙盒预览、网页渲染/预览、截图或应用发布能力，也不得在 /home/user/Doubao 或 /home/user/.doubao 等沙盒目录中创建或修改文件。",
    "注意：只能以纯文本输出上述 <tool_call> 标签，禁止使用原生 function calling / tool_calls 机制直接调用任何函数（上游会把它当作豆包内置工具在沙盒中执行，客户端收不到）。",
    "",
    "可用工具列表：",
  );

  const { entries } = buildToolListWithBudget(tools, options?.budgetChars);
  lines.push(...entries);

  lines.push(
    "",
    "重要：需要工具时直接输出 <tool_call>...</tool_call> 发起调用，不要在正文里解释工具接口异常、格式错误或声称无法调用工具；也不要只描述调用意图而不输出标签。",
    "当用户询问本机环境、目录、文件、已安装的插件/软件、命令输出等需要读取本地状态的信息时，必须先输出 <tool_call> 调用可用工具核实，不要凭记忆作答，也不要只把命令写出来让用户自己去执行。",
  );

  return lines.join("\n");
}

const TOOL_FAILURE_PATTERNS = [
  /(?:调用|使用|接入).{0,10}工具.{0,10}(?:接口|服务|功能|通道)?.{0,10}(?:临时)?(?:出|出现|存在|发生)(?:了)?(?:点|一些)?(?:问题|异常|错误|故障|失败)/i,
  /(?:工具|工具调用|调用工具).{0,12}(?:接口|服务|功能)?.{0,10}(?:临时)?(?:不可用|失效|异常|失败|报错|出错|出问题|有问题)/i,
  /(?:无法|不能|没法|未能|没办法).{0,10}(?:调用|使用|访问).{0,8}工具/i,
  /(?:工具调用|调用工具).{0,10}(?:格式|参数).{0,8}(?:错误|异常|缺失|不对|失败)/i,
  /(?:tool|function).{0,16}(?:calling|call|interface|use).{0,16}(?:unavailable|failed|error|issue|problem|not working)/i,
  /(?:unable|cannot|can't|failed|couldn't).{0,12}(?:to\s+)?(?:call|use|invoke).{0,12}tools?/i,
  /(?:看不到|无法看到|无法访问|拿不到).{0,12}(?:你的|本机|本地).{0,12}(?:配置|环境|文件|目录|插件|扩展)/i,
  /(?:需要|请|可以).{0,6}(?:执行|运行|跑).{0,6}命令.{0,8}(?:查|确认|核实)/i,
];

/** 判断首段正文是否像“模型放弃调用工具、改口说工具接口有问题”的兜底话术 */
export function looksLikeToolCallFailure(text) {
  const s = String(text || "").trim();
  if (!s) return false;
  return TOOL_FAILURE_PATTERNS.some((re) => re.test(s));
}

// 流式预检只缓存“看起来还可能变成失败话术”的开头，普通正文第一个分片就放行。
// 最大缓存长度兜底，避免命中关键词的普通正文一直卡着。
const TOOL_FAILURE_HOLD_MAX_CHARS = 64;
const TOOL_FAILURE_KEYWORDS = [
  "调用工具",
  "使用工具",
  "接入工具",
  "工具调用",
  "工具接口",
  "工具服务",
  "工具功能",
  "工具通道",
  "工具异常",
  "工具出错",
  "工具报错",
  "工具失败",
  "工具不可用",
  "工具失效",
  "工具格式",
  "接口异常",
  "接口错误",
  "接口不可用",
  "服务不可用",
  "功能异常",
  "临时出了",
  "出了问题",
  "出现了问题",
  "出问题",
  "有问题",
  "格式错误",
  "格式异常",
  "参数错误",
  "参数缺失",
  "参数异常",
  "调用失败",
  "调用异常",
  "调用报错",
  "无法调用",
  "不能调用",
  "没法调用",
  "未能调用",
  "无法使用",
  "不能使用",
  "无法访问",
  "看不到",
  "无法看到",
  "拿不到",
  "需要执行",
  "请执行",
  "可以执行",
  "执行命令",
  "运行命令",
  "跑命令",
  "tool calling",
  "tool call",
  "function call",
  "call tool",
  "use tool",
  "invoke tool",
  "unable to",
  "cannot",
  "can't",
  "couldn't",
  "failed",
  "unavailable",
  "not working",
];
const TOOL_FAILURE_OPENERS = [
  "我",
  "这",
  "当前",
  "目前",
  "这边",
  "这里",
  "抱歉",
  "不好意思",
  "很抱歉",
  "对不起",
  "由于",
  "因为",
  "没能",
  "没办法",
  "无法",
  "不能",
  "没法",
  "未能",
  "看不到",
  "拿不到",
  "工具",
  "调用",
  "使用",
  "接入",
  "需要",
  "请",
  "可以",
  "tool",
  "function",
  "unable",
  "cannot",
  "can't",
  "couldn't",
  "failed",
  "sorry",
];
const TOOL_FAILURE_MAX_KEYWORD_LEN = Math.max(...TOOL_FAILURE_KEYWORDS.map((k) => k.length));

function hasFailureKeywordOrPartial(s) {
  if (!s) return false;
  if (TOOL_FAILURE_KEYWORDS.some((k) => s.includes(k))) return true;
  // 只看结尾是否是某个关键词的前半截（流式分片可能把词切断）
  const tailLen = Math.min(s.length, TOOL_FAILURE_MAX_KEYWORD_LEN - 1);
  for (let len = 1; len <= tailLen; len++) {
    const tail = s.slice(-len);
    if (TOOL_FAILURE_KEYWORDS.some((k) => k.startsWith(tail))) return true;
  }
  return false;
}

function stripLeadingNoise(s) {
  return s.replace(/^[\s"'“”‘’「」『』（(【\[，,。.：:；;、!！?？~—\-]+/, "");
}

function couldLeadToFailure(s, depth = 0) {
  if (!s) return true;
  if (hasFailureKeywordOrPartial(s)) return true;
  if (depth > 3) return false;
  for (const opener of TOOL_FAILURE_OPENERS) {
    if (opener.startsWith(s)) return true;
    if (s.startsWith(opener)) {
      const rest = stripLeadingNoise(s.slice(opener.length));
      if (!rest) return true;
      if (couldLeadToFailure(rest, depth + 1)) return true;
    }
  }
  return false;
}

/**
 * 判断当前已缓存的首段正文是否还有可能成为“工具失败/道歉”话术。
 * 返回 false 时可立即把缓存作为正文放行，后续恢复逐块流式输出。
 */
export function couldBeToolCallFailurePrefix(text) {
  const s = stripLeadingNoise(String(text || "").trimStart().toLowerCase());
  if (!s) return true;
  if (s.length >= TOOL_FAILURE_HOLD_MAX_CHARS) return false;
  if (s.includes("<tool_call")) return false;
  return couldLeadToFailure(s);
}

/** 将工具调用对象序列化为历史消息文本 */
export function formatToolCallTag(name, args) {
  let argObj = {};
  if (typeof args === "string") {
    try {
      const parsed = JSON.parse(args);
      argObj = parsed && typeof parsed === "object" ? parsed : { value: parsed };
    } catch {
      argObj = args.trim() ? { raw: args } : {};
    }
  } else if (args && typeof args === "object") {
    argObj = args;
  }
  return `${OPEN_TAG}${JSON.stringify({ name, arguments: argObj })}${CLOSE_TAG}`;
}

/** 从字符串中提取第一个括号配对的 JSON 对象（忽略字符串内的花括号），容忍尾部多余字符 */
function extractFirstJsonObject(s) {
  const start = s.indexOf("{");
  if (start < 0) return null;
  let depth = 0;
  let inStr = false;
  let esc = false;
  for (let i = start; i < s.length; i++) {
    const ch = s[i];
    if (inStr) {
      if (esc) esc = false;
      else if (ch === "\\") esc = true;
      else if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') {
      inStr = true;
    } else if (ch === "{") {
      depth++;
    } else if (ch === "}") {
      depth--;
      if (depth === 0) {
        try {
          return JSON.parse(s.slice(start, i + 1));
        } catch {
          return null;
        }
      }
    }
  }
  return null;
}

/**
 * 容错修复字符串字面量里的非法 JSON 转义：
 * - 模型常把 shell 写法原样塞进 JSON，如 `\;` / `\%` / `\d`，JSON 只允许 " \ / b f n r t u
 *   → 非法反斜杠补成 `\\`，解析后仍是原字符
 * - 字符串内出现裸换行/制表符 → 转成 `\n` / `\t`
 * 只在引号思考下处理，非字符串部分原样保留。
 */
function repairJsonStringEscapes(s) {
  let out = "";
  let inStr = false;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (!inStr) {
      if (ch === '"') inStr = true;
      out += ch;
      continue;
    }
    if (ch === '"') {
      inStr = false;
      out += ch;
      continue;
    }
    if (ch === "\n") {
      out += "\\n";
      continue;
    }
    if (ch === "\r") {
      out += "\\r";
      continue;
    }
    if (ch === "\t") {
      out += "\\t";
      continue;
    }
    if (ch === "\\") {
      const next = s[i + 1];
      if (next === undefined) {
        out += "\\\\";
        continue;
      }
      if (next === "u" && /^[0-9a-fA-F]{4}$/.test(s.slice(i + 2, i + 6))) {
        out += "\\u";
        continue;
      }
      if ('"\\/bfnrt'.includes(next)) {
        out += "\\" + next;
        i++;
        continue;
      }
      // 非法转义：保留反斜杠本身
      out += "\\\\";
      continue;
    }
    out += ch;
  }
  return out;
}

const JSON_TYPES = new Set(["string", "number", "integer", "boolean", "array", "object", "null"]);

function jsonValueType(value) {
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  if (typeof value === "number" && Number.isInteger(value)) return "integer";
  return typeof value;
}

function typeMatches(value, type) {
  switch (type) {
    case "null":
      return value === null;
    case "array":
      return Array.isArray(value);
    case "object":
      return value !== null && typeof value === "object" && !Array.isArray(value);
    case "integer":
      return typeof value === "number" && Number.isInteger(value);
    case "number":
      return typeof value === "number" && Number.isFinite(value);
    case "string":
      return typeof value === "string";
    case "boolean":
      return typeof value === "boolean";
    default:
      return true;
  }
}

/** 仅做无歧义的宽松转换：数字字符串→数字、true/false 字符串→布尔、JSON 字符串→数组/对象 */
function coerceToType(value, types) {
  if (typeof value !== "string") return null;
  const s = value.trim();
  if ((types.includes("number") || types.includes("integer")) && /^-?(?:\d+\.?\d*|\.\d+)$/.test(s)) {
    const n = Number(s);
    if (Number.isFinite(n) && types.some((t) => typeMatches(n, t))) return n;
  }
  if (types.includes("boolean") && (s === "true" || s === "false")) return s === "true";
  if ((types.includes("array") && s.startsWith("[")) || (types.includes("object") && s.startsWith("{"))) {
    try {
      const parsed = JSON.parse(s);
      if (types.some((t) => typeMatches(parsed, t))) return parsed;
    } catch {}
  }
  return null;
}

/**
 * 轻量参数校验：只检查声明了 properties 且显式写了 type 的字段。
 * - 缺少 required 字段、显式类型不匹配（且无法无歧义转换）→ 拒绝并给出原因
 * - 未声明 type / anyOf / oneOf 等复杂 schema、未声明的额外字段 → 放行，避免误伤
 * @returns {{ ok: true, arguments: object } | { ok: false, detail: string }}
 */
export function validateToolArguments(args, schema) {
  if (!schema || typeof schema !== "object") return { ok: true, arguments: args };
  const props =
    schema.properties && typeof schema.properties === "object" && !Array.isArray(schema.properties)
      ? schema.properties
      : null;
  if (!props) return { ok: true, arguments: args };

  const out = { ...args };
  const missing = [];
  for (const key of Array.isArray(schema.required) ? schema.required : []) {
    if (!Object.prototype.hasOwnProperty.call(out, key) || out[key] === undefined) missing.push(key);
  }
  if (missing.length) return { ok: false, detail: `缺少必填参数：${missing.join("、")}` };

  for (const [key, spec] of Object.entries(props)) {
    if (!Object.prototype.hasOwnProperty.call(out, key) || out[key] === undefined) continue;
    if (!spec || typeof spec !== "object") continue;
    const rawTypes = Array.isArray(spec.type) ? spec.type : spec.type ? [spec.type] : [];
    const types = rawTypes.filter((t) => JSON_TYPES.has(t));
    if (!types.length) continue; // 未声明 type 或只写了 anyOf/oneOf 的字段不校验
    const value = out[key];
    if (types.some((t) => typeMatches(value, t))) continue;
    const coerced = coerceToType(value, types);
    if (coerced !== null && types.some((t) => typeMatches(coerced, t))) {
      out[key] = coerced;
      continue;
    }
    return { ok: false, detail: `参数 "${key}" 应为 ${types.join("|")}，实际为 ${jsonValueType(value)}` };
  }
  return { ok: true, arguments: out };
}

function lookupToolSchema(toolSchemas, name) {
  if (!toolSchemas) return null;
  if (typeof toolSchemas.get === "function") return toolSchemas.get(name) || null;
  if (typeof toolSchemas === "object") {
    return Object.prototype.hasOwnProperty.call(toolSchemas, name) ? toolSchemas[name] : null;
  }
  return null;
}

function canonicalizeForCompare(value) {
  if (Array.isArray(value)) return value.map(canonicalizeForCompare);
  if (value && typeof value === "object") {
    const out = {};
    for (const k of Object.keys(value).sort()) out[k] = canonicalizeForCompare(value[k]);
    return out;
  }
  return value;
}

function callSignature(name, args) {
  return `${name}\u0000${JSON.stringify(canonicalizeForCompare(args))}`;
}

/** 尝试解析 <tool_call>...</tool_call> 内部的 JSON，返回 { ok, call } 或 { ok:false, reason, detail? } */
function parseToolCallBody(raw, allowedNames, idPrefix, toolSchemas = null) {
  let s = String(raw || "").trim();
  if (!s) return { ok: false, reason: "empty" };
  // 容错：部分模型偶尔会套一层 ```json ... ```
  const fence = s.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
  if (fence) s = fence[1].trim();
  const repaired = repairJsonStringEscapes(s);

  let obj;
  try {
    obj = JSON.parse(repaired);
  } catch {
    // 容错：模型偶发多写闭合花括号（如 ..."timeout":30}}}）或标签内夹带多余文本，提取首个配对对象即可
    obj = extractFirstJsonObject(repaired);
  }
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) return { ok: false, reason: "invalid_json" };

  const name = typeof obj.name === "string" ? obj.name.trim() : "";
  if (!name) return { ok: false, reason: "missing_name" };
  // 大小写容错：模型把 Bash 写成 bash 时唯一匹配则映射回声明的工具名
  let resolvedName = name;
  if (allowedNames && allowedNames.size > 0 && !allowedNames.has(name)) {
    const lower = name.toLowerCase();
    const matches = [...allowedNames].filter((n) => String(n).toLowerCase() === lower);
    if (matches.length === 1) resolvedName = matches[0];
    else return { ok: false, reason: "unknown_tool" };
  }

  let args = obj.arguments ?? obj.parameters ?? obj.input ?? {};
  if (typeof args === "string") {
    try {
      const parsed = JSON.parse(repairJsonStringEscapes(args));
      args = parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
    } catch {
      args = {};
    }
  }
  if (!args || typeof args !== "object" || Array.isArray(args)) {
    args = {};
  }

  const schema = lookupToolSchema(toolSchemas, resolvedName);
  if (schema) {
    const validated = validateToolArguments(args, schema);
    if (!validated.ok) return { ok: false, reason: "invalid_arguments", detail: validated.detail };
    args = validated.arguments;
  }

  return {
    ok: true,
    call: {
      id: newToolCallId(idPrefix),
      name: resolvedName,
      arguments: args,
      argumentsJson: JSON.stringify(args),
    },
  };
}

const MALFORMED_REASON_TEXT = {
  empty: "标签内容为空",
  invalid_json: "参数不是合法 JSON（常见原因：非法反斜杠转义、多写/漏写花括号、引号未转义）",
  missing_name: "缺少有效的 name 字段",
  unknown_tool: "name 不在声明的可用工具列表中",
  invalid_arguments: "参数不符合工具声明的参数格式",
};

/** 构造“上一条 tool_call 非法”时的纠正重试提示词（追加在原始 prompt 末尾） */
export function buildToolCallCorrectionPrompt(
  basePrompt,
  { reason = "invalid_json", detail = "", allowedNames = [], example = "" } = {},
) {
  // reason 可能带 `基础原因|明细`（例如 invalid_arguments|缺少必填参数：city）
  const [baseReason, inlineDetail] = String(reason || "invalid_json").split("|");
  const reasonKey = MALFORMED_REASON_TEXT[baseReason] ? baseReason : "invalid_json";
  const extraDetail = detail || inlineDetail || "";
  const text = `${MALFORMED_REASON_TEXT[reasonKey]}${extraDetail ? `：${extraDetail}` : ""}`;
  const names = Array.isArray(allowedNames) && allowedNames.length ? `可用工具：${allowedNames.join("、")}。` : "";
  const sample = example
    ? `格式示例（必须换成真实工具名和完整参数，禁止照抄示例值或写省略号）：${example}`
    : `请使用上文声明的真实工具名与完整参数，直接输出 <tool_call>...</tool_call>，不要把参数写成省略号。`;
  return (
    `${basePrompt}\n\n[工具调用格式纠错]\n` +
    `你上一条输出中的 <tool_call> 无法解析（${text}）。${names}\n` +
    `请重新输出格式完全正确的工具调用标签；` +
    `只输出需要调用工具时的标签（或正常回答正文），不要解释、不要用 Markdown 代码块包裹、不要复述上一条错误内容。\n` +
    `${sample}\n` +
    `必须使用严格 JSON：字符串里的反斜杠双写（例如 shell 的 \\; 要写成 \\\\;），双引号写成 \\\"，` +
    `花括号严格配对且只保留必要的闭合括号，字符串内不要出现裸换行。`
  );
}

const BUILTIN_KIND_TEXT = {
  file_operation: "文件/Shell 操作",
  generic_tool: "通用内置工具",
  gui_tool: "GUI/等待工具",
  file: "沙盒文件",
  link: "应用/链接发布",
};

/** 格式化豆包内置工具事件的简短描述（用于日志/纠偏提示/错误信息） */
export function describeBuiltinTool(ev = {}) {
  const kind = String(ev.kind || "builtin");
  const kindText = BUILTIN_KIND_TEXT[kind] || kind;
  const name = ev.toolName ? `「${ev.toolName}」` : "";
  const detail = ev.detail ? `（${String(ev.detail).slice(0, 80)}）` : "";
  return `${kindText}${name}${detail}`;
}

/** 构造“模型调用了豆包内置工具”时的纠偏重试提示词（追加在原始 prompt 末尾） */
export function buildBuiltinToolCorrectionPrompt(basePrompt, { event = {}, allowedNames = [], example = "" } = {}) {
  const label = describeBuiltinTool(event);
  const names =
    Array.isArray(allowedNames) && allowedNames.length
      ? `可用外部函数只有：${allowedNames.join("、")}。`
      : "";
  const sample = example
    ? `格式示例（必须换成真实工具名和完整参数，禁止照抄示例值或写省略号）：${example}`
    : `请使用上文声明的真实外部函数名与完整参数，直接输出 <tool_call>...</tool_call>，不要把参数写成省略号。`;
  return (
    `${basePrompt}\n\n[内置工具拦截纠偏]\n` +
    `你上一条回复调用了豆包内置工具（${label}）。它只能在豆包沙盒里执行，客户端看不到也无法控制，本轮已被网关中止。\n` +
    `严禁再使用任何豆包内置工具、沙盒、技能或发布能力；只能使用上面声明的外部函数。${names}\n` +
    `禁止改用豆包内置浏览器、沙盒预览或网页渲染/发布能力；所有文件修改必须用外部工具落在客户端当前工作区内。\n` +
    `请重新完成用户请求：需要读写文件、执行命令或查看本机状态时，只能以纯文本输出工具调用标签来调用外部函数；` +
    `严禁使用原生 function calling / tool_calls 直接调用任何函数（上游会把它当成豆包内置工具在沙盒执行）；` +
    `如果外部函数中没有对应能力，直接用文本说明缺少什么工具，不要假装已经创建文件或发布了应用。\n` +
    `${sample}`
  );
}

/** 模型在工具模式下仍然调用内置工具（重试后仍无改善）时的快速失败提示 */
export function builtinToolBlockedMessage(event = {}) {
  return (
    `模型仍试图调用豆包内置工具（${describeBuiltinTool(event)}），` +
    `该工具只会在豆包沙盒内执行、客户端无法控制；网关已中止本轮以避免豆包接管。` +
    `请重试，或在客户端提供对应的外部工具后由外部工具执行。`
  );
}

/** 计算 buffer 尾部与 target 前缀的最大重叠长度（避免流式泄漏半截 "<tool_call>"） */
function trailingPrefixLength(str, target) {
  const max = Math.min(str.length, target.length - 1);
  for (let len = max; len > 0; len--) {
    if (str.endsWith(target.slice(0, len))) return len;
  }
  return 0;
}

/**
 * 创建流式工具调用解析器。
 * - feed(chunk): 返回数组，元素为 { type: "text", text } / { type: "tool_call", call }
 *                / { type: "malformed_tool_call", raw, body, reason, detail? }
 * - flush():     流结束时冲刷残余缓冲，返回同格式数组
 * - getStats():  返回 { deduped }（本次回复内被合并的重复调用数）
 * 选项：
 * - toolSchemas: { 工具名: parameters } 或 Map，用于轻量参数校验（缺省不校验）
 * - dedupe:      同一轮回复内对 name+参数完全相同的重复调用只保留第一次（默认开启）
 */
export function createToolStreamParser({
  allowedNames = null,
  idPrefix = "call",
  toolSchemas = null,
  dedupe = true,
} = {}) {
  const allowed = allowedNames ? new Set(allowedNames) : null;
  let state = "text"; // "text" | "in_tag"
  let buffer = "";
  const seenCalls = new Set();
  let dedupedCount = 0;

  function pushParsed(events, parsed, raw, body) {
    if (parsed.ok) {
      const sig = callSignature(parsed.call.name, parsed.call.arguments);
      if (dedupe && seenCalls.has(sig)) {
        dedupedCount++;
        return;
      }
      seenCalls.add(sig);
      events.push({ type: "tool_call", call: parsed.call });
      return;
    }
    // 非法/未声明/参数不合法的工具调用：发出 malformed 事件交由协议层决定纠正重试或回退正文
    const ev = {
      type: "malformed_tool_call",
      raw,
      body,
      reason: parsed.reason || "invalid_json",
    };
    if (parsed.detail) ev.detail = parsed.detail;
    events.push(ev);
  }

  function drain(events) {
    while (buffer.length > 0) {
      if (state === "text") {
        const idx = buffer.indexOf(OPEN_TAG);
        if (idx >= 0) {
          if (idx > 0) events.push({ type: "text", text: buffer.slice(0, idx) });
          buffer = buffer.slice(idx + OPEN_TAG.length);
          state = "in_tag";
          continue;
        }
        const hold = trailingPrefixLength(buffer, OPEN_TAG);
        const safeLen = buffer.length - hold;
        if (safeLen > 0) {
          events.push({ type: "text", text: buffer.slice(0, safeLen) });
          buffer = buffer.slice(safeLen);
        }
        break;
      }

      // state === "in_tag"
      const endIdx = buffer.indexOf(CLOSE_TAG);
      if (endIdx < 0) break;

      const rawBody = buffer.slice(0, endIdx);
      buffer = buffer.slice(endIdx + CLOSE_TAG.length);
      state = "text";

      pushParsed(
        events,
        parseToolCallBody(rawBody, allowed, idPrefix, toolSchemas),
        `${OPEN_TAG}${rawBody}${CLOSE_TAG}`,
        rawBody,
      );
    }
  }

  return {
    feed(chunk) {
      if (!chunk) return [];
      buffer += chunk;
      const events = [];
      drain(events);
      return events;
    },
    flush() {
      const events = [];
      if (!buffer) return events;
      if (state === "in_tag") {
        // 容错：若模型漏写闭合标签 </tool_call>，仍尝试解析
        pushParsed(
          events,
          parseToolCallBody(buffer, allowed, idPrefix, toolSchemas),
          `${OPEN_TAG}${buffer}`,
          buffer,
        );
      } else {
        events.push({ type: "text", text: buffer });
      }
      buffer = "";
      state = "text";
      return events;
    },
    getStats() {
      return { deduped: dedupedCount };
    },
  };
}

/** 一次性解析完整文本中的正文与工具调用 */
export function parseToolCallsFromText(
  text,
  { allowedNames = null, idPrefix = "call", toolSchemas = null, dedupe = true } = {},
) {
  const parser = createToolStreamParser({ allowedNames, idPrefix, toolSchemas, dedupe });
  const events = [...parser.feed(String(text || "")), ...parser.flush()];
  let content = "";
  const toolCalls = [];
  const malformedToolCalls = [];
  for (const ev of events) {
    if (ev.type === "text") content += ev.text;
    else if (ev.type === "tool_call") toolCalls.push(ev.call);
    else if (ev.type === "malformed_tool_call") {
      const item = { raw: ev.raw, body: ev.body, reason: ev.reason };
      if (ev.detail) item.detail = ev.detail;
      malformedToolCalls.push(item);
      content += ev.raw || "";
    }
  }
  return {
    text: toolCalls.length ? content.trim() : content,
    toolCalls,
    malformedToolCalls,
    dedupedToolCalls: parser.getStats().deduped,
  };
}
