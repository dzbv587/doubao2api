/**
 * 工具调用纠偏重试 / 内置工具拦截的公共逻辑。
 *
 * 三套协议（OpenAI Chat / Anthropic Messages / OpenAI Responses）共用：
 * - 重试原因编码（malformed_tool_call / builtin_tool / tool_call_failure_text）
 * - 纠偏提示词构造、日志与 trace 记录
 * - 重试请求参数（全量重建 prompt、禁用会话复用、按会话模式清理 cid）
 * - 非流式重试循环（内置工具、非法参数、正文声称工具异常）
 */
import { log } from "../logger.js";
import {
  looksLikeToolCallFailure,
  buildToolCallCorrectionPrompt,
  buildBuiltinToolCorrectionPrompt,
  builtinToolBlockedMessage,
  describeBuiltinTool,
  parseToolCallsFromText,
} from "../translate/tools.js";

/** trace.update 的安全包装（trace 为空或抛错都不影响主流程） */
export function makeTraceUpdate(trace) {
  return (patch) => {
    try {
      trace?.update?.(patch);
    } catch {}
  };
}

export function malformedToolReason(item = {}) {
  return `malformed_tool_call:${item.reason || "invalid_json"}${item.detail ? `|${item.detail}` : ""}`;
}

export function builtinToolReason(ev = {}) {
  return `builtin_tool:${ev.kind || "builtin"}:${ev.toolName || ""}`;
}

/** 从 reason 字符串还原内置工具事件（重试时若没有原始事件对象可用） */
function builtinEventFromReason(reason) {
  const parts = String(reason).split(":");
  return { kind: parts[1] || "builtin", toolName: parts.slice(2).join(":") };
}

function buildNudgedPrompt(prompt, allowedNames) {
  const names = allowedNames?.length ? `（可用工具：${allowedNames.join("、")}）` : "";
  return (
    `${prompt}\n\n[工具调用纠偏]\n` +
    `上一条回复错误地声称工具接口不可用或出现格式异常。工具当前完全可用${names}。` +
    `如果需要工具，请直接输出 <tool_call>{"name":"工具名","arguments":{...}}</tool_call>，` +
    `不要在正文里解释工具接口、格式错误或声称无法调用工具。`
  );
}

/**
 * 根据重试原因构造纠偏提示词，同时记录 trace 与告警日志。
 * @param {{ norm: object, reason: string, retryEvent?: object|null, traceUpdate?: Function }} opts
 * @returns {string} 追加了纠偏提示的完整 prompt
 */
export function planToolRetry({ norm, reason, retryEvent = null, traceUpdate = () => {} }) {
  traceUpdate({ toolNudgeRetry: true, toolNudgeReason: reason });
  if (reason.startsWith("builtin_tool:")) {
    log.warn(`工具调用兜底重试：模型调用豆包内置工具（${reason}），按禁用内置工具提示重试一次`);
    return buildBuiltinToolCorrectionPrompt(norm.prompt, {
      event: retryEvent || builtinEventFromReason(reason),
      allowedNames: norm.allowedToolNames,
      example: norm.toolCallExample,
    });
  }
  if (reason.startsWith("malformed_tool_call:")) {
    log.warn(`工具调用兜底重试：tool_call 参数非法（${reason}），按格式纠错提示重试一次`);
    return buildToolCallCorrectionPrompt(norm.prompt, {
      reason: reason.slice("malformed_tool_call:".length),
      allowedNames: norm.allowedToolNames,
      example: norm.toolCallExample,
    });
  }
  log.warn("工具调用兜底重试：首段正文疑似声称工具接口异常，按纠偏提示重试一次");
  return buildNudgedPrompt(norm.prompt, norm.allowedToolNames);
}

/**
 * 发起一次纠偏重试的上游请求（全量 prompt、禁用会话复用）。
 * 会话复用模式下重试必须开新会话，返回 resetResolvedCid=true 让调用方丢弃旧的 resolvedCid。
 */
export function startToolRetry({
  _run,
  norm,
  prompt,
  resolvedCid = "",
  keepConversation = false,
  conversationId = "",
  sessionMode = false,
  signal,
  sessionKey,
  trace,
}) {
  const retryCid = sessionMode
    ? ""
    : keepConversation
      ? resolvedCid || conversationId || ""
      : conversationId;
  const events = _run({
    ...norm,
    prompt,
    conversationId: retryCid,
    keepConversation: sessionMode ? true : keepConversation,
    signal,
    sessionKey,
    trace,
    allowSessionReuse: false,
  });
  return { events, resetResolvedCid: sessionMode };
}

/** 内置工具拦截快速失败：写 trace、打日志并返回对外的错误文案 */
export function blockBuiltinTool(builtin, traceUpdate = () => {}, extraTrace = {}) {
  const message = builtinToolBlockedMessage(builtin);
  traceUpdate({ error: { code: "BUILTIN_TOOL_BLOCKED", kind: "builtin_tool", message }, ...extraTrace });
  log.warn(`内置工具拦截：重试后仍调用豆包内置工具（${describeBuiltinTool(builtin)}），快速失败`);
  return message;
}

/**
 * 非流式工具重试循环。
 *
 * 处理三类可纠偏情况（最多重试一次）：
 * 1. 模型调用豆包内置工具 → 按禁用内置工具提示重试；再次发生则快速失败
 * 2. 解析出 malformed_tool_call → 按格式纠错提示重试
 * 3. （checkTextFailure=true 时）正文声称工具接口异常且无 tool_call → 按纠偏提示重试
 *
 * @returns {Promise<
 *   | { type: "ok", rawContent: string, reasoningContent: string, parsed: object|null, resolvedCid: string, nudgeUsed: boolean, finishReason: string }
 *   | { type: "error", ev: object, resolvedCid: string }
 *   | { type: "blocked", message: string, resolvedCid: string }
 * >}
 */
export async function runToolAttempts({
  _run,
  norm,
  events,
  resolvedCid = "",
  toolsEnabled,
  nudgeEnabled,
  sessionMode = false,
  keepConversation = false,
  conversationId = "",
  signal,
  sessionKey,
  trace,
  traceUpdate = makeTraceUpdate(trace),
  idPrefix = "call",
  checkTextFailure = false,
  onError = null,
}) {
  let nudgeUsed = false;
  let cid = resolvedCid;
  let currentEvents = events;

  const retryWith = (reason, retryEvent = null) => {
    const prompt = planToolRetry({ norm, reason, retryEvent, traceUpdate });
    const started = startToolRetry({
      _run,
      norm,
      prompt,
      resolvedCid: cid,
      keepConversation,
      conversationId,
      sessionMode,
      signal,
      sessionKey,
      trace,
    });
    if (started.resetResolvedCid) cid = "";
    currentEvents = started.events;
  };

  while (true) {
    let rawContent = "";
    let reasoningParts = [];
    let finishReason = "stop";
    let builtin = null;

    for await (const ev of currentEvents) {
      if (ev.conversationId && !cid) cid = String(ev.conversationId);
      if (ev.type === "reasoning") reasoningParts.push(ev.text);
      else if (ev.type === "text") rawContent += ev.text;
      else if (ev.type === "builtin_tool") {
        if (toolsEnabled) {
          builtin = ev;
          break;
        }
      } else if (ev.type === "error") {
        onError?.(ev);
        return { type: "error", ev, resolvedCid: cid };
      } else if (ev.type === "end") finishReason = ev.reason || "stop";
    }

    const reasoningContent = reasoningParts.join("\n");

    if (builtin) {
      if (nudgeEnabled && !nudgeUsed) {
        nudgeUsed = true;
        retryWith(builtinToolReason(builtin), builtin);
        continue;
      }
      const message = blockBuiltinTool(builtin, traceUpdate);
      return { type: "blocked", message, resolvedCid: cid };
    }

    let parsed = null;
    if (toolsEnabled) {
      parsed = parseToolCallsFromText(rawContent, {
        allowedNames: norm.allowedToolNames,
        idPrefix,
        toolSchemas: norm.toolSchemas,
      });
    }

    const malformed = parsed?.malformedToolCalls || [];
    if (nudgeEnabled && !nudgeUsed && malformed.length > 0) {
      nudgeUsed = true;
      retryWith(malformedToolReason(malformed[0]));
      continue;
    }

    if (
      checkTextFailure &&
      nudgeEnabled &&
      !nudgeUsed &&
      parsed &&
      parsed.toolCalls.length === 0 &&
      looksLikeToolCallFailure(parsed.text)
    ) {
      nudgeUsed = true;
      retryWith("tool_call_failure_text");
      continue;
    }

    return { type: "ok", rawContent, reasoningContent, parsed, resolvedCid: cid, nudgeUsed, finishReason };
  }
}
