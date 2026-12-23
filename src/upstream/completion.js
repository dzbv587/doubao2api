/**
 * 对话接口：POST /chat/completion
 *
 * 返回 text/event-stream，事件类型：
 *   SSE_HEARTBEAT       心跳，忽略
 *   SSE_ACK             确认，携带新会话的 conversation_id / section_id
 *   FULL_MSG_NOTIFY     用户消息回显
 *   STREAM_MSG_NOTIFY   整段消息（首帧，可能含 block_type=10040 思考标题）
 *   STREAM_CHUNK        增量块，patch_op 数组
 *   CHUNK_DELTA         正文后续增量块（开启 support_chunk_delta 后，从第 3 帧起正文通过此事件下发）
 *   STREAM_ERROR        业务流式错误
 *   gateway-error       网关层流式错误
 *   SSE_REPLY_END       结束（end_type=1 表示正文已完毕，提前收尾省去 2~3 秒尾延迟）
 */
import { randomUUID } from "node:crypto";
import { config } from "../config.js";
import { log } from "../logger.js";
import { upstreamFetch, upstreamJson, requireAccount, UpstreamError, classifyUpstreamError } from "./client.js";
import { inferItemId } from "./models.js";
import { getAccountCooldown } from "../store/accounts.js";
import { paceRequest } from "./pacer.js";

const LOCAL_PERMISSIONS = [
  { permission_name: "ACCESS_COARSE_LOCATION", status: 1 },
  { permission_name: "ACCESS_FINE_LOCATION", status: 1 },
  { permission_name: "ACCESS_BACKGROUND_LOCATION", status: 1 },
];

// ---------- 按账号粒度的并发信号量（Per-Account Semaphore） ----------

const accountSemaphores = new Map();

function createAbortError(signal) {
  if (signal?.reason instanceof Error) return signal.reason;
  const err = new Error("请求已取消");
  err.name = "AbortError";
  return err;
}

/**
 * 获取指定账号的并发执行槽位。
 * 支持 AbortSignal：若调用方在排队等待期间取消，立即从队列移除并抛出 AbortError。
 */
export function acquireAccountSlot(accountId, { signal, limit = config.maxConcurrencyPerAccount } = {}) {
  const key = String(accountId || "__default__");
  const max = Math.max(1, Number(limit) || 1);

  if (signal?.aborted) {
    return Promise.reject(createAbortError(signal));
  }

  let sem = accountSemaphores.get(key);
  if (!sem) {
    sem = { active: 0, queue: [] };
    accountSemaphores.set(key, sem);
  }

  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    const cur = accountSemaphores.get(key);
    if (!cur) return;
    cur.active = Math.max(0, cur.active - 1);
    while (cur.queue.length > 0 && cur.active < max) {
      const next = cur.queue.shift();
      if (next.cancelled) continue;
      if (next.signal && next.onAbort) {
        next.signal.removeEventListener("abort", next.onAbort);
      }
      cur.active++;
      next.resolve(next.release);
      return;
    }
    if (cur.active === 0 && cur.queue.length === 0) {
      accountSemaphores.delete(key);
    }
  };

  if (sem.active < max) {
    sem.active++;
    return Promise.resolve(release);
  }

  return new Promise((resolve, reject) => {
    const waiter = { resolve, reject, release, signal, onAbort: null, cancelled: false };
    if (signal) {
      waiter.onAbort = () => {
        waiter.cancelled = true;
        const idx = sem.queue.indexOf(waiter);
        if (idx >= 0) sem.queue.splice(idx, 1);
        if (sem.active === 0 && sem.queue.length === 0) {
          accountSemaphores.delete(key);
        }
        reject(createAbortError(signal));
      };
      signal.addEventListener("abort", waiter.onAbort, { once: true });
    }
    sem.queue.push(waiter);
  });
}

export function computeBackoffMs(attempt) {
  return Math.min(2 ** attempt, 8) * 1000 + Math.random() * 500;
}

function sleep(ms, signal) {
  if (signal?.aborted) return Promise.reject(createAbortError(signal));
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(createAbortError(signal));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

// ---------- 请求体构造 ----------

/**
 * 构造 /chat/completion 请求体（已精简，去掉本机工作区相关参数）。
 * - agentMode = 1（默认工作模式）：按模型动态设置 need_deep_think（9 / 5 / 10001），conversation_mode=""，mode_id="3"
 * - agentMode = 2（普通对话模式）：doubao-fast ("0") / doubao-expert ("3")，need_deep_think=0，conversation_mode="1"，mode_id="1"
 * - conversationId 非空时复用已有上游会话（need_create_conversation=false）
 */
/** 图片附件块（block_type 10052，type=1）：字段与 2026-12-23 实测可被模型识别的结构一致 */
export function buildImageAttachmentBlock(att) {
  const fmt = att?.format || "png";
  const name = att?.filename || `image.${fmt === "jpeg" ? "jpeg" : fmt}`;
  return {
    block_type: 10052,
    content: {
      attachment_block: {
        attachments: [
          {
            type: 1,
            identifier: randomUUID(),
            image: {
              name,
              uri: att.uri,
              image_ori: {
                url: att.cdnUrl || "",
                width: Number(att.width) || 0,
                height: Number(att.height) || 0,
                format: fmt,
                url_formats: {},
              },
            },
            parse_state: 0,
            review_state: 0,
          },
        ],
      },
      pc_event_block: "",
    },
    block_id: randomUUID(),
    parent_id: "",
    meta_info: [],
    append_fields: [],
    is_finish: true,
    patch_type: 2,
  };
}

export function buildCompletionBody({
  text,
  modelKey,
  reasoningEffort,
  itemId,
  agentMode = 1,
  modeId,
  conversationMode,
  modelExtraParams,
  memoryProfileKey,
  conversationId = "",
  attachments = [],
}) {
  const localMessageId = randomUUID();
  const resolvedAgentMode = Number.isFinite(Number(agentMode)) ? Number(agentMode) : 1;
  const isNormalChat = resolvedAgentMode === 2;
  const resolvedItemId = Number.isFinite(Number(itemId))
    ? Number(itemId)
    : isNormalChat
      ? 0
      : inferItemId(modelKey);
  const resolvedModeId = String(modeId ?? (isNormalChat ? "1" : "3"));
  const resolvedConvMode = conversationMode ?? (isNormalChat ? "1" : "");
  const extraParams =
    modelExtraParams && typeof modelExtraParams === "object"
      ? modelExtraParams
      : isNormalChat
        ? {}
        : { total_window_size: "256000" };
  const reuseCid = String(conversationId || "").trim();

  const attachmentBlocks = (Array.isArray(attachments) ? attachments : [])
    .filter((att) => att && att.uri)
    .map((att) => buildImageAttachmentBlock(att));
  const textBlock = {
    block_type: 10000,
    content: {
      text_block: { text, icon_url: "", icon_url_dark: "", summary: "" },
      pc_event_block: "",
    },
    block_id: randomUUID(),
    parent_id: "",
    meta_info: [],
    extra_info: {},
    append_fields: [],
  };

  return {
    client_meta: {
      local_conversation_id: `local_${Date.now()}${Math.floor(Math.random() * 1000)}`,
      conversation_id: reuseCid,
      bot_id: config.botId,
      last_section_id: "",
      last_message_index: null,
      local_permissions: LOCAL_PERMISSIONS,
    },
    messages: [
      {
        local_message_id: localMessageId,
        content_block: [...attachmentBlocks, textBlock],
        message_status: 0,
      },
    ],
    option: {
      send_message_scene: "",
      create_time_ms: Date.now(),
      collect_id: "",
      is_audio: false,
      answer_with_suggest: false,
      agent_mode: resolvedAgentMode,
      tts_switch: false,
      need_deep_think: resolvedItemId,
      click_clear_context: false,
      from_suggest: false,
      is_regen: false,
      is_replace: false,
      is_from_click_option: false,
      is_from_click_softlink: false,
      disable_sse_cache: false,
      select_text_action: "",
      is_select_text: false,
      resend_for_regen: false,
      scene_type: 0,
      unique_key: randomUUID(),
      start_seq: 0,
      need_create_conversation: !reuseCid,
      conversation_init_option: { need_ack_conversation: true },
      regen_query_id: [],
      edit_query_id: [],
      regen_instruction: "",
      no_replace_for_regen: false,
      message_from: 0,
      shared_app_name: "",
      shared_app_id: "",
      sse_recv_event_options: { support_chunk_delta: true },
      support_lazy_fetch_stream: true,
      is_ai_playground: false,
      is_old_user: true,
      queue_client_state: { queue_enabled: true, queue_is_empty: true, queue_submit_mode: 2 },
      recovery_option: {
        is_recovery: false,
        req_create_time_sec: Math.floor(Date.now() / 1000),
        append_sse_event_scene: 0,
      },
      message_storage_type: 0,
      related_deleted_message_ids: {},
      connector_info_list: [],
      model_config: {
        model_item_key: modelKey,
        model_extra_params: extraParams,
        reasoning_effort: reasoningEffort,
        ...(memoryProfileKey ? { memory_profile_key: memoryProfileKey } : {}),
      },
      aggregate_params: {
        mention_skill_list: "[]",
        mention_plugin_list: "[]",
        mention_ext: "[{}]",
        conversation_mode: resolvedConvMode,
        mode_id: resolvedModeId,
        model_item_key: modelKey,
        agent_mode: String(resolvedAgentMode),
        reasoning_effort: String(reasoningEffort),
        provider_id: "",
      },
    },
  };
}

// ---------- SSE 解析 ----------

function parseRawSSEBlock(raw) {
  let event = "message";
  const dataLines = [];
  for (const line of raw.split("\n")) {
    if (line.startsWith("event:")) event = line.slice(6).trim();
    else if (line.startsWith("data:")) {
      const value = line.slice(5);
      dataLines.push(value.startsWith(" ") ? value.slice(1) : value);
    }
  }
  if (!dataLines.length) return null;
  const dataStr = dataLines.join("\n");
  let data;
  try {
    data = JSON.parse(dataStr);
  } catch {
    data = dataStr;
  }
  return { event, data };
}

/** 解析 SSE 文本流为 { event, data } 序列；提前终止时主动 cancel 底层流释放连接 */
export async function* parseSSE(stream) {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let previousEndedWithCR = false;
  let finished = false;
  try {
    while (true) {
      const { done, value } = await reader.read();
      finished = done;
      const text = done ? decoder.decode() : decoder.decode(value, { stream: true });
      if (text) {
        // CRLF 可能在网络块边界分开，已处理 CR 时跳过下一块开头的 LF。
        const start = previousEndedWithCR && text.startsWith("\n") ? 1 : 0;
        previousEndedWithCR = text.endsWith("\r");
        buffer += text.slice(start).replace(/\r\n?/g, "\n");
      }

      let sep;
      while ((sep = buffer.indexOf("\n\n")) >= 0) {
        const raw = buffer.slice(0, sep);
        buffer = buffer.slice(sep + 2);
        const parsed = parseRawSSEBlock(raw);
        if (parsed) yield parsed;
      }
      if (done) break;
    }
    if (buffer.trim()) {
      const parsed = parseRawSSEBlock(buffer);
      if (parsed) yield parsed;
    }
  } finally {
    if (!finished) {
      await reader.cancel?.().catch(() => {});
    }
    reader.releaseLock?.();
  }
}

function isMainTextBlock(b) {
  return (
    b?.block_type === 10000 &&
    !b?.parent_id &&
    b?.control_info?.is_visible !== false
  );
}

/**
 * 提取豆包思考块（block_type === 10040）的标题摘要。
 * 注意：豆包上游仅下发标题级思考文案（GLM 等部分模型可能不下发），并非完整思维链。
 */
function extractThinkingTitle(b) {
  if (b?.block_type !== 10040) return "";
  const tb = b?.content?.thinking_block;
  if (!tb || typeof tb !== "object") return "";
  return String(tb.streaming_title || tb.finish_title || "").trim();
}

/**
 * 识别豆包工作模式内置 Agent 工具链产生的非正文块：
 *   10019 file_operation_block（shell/读写文件等）
 *   10024 generic_tool_block（TaskOutput 等）
 *   10068 gui_tool_block（Wait 等）
 *   10020 file_block（沙盒交付文件）
 *   10051 link_block（应用/网页发布链接）
 * 这些块意味着模型走了豆包沙盒而不是客户端声明的外部工具，工具模式下需要拦截。
 */
export function extractBuiltinToolBlock(b) {
  if (!b || typeof b !== "object") return null;
  const c = b.content && typeof b.content === "object" ? b.content : {};
  let kind = "";
  let toolName = "";
  let detail = "";
  const fo = c.file_operation_block;
  const gt = c.generic_tool_block;
  const gui = c.gui_tool_block;
  const fb = c.file_block;
  const lb = c.link_block;
  if (fo && typeof fo === "object") {
    // 仅含 header.summary / operation_type / scene 的进度占位块（如“继续处理任务中”）不算真正调用工具，
    // 等后续 patch 带上具体 file_type 或 display_content 再拦截
    const dc = fo.display_content && typeof fo.display_content === "object" ? fo.display_content : null;
    const hasFileMeta = Boolean(fo.file_type || fo.file_content_type || fo.file_name);
    const hasDisplay = Boolean(
      dc && (dc.operation || dc.result || dc.exit_code != null || dc.file_name || dc.path),
    );
    if (!hasFileMeta && !hasDisplay) {
      return null;
    }
    kind = "file_operation";
    toolName = String(fo.file_type || fo.file_content_type || fo.file_name || fo.header?.summary || "file_operation");
    detail = String(fo.file_name || fo.display_content?.operation || fo.header?.summary || "");
  } else if (gt && typeof gt === "object") {
    if (!gt.tool_name) return null;
    kind = "generic_tool";
    toolName = String(gt.tool_name);
    detail = String(gt.summary || gt.title || "");
  } else if (gui && typeof gui === "object") {
    if (!gui.tool_name) return null;
    kind = "gui_tool";
    toolName = String(gui.tool_name);
    detail = String(gui.header?.summary || "");
  } else if (fb && typeof fb === "object") {
    if (!fb.name && !fb.path) return null;
    kind = "file";
    toolName = String(fb.name || fb.type || "file");
    detail = String(fb.path || fb.name || "");
  } else if (lb && typeof lb === "object") {
    if (!lb.url) return null;
    kind = "link";
    toolName = String(lb.name || "link");
    detail = String(lb.url || lb.name || "");
  } else {
    return null;
  }
  const key = b.block_id ? String(b.block_id) : `${kind}:${toolName}:${detail}`;
  return { key, kind, toolName, detail };
}

/** 把解析好的上游 SSE 事件序列转换为统一内部事件流（便于单测） */
export async function* consumeSSEEvents(sseEvents) {
  let conversationId = null;
  let sectionId = null;
  let messageId = null;
  let finishReason = null;
  let finishSeen = false;
  let activeMainTextBlockId = null;
  let lastReasoning = "";
  const seenBuiltinBlocks = new Set();

  for await (const { event, data } of sseEvents) {
    switch (event) {
      case "SSE_HEARTBEAT":
        break;

      case "SSE_ACK": {
        conversationId = data?.ack_client_meta?.conversation_id || conversationId;
        sectionId = data?.ack_client_meta?.section_id || sectionId;
        if (conversationId) yield { type: "meta", conversationId, sectionId };
        break;
      }

      case "FULL_MSG_NOTIFY":
        break;

      case "STREAM_MSG_NOTIFY": {
        messageId = data?.meta?.message_id || data?.message_id || messageId;
        const blocks = data?.content?.content_block || data?.content_block || [];
        for (const b of blocks) {
          const title = extractThinkingTitle(b);
          if (title && title !== lastReasoning) {
            lastReasoning = title;
            yield { type: "reasoning", text: title };
          }
          const builtin = extractBuiltinToolBlock(b);
          if (builtin && !seenBuiltinBlocks.has(builtin.key)) {
            seenBuiltinBlocks.add(builtin.key);
            yield { type: "builtin_tool", kind: builtin.kind, toolName: builtin.toolName, detail: builtin.detail };
          }
          if (!isMainTextBlock(b)) continue;
          if (!b.is_finish && b.block_id) activeMainTextBlockId = b.block_id;
          const t = b?.content?.text_block?.text;
          if (t) yield { type: "text", text: t };
          if (b.is_finish) {
            finishReason = finishReason || "stop";
            finishSeen = true;
            if (b.block_id && b.block_id === activeMainTextBlockId) activeMainTextBlockId = null;
          }
        }
        break;
      }

      case "STREAM_CHUNK": {
        for (const op of data?.patch_op || []) {
          if (op.patch_object !== 1) continue;
          const blocks = op?.patch_value?.content_block;
          if (!Array.isArray(blocks)) continue;
          for (const b of blocks) {
            const title = extractThinkingTitle(b);
            if (title && title !== lastReasoning) {
              lastReasoning = title;
              yield { type: "reasoning", text: title };
            }
            const builtin = extractBuiltinToolBlock(b);
            if (builtin && !seenBuiltinBlocks.has(builtin.key)) {
              seenBuiltinBlocks.add(builtin.key);
              yield { type: "builtin_tool", kind: builtin.kind, toolName: builtin.toolName, detail: builtin.detail };
            }
            if (isMainTextBlock(b)) {
              if (!b.is_finish) activeMainTextBlockId = b.block_id || "__main__";
              const t = b?.content?.text_block?.text;
              if (t) yield { type: "text", text: t };
              if (b.is_finish) {
                if (!b.block_id || b.block_id === activeMainTextBlockId) activeMainTextBlockId = null;
                finishReason = finishReason || "stop";
                finishSeen = true;
              }
            }
          }
        }
        break;
      }

      case "CHUNK_DELTA": {
        // 开启 support_chunk_delta 后，正文的后续增量通过 CHUNK_DELTA 下发
        const t = typeof data === "string" ? data : (data?.text ?? data?.delta ?? "");
        if (t && activeMainTextBlockId) {
          yield { type: "text", text: t };
        }
        break;
      }

      case "STREAM_ERROR":
      case "gateway-error": {
        const code = data?.error_code ?? data?.code ?? data?.status_code ?? null;
        const message =
          data?.error_msg ||
          data?.message ||
          data?.msg ||
          (typeof data === "string" && data) ||
          "上游流式错误";
        const classified = classifyUpstreamError({ code, message, body: data });
        yield { type: "error", code, message, ...classified, raw: data };
        return;
      }

      case "SSE_REPLY_END":
        if (data?.end_type === 1) {
          // 正文已完整下发，后续仅剩推荐追问等尾部事件，提前收尾省去 2~3 秒尾延迟
          messageId = data?.msg_finish_attr?.msgid || messageId;
          yield { type: "meta", conversationId, sectionId, messageId };
          yield { type: "end", reason: finishReason || "stop", conversationId, sectionId, messageId };
          return;
        }
        break;

      default:
        break;
    }
  }

  if (finishSeen) {
    yield { type: "end", reason: finishReason || "stop", conversationId, sectionId, messageId };
    return;
  }
  // 没有收到任何结束标记（is_finish / SSE_REPLY_END end_type=1）就 EOF，视为流被截断，
  // 不能当正常结束交给客户端，否则 agent 会把半截回复当成完成。
  yield {
    type: "error",
    code: "STREAM_TRUNCATED",
    message: "上游流提前中断（未收到结束标记），回复可能不完整",
    kind: "transport",
    httpStatus: 502,
    retryable: true,
  };
}

// ---------- 会话清理 ----------

/** 删除单条豆包临时会话，避免在豆包工作客户端留下历史记录（显式使用创建该会话的账号） */
export async function deleteConversation(conversationId, account) {
  const cid = String(conversationId || "").trim();
  if (!cid || cid === "0") return false;
  await upstreamJson("/samantha/im/conversation/batch_delete", {
    account,
    body: { conversation_ids: [cid], delete_all: false },
    timeoutMs: 15000,
  });
  return true;
}

export function scheduleDeleteConversation(conversationId, account) {
  const cid = String(conversationId || "").trim();
  if (!cid || cid === "0") return;
  deleteConversation(cid, account)
    .then(() => log.debug(`已自动清理临时会话: ${cid}`))
    .catch((err) => {
      log.debug(`清理临时会话失败，准备重试 (${cid}):`, err.message);
      setTimeout(() => {
        deleteConversation(cid, account)
          .then(() => log.debug(`重试清理临时会话成功: ${cid}`))
          .catch((e2) => log.warn(`自动清理临时会话失败 (${cid}):`, e2.message));
      }, 800);
    });
}

// ---------- 流式对话执行 ----------

/**
 * 发起一次对话，返回异步事件流。
 * - 自动按 account.id 执行并发控制（Per-Account Semaphore）
 * - 在产生任何有效输出前遭遇可重试错误（rate / transport）时执行指数退避重试
 * - 若未处于会话复用模式且开启 autoDeleteConversation，结束后自动以同一账号清理临时会话
 *
 * yield: { type: "text", text } | { type: "reasoning", text }
 *      | { type: "meta", conversationId, sectionId, messageId }
 *      | { type: "error", code, message, kind, httpStatus, retryable }
 *      | { type: "end", reason, conversationId, sectionId, messageId }
 */
export async function* streamCompletion({
  text,
  modelKey,
  reasoningEffort,
  itemId,
  agentMode,
  modeId,
  conversationMode,
  modelExtraParams,
  memoryProfileKey,
  conversationId = "",
  keepConversation = false,
  attachments = [],
  account,
  signal,
  maxRetries = config.maxRetries,
  maxConcurrency = config.maxConcurrencyPerAccount,
  _fetch = upstreamFetch,
  _sleep = sleep,
  _pace = paceRequest,
  _firstTokenTimeoutMs = config.firstTokenTimeoutMs,
  _stallTimeoutMs = config.stallTimeoutMs,
}) {
  const acc = account || requireAccount();
  const isReusing = Boolean(String(conversationId || "").trim()) || Boolean(keepConversation);

  // 冷却期间直接拒绝，不再打上游（防反复触发风控）
  const cooling = acc.id ? getAccountCooldown(acc.id) : null;
  if (cooling) {
    const kind = cooling.kind || "risk";
    const untilText = new Date(cooling.until).toLocaleTimeString("zh-CN", { hour12: false });
    const label = kind === "risk" ? "风控验证" : "频控";
    yield {
      type: "error",
      code: kind === "risk" ? 710022004 : 710022002,
      message: `账号「${acc.name || acc.id}」处于${label}冷却中，预计 ${untilText} 后恢复，期间不再请求上游`,
      kind,
      httpStatus: kind === "risk" ? 503 : 429,
      retryable: false,
      cooldownUntil: cooling.until,
    };
    return;
  }

  const release = await acquireAccountSlot(acc.id || "__default__", { signal, limit: maxConcurrency });

  try {
    // 单账号最小请求间隔 + 随机抖动（每个逻辑请求只排队一次，不在重试间重复排队）
    await _pace(acc.id || "__default__", { signal });

    for (let attempt = 0; ; attempt++) {
      const body = buildCompletionBody({
        text,
        modelKey,
        reasoningEffort,
        itemId,
        agentMode,
        modeId,
        conversationMode,
        modelExtraParams,
        memoryProfileKey,
        conversationId,
        attachments,
      });

      let emittedContent = false;
      let createdConversationId = null;
      let shouldRetry = false;
      let retryErr = null;
      let res = null;

      // 本次调用独立 AbortController：用于把首字超时 / 中途停滞守卫与调用方 signal 合并
      const attemptAbs = new AbortController();
      let guardTimer = null;
      let guard = null;
      const clearGuard = () => {
        if (guardTimer) {
          clearTimeout(guardTimer);
          guardTimer = null;
        }
      };
      const armGuard = (ms, kind, message) => {
        clearGuard();
        const duration = Number(ms);
        if (!Number.isFinite(duration) || duration <= 0) return;
        guardTimer = setTimeout(() => {
          guardTimer = null;
          guard = { kind, message };
          attemptAbs.abort(
            new UpstreamError(message, {
              kind: kind === "first-token" ? "transport" : "upstream",
              httpStatus: 504,
              retryable: kind === "first-token",
            }),
          );
        }, duration);
      };
      const onCallerAbort = () => attemptAbs.abort(createAbortError(signal));
      if (signal) {
        if (signal.aborted) throw createAbortError(signal);
        signal.addEventListener("abort", onCallerAbort, { once: true });
      }

      try {
        armGuard(_firstTokenTimeoutMs, "first-token", `等待上游首字超时（${_firstTokenTimeoutMs}ms）`);

        res = await _fetch("/chat/completion", {
          method: "POST",
          account: acc,
          body,
          signal: attemptAbs.signal,
        });

        if (!res.ok) {
          const errText = await res.text().catch(() => "");
          let errBody = errText.slice(0, 500);
          let errCode;
          try {
            const parsed = JSON.parse(errText);
            errBody = parsed;
            errCode = parsed?.code ?? parsed?.status_code ?? parsed?.error_code;
          } catch {}
          throw new UpstreamError(`对话接口 HTTP ${res.status}`, { status: res.status, code: errCode, body: errBody });
        }

        const ctype = res.headers.get("content-type") || "";
        if (!ctype.includes("event-stream")) {
          const errText = await res.text().catch(() => "");
          let errBody = errText.slice(0, 500);
          let errCode;
          let errMsg = `对话接口返回非 SSE（${ctype}）`;
          try {
            const parsed = JSON.parse(errText);
            errBody = parsed;
            errCode = parsed?.code ?? parsed?.status_code ?? parsed?.error_code;
            const detail = parsed?.msg || parsed?.message || parsed?.status_desc || parsed?.error_msg;
            if (detail) errMsg = `${errMsg}: ${detail}`;
          } catch {}
          throw new UpstreamError(errMsg, { status: res.status, code: errCode, body: errBody });
        }

        for await (const ev of consumeSSEEvents(parseSSE(res.body))) {
          if (ev.conversationId) createdConversationId = ev.conversationId;

          if (ev.type === "error") {
            clearGuard();
            if (!emittedContent && ev.retryable && attempt < maxRetries) {
              shouldRetry = true;
              retryErr = new UpstreamError(ev.message, {
                code: ev.code,
                kind: ev.kind,
                httpStatus: ev.httpStatus,
                retryable: ev.retryable,
                body: ev.raw,
              });
              break;
            }
            yield ev;
            return;
          }

          if (ev.type === "text" || ev.type === "reasoning" || ev.type === "builtin_tool") {
            emittedContent = true;
            // 已有输出后切换为“中途停滞”守卫
            armGuard(_stallTimeoutMs, "stall", `上游响应中途停滞超过 ${_stallTimeoutMs}ms，回复可能不完整`);
          } else if (ev.type === "end") {
            clearGuard();
            yield ev;
            return;
          }
          yield ev;
        }
      } catch (err) {
        clearGuard();
        if (signal?.aborted) throw err;
        if (guard) {
          if (guard.kind === "first-token") {
            const uerr = new UpstreamError(guard.message, { kind: "transport", httpStatus: 504, retryable: true });
            if (!emittedContent && attempt < maxRetries) {
              shouldRetry = true;
              retryErr = uerr;
            } else {
              yield {
                type: "error",
                code: "FIRST_TOKEN_TIMEOUT",
                message: guard.message,
                kind: "transport",
                httpStatus: 504,
                retryable: true,
              };
              return;
            }
          } else {
            // 已吐出内容后停滞：不能重试/切号，直接报错让客户端知道回复不完整
            yield {
              type: "error",
              code: "STREAM_STALL",
              message: guard.message,
              kind: "upstream",
              httpStatus: 504,
              retryable: false,
            };
            return;
          }
        } else if (!emittedContent && err instanceof UpstreamError && err.retryable && attempt < maxRetries) {
          shouldRetry = true;
          retryErr = err;
        } else if (err?.name === "AbortError") {
          throw err;
        } else {
          throw err;
        }
      } finally {
        clearGuard();
        signal?.removeEventListener("abort", onCallerAbort);
        // 提前收尾或异常退出时，立即释放底层 SSE 连接
        res?.body?.cancel?.().catch(() => {});
        // 仅当本次新建了会话、未处于会话复用模式、且开启了自动清理时，由同一账号清理
        if (config.autoDeleteConversation && !isReusing && createdConversationId) {
          scheduleDeleteConversation(createdConversationId, acc);
        }
      }

      if (shouldRetry) {
        const waitMs = computeBackoffMs(attempt);
        log.warn(
          `账号「${acc.name || acc.id}」遇到可重试错误（${retryErr?.kind}），第 ${attempt + 1}/${maxRetries} 次退避 ${Math.round(waitMs)}ms：${retryErr?.displayMessage || retryErr?.message}`,
        );
        await _sleep(waitMs, signal);
        continue;
      }

      return;
    }
  } finally {
    release();
  }
}
