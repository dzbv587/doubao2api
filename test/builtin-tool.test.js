import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import assert from "node:assert/strict";
import { test } from "node:test";

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "dob-builtin-test-"));
process.env.DOB_DATA_DIR = tmpDir;
process.env.DOB_TOOL_NUDGE_RETRY = "1";

const { saveModelCache } = await import("../src/config.js");
const { BUILTIN_MODELS } = await import("../src/upstream/models.js");
saveModelCache(BUILTIN_MODELS);

const { consumeSSEEvents, extractBuiltinToolBlock } = await import("../src/upstream/completion.js");
const {
  buildToolsSystemPrompt,
  buildBuiltinToolCorrectionPrompt,
  buildToolCallExample,
  builtinToolBlockedMessage,
} = await import("../src/translate/tools.js");
const { handleChatCompletions } = await import("../src/protocols/openai-chat.js");
const { handleAnthropicMessages } = await import("../src/protocols/anthropic.js");
const { handleResponses } = await import("../src/protocols/openai-responses.js");

const bashToolChat = {
  type: "function",
  function: {
    name: "bash",
    description: "Run a shell command",
    parameters: { type: "object", properties: { command: { type: "string" } }, required: ["command"] },
  },
};

function makePatch(blocks, event = "STREAM_CHUNK") {
  return {
    event,
    data:
      event === "STREAM_MSG_NOTIFY"
        ? { content: { content_block: blocks } }
        : { patch_op: [{ patch_object: 1, patch_value: { content_block: blocks } }] },
  };
}

test("SSE 解析：识别内置工具块并去重，忽略耗时块", async () => {
  const blocks = [
    {
      block_type: 10019,
      block_id: "fo-1",
      content: { file_operation_block: { file_type: "shell", display_content: { operation: "ls -la" } } },
    },
    {
      block_type: 10024,
      block_id: "gt-1",
      content: { generic_tool_block: { tool_name: "TaskOutput", summary: "任务输出" } },
    },
    {
      block_type: 10068,
      block_id: "gui-1",
      content: { gui_tool_block: { tool_name: "Wait", header: { summary: "等待" } } },
    },
    {
      block_type: 10020,
      block_id: "fb-1",
      content: { file_block: { name: "index.html", path: "/home/user/Doubao/chats/1/index.html" } },
    },
    {
      block_type: 10051,
      block_id: "lb-1",
      content: { link_block: { url: "https://x.doubao.link/app/1", name: "demo" } },
    },
    { block_type: 10091, block_id: "el-1", content: { elapsed_block: { visible: false } } },
    { block_type: 10000, block_id: "t-1", content: { text_block: { text: "好了" } }, is_finish: true },
  ];
  async function* evs() {
    yield makePatch(blocks, "STREAM_MSG_NOTIFY");
    // 相同 block_id 的更新不应重复上报
    yield makePatch([{ ...blocks[0], content: { file_operation_block: { file_type: "shell" } } }]);
    yield { event: "SSE_REPLY_END", data: { end_type: 1 } };
  }
  const events = [];
  for await (const ev of consumeSSEEvents(evs())) events.push(ev);
  const builtins = events.filter((e) => e.type === "builtin_tool");
  assert.equal(builtins.length, 5);
  assert.deepEqual(
    builtins.map((b) => b.kind),
    ["file_operation", "generic_tool", "gui_tool", "file", "link"],
  );
  assert.equal(builtins[0].toolName, "shell");
  assert.equal(builtins[1].toolName, "TaskOutput");
  assert.equal(events.filter((e) => e.type === "text").map((e) => e.text).join(""), "好了");
});

test("extractBuiltinToolBlock: 只识别已知内置块", () => {
  assert.equal(extractBuiltinToolBlock({ block_type: 10000 }), null);
  assert.equal(extractBuiltinToolBlock({ block_type: 10091, content: { elapsed_block: {} } }), null);
  // 仅有摘要/进度字段的占位块不拦截（真实上游带 operation_type=1、scene=1）
  assert.equal(
    extractBuiltinToolBlock({
      block_type: 10019,
      block_id: "placeholder",
      content: {
        file_operation_block: {
          operation_type: 1,
          scene: 1,
          header: { summary: "继续处理任务中" },
        },
      },
    }),
    null,
  );
  // 占位块后续 patch 带上真实 file_type / display_content 后才算调用
  const real = extractBuiltinToolBlock({
    block_type: 10019,
    block_id: "placeholder",
    content: {
      file_operation_block: {
        operation_type: 1,
        scene: 1,
        file_type: "shell",
        file_content_type: "shell",
        display_content: { operation: "ls -la", result: "total 12", exit_code: 0 },
      },
    },
  });
  assert.equal(real.kind, "file_operation");
  assert.equal(real.toolName, "shell");
  assert.equal(real.detail, "ls -la");
  const fo = extractBuiltinToolBlock({
    block_type: 10019,
    block_id: "x",
    content: { file_operation_block: { file_type: "shell", display_content: { operation: "pwd" } } },
  });
  assert.equal(fo.kind, "file_operation");
  assert.equal(fo.toolName, "shell");
});

test("提示词：工具协议明确禁止豆包内置工具与沙盒路径", () => {
  const prompt = buildToolsSystemPrompt(
    [{ name: "bash", description: "Run a command", parameters: { type: "object", properties: {} } }],
    { mode: "auto" },
  );
  assert.match(prompt, /\[禁止调用内置工具\]/);
  assert.match(prompt, /没有任何豆包内置工具/);
  assert.match(prompt, /\/home\/user\/Doubao/);
  assert.match(prompt, /禁止在正文中声称已创建文件/);
  assert.match(prompt, /禁止使用原生 function calling/);
  assert.match(prompt, /客户端当前工作区/);
  assert.match(prompt, /内置浏览器/);
  assert.match(prompt, /沙盒预览/);
  assert.match(prompt, /"name":"bash"/);

  const corr = buildBuiltinToolCorrectionPrompt(prompt, {
    event: { kind: "file_operation", toolName: "shell", detail: "pwd" },
    allowedNames: ["bash"],
    example: '<tool_call>{"name":"bash","arguments":{"command":"ls -la"}}</tool_call>',
  });
  assert.match(corr, /\[内置工具拦截纠偏\]/);
  assert.match(corr, /文件\/Shell 操作「shell」/);
  assert.match(corr, /可用外部函数只有：bash/);
  assert.match(corr, /内置浏览器/);
  assert.match(corr, /客户端当前工作区/);
  assert.match(corr, /"command":"ls -la"/);
  assert.equal(corr.includes("{...}"), false, "不应出现会被模型照抄的省略号占位模板");
  assert.match(builtinToolBlockedMessage({ kind: "link", toolName: "demo" }), /BUILTIN|中止/);

  const example = buildToolCallExample([
    { name: "bash", parameters: { type: "object", properties: { command: { type: "string" } }, required: ["command"] } },
  ]);
  assert.equal(example, '<tool_call>{"name":"bash","arguments":{"command":"ls -la"}}</tool_call>');
});

test("OpenAI Chat 流式：调用内置工具块中止并按纠偏提示重试，随后输出标准 tool_calls", async () => {
  let calls = 0;
  const prompts = [];
  const patches = {};
  async function* fakeRun(args) {
    calls++;
    prompts.push(args.prompt);
    if (calls === 1) {
      yield { type: "builtin_tool", kind: "file_operation", toolName: "shell", detail: "ls" };
      yield { type: "end", reason: "stop", conversationId: "cid-old" };
    } else {
      yield { type: "text", text: '<tool_call>{"name":"bash","arguments":{"command":"ls"}}</tool_call>' };
      yield { type: "end", reason: "stop", conversationId: "cid-new" };
    }
  }
  const res = await handleChatCompletions(
    { model: "doubao-fast", stream: true, messages: [{ role: "user", content: "看看目录" }], tools: [bashToolChat] },
    {
      trace: { update(p) { Object.assign(patches, p); } },
      _run: fakeRun,
    },
  );
  let sse = "";
  for await (const chunk of res.sse()) sse += chunk;
  assert.equal(calls, 2, "内置工具只触发一次纠偏重试");
  assert.match(prompts[1], /\[内置工具拦截纠偏\]/);
  assert.match(prompts[1], /文件\/Shell 操作「shell」/);
  const frames = sse
    .split("\n")
    .filter((l) => l.startsWith("data: ") && !l.includes("[DONE]"))
    .map((l) => JSON.parse(l.slice(6)));
  const toolDeltas = frames.flatMap((f) => f.choices?.[0]?.delta?.tool_calls || []);
  assert.equal(toolDeltas[0].function.name, "bash");
  assert.deepEqual(JSON.parse(toolDeltas[1].function.arguments), { command: "ls" });
  const finish = frames.find((f) => f.choices?.[0]?.finish_reason);
  assert.equal(finish.choices[0].finish_reason, "tool_calls");
  assert.equal(patches.toolNudgeReason, "builtin_tool:file_operation:shell");
  assert.equal(sse.includes("BUILTIN_TOOL_BLOCKED"), false);
});

test("OpenAI Chat 流式：重试后仍调用内置工具时快速失败", async () => {
  let calls = 0;
  async function* alwaysBuiltin() {
    calls++;
    yield { type: "builtin_tool", kind: "gui_tool", toolName: "Wait", detail: "等待" };
    yield { type: "text", text: "不应该走到这里" };
    yield { type: "end", reason: "stop" };
  }
  const patches = {};
  const res = await handleChatCompletions(
    { model: "doubao-fast", stream: true, messages: [{ role: "user", content: "写个网页" }], tools: [bashToolChat] },
    { trace: { update(p) { Object.assign(patches, p); } }, _run: alwaysBuiltin },
  );
  let sse = "";
  for await (const chunk of res.sse()) sse += chunk;
  assert.equal(calls, 2);
  assert.match(sse, /"code":"BUILTIN_TOOL_BLOCKED"/);
  assert.match(sse, /豆包内置工具/);
  assert.equal(sse.includes("不应该走到这里"), false, "快速失败后不再等待沙盒输出");
  assert.match(sse, /\[DONE\]/);
  assert.equal(patches.error?.code, "BUILTIN_TOOL_BLOCKED");
});

test("OpenAI Chat 非流式：内置工具触发重试并输出标准 tool_calls", async () => {
  let calls = 0;
  async function* fakeRun(args) {
    calls++;
    if (calls === 1) {
      yield { type: "builtin_tool", kind: "file", toolName: "index.html", detail: "/home/user/Doubao/chats/1/index.html" };
      yield { type: "end", reason: "stop" };
    } else {
      assert.match(args.prompt, /\[内置工具拦截纠偏\]/);
      assert.match(args.prompt, /沙盒文件「index\.html」/);
      yield { type: "text", text: '<tool_call>{"name":"bash","arguments":{"command":"pwd"}}</tool_call>' };
      yield { type: "end", reason: "stop" };
    }
  }
  const res = await handleChatCompletions(
    { model: "doubao-fast", stream: false, messages: [{ role: "user", content: "写文件" }], tools: [bashToolChat] },
    { _run: fakeRun },
  );
  assert.equal(calls, 2);
  assert.equal(res.body.choices[0].finish_reason, "tool_calls");
  assert.equal(res.body.choices[0].message.tool_calls[0].function.name, "bash");
  assert.deepEqual(JSON.parse(res.body.choices[0].message.tool_calls[0].function.arguments), { command: "pwd" });
});

test("Anthropic 流式：内置工具拦截重试后输出 tool_use", async () => {
  let calls = 0;
  async function* fakeRun(args) {
    calls++;
    if (calls === 1) {
      yield { type: "builtin_tool", kind: "link", toolName: "demo", detail: "https://x.doubao.link/app/1" };
      yield { type: "end", reason: "stop" };
    } else {
      assert.match(args.prompt, /\[内置工具拦截纠偏\]/);
      yield { type: "text", text: '<tool_call>{"name":"bash","arguments":{"command":"ls"}}</tool_call>' };
      yield { type: "end", reason: "stop" };
    }
  }
  const res = await handleAnthropicMessages(
    {
      model: "doubao-fast",
      stream: true,
      max_tokens: 1024,
      messages: [{ role: "user", content: "跑一下" }],
      tools: [{ name: "bash", description: "Run", input_schema: { type: "object", properties: {} } }],
    },
    { _run: fakeRun },
  );
  let sse = "";
  for await (const chunk of res.sse()) sse += chunk;
  assert.equal(calls, 2);
  assert.match(sse, /"type":"tool_use"/);
  assert.match(sse, /"stop_reason":"tool_use"/);
});

test("Responses 非流式：内置工具重试后输出 function_call，二次仍调用则快速失败", async () => {
  let calls = 0;
  async function* retryRun() {
    calls++;
    if (calls === 1) {
      yield { type: "builtin_tool", kind: "generic_tool", toolName: "TaskOutput" };
      yield { type: "end", reason: "stop" };
    } else {
      yield { type: "text", text: '<tool_call>{"name":"bash","arguments":{"command":"ls"}}</tool_call>' };
      yield { type: "end", reason: "stop" };
    }
  }
  const res = await handleResponses(
    {
      model: "doubao-fast",
      stream: false,
      input: "列目录",
      tools: [{ type: "function", name: "bash", description: "Run", parameters: { type: "object", properties: {} } }],
    },
    { _run: retryRun },
  );
  assert.equal(calls, 2);
  const fc = res.body.output.find((o) => o.type === "function_call");
  assert.equal(fc.name, "bash");
  assert.deepEqual(JSON.parse(fc.arguments), { command: "ls" });

  let badCalls = 0;
  async function* alwaysBuiltin() {
    badCalls++;
    yield { type: "builtin_tool", kind: "gui_tool", toolName: "Wait" };
    yield { type: "end", reason: "stop" };
  }
  const bad = await handleResponses(
    {
      model: "doubao-fast",
      stream: false,
      input: "写网页",
      tools: [{ type: "function", name: "bash", description: "Run", parameters: { type: "object", properties: {} } }],
    },
    { _run: alwaysBuiltin },
  );
  assert.equal(badCalls, 2);
  assert.equal(bad.error.status, 502);
  assert.equal(bad.error.body.error.code, "builtin_tool_blocked");
});
