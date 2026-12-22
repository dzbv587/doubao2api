import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import assert from "node:assert/strict";
import { test } from "node:test";

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "dob-trace-diff-test-"));
process.env.DOB_DATA_DIR = tmpDir;
process.env.DOB_TRACE_SIZE = "20";
process.env.DOB_SESSION_REUSE = "0";

const { saveModelCache } = await import("../src/config.js");
const { BUILTIN_MODELS } = await import("../src/upstream/models.js");
saveModelCache(BUILTIN_MODELS);

const {
  computeTraceDiff,
  redactTraceText,
  startTrace,
  listTraces,
  summarizeTraces,
  resetTraces,
  shortHash,
} = await import("../src/trace.js");
const { normalize, run } = await import("../src/protocols/core.js");

const MODEL = "person-deepseek-v4-1-flash-261017";

function baseRecord(overrides = {}) {
  return {
    inputCount: 1,
    rawMessages: 1,
    promptChars: 10,
    promptHash: "h1",
    systemHash: "s1",
    tools: ["bash"],
    modelKey: "m1",
    accountId: "acc-a",
    cid: "cid-1",
    turn: 1,
    lastTraceId: 1,
    at: Date.now() - 5000,
    ...overrides,
  };
}

test("computeTraceDiff：首轮与后续轮的增量、工具/系统/cid/模型变化", () => {
  const cur1 = { inputCount: 2, rawMessages: 2, promptChars: 30, promptHash: "p1", systemHash: "s1", tools: ["bash"], modelKey: "m1", accountId: "acc-a", cid: "cid-1" };
  const first = computeTraceDiff(null, cur1);
  assert.equal(first.hasPrev, false);
  assert.equal(first.turn, 1);
  assert.equal(first.deltaMessages, null);
  assert.equal(first.deltaPayloadMessages, null);

  const cur2 = { ...cur1, inputCount: 4, rawMessages: 4, promptChars: 80, promptHash: "p2" };
  const second = computeTraceDiff(baseRecord(), cur2);
  assert.equal(second.hasPrev, true);
  assert.equal(second.turn, 2);
  assert.equal(second.deltaMessages, 3);
  assert.equal(second.prevInputCount, 1);
  assert.equal(second.deltaPayloadMessages, 3);
  assert.equal(second.deltaPromptChars, 70);
  assert.equal(second.promptHashChanged, true);
  assert.equal(second.cidChanged, false);
  assert.equal(second.toolsChanged, false);
  assert.deepEqual(second.toolsAdded, []);
  assert.equal(second.modelChanged, false);
  assert.equal(second.accountChanged, false);
  assert.equal(second.systemChanged, false);

  const cur3 = {
    ...cur1,
    inputCount: 2,
    tools: ["read", "bash"],
    systemHash: "s2",
    cid: "c2",
    modelKey: "m2",
    accountId: "b",
  };
  const third = computeTraceDiff(baseRecord({ turn: 4, tools: ["bash", "edit"] }), cur3);
  assert.equal(third.turn, 5);
  assert.equal(third.deltaMessages, 1);
  assert.equal(third.toolsChanged, true);
  assert.deepEqual(third.toolsAdded, ["read"]);
  assert.deepEqual(third.toolsRemoved, ["edit"]);
  assert.equal(third.prevToolsCount, 2);
  assert.equal(third.toolsCount, 2);
  assert.equal(third.systemChanged, true);
  assert.equal(third.cidChanged, true);
  assert.equal(third.prevCid, "cid-1");
  assert.equal(third.modelChanged, true);
  assert.equal(third.prevModelKey, "m1");
  assert.equal(third.accountChanged, true);
  assert.equal(third.prevAccountId, "acc-a");
});

test("startTrace 会话快照：按 sessionKey 跨轮 diff，失败轮不推进快照，新会话独立", () => {
  resetTraces();

  function turn({ sessionKey, inputCount, tools = ["bash"], status = "ok", cid = "cid-1", modelKey = "m1", accountId = "acc-a" }) {
    const t = startTrace({ path: "/v1/chat/completions", messages: inputCount, sessionKey, modelKey });
    t.update({
      sessionKey,
      promptHash: shortHash(`prompt-${inputCount}`),
      systemHash: "sys-1",
      inputCount,
      promptChars: inputCount * 10,
      toolNames: tools,
      conversationId: cid,
      accountId,
    });
    t.finish({ status });
    return t.snapshot();
  }

  const s1 = turn({ sessionKey: "sess-a", inputCount: 1 });
  assert.equal(s1.sessionDiff.hasPrev, false);
  assert.equal(s1.sessionDiff.turn, 1);
  assert.equal(s1.deltaMessages, null);

  const s2 = turn({ sessionKey: "sess-a", inputCount: 3 });
  assert.equal(s2.sessionDiff.hasPrev, true);
  assert.equal(s2.sessionDiff.turn, 2);
  assert.equal(s2.sessionDiff.deltaMessages, 2);
  assert.equal(s2.deltaMessages, 2);
  assert.equal(s2.sessionDiff.prevTraceId, s1.id);
  assert.equal(s2.sessionDiff.cidChanged, false);

  // 失败轮：照常计算本轮 diff（相对上一成功轮），但不覆盖快照
  const failed = turn({ sessionKey: "sess-a", inputCount: 9, status: "error" });
  assert.equal(failed.sessionDiff.hasPrev, true);
  assert.equal(failed.sessionDiff.deltaMessages, 6);
  assert.equal(failed.sessionDiff.prevTraceId, s2.id);

  const s3 = turn({ sessionKey: "sess-a", inputCount: 4, tools: ["bash", "read"] });
  assert.equal(s3.sessionDiff.hasPrev, true);
  assert.equal(s3.sessionDiff.turn, 3, "失败轮未推进 turn");
  assert.equal(s3.sessionDiff.prevTraceId, s2.id, "仍与上一成功轮对比");
  assert.equal(s3.sessionDiff.deltaMessages, 1);
  assert.deepEqual(s3.sessionDiff.toolsAdded, ["read"]);

  // 新会话独立计数
  const other = turn({ sessionKey: "sess-b", inputCount: 2 });
  assert.equal(other.sessionDiff.hasPrev, false);
  assert.equal(other.sessionDiff.turn, 1);

  // 同一 sessionKey 不同模型：diff 标记 modelChanged，且快照会更新为新模型
  const s4 = turn({ sessionKey: "sess-a", inputCount: 5, tools: ["bash", "read"], modelKey: "m2", accountId: "acc-b" });
  assert.equal(s4.sessionDiff.modelChanged, true);
  assert.equal(s4.sessionDiff.accountChanged, true);
  assert.equal(s4.sessionDiff.prevModelKey, "m1");
  assert.equal(s4.sessionDiff.turn, 4);
});

test("listTraces：按 session 过滤、limit、以及过期抓包预览被丢弃", () => {
  resetTraces();
  for (let i = 1; i <= 3; i++) {
    const t = startTrace({ path: "/v1/chat/completions", modelRequested: `m${i}` });
    t.update({ sessionKey: i === 2 ? "sess-x" : "sess-y" });
    t.finish({ status: "ok" });
  }
  assert.equal(listTraces(10, { sessionKey: "sess-x" }).length, 1);
  assert.equal(listTraces(10, { sessionKey: "sess-y" }).length, 2);
  assert.equal(listTraces(1, { sessionKey: "sess-y" }).length, 1);
  assert.equal(listTraces(10, { sessionKey: "sess-y" })[0].modelRequested, "m3");

  resetTraces();
  const live = startTrace({ path: "/v1/chat/completions" });
  live.update({ tracePayload: { sentPreview: "ok", expiresAt: Date.now() + 60000 } });
  live.finish({ status: "ok" });
  const expired = startTrace({ path: "/v1/chat/completions" });
  expired.update({ tracePayload: { sentPreview: "old", expiresAt: Date.now() - 1 } });
  expired.finish({ status: "ok" });

  const [expiredRec, liveRec] = listTraces();
  assert.equal(expiredRec.tracePayload, undefined, "过期预览应被丢弃");
  assert.equal(liveRec.tracePayload.sentPreview, "ok");
});

test("summarizeTraces：统计复用命中/重建原因/错误与估算节省", () => {
  resetTraces();
  function rec(patch) {
    const t = startTrace({ path: "/v1/chat/completions" });
    t.update(patch);
    t.finish({ status: patch.status || "ok" });
  }
  rec({ sessionKey: "s1", reuseHit: false, rebuildReason: "no_session", sentPromptTokensApprox: 100, fullPromptTokensApprox: 100 });
  rec({ sessionKey: "s1", reuseHit: true, rebuildReason: null, sentPromptTokensApprox: 20, fullPromptTokensApprox: 120 });
  rec({ sessionKey: "s2", reuseHit: false, rebuildReason: "prefix_mismatch", sentPromptTokensApprox: 80, fullPromptTokensApprox: 80 });
  rec({ sessionKey: "s2", reuseHit: true, rebuildReason: null, sentPromptTokensApprox: 10, fullPromptTokensApprox: 90 });
  rec({ sessionKey: "s3", reuseHit: false, rebuildReason: "model_changed", status: "error", sentPromptTokensApprox: 30, fullPromptTokensApprox: 30 });

  const stats = summarizeTraces();
  assert.equal(stats.total, 5);
  assert.equal(stats.ok, 4);
  assert.equal(stats.error, 1);
  assert.equal(stats.sessions, 3);
  assert.equal(stats.reuseHit, 2);
  assert.equal(stats.reuseMiss, 3);
  assert.equal(stats.reuseHitRate, 0.4);
  assert.equal(stats.rebuildReasons.no_session, 1);
  assert.equal(stats.rebuildReasons.prefix_mismatch, 1);
  assert.equal(stats.rebuildReasons.model_changed, 1);
  assert.equal(stats.sentTokensApprox, 240);
  assert.equal(stats.fullTokensApprox, 420);
  assert.equal(stats.savedTokensApprox, 180);
  assert.ok(Math.abs(stats.savedRatio - 180 / 420) < 1e-9);
});

test("run() 集成：写入 promptHash/条数/工具/账号，并跨轮生成 sessionDiff", async () => {
  resetTraces();
  const acc = { id: "acc-1", name: "账号1", cookies: [], identity: {} };
  async function* fakeStream() {
    yield { type: "meta", conversationId: "cid-run" };
    yield { type: "text", text: "OK" };
    yield { type: "end", reason: "stop", conversationId: "cid-run" };
  }
  async function ask(messages, trace) {
    const norm = await normalize({ model: MODEL, messages, reasoning: 5, defaultEffort: 5 });
    for await (const ev of run({
      ...norm,
      sessionKey: "hdr:run-sess",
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
    return trace.snapshot();
  }

  const t1 = startTrace({ path: "/v1/chat/completions", messages: 1 });
  t1.update({ sessionKey: "hdr:run-sess" });
  const r1 = await ask([{ role: "user", content: "你好" }], t1);
  assert.equal(typeof r1.promptHash, "string");
  assert.equal(r1.promptHash.length, 16);
  assert.equal(r1.inputCount, 1);
  assert.equal(r1.modelKey, MODEL);
  assert.equal(r1.accountId, "acc-1");
  assert.deepEqual(r1.toolNames, []);
  assert.equal(r1.toolsEnabled, false);
  assert.equal(r1.sessionDiff.hasPrev, false);
  assert.equal(r1.conversationId, "cid-run");

  const t2 = startTrace({ path: "/v1/chat/completions", messages: 3 });
  t2.update({ sessionKey: "hdr:run-sess" });
  const r2 = await ask(
    [
      { role: "user", content: "你好" },
      { role: "assistant", content: "OK" },
      { role: "user", content: "再来一句" },
    ],
    t2,
  );
  assert.equal(r2.sessionDiff.hasPrev, true);
  assert.equal(r2.sessionDiff.turn, 2);
  assert.equal(r2.inputCount, r1.inputCount + 1);
  assert.equal(r2.sessionDiff.deltaMessages, 1);
  assert.equal(r2.deltaMessages, 1);
  assert.equal(r2.sessionDiff.deltaPayloadMessages, 2);
  assert.equal(r2.sessionDiff.cidChanged, false);
  assert.equal(r2.sessionDiff.promptHashChanged, true);
});

test("HTTP 端到端：/api/admin/traces 返回跨轮 diff、stats 与会话过滤，默认不含正文", { timeout: 10000 }, async (t) => {
  const rawFetch = globalThis.fetch;
  const { once } = await import("node:events");
  const { createServer } = await import("../src/server.js");
  const { createUser } = await import("../src/store/users.js");
  const { upsertAccount } = await import("../src/store/accounts.js");
  const { createKey } = await import("../src/store/apikeys.js");

  resetTraces();
  createUser({ username: "diffadmin", password: "diffpass123", role: "admin" });
  upsertAccount({
    id: "diff-acc",
    cookies: [{ name: "sessionid", value: "diff-cookie" }],
    identity: { deviceId: "diff-dev", userAgent: "Mozilla/5.0" },
  });
  const { key } = createKey();

  let n = 0;
  t.mock.method(globalThis, "fetch", async () => {
    n++;
    const block = {
      block_type: 10000,
      block_id: `m${n}`,
      is_finish: true,
      content: { text_block: { text: `回复${n}` } },
    };
    const sseBody =
      `event: STREAM_CHUNK\ndata: ${JSON.stringify({ patch_op: [{ patch_object: 1, patch_value: { content_block: [block] } }] })}\n\n` +
      'event: SSE_REPLY_END\ndata: {"end_type":1}\n\n';
    return new Response(sseBody, { headers: { "content-type": "text/event-stream" } });
  });

  const server = createServer();
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise((resolve) => {
    server.close(resolve);
    server.closeAllConnections();
  }));
  const base = `http://127.0.0.1:${server.address().port}`;

  async function chat(session, messages) {
    const res = await rawFetch(`${base}/v1/chat/completions`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${key}`,
        "x-session-affinity": session,
      },
      body: JSON.stringify({ model: "doubao-fast", stream: true, messages }),
    });
    assert.equal(res.status, 200);
    await res.text();
  }
  const secretBody = "这段用户正文默认不应出现在轨迹里";
  await chat("e2e-sess-a", [{ role: "user", content: secretBody }]);
  await chat("e2e-sess-a", [
    { role: "user", content: secretBody },
    { role: "assistant", content: "回复1" },
    { role: "user", content: "继续" },
  ]);
  await chat("e2e-sess-b", [{ role: "user", content: "另一会话" }]);

  const loginRes = await rawFetch(`${base}/api/auth/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ username: "diffadmin", password: "diffpass123" }),
  });
  const cookie = String(loginRes.headers.get("set-cookie") || "").split(";")[0];

  const allRes = await rawFetch(`${base}/api/admin/traces?limit=10`, { headers: { cookie } });
  const all = await allRes.json();
  assert.equal(all.traces.length, 3);
  assert.equal(all.payloadEnabled, false);
  assert.equal(all.stats.total, 3);
  assert.equal(all.stats.ok, 3);
  const hasBody = all.traces.some((tr) => JSON.stringify(tr).includes(secretBody));
  assert.equal(hasBody, false, "默认轨迹不应包含正文");

  const filteredRes = await rawFetch(`${base}/api/admin/traces?limit=10&session=${encodeURIComponent("hdr:e2e-sess-a")}`, {
    headers: { cookie },
  });
  const filtered = await filteredRes.json();
  assert.equal(filtered.sessionKey, "hdr:e2e-sess-a");
  assert.equal(filtered.traces.length, 2);
  const [latest, first] = filtered.traces;
  assert.equal(first.sessionDiff.hasPrev, false);
  assert.equal(first.sessionDiff.turn, 1);
  assert.equal(latest.sessionDiff.hasPrev, true);
  assert.equal(latest.sessionDiff.turn, 2);
  assert.equal(latest.sessionDiff.deltaMessages, 1);
  assert.equal(latest.sessionKey, "hdr:e2e-sess-a");
  assert.equal(latest.accountId, "diff-acc");
  assert.equal(typeof latest.promptHash, "string");
  assert.equal(latest.tracePayload, undefined);
});

test("redactTraceText：常见凭据脱敏与截断", () => {
  const raw = "Authorization: Bearer sk-dob-abcdef1234567890 cookie=sessionid=abc123 password=hunter2 mail a@b.com";
  const masked = redactTraceText(raw);
  assert.equal(masked.includes("sk-dob-abcdef1234567890"), false);
  assert.equal(masked.includes("abc123"), false);
  assert.equal(masked.includes("hunter2"), false);
  assert.equal(masked.includes("a@b.com"), false);
  assert.match(masked, /Authorization: \*\*\*/);
  assert.match(masked, /password=\*\*\*/);

  const long = redactTraceText("x".repeat(300), 100);
  assert.match(long, /已截断，原文 300 字符/);
  assert.ok(long.length < 200);
});
