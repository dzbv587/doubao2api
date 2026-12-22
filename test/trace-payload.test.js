import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import assert from "node:assert/strict";
import { test } from "node:test";

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "dob-trace-payload-test-"));
process.env.DOB_DATA_DIR = tmpDir;
process.env.DOB_TRACE_SIZE = "10";
process.env.DOB_TRACE_PAYLOAD = "1";
process.env.DOB_TRACE_PAYLOAD_TTL_MS = "60000";
process.env.DOB_SESSION_REUSE = "0";

const { config, saveModelCache } = await import("../src/config.js");
const { BUILTIN_MODELS } = await import("../src/upstream/models.js");
saveModelCache(BUILTIN_MODELS);

const { buildTracePayload, startTrace, listTraces, resetTraces } = await import("../src/trace.js");
const { normalize, run } = await import("../src/protocols/core.js");

const MODEL = "person-deepseek-v4-1-flash-261017";

test("buildTracePayload：开启时带 TTL 与脱敏预览", () => {
  assert.equal(config.tracePayload, true);
  const p = buildTracePayload({ fullPrompt: "system prompt + sk-dob-abcdef1234567890", sentPrompt: "password=hunter2 你好" });
  assert.equal(typeof p.capturedAt, "number");
  assert.ok(p.expiresAt > Date.now());
  assert.equal(p.fullPreview.includes("sk-dob-abcdef1234567890"), false);
  assert.equal(p.sentPreview.includes("hunter2"), false);
  assert.match(p.sentPreview, /password=\*\*\*/);
  assert.equal(p.sentChars, "password=hunter2 你好".length);
});

test("run() 开启 DOB_TRACE_PAYLOAD 时轨迹含脱敏抓包预览", async () => {
  resetTraces();
  const acc = { id: "acc-p", name: "账号P", cookies: [], identity: {} };
  async function* fakeStream() {
    yield { type: "meta", conversationId: "cid-p" };
    yield { type: "text", text: "OK" };
    yield { type: "end", reason: "stop", conversationId: "cid-p" };
  }
  const trace = startTrace({ path: "/v1/chat/completions", messages: 1 });
  const norm = await normalize({
    model: MODEL,
    messages: [{ role: "user", content: "我的 key 是 sk-dob-secret-value-123456，password=hunter2" }],
    reasoning: 5,
    defaultEffort: 5,
  });
  for await (const ev of run({
    ...norm,
    trace,
    _getCandidates: () => [acc],
    _streamCompletion: fakeStream,
    _markSuccess: () => {},
    _markFailure: () => {},
    _deleteConversation: () => {},
  })) {
    void ev;
  }
  trace.finish({ status: "ok" });

  const rec = listTraces(1)[0];
  assert.ok(rec.tracePayload, "应写入 tracePayload");
  assert.equal(rec.tracePayload.sentPreview.includes("sk-dob-secret-value-123456"), false);
  assert.equal(rec.tracePayload.sentPreview.includes("hunter2"), false);
  assert.match(rec.tracePayload.sentPreview, /sk-\*\*\*/);
  assert.ok(rec.tracePayload.expiresAt > Date.now());
});
