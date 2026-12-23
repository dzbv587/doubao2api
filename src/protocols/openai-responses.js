/**
 * OpenAI Responses 协议  POST /v1/responses
 *
 * 这是 OpenAI 2025 年推出的新接口，和 chat/completions 并行存在。
 * 文档：https://platform.openai.com/docs/api-reference/responses
 * 支持 tools / tool_choice（通过 Prompt 协议适配为标准 function_call 输出项）。
 */
import { randomBytes } from "node:crypto";
import { config } from "../config.js";
import { log } from "../logger.js";
import { normalize, run, responsesToMessages, peekConversationMeta } from "./core.js";
import { estimateTokens, buildUsage } from "../translate/response.js";
import {
  buildToolCallCorrectionPrompt,
  buildBuiltinToolCorrectionPrompt,
  builtinToolBlockedMessage,
  describeBuiltinTool,
  createToolStreamParser,
  parseToolCallsFromText,
} from "../translate/tools.js";

const rid = (p) => `${p}_${randomBytes(16).toString("hex")}`;

function errResp(message, { status = 400, code = null } = {}) {
  return {
    status,
    body: {
      error: { message, type: status >= 500 ? "upstream_error" : "invalid_request_error", param: null, code },
    },
  };
}

function toResponsesUsage(promptText, completionText) {
  const u = buildUsage(promptText, completionText);
  return {
    input_tokens: u.prompt_tokens,
    output_tokens: u.completion_tokens,
    total_tokens: u.total_tokens,
  };
}

export async function handleResponses(
  payload,
  { signal, conversationId = "", keepConversation = false, trace = null, sessionKey = "", _run = run } = {},
) {
  const { model, input, instructions, stream = false } = payload || {};
  if (!input) return { error: errResp("input 不能为空") };

  const messages = responsesToMessages({ instructions, input });
  if (!messages.some((m) => m.role !== "system")) {
    return { error: errResp("input 里没有用户消息") };
  }

  let norm;
  try {
    const effort = payload?.reasoning?.effort
      ? { minimal: 3, low: 3, medium: 5, high: 7 }[String(payload.reasoning.effort).toLowerCase()]
      : undefined;
    norm = await normalize({
      model,
      messages,
      reasoning: effort,
      defaultEffort: config.defaultReasoningEffort,
      tools: payload.tools,
      toolChoice: payload.tool_choice,
      memoryProfileKey: payload.memory_profile_key ?? payload.context_length,
    });
  } catch (e) {
    return { error: errResp(e.message, { status: e.httpStatus || 400, code: e.code || null }) };
  }

  const responseId = rid("resp");
  const msgId = rid("msg");
  const createdAt = Math.floor(Date.now() / 1000);
  const modelName = model || norm.modelKey;
  const inputTokens = estimateTokens(norm.prompt);
  const traceUpdate = (patch) => {
    try {
      trace?.update?.(patch);
    } catch {}
  };
  const nudgeEnabled = Boolean(config.toolNudgeRetry && norm.toolsEnabled);
  const sessionMode = Boolean(config.sessionReuse && sessionKey);
  const retryConversationId = (cid) => (keepConversation ? cid || conversationId || "" : conversationId);

  let events = _run({ ...norm, conversationId, keepConversation, signal, sessionKey, trace });
  let resolvedCid = conversationId || "";

  const baseResponse = (status, output, usage) => ({
    id: responseId,
    object: "response",
    created_at: createdAt,
    status,
    model: modelName,
    output,
    usage: usage || { input_tokens: inputTokens, output_tokens: 0, total_tokens: inputTokens },
    parallel_tool_calls: true,
    tool_choice: payload.tool_choice ?? "auto",
    tools: Array.isArray(payload.tools) ? payload.tools : [],
  });

  if (stream) {
    if (keepConversation && !resolvedCid) {
      const peeked = await peekConversationMeta(events, { signal });
      resolvedCid = peeked.conversationId;
      events = peeked.events;
    }

    return {
      stream: true,
      contentType: "text/event-stream",
      conversationId: resolvedCid || undefined,
      async *sse() {
        const send = (type, data) => `event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`;

        yield send("response.created", { response: baseResponse("in_progress", []) });
        yield send("response.in_progress", { response: baseResponse("in_progress", []) });

        if (!norm.toolsEnabled) {
          const item = {
            type: "message",
            id: msgId,
            status: "in_progress",
            role: "assistant",
            content: [],
          };
          yield send("response.output_item.added", { output_index: 0, item });
          yield send("response.content_part.added", {
            item_id: msgId,
            output_index: 0,
            content_index: 0,
            part: { type: "output_text", text: "", annotations: [] },
          });

          let full = "";
          for await (const ev of events) {
            if (ev.type === "text") {
              full += ev.text;
              yield send("response.output_text.delta", {
                item_id: msgId,
                output_index: 0,
                content_index: 0,
                delta: ev.text,
              });
            } else if (ev.type === "error") {
              yield send("response.failed", {
                response: baseResponse("failed", [], toResponsesUsage(norm.prompt, full)),
                error: { code: ev.code || "upstream_error", message: ev.message },
              });
              return;
            }
          }

          const finalUsage = toResponsesUsage(norm.prompt, full);
          const finalItem = {
            type: "message",
            id: msgId,
            status: "completed",
            role: "assistant",
            content: [{ type: "output_text", text: full, annotations: [] }],
          };
          yield send("response.output_text.done", {
            item_id: msgId,
            output_index: 0,
            content_index: 0,
            text: full,
          });
          yield send("response.content_part.done", {
            item_id: msgId,
            output_index: 0,
            content_index: 0,
            part: { type: "output_text", text: full, annotations: [] },
          });
          yield send("response.output_item.done", { output_index: 0, item: finalItem });
          yield send("response.completed", {
            response: baseResponse("completed", [finalItem], finalUsage),
          });
          return;
        }

        // 工具模式：动态输出 message 与 function_call output_item
        let toolParser = createToolStreamParser({ allowedNames: norm.allowedToolNames, idPrefix: "call", toolSchemas: norm.toolSchemas });
        const outputItems = [];
        let rawText = "";
        let openMsgIndex = -1;
        let openMsgId = null;
        let openMsgText = "";
        let nudgeUsed = false;
        let retryRequested = false;
        let retryReason = "";
        let retryEvent = null;
        let retryPrompt = null;
        let builtinBlocked = null;

        function* closeOpenMessage() {
          if (openMsgIndex < 0) return;
          const finalMsg = {
            type: "message",
            id: openMsgId,
            status: "completed",
            role: "assistant",
            content: [{ type: "output_text", text: openMsgText, annotations: [] }],
          };
          yield send("response.output_text.done", {
            item_id: openMsgId,
            output_index: openMsgIndex,
            content_index: 0,
            text: openMsgText,
          });
          yield send("response.content_part.done", {
            item_id: openMsgId,
            output_index: openMsgIndex,
            content_index: 0,
            part: { type: "output_text", text: openMsgText, annotations: [] },
          });
          yield send("response.output_item.done", { output_index: openMsgIndex, item: finalMsg });
          outputItems[openMsgIndex] = finalMsg;
          openMsgIndex = -1;
          openMsgId = null;
          openMsgText = "";
        }

        function* emitParsed(items) {
          for (const rawItem of items) {
            let item = rawItem;
            if (item.type === "malformed_tool_call") {
              if (nudgeEnabled && !nudgeUsed) {
                retryRequested = true;
                retryReason = `malformed_tool_call:${item.reason || "invalid_json"}${item.detail ? `|${item.detail}` : ""}`;
                return;
              }
              // 无重试机会时降级为正文
              item = { type: "text", text: item.raw || "" };
            }
            if (item.type === "text") {
              if (openMsgIndex < 0 && !item.text.trim()) continue;
              if (openMsgIndex < 0) {
                openMsgIndex = outputItems.length;
                openMsgId = rid("msg");
                openMsgText = "";
                const msgItem = {
                  type: "message",
                  id: openMsgId,
                  status: "in_progress",
                  role: "assistant",
                  content: [],
                };
                outputItems.push(msgItem);
                yield send("response.output_item.added", { output_index: openMsgIndex, item: msgItem });
                yield send("response.content_part.added", {
                  item_id: openMsgId,
                  output_index: openMsgIndex,
                  content_index: 0,
                  part: { type: "output_text", text: "", annotations: [] },
                });
              }
              openMsgText += item.text;
              yield send("response.output_text.delta", {
                item_id: openMsgId,
                output_index: openMsgIndex,
                content_index: 0,
                delta: item.text,
              });
            } else if (item.type === "tool_call") {
              yield* closeOpenMessage();
              const idx = outputItems.length;
              const fcId = rid("fc");
              const fcInProg = {
                type: "function_call",
                id: fcId,
                call_id: item.call.id,
                name: item.call.name,
                arguments: "",
                status: "in_progress",
              };
              yield send("response.output_item.added", { output_index: idx, item: fcInProg });
              yield send("response.function_call_arguments.delta", {
                item_id: fcId,
                output_index: idx,
                delta: item.call.argumentsJson,
              });
              yield send("response.function_call_arguments.done", {
                item_id: fcId,
                output_index: idx,
                arguments: item.call.argumentsJson,
              });
              const fcDone = { ...fcInProg, arguments: item.call.argumentsJson, status: "completed" };
              outputItems.push(fcDone);
              yield send("response.output_item.done", { output_index: idx, item: fcDone });
            }
          }
        }

        let attemptEvents = events;
        while (true) {
          retryRequested = false;
          retryReason = "";
          retryEvent = null;
          builtinBlocked = null;
          if (retryPrompt) {
            const retryCid = sessionMode ? "" : retryConversationId(resolvedCid);
            if (sessionMode) resolvedCid = "";
            attemptEvents = _run({
              ...norm,
              prompt: retryPrompt,
              conversationId: retryCid,
              keepConversation: sessionMode ? true : keepConversation,
              signal,
              sessionKey,
              trace,
              allowSessionReuse: false,
            });
            retryPrompt = null;
            toolParser = createToolStreamParser({ allowedNames: norm.allowedToolNames, idPrefix: "call", toolSchemas: norm.toolSchemas });
          }
          for await (const ev of attemptEvents) {
            if (ev.conversationId && !resolvedCid) resolvedCid = String(ev.conversationId);
            if (ev.type === "text") {
              rawText += ev.text;
              yield* emitParsed(toolParser.feed(ev.text));
              if (retryRequested) break;
            } else if (ev.type === "builtin_tool") {
              if (nudgeEnabled && !nudgeUsed) {
                retryRequested = true;
                retryEvent = ev;
                retryReason = `builtin_tool:${ev.kind || "builtin"}:${ev.toolName || ""}`;
              } else {
                builtinBlocked = ev;
              }
              break;
            } else if (ev.type === "error") {
              yield send("response.failed", {
                response: baseResponse("failed", outputItems, toResponsesUsage(norm.prompt, rawText)),
                error: { code: ev.code || "upstream_error", message: ev.message },
              });
              return;
            }
          }
          if (builtinBlocked) {
            yield* closeOpenMessage();
            const message = builtinToolBlockedMessage(builtinBlocked);
            traceUpdate({ error: { code: "BUILTIN_TOOL_BLOCKED", kind: "builtin_tool", message } });
            log.warn(`内置工具拦截：重试后仍调用豆包内置工具（${describeBuiltinTool(builtinBlocked)}），快速失败`);
            yield send("response.failed", {
              response: baseResponse("failed", outputItems, toResponsesUsage(norm.prompt, rawText)),
              error: { code: "builtin_tool_blocked", message },
            });
            return;
          }
          if (retryRequested && !nudgeUsed) {
            yield* closeOpenMessage();
            nudgeUsed = true;
            traceUpdate({ toolNudgeRetry: true, toolNudgeReason: retryReason });
            if (retryReason.startsWith("builtin_tool:")) {
              log.warn(`工具调用兜底重试：模型调用豆包内置工具（${retryReason}），按禁用内置工具提示重试一次`);
              retryPrompt = buildBuiltinToolCorrectionPrompt(norm.prompt, {
                event: retryEvent,
                allowedNames: norm.allowedToolNames,
            example: norm.toolCallExample,
              });
            } else {
              const detail = retryReason.slice("malformed_tool_call:".length) || "invalid_json";
              log.warn(`工具调用兜底重试：tool_call 参数非法（${retryReason}），按格式纠错提示重试一次`);
              retryPrompt = buildToolCallCorrectionPrompt(norm.prompt, {
                reason: detail,
                allowedNames: norm.allowedToolNames,
            example: norm.toolCallExample,
              });
            }
            continue;
          }
          break;
        }

        yield* emitParsed(toolParser.flush());
        yield* closeOpenMessage();

        if (!outputItems.length) {
          const emptyMsg = {
            type: "message",
            id: msgId,
            status: "completed",
            role: "assistant",
            content: [{ type: "output_text", text: "", annotations: [] }],
          };
          outputItems.push(emptyMsg);
        }

        yield send("response.completed", {
          response: baseResponse("completed", outputItems, toResponsesUsage(norm.prompt, rawText)),
        });
      },
    };
  }

  let rawContent = "";
  let retryPrompt = null;
  let nudgeUsed = false;
  let parsedResult = null;
  while (true) {
    let attemptEvents = events;
    let builtin = null;
    if (retryPrompt) {
      const retryCid = sessionMode ? "" : retryConversationId(resolvedCid);
      if (sessionMode) resolvedCid = "";
      attemptEvents = _run({
        ...norm,
        prompt: retryPrompt,
        conversationId: retryCid,
        keepConversation: sessionMode ? true : keepConversation,
        signal,
        sessionKey,
        trace,
        allowSessionReuse: false,
      });
      retryPrompt = null;
    }
    rawContent = "";
    for await (const ev of attemptEvents) {
      if (ev.conversationId && !resolvedCid) resolvedCid = String(ev.conversationId);
      if (ev.type === "text") rawContent += ev.text;
      else if (ev.type === "builtin_tool") {
        if (norm.toolsEnabled) {
          builtin = ev;
          break;
        }
      } else if (ev.type === "error") return { error: errResp(ev.message, { status: ev.httpStatus || 502, code: ev.code ?? null }) };
    }
    if (builtin) {
      if (nudgeEnabled && !nudgeUsed) {
        nudgeUsed = true;
        const reason = `builtin_tool:${builtin.kind || "builtin"}:${builtin.toolName || ""}`;
        traceUpdate({ toolNudgeRetry: true, toolNudgeReason: reason });
        log.warn(`工具调用兜底重试：模型调用豆包内置工具（${reason}），按禁用内置工具提示重试一次`);
        retryPrompt = buildBuiltinToolCorrectionPrompt(norm.prompt, {
          event: builtin,
          allowedNames: norm.allowedToolNames,
            example: norm.toolCallExample,
        });
        continue;
      }
      const message = builtinToolBlockedMessage(builtin);
      traceUpdate({ error: { code: "BUILTIN_TOOL_BLOCKED", kind: "builtin_tool", message } });
      log.warn(`内置工具拦截：重试后仍调用豆包内置工具（${describeBuiltinTool(builtin)}），快速失败`);
      return { error: errResp(message, { status: 502, code: "builtin_tool_blocked" }) };
    }
    parsedResult = norm.toolsEnabled
      ? parseToolCallsFromText(rawContent, { allowedNames: norm.allowedToolNames, idPrefix: "call", toolSchemas: norm.toolSchemas })
      : null;
    const malformed = parsedResult?.malformedToolCalls || [];
    if (nudgeEnabled && !nudgeUsed && malformed.length > 0) {
      nudgeUsed = true;
      const reason = `malformed_tool_call:${malformed[0].reason || "invalid_json"}${malformed[0].detail ? `|${malformed[0].detail}` : ""}`;
      traceUpdate({ toolNudgeRetry: true, toolNudgeReason: reason });
      log.warn(`工具调用兜底重试：tool_call 参数非法（${reason}），按格式纠错提示重试一次`);
      retryPrompt = buildToolCallCorrectionPrompt(norm.prompt, {
        reason: malformed[0].reason || "invalid_json",
        detail: malformed[0].detail || "",
        allowedNames: norm.allowedToolNames,
            example: norm.toolCallExample,
      });
      continue;
    }
    break;
  }

  const output = [];
  if (norm.toolsEnabled) {
    const parsed = parsedResult;
    if (parsed.text || !parsed.toolCalls.length) {
      output.push({
        type: "message",
        id: msgId,
        status: "completed",
        role: "assistant",
        content: [{ type: "output_text", text: parsed.text, annotations: [] }],
      });
    }
    for (const tc of parsed.toolCalls) {
      output.push({
        type: "function_call",
        id: rid("fc"),
        call_id: tc.id,
        name: tc.name,
        arguments: tc.argumentsJson,
        status: "completed",
      });
    }
  } else {
    output.push({
      type: "message",
      id: msgId,
      status: "completed",
      role: "assistant",
      content: [{ type: "output_text", text: rawContent, annotations: [] }],
    });
  }

  return {
    conversationId: keepConversation ? resolvedCid || undefined : undefined,
    body: baseResponse("completed", output, toResponsesUsage(norm.prompt, rawContent)),
  };
}
