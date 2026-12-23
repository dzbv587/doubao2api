/**
 * 三套协议共用的请求归一化 + 多账号故障转移流式执行。
 */
import { config } from "../config.js";
import { resolveModel } from "../upstream/models.js";
import { streamCompletion, scheduleDeleteConversation } from "../upstream/completion.js";
import { prepareAttachments } from "../upstream/upload.js";
import { extractImages } from "../translate/media.js";
import { UpstreamError, classifyUpstreamError } from "../upstream/client.js";
import {
  getCandidateAccounts,
  getCooldownInfo,
  getAccountCooldown,
  getAccount,
  markAccountSuccess,
  markAccountFailure,
} from "../store/accounts.js";
import {
  messagesToPrompt,
  resolveReasoningEffort,
  buildPromptPlan,
  matchPromptPlan,
  buildIncrementalPrompt,
} from "../translate/request.js";
import { estimateTokens } from "../translate/response.js";
import {
  getConversationRecord,
  saveConversationRecord,
  deleteConversationRecord,
  pruneConversationRecords,
  acquireConversationLock,
} from "../store/conversations.js";
import { normalizeTools, normalizeToolChoice, buildToolsSystemPrompt, buildToolCallExample, formatToolCallTag } from "../translate/tools.js";
import { shortHash, buildTracePayload } from "../trace.js";
import { log } from "../logger.js";

const FAILOVER_KINDS = new Set(["auth", "risk", "rate", "exhausted", "transport"]);

/** 将推理档位对齐到模型实际支持的合法档位，避免上游报参数错误 */
export function clampEffort(effort, levels, fallback) {
  if (!Array.isArray(levels) || !levels.length) return effort;
  if (levels.includes(effort)) return effort;
  let best = fallback != null && levels.includes(fallback) ? fallback : levels[0];
  let bestDiff = Math.abs(effort - best);
  for (const lv of levels) {
    const diff = Math.abs(effort - lv);
    // 距离相同时优先取较低档，避免 low(4) 在 [3,5,6] 上被抬到中档
    if (diff < bestDiff || (diff === bestDiff && lv < best)) {
      best = lv;
      bestDiff = diff;
    }
  }
  return best;
}

/**
 * 把各协议的消息格式统一成内部格式。
 * @returns {{ modelKey, modelItemKey, modelName, effort, prompt, itemId, agentMode, modeId, conversationMode, modelExtraParams, toolsEnabled, allowedToolNames }}
 */
export async function normalize({
  model,
  messages,
  reasoning,
  defaultEffort,
  tools,
  functions,
  toolChoice,
  functionCall,
  memoryProfileKey,
}) {
  const normalizedTools = normalizeTools(tools, functions);
  const normalizedChoice = normalizeToolChoice(toolChoice, functionCall);
  const toolsPrompt = buildToolsSystemPrompt(normalizedTools, normalizedChoice, {
    budgetChars: config.toolPromptBudgetChars,
  });
  const toolSchemas = Object.fromEntries(normalizedTools.map((t) => [t.name, t.parameters]));
  let images = [];
  let historyImageCount = 0;
  let imageKeys = null;
  if (config.imageInput) {
    const extracted = extractImages(messages, { maxCount: config.imageMaxCount });
    images = extracted.images;
    historyImageCount = extracted.historyImageCount;
    imageKeys = extracted.imageKeys;
  }
  const prompt = messagesToPrompt(messages, { toolsPrompt });
  const promptPlan = buildPromptPlan(messages, { toolsPrompt, imageKeys });
  const { key: modelKey, model: info } = await resolveModel(model);
  const rawEffort = reasoning ?? info?.defaultLevel ?? defaultEffort ?? 5;
  // 0 表示明确关闭思考（off），不参与档位夹取，避免被对齐到最低思考档
  const effort = rawEffort === 0 ? 0 : clampEffort(rawEffort, info?.levels, info?.defaultLevel);
  // 第三方 person-* 模型走普通对话模式：工作模式会被上游注入豆包工作自带插件/工作台工具，
  // 导致模型不调用 pi 的本地工具、陷入“排查工具调用异常”并输出内置插件清单。
  const thirdPartyNormalChat = Boolean(config.thirdPartyNormalChat) && /^person-/i.test(String(modelKey || ""));
  const routed = thirdPartyNormalChat
    ? {
        ...info,
        agentMode: 2,
        modeId: "1",
        conversationMode: "1",
        itemId: 0,
        modelExtraParams: {},
        memoryProfileKey: undefined,
      }
    : info;
  const requestedProfile = memoryProfileKey == null ? "" : String(memoryProfileKey).trim().toLowerCase();
  let resolvedProfile = routed?.memoryProfileKey;
  if (requestedProfile) {
    const profiles = Array.isArray(info?.contextProfiles) ? info.contextProfiles : [];
    if (!profiles.length) {
      throw new Error(`当前模型不支持切换上下文档位（请求值：${requestedProfile}）`);
    }
    if (!profiles.includes(requestedProfile)) {
      throw new Error(`不支持的上下文档位：${requestedProfile}（可选：${profiles.join(" / ")}）`);
    }
    resolvedProfile = requestedProfile;
  }
  return {
    modelKey,
    modelItemKey: info?.modelItemKey ?? modelKey,
    modelName: info?.name || modelKey,
    effort,
    prompt,
    promptPlan,
    itemId: routed?.itemId,
    agentMode: routed?.agentMode,
    modeId: routed?.modeId,
    conversationMode: routed?.conversationMode,
    modelExtraParams: routed?.modelExtraParams,
    memoryProfileKey: resolvedProfile,
    toolsEnabled: normalizedTools.length > 0 && normalizedChoice.mode !== "none",
    allowedToolNames: normalizedTools.map((t) => t.name),
    toolSchemas,
    toolCallExample: buildToolCallExample(normalizedTools),
    images,
    historyImageCount,
  };
}

function toUpstreamError(err) {
  if (err instanceof UpstreamError) return err;
  // 图片输入阶段的调用方错误（格式/大小/SSRF 等）：保留 code 与 httpStatus，不按普通上游错误处理
  if (err?.kind === "image" || err?.isImage) return err;
  const message = err?.message || String(err || "上游调用失败");
  const classified = classifyUpstreamError({
    status: err?.status,
    code: err?.code,
    message,
    body: err?.body ?? err?.raw,
  });
  return new UpstreamError(message, {
    status: err?.status,
    code: err?.code,
    body: err?.body ?? err?.raw,
    kind: err?.kind ?? classified.kind,
    httpStatus: err?.httpStatus ?? classified.httpStatus,
    retryable: err?.retryable ?? classified.retryable,
  });
}

/**
 * 执行一次上游调用，产出统一事件流，支持多账号流前故障转移（Failover）。
 * - 在收到首个有效输出（text / reasoning）前，遇到 auth / risk / rate / exhausted / transport
 *   会标记当前账号状态并静默切换至下一个候选账号。
 * - 一旦产出首个有效输出（committed = true），后续异常禁止切号，直接返回错误以防半截输出拼接错乱。
 *
 * yield: { type: "text", text } | { type: "reasoning", text }
 *      | { type: "meta", conversationId, sectionId, messageId }
 *      | { type: "end", reason, conversationId }
 *      | { type: "error", message, code, kind, httpStatus }
 */
export async function* run({
  modelKey,
  modelItemKey,
  effort,
  prompt,
  promptPlan = null,
  itemId,
  agentMode,
  modeId,
  conversationMode,
  modelExtraParams,
  memoryProfileKey,
  conversationId = "",
  keepConversation = false,
  account = null,
  signal,
  sessionKey = "",
  allowSessionReuse = true,
  trace = null,
  allowedToolNames = [],
  toolsEnabled = false,
  images = [],
  historyImageCount = 0,
  // 供单测注入的依赖钩子
  _getCandidates = getCandidateAccounts,
  _streamCompletion = streamCompletion,
  _prepareAttachments = prepareAttachments,
  _markSuccess = markAccountSuccess,
  _markFailure = markAccountFailure,
  _deleteConversation = scheduleDeleteConversation,
  _getAccount = getAccount,
  _now = Date.now,
}) {
  signal?.throwIfAborted();
  const traceUpdate = (patch) => {
    try {
      trace?.update?.(patch);
    } catch {}
  };
  // S07：每轮都记录可跨轮对比的元信息（哈希/条数/工具清单），与是否开启复用无关
  const fullTokensApprox = estimateTokens(prompt || "");
  traceUpdate({
    modelKey,
    promptHash: prompt ? shortHash(prompt, 16) : null,
    systemHash: promptPlan?.systemHash ? String(promptPlan.systemHash).slice(0, 12) : null,
    inputCount: promptPlan?.inputs?.length ?? 0,
    promptChars: prompt?.length ?? 0,
    promptTokensApprox: fullTokensApprox,
    // 未开启复用时默认按全量发送计；开启后由下方 sessionManaged 块覆盖为真实增量值
    fullPromptChars: prompt?.length ?? 0,
    fullPromptTokensApprox: fullTokensApprox,
    sentPromptChars: prompt?.length ?? 0,
    sentPromptTokensApprox: fullTokensApprox,
    toolsEnabled: Boolean(toolsEnabled),
    toolNames: Array.isArray(allowedToolNames) ? allowedToolNames.slice(0, 40) : [],
  });
  const cleanupConversation = (cid, accountId) => {
    const id = String(cid || "").trim();
    if (!id || id === "0") return;
    try {
      const acc = accountId ? _getAccount(accountId) : null;
      if (acc) _deleteConversation(id, acc);
    } catch {}
  };

  const sessionManaged = Boolean(config.sessionReuse && sessionKey && promptPlan);
  let releaseSession = null;
  if (sessionManaged) {
    releaseSession = await acquireConversationLock(sessionKey, { signal });
  }

  let previousRecord = null;
  let prefixMatch = null;
  let baseRebuildReason = "";
  let finalCid = "";
  let activeAccount = null;
  let finalAccount = null;
  let upstreamTouched = false;
  let completed = false;
  let reuseAttempted = false;
  let lastErrKind = "";

  try {
    if (sessionManaged) {
      try {
        const pruned = pruneConversationRecords({
          now: _now(),
          ttlMs: config.sessionTtlMs,
          max: config.sessionMax,
          excludeKey: sessionKey,
        });
        for (const rec of pruned) cleanupConversation(rec.cid, rec.accountId);
      } catch (e) {
        log.debug?.("会话清理失败:", e.message);
      }

      previousRecord = getConversationRecord(sessionKey);
      if (!allowSessionReuse) baseRebuildReason = "reuse_disabled";
      else if (!previousRecord) baseRebuildReason = "no_session";
      else if (!previousRecord.cid) baseRebuildReason = "missing_cid";
      else if (config.sessionTtlMs > 0 && _now() - Number(previousRecord.updatedAt || 0) > config.sessionTtlMs) {
        baseRebuildReason = "expired";
      } else {
        const matched = matchPromptPlan(promptPlan, previousRecord.prefixHashes);
        if (!matched.ok) baseRebuildReason = matched.reason;
        else if (!buildIncrementalPrompt(promptPlan, matched.sentInputCount)) baseRebuildReason = "empty_delta";
        else prefixMatch = matched;
      }
    }

    const candidates = account ? [account] : _getCandidates();
    if (!candidates.length) {
      const cooling = account ? getAccountCooldown(account.id) : getCooldownInfo();
      if (cooling) {
        const kind = cooling.kind || "risk";
        const untilText = new Date(cooling.until).toLocaleTimeString("zh-CN", { hour12: false });
        yield {
          type: "error",
          message: `账号${cooling.name ? `「${cooling.name}」` : ""}处于${kind === "risk" ? "风控验证" : "频控"}冷却中，预计 ${untilText} 后恢复；请勿反复请求`,
          code: kind === "risk" ? 710022004 : 710022002,
          kind,
          httpStatus: kind === "risk" ? 503 : 429,
        };
      } else {
        yield {
          type: "error",
          message: "没有可用账号，请先在管理台从豆包工作客户端读取登录态，或恢复已失效/耗尽账号",
          code: "NO_ACCOUNT",
          kind: "auth",
          httpStatus: 503,
        };
      }
      return;
    }

    let lastErr = null;
    const upstreamModelKey = modelItemKey ?? modelKey;

    for (let i = 0; i < candidates.length; i++) {
      const acc = candidates[i];
      const hasNext = i < candidates.length - 1;
      let committed = false;
      let failedBeforeCommit = false;
      activeAccount = acc;
      traceUpdate({ accountId: acc.id || null });
      let attemptCid = "";

      let text = prompt;
      let attemptConversationId = conversationId;
      let attemptKeepConversation = keepConversation;
      let useReuse = false;

      if (sessionManaged) {
        let rebuildReason = baseRebuildReason;
        if (!rebuildReason) {
          if (previousRecord.modelKey !== modelKey) rebuildReason = "model_changed";
          else if (previousRecord.accountId !== acc.id) rebuildReason = "account_changed";
        }
        if (!rebuildReason) {
          useReuse = true;
          reuseAttempted = true;
          text = buildIncrementalPrompt(promptPlan, prefixMatch.sentInputCount);
          attemptConversationId = previousRecord.cid;
        }
        attemptKeepConversation = true;
        traceUpdate({
          sessionKey: sessionKey.length > 80 ? sessionKey.slice(0, 80) : sessionKey,
          reuseHit: useReuse,
          rebuildReason: useReuse ? null : rebuildReason,
          reusedInputCount: useReuse ? prefixMatch.sentInputCount : 0,
          deltaInputs: useReuse ? promptPlan.inputs.length - prefixMatch.sentInputCount : promptPlan.inputs.length,
          fullPromptChars: prompt.length,
          fullPromptTokensApprox: estimateTokens(prompt),
          sentPromptChars: text.length,
          sentPromptTokensApprox: estimateTokens(text),
        });
      }
      if (config.tracePayload) {
        traceUpdate({ tracePayload: buildTracePayload({ fullPrompt: prompt, sentPrompt: text }) });
      }

      try {
        let attachments = [];
        if (Array.isArray(images) && images.length) {
          const prepared = await _prepareAttachments(images, acc, { signal });
          attachments = prepared.attachments || [];
          traceUpdate({ images: { ...prepared.stats, historySkipped: historyImageCount } });
        }
        const stream = _streamCompletion({
          text,
          modelKey: upstreamModelKey,
          reasoningEffort: effort,
          itemId,
          agentMode,
          modeId,
          conversationMode,
          modelExtraParams,
          memoryProfileKey,
          conversationId: attemptConversationId,
          keepConversation: attemptKeepConversation,
          account: acc,
          signal,
          attachments,
        });

        for await (const ev of stream) {
          if (ev.conversationId) {
            attemptCid = String(ev.conversationId);
            upstreamTouched = true;
          }
          if (
            ev.type === "text" ||
            ev.type === "reasoning" ||
            ev.type === "builtin_tool" ||
            ev.type === "meta" ||
            ev.type === "end"
          ) {
            upstreamTouched = true;
          }

          if (ev.type === "error") {
            const uerr = toUpstreamError(ev);
            lastErrKind = uerr.kind || "";
            if (!committed && FAILOVER_KINDS.has(uerr.kind)) {
              _markFailure(acc.id, uerr);
              lastErr = uerr;
              failedBeforeCommit = true;
              if (hasNext) {
                log.warn(`账号「${acc.name || acc.id}」首字前异常（${uerr.kind}），自动切换下一候选账号：${uerr.message}`);
              }
              break;
            }
            if (!committed) _markFailure(acc.id, uerr);
            yield {
              type: "error",
              message: uerr.displayMessage || uerr.message,
              code: uerr.code ?? null,
              kind: uerr.kind,
              httpStatus: uerr.httpStatus,
            };
            return;
          }

          if (ev.type === "text" || ev.type === "reasoning" || ev.type === "builtin_tool") {
            if (!committed) {
              committed = true;
              _markSuccess(acc.id);
            }
            finalAccount = acc;
            if (attemptCid) finalCid = attemptCid;
            yield ev;
            continue;
          }

          if (ev.type === "meta") {
            finalAccount = acc;
            if (attemptCid) finalCid = attemptCid;
            yield ev;
            continue;
          }

          if (ev.type === "end") {
            if (!committed) {
              committed = true;
              _markSuccess(acc.id);
            }
            finalAccount = acc;
            if (ev.conversationId) {
              attemptCid = String(ev.conversationId);
              finalCid = attemptCid;
            } else if (attemptCid) {
              finalCid = attemptCid;
            }
            completed = true;
            yield ev;
            return;
          }
        }

        if (failedBeforeCommit) continue;
        return;
      } catch (err) {
        if (signal?.aborted || err?.name === "AbortError") throw err;
        const uerr = toUpstreamError(err);
        lastErrKind = uerr.kind || "";
        if (uerr.kind === "image") {
          // 调用方图片错误（过大/格式不支持/SSRF 等）：不标记账号失败、不切号，直接返回
          yield {
            type: "error",
            message: uerr.displayMessage || uerr.message,
            code: uerr.code ?? null,
            kind: "image",
            httpStatus: uerr.httpStatus || 400,
          };
          return;
        }
        if (!committed && FAILOVER_KINDS.has(uerr.kind)) {
          _markFailure(acc.id, uerr);
          lastErr = uerr;
          if (hasNext) {
            log.warn(`账号「${acc.name || acc.id}」建连失败（${uerr.kind}），自动切换下一候选账号：${uerr.message}`);
          }
          continue;
        }
        if (!committed) _markFailure(acc.id, uerr);
        yield {
          type: "error",
          message: uerr.displayMessage || uerr.message,
          code: uerr.code ?? null,
          kind: uerr.kind,
          httpStatus: uerr.httpStatus,
        };
        return;
      }
    }

    yield {
      type: "error",
      message: lastErr?.displayMessage || lastErr?.message || "所有可用账号均调用失败",
      code: lastErr?.code ?? null,
      kind: lastErr?.kind || "upstream",
      httpStatus: lastErr?.httpStatus || 502,
    };
  } finally {
    if (finalCid) traceUpdate({ conversationId: finalCid });
    if (sessionManaged) {
      try {
        if (completed && finalCid) {
          const now = _now();
          const owner = finalAccount || activeAccount || account || null;
          const sameCid = previousRecord?.cid === finalCid;
          saveConversationRecord(sessionKey, {
            cid: finalCid,
            accountId: owner?.id || previousRecord?.accountId || "",
            modelKey,
            prefixHashes: promptPlan.hashes,
            updatedAt: now,
            createdAt: sameCid ? previousRecord.createdAt || now : now,
          });
          if (previousRecord?.cid && previousRecord.cid !== finalCid) {
            cleanupConversation(previousRecord.cid, previousRecord.accountId);
          }
          const evicted = pruneConversationRecords({ now, ttlMs: 0, max: config.sessionMax, excludeKey: sessionKey });
          for (const rec of evicted) cleanupConversation(rec.cid, rec.accountId);
          traceUpdate({ conversationId: finalCid });
        } else if (upstreamTouched) {
          deleteConversationRecord(sessionKey);
          cleanupConversation(
            finalCid || previousRecord?.cid,
            finalAccount?.id || activeAccount?.id || previousRecord?.accountId,
          );
          if (previousRecord?.cid && previousRecord.cid !== finalCid) {
            cleanupConversation(previousRecord.cid, previousRecord.accountId);
          }
        } else if (reuseAttempted && lastErrKind && !["risk", "rate", "auth"].includes(lastErrKind)) {
          // 复用请求首字前失败且不是账号级错误：怀疑 cid 失效，删除记录待下次全量重建
          deleteConversationRecord(sessionKey);
          if (previousRecord?.cid) cleanupConversation(previousRecord.cid, previousRecord.accountId);
        }
      } catch (e) {
        log.warn("会话状态收尾失败:", e.message);
      } finally {
        try {
          releaseSession?.();
        } catch {}
      }
    }
  }
}

/**
 * 预读流前事件以尽早拿到 SSE_ACK 的 conversationId（用于会话复用时写入响应头），
 * 并返回一个无损重放已缓冲事件的异步生成器。
 */
export async function peekConversationMeta(events, { signal } = {}) {
  const iter = events[Symbol.asyncIterator]();
  const buffered = [];
  let conversationId = "";
  while (true) {
    const step = await iter.next();
    if (step.done) break;
    buffered.push(step.value);
    if (step.value?.conversationId) {
      conversationId = String(step.value.conversationId);
      break;
    }
    const t = step.value?.type;
    if (t === "text" || t === "reasoning" || t === "builtin_tool" || t === "error" || t === "end") {
      break;
    }
  }
  // 预读先于 HTTP 响应写入，客户端可能在重放开始前就断开。
  let closing;
  const close = () => {
    signal?.removeEventListener("abort", onAbort);
    closing ??= Promise.resolve().then(() => iter.return?.());
    return closing;
  };
  const onAbort = () => {
    close().catch(() => {});
  };
  if (signal?.aborted) {
    await close();
    signal.throwIfAborted();
  }
  signal?.addEventListener("abort", onAbort, { once: true });

  async function* replay() {
    try {
      for (const ev of buffered) yield ev;
      while (true) {
        const step = await iter.next();
        if (step.done) break;
        yield step.value;
      }
    } finally {
      await close();
    }
  }
  return { conversationId, events: replay() };
}

function anthropicToolResultContent(content) {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((c) => {
        if (typeof c === "string") return c;
        if (c?.type === "text") return c.text || "";
        if (c?.type === "image") return "[图片]";
        return JSON.stringify(c);
      })
      .filter(Boolean)
      .join("\n");
  }
  return content == null ? "" : JSON.stringify(content);
}

/** 把 Anthropic 的 content 数组拍平成 OpenAI 风格 messages（含 tool_use / tool_result） */
export function anthropicToMessages({ system, messages }) {
  const out = [];
  if (system) {
    const sysText = typeof system === "string"
      ? system
      : Array.isArray(system)
        ? system.map((b) => b?.text || "").join("\n")
        : String(system);
    if (sysText.trim()) out.push({ role: "system", content: sysText });
  }
  for (const m of messages || []) {
    const role = m.role === "assistant" ? "assistant" : "user";
    if (!Array.isArray(m.content)) {
      out.push({ role, content: String(m.content ?? "") });
      continue;
    }

    const parts = [];
    let hasImage = false;
    const flushText = () => {
      if (!parts.length) return;
      if (hasImage) {
        out.push({
          role,
          content: parts.map((p) => (typeof p === "string" ? { type: "text", text: p } : p)),
        });
      } else {
        out.push({ role, content: parts.join("\n") });
      }
      parts.length = 0;
      hasImage = false;
    };

    for (const b of m.content) {
      if (typeof b === "string") {
        if (b) parts.push(b);
      } else if (b?.type === "text") {
        if (b.text) parts.push(b.text);
      } else if (b?.type === "image") {
        const src = b.source || {};
        if (src.type === "base64" && src.data) {
          parts.push({
            type: "image_url",
            image_url: { url: `data:${src.media_type || "image/png"};base64,${src.data}` },
          });
          hasImage = true;
        } else if (src.type === "url" && src.url) {
          parts.push({ type: "image_url", image_url: { url: src.url } });
          hasImage = true;
        } else {
          parts.push("[图片]");
        }
      } else if (b?.type === "tool_use" && b.name) {
        parts.push(formatToolCallTag(b.name, b.input));
      } else if (b?.type === "tool_result") {
        flushText();
        out.push({
          role: "tool",
          tool_call_id: b.tool_use_id || "",
          is_error: Boolean(b.is_error),
          content: anthropicToolResultContent(b.content),
        });
      }
    }
    flushText();
  }
  return out;
}

/** 把 OpenAI Responses 的 input 拍平成 OpenAI 风格 messages（含 function_call / function_call_output） */
export function responsesToMessages({ instructions, input }) {
  const out = [];
  if (instructions) out.push({ role: "system", content: String(instructions) });

  if (typeof input === "string") {
    out.push({ role: "user", content: input });
    return out;
  }
  if (Array.isArray(input)) {
    for (const item of input) {
      if (typeof item === "string") {
        out.push({ role: "user", content: item });
        continue;
      }
      if (!item || typeof item !== "object") continue;

      if (item.type === "function_call" && item.name) {
        out.push({ role: "assistant", content: formatToolCallTag(item.name, item.arguments) });
      } else if (item.type === "function_call_output") {
        out.push({
          role: "tool",
          tool_call_id: item.call_id || "",
          content: typeof item.output === "string" ? item.output : JSON.stringify(item.output ?? ""),
        });
      } else if (item.type === "message" || item.role) {
        let contentOut;
        if (Array.isArray(item.content)) {
          const parts = [];
          for (const c of item.content) {
            if (typeof c === "string") {
              if (c) parts.push(c);
              continue;
            }
            if (!c || typeof c !== "object") continue;
            if (c.type === "input_image" || c.type === "image_url") {
              const raw = c.type === "image_url" ? c.image_url?.url ?? c.image_url : c.image_url ?? c.url;
              const url = typeof raw === "string" ? raw : raw?.url;
              if (url) {
                parts.push({ type: "image_url", image_url: { url } });
                continue;
              }
            }
            if (c.text) parts.push(c.text);
          }
          const hasImage = parts.some((p) => typeof p !== "string");
          if (hasImage) {
            contentOut = parts.map((p) => (typeof p === "string" ? { type: "text", text: p } : p));
          } else {
            contentOut = parts.join("\n");
          }
        } else {
          contentOut = String(item.content ?? "");
        }
        out.push({ role: item.role === "assistant" ? "assistant" : "user", content: contentOut });
      } else if (item.type === "input_image" || item.type === "image_url") {
        const raw = item.type === "image_url" ? item.image_url?.url ?? item.image_url : item.image_url ?? item.url;
        const url = typeof raw === "string" ? raw : raw?.url;
        if (url) out.push({ role: "user", content: [{ type: "image_url", image_url: { url } }] });
      } else if (item.type === "input_text" || item.type === "text") {
        out.push({ role: "user", content: item.text || "" });
      }
    }
  }
  return out;
}

export { resolveReasoningEffort };
