/**
 * 构造 OpenAI 协议响应与 Token 估算工具。
 */

const CJK_RE = /[\u4e00-\u9fff\u3040-\u30ff]/g;

/**
 * 粗略估算文本 token 数：
 * - 中日文汉字/假名（\u4e00-\u9fff、\u3040-\u30ff）按每字 1 token 计
 * - 其余字符按每 4 字符 1 token（向上取整）计
 */
export function estimateTokens(text) {
  if (text === null || text === undefined) return 0;
  const s = String(text);
  if (!s) return 0;
  const cjkMatches = s.match(CJK_RE);
  const cjkCount = cjkMatches ? cjkMatches.length : 0;
  const otherCount = s.length - cjkCount;
  return cjkCount + Math.ceil(otherCount / 4);
}

/** 构造 OpenAI 风格 usage 对象 */
export function buildUsage(promptText, completionText) {
  const prompt_tokens = estimateTokens(promptText);
  const completion_tokens = estimateTokens(completionText);
  return {
    prompt_tokens,
    completion_tokens,
    total_tokens: prompt_tokens + completion_tokens,
  };
}

export function newCompletionId() {
  return `chatcmpl-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`;
}

/** 流式 chunk */
export function makeChunk({ id, model, created, delta, finishReason = null, index = 0 }) {
  return {
    id,
    object: "chat.completion.chunk",
    created,
    model,
    choices: [{ index, delta, finish_reason: finishReason, logprobs: null }],
  };
}

/** 流式末尾 usage chunk（stream_options.include_usage=true 时使用） */
export function makeUsageChunk({ id, model, created, usage }) {
  return {
    id,
    object: "chat.completion.chunk",
    created,
    model,
    choices: [],
    usage,
  };
}

/** 非流式完整响应 */
export function makeCompletion({
  id,
  model,
  created,
  content,
  finishReason = "stop",
  reasoningContent,
  toolCalls,
  usage,
}) {
  const hasTools = Array.isArray(toolCalls) && toolCalls.length > 0;
  const message = {
    role: "assistant",
    content: hasTools && !content ? null : content,
  };
  if (reasoningContent) message.reasoning_content = reasoningContent;
  if (hasTools) {
    message.tool_calls = toolCalls.map((tc) => ({
      id: tc.id,
      type: "function",
      function: {
        name: tc.name,
        arguments: tc.argumentsJson ?? JSON.stringify(tc.arguments || {}),
      },
    }));
  }
  return {
    id,
    object: "chat.completion",
    created,
    model,
    choices: [{ index: 0, message, finish_reason: hasTools ? "tool_calls" : finishReason, logprobs: null }],
    usage: usage || { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
  };
}

/** OpenAI 风格错误体 */
export function makeError(message, { type = "upstream_error", code = null, status = 502 } = {}) {
  return {
    status,
    body: {
      error: {
        message,
        type,
        param: null,
        code,
      },
    },
  };
}

/** 模型列表响应 */
export function makeModelList(models) {
  return {
    object: "list",
    data: models.map((m) => ({
      id: m.key,
      object: "model",
      created: 0,
      owned_by: m.key.startsWith("person-") ? "third-party" : "doubao",
      // 非标准字段，方便客户端展示
      name: m.name,
      ...(m.contextProfiles ? { context_profiles: m.contextProfiles } : {}),
      ...(m.memoryProfileKey ? { default_context_profile: m.memoryProfileKey } : {}),
    })),
  };
}
