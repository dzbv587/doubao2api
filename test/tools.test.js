import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import assert from "node:assert/strict";
import { once } from "node:events";
import { after, test } from "node:test";

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "dob-tools-test-"));
process.env.DOB_DATA_DIR = dataDir;
process.env.DOB_MIN_REQUEST_INTERVAL_MS = "0";

const { saveModelCache } = await import("../src/config.js");
const { BUILTIN_MODELS } = await import("../src/upstream/models.js");
const { upsertAccount } = await import("../src/store/accounts.js");
const { createKey } = await import("../src/store/apikeys.js");
const { createServer } = await import("../src/server.js");
const {
  normalizeTools,
  normalizeToolChoice,
  buildToolsSystemPrompt,
  createToolStreamParser,
  parseToolCallsFromText,
} = await import("../src/translate/tools.js");
const { messagesToPrompt } = await import("../src/translate/request.js");
const { anthropicToMessages, responsesToMessages } = await import("../src/protocols/core.js");
const { handleChatCompletions } = await import("../src/protocols/openai-chat.js");
const { handleAnthropicMessages } = await import("../src/protocols/anthropic.js");
const { handleResponses } = await import("../src/protocols/openai-responses.js");

saveModelCache(BUILTIN_MODELS);
upsertAccount({
  cookies: [{ name: "sessionid", value: "tok-tools-test" }],
  identity: { deviceId: "dev-1", webId: "web-1", webTabId: "tab-1", userAgent: "test" },
});
const { key } = createKey({ name: "tools-http-test" });

after(() => fs.rmSync(dataDir, { recursive: true, force: true }));

const weatherToolOpenAI = [
  {
    type: "function",
    function: {
      name: "get_weather",
      description: "查询天气",
      parameters: { type: "object", properties: { city: { type: "string" } }, required: ["city"] },
    },
  },
];

const weatherToolAnthropic = [
  {
    name: "get_weather",
    description: "查询天气",
    input_schema: { type: "object", properties: { city: { type: "string" } }, required: ["city"] },
  },
];

const weatherToolResponses = [
  {
    type: "function",
    name: "get_weather",
    description: "查询天气",
    parameters: { type: "object", properties: { city: { type: "string" } }, required: ["city"] },
  },
];

// ============================================================
// 1. 归一化与 Prompt 构造
// ============================================================

test("normalizeTools 与 normalizeToolChoice: 兼容三套协议格式", () => {
  assert.equal(normalizeTools(weatherToolOpenAI)[0].name, "get_weather");
  assert.equal(normalizeTools(weatherToolAnthropic)[0].name, "get_weather");
  assert.equal(normalizeTools(weatherToolResponses)[0].name, "get_weather");
  assert.equal(normalizeTools(null, [{ name: "legacy_fn", parameters: {} }])[0].name, "legacy_fn");

  assert.deepEqual(normalizeToolChoice("none"), { mode: "none" });
  assert.deepEqual(normalizeToolChoice("required"), { mode: "required" });
  assert.deepEqual(normalizeToolChoice({ type: "any" }), { mode: "required" });
  assert.deepEqual(normalizeToolChoice({ type: "function", function: { name: "get_weather" } }), {
    mode: "specific",
    name: "get_weather",
  });
  assert.deepEqual(normalizeToolChoice({ type: "tool", name: "get_weather" }), {
    mode: "specific",
    name: "get_weather",
  });

  const prompt = buildToolsSystemPrompt(normalizeTools(weatherToolOpenAI), { mode: "specific", name: "get_weather" });
  assert.match(prompt, /<tool_call>/);
  assert.match(prompt, /get_weather/);
  assert.match(prompt, /必须调用外部工具 "get_weather"/);
});

// ============================================================
// 2. 流式与非流式工具调用解析
// ============================================================

test("createToolStreamParser: 跨 chunk 切分标签不泄漏前缀，支持并行调用与容错回退", () => {
  const parser = createToolStreamParser({ allowedNames: ["get_weather", "get_time"], idPrefix: "call" });
  const chunks = [
    "先查一下",
    "<to",
    'ol_call>{"name":"get_weather","arguments":{"city":"上海"}}</tool_',
    "call>",
    '<tool_call>```json\n{"name":"get_time","arguments":{"tz":"Asia/Shanghai"}}\n```</tool_call>',
    '<tool_call>{"name":"unknown_fn","arguments":{}}</tool_call>',
    "完成",
  ];

  const out = [];
  for (const c of chunks) out.push(...parser.feed(c));
  out.push(...parser.flush());

  const texts = out.filter((e) => e.type === "text").map((e) => e.text).join("");
  const calls = out.filter((e) => e.type === "tool_call").map((e) => e.call);
  const malformed = out.filter((e) => e.type === "malformed_tool_call");

  assert.equal(calls.length, 2);
  assert.equal(calls[0].name, "get_weather");
  assert.deepEqual(calls[0].arguments, { city: "上海" });
  assert.match(calls[0].id, /^call_/);
  assert.equal(calls[1].name, "get_time");
  assert.deepEqual(calls[1].arguments, { tz: "Asia/Shanghai" });
  // 未声明的 unknown_fn 发出 malformed 事件，由协议层决定纠错重试或回退正文
  assert.equal(malformed.length, 1);
  assert.equal(malformed[0].reason, "unknown_tool");
  assert.match(malformed[0].raw, /unknown_fn/);
  assert.equal(texts, "先查一下完成");
});

test("parseToolCallsFromText: 漏写闭合标签也能在 flush 时恢复", () => {
  const res = parseToolCallsFromText('<tool_call>{"name":"get_weather","arguments":{"city":"北京"}}', {
    allowedNames: ["get_weather"],
    idPrefix: "toolu",
  });
  assert.equal(res.text, "");
  assert.equal(res.toolCalls.length, 1);
  assert.equal(res.toolCalls[0].name, "get_weather");
  assert.match(res.toolCalls[0].id, /^toolu_/);
});

test("parseToolCallsFromText: 容忍尾部多余花括号与字符串内花括号", () => {
  // 模型多发了一个闭合花括号（实际 12-22 遇到的坏输出）
  const bad =
    "要做这个分析，我先拿到当前目录递归文件 + 修改时间清单。\n\n" +
    '<tool_call>{"name":"bash","arguments":{"command":"find . -type f -printf \'%TY-%Tm-%Td %TH:%TM:%TS %p\\n\' | sort -r","timeout":30}}}</tool_call>';
  const res = parseToolCallsFromText(bad, { allowedNames: ["bash", "read"] });
  assert.equal(res.toolCalls.length, 1);
  assert.equal(res.toolCalls[0].name, "bash");
  assert.match(res.toolCalls[0].arguments.command, /^find \. -type f/);
  assert.equal(res.toolCalls[0].arguments.timeout, 30);
  assert.equal(res.text, "要做这个分析，我先拿到当前目录递归文件 + 修改时间清单。");

  // 字符串参数里的花括号不影响括号配对，尾部多余字符也容忍
  const withBraces =
    '<tool_call>{"name":"bash","arguments":{"command":"awk \'{print $1}\' file","timeout":10}}}</tool_call>';
  const res2 = parseToolCallsFromText(withBraces, { allowedNames: ["bash"] });
  assert.equal(res2.toolCalls.length, 1);
  assert.equal(res2.toolCalls[0].arguments.command, "awk '{print $1}' file");

  // 真正非法的 JSON 仍回退为正文，不吞字
  const invalid = '<tool_call>not json at all</tool_call>';
  const res3 = parseToolCallsFromText(invalid, { allowedNames: ["bash"] });
  assert.equal(res3.toolCalls.length, 0);
  assert.equal(res3.text, invalid);
});

test("parseToolCallsFromText: 容忍字符串里非法反斜杠转义（如 shell 的 \\;）与裸换行", () => {
  // 模型把 shell 写法原样塞进 JSON 字符串（12-22 实际坏输出：\; 是非法 JSON 转义）
  const bad =
    "换 bash 原生命令，递归列出所有文件并按修改时间倒序： " +
    "<tool_call>{\"name\":\"bash\",\"arguments\":{\"command\":\"find . -type f -exec stat --printf '%y %n\\\\n' {} \\; | sort -k1,1r\",\"timeout\":30}}</tool_call>";
  const res = parseToolCallsFromText(bad, { allowedNames: ["bash"] });
  assert.equal(res.toolCalls.length, 1);
  assert.equal(res.toolCalls[0].name, "bash");
  assert.equal(
    res.toolCalls[0].arguments.command,
    "find . -type f -exec stat --printf '%y %n\\n' {} \\; | sort -k1,1r"
  );
  assert.equal(res.toolCalls[0].arguments.timeout, 30);
  assert.match(res.text, /^换 bash 原生命令/);

  // 字符串里出现裸换行同样能恢复
  const multiline =
    '<tool_call>{"name":"bash","arguments":{"command":"echo a\necho b"}}</tool_call>';
  const res2 = parseToolCallsFromText(multiline, { allowedNames: ["bash"] });
  assert.equal(res2.toolCalls.length, 1);
  assert.equal(res2.toolCalls[0].arguments.command, "echo a\necho b");
});

// ============================================================
// 3. 三协议历史工具消息拍平
// ============================================================

test("历史工具调用与返回拍平: OpenAI / Anthropic / Responses", () => {
  // OpenAI Chat
  const p1 = messagesToPrompt([
    { role: "user", content: "查天气" },
    {
      role: "assistant",
      content: null,
      tool_calls: [{ id: "call_1", type: "function", function: { name: "get_weather", arguments: '{"city":"杭州"}' } }],
    },
    { role: "tool", tool_call_id: "call_1", name: "get_weather", content: '{"temp":22}' },
  ]);
  assert.match(p1, /<tool_call>\{"name":"get_weather","arguments":\{"city":"杭州"\}\}<\/tool_call>/);
  assert.match(p1, /\[工具返回 get_weather \(call_1\)\]\n\{"temp":22\}/);

  // Anthropic
  const aMsgs = anthropicToMessages({
    messages: [
      { role: "user", content: "查天气" },
      { role: "assistant", content: [{ type: "tool_use", id: "toolu_1", name: "get_weather", input: { city: "杭州" } }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_1", content: "晴 22度" }] },
    ],
  });
  assert.equal(aMsgs[2].role, "tool");
  assert.equal(aMsgs[2].tool_call_id, "toolu_1");
  assert.match(messagesToPrompt(aMsgs), /\[工具返回 \(toolu_1\)\]\n晴 22度/);

  // OpenAI Responses
  const rMsgs = responsesToMessages({
    input: [
      { role: "user", content: "查天气" },
      { type: "function_call", call_id: "call_r1", name: "get_weather", arguments: '{"city":"杭州"}' },
      { type: "function_call_output", call_id: "call_r1", output: "晴 22度" },
    ],
  });
  assert.equal(rMsgs[1].role, "assistant");
  assert.equal(rMsgs[2].role, "tool");
  assert.match(messagesToPrompt(rMsgs), /\[工具返回 \(call_r1\)\]\n晴 22度/);
});

// ============================================================
// 4. 三协议处理器单测（流式 + 非流式）
// ============================================================

test("handleChatCompletions: tools 非流式与流式输出标准 tool_calls 及 finish_reason", async () => {
  async function* fakeRun() {
    yield { type: "text", text: "<tool" };
    yield { type: "text", text: '_call>{"name":"get_weather","arguments":{"city":"南京"}}</tool_call>' };
    yield { type: "end", reason: "stop" };
  }

  // 非流式
  const nonStream = await handleChatCompletions(
    {
      model: "doubao-fast",
      messages: [{ role: "user", content: "南京天气" }],
      tools: weatherToolOpenAI,
    },
    { _run: fakeRun },
  );
  assert.equal(nonStream.error, undefined);
  assert.equal(nonStream.body.choices[0].finish_reason, "tool_calls");
  assert.equal(nonStream.body.choices[0].message.content, null);
  assert.equal(nonStream.body.choices[0].message.tool_calls[0].function.name, "get_weather");
  assert.deepEqual(JSON.parse(nonStream.body.choices[0].message.tool_calls[0].function.arguments), { city: "南京" });

  // 流式 + include_usage
  const streamed = await handleChatCompletions(
    {
      model: "doubao-fast",
      messages: [{ role: "user", content: "南京天气" }],
      tools: weatherToolOpenAI,
      stream: true,
      stream_options: { include_usage: true },
    },
    { _run: fakeRun },
  );
  const frames = [];
  for await (const chunk of streamed.sse()) {
    const line = chunk.trim();
    if (line.startsWith("data: ") && line !== "data: [DONE]") frames.push(JSON.parse(line.slice(6)));
  }
  const tcDeltas = frames.flatMap((f) => f.choices?.[0]?.delta?.tool_calls || []);
  assert.equal(tcDeltas.length, 2);
  assert.equal(tcDeltas[0].function.name, "get_weather");
  assert.deepEqual(JSON.parse(tcDeltas[1].function.arguments), { city: "南京" });
  const finishFrame = frames.find((f) => f.choices?.[0]?.finish_reason);
  assert.equal(finishFrame.choices[0].finish_reason, "tool_calls");
  const usageFrame = frames.find((f) => f.usage);
  assert.ok(usageFrame.usage.completion_tokens > 0);
});

test("handleAnthropicMessages: tools 非流式与流式输出 tool_use 与 stop_reason=tool_use", async () => {
  async function* fakeRun() {
    yield { type: "text", text: "好的，我来查一下。\n" };
    yield { type: "text", text: '<tool_call>{"name":"get_weather","arguments":{"city":"成都"}}</tool_call>' };
    yield { type: "end", reason: "stop" };
  }

  const nonStream = await handleAnthropicMessages(
    {
      model: "doubao-fast",
      messages: [{ role: "user", content: "成都天气" }],
      tools: weatherToolAnthropic,
    },
    { _run: fakeRun },
  );
  assert.equal(nonStream.body.stop_reason, "tool_use");
  assert.equal(nonStream.body.content[0].type, "text");
  assert.equal(nonStream.body.content[1].type, "tool_use");
  assert.equal(nonStream.body.content[1].name, "get_weather");
  assert.deepEqual(nonStream.body.content[1].input, { city: "成都" });

  const streamed = await handleAnthropicMessages(
    {
      model: "doubao-fast",
      messages: [{ role: "user", content: "成都天气" }],
      tools: weatherToolAnthropic,
      stream: true,
    },
    { _run: fakeRun },
  );
  let sseText = "";
  for await (const c of streamed.sse()) sseText += c;
  assert.match(sseText, /"type":"tool_use"/);
  assert.match(sseText, /"type":"input_json_delta"/);
  assert.match(sseText, /"stop_reason":"tool_use"/);
});

test("handleResponses: tools 非流式与流式输出 function_call 输出项", async () => {
  async function* fakeRun() {
    yield { type: "text", text: '<tool_call>{"name":"get_weather","arguments":{"city":"武汉"}}</tool_call>' };
    yield { type: "end", reason: "stop" };
  }

  const nonStream = await handleResponses(
    {
      model: "doubao-fast",
      input: "武汉天气",
      tools: weatherToolResponses,
    },
    { _run: fakeRun },
  );
  assert.equal(nonStream.body.output.length, 1);
  assert.equal(nonStream.body.output[0].type, "function_call");
  assert.equal(nonStream.body.output[0].name, "get_weather");
  assert.deepEqual(JSON.parse(nonStream.body.output[0].arguments), { city: "武汉" });

  const streamed = await handleResponses(
    {
      model: "doubao-fast",
      input: "武汉天气",
      tools: weatherToolResponses,
      stream: true,
    },
    { _run: fakeRun },
  );
  let sseText = "";
  for await (const c of streamed.sse()) sseText += c;
  assert.match(sseText, /event: response\.function_call_arguments\.delta/);
  assert.match(sseText, /event: response\.function_call_arguments\.done/);
  assert.match(sseText, /"type":"function_call"/);
});

// ============================================================
// 5. 离线 HTTP 端到端回归
// ============================================================

test("HTTP 端到端: 三套协议均可接收 tools 并返回标准工具调用响应", { timeout: 5000 }, async (t) => {
  const server = createServer();
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise((r) => { server.close(r); server.closeAllConnections(); }));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const rawFetch = globalThis.fetch;

  const toolText = '<tool_call>{"name":"get_weather","arguments":{"city":"西安"}}</tool_call>';
  const sseBody =
    `event: STREAM_MSG_NOTIFY\ndata: ${JSON.stringify({ content_block: [{ block_type: 10000, is_finish: true, content: { text_block: { text: toolText } } }] })}\n\n` +
    'event: SSE_REPLY_END\ndata: {"end_type":1}\n\n';
  t.mock.method(globalThis, "fetch", async () => new Response(sseBody, { headers: { "content-type": "text/event-stream" } }));

  const reqHeaders = { "Content-Type": "application/json", Authorization: `Bearer ${key}`, "x-api-key": key };

  // 1) OpenAI Chat
  const r1 = await rawFetch(`${baseUrl}/v1/chat/completions`, {
    method: "POST",
    headers: reqHeaders,
    body: JSON.stringify({ model: "doubao-fast", messages: [{ role: "user", content: "西安天气" }], tools: weatherToolOpenAI }),
  });
  const j1 = await r1.json();
  assert.equal(r1.status, 200);
  assert.equal(j1.choices[0].finish_reason, "tool_calls");
  assert.equal(j1.choices[0].message.tool_calls[0].function.name, "get_weather");

  // 2) Anthropic Messages
  const r2 = await rawFetch(`${baseUrl}/v1/messages`, {
    method: "POST",
    headers: reqHeaders,
    body: JSON.stringify({ model: "doubao-fast", max_tokens: 256, messages: [{ role: "user", content: "西安天气" }], tools: weatherToolAnthropic }),
  });
  const j2 = await r2.json();
  assert.equal(r2.status, 200);
  assert.equal(j2.stop_reason, "tool_use");
  assert.equal(j2.content[0].type, "tool_use");
  assert.equal(j2.content[0].name, "get_weather");

  // 3) OpenAI Responses
  const r3 = await rawFetch(`${baseUrl}/v1/responses`, {
    method: "POST",
    headers: reqHeaders,
    body: JSON.stringify({ model: "doubao-fast", input: "西安天气", tools: weatherToolResponses }),
  });
  const j3 = await r3.json();
  assert.equal(r3.status, 200);
  assert.equal(j3.output[0].type, "function_call");
  assert.equal(j3.output[0].name, "get_weather");
});

// ============================================================
// 6. 提示词强约束 + 非法 tool_call 自动纠错重试
// ============================================================

test("buildToolsSystemPrompt: 明确 JSON 转义规则并给出正反例", () => {
  const prompt = buildToolsSystemPrompt(weatherToolAnthropic.map((t) => ({ name: t.name, description: t.description, parameters: t.input_schema })), {
    mode: "auto",
  });
  assert.match(prompt, /严格 JSON 转义/);
  assert.match(prompt, /反斜杠必须双写/);
  assert.match(prompt, /正确示例/);
  assert.match(prompt, /错误示例/);
  // 正确示例按声明的真实工具名/参数生成；错误示例保留单反斜杠 \; 与多余的 }
  assert.ok(prompt.includes('"name":"get_weather"'), "正确示例应使用声明的真实工具名");
  assert.ok(prompt.includes("ls \\;"), "错误示例应展示非法转义");
  assert.ok(prompt.includes("}}}</tool_call>"), "错误示例应展示多写的闭合花括号");

  // 模型把工具名大小写写错时，唯一匹配应映射到声明名称
  const r = parseToolCallsFromText('<tool_call>{"name":"get_weather","arguments":{"city":"x"}}</tool_call>', {
    allowedNames: ["get_weather", "Get_Time"],
  });
  assert.equal(r.toolCalls.length, 1);
  const r2 = parseToolCallsFromText('<tool_call>{"name":"get_time","arguments":{}}</tool_call>', {
    allowedNames: ["get_weather", "Get_Time"],
  });
  assert.equal(r2.toolCalls.length, 1);
  assert.equal(r2.toolCalls[0].name, "Get_Time");
});

test("parseToolCallsFromText: 非法标签返回 malformedToolCalls 且不吞正文", () => {
  const r = parseToolCallsFromText(
    '先看下：<tool_call>{"name":"bash","arguments":{"command":"ls"</tool_call>',
    { allowedNames: ["bash"] },
  );
  assert.equal(r.toolCalls.length, 0);
  assert.equal(r.malformedToolCalls.length, 1);
  assert.equal(r.malformedToolCalls[0].reason, "invalid_json");
  assert.match(r.text, /^先看下：<tool_call>/);

  const unknown = parseToolCallsFromText('<tool_call>{"name":"rm_rf","arguments":{}}</tool_call>', {
    allowedNames: ["bash"],
  });
  assert.equal(unknown.malformedToolCalls[0].reason, "unknown_tool");

  const missing = parseToolCallsFromText('<tool_call>{"arguments":{}}</tool_call>', {
    allowedNames: ["bash"],
  });
  assert.equal(missing.malformedToolCalls[0].reason, "missing_name");
});

test("handleAnthropicMessages: tool_call 非法时纠错重试一次（非流式 + 流式）", async () => {
  const bad = '<tool_call>{"name":"get_weather","arguments":{"city":"成都"}}</tool_call>';
  let calls = 0;
  const prompts = [];
  async function* fakeRun(args) {
    calls++;
    prompts.push(args.prompt);
    if (calls % 2 === 1) {
      yield { type: "text", text: "先查一下：" };
      yield { type: "text", text: '<tool_call>{"name":"get_weather","arguments":{"city":"成都"</tool_call>' };
      yield { type: "end", reason: "stop" };
    } else {
      yield { type: "text", text: bad };
      yield { type: "end", reason: "stop" };
    }
  }

  const nonStream = await handleAnthropicMessages(
    {
      model: "doubao-fast",
      messages: [{ role: "user", content: "成都天气" }],
      tools: weatherToolAnthropic,
    },
    { _run: fakeRun },
  );
  assert.equal(calls, 2, "应只纠错重试一次");
  assert.match(prompts[1], /\[工具调用格式纠错\]/);
  assert.equal(nonStream.body.stop_reason, "tool_use");
  const toolBlock = nonStream.body.content.find((b) => b.type === "tool_use");
  assert.ok(toolBlock, "应包含 tool_use 内容块");
  assert.equal(toolBlock.name, "get_weather");
  assert.deepEqual(toolBlock.input, { city: "成都" });

  calls = 0;
  const streamed = await handleAnthropicMessages(
    {
      model: "doubao-fast",
      messages: [{ role: "user", content: "成都天气" }],
      tools: weatherToolAnthropic,
      stream: true,
    },
    { _run: fakeRun },
  );
  let sseText = "";
  for await (const c of streamed.sse()) sseText += c;
  assert.equal(calls, 2);
  assert.match(sseText, /"type":"tool_use"/);
  assert.match(sseText, /"stop_reason":"tool_use"/);
  assert.equal((sseText.match(/"type":"tool_use"/g) || []).length, 1, "非法标签不应透传，只保留重试后的 tool_use");
});

test("handleResponses: tool_call 非法时纠错重试一次（非流式 + 流式）", async () => {
  const good = '<tool_call>{"name":"get_weather","arguments":{"city":"武汉"}}</tool_call>';
  let calls = 0;
  const prompts = [];
  async function* fakeRun(args) {
    calls++;
    prompts.push(args.prompt);
    if (calls % 2 === 1) {
      yield { type: "text", text: '<tool_call>{"name":"get_weather","arguments":{"city":"武汉"}</tool_call>' };
      yield { type: "end", reason: "stop" };
    } else {
      yield { type: "text", text: good };
      yield { type: "end", reason: "stop" };
    }
  }

  const nonStream = await handleResponses(
    {
      model: "doubao-fast",
      input: "武汉天气",
      tools: weatherToolResponses,
    },
    { _run: fakeRun },
  );
  assert.equal(calls, 2);
  assert.match(prompts[1], /\[工具调用格式纠错\]/);
  assert.equal(nonStream.body.output[0].type, "function_call");
  assert.equal(nonStream.body.output[0].name, "get_weather");
  assert.deepEqual(JSON.parse(nonStream.body.output[0].arguments), { city: "武汉" });

  calls = 0;
  const streamed = await handleResponses(
    {
      model: "doubao-fast",
      input: "武汉天气",
      tools: weatherToolResponses,
      stream: true,
    },
    { _run: fakeRun },
  );
  let sseText = "";
  for await (const c of streamed.sse()) sseText += c;
  assert.equal(calls, 2);
  assert.match(sseText, /event: response\.function_call_arguments\.done/);
  assert.match(sseText, /"type":"function_call"/);
});
