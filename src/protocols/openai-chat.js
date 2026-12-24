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
import { log } from "../logger.js";
import { normalize, run, resolveReasoningEffort, peekConversationMeta } from "./core.js";
import { newCompletionId, makeChunk, makeUsageChunk, makeCompletion, makeError, buildUsage, estimateTokens } from "../translate/response.js";
import {
  createToolStreamParser,
  parseToolCallsFromText,
  looksLikeToolCallFailure,
  couldBeToolCallFailurePrefix,
  buildToolCallCorrectionPrompt,
  buildBuiltinToolCorrectionPrompt,
  builtinToolBlockedMessage,
  describeBuiltinTool,
} from "../translate/tools.js";

export async function handleChatCompletions(
  payload,
  { signal, conversationId = "", keepConversation = false, trace = null, sessionKey = "", _run = run } = {},
) {
  const { model, messages, stream = false } = payload || {};
  const traceUpdate = (patch) => {
    try {
      trace?.update?.(patch);
    } catch {}
  };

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

  const buildNudgedPrompt = (prompt) => {
    const names = norm.allowedToolNames?.length ? `（可用工具：${norm.allowedToolNames.join("、")}）` : "";
    return (
      `${prompt}\n\n[工具调用纠偏]\n` +
      `上一条回复错误地声称工具接口不可用或出现格式异常。工具当前完全可用${names}。` +
      `如果需要工具，请直接输出 <tool_call>{"name":"工具名","arguments":{...}}</tool_call>，` +
      `不要在正文里解释工具接口、格式错误或声称无法调用工具。`
    );
  };
  const retryConversationId = (resolvedCid) =>
    keepConversation ? resolvedCid || conversationId || "" : conversationId;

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
                  retryReason = `malformed_tool_call:${item.reason || "invalid_json"}${item.detail ? `|${item.detail}` : ""}`;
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
                retryReason = `builtin_tool:${ev.kind || "builtin"}:${ev.toolName || ""}`;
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
            const message = builtinToolBlockedMessage(builtinBlocked);
            traceUpdate({
              error: { code: "BUILTIN_TOOL_BLOCKED", kind: "builtin_tool", message },
              finishReason: "error",
              toolCalls: toolCount,
              textLength: streamTextLen,
              reasoningLength: streamReasoningLen,
            });
            log.warn(`内置工具拦截：重试后仍调用豆包内置工具（${describeBuiltinTool(builtinBlocked)}），快速失败`);
            yield `data: ${JSON.stringify({
              error: { message, type: "upstream_error", code: "BUILTIN_TOOL_BLOCKED", kind: "builtin_tool" },
            })}\n\n`;
            yield "data: [DONE]\n\n";
            return;
          }

          if (retryRequested) {
            nudgeUsed = true;
            traceUpdate({ toolNudgeRetry: true, toolNudgeReason: retryReason });
            const malformed = retryReason.startsWith("malformed_tool_call:");
            const builtin = retryReason.startsWith("builtin_tool:");
            if (malformed) {
              log.warn(`工具调用兜底重试：tool_call 参数非法（${retryReason}），按格式纠错提示重试一次`);
            } else if (builtin) {
              log.warn(`工具调用兜底重试：模型调用豆包内置工具（${retryReason}），按禁用内置工具提示重试一次`);
            } else {
              log.warn("工具调用兜底重试：首段正文疑似声称工具接口异常，按纠偏提示重试一次");
            }
            const retryCid = sessionMode ? "" : retryConversationId(resolvedCid);
            if (sessionMode) resolvedCid = "";
            const retryPrompt = malformed
              ? buildToolCallCorrectionPrompt(norm.prompt, {
                  reason: retryReason.slice("malformed_tool_call:".length),
                  allowedNames: norm.allowedToolNames,
            example: norm.toolCallExample,
                })
              : builtin
                ? buildBuiltinToolCorrectionPrompt(norm.prompt, {
                    event: retryEvent || {
                      kind: retryReason.split(":")[1],
                      toolName: retryReason.split(":").slice(2).join(":"),
                    },
                    allowedNames: norm.allowedToolNames,
            example: norm.toolCallExample,
                  })
                : buildNudgedPrompt(norm.prompt);
            currentEvents = _run({
              ...norm,
              prompt: retryPrompt,
              conversationId: retryCid,
              keepConversation: sessionMode ? true : keepConversation,
              signal,
              sessionKey,
              trace,
              allowSessionReuse: false,
            });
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

  let rawContent = "";
  let reasoningParts = [];
  let finishReason = "stop";
  let nudgeUsed = false;
  let retryPrompt = null;
  let content = "";
  let toolCalls = [];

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
    }
    rawContent = "";
    reasoningParts = [];
    finishReason = "stop";
    for await (const ev of attemptEvents) {
      if (ev.conversationId && !resolvedCid) resolvedCid = String(ev.conversationId);
      if (ev.type === "reasoning") reasoningParts.push(ev.text);
      else if (ev.type === "text") rawContent += ev.text;
      else if (ev.type === "builtin_tool") {
        if (toolsEnabled) {
          builtin = ev;
          break;
        }
      } else if (ev.type === "error") {
        traceUpdate({ error: { code: ev.code ?? null, kind: ev.kind ?? null, message: ev.message } });
        return { error: makeError(ev.message, { code: ev.code ?? null, status: ev.httpStatus || 502 }) };
      } else if (ev.type === "end") finishReason = ev.reason || "stop";
    }

    let malformed = [];
    if (toolsEnabled) {
      const parsed = parseToolCallsFromText(rawContent, { allowedNames: norm.allowedToolNames, idPrefix: "call", toolSchemas: norm.toolSchemas });
      content = parsed.text;
      toolCalls = parsed.toolCalls;
      malformed = parsed.malformedToolCalls || [];
    } else {
      content = rawContent;
      toolCalls = [];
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
      return {
        error: makeError(message, { code: "BUILTIN_TOOL_BLOCKED", type: "upstream_error", status: 502 }),
      };
    }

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
    if (nudgeEnabled && !nudgeUsed && toolCalls.length === 0 && looksLikeToolCallFailure(content)) {
      nudgeUsed = true;
      traceUpdate({ toolNudgeRetry: true, toolNudgeReason: "tool_call_failure_text" });
      log.warn("工具调用兜底重试：正文疑似声称工具接口异常，按纠偏提示重试一次");
      retryPrompt = buildNudgedPrompt(norm.prompt);
      continue;
    }
    break;
  }

  const reasoningContent = reasoningParts.join("\n");
  const usage = buildUsage(norm.prompt, rawContent + reasoningContent);
  const finalReason = toolCalls.length > 0 ? "tool_calls" : finishReason;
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
