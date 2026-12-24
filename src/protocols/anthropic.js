/**
 * Anthropic Messages 协议  POST /v1/messages
 *
 * 供 Claude Code / Claude SDK / 各类支持 Anthropic 协议的客户端使用。
 * 文档：https://docs.anthropic.com/en/api/messages
 * 支持 tools / tool_choice（通过 Prompt 协议适配为标准 tool_use 块与 stop_reason="tool_use"）。
 */
import { randomBytes } from "node:crypto";
import { config } from "../config.js";
import { normalize, run, anthropicToMessages, peekConversationMeta } from "./core.js";
import { estimateTokens } from "../translate/response.js";
import { createToolStreamParser } from "../translate/tools.js";
import {
  makeTraceUpdate,
  planToolRetry,
  startToolRetry,
  blockBuiltinTool,
  malformedToolReason,
  builtinToolReason,
  runToolAttempts,
} from "./tool-retry.js";

const mid = () => `msg_${randomBytes(16).toString("hex")}`;

function errResp(message, { status = 400, type = "invalid_request_error" } = {}) {
  return { status, body: { type: "error", error: { type, message } } };
}

export async function handleAnthropicMessages(
  payload,
  { signal, conversationId = "", keepConversation = false, trace = null, sessionKey = "", _run = run } = {},
) {
  const { model, messages, system, stream = false } = payload || {};
  if (!Array.isArray(messages) || !messages.length) {
    return { error: errResp("messages 不能为空") };
  }

  const openaiMessages = anthropicToMessages({ system, messages });
  if (!openaiMessages.some((m) => m.role !== "system")) {
    return { error: errResp("messages 里没有用户消息") };
  }

  let norm;
  try {
    norm = await normalize({
      model,
      messages: openaiMessages,
      reasoning: undefined,
      defaultEffort: config.defaultReasoningEffort,
      tools: payload.tools,
      toolChoice: payload.tool_choice,
      memoryProfileKey: payload.memory_profile_key ?? payload.context_length,
    });
  } catch (e) {
    return { error: errResp(e.message, { status: e.httpStatus || 400 }) };
  }

  const id = mid();
  const modelName = model || norm.modelKey;
  const inputTokens = estimateTokens(norm.prompt);
  const traceUpdate = makeTraceUpdate(trace);
  const nudgeEnabled = Boolean(config.toolNudgeRetry && norm.toolsEnabled);
  const sessionMode = Boolean(config.sessionReuse && sessionKey);

  let events = _run({ ...norm, conversationId, keepConversation, signal, sessionKey, trace });
  let resolvedCid = conversationId || "";

  if (stream) {
    if (keepConversation && !resolvedCid) {
      const peeked = await peekConversationMeta(events, { signal });
      resolvedCid = peeked.conversationId;
      events = peeked.events;
    }

    return {
      stream: true,
      conversationId: resolvedCid || undefined,
      async *sse() {
        const send = (type, data) => `event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`;

        yield send("message_start", {
          message: {
            id,
            type: "message",
            role: "assistant",
            model: modelName,
            content: [],
            stop_reason: null,
            stop_sequence: null,
            usage: { input_tokens: inputTokens, output_tokens: 0 },
          },
        });

        if (!norm.toolsEnabled) {
          yield send("content_block_start", {
            index: 0,
            content_block: { type: "text", text: "" },
          });
          yield send("ping", {});

          let fullText = "";
          for await (const ev of events) {
            if (ev.type === "text") {
              fullText += ev.text;
              yield send("content_block_delta", {
                index: 0,
                delta: { type: "text_delta", text: ev.text },
              });
            } else if (ev.type === "error") {
              yield send("error", {
                error: {
                  type: ev.kind === "rate" ? "rate_limit_error" : ev.kind === "auth" ? "authentication_error" : "api_error",
                  message: ev.message,
                },
              });
              return;
            }
          }

          yield send("content_block_stop", { index: 0 });
          yield send("message_delta", {
            delta: { stop_reason: "end_turn", stop_sequence: null },
            usage: { output_tokens: estimateTokens(fullText) },
          });
          yield send("message_stop", {});
          return;
        }

        // 工具模式：动态管理 text 与 tool_use content_block 序号
        yield send("ping", {});
        let toolParser = createToolStreamParser({ allowedNames: norm.allowedToolNames, idPrefix: "toolu", toolSchemas: norm.toolSchemas });
        let rawText = "";
        let nextIndex = 0;
        let openTextIndex = -1;
        let toolCount = 0;
        let nudgeUsed = false;
        let retryRequested = false;
        let retryReason = "";
        let retryEvent = null;
        let builtinBlocked = null;

        function* emitParsed(items) {
          for (const rawItem of items) {
            let item = rawItem;
            if (item.type === "malformed_tool_call") {
              if (nudgeEnabled && !nudgeUsed) {
                retryRequested = true;
                retryReason = malformedToolReason(item);
                return;
              }
              // 无重试机会时降级为正文
              item = { type: "text", text: item.raw || "" };
            }
            if (item.type === "text") {
              if (openTextIndex < 0 && !item.text.trim()) continue;
              if (openTextIndex < 0) {
                openTextIndex = nextIndex++;
                yield send("content_block_start", {
                  index: openTextIndex,
                  content_block: { type: "text", text: "" },
                });
              }
              yield send("content_block_delta", {
                index: openTextIndex,
                delta: { type: "text_delta", text: item.text },
              });
            } else if (item.type === "tool_call") {
              if (openTextIndex >= 0) {
                yield send("content_block_stop", { index: openTextIndex });
                openTextIndex = -1;
              }
              const idx = nextIndex++;
              toolCount++;
              yield send("content_block_start", {
                index: idx,
                content_block: {
                  type: "tool_use",
                  id: item.call.id,
                  name: item.call.name,
                  input: {},
                },
              });
              yield send("content_block_delta", {
                index: idx,
                delta: { type: "input_json_delta", partial_json: item.call.argumentsJson },
              });
              yield send("content_block_stop", { index: idx });
            }
          }
        }

        let attemptEvents = events;
        while (true) {
          retryRequested = false;
          retryReason = "";
          retryEvent = null;
          builtinBlocked = null;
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
                retryReason = builtinToolReason(ev);
              } else {
                builtinBlocked = ev;
              }
              break;
            } else if (ev.type === "error") {
              yield send("error", {
                error: {
                  type: ev.kind === "rate" ? "rate_limit_error" : ev.kind === "auth" ? "authentication_error" : "api_error",
                  message: ev.message,
                },
              });
              return;
            }
          }
          if (builtinBlocked) {
            if (openTextIndex >= 0) {
              yield send("content_block_stop", { index: openTextIndex });
              openTextIndex = -1;
            }
            const message = blockBuiltinTool(builtinBlocked, traceUpdate);
            yield send("error", { error: { type: "api_error", message } });
            return;
          }
          if (retryRequested && !nudgeUsed) {
            if (openTextIndex >= 0) {
              yield send("content_block_stop", { index: openTextIndex });
              openTextIndex = -1;
            }
            nudgeUsed = true;
            const prompt = planToolRetry({ norm, reason: retryReason, retryEvent, traceUpdate });
            const started = startToolRetry({
              _run,
              norm,
              prompt,
              resolvedCid,
              keepConversation,
              conversationId,
              sessionMode,
              signal,
              sessionKey,
              trace,
            });
            if (started.resetResolvedCid) resolvedCid = "";
            attemptEvents = started.events;
            toolParser = createToolStreamParser({ allowedNames: norm.allowedToolNames, idPrefix: "toolu", toolSchemas: norm.toolSchemas });
            continue;
          }
          break;
        }

        yield* emitParsed(toolParser.flush());
        if (openTextIndex >= 0) {
          yield send("content_block_stop", { index: openTextIndex });
        } else if (nextIndex === 0) {
          yield send("content_block_start", { index: 0, content_block: { type: "text", text: "" } });
          yield send("content_block_stop", { index: 0 });
        }

        yield send("message_delta", {
          delta: { stop_reason: toolCount > 0 ? "tool_use" : "end_turn", stop_sequence: null },
          usage: { output_tokens: estimateTokens(rawText) },
        });
        yield send("message_stop", {});
      },
    };
  }

  const result = await runToolAttempts({
    _run,
    norm,
    events,
    resolvedCid,
    toolsEnabled: Boolean(norm.toolsEnabled),
    nudgeEnabled,
    sessionMode,
    keepConversation,
    conversationId,
    signal,
    sessionKey,
    trace,
    traceUpdate,
    idPrefix: "toolu",
  });
  if (result.type === "error") {
    return { error: errResp(result.ev.message, { status: result.ev.httpStatus || 502, type: "api_error" }) };
  }
  if (result.type === "blocked") {
    return { error: errResp(result.message, { status: 502, type: "api_error" }) };
  }
  resolvedCid = result.resolvedCid;
  const rawContent = result.rawContent;
  const parsedResult = result.parsed;

  const contentBlocks = [];
  let stopReason = "end_turn";
  if (norm.toolsEnabled) {
    const parsed = parsedResult;
    if (parsed.text) contentBlocks.push({ type: "text", text: parsed.text });
    for (const tc of parsed.toolCalls) {
      contentBlocks.push({
        type: "tool_use",
        id: tc.id,
        name: tc.name,
        input: tc.arguments,
      });
    }
    if (parsed.toolCalls.length > 0) stopReason = "tool_use";
  } else {
    contentBlocks.push({ type: "text", text: rawContent });
  }
  if (!contentBlocks.length) contentBlocks.push({ type: "text", text: "" });

  return {
    conversationId: keepConversation ? resolvedCid || undefined : undefined,
    body: {
      id,
      type: "message",
      role: "assistant",
      model: modelName,
      content: contentBlocks,
      stop_reason: stopReason,
      stop_sequence: null,
      usage: { input_tokens: inputTokens, output_tokens: estimateTokens(rawContent) },
    },
  };
}
