/**
 * OpenAI <-> 豆包 协议转换。
 *
 * 豆包是「一个会话一次提问」的有状态模型，OpenAI 是「每次带全量 messages」的无状态模型。
 * 默认采用无状态策略：每次请求都新建一个豆包会话，把历史 messages 拍平进 prompt。
 * 好处是并发/分支不会互相污染，代价是历史上下文需要重复传。
 * S06 会话复用时，调用方可用 buildPromptPlan / matchPromptPlan / buildIncrementalPrompt
 * 只把新增的尾部消息发给同一上游会话（依赖豆包服务端按 conversation_id 保留历史）。
 */
import { createHash } from "node:crypto";
import { formatToolCallTag } from "./tools.js";

const sha256 = (text) => createHash("sha256").update(String(text)).digest("hex");

/** 历史尾部全是工具返回时，追加给模型的继续指令（全量与增量保持一致） */
export const CONTINUE_AFTER_TOOL_PROMPT =
  "请根据以上工具返回结果继续回复用户；若仍需调用工具，请继续按 <tool_call> 格式输出。";

/** 把 OpenAI 的 content（string | 数组）压成纯文本 */
export function contentToText(content) {
  if (content == null) return "";
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (typeof part === "string") return part;
        if (part?.type === "text" || part?.type === "input_text" || part?.type === "output_text") return part.text || "";
        if (part?.type === "image_url" || part?.type === "input_image") return "[图片]";
        return "";
      })
      .filter(Boolean)
      .join("\n");
  }
  return String(content);
}

function isToolResultMsg(m) {
  return m?.role === "tool" || m?.role === "function";
}

function formatToolResult(m) {
  const namePart = m.name ? ` ${m.name}` : "";
  const idPart = m.tool_call_id ? ` (${m.tool_call_id})` : "";
  const errPart = m.is_error ? " [错误]" : "";
  return `[工具返回${namePart}${idPart}${errPart}]\n${contentToText(m.content)}`;
}

function formatMessageBody(m) {
  if (isToolResultMsg(m)) return formatToolResult(m);
  const segs = [];
  const text = contentToText(m.content);
  if (text) segs.push(text);
  if (Array.isArray(m.tool_calls)) {
    for (const tc of m.tool_calls) {
      const fn = tc?.function || tc;
      if (fn?.name) segs.push(formatToolCallTag(fn.name, fn.arguments));
    }
  } else if (m.function_call?.name) {
    segs.push(formatToolCallTag(m.function_call.name, m.function_call.arguments));
  }
  return segs.join("\n").trim();
}

function isSystemMessage(m) {
  return m?.role === "system" || m?.role === "developer";
}

function buildSystemBlock(messages, toolsPrompt) {
  // 豆包工作模式模型会把客户端 system prompt 里的 <rules>（如 pi 的
  // “Use read / Use bash / Use edit...”）当成内置工具指令，导致不输出
  // <tool_call>，而是编造“Function(read) not found”之类的失败结果。
  // 启用外部工具协议时必须移除这段，保留 <tools> 目录段与正常对话规则。
  const sanitizeSystem = (text) =>
    toolsPrompt ? String(text).replace(/<rules>[\s\S]*?<\/rules>/gi, "") : String(text);

  const systemParts = messages
    .filter(isSystemMessage)
    .map((m) => sanitizeSystem(contentToText(m.content)))
    .filter(Boolean);
  if (toolsPrompt) systemParts.push(toolsPrompt);
  return systemParts.join("\n\n");
}

/**
 * 把 OpenAI messages 拍平成一段给豆包的提问文本。
 * @param {Array} messages
 * @param {{ toolsPrompt?: string }} [opts]
 * @returns {string}
 */
export function messagesToPrompt(messages, { toolsPrompt = "" } = {}) {
  if (!Array.isArray(messages) || messages.length === 0) {
    throw new Error("messages 不能为空");
  }

  const system = buildSystemBlock(messages, toolsPrompt);

  const rest = messages.filter((m) => !isSystemMessage(m));
  if (rest.length === 0) throw new Error("messages 里没有用户消息");

  // 尾部若连续出现一个或多个工具返回消息，将其整体作为本轮输入交给模型继续作答
  let splitIdx = rest.length - 1;
  if (isToolResultMsg(rest[rest.length - 1])) {
    while (splitIdx > 0 && isToolResultMsg(rest[splitIdx - 1])) {
      splitIdx--;
    }
  }

  const history = rest.slice(0, splitIdx);
  const tail = rest.slice(splitIdx);

  const parts = [];
  if (system) parts.push(`[系统指令]\n${system}`);
  if (history.length) {
    parts.push("[对话历史]");
    for (const m of history) {
      if (isToolResultMsg(m)) {
        parts.push(formatToolResult(m));
      } else {
        const role = m.role === "user" ? "用户" : m.role === "assistant" ? "助手" : m.role;
        const body = formatMessageBody(m);
        if (body) parts.push(`${role}：${body}`);
      }
    }
  }

  if (tail.every(isToolResultMsg)) {
    parts.push(tail.map(formatToolResult).join("\n\n"));
    parts.push(CONTINUE_AFTER_TOOL_PROMPT);
  } else {
    parts.push(tail.map(formatMessageBody).filter(Boolean).join("\n\n"));
  }

  return parts.join("\n\n").trim();
}

/**
 * 为会话增量复用生成消息指纹计划（只含哈希与增量文本，不用于拼全量 prompt）。
 * - hashes[0] 是 system + toolsPrompt 的哈希（工具清单或系统提示变化会触发重建）
 * - 其余哈希对应非 assistant 的输入消息（user/tool/...），assistant 回复由上游自行保留，不参与哈希
 * @returns {{ systemHash: string, inputs: Array<{role:string,isToolResult:boolean,text:string,hash:string}>, hashes: string[] }}
 */
export function buildPromptPlan(messages, { toolsPrompt = "", imageKeys = null } = {}) {
  if (!Array.isArray(messages) || messages.length === 0) throw new Error("messages 不能为空");
  const system = buildSystemBlock(messages, toolsPrompt);
  const rest = messages
    .map((m, index) => ({ m, index }))
    .filter(({ m }) => !isSystemMessage(m));
  if (rest.length === 0) throw new Error("messages 里没有用户消息");

  const inputs = [];
  for (const { m, index } of rest) {
    if (m?.role === "assistant") continue;
    const isToolResult = isToolResultMsg(m);
    const text = isToolResult ? formatToolResult(m) : formatMessageBody(m);
    const role = isToolResult ? "tool" : String(m?.role || "user");
    const imgKey = imageKeys && typeof imageKeys.get === "function" ? imageKeys.get(index) : "";
    inputs.push({
      role,
      isToolResult,
      text,
      hash: sha256(`${role}\0${text}${imgKey ? `\0img:${imgKey}` : ""}`),
    });
  }
  const systemHash = sha256(`system\0${system}`);
  return { systemHash, inputs, hashes: [systemHash, ...inputs.map((i) => i.hash)] };
}

/**
 * 判断当前请求是否延续已发送过的历史前缀。
 * 返回 { ok: true, sentInputCount } 时 sentInputCount 为上游已消费的输入消息条数；
 * 否则返回 { ok: false, reason }。
 */
export function matchPromptPlan(plan, storedHashes) {
  if (!plan || !Array.isArray(storedHashes) || storedHashes.length === 0) {
    return { ok: false, reason: "no_session" };
  }
  if (storedHashes[0] !== plan.systemHash) return { ok: false, reason: "system_changed" };
  if (plan.hashes.length <= storedHashes.length) return { ok: false, reason: "no_new_messages" };
  for (let i = 1; i < storedHashes.length; i++) {
    if (storedHashes[i] !== plan.hashes[i]) return { ok: false, reason: "prefix_mismatch" };
  }
  return { ok: true, sentInputCount: storedHashes.length - 1 };
}

/**
 * 只拼接尚未发送过的新增输入（user/tool 消息）文本，作为增量请求的 text。
 * 规则与 messagesToPrompt 的尾部一致：尾部全是工具返回时追加继续指令。
 */
export function buildIncrementalPrompt(plan, sentInputCount) {
  if (!plan || !Array.isArray(plan.inputs)) return "";
  const start = Math.max(0, Number(sentInputCount) || 0);
  const items = plan.inputs.slice(start);
  if (!items.length) return "";
  if (items.every((i) => i.isToolResult)) {
    return `${items.map((i) => i.text).join("\n\n")}\n\n${CONTINUE_AFTER_TOOL_PROMPT}`;
  }
  return items
    .map((i) => i.text)
    .filter(Boolean)
    .join("\n\n")
    .trim();
}

/**
 * 从 OpenAI 请求里取推理档位，映射到豆包模型的数字档位。
 * pi 等客户端的思考档位：off/minimal/low/medium/high/xhigh/max。
 * 豆包第三方模型常见档位：3/4/5/6/7（Qwen 等为 3/5/6，后续由 clampEffort 对齐）。
 * off/none 返回 0，表示关闭思考（不再回落到默认档位）。
 */
export function resolveReasoningEffort(req) {
  const raw = req?.reasoning_effort ?? req?.reasoning;
  if (raw == null) return null;
  if (typeof raw === "number" && Number.isFinite(raw)) return raw;
  const map = {
    off: 0,
    none: 0,
    disabled: 0,
    minimal: 3,
    low: 4,
    medium: 5,
    high: 6,
    xhigh: 7,
    max: 7,
  };
  return map[String(raw).trim().toLowerCase()] ?? null;
}
