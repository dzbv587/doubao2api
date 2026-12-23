import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import assert from "node:assert/strict";
import { after, test } from "node:test";

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "dob-tool-hardening-test-"));
process.env.DOB_DATA_DIR = dataDir;
process.env.DOB_MIN_REQUEST_INTERVAL_MS = "0";

const { saveModelCache } = await import("../src/config.js");
const { BUILTIN_MODELS } = await import("../src/upstream/models.js");
const {
  buildToolsSystemPrompt,
  buildToolListWithBudget,
  validateToolArguments,
  buildToolCallCorrectionPrompt,
  createToolStreamParser,
  parseToolCallsFromText,
} = await import("../src/translate/tools.js");
const { handleChatCompletions } = await import("../src/protocols/openai-chat.js");

saveModelCache(BUILTIN_MODELS);
after(() => fs.rmSync(dataDir, { recursive: true, force: true }));

const weatherTool = {
  type: "function",
  function: {
    name: "get_weather",
    description: "查询天气",
    parameters: {
      type: "object",
      properties: {
        city: { type: "string", description: "城市名称" },
        days: { type: "integer", description: "预报天数" },
        flags: { type: "array", items: { type: "string" } },
        meta: { anyOf: [{ type: "string" }, { type: "object" }] },
      },
      required: ["city"],
    },
  },
};
const schemas = { get_weather: weatherTool.function.parameters };

test("validateToolArguments: 缺少必填 / 类型不匹配 / 无歧义转换 / 复杂 schema 放行", () => {
  assert.equal(validateToolArguments({}, schemas.get_weather).ok, false);
  assert.match(validateToolArguments({}, schemas.get_weather).detail, /缺少必填参数：city/);

  const wrongType = validateToolArguments({ city: ["北京"] }, schemas.get_weather);
  assert.equal(wrongType.ok, false);
  assert.match(wrongType.detail, /参数 "city" 应为 string，实际为 array/);

  // 数字字符串 → 整数；额外字段与 anyOf 字段不误伤
  const coerced = validateToolArguments({ city: "北京", days: "3", extra: true, meta: { a: 1 } }, schemas.get_weather);
  assert.equal(coerced.ok, true);
  assert.equal(coerced.arguments.days, 3);
  assert.equal(coerced.arguments.extra, true);
  assert.deepEqual(coerced.arguments.meta, { a: 1 });

  // JSON 字符串 → 数组
  const arrayStr = validateToolArguments({ city: "北京", flags: '["a","b"]' }, schemas.get_weather);
  assert.equal(arrayStr.ok, true);
  assert.deepEqual(arrayStr.arguments.flags, ["a", "b"]);

  // integer 不接受的浮点数字符串仍报错
  const floatStr = validateToolArguments({ city: "北京", days: "1.5" }, schemas.get_weather);
  assert.equal(floatStr.ok, false);
  assert.match(floatStr.detail, /应为 integer/);
});

test("createToolStreamParser: invalid_arguments 发出 malformed 且带 detail；合法参数被转换", () => {
  const parser = createToolStreamParser({ allowedNames: ["get_weather"], toolSchemas: schemas });
  const out = parser.feed(
    '<tool_call>{"name":"get_weather","arguments":{}}</tool_call>' +
      '<tool_call>{"name":"get_weather","arguments":{"city":"上海","days":"2"}}</tool_call>',
  );
  const malformed = out.filter((e) => e.type === "malformed_tool_call");
  const calls = out.filter((e) => e.type === "tool_call");
  assert.equal(malformed.length, 1);
  assert.equal(malformed[0].reason, "invalid_arguments");
  assert.match(malformed[0].detail, /缺少必填参数：city/);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].call.arguments.days, 2);
});

test("createToolStreamParser: 同一轮内重复调用按 name+规范化参数去重", () => {
  const parser = createToolStreamParser({ allowedNames: ["get_weather"] });
  const out = parser.feed(
    '<tool_call>{"name":"get_weather","arguments":{"city":"上海","days":2}}</tool_call>' +
      '<tool_call>{"name":"get_weather","arguments":{"days":2,"city":"上海"}}</tool_call>' +
      '<tool_call>{"name":"get_weather","arguments":{"city":"北京"}}</tool_call>',
  );
  const calls = out.filter((e) => e.type === "tool_call");
  assert.equal(calls.length, 2);
  assert.equal(calls[0].call.arguments.city, "上海");
  assert.equal(calls[1].call.arguments.city, "北京");
  assert.equal(parser.getStats().deduped, 1);

  // 关闭去重时保留重复调用
  const keep = parseToolCallsFromText(
    '<tool_call>{"name":"get_weather","arguments":{"city":"上海"}}</tool_call>' +
      '<tool_call>{"name":"get_weather","arguments":{"city":"上海"}}</tool_call>',
    { allowedNames: ["get_weather"], dedupe: false },
  );
  assert.equal(keep.toolCalls.length, 2);
  assert.equal(keep.dedupedToolCalls, 0);

  const deduped = parseToolCallsFromText(
    '<tool_call>{"name":"get_weather","arguments":{"city":"上海"}}</tool_call>' +
      '<tool_call>{"name":"get_weather","arguments":{"city":"上海"}}</tool_call>',
    { allowedNames: ["get_weather"] },
  );
  assert.equal(deduped.toolCalls.length, 1);
  assert.equal(deduped.dedupedToolCalls, 1);
});

test("buildToolCallCorrectionPrompt: 携带 invalid_arguments 明细", () => {
  const prompt = buildToolCallCorrectionPrompt("BASE", {
    reason: "invalid_arguments|参数 \"city\" 应为 string，实际为 array",
    allowedNames: ["get_weather"],
    example: '<tool_call>{"name":"get_weather","arguments":{"city":"上海"}}</tool_call>',
  });
  assert.match(prompt, /参数不符合工具声明的参数格式/);
  assert.match(prompt, /参数 "city" 应为 string，实际为 array/);
  assert.match(prompt, /get_weather/);
});

test("buildToolListWithBudget: 四级降级且永不丢工具", () => {
  const tools = [
    {
      name: "read_file",
      description: "读取指定路径的文件内容。" + "很长的说明".repeat(80),
      parameters: {
        type: "object",
        title: "ReadFileArgs",
        properties: {
          path: { type: "string", title: "Path", description: "文件路径".repeat(30) },
          encoding: { type: "string", default: "utf8", description: "编码" },
        },
        required: ["path"],
      },
    },
    { name: "list_dir", description: "列出目录", parameters: { type: "object", properties: { dir: { type: "string" } } } },
  ];

  const full = buildToolListWithBudget(tools, 1_000_000);
  assert.equal(full.tier, "full");
  assert.match(full.entries[0], /参数 JSON Schema:/);

  // 预算略低于 full：仍有 schema，但 description 被截断且噪声字段(title/default)被去掉
  const fullLen = full.entries.reduce((n, e) => n + e.length + 1, 0);
  const compact = buildToolListWithBudget(tools, fullLen - 1);
  assert.equal(compact.tier, "compact");
  const compactLen = compact.entries.reduce((n, e) => n + e.length + 1, 0);
  assert.equal(compact.entries.length, 2);
  assert.match(compact.entries[0], /read_file/);
  assert.match(compact.entries[1], /list_dir/);
  assert.ok(!compact.entries[0].includes('"title":"ReadFileArgs"'));
  assert.ok(!compact.entries[0].includes('"default":"utf8"'));
  assert.ok(compact.entries[0].includes("参数 JSON Schema:"));

  // 预算低于 compact：参数摘要 + 必填标记，所有工具仍在
  const minimal = buildToolListWithBudget(tools, compactLen - 1);
  assert.equal(minimal.tier, "minimal");
  assert.match(minimal.entries[0], /参数：path\(string,必填\)、encoding\(string\)/);
  assert.ok(minimal.entries.some((e) => e.includes("list_dir")));

  // 预算极紧：仅工具名，仍然一个都不能少
  const namesOnly = buildToolListWithBudget(tools, 10);
  assert.equal(namesOnly.tier, "namesOnly");
  assert.deepEqual(
    namesOnly.entries.map((e) => e.replace(/^- /, "")).sort(),
    ["list_dir", "read_file"],
  );
});

test("buildToolsSystemPrompt: 多调用约定 + 预算选项生效", () => {
  const tools = [
    {
      name: "get_weather",
      description: "查询天气",
      parameters: { type: "object", properties: { city: { type: "string" } }, required: ["city"] },
    },
  ];
  const prompt = buildToolsSystemPrompt(tools, { mode: "auto" });
  assert.match(prompt, /连续输出多个 <tool_call> 标签/);
  assert.match(prompt, /不要把多个调用包进 JSON 数组/);
  assert.match(prompt, /参数 JSON Schema:/);

  const tiny = buildToolsSystemPrompt(tools, { mode: "auto" }, { budgetChars: 10 });
  assert.match(tiny, /- get_weather/);
  assert.match(tiny, /可用工具列表/);
});

test("handleChatCompletions: 缺必填参数先纠偏一次，第二次合法调用成功", async () => {
  let calls = 0;
  const prompts = [];
  async function* fakeRun(args) {
    calls++;
    prompts.push(args.prompt);
    if (calls === 1) {
      yield { type: "text", text: '<tool_call>{"name":"get_weather","arguments":{}}</tool_call>' };
    } else {
      yield { type: "text", text: '<tool_call>{"name":"get_weather","arguments":{"city":"杭州"}}</tool_call>' };
    }
    yield { type: "end", reason: "stop" };
  }

  const res = await handleChatCompletions(
    { model: "doubao-fast", messages: [{ role: "user", content: "杭州天气" }], tools: [weatherTool] },
    { _run: fakeRun },
  );
  assert.equal(calls, 2);
  assert.match(prompts[1], /缺少必填参数：city/);
  assert.equal(res.body.choices[0].finish_reason, "tool_calls");
  assert.deepEqual(JSON.parse(res.body.choices[0].message.tool_calls[0].function.arguments), { city: "杭州" });
});

test("handleChatCompletions: 同一回复内重复调用只输出一次", async () => {
  async function* fakeRun() {
    yield {
      type: "text",
      text:
        '<tool_call>{"name":"get_weather","arguments":{"city":"杭州"}}</tool_call>' +
        '<tool_call>{"name":"get_weather","arguments":{"city":"杭州"}}</tool_call>',
    };
    yield { type: "end", reason: "stop" };
  }
  const res = await handleChatCompletions(
    { model: "doubao-fast", messages: [{ role: "user", content: "杭州天气" }], tools: [weatherTool] },
    { _run: fakeRun },
  );
  assert.equal(res.body.choices[0].message.tool_calls.length, 1);
});
