/**
 * OpenAI Chat Completions 协议  POST /v1/chat/completions
 *
 * 说明：
 * - 思考过程通过 delta.reasoning_content / message.reasoning_content 透出
 *   （豆包仅下发标题级思考文案，GLM 等模型可能不下发，非完整思维链）。
 * - usage 采用本地字符估算（CJK 1 token/字，其余 ceil(len/4)），支持 stream_options.include_usage。
 * - 支持 tools / functions 与 tool_choice（通过 Prompt 协议注入与流式/非流式解析转换为标准 tool_calls）。
 */
import { config } from "../config.js";
import { normalize, run, resolveReasoningEffort, peekConversationMeta } from "./core.js";
import { newCompletionId, makeChunk, makeUsageChunk, makeCompletion, makeError, buildUsage } from "../translate/response.js";
import { createToolStreamParser, parseToolCallsFromText } from "../translate/tools.js";

export async function handleChatCompletions(
  payload,
  { signal, conversationId = "", keepConversation = false, _run = run } = {},
) {
  const { model, messages, stream = false } = payload || {};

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
    return { error: makeError(e.message, { type: "invalid_request_error", status: 400 }) };
  }

  const id = newCompletionId();
  const created = Math.floor(Date.now() / 1000);
  const responseModel = model || norm.modelKey;
  const includeUsage = payload?.stream_options?.include_usage === true;

  let events = _run({ ...norm, conversationId, keepConversation, signal });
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
        let fullText = "";
        let fullReasoning = "";
        let reasoningSent = false;
        let finishSent = false;
        let toolIdx = 0;
        const toolParser = norm.toolsEnabled
          ? createToolStreamParser({ allowedNames: norm.allowedToolNames, idPrefix: "call" })
          : null;

        function* emitParsed(items) {
          for (const item of items) {
            if (item.type === "text") {
              yield `data: ${JSON.stringify(makeChunk({ id, model: responseModel, created, delta: { content: item.text } }))}\n\n`;
            } else if (item.type === "tool_call") {
              const idx = toolIdx++;
              yield `data: ${JSON.stringify(
                makeChunk({
                  id,
                  model: responseModel,
                  created,
                  delta: {
                    tool_calls: [
                      {
                        index: idx,
                        id: item.call.id,
                        type: "function",
                        function: { name: item.call.name, arguments: "" },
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
                        function: { arguments: item.call.argumentsJson },
                      },
                    ],
                  },
                }),
              )}\n\n`;
            }
          }
        }

        yield `data: ${JSON.stringify(makeChunk({ id, model: responseModel, created, delta: { role: "assistant", content: "" } }))}\n\n`;
        for await (const ev of events) {
          if (ev.type === "reasoning") {
            const deltaText = reasoningSent ? `\n${ev.text}` : ev.text;
            reasoningSent = true;
            if (includeUsage) fullReasoning += deltaText;
            yield `data: ${JSON.stringify(makeChunk({ id, model: responseModel, created, delta: { reasoning_content: deltaText } }))}\n\n`;
          } else if (ev.type === "text") {
            if (includeUsage) fullText += ev.text;
            if (toolParser) {
              yield* emitParsed(toolParser.feed(ev.text));
            } else {
              yield `data: ${JSON.stringify(makeChunk({ id, model: responseModel, created, delta: { content: ev.text } }))}\n\n`;
            }
          } else if (ev.type === "error") {
            yield `data: ${JSON.stringify({ error: { message: ev.message, type: "upstream_error", code: ev.code ?? null, kind: ev.kind ?? null } })}\n\n`;
            yield "data: [DONE]\n\n";
            return;
          } else if (ev.type === "end") {
            if (toolParser) yield* emitParsed(toolParser.flush());
            finishSent = true;
            const reason = toolIdx > 0 ? "tool_calls" : ev.reason || "stop";
            yield `data: ${JSON.stringify(makeChunk({ id, model: responseModel, created, delta: {}, finishReason: reason }))}\n\n`;
          }
        }
        if (!finishSent) {
          if (toolParser) yield* emitParsed(toolParser.flush());
          const reason = toolIdx > 0 ? "tool_calls" : "stop";
          yield `data: ${JSON.stringify(makeChunk({ id, model: responseModel, created, delta: {}, finishReason: reason }))}\n\n`;
        }
        if (includeUsage) {
          const usage = buildUsage(norm.prompt, fullText + fullReasoning);
          yield `data: ${JSON.stringify(makeUsageChunk({ id, model: responseModel, created, usage }))}\n\n`;
        }
        yield "data: [DONE]\n\n";
      },
    };
  }

  let rawContent = "";
  const reasoningParts = [];
  let finishReason = "stop";
  for await (const ev of events) {
    if (ev.conversationId && !resolvedCid) resolvedCid = String(ev.conversationId);
    if (ev.type === "reasoning") reasoningParts.push(ev.text);
    else if (ev.type === "text") rawContent += ev.text;
    else if (ev.type === "error") return { error: makeError(ev.message, { code: ev.code ?? null, status: ev.httpStatus || 502 }) };
    else if (ev.type === "end") finishReason = ev.reason || "stop";
  }

  const reasoningContent = reasoningParts.join("\n");
  const usage = buildUsage(norm.prompt, rawContent + reasoningContent);

  let content = rawContent;
  let toolCalls = [];
  if (norm.toolsEnabled) {
    const parsed = parseToolCallsFromText(rawContent, { allowedNames: norm.allowedToolNames, idPrefix: "call" });
    content = parsed.text;
    toolCalls = parsed.toolCalls;
  }

  return {
    conversationId: keepConversation ? resolvedCid || undefined : undefined,
    body: makeCompletion({
      id,
      model: responseModel,
      created,
      content,
      finishReason,
      reasoningContent: reasoningContent || undefined,
      toolCalls,
      usage,
    }),
  };
}
