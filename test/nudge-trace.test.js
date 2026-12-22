import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import assert from "node:assert/strict";
import { test } from "node:test";

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "dob-nudge-test-"));
process.env.DOB_DATA_DIR = tmpDir;
process.env.DOB_TRACE_SIZE = "3";
process.env.DOB_TOOL_NUDGE_RETRY = "1";

const { saveModelCache } = await import("../src/config.js");
const { BUILTIN_MODELS } = await import("../src/upstream/models.js");
saveModelCache(BUILTIN_MODELS);

const { looksLikeToolCallFailure, couldBeToolCallFailurePrefix, buildToolsSystemPrompt } = await import("../src/translate/tools.js");
const { handleChatCompletions } = await import("../src/protocols/openai-chat.js");
const { startTrace, listTraces, resetTraces } = await import("../src/trace.js");

const bashTool = {
  type: "function",
  function: {
    name: "bash",
    description: "Run a shell command",
    parameters: {
      type: "object",
      properties: { command: { type: "string" } },
      required: ["command"],
    },
  },
};

test("工具失败话术识别与工具提示词加固", () => {
  assert.equal(looksLikeToolCallFailure("我这边调用工具的接口临时出了点问题，没能直接翻你本机的文档"), true);
  assert.equal(looksLikeToolCallFailure("抱歉，无法调用工具，请稍后再试"), true);
  assert.equal(looksLikeToolCallFailure("Tool calling is temporarily unavailable"), true);
  assert.equal(looksLikeToolCallFailure("我这边看不到你的本机完整配置，需要执行命令查"), true);
  assert.equal(looksLikeToolCallFailure("推荐以下插件：pi-mcp-adapter、pi-subagents"), false);
  assert.equal(looksLikeToolCallFailure(""), false);

  const prompt = buildToolsSystemPrompt(
    [{ name: "bash", description: "Run a command", parameters: { type: "object", properties: {} } }],
    { mode: "auto" },
  );
  assert.match(prompt, /不要在正文里解释工具接口异常/);
  assert.match(prompt, /必须先输出 <tool_call> 调用可用工具核实/);
});

test("流式兜底：首段道歉被抑制，纠偏重试后正常输出 tool_calls", async () => {
  let calls = 0;
  const prompts = [];
  const patches = {};
  const trace = {
    update(patch) {
      Object.assign(patches, patch);
    },
  };
  async function* fakeRun(args) {
    calls++;
    prompts.push(args.prompt);
    if (calls === 1) {
      yield { type: "reasoning", text: "想调用工具" };
      yield { type: "text", text: "我这边调用工具的接口临时出了点问题，" };
      yield { type: "text", text: "没能直接查看目录。" };
      yield { type: "end", reason: "stop", conversationId: "cid-old" };
    } else {
      yield {
        type: "text",
        text: '好的，我先看下。\n<tool_call>{"name":"bash","arguments":{"command":"ls"}}</tool_call>',
      };
      yield { type: "end", reason: "stop", conversationId: "cid-new" };
    }
  }

  const res = await handleChatCompletions(
    {
      model: "doubao-fast",
      stream: true,
      messages: [{ role: "user", content: "看看目录" }],
      tools: [bashTool],
    },
    { trace, _run: fakeRun },
  );
  assert.equal(res.stream, true);

  let sse = "";
  for await (const chunk of res.sse()) sse += chunk;
  assert.equal(calls, 2, "应只纠偏重试一次");
  assert.match(prompts[1], /\[工具调用纠偏\]/);
  assert.equal(sse.includes("调用工具的接口临时出了点问题"), false, "失败首段不应泄漏给客户端");

  const lines = sse.split("\n").filter((l) => l.startsWith("data: "));
  const payloads = lines.map((l) => l.slice(6));
  assert.equal(payloads.filter((p) => p === "[DONE]").length, 1);
  const frames = payloads.filter((p) => p !== "[DONE]").map((p) => JSON.parse(p));
  const toolDeltas = frames.flatMap((f) => f.choices?.[0]?.delta?.tool_calls || []);
  assert.equal(toolDeltas[0].function.name, "bash");
  assert.deepEqual(JSON.parse(toolDeltas[1].function.arguments), { command: "ls" });
  const finish = frames.find((f) => f.choices?.[0]?.finish_reason);
  assert.equal(finish.choices[0].finish_reason, "tool_calls");

  assert.equal(patches.toolNudgeRetry, true);
  assert.equal(patches.toolCalls, 1);
  assert.equal(patches.finishReason, "tool_calls");
});

test("流式兜底：重试后仍然道歉则不再重试，原样把正文交给客户端", async () => {
  let calls = 0;
  async function* alwaysApologize() {
    calls++;
    yield { type: "text", text: "无法调用工具，工具接口异常" };
    yield { type: "end", reason: "stop" };
  }
  const res = await handleChatCompletions(
    {
      model: "doubao-fast",
      stream: true,
      messages: [{ role: "user", content: "查一下" }],
      tools: [bashTool],
    },
    { _run: alwaysApologize },
  );
  let sse = "";
  for await (const chunk of res.sse()) sse += chunk;
  assert.equal(calls, 2);
  assert.match(sse, /无法调用工具，工具接口异常/);
});

test("非流式兜底：道歉文本触发重试并输出标准 tool_calls", async () => {
  let calls = 0;
  const patches = {};
  async function* fakeRun(args) {
    calls++;
    if (calls === 1) {
      yield { type: "text", text: "调用工具的接口出现了问题，请稍后再试。" };
      yield { type: "end", reason: "stop" };
    } else {
      assert.match(args.prompt, /\[工具调用纠偏\]/);
      yield {
        type: "text",
        text: '<tool_call>{"name":"bash","arguments":{"command":"pwd"}}</tool_call>',
      };
      yield { type: "end", reason: "stop" };
    }
  }
  const res = await handleChatCompletions(
    {
      model: "doubao-fast",
      stream: false,
      messages: [{ role: "user", content: "当前目录" }],
      tools: [bashTool],
    },
    {
      trace: {
        update(p) {
          Object.assign(patches, p);
        },
      },
      _run: fakeRun,
    },
  );
  assert.equal(calls, 2);
  assert.equal(res.body.choices[0].finish_reason, "tool_calls");
  assert.equal(res.body.choices[0].message.tool_calls[0].function.name, "bash");
  assert.deepEqual(JSON.parse(res.body.choices[0].message.tool_calls[0].function.arguments), { command: "pwd" });
  assert.equal(patches.toolNudgeRetry, true);
});

test("轻量轨迹：内存环形缓冲保留最近 N 条并支持 limit/reset", () => {
  resetTraces();
  for (let i = 1; i <= 4; i++) {
    const t = startTrace({ path: `/v1/chat/completions`, modelRequested: `m${i}` });
    t.update({ toolsEnabled: true });
    t.finish({ status: "ok" });
  }
  const all = listTraces();
  assert.equal(all.length, 3, "容量按 DOB_TRACE_SIZE=3 淘汰最旧记录");
  assert.equal(all[0].modelRequested, "m4");
  assert.equal(all[2].modelRequested, "m2");
  assert.equal(all[0].status, "ok");
  assert.equal(typeof all[0].durationMs, "number");
  assert.equal(listTraces(1).length, 1);

  resetTraces();
  assert.deepEqual(listTraces(), []);
});

test("HTTP 端到端：请求写入内存轨迹并可通过管理接口查询", { timeout: 8000 }, async (t) => {
  const rawFetch = globalThis.fetch;
  const { once } = await import("node:events");
  const { createServer } = await import("../src/server.js");
  const { createUser } = await import("../src/store/users.js");
  const { upsertAccount } = await import("../src/store/accounts.js");
  const { createKey } = await import("../src/store/apikeys.js");

  createUser({ username: "traceadmin", password: "tracepass123", role: "admin" });
  upsertAccount({
    id: "trace-acc",
    cookies: [{ name: "sessionid", value: "trace-cookie" }],
    identity: { deviceId: "trace-dev", userAgent: "Mozilla/5.0" },
  });
  const { key } = createKey();

  const block = {
    block_type: 10000,
    block_id: "m1",
    is_finish: true,
    content: { text_block: { text: "轨迹测试" } },
  };
  const sseBody =
    `event: STREAM_CHUNK\ndata: ${JSON.stringify({
      patch_op: [{ patch_object: 1, patch_value: { content_block: [block] } }],
    })}\n\n` + 'event: SSE_REPLY_END\ndata: {"end_type":1}\n\n';
  t.mock.method(globalThis, "fetch", async () => new Response(sseBody, { headers: { "content-type": "text/event-stream" } }));

  const server = createServer();
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise((resolve) => {
    server.close(resolve);
    server.closeAllConnections();
  }));
  const base = `http://127.0.0.1:${server.address().port}`;

  const chatRes = await rawFetch(`${base}/v1/chat/completions`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${key}` },
    body: JSON.stringify({
      model: "doubao-fast",
      stream: true,
      messages: [{ role: "user", content: "完整正文不应进入轨迹" }],
      tools: [bashTool],
    }),
  });
  assert.equal(chatRes.status, 200);
  assert.match(await chatRes.text(), /轨迹测试/);

  const loginRes = await rawFetch(`${base}/api/auth/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ username: "traceadmin", password: "tracepass123" }),
  });
  assert.equal(loginRes.status, 200);
  const cookie = String(loginRes.headers.get("set-cookie") || "").split(";")[0];
  const tracesRes = await rawFetch(`${base}/api/admin/traces?limit=5`, { headers: { cookie } });
  assert.equal(tracesRes.status, 200);
  const { traces } = await tracesRes.json();
  assert.equal(traces.length, 1);
  const tr = traces[0];
  assert.equal(tr.protocol, "chat");
  assert.equal(tr.path, "/v1/chat/completions");
  assert.equal(tr.model, "doubao-fast");
  assert.equal(tr.stream, true);
  assert.equal(tr.toolsEnabled, true);
  assert.deepEqual(tr.toolNames, ["bash"]);
  assert.equal(tr.status, "ok");
  assert.equal(tr.finishReason, "stop");
  assert.equal(tr.textLength, 4);
  assert.ok(tr.durationMs >= 0);
  assert.equal(JSON.stringify(tr).includes("完整正文不应进入轨迹"), false, "轨迹不应保存用户正文");
});

test("第三方 person-* 模型默认普通对话模式，第一方模型保持工作模式", async () => {
  const { normalize } = await import("../src/protocols/core.js");
  const { buildCompletionBody } = await import("../src/upstream/completion.js");

  const norm = await normalize({
    model: "person-deepseek-v4-1-flash-261017",
    messages: [{ role: "user", content: "你好" }],
    reasoning: 7,
  });
  assert.equal(norm.agentMode, 2);
  assert.equal(norm.modeId, "1");
  assert.equal(norm.conversationMode, "1");
  assert.equal(norm.itemId, 0);
  assert.deepEqual(norm.modelExtraParams, {});
  assert.equal(norm.memoryProfileKey, undefined);
  assert.equal(norm.effort, 7, "仍保留思考档位，普通对话模式也接受 reasoning_effort");

  const body = buildCompletionBody({
    text: "你好",
    modelKey: norm.modelItemKey,
    reasoningEffort: norm.effort,
    itemId: norm.itemId,
    agentMode: norm.agentMode,
    modeId: norm.modeId,
    conversationMode: norm.conversationMode,
    modelExtraParams: norm.modelExtraParams,
    memoryProfileKey: norm.memoryProfileKey,
  });
  assert.equal(body.option.agent_mode, 2);
  assert.equal(body.option.need_deep_think, 0);
  assert.equal(body.option.aggregate_params.mode_id, "1");
  assert.equal(body.option.aggregate_params.conversation_mode, "1");
  assert.deepEqual(body.option.model_config.model_extra_params, {});
  assert.equal(body.option.model_config.memory_profile_key, undefined);
  assert.equal(body.option.model_config.model_item_key, "person-deepseek-v4-1-flash-261017");

  const auto = await normalize({ model: "9", messages: [{ role: "user", content: "你好" }] });
  assert.equal(auto.agentMode, 1, "非 person-* 模型不被覆盖");
});

test("思考档位细化：off 关闭不被夹取，高低档按模型合法档位对齐", async () => {
  const { normalize, clampEffort } = await import("../src/protocols/core.js");
  const { resolveReasoningEffort } = await import("../src/translate/request.js");
  const { buildCompletionBody } = await import("../src/upstream/completion.js");

  assert.equal(clampEffort(4, [3, 5, 6], 5), 3, "low(4) 在 Qwen 档位取较低档");
  assert.equal(clampEffort(7, [3, 5, 6], 5), 6);
  assert.equal(clampEffort(6, [3, 5, 7], 5), 5);

  for (const [level, expected] of [["minimal", 3], ["low", 4], ["medium", 5], ["high", 6], ["xhigh", 7], ["max", 7], ["off", 0]]) {
    const norm = await normalize({
      model: "person-deepseek-v4-1-flash-261017",
      messages: [{ role: "user", content: "hi" }],
      reasoning: resolveReasoningEffort({ reasoning_effort: level }) ?? undefined,
    });
    assert.equal(norm.effort, expected, `level ${level}`);
  }

  const off = await normalize({
    model: "person-deepseek-v4-1-flash-261017",
    messages: [{ role: "user", content: "hi" }],
    reasoning: resolveReasoningEffort({ reasoning_effort: "off" }) ?? undefined,
  });
  assert.equal(off.effort, 0, "off 不应被夹到 3");
  const body = buildCompletionBody({
    text: "hi",
    modelKey: off.modelItemKey,
    reasoningEffort: off.effort,
    itemId: off.itemId,
    agentMode: off.agentMode,
    modeId: off.modeId,
    conversationMode: off.conversationMode,
    modelExtraParams: off.modelExtraParams,
    memoryProfileKey: off.memoryProfileKey,
  });
  assert.equal(body.option.need_deep_think, 0);
  assert.equal(body.option.model_config.reasoning_effort, 0);
  assert.equal(body.option.aggregate_params.reasoning_effort, "0");

  const high = await normalize({
    model: "person-qwen4-max",
    messages: [{ role: "user", content: "hi" }],
    reasoning: resolveReasoningEffort({ reasoning_effort: "high" }) ?? undefined,
  });
  assert.equal(high.effort, 6);
  const lowQwen = await normalize({
    model: "person-qwen4-max",
    messages: [{ role: "user", content: "hi" }],
    reasoning: resolveReasoningEffort({ reasoning_effort: "low" }) ?? undefined,
  });
  assert.equal(lowQwen.effort, 3, "Qwen 无 4 档，low 应落到 3");
});

test("预检前缀判断：普通开头立即放行，疑似失败话术才继续缓存", () => {
  assert.equal(couldBeToolCallFailurePrefix("折"), false);
  assert.equal(couldBeToolCallFailurePrefix("折半查找是"), false);
  assert.equal(couldBeToolCallFailurePrefix("我推荐"), false);
  assert.equal(couldBeToolCallFailurePrefix("The answer is"), false);
  assert.equal(couldBeToolCallFailurePrefix("x".repeat(80)), false);
  assert.equal(couldBeToolCallFailurePrefix("我"), true);
  assert.equal(couldBeToolCallFailurePrefix("我这边"), true);
  assert.equal(couldBeToolCallFailurePrefix("我这边调"), true);
  assert.equal(couldBeToolCallFailurePrefix("抱歉，无法"), true);
  assert.equal(couldBeToolCallFailurePrefix("Tool calling is"), true);
});

test("流式预检：普通回复第一块立即放行，不再等待固定字符数", async () => {
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  async function* fakeRun() {
    yield { type: "text", text: "折半查找" };
    await gate;
    yield { type: "text", text: "是二分查找算法" };
    yield { type: "end", reason: "stop" };
  }
  const res = await handleChatCompletions(
    {
      model: "doubao-fast",
      stream: true,
      messages: [{ role: "user", content: "什么是折半查找" }],
      tools: [bashTool],
    },
    { _run: fakeRun },
  );
  const it = res.sse()[Symbol.asyncIterator]();
  const nextWithTimeout = () =>
    Promise.race([
      it.next(),
      new Promise((_, reject) => {
        const timer = setTimeout(() => reject(new Error("首段正文未及时流式下发")), 400);
        timer.unref?.();
      }),
    ]);

  let firstContent = null;
  while (!firstContent) {
    const step = await nextWithTimeout();
    if (step.done) break;
    if (String(step.value).includes('"content":"折半查找"')) firstContent = step.value;
  }
  assert.ok(firstContent, "普通正文应在流结束前下发，而不是攒到最后");
  release();
  for (;;) {
    const step = await it.next();
    if (step.done) break;
  }
});

test("流式兜底：失败话术跨分片到达仍能拦截并纠偏重试", async () => {
  let calls = 0;
  async function* fakeRun() {
    calls++;
    if (calls === 1) {
      yield { type: "text", text: "我这边" };
      yield { type: "text", text: "调用工具的接口临时出了点问题，" };
      yield { type: "text", text: "没法查目录。" };
      yield { type: "end", reason: "stop" };
    } else {
      yield {
        type: "text",
        text: '<tool_call>{"name":"bash","arguments":{"command":"ls"}}</tool_call>',
      };
      yield { type: "end", reason: "stop" };
    }
  }
  const res = await handleChatCompletions(
    {
      model: "doubao-fast",
      stream: true,
      messages: [{ role: "user", content: "看看目录" }],
      tools: [bashTool],
    },
    { _run: fakeRun },
  );
  let sse = "";
  for await (const chunk of res.sse()) sse += chunk;
  assert.equal(calls, 2);
  assert.equal(sse.includes("调用工具的接口临时出了点问题"), false);
  assert.match(sse, /tool_calls/);
});

test("非流式纠错：tool_call 非法 JSON 自动重试一次并输出标准 tool_calls", async () => {
  let calls = 0;
  const prompts = [];
  const patches = {};
  async function* fakeRun(args) {
    calls++;
    prompts.push(args.prompt);
    if (calls === 1) {
      yield {
        type: "text",
        text: '先看下：<tool_call>{"name":"bash","arguments":{"command":"ls -la"</tool_call>',
      };
      yield { type: "end", reason: "stop" };
    } else {
      yield { type: "text", text: '<tool_call>{"name":"bash","arguments":{"command":"ls -la","timeout":30}}</tool_call>' };
      yield { type: "end", reason: "stop" };
    }
  }
  const res = await handleChatCompletions(
    {
      model: "doubao-fast",
      stream: false,
      messages: [{ role: "user", content: "看看目录" }],
      tools: [bashTool],
    },
    {
      trace: {
        update(p) {
          Object.assign(patches, p);
        },
      },
      _run: fakeRun,
    },
  );
  assert.equal(calls, 2, "应只纠错重试一次");
  assert.match(prompts[1], /\[工具调用格式纠错\]/);
  assert.match(prompts[1], /\[工具调用格式纠错\][\s\S]*反斜杠双写/);
  assert.equal(res.body.choices[0].finish_reason, "tool_calls");
  assert.equal(res.body.choices[0].message.tool_calls[0].function.name, "bash");
  assert.deepEqual(JSON.parse(res.body.choices[0].message.tool_calls[0].function.arguments), {
    command: "ls -la",
    timeout: 30,
  });
  assert.equal(patches.toolNudgeRetry, true);
  assert.match(patches.toolNudgeReason, /^malformed_tool_call:invalid_json$/);
});

test("流式纠错：tool_call 非法 JSON 不泄漏原文，重试后还原 tool_calls", async () => {
  let calls = 0;
  const prompts = [];
  const patches = {};
  async function* fakeRun(args) {
    calls++;
    prompts.push(args.prompt);
    if (calls === 1) {
      yield { type: "text", text: "换 bash 原生命令：" };
      yield {
        type: "text",
        text: '<tool_call>{"name":"bash","arguments":{"command":"find . -exec stat {} | sort","timeout":30</tool_call>',
      };
      yield { type: "end", reason: "stop" };
    } else {
      yield {
        type: "text",
        text: '<tool_call>{"name":"bash","arguments":{"command":"find . -exec stat {} \\\\; | sort","timeout":30}}</tool_call>',
      };
      yield { type: "end", reason: "stop" };
    }
  }
  const res = await handleChatCompletions(
    {
      model: "doubao-fast",
      stream: true,
      messages: [{ role: "user", content: "列文件" }],
      tools: [bashTool],
    },
    {
      trace: {
        update(p) {
          Object.assign(patches, p);
        },
      },
      _run: fakeRun,
    },
  );
  let sse = "";
  for await (const chunk of res.sse()) sse += chunk;
  assert.equal(calls, 2);
  assert.match(prompts[1], /\[工具调用格式纠错\]/);
  assert.equal(sse.includes("</tool_call>"), false, "非法标签不应透传给客户端");
  const frames = sse
    .split("\n")
    .filter((l) => l.startsWith("data: ") && !l.includes("[DONE]"))
    .map((l) => JSON.parse(l.slice(6)));
  const toolDeltas = frames.flatMap((f) => f.choices?.[0]?.delta?.tool_calls || []);
  assert.equal(toolDeltas[0].function.name, "bash");
  assert.deepEqual(JSON.parse(toolDeltas[1].function.arguments), {
    command: "find . -exec stat {} \\; | sort",
    timeout: 30,
  });
  const finish = frames.find((f) => f.choices?.[0]?.finish_reason);
  assert.equal(finish.choices[0].finish_reason, "tool_calls");
  assert.equal(patches.toolNudgeReason, "malformed_tool_call:invalid_json");
});

test("纠错重试仍非法时不再重试，原样降级为正文", async () => {
  let calls = 0;
  async function* alwaysBad() {
    calls++;
    yield {
      type: "text",
      text: '<tool_call>{"name":"bash","arguments":{"command":"ls"</tool_call>',
    };
    yield { type: "end", reason: "stop" };
  }
  const res = await handleChatCompletions(
    {
      model: "doubao-fast",
      stream: false,
      messages: [{ role: "user", content: "看看目录" }],
      tools: [bashTool],
    },
    { _run: alwaysBad },
  );
  assert.equal(calls, 2, "最多重试一次");
  assert.equal(res.body.choices[0].finish_reason, "stop");
  assert.match(res.body.choices[0].message.content, /<tool_call>/);
});
