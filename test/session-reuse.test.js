import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import assert from "node:assert/strict";
import { test } from "node:test";

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "dob-session-reuse-test-"));
process.env.DOB_DATA_DIR = tmpDir;
process.env.DOB_SESSION_REUSE = "1";
process.env.DOB_SESSION_TTL_MS = "60000";
process.env.DOB_SESSION_MAX = "3";
process.env.DOB_MIN_REQUEST_INTERVAL_MS = "0";
process.env.DOB_REQUEST_JITTER_MS = "0";

const { saveModelCache, config } = await import("../src/config.js");
const { BUILTIN_MODELS } = await import("../src/upstream/models.js");
saveModelCache(BUILTIN_MODELS);

const {
  buildPromptPlan,
  buildIncrementalPrompt,
  matchPromptPlan,
  messagesToPrompt,
  CONTINUE_AFTER_TOOL_PROMPT,
} = await import("../src/translate/request.js");
const { estimateTokens } = await import("../src/translate/response.js");
const { clearStoreCache } = await import("../src/store/db.js");
const conv = await import("../src/store/conversations.js");
const { normalize, run } = await import("../src/protocols/core.js");
const { handleChatCompletions } = await import("../src/protocols/openai-chat.js");

const MODEL = "person-deepseek-v4-1-flash-261017";
const KIMI = "person-kimi-k3-1-pro-261111";
const bashTool = {
  type: "function",
  function: {
    name: "bash",
    description: "Run a shell command",
    parameters: { type: "object", properties: { command: { type: "string" } }, required: ["command"] },
  },
};
const accA = { id: "acc-a", name: "账号A", cookies: [], identity: {} };
const accB = { id: "acc-b", name: "账号B", cookies: [], identity: {} };

function resetSessions() {
  conv.clearConversationRecords();
  conv.resetConversationLocks();
  clearStoreCache();
}

async function prep(messages, { model = MODEL, tools } = {}) {
  return normalize({ model, messages, tools, reasoning: 5, defaultEffort: 5 });
}

function makeHarness() {
  const calls = [];
  const deleted = [];
  const traceState = {};
  const trace = {
    update(patch) {
      Object.assign(traceState, patch);
    },
  };
  let script = [];
  async function* fakeStream(params) {
    calls.push(params);
    const idx = calls.length - 1;
    const step = typeof script === "function" ? script(params, idx) : script[idx];
    if (!step) throw new Error(`fake stream 缺少第 ${idx + 1} 步脚本`);
    if (step.error) {
      yield { type: "error", ...step.error };
      return;
    }
    if (step.before) await step.before(params, idx);
    if (step.cid) yield { type: "meta", conversationId: step.cid };
    for (const t of step.texts || ["好"]) yield { type: "text", text: t };
    yield { type: "end", reason: step.reason || "stop", conversationId: step.cid };
  }
  async function collect({ norm, sessionKey, candidates, runExtra = {}, traceObj = trace }) {
    const events = [];
    for await (const ev of run({
      ...norm,
      sessionKey,
      trace: traceObj,
      _getCandidates: () => candidates ?? [accA],
      _getAccount: (id) => [accA, accB].find((a) => a.id === id) || null,
      _streamCompletion: fakeStream,
      _deleteConversation: (cid, acc) => deleted.push({ cid, accountId: acc?.id || acc }),
      _markSuccess: () => {},
      _markFailure: () => {},
      ...runExtra,
    })) {
      events.push(ev);
    }
    return events;
  }
  return {
    calls,
    deleted,
    trace,
    traceState,
    collect,
    streamFn: fakeStream,
    setScript(next) {
      script = next;
    },
  };
}

// ---------- 1. 会话键解析 ----------
test("S06 resolveSessionKey：头 > prompt_cache_key > 指纹，且指纹稳定可区分", async () => {
  const headers = {
    "x-session-affinity": "sess-a",
    session_id: "sess-b",
  };
  const r1 = conv.resolveSessionKey({ headers, payload: { prompt_cache_key: "cache-x" }, apiKey: "k1" });
  assert.equal(r1.source, "header");
  assert.equal(r1.key, "hdr:sess-a");

  const r2 = conv.resolveSessionKey({ headers: { session_id: "sess-b" }, payload: { prompt_cache_key: "cache-x" }, apiKey: "k1" });
  assert.equal(r2.source, "header");
  assert.equal(r2.key, "hdr:sess-b");

  const r3 = conv.resolveSessionKey({ headers: {}, payload: { model: MODEL, prompt_cache_key: "cache-x" }, apiKey: "k1" });
  assert.equal(r3.source, "body");
  assert.equal(r3.key, "body:cache-x");

  const payload = {
    model: MODEL,
    messages: [
      { role: "system", content: "系统提示" },
      { role: "user", content: "第一问" },
    ],
  };
  const f1 = conv.resolveSessionKey({ headers: {}, payload, apiKey: "k1" });
  const f2 = conv.resolveSessionKey({ headers: {}, payload, apiKey: "k1" });
  const f3 = conv.resolveSessionKey({ headers: {}, payload, apiKey: "k2" });
  const f4 = conv.resolveSessionKey({
    headers: {},
    payload: { ...payload, messages: [payload.messages[0], { role: "user", content: "另一问" }] },
    apiKey: "k1",
  });
  assert.equal(f1.source, "fallback");
  assert.match(f1.key, /^fp:[0-9a-f]{32}$/);
  assert.equal(f1.key, f2.key);
  assert.notEqual(f1.key, f3.key, "不同 API Key 应区分");
  assert.notEqual(f1.key, f4.key, "不同首条 user 应区分");

  // responses / anthropic 形态的兜底键也能取到首条 user 与 system
  const respKey = conv.resolveSessionKey({
    headers: {},
    payload: { model: MODEL, instructions: "sys", input: [{ role: "user", content: [{ type: "input_text", text: "hi" }] }] },
    apiKey: "k1",
  });
  const anthKey = conv.resolveSessionKey({
    headers: {},
    payload: { model: MODEL, system: "sys", messages: [{ role: "user", content: "hi" }] },
    apiKey: "k1",
  });
  assert.equal(respKey.key, anthKey.key, "相同 system/首条 user 应得到同一指纹");
});

// ---------- 2. 前缀计划与增量文本 ----------
test("S06 buildPromptPlan/matchPromptPlan/buildIncrementalPrompt：前缀命中、换 system/历史重建、工具返回增量", () => {
  const m1 = [
    { role: "system", content: "系统" },
    { role: "user", content: "第一问" },
  ];
  const toolsPrompt = "TOOLS-PROMPT";
  const p1 = buildPromptPlan(m1, { toolsPrompt });
  assert.equal(p1.hashes.length, 2, "system + 1 条 user");
  assert.equal(p1.inputs.length, 1);
  assert.deepEqual(matchPromptPlan(p1, p1.hashes), { ok: false, reason: "no_new_messages" });

  const m2 = [...m1, { role: "assistant", content: "回答一" }, { role: "user", content: "第二问" }];
  const p2 = buildPromptPlan(m2, { toolsPrompt });
  const hit = matchPromptPlan(p2, p1.hashes);
  assert.deepEqual(hit, { ok: true, sentInputCount: 1 });
  assert.equal(buildIncrementalPrompt(p2, 1), "第二问");

  // 再次全量中包含的 assistant 文本变化不影响前缀匹配（assistant 不参与哈希）
  const m2EditedAssistant = [...m1, { role: "assistant", content: "改写的回答" }, { role: "user", content: "第二问" }];
  assert.equal(matchPromptPlan(buildPromptPlan(m2EditedAssistant, { toolsPrompt }), p1.hashes).ok, true);

  // system / toolsPrompt 变化 → system_changed
  const pSys = buildPromptPlan([{ role: "system", content: "新系统" }, { role: "user", content: "第一问" }, { role: "user", content: "第二问" }], { toolsPrompt });
  assert.deepEqual(matchPromptPlan(pSys, p1.hashes), { ok: false, reason: "system_changed" });
  const pTools = buildPromptPlan(m2, { toolsPrompt: "TOOLS-PROMPT-V2" });
  assert.deepEqual(matchPromptPlan(pTools, p1.hashes), { ok: false, reason: "system_changed" });

  // 历史消息被改动/压缩 → prefix_mismatch
  const pMis = buildPromptPlan([{ role: "system", content: "系统" }, { role: "user", content: "改过的第一问" }, { role: "assistant", content: "x" }, { role: "user", content: "第二问" }], { toolsPrompt });
  assert.deepEqual(matchPromptPlan(pMis, p1.hashes), { ok: false, reason: "prefix_mismatch" });

  // 工具轮：尾部新增工具返回 → 只发工具返回 + 继续指令；全量输出不变
  const m3 = [
    ...m2,
    {
      role: "assistant",
      content: "",
      tool_calls: [{ id: "call_1", type: "function", function: { name: "bash", arguments: '{"command":"ls"}' } }],
    },
    { role: "tool", tool_call_id: "call_1", name: "bash", content: "a.txt" },
  ];
  const p3 = buildPromptPlan(m3, { toolsPrompt });
  const hit3 = matchPromptPlan(p3, p2.hashes);
  assert.deepEqual(hit3, { ok: true, sentInputCount: 2 });
  const delta3 = buildIncrementalPrompt(p3, hit3.sentInputCount);
  assert.match(delta3, /^\[工具返回 bash \(call_1\)\]\na\.txt/);
  assert.ok(delta3.includes(CONTINUE_AFTER_TOOL_PROMPT));
  assert.ok(messagesToPrompt(m3, { toolsPrompt }).includes(CONTINUE_AFTER_TOOL_PROMPT));
});

// ---------- 3. 首轮全量 → 后续增量（普通文本轮） ----------
test("S06 core.run：首轮全量新建并保存记录，后续轮只发新增 user 文本且复用同一 cid", async () => {
  resetSessions();
  const h = makeHarness();
  h.setScript([
    { cid: "cid-1", texts: ["回答一"] },
    { cid: "cid-1", texts: ["回答二"] },
  ]);

  const n1 = await prep([{ role: "user", content: "你好一" }]);
  const ev1 = await h.collect({ norm: n1, sessionKey: "hdr:s1" });
  assert.equal(ev1.at(-1).type, "end");
  assert.equal(h.calls[0].text, n1.prompt);
  assert.equal(h.calls[0].conversationId, "");
  assert.equal(h.calls[0].keepConversation, true, "会话托管时新建也要保留 cid");
  assert.equal(h.traceState.reuseHit, false);
  assert.equal(h.traceState.rebuildReason, "no_session");
  assert.equal(h.traceState.sentPromptTokensApprox, estimateTokens(n1.prompt));

  const rec1 = conv.getConversationRecord("hdr:s1");
  assert.equal(rec1.cid, "cid-1");
  assert.equal(rec1.accountId, "acc-a");
  assert.equal(rec1.modelKey, n1.modelKey);
  assert.deepEqual(rec1.prefixHashes, n1.promptPlan.hashes);
  assert.ok(rec1.updatedAt > 0);

  const n2 = await prep([
    { role: "user", content: "你好一" },
    { role: "assistant", content: "回答一" },
    { role: "user", content: "你好二" },
  ]);
  const ev2 = await h.collect({ norm: n2, sessionKey: "hdr:s1" });
  assert.equal(ev2.at(-1).type, "end");
  assert.equal(h.calls[1].text, "你好二");
  assert.equal(h.calls[1].conversationId, "cid-1");
  assert.equal(h.calls[1].keepConversation, true);
  assert.equal(h.traceState.reuseHit, true);
  assert.equal(h.traceState.rebuildReason, null);
  assert.equal(h.traceState.reusedInputCount, 1);
  assert.equal(h.traceState.deltaInputs, 1);
  assert.ok(h.traceState.sentPromptChars < h.traceState.fullPromptChars);
  assert.equal(h.deleted.length, 0, "正常复用不应删除会话");

  const rec2 = conv.getConversationRecord("hdr:s1");
  assert.equal(rec2.cid, "cid-1");
  assert.equal(rec2.createdAt, rec1.createdAt);
  assert.deepEqual(rec2.prefixHashes, n2.promptPlan.hashes);
});

// ---------- 4. 工具轮增量 ----------
test("S06 core.run：工具返回轮只发工具结果与继续指令，后续再接新用户消息仍命中", async () => {
  resetSessions();
  const h = makeHarness();
  h.setScript([
    { cid: "cid-t", texts: ["先看目录"] },
    { cid: "cid-t", texts: ["看到 a.txt"] },
    { cid: "cid-t", texts: ["总结完成"] },
  ]);
  const tools = [bashTool];

  const n1 = await prep([{ role: "user", content: "查目录" }], { tools });
  await h.collect({ norm: n1, sessionKey: "hdr:tools" });
  assert.equal(h.calls[0].text, n1.prompt);
  assert.equal(h.calls[0].conversationId, "");

  const m2 = [
    { role: "user", content: "查目录" },
    {
      role: "assistant",
      content: "",
      tool_calls: [{ id: "call_1", type: "function", function: { name: "bash", arguments: '{"command":"ls"}' } }],
    },
    { role: "tool", tool_call_id: "call_1", name: "bash", content: "a.txt" },
  ];
  const n2 = await prep(m2, { tools });
  await h.collect({ norm: n2, sessionKey: "hdr:tools" });
  assert.equal(h.calls[1].conversationId, "cid-t");
  assert.match(h.calls[1].text, /^\[工具返回 bash \(call_1\)\]\na\.txt/);
  assert.ok(h.calls[1].text.includes(CONTINUE_AFTER_TOOL_PROMPT));
  assert.equal(h.traceState.reuseHit, true);
  assert.equal(h.traceState.reusedInputCount, 1);
  assert.equal(h.traceState.deltaInputs, 1);

  const m3 = [...m2, { role: "assistant", content: "看到 a.txt" }, { role: "user", content: "继续" }];
  const n3 = await prep(m3, { tools });
  await h.collect({ norm: n3, sessionKey: "hdr:tools" });
  assert.equal(h.calls[2].text, "继续");
  assert.equal(h.calls[2].conversationId, "cid-t");
  assert.equal(h.traceState.reuseHit, true);
  assert.equal(h.traceState.reusedInputCount, 2);
});

// ---------- 5. 前缀错配重建 + 清理旧 cid ----------
test("S06 core.run：历史前缀错配时全量新建并清理旧 cid", async () => {
  resetSessions();
  const h = makeHarness();
  h.setScript([
    { cid: "cid-old", texts: ["旧回答"] },
    { cid: "cid-new", texts: ["新回答"] },
  ]);
  const n1 = await prep([{ role: "user", content: "原问题" }]);
  await h.collect({ norm: n1, sessionKey: "hdr:mis" });

  const n2 = await prep([
    { role: "user", content: "被篡改的问题" },
    { role: "assistant", content: "旧回答" },
    { role: "user", content: "继续" },
  ]);
  await h.collect({ norm: n2, sessionKey: "hdr:mis" });
  assert.equal(h.traceState.reuseHit, false);
  assert.equal(h.traceState.rebuildReason, "prefix_mismatch");
  assert.equal(h.calls[1].conversationId, "");
  assert.equal(h.calls[1].text, n2.prompt, "重建时应发送全量 prompt");
  assert.deepEqual(h.deleted, [{ cid: "cid-old", accountId: "acc-a" }]);
  const rec = conv.getConversationRecord("hdr:mis");
  assert.equal(rec.cid, "cid-new");
  assert.deepEqual(rec.prefixHashes, n2.promptPlan.hashes);
});

// ---------- 6. 换模型重建 ----------
test("S06 core.run：同一会话换模型触发全量重建（model_changed）", async () => {
  resetSessions();
  const h = makeHarness();
  h.setScript([
    { cid: "cid-a", texts: ["A"] },
    { cid: "cid-b", texts: ["B"] },
  ]);
  const messages = [{ role: "user", content: "你好" }];
  const n1 = await prep(messages, { model: MODEL });
  await h.collect({ norm: n1, sessionKey: "hdr:model" });

  const n2 = await prep(
    [...messages, { role: "assistant", content: "A" }, { role: "user", content: "继续" }],
    { model: KIMI },
  );
  await h.collect({ norm: n2, sessionKey: "hdr:model" });
  assert.equal(h.traceState.reuseHit, false);
  assert.equal(h.traceState.rebuildReason, "model_changed");
  assert.equal(h.calls[1].text, n2.prompt);
  assert.equal(h.calls[1].conversationId, "");
  assert.deepEqual(h.deleted, [{ cid: "cid-a", accountId: "acc-a" }]);
  assert.equal(conv.getConversationRecord("hdr:model").cid, "cid-b");
  assert.equal(conv.getConversationRecord("hdr:model").modelKey, n2.modelKey);
});

// ---------- 7. 换号重建 & 首字前故障转移 ----------
test("S06 core.run：绑定账号变化重建；首字前失败切号后新会话绑定新账号", async () => {
  resetSessions();
  const h = makeHarness();
  h.setScript([
    { cid: "cid-A", texts: ["A"] },
    { cid: "cid-B", texts: ["B"] },
    { cid: "cid-B2", texts: ["B2"] },
  ]);
  const n1 = await prep([{ role: "user", content: "第一问" }]);
  await h.collect({ norm: n1, sessionKey: "hdr:acct", candidates: [accA] });
  assert.equal(conv.getConversationRecord("hdr:acct").accountId, "acc-a");

  const n2 = await prep([
    { role: "user", content: "第一问" },
    { role: "assistant", content: "A" },
    { role: "user", content: "第二问" },
  ]);
  await h.collect({ norm: n2, sessionKey: "hdr:acct", candidates: [accB] });
  assert.equal(h.calls[1].conversationId, "");
  assert.equal(h.traceState.reuseHit, false);
  assert.equal(h.traceState.rebuildReason, "account_changed");
  assert.equal(h.calls[1].text, n2.prompt);
  assert.equal(conv.getConversationRecord("hdr:acct").accountId, "acc-b");
  assert.equal(conv.getConversationRecord("hdr:acct").cid, "cid-B");
  assert.ok(h.deleted.some((d) => d.cid === "cid-A" && d.accountId === "acc-a"));

  // 首字前 risk 失败 → 静默切到 accB 全量新建
  h.setScript((params, idx) => {
    if (idx === 2) return { error: { code: 710022004, message: "rate limited", kind: "risk", httpStatus: 503 } };
    return { cid: "cid-B2", texts: ["成功"] };
  });
  const n3 = await prep([{ role: "user", content: "新会话" }]);
  const ev = await h.collect({ norm: n3, sessionKey: "hdr:failover", candidates: [accA, accB] });
  assert.equal(ev.at(-1).type, "end");
  assert.equal(h.calls[2].account.id, "acc-a");
  assert.equal(h.calls[2].conversationId, "");
  assert.equal(h.calls[3].account.id, "acc-b");
  assert.equal(h.calls[3].conversationId, "");
  assert.equal(h.calls[3].text, n3.prompt);
  const recF = conv.getConversationRecord("hdr:failover");
  assert.equal(recF.accountId, "acc-b");
  assert.equal(recF.cid, "cid-B2");
});

// ---------- 8. TTL 过期与清理 ----------
test("S06 TTL：空闲超时触发全量重建并清理旧 cid；prune 按 TTL 移除记录", async () => {
  resetSessions();
  const h = makeHarness();
  const t0 = 1_700_000_000_000;
  h.setScript([
    { cid: "cid-ttl-1", texts: ["一"] },
    { cid: "cid-ttl-2", texts: ["二"] },
  ]);
  const n1 = await prep([{ role: "user", content: "问题一" }]);
  await h.collect({ norm: n1, sessionKey: "hdr:ttl", runExtra: { _now: () => t0 } });
  assert.equal(conv.getConversationRecord("hdr:ttl").updatedAt, t0);

  const n2 = await prep([
    { role: "user", content: "问题一" },
    { role: "assistant", content: "一" },
    { role: "user", content: "问题二" },
  ]);
  await h.collect({ norm: n2, sessionKey: "hdr:ttl", runExtra: { _now: () => t0 + 61_000 } });
  assert.equal(h.traceState.reuseHit, false);
  assert.equal(h.traceState.rebuildReason, "expired");
  assert.equal(h.calls[1].text, n2.prompt);
  assert.equal(h.calls[1].conversationId, "");
  assert.deepEqual(h.deleted, [{ cid: "cid-ttl-1", accountId: "acc-a" }]);
  assert.equal(conv.getConversationRecord("hdr:ttl").updatedAt, t0 + 61_000);

  // prune 直接验证：过期移除、未过期保留
  conv.saveConversationRecord("hdr:old", {
    cid: "cid-old-x",
    accountId: "acc-a",
    modelKey: MODEL,
    prefixHashes: ["s", "a"],
    updatedAt: t0,
  });
  conv.saveConversationRecord("hdr:new", {
    cid: "cid-new-x",
    accountId: "acc-a",
    modelKey: MODEL,
    prefixHashes: ["s", "b"],
    updatedAt: t0 + 59_000,
  });
  const removed = conv.pruneConversationRecords({ now: t0 + 61_000, ttlMs: 60_000, max: 20 });
  assert.ok(removed.some((r) => r.sessionKey === "hdr:old" && r.reason === "expired" && r.cid === "cid-old-x"));
  assert.equal(removed.some((r) => r.sessionKey === "hdr:new"), false);
  assert.equal(conv.getConversationRecord("hdr:old"), null);
  assert.equal(conv.getConversationRecord("hdr:new").cid, "cid-new-x");
});

// ---------- 9. 数量上限淘汰 ----------
test("S06 上限：新会话保存后超过 DOB_SESSION_MAX 时淘汰最久未用并清理上游 cid", async () => {
  resetSessions();
  const h = makeHarness();
  const now = Date.now();
  h.setScript([{ cid: "cid-4", texts: ["四"] }]);
  const seeds = [
    ["hdr:k1", "cid-1", now - 30_000],
    ["hdr:k2", "cid-2", now - 20_000],
    ["hdr:k3", "cid-3", now - 10_000],
  ];
  for (const [sessionKey, cid, updatedAt] of seeds) {
    conv.saveConversationRecord(sessionKey, {
      cid,
      accountId: "acc-a",
      modelKey: MODEL,
      prefixHashes: ["s", sessionKey],
      updatedAt,
      createdAt: updatedAt,
    });
  }
  assert.equal(config.sessionMax, 3);
  const n = await prep([{ role: "user", content: "第四个会话" }]);
  await h.collect({ norm: n, sessionKey: "hdr:k4" });

  const remaining = conv.listConversationRecords().map((r) => r.sessionKey).sort();
  assert.deepEqual(remaining, ["hdr:k2", "hdr:k3", "hdr:k4"]);
  assert.deepEqual(h.deleted, [{ cid: "cid-1", accountId: "acc-a" }]);
});

// ---------- 10. 会话锁：串行与中止 ----------
test("S06 会话锁：同 key 串行、不同 key 互不阻塞、等待中可中止", async () => {
  conv.resetConversationLocks();
  const rel1 = await conv.acquireConversationLock("lock-a");
  let second = false;
  const p2 = conv.acquireConversationLock("lock-a").then((rel) => {
    second = true;
    return rel;
  });
  const relOther = await conv.acquireConversationLock("lock-b"); // 不同 key 不被阻塞
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(second, false, "同 key 第二个获取方应等待");
  rel1();
  const rel2 = await p2;
  assert.equal(second, true);
  rel2();
  relOther();

  const rel3 = await conv.acquireConversationLock("lock-c");
  const ac = new AbortController();
  const waiting = conv.acquireConversationLock("lock-c", { signal: ac.signal });
  ac.abort();
  await assert.rejects(waiting, { name: "AbortError" });
  rel3();
  const rel4 = await conv.acquireConversationLock("lock-c");
  rel4();
});

test("S06 core.run：并发同会话请求在锁内串行，后到请求能看到先到请求的会话记录", async () => {
  resetSessions();
  const h = makeHarness();
  let releaseGate;
  const gate = new Promise((r) => {
    releaseGate = r;
  });
  let inFlight = 0;
  let maxInFlight = 0;
  h.setScript((params, idx) => {
    if (idx === 0) {
      return {
        before: async () => {
          inFlight++;
          maxInFlight = Math.max(maxInFlight, inFlight);
          await gate;
          inFlight--;
        },
        cid: "cid-lock",
        texts: ["一"],
      };
    }
    return { cid: "cid-lock", texts: ["二"] };
  });

  const n1 = await prep([{ role: "user", content: "并发一" }]);
  const n2 = await prep([
    { role: "user", content: "并发一" },
    { role: "assistant", content: "一" },
    { role: "user", content: "并发二" },
  ]);
  const p1 = h.collect({ norm: n1, sessionKey: "hdr:lock" });
  // 等第一个请求真正进入流
  while (h.calls.length < 1) await new Promise((r) => setTimeout(r, 5));
  const p2 = h.collect({ norm: n2, sessionKey: "hdr:lock" });
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(h.calls.length, 1, "第二个请求应被会话锁挡住");
  releaseGate();
  await Promise.all([p1, p2]);
  assert.equal(maxInFlight, 1);
  assert.equal(h.calls.length, 2);
  assert.equal(h.calls[1].conversationId, "cid-lock");
  assert.equal(h.calls[1].text, "并发二", "锁内顺序保证第二跳能命中增量");
});

// ---------- 11. end 后立即 break 仍保存（流式 handler 会这样做） ----------
test("S06 core.run：消费者收到 end 后立即 break（流式 handler 行为）仍保存会话记录", async () => {
  resetSessions();
  const h = makeHarness();
  h.setScript([{ cid: "cid-break", texts: ["好"] }]);
  const n = await prep([{ role: "user", content: "hi" }]);
  const it = run({
    ...n,
    sessionKey: "hdr:break",
    _getCandidates: () => [accA],
    _getAccount: () => accA,
    _streamCompletion: h.streamFn,
    _deleteConversation: () => {},
    _markSuccess: () => {},
    _markFailure: () => {},
  });
  for await (const ev of it) {
    if (ev.type === "end") break;
  }
  const rec = conv.getConversationRecord("hdr:break");
  assert.ok(rec, "break 后 finally 仍应保存记录");
  assert.equal(rec.cid, "cid-break");
  assert.deepEqual(rec.prefixHashes, n.promptPlan.hashes);
});

// ---------- 12. 非流式与工具纠偏重试 ----------
test("S06 非流式 handler：透传 sessionKey/trace；纠偏重试强制 allowSessionReuse=false 且不带旧 cid", async () => {
  resetSessions();
  const runCalls = [];
  async function* fakeRun(args) {
    runCalls.push(args);
    const n = runCalls.length;
    if (n === 1) {
      yield { type: "text", text: "OK" };
      yield { type: "end", reason: "stop" };
      return;
    }
    if (n === 2) {
      // 触发纠偏的失败正文
      yield { type: "text", text: "我这边调用工具的接口出了点问题，无法调用工具。" };
      yield { type: "end", reason: "stop" };
      return;
    }
    yield { type: "text", text: '<tool_call>{"name":"bash","arguments":{"command":"ls"}}</tool_call>' };
    yield { type: "end", reason: "stop" };
  }
  const traceUpdates = [];
  const trace = { update: (p) => traceUpdates.push(p) };

  // 非流式：基础透传
  const res1 = await handleChatCompletions(
    { model: MODEL, stream: false, messages: [{ role: "user", content: "hi" }] },
    { sessionKey: "hdr:nonstream", trace, _run: fakeRun },
  );
  assert.equal(res1.body.choices[0].message.content, "OK");
  assert.equal(runCalls[0].sessionKey, "hdr:nonstream");
  assert.equal(runCalls[0].trace, trace);
  assert.ok(runCalls[0].promptPlan && Array.isArray(runCalls[0].promptPlan.hashes));

  // 非流式：工具纠偏重试
  const res2 = await handleChatCompletions(
    { model: MODEL, stream: false, messages: [{ role: "user", content: "看目录" }], tools: [bashTool] },
    { sessionKey: "hdr:nudge-ns", trace, _run: fakeRun },
  );
  assert.equal(runCalls.length, 3);
  assert.equal(runCalls[1].sessionKey, "hdr:nudge-ns");
  assert.notEqual(runCalls[1].allowSessionReuse, false, "首轮尝试不应禁用复用");
  assert.equal(runCalls[2].allowSessionReuse, false);
  assert.equal(runCalls[2].conversationId, "");
  assert.equal(runCalls[2].sessionKey, "hdr:nudge-ns");
  assert.match(runCalls[2].prompt, /\[工具调用纠偏\]/);
  assert.equal(res2.body.choices[0].finish_reason, "tool_calls");
  assert.equal(res2.body.choices[0].message.tool_calls[0].function.name, "bash");

  // 流式：工具纠偏重试（fakeRun 后续调用按脚本继续）
  runCalls.length = 0;
  let nStream = 0;
  async function* fakeStreamRun(args) {
    runCalls.push(args);
    nStream++;
    if (nStream === 1) {
      yield { type: "text", text: "我这边调用工具的接口临时出了点问题，没法查看你本机文件。" };
      yield { type: "end", reason: "stop" };
    } else {
      yield { type: "text", text: '<tool_call>{"name":"bash","arguments":{"command":"ls"}}</tool_call>' };
      yield { type: "end", reason: "stop" };
    }
  }
  const res3 = await handleChatCompletions(
    { model: MODEL, stream: true, messages: [{ role: "user", content: "看目录" }], tools: [bashTool] },
    { sessionKey: "hdr:nudge-s", trace, _run: fakeStreamRun },
  );
  let sse = "";
  for await (const chunk of res3.sse()) sse += chunk;
  assert.equal(runCalls.length, 2);
  assert.equal(runCalls[1].allowSessionReuse, false);
  assert.equal(runCalls[1].conversationId, "");
  assert.equal(runCalls[1].sessionKey, "hdr:nudge-s");
  assert.match(sse, /"name":"bash"/);
  assert.equal(sse.includes("调用工具的接口临时出了点问题"), false);
});
