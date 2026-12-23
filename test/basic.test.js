import { test } from "node:test";
import assert from "node:assert/strict";
import { messagesToPrompt, contentToText, resolveReasoningEffort } from "../src/translate/request.js";
import { makeChunk, makeCompletion, makeModelList, makeError } from "../src/translate/response.js";
import { parseSSE, consumeSSEEvents, buildCompletionBody } from "../src/upstream/completion.js";
import { BUILTIN_MODELS } from "../src/upstream/models.js";
import { buildQuery, buildCompletionQuery } from "../src/upstream/params.js";
import { buildUpstreamHeaders } from "../src/upstream/client.js";

// ---------- 请求转换 ----------

test("contentToText: 字符串直通", () => {
  assert.equal(contentToText("hello"), "hello");
});

test("contentToText: 多模态数组只取文本", () => {
  const c = [
    { type: "text", text: "看这张图" },
    { type: "image_url", image_url: { url: "http://x/y.png" } },
  ];
  assert.equal(contentToText(c), "看这张图\n[图片]");
});

test("messagesToPrompt: 单轮", () => {
  const p = messagesToPrompt([{ role: "user", content: "你好" }]);
  assert.equal(p, "你好");
});

test("messagesToPrompt: system + 历史 + 当前", () => {
  const p = messagesToPrompt([
    { role: "system", content: "你是助手" },
    { role: "user", content: "1+1" },
    { role: "assistant", content: "2" },
    { role: "user", content: "2+2" },
  ]);
  assert.match(p, /\[系统指令\]\n你是助手/);
  assert.match(p, /\[对话历史\]/);
  assert.match(p, /用户：1\+1/);
  assert.match(p, /助手：2/);
  assert.ok(p.endsWith("2+2"));
});

test("messagesToPrompt: 空 messages 抛错", () => {
  assert.throws(() => messagesToPrompt([]), /不能为空/);
});

test("messagesToPrompt: 只有 system 抛错", () => {
  assert.throws(() => messagesToPrompt([{ role: "system", content: "x" }]), /没有用户消息/);
});

test("messagesToPrompt: 启用外部工具时移除 system 里的 <rules> 段", () => {
  const p = messagesToPrompt(
    [
      {
        role: "system",
        content: "前言\n<tools>- read: Read file contents</tools>\n<rules>Use read to examine files.\nBe concise.</rules>\n尾注",
      },
      { role: "user", content: "hi" },
    ],
    { toolsPrompt: "[外部工具调用协议]" },
  );
  assert.ok(p.includes("<tools>"));
  assert.ok(!p.includes("<rules>"));
  assert.ok(!p.includes("Use read to examine files"));
  assert.ok(p.includes("[外部工具调用协议]"));
  assert.ok(p.endsWith("hi"));
});

test("resolveReasoningEffort: 字符串与数字", () => {
  assert.equal(resolveReasoningEffort({ reasoning_effort: "off" }), 0);
  assert.equal(resolveReasoningEffort({ reasoning_effort: "none" }), 0);
  assert.equal(resolveReasoningEffort({ reasoning_effort: "minimal" }), 3);
  assert.equal(resolveReasoningEffort({ reasoning_effort: "low" }), 4);
  assert.equal(resolveReasoningEffort({ reasoning_effort: "medium" }), 5);
  assert.equal(resolveReasoningEffort({ reasoning_effort: "high" }), 6);
  assert.equal(resolveReasoningEffort({ reasoning_effort: "xhigh" }), 7);
  assert.equal(resolveReasoningEffort({ reasoning_effort: "max" }), 7);
  assert.equal(resolveReasoningEffort({ reasoning_effort: 0 }), 0);
  assert.equal(resolveReasoningEffort({ reasoning_effort: 5 }), 5);
  assert.equal(resolveReasoningEffort({}), null);
});

// ---------- 响应构造 ----------

test("makeChunk: 结构符合 OpenAI", () => {
  const c = makeChunk({ id: "x", model: "m", created: 1, delta: { content: "hi" } });
  assert.equal(c.object, "chat.completion.chunk");
  assert.equal(c.choices[0].delta.content, "hi");
  assert.equal(c.choices[0].finish_reason, null);
});

test("makeCompletion: 结构符合 OpenAI", () => {
  const c = makeCompletion({ id: "x", model: "m", created: 1, content: "hi" });
  assert.equal(c.object, "chat.completion");
  assert.equal(c.choices[0].message.role, "assistant");
  assert.equal(c.choices[0].message.content, "hi");
  assert.equal(c.choices[0].finish_reason, "stop");
  assert.ok(c.usage);
});

test("makeModelList: 映射模型", () => {
  const r = makeModelList([{ key: "person-deepseek-v4-1-flash-261017", name: "DeepSeek V4.1 Flash" }]);
  assert.equal(r.object, "list");
  assert.equal(r.data[0].id, "person-deepseek-v4-1-flash-261017");
  assert.equal(r.data[0].owned_by, "third-party");
});

test("makeError: 结构符合 OpenAI", () => {
  const e = makeError("boom", { status: 400 });
  assert.equal(e.status, 400);
  assert.equal(e.body.error.message, "boom");
});

// ---------- SSE 解析 ----------

function streamOf(chunks) {
  return new ReadableStream({
    start(controller) {
      for (const c of chunks) controller.enqueue(new TextEncoder().encode(c));
      controller.close();
    },
  });
}

test("parseSSE: 基本事件", async () => {
  const s = streamOf(['id: 0\nevent: SSE_HEARTBEAT\ndata: {}\n\n', 'id: 1\nevent: STREAM_CHUNK\ndata: {"a":1}\n\n']);
  const events = [];
  for await (const e of parseSSE(s)) events.push(e);
  assert.equal(events.length, 2);
  assert.equal(events[0].event, "SSE_HEARTBEAT");
  assert.deepEqual(events[1].data, { a: 1 });
});

test("parseSSE: 跨 chunk 断开也能拼回", async () => {
  const s = streamOf(["event: STREAM_CHUNK\nda", 'ta: {"text":"你"}\n\n']);
  const events = [];
  for await (const e of parseSSE(s)) events.push(e);
  assert.equal(events.length, 1);
  assert.deepEqual(events[0].data, { text: "你" });
});

test("parseSSE: 忽略空 data", async () => {
  const s = streamOf(["event: X\n\n", "event: Y\ndata: 1\n\n"]);
  const events = [];
  for await (const e of parseSSE(s)) events.push(e);
  assert.equal(events.length, 1);
  assert.equal(events[0].event, "Y");
});

// ---------- 参数 ----------

test("buildQuery: 带上设备信息，去掉空值", () => {
  const q = buildQuery(
    { deviceId: "123", webId: "456", webTabId: "789", fingerprint: "verify_abc", ttwid: "tw123" },
    { msToken: "tok" },
  );
  assert.match(q, /aid=497858/);
  assert.match(q, /device_id=123/);
  assert.match(q, /fp=verify_abc/);
  assert.match(q, /ttwid=tw123/);
  assert.match(q, /web_id=456/);
  assert.match(q, /tea_uuid=123/);
  assert.match(q, /msToken=tok/);
  assert.doesNotMatch(q, /undefined/);
  assert.doesNotMatch(q, /null/);
});

test("buildCompletionQuery: 对齐真实客户端参数，不带 ttwid/msToken/web_tab_id", () => {
  const q = buildCompletionQuery({
    deviceId: "3269271104006952",
    iid: "3269271104011048",
    webId: "7721689996671174163",
    teaUuid: "3269271104006952",
    fingerprint: "verify_mxvz60pa_old",
    ttwid: "1%7Cabc",
    webTabId: "should-not-appear",
  });
  const sp = new URLSearchParams(q);
  assert.equal(sp.get("aid"), "1044603");
  assert.equal(sp.get("real_aid"), "1044603");
  assert.equal(sp.get("doubao_device_platform"), "desktop");
  assert.equal(sp.get("web_platform"), "desktop");
  assert.equal(sp.get("pc_version"), "2.41.23");
  assert.equal(sp.get("runtime_version"), "3.50.7");
  assert.equal(sp.get("client_platform"), "pc_client");
  assert.equal(sp.get("iid"), "3269271104011048");
  assert.equal(sp.get("fp"), "verify_3269271104006952");
  assert.equal(sp.get("os"), "windows");
  assert.equal(sp.get("version_code"), "20800");
  assert.equal(sp.get("ttwid"), null);
  assert.equal(sp.get("msToken"), null);
  assert.equal(sp.get("web_tab_id"), null);
  assert.ok(!q.includes("497858"));
  assert.ok(!q.includes("undefined"));
});

test("buildUpstreamHeaders: completion 对齐客户端，其它接口保持原样", () => {
  const acc = {
    cookies: [{ name: "sessionid", value: "s" }],
    identity: {
      userAgent:
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/147.0.0.0 Safari/537.36",
    },
  };
  const h = buildUpstreamHeaders(acc, "/chat/completion", {});
  assert.match(h["User-Agent"], /Chrome\/147\.0\.0\.0 Safari\/537\.36 SamanthaDoubaoWork\/2\.41\.23$/);
  assert.equal(h.Cookie, "sessionid=s");
  assert.equal(h["Content-Type"], "application/json; encoding=utf-8");
  assert.equal(h["agw-js-conv"], "str");
  assert.equal(h.Accept, "text/event-stream");
  assert.equal(h.Origin, "https://www.doubao.com");
  assert.equal(h["Sec-Fetch-Site"], "same-origin");
  assert.equal(h["Sec-Fetch-Dest"], "empty");
  assert.equal(h.Referer, undefined);

  const legacy = buildUpstreamHeaders(acc, "/alice/commerce/sale/subscription/quota/summary/", {});
  assert.equal(legacy["agw-js-conv"], "str, str");
  assert.equal(legacy.Referer, "chrome://doubaowork-chat/");
  assert.doesNotMatch(legacy["User-Agent"], /SamanthaDoubaoWork/);
});

// ---------- 内置模型表 ----------

test("BUILTIN_MODELS: 含 DeepSeek V4.1 Flash", () => {
  const ds = BUILTIN_MODELS.find((m) => m.key === "person-deepseek-v4-1-flash-261017");
  assert.ok(ds);
  assert.equal(ds.name, "DeepSeek V4.1 Flash");
  assert.equal(ds.itemId, 10001);
  assert.ok(ds.levels.includes(5));
  assert.equal(ds.memoryProfileKey, "300k");
  assert.deepEqual(ds.contextProfiles, ["256k", "300k", "1m"]);
});

test("BUILTIN_MODELS: 含 MiMo V2.6 Pro / Flash", () => {
  const pro = BUILTIN_MODELS.find((m) => m.key === "person-mimo-v2-6-pro");
  assert.ok(pro);
  assert.equal(pro.name, "MiMo V2.6 Pro");
  assert.equal(pro.itemId, 10001);
  assert.deepEqual(pro.levels, [3, 4, 5]);
  assert.equal(pro.defaultLevel, 5);
  const flash = BUILTIN_MODELS.find((m) => m.key === "person-mimo-v2-6-flash");
  assert.ok(flash);
  assert.equal(flash.name, "MiMo V2.6 Flash");
});

test("BUILTIN_MODELS: 含 Kimi K3.2 Flash（3/5/7 三档）", () => {
  const k = BUILTIN_MODELS.find((m) => m.key === "person-kimi-k3-2-flash");
  assert.ok(k);
  assert.equal(k.name, "Kimi K3.2 Flash");
  assert.equal(k.itemId, 10001);
  assert.deepEqual(k.levels, [3, 5, 7]);
  assert.equal(k.defaultLevel, 5);
});

test("BUILTIN_MODELS: 三个 1M 模型都支持 256k/300k/1m", () => {
  for (const key of [
    "person-deepseek-v4-1-flash-261017",
    "person-kimi-k3-1-pro-261111",
    "person-qwen4-max",
  ]) {
    const m = BUILTIN_MODELS.find((x) => x.key === key);
    assert.ok(m, key);
    assert.equal(m.memoryProfileKey, "300k");
    assert.deepEqual(m.contextProfiles, ["256k", "300k", "1m"]);
  }
});

test("buildCompletionBody: 正确设置 itemId、agent_mode 与 extra_params", () => {
  const ds = buildCompletionBody({
    text: "hi",
    modelKey: "person-deepseek-v4-1-flash-261017",
    reasoningEffort: 4,
    modelExtraParams: { memory_profile: "300k_230", total_window_size: "300000" },
    memoryProfileKey: "300k",
  });
  assert.equal(ds.option.need_deep_think, 10001);
  assert.equal(ds.option.agent_mode, 1);
  assert.equal(ds.option.model_config.model_extra_params.total_window_size, "300000");
  assert.equal(ds.option.model_config.model_extra_params.memory_profile, "300k_230");
  assert.equal(ds.option.model_config.memory_profile_key, "300k");
  assert.equal(ds.option.aggregate_params.conversation_mode, "");
  assert.equal(ds.option.aggregate_params.mode_id, "3");
  assert.deepEqual(ds.option.conversation_init_option, { need_ack_conversation: true });
  assert.deepEqual(ds.option.queue_client_state, { queue_enabled: true, queue_is_empty: true, queue_submit_mode: 2 });
  assert.deepEqual(ds.client_meta.local_permissions.map((p) => p.status), [1, 1, 1]);

  const auto = buildCompletionBody({ text: "hi", modelKey: "9", reasoningEffort: 4 });
  assert.equal(auto.option.need_deep_think, 9);
  assert.equal(auto.option.model_config.memory_profile_key, undefined);
});

test("parseSSE: 兼容 CRLF 和流结尾残余帧", async () => {
  const s = streamOf(['event: CHUNK_DELTA\r\ndata: {"text":"第一段"}\r\n\r\nevent: CHUNK_DELTA\r\ndata: {"text":"尾段"}']);
  const events = [];
  for await (const e of parseSSE(s)) events.push(e);
  assert.equal(events.length, 2);
  assert.deepEqual(events[0].data, { text: "第一段" });
  assert.deepEqual(events[1].data, { text: "尾段" });
});

test("parseSSE: 分帧兼容跨块 CRLF 和 CR，并保留纯文本增量空格", async () => {
  const input = streamOf([
    "event: CHUNK_DELTA\r", "\ndata:  尾随空格 \r", "\n\r", "\n",
    "event: CHUNK_DELTA\rdata:下一行\r\r",
  ]);
  const events = [];
  for await (const event of parseSSE(input)) events.push(event);
  assert.deepEqual(events, [
    { event: "CHUNK_DELTA", data: " 尾随空格 " },
    { event: "CHUNK_DELTA", data: "下一行" },
  ]);
});

test("consumeSSEEvents: 完整拼接 STREAM_CHUNK + CHUNK_DELTA 并过滤思考子块", async () => {
  async function* fakeEvents() {
    // 思考块（应过滤）
    yield {
      event: "STREAM_CHUNK",
      data: {
        patch_op: [{
          patch_object: 1,
          patch_value: {
            content_block: [{
              block_type: 10000,
              block_id: "think-sub",
              parent_id: "think-root",
              content: { text_block: { text: "内部思考不应输出" } },
              is_finish: false,
            }],
          },
        }],
      },
    };
    yield { event: "CHUNK_DELTA", data: { text: "思考阶段的delta也不应输出" } };
    // 正文块开始
    yield {
      event: "STREAM_CHUNK",
      data: {
        patch_op: [{
          patch_object: 1,
          patch_value: {
            content_block: [{
              block_type: 10000,
              block_id: "main-1",
              content: { text_block: { text: "你好，" } },
              is_finish: false,
            }],
          },
        }],
      },
    };
    // 后续正文 CHUNK_DELTA
    yield { event: "CHUNK_DELTA", data: { text: "这是一段完整的" } };
    yield { event: "CHUNK_DELTA", data: { text: "测试回复。" } };
    // 正文结束
    yield {
      event: "STREAM_CHUNK",
      data: {
        patch_op: [{
          patch_object: 1,
          patch_value: {
            content_block: [{
              block_type: 10000,
              block_id: "main-1",
              content: { text_block: {} },
              is_finish: true,
            }],
          },
        }],
      },
    };
  }

  let text = "";
  let ended = false;
  for await (const ev of consumeSSEEvents(fakeEvents())) {
    if (ev.type === "text") text += ev.text;
    if (ev.type === "end") ended = true;
  }
  assert.equal(text, "你好，这是一段完整的测试回复。");
  assert.equal(ended, true);
});
