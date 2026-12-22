import { test } from "node:test";
import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";

// 隔离临时数据目录，不触碰真实 data/
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "dob-roadmap-test-"));
process.env.DOB_DATA_DIR = tmpDir;
process.env.DOB_MIN_REQUEST_INTERVAL_MS = "0";

const { clearStoreCache } = await import("../src/store/db.js");
const {
  upsertAccount,
  listAccounts,
  getAccount,
  getStrategy,
  setStrategy,
  getCandidateAccounts,
  markAccountSuccess,
  markAccountFailure,
  setAccountCredits,
  restoreAccount,
  getCreditsSummary,
  getActiveAccount,
  setActiveAccount,
  setAccountEnabled,
} = await import("../src/store/accounts.js");
const { UpstreamError, classifyUpstreamError } = await import("../src/upstream/client.js");
const {
  acquireAccountSlot,
  computeBackoffMs,
  buildCompletionBody,
  consumeSSEEvents,
  streamCompletion,
} = await import("../src/upstream/completion.js");
const { run, peekConversationMeta } = await import("../src/protocols/core.js");
const { estimateTokens, buildUsage, makeCompletion } = await import("../src/translate/response.js");
const { handleChatCompletions } = await import("../src/protocols/openai-chat.js");
const { handleResponses } = await import("../src/protocols/openai-responses.js");
const { handleAnthropicMessages } = await import("../src/protocols/anthropic.js");
const { resolveModel, NORMAL_CHAT_MODELS, BUILTIN_MODELS } = await import("../src/upstream/models.js");
const { saveModelCache } = await import("../src/config.js");

// 预置本地模型缓存，确保单测完全离线运行
saveModelCache(BUILTIN_MODELS);

const SAMPLE_COOKIES = [{ name: "sessionid", value: "tok_test" }];
const SAMPLE_IDENTITY = { deviceId: "123456", webId: "654321", webTabId: "tab-1", userAgent: "Mozilla/5.0" };

test("peekConversationMeta: 预读后取消会关闭尚未开始重放的原始流", async () => {
  const controller = new AbortController();
  let closed = false;
  async function* source() {
    try {
      yield { type: "meta", conversationId: "cid-1" };
    } finally {
      closed = true;
    }
  }
  const iter = source();
  const peeked = await peekConversationMeta(iter, { signal: controller.signal });
  assert.equal(peeked.conversationId, "cid-1");
  controller.abort();
  await new Promise((resolve) => setImmediate(resolve));
  const closedOnAbort = closed;
  await iter.return();
  assert.equal(closedOnAbort, true);
});

function resetAccountsFile(obj) {
  fs.writeFileSync(path.join(tmpDir, "accounts.json"), JSON.stringify(obj, null, 2), "utf8");
  clearStoreCache();
}

// ============================================================
// 1. Stage 1: UpstreamError 分类、信号量与退避重试
// ============================================================

test("UpstreamError: 准确分类 auth / risk / rate / exhausted / transport / upstream", () => {
  const authCode = new UpstreamError("bad auth", { code: 710012000 });
  assert.equal(authCode.kind, "auth");
  assert.equal(authCode.httpStatus, 401);
  assert.equal(authCode.retryable, false);

  const authHttp = new UpstreamError("unauthorized", { status: 401 });
  assert.equal(authHttp.kind, "auth");
  assert.equal(authHttp.httpStatus, 401);
  assert.equal(authHttp.retryable, false);

  const authText = new UpstreamError("user invalid error");
  assert.equal(authText.kind, "auth");
  assert.equal(authText.retryable, false);

  const risk = new UpstreamError("滑块验证", { code: 710022004 });
  assert.equal(risk.kind, "risk");
  assert.equal(risk.httpStatus, 503);
  assert.equal(risk.retryable, false);

  const rateCode = new UpstreamError("too fast", { code: 710022002 });
  assert.equal(rateCode.kind, "rate");
  assert.equal(rateCode.httpStatus, 429);
  assert.equal(rateCode.retryable, true);

  const rateHttp = new UpstreamError("HTTP 429", { status: 429 });
  assert.equal(rateHttp.kind, "rate");
  assert.equal(rateHttp.httpStatus, 429);
  assert.equal(rateHttp.retryable, true);

  const exhaustedZh = new UpstreamError("当前积分不足，请充值");
  assert.equal(exhaustedZh.kind, "exhausted");
  assert.equal(exhaustedZh.httpStatus, 429);
  assert.equal(exhaustedZh.retryable, false);

  const exhaustedEn = new UpstreamError("insufficient quota");
  assert.equal(exhaustedEn.kind, "exhausted");
  assert.equal(exhaustedEn.retryable, false);

  const transport = new UpstreamError("fetch failed", { isTransport: true });
  assert.equal(transport.kind, "transport");
  assert.equal(transport.httpStatus, 502);
  assert.equal(transport.retryable, true);

  const other = new UpstreamError("unknown error", { code: 99999 });
  assert.equal(other.kind, "upstream");
  assert.equal(other.httpStatus, 502);
  assert.equal(other.retryable, false);

  assert.equal(classifyUpstreamError({ status: 403 }).kind, "auth");
});

test("acquireAccountSlot: 按账号独立限流并支持排队期间 AbortSignal 取消", async () => {
  // 同一账号 limit=1 串行；不同账号互不阻塞
  const rA1 = await acquireAccountSlot("acc-A", { limit: 1 });
  const rB1 = await acquireAccountSlot("acc-B", { limit: 1 }); // 应立即成功

  let a2Acquired = false;
  const pA2 = acquireAccountSlot("acc-A", { limit: 1 }).then((rel) => {
    a2Acquired = true;
    return rel;
  });

  // 排队等待中的第 3 个请求被取消，应立刻拒绝且不阻塞 pA2
  const ac = new AbortController();
  const pA3 = acquireAccountSlot("acc-A", { limit: 1, signal: ac.signal });
  ac.abort();
  await assert.rejects(pA3, { name: "AbortError" });
  assert.equal(a2Acquired, false);

  rA1();
  const rA2 = await pA2;
  assert.equal(a2Acquired, true);

  rA2();
  rB1();
});

test("streamCompletion: 首字前遭遇 rate / transport 自动指数退避重试", async () => {
  let calls = 0;
  const sleeps = [];
  const fakeAccount = { id: "acc-retry", name: "RetryAcc", cookies: SAMPLE_COOKIES, identity: SAMPLE_IDENTITY };

  const fakeFetch = async () => {
    calls++;
    if (calls === 1) {
      throw new UpstreamError("网络超时", { isTransport: true });
    }
    if (calls === 2) {
      return new Response(JSON.stringify({ code: 710022002, msg: "rate limit" }), {
        status: 429,
        headers: { "content-type": "application/json" },
      });
    }
    const sseBody =
      'event: STREAM_CHUNK\ndata: {"patch_op":[{"patch_object":1,"patch_value":{"content_block":[{"block_type":10000,"block_id":"m1","content":{"text_block":{"text":"重试成功"}},"is_finish":true}]}}]}\n\n' +
      'event: SSE_REPLY_END\ndata: {"end_type":1}\n\n';
    return new Response(sseBody, {
      status: 200,
      headers: { "content-type": "text/event-stream" },
    });
  };

  let text = "";
  for await (const ev of streamCompletion({
    text: "hi",
    modelKey: "9",
    reasoningEffort: 4,
    account: fakeAccount,
    maxRetries: 2,
    _fetch: fakeFetch,
    _sleep: async (ms) => {
      sleeps.push(ms);
    },
  })) {
    if (ev.type === "text") text += ev.text;
  }

  assert.equal(calls, 3);
  assert.equal(sleeps.length, 2);
  assert.equal(text, "重试成功");
  assert.ok(computeBackoffMs(0) >= 1000 && computeBackoffMs(0) <= 1500);
  assert.ok(computeBackoffMs(4) >= 8000 && computeBackoffMs(4) <= 8500);
});

// ============================================================
// 2. Stage 2: 多账号排序、旧版字段兼容与状态管理
// ============================================================

test("accounts.js: 兼容旧版 accounts.json 字段缺失并正确按 credits / round_robin / manual 排序", () => {
  // 模拟旧版无 strategy / credits / lastUsedAt / requests / failures 字段的 accounts.json
  resetAccountsFile({
    activeId: "a1",
    accounts: [
      { id: "a1", name: "账号1", cookies: SAMPLE_COOKIES, identity: SAMPLE_IDENTITY, createdAt: 100, status: "ok" },
      { id: "a2", name: "账号2", cookies: SAMPLE_COOKIES, identity: SAMPLE_IDENTITY, createdAt: 200, status: "ok" },
      { id: "a3", name: "账号3", cookies: SAMPLE_COOKIES, identity: SAMPLE_IDENTITY, createdAt: 300, status: "ok" },
    ],
  });

  // 默认策略应兜底为 credits
  assert.equal(getStrategy(), "credits");
  const listed = listAccounts();
  assert.equal(listed[0].credits, null);
  assert.equal(listed[0].requests, 0);
  assert.equal(listed[0].failures, 0);
  assert.equal(listed[0].cookies, undefined);

  // 设置积分：a2=500, a3=100, a1=null（未查积分排后）
  setAccountCredits("a2", 500, "1 个待领任务");
  setAccountCredits("a3", 100, "");
  assert.deepEqual(
    getCandidateAccounts().map((a) => a.id),
    ["a2", "a3", "a1"],
  );

  // 同分按 lastUsedAt 最早优先
  setAccountCredits("a3", 500, "");
  markAccountSuccess("a2"); // a2 lastUsedAt 变新
  assert.deepEqual(
    getCandidateAccounts().map((a) => a.id),
    ["a3", "a2", "a1"],
  );

  // 切到 round_robin：按 lastUsedAt 最早优先（a1=0, a3=0 -> 按 createdAt a1 在前，a2 最新排最后）
  setStrategy("round_robin");
  assert.deepEqual(
    getCandidateAccounts().map((a) => a.id),
    ["a1", "a3", "a2"],
  );

  // 切到 manual：只返回 activeId（a1）
  setStrategy("manual");
  assert.deepEqual(
    getCandidateAccounts().map((a) => a.id),
    ["a1"],
  );

  // auth 错误标记 invalid，exhausted 错误清零积分并标记 exhausted
  setStrategy("credits");
  markAccountFailure("a1", new UpstreamError("expired", { code: 710012000 }));
  markAccountFailure("a2", new UpstreamError("积分不足"));
  assert.equal(getAccount("a1").status, "invalid");
  assert.equal(getAccount("a2").status, "exhausted");
  assert.equal(getAccount("a2").credits, 0);
  assert.deepEqual(
    getCandidateAccounts().map((a) => a.id),
    ["a3"],
  );

  const summary = getCreditsSummary();
  assert.equal(summary.okCount, 1);
  assert.equal(summary.invalidCount, 1);
  assert.equal(summary.exhaustedCount, 1);
  assert.equal(summary.total, 500);

  // restoreAccount 恢复账号状态
  restoreAccount("a1");
  assert.equal(getAccount("a1").status, "ok");
  assert.equal(getAccount("a1").failures, 0);

  // setAccountCredits 设置 > 0 自动恢复 exhausted
  setAccountCredits("a2", 200);
  assert.equal(getAccount("a2").status, "ok");
  assert.equal(getAccount("a2").credits, 200);
});

test("accounts.js: 禁用账号不参与候选/汇总/当前账号，重新启用后可恢复使用", () => {
  resetAccountsFile({
    activeId: "b1",
    accounts: [
      { id: "b1", name: "账号1", cookies: SAMPLE_COOKIES, identity: SAMPLE_IDENTITY, createdAt: 100, status: "ok", credits: 500 },
      { id: "b2", name: "账号2", cookies: SAMPLE_COOKIES, identity: SAMPLE_IDENTITY, createdAt: 200, status: "ok", credits: 400 },
      { id: "b3", name: "账号3", cookies: SAMPLE_COOKIES, identity: SAMPLE_IDENTITY, createdAt: 300, status: "ok", credits: 300 },
    ],
  });
  setStrategy("credits");
  assert.deepEqual(
    getCandidateAccounts().map((a) => a.id),
    ["b1", "b2", "b3"],
  );
  assert.equal(getAccount("b1").enabled, true);

  // 禁用非当前账号 b2：不再进入候选，也不计入可用/积分汇总
  setAccountEnabled("b2", false);
  assert.equal(getAccount("b2").enabled, false);
  assert.deepEqual(
    getCandidateAccounts().map((a) => a.id),
    ["b1", "b3"],
  );
  let summary = getCreditsSummary();
  assert.equal(summary.enabledCount, 2);
  assert.equal(summary.disabledCount, 1);
  assert.equal(summary.okCount, 2);
  assert.equal(summary.total, 800);

  // 禁用当前账号 b1：activeId 自动切到首个启用账号 b3
  setAccountEnabled("b1", false);
  assert.equal(getActiveAccount().id, "b3");
  assert.deepEqual(
    getCandidateAccounts().map((a) => a.id),
    ["b3"],
  );
  assert.throws(() => setActiveAccount("b2"), /禁用/);

  // manual 策略也只使用启用的 active 账号
  setStrategy("manual");
  assert.deepEqual(
    getCandidateAccounts().map((a) => a.id),
    ["b3"],
  );

  // 重新启用 b2 后可设为当前
  setAccountEnabled("b2", true);
  setActiveAccount("b2");
  assert.equal(getActiveAccount().id, "b2");

  // 全部禁用后无 active、无候选、无可用积分
  setAccountEnabled("b2", false);
  setAccountEnabled("b3", false);
  assert.equal(getActiveAccount(), null);
  assert.deepEqual(getCandidateAccounts(), []);
  summary = getCreditsSummary();
  assert.equal(summary.enabledCount, 0);
  assert.equal(summary.disabledCount, 3);
  assert.equal(summary.total, 0);
});

// ============================================================
// 3. Stage 2: 多账号故障转移（Failover）
// ============================================================

test("core.run: 首字前遇到 auth(710012000) / risk(710022004) / exhausted 自动切号并标记状态", async () => {
  const candidates = [
    { id: "acc-auth", name: "AuthBad" },
    { id: "acc-risk", name: "RiskBad" },
    { id: "acc-exh", name: "ExhaustedBad" },
    { id: "acc-good", name: "GoodOne" },
  ];
  const failures = [];
  const successes = [];

  async function* mockStream({ account }) {
    if (account.id === "acc-auth") {
      yield { type: "error", code: 710012000, message: "user invalid", kind: "auth", httpStatus: 401, retryable: false };
      return;
    }
    if (account.id === "acc-risk") {
      throw new UpstreamError("触发风控", { code: 710022004 });
    }
    if (account.id === "acc-exh") {
      yield { type: "error", code: null, message: "积分额度不足", kind: "exhausted", httpStatus: 429, retryable: false };
      return;
    }
    yield { type: "meta", conversationId: "cid-good" };
    yield { type: "text", text: "来自 GoodOne 的回复" };
    yield { type: "end", reason: "stop", conversationId: "cid-good" };
  }

  let out = "";
  let gotError = null;
  for await (const ev of run({
    modelKey: "9",
    effort: 4,
    prompt: "hello",
    _getCandidates: () => candidates,
    _streamCompletion: mockStream,
    _markSuccess: (id) => successes.push(id),
    _markFailure: (id, err) => failures.push({ id, kind: err.kind }),
  })) {
    if (ev.type === "text") out += ev.text;
    if (ev.type === "error") gotError = ev;
  }

  assert.equal(gotError, null);
  assert.equal(out, "来自 GoodOne 的回复");
  assert.deepEqual(failures, [
    { id: "acc-auth", kind: "auth" },
    { id: "acc-risk", kind: "risk" },
    { id: "acc-exh", kind: "exhausted" },
  ]);
  assert.deepEqual(successes, ["acc-good"]);
});

test("core.run: 吐出部分正文后报错不切换账号，直接返回错误", async () => {
  const candidates = [
    { id: "acc-a", name: "A" },
    { id: "acc-b", name: "B" },
  ];
  const tried = [];
  const successes = [];
  const failures = [];

  async function* mockStream({ account }) {
    tried.push(account.id);
    yield { type: "text", text: "半截内容" };
    yield { type: "error", code: 710022002, message: "中途限流", kind: "rate", httpStatus: 429, retryable: true };
  }

  let out = "";
  let gotError = null;
  for await (const ev of run({
    modelKey: "9",
    effort: 4,
    prompt: "hello",
    _getCandidates: () => candidates,
    _streamCompletion: mockStream,
    _markSuccess: (id) => successes.push(id),
    _markFailure: (id, err) => failures.push({ id, kind: err.kind }),
  })) {
    if (ev.type === "text") out += ev.text;
    if (ev.type === "error") gotError = ev;
  }

  assert.deepEqual(tried, ["acc-a"]); // 绝不能尝试 acc-b
  assert.deepEqual(successes, ["acc-a"]);
  assert.equal(failures.length, 0);
  assert.equal(out, "半截内容");
  assert.ok(gotError);
  assert.equal(gotError.httpStatus, 429);
});

// ============================================================
// 4. Stage 3: SSE 提前收尾、Thinking 提取与 gateway-error
// ============================================================

test("consumeSSEEvents: end_type===1 提前中止并保留 conversationId，同时提取去重后的 thinking(10040)", async () => {
  let trailingRead = false;
  async function* fakeEvents() {
    yield { event: "SSE_ACK", data: { ack_client_meta: { conversation_id: "cid-early-1", section_id: "sec-1" } } };
    // STREAM_MSG_NOTIFY 里的思考块
    yield {
      event: "STREAM_MSG_NOTIFY",
      data: {
        meta: { message_id: "msg-1" },
        content: {
          content_block: [
            { block_type: 10040, content: { thinking_block: { streaming_title: "正在理解问题" } } },
          ],
        },
      },
    };
    // STREAM_CHUNK 中重复下发同一思考标题（应去重）
    yield {
      event: "STREAM_CHUNK",
      data: {
        patch_op: [
          {
            patch_object: 1,
            patch_value: {
              content_block: [
                { block_type: 10040, content: { thinking_block: { streaming_title: "正在理解问题" } } },
                { block_type: 10040, content: { thinking_block: { finish_title: "正在整理答案" } } },
                { block_type: 10000, block_id: "b1", content: { text_block: { text: "最终答复" } }, is_finish: true },
              ],
            },
          },
        ],
      },
    };
    yield { event: "SSE_REPLY_END", data: { end_type: 1, msg_finish_attr: { msgid: "msg-final" } } };
    // 以下尾部事件不应再被消费
    trailingRead = true;
    yield { event: "SSE_REPLY_END", data: { end_type: 3 } };
  }

  const reasonings = [];
  let text = "";
  let endEv = null;
  for await (const ev of consumeSSEEvents(fakeEvents())) {
    if (ev.type === "reasoning") reasonings.push(ev.text);
    if (ev.type === "text") text += ev.text;
    if (ev.type === "end") endEv = ev;
  }

  assert.equal(trailingRead, false);
  assert.deepEqual(reasonings, ["正在理解问题", "正在整理答案"]);
  assert.equal(text, "最终答复");
  assert.ok(endEv);
  assert.equal(endEv.conversationId, "cid-early-1");
  assert.equal(endEv.messageId, "msg-final");
});

test("consumeSSEEvents: 正确处理 gateway-error 并分类错误语义", async () => {
  async function* fakeEvents() {
    yield { event: "gateway-error", data: { code: 710012000, message: "user invalid" } };
  }
  const events = [];
  for await (const ev of consumeSSEEvents(fakeEvents())) events.push(ev);
  assert.equal(events.length, 1);
  assert.equal(events[0].type, "error");
  assert.equal(events[0].kind, "auth");
  assert.equal(events[0].httpStatus, 401);
  assert.equal(events[0].retryable, false);
});

// ============================================================
// 5. Stage 3: Token 估算、include_usage 与三协议 usage
// ============================================================

test("estimateTokens 与 buildUsage: 按 CJK=1 / 其他 ceil(n/4) 计算", () => {
  assert.equal(estimateTokens(""), 0);
  assert.equal(estimateTokens("你好世界"), 4); // 4 CJK
  assert.equal(estimateTokens("hello"), 2); // ceil(5/4)=2
  assert.equal(estimateTokens("你好hello"), 4); // 2 CJK + ceil(5/4)=2
  const u = buildUsage("你好", "world");
  assert.deepEqual(u, { prompt_tokens: 2, completion_tokens: 2, total_tokens: 4 });

  const comp = makeCompletion({ id: "c1", model: "m", created: 1, content: "ok", reasoningContent: "思路", usage: u });
  assert.equal(comp.choices[0].message.reasoning_content, "思路");
  assert.deepEqual(comp.usage, u);
});

test("handleChatCompletions: stream_options.include_usage 输出 choices:[] usage 帧并转发 reasoning_content", async () => {
  async function* fakeRun() {
    yield { type: "meta", conversationId: "cid-u1" };
    yield { type: "reasoning", text: "分析题目" };
    yield { type: "reasoning", text: "得出结论" };
    yield { type: "text", text: "答案是42" };
    yield { type: "end", reason: "stop", conversationId: "cid-u1" };
  }

  const res = await handleChatCompletions(
    {
      model: "doubao-fast",
      messages: [{ role: "user", content: "生命的意义是什么" }],
      stream: true,
      stream_options: { include_usage: true },
    },
    { keepConversation: true, _run: fakeRun },
  );

  assert.equal(res.stream, true);
  assert.equal(res.conversationId, "cid-u1");

  const frames = [];
  for await (const chunk of res.sse()) {
    const line = chunk.trim();
    if (line.startsWith("data: ")) frames.push(line.slice(6));
  }

  assert.equal(frames[frames.length - 1], "[DONE]");
  const parsed = frames.slice(0, -1).map((s) => JSON.parse(s));

  // 倒数第二条应为 finish_reason=stop，最后一条 JSON 应为 choices=[] 且带 usage
  const usageFrame = parsed[parsed.length - 1];
  const finishFrame = parsed[parsed.length - 2];
  assert.equal(finishFrame.choices[0].finish_reason, "stop");
  assert.deepEqual(usageFrame.choices, []);
  assert.ok(usageFrame.usage.prompt_tokens > 0);
  assert.ok(usageFrame.usage.completion_tokens > 0);
  assert.equal(usageFrame.usage.total_tokens, usageFrame.usage.prompt_tokens + usageFrame.usage.completion_tokens);

  // reasoning_content 帧存在且拼接正确
  const reasonDeltas = parsed.map((p) => p.choices?.[0]?.delta?.reasoning_content).filter(Boolean);
  assert.equal(reasonDeltas.join(""), "分析题目\n得出结论");
});

test("handleResponses 与 handleAnthropicMessages: 返回估算后的非零 usage", async () => {
  async function* fakeRun() {
    yield { type: "text", text: "你好世界" };
    yield { type: "end", reason: "stop" };
  }

  const rResp = await handleResponses(
    { model: "doubao-fast", input: "测试输入" },
    { _run: fakeRun },
  );
  assert.equal(rResp.body.usage.input_tokens, 4);
  assert.equal(rResp.body.usage.output_tokens, 4);
  assert.equal(rResp.body.usage.total_tokens, 8);

  const aResp = await handleAnthropicMessages(
    { model: "doubao-fast", messages: [{ role: "user", content: "测试输入" }] },
    { _run: fakeRun },
  );
  assert.equal(aResp.body.usage.input_tokens, 4);
  assert.equal(aResp.body.usage.output_tokens, 4);
});

// ============================================================
// 6. Stage 4: 普通对话模式与会话复用
// ============================================================

test("Stage 4: NORMAL_CHAT_MODELS 解析与 buildCompletionBody(agentMode=2 & conversationId)", async () => {
  assert.equal(NORMAL_CHAT_MODELS.length, 2);
  const fast = await resolveModel("doubao-fast");
  assert.equal(fast.key, "doubao-fast");
  assert.equal(fast.model.modelItemKey, "0");
  assert.equal(fast.model.agentMode, 2);

  const bodyNormal = buildCompletionBody({
    text: "Hello",
    modelKey: fast.model.modelItemKey,
    reasoningEffort: 0,
    itemId: fast.model.itemId,
    agentMode: fast.model.agentMode,
    modeId: fast.model.modeId,
    conversationMode: fast.model.conversationMode,
    modelExtraParams: fast.model.modelExtraParams,
  });
  assert.equal(bodyNormal.option.agent_mode, 2);
  assert.equal(bodyNormal.option.need_deep_think, 0);
  assert.equal(bodyNormal.option.model_config.model_item_key, "0");
  assert.equal(bodyNormal.option.aggregate_params.conversation_mode, "1");
  assert.equal(bodyNormal.option.aggregate_params.mode_id, "1");
  assert.equal(bodyNormal.option.need_create_conversation, true);

  // 会话复用
  const bodyReuse = buildCompletionBody({
    text: "继续上一句",
    modelKey: "0",
    reasoningEffort: 0,
    agentMode: 2,
    conversationId: "38458669493789698",
  });
  assert.equal(bodyReuse.client_meta.conversation_id, "38458669493789698");
  assert.equal(bodyReuse.option.need_create_conversation, false);
});
