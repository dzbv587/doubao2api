/**
 * OpenAI Chat Completions 协议  POST /v1/chat/completions
 *
 * 说明：
 * - 思考过程通过 delta.reasoning_content / message.reasoning_content 透出
 *   （豆包仅下发标题级思考文案，GLM 等模型可能不下发，非完整思维链）。
 * - usage 采用本地字符估算（CJK 1 token/字，其余 ceil(len/4)），支持 stream_options.include_usage。
 * - 支持 tools / functions 与 tool_choice（通过 Prompt 协议注入与流式/非流式解析转换为标准 tool_calls）。
 * - 工具调用兜底：模型首段正文若声称工具不可用/格式错误且未输出 tool_call，抑制该段并按纠偏提示重试一次。
 */
import { config } from "../config.js";
import { normalize, run, resolveReasoningEffort, peekConversationMeta } from "./core.js";
import { newCompletionId, makeChunk, makeUsageChunk, makeCompletion, makeError, buildUsage, estimateTokens } from "../translate/response.js";
import { createToolStreamParser, looksLikeToolCallFailure, couldBeToolCallFailurePrefix } from "../translate/tools.js";
import {
  makeTraceUpdate,
  planToolRetry,
  startToolRetry,
  blockBuiltinTool,
  malformedToolReason,
  builtinToolReason,
  runToolAttempts,
} from "./tool-retry.js";

export async function handleChatCompletions(
  payload,
  { signal, conversationId = "", keepConversation = false, trace = null, sessionKey = "", _run = run } = {},
) {
  const { model, messages, stream = false } = payload || {};
  const traceUpdate = makeTraceUpdate(trace);

  if (!Array.isArray(messages) || !messages.length) {
    return { error: makeError("messages 不能为空", { type: "invalid_request_error", status: 400 }) };
  }

  let norm;
  try {
    norm = await normalize({
      model,
      messages,
      reasoning: resolveReasoningEffort(payload) ?? undefined,
      defaultEffort: config.defaultReasoningEffort,
      tools: payload.tools,
      functions: payload.functions,
      toolChoice: payload.tool_choice,
      functionCall: payload.function_call,
      memoryProfileKey: payload.memory_profile_key ?? payload.context_length,
    });
  } catch (e) {
    traceUpdate({ status: "error", error: e.message });
    return {
      error: makeError(e.message, {
        type: "invalid_request_error",
        code: e.code || null,
        status: e.httpStatus || 400,
      }),
    };
  }

  const id = newCompletionId();
  const created = Math.floor(Date.now() / 1000);
  const responseModel = model || norm.modelKey;
  const includeUsage = payload?.stream_options?.include_usage === true;
  const toolsEnabled = Boolean(norm.toolsEnabled);
  const nudgeEnabled = Boolean(config.toolNudgeRetry && toolsEnabled);
  // 自动会话复用仅在开启配置且存在会话键时生效；工具纠偏重试必须全量重建，避免把全量 prompt 追加进旧会话
  const sessionMode = Boolean(config.sessionReuse && sessionKey);

  traceUpdate({
    model: norm.modelKey,
    promptChars: norm.prompt.length,
    promptTokensApprox: estimateTokens(norm.prompt),
    toolsEnabled,
    toolNames: norm.allowedToolNames,
    reasoningEffort: norm.effort,
  });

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
      model: responseModel,
      conversationId: resolvedCid || undefined,
      async *sse() {
        let rawTextAll = "";
        let fullReasoning = "";
        let reasoningSent = false;
        let toolCount = 0;
        let streamTextLen = 0;
        let streamReasoningLen = 0;
        let nudgeUsed = false;
        let finishReason = "stop";
        let builtinBlocked = null;
        let currentEvents = events;

        const emitText = function* (text) {
          if (!text) return;
          streamTextLen += text.length;
          yield `data: ${JSON.stringify(makeChunk({ id, model: responseModel, created, delta: { content: text } }))}\n\n`;
        };

        const emitToolCall = function* (call) {
          const idx = toolCount++;
          yield `data: ${JSON.stringify(
            makeChunk({
              id,
              model: responseModel,
              created,
              delta: {
                tool_calls: [
                  {
                    index: idx,
                    id: call.id,
                    type: "function",
                    function: { name: call.name, arguments: "" },
                  },
                ],
              },
            }),
          )}\n\n`;
          yield `data: ${JSON.stringify(
            makeChunk({
              id,
              model: responseModel,
              created,
              delta: {
                tool_calls: [
                  {
                    index: idx,
                    function: { arguments: call.argumentsJson },
                  },
                ],
              },
            }),
          )}\n\n`;
        };

        yield `data: ${JSON.stringify(makeChunk({ id, model: responseModel, created, delta: { role: "assistant", content: "" } }))}\n\n`;

        while (true) {
          let retryRequested = false;
          let retryReason = "";
          let retryEvent = null;
          let preflightActive = toolsEnabled;
          let preflightBuffer = "";
          let ended = false;
          let attemptReason = null;
          const toolParser = toolsEnabled
            ? createToolStreamParser({ allowedNames: norm.allowedToolNames, idPrefix: "call", toolSchemas: norm.toolSchemas })
            : null;

          const processParsed = function* (items) {
            for (const item of items) {
              if (item.type === "tool_call") {
                preflightActive = false;
                if (preflightBuffer) {
                  const buffered = preflightBuffer;
                  preflightBuffer = "";
                  yield* emitText(buffered);
                }
                yield* emitToolCall(item.call);
              } else if (item.type === "malformed_tool_call") {
                if (nudgeEnabled && !nudgeUsed) {
                  retryRequested = true;
                  retryReason = malformedToolReason(item);
                  return;
                }
                // 无重试机会时降级：把原标签作为正文回退，避免吞字
                preflightActive = false;
                if (preflightBuffer) {
                  const buffered = preflightBuffer;
                  preflightBuffer = "";
                  yield* emitText(buffered);
                }
                yield* emitText(item.raw || "");
              } else if (item.type === "text") {
                const text = item.text || "";
                if (!text) continue;
                if (!preflightActive) {
                  yield* emitText(text);
                  continue;
                }
                preflightBuffer += text;
                const probableFailure =
                  !preflightBuffer.includes("<tool_call") && looksLikeToolCallFailure(preflightBuffer);
                if (probableFailure) {
                  if (nudgeEnabled && !nudgeUsed) {
                    retryRequested = true;
                    retryReason = "tool_call_failure_text";
                    return;
                  }
                  preflightActive = false;
                  const buffered = preflightBuffer;
                  preflightBuffer = "";
                  yield* emitText(buffered);
                } else if (!couldBeToolCallFailurePrefix(preflightBuffer)) {
                  // 开头已不可能命中失败话术：立即放行缓存，后续正文逐块流式输出
                  preflightActive = false;
                  const buffered = preflightBuffer;
                  preflightBuffer = "";
                  yield* emitText(buffered);
                }
              }
            }
          };

          for await (const ev of currentEvents) {
            if (ev.conversationId && !resolvedCid) resolvedCid = String(ev.conversationId);

            if (ev.type === "reasoning") {
              const deltaText = reasoningSent ? `\n${ev.text}` : ev.text;
              reasoningSent = true;
              streamReasoningLen += deltaText.length;
              if (includeUsage) fullReasoning += deltaText;
              yield `data: ${JSON.stringify(makeChunk({ id, model: responseModel, created, delta: { reasoning_content: deltaText } }))}\n\n`;
            } else if (ev.type === "text") {
              if (includeUsage) rawTextAll += ev.text;
              const items = toolParser ? toolParser.feed(ev.text) : [{ type: "text", text: ev.text }];
              yield* processParsed(items);
              if (retryRequested) break;
            } else if (ev.type === "builtin_tool") {
              if (!toolsEnabled) continue;
              if (nudgeEnabled && !nudgeUsed) {
                retryRequested = true;
                retryEvent = ev;
                retryReason = builtinToolReason(ev);
              } else {
                builtinBlocked = ev;
              }
              break;
            } else if (ev.type === "error") {
              traceUpdate({
                error: { code: ev.code ?? null, kind: ev.kind ?? null, message: ev.message },
                toolCalls: toolCount,
                textLength: streamTextLen,
                reasoningLength: streamReasoningLen,
              });
              yield `data: ${JSON.stringify({ error: { message: ev.message, type: "upstream_error", code: ev.code ?? null, kind: ev.kind ?? null } })}\n\n`;
              yield "data: [DONE]\n\n";
              return;
            } else if (ev.type === "end") {
              if (toolParser) yield* processParsed(toolParser.flush());
              if (retryRequested) break;
              if (preflightActive && preflightBuffer) {
                preflightActive = false;
                const buffered = preflightBuffer;
                preflightBuffer = "";
                yield* emitText(buffered);
              }
              ended = true;
              attemptReason = ev.reason || "stop";
              break;
            }
          }

          if (builtinBlocked) {
            const message = blockBuiltinTool(builtinBlocked, traceUpdate, {
              finishReason: "error",
              toolCalls: toolCount,
              textLength: streamTextLen,
              reasoningLength: streamReasoningLen,
            });
            yield `data: ${JSON.stringify({
              error: { message, type: "upstream_error", code: "BUILTIN_TOOL_BLOCKED", kind: "builtin_tool" },
            })}\n\n`;
            yield "data: [DONE]\n\n";
            return;
          }

          if (retryRequested) {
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
            currentEvents = started.events;
            continue;
          }

          if (!ended && preflightActive && preflightBuffer) {
            const buffered = preflightBuffer;
            preflightBuffer = "";
            yield* emitText(buffered);
          }
          finishReason = toolCount > 0 ? "tool_calls" : attemptReason || "stop";
          break;
        }

        yield `data: ${JSON.stringify(makeChunk({ id, model: responseModel, created, delta: {}, finishReason }))}\n\n`;
        if (includeUsage) {
          const usage = buildUsage(norm.prompt, rawTextAll + fullReasoning);
          yield `data: ${JSON.stringify(makeUsageChunk({ id, model: responseModel, created, usage }))}\n\n`;
        }
        yield "data: [DONE]\n\n";
        traceUpdate({
          finishReason,
          toolCalls: toolCount,
          textLength: streamTextLen,
          reasoningLength: streamReasoningLen,
          ...(nudgeUsed ? { toolNudgeRetry: true } : {}),
        });
      },
    };
  }

  const result = await runToolAttempts({
    _run,
    norm,
    events,
    resolvedCid,
    toolsEnabled,
    nudgeEnabled,
    sessionMode,
    keepConversation,
    conversationId,
    signal,
    sessionKey,
    trace,
    traceUpdate,
    idPrefix: "call",
    checkTextFailure: true,
    onError: (ev) => traceUpdate({ error: { code: ev.code ?? null, kind: ev.kind ?? null, message: ev.message } }),
  });
  if (result.type === "error") {
    return { error: makeError(result.ev.message, { code: result.ev.code ?? null, status: result.ev.httpStatus || 502 }) };
  }
  if (result.type === "blocked") {
    return { error: makeError(result.message, { code: "BUILTIN_TOOL_BLOCKED", type: "upstream_error", status: 502 }) };
  }
  resolvedCid = result.resolvedCid;
  const rawContent = result.rawContent;
  const content = result.parsed ? result.parsed.text : rawContent;
  const toolCalls = result.parsed ? result.parsed.toolCalls : [];
  const nudgeUsed = result.nudgeUsed;

  const reasoningContent = result.reasoningContent;
  const usage = buildUsage(norm.prompt, rawContent + reasoningContent);
  const finalReason = toolCalls.length > 0 ? "tool_calls" : result.finishReason;
  traceUpdate({
    finishReason: finalReason,
    toolCalls: toolCalls.length,
    textLength: content.length,
    reasoningLength: reasoningContent.length,
    ...(nudgeUsed ? { toolNudgeRetry: true } : {}),
  });

  return {
    conversationId: keepConversation ? resolvedCid || undefined : undefined,
    body: makeCompletion({
      id,
      model: responseModel,
      created,
      content,
      finishReason: finalReason,
      reasoningContent: reasoningContent || undefined,
      toolCalls,
      usage,
    }),
  };
}
