import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import assert from "node:assert/strict";
import { test } from "node:test";

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "dob-resilience-test-"));
process.env.DOB_DATA_DIR = tmpDir;
process.env.DOB_MIN_REQUEST_INTERVAL_MS = "0";
process.env.DOB_RISK_COOLDOWN_MS = "60000";
process.env.DOB_RATE_COOLDOWN_MS = "5000";

const { clearStoreCache } = await import("../src/store/db.js");
const {
  upsertAccount,
  getAccount,
  getCandidateAccounts,
  getCooldownInfo,
  getAccountCooldown,
  markAccountFailure,
  markAccountSuccess,
  restoreAccount,
} = await import("../src/store/accounts.js");
const { UpstreamError } = await import("../src/upstream/client.js");
const { consumeSSEEvents, streamCompletion } = await import("../src/upstream/completion.js");
const { paceRequest, resetPacer } = await import("../src/upstream/pacer.js");
const { run } = await import("../src/protocols/core.js");
const { saveModelCache } = await import("../src/config.js");
const { BUILTIN_MODELS } = await import("../src/upstream/models.js");

saveModelCache(BUILTIN_MODELS);

const COOKIES = [{ name: "sessionid", value: "tok_test" }];
const IDENTITY = { deviceId: "dev-1", webId: "web-1", webTabId: "tab-1", userAgent: "Mozilla/5.0" };

function resetAccounts() {
  fs.writeFileSync(
    path.join(tmpDir, "accounts.json"),
    JSON.stringify({ accounts: [], activeId: null, strategy: "credits" }, null, 2),
    "utf8",
  );
  clearStoreCache();
}

function addAccount(id, name = id) {
  return upsertAccount({ id, name, cookies: COOKIES, identity: IDENTITY });
}

test("账号冷却：风控/频控标记冷却并从候选中移除，成功/恢复后解除", () => {
  resetAccounts();
  addAccount("cool-1", "风控号");
  assert.equal(getCandidateAccounts().length, 1);

  markAccountFailure("cool-1", new UpstreamError("rate limited", { code: 710022004 }));
  let acc = getAccount("cool-1");
  assert.equal(acc.status, "ok"); // 状态仍为 ok，靠冷却区分，便于 UI 单独提示
  assert.equal(acc.cooldownKind, "risk");
  assert.ok(acc.cooldownUntil > Date.now());
  assert.match(acc.lastError, /风控验证/);
  assert.deepEqual(getCandidateAccounts(), []);
  assert.equal(getCooldownInfo().kind, "risk");
  assert.equal(getAccountCooldown("cool-1").kind, "risk");

  // 成功调用会解除冷却
  markAccountSuccess("cool-1");
  assert.equal(getAccount("cool-1").cooldownUntil, 0);
  assert.equal(getCandidateAccounts().length, 1);

  // 频控冷却时间更短
  markAccountFailure("cool-1", new UpstreamError("too fast", { code: 710022002 }));
  acc = getAccount("cool-1");
  assert.equal(acc.cooldownKind, "rate");
  const delta = acc.cooldownUntil - Date.now();
  assert.ok(delta > 0 && delta <= 5000);

  // 人工恢复会解除冷却
  restoreAccount("cool-1");
  assert.equal(getAccount("cool-1").cooldownUntil, 0);
  assert.equal(getCandidateAccounts().length, 1);
});

test("streamCompletion: 账号冷却期间直接报错且不打上游", async () => {
  resetAccounts();
  addAccount("cool-2", "冷号");
  markAccountFailure("cool-2", new UpstreamError("rate limited", { code: 710022004 }));
  const acc = getAccount("cool-2");

  let calls = 0;
  const events = [];
  for await (const ev of streamCompletion({
    text: "你好",
    modelKey: "9",
    account: acc,
    _fetch: async () => {
      calls++;
      throw new Error("不应发起上游请求");
    },
  })) {
    events.push(ev);
  }
  assert.equal(calls, 0);
  assert.equal(events.length, 1);
  assert.equal(events[0].type, "error");
  assert.equal(events[0].kind, "risk");
  assert.equal(events[0].code, 710022004);
  assert.match(events[0].message, /冷却中/);
});

test("core.run: 报错信息区分风控/频控语义，不再显示模糊的 rate limited", async () => {
  async function* fakeStream() {
    yield { type: "error", code: 710022004, message: "rate limited", kind: "risk", httpStatus: 503, retryable: false };
  }
  const events = [];
  for await (const ev of run({
    modelKey: "9",
    effort: 4,
    prompt: "hi",
    _getCandidates: () => [{ id: "fake-acc", name: "假号" }],
    _streamCompletion: fakeStream,
    _markSuccess: () => {},
    _markFailure: () => {},
  })) {
    events.push(ev);
  }
  const err = events.find((e) => e.type === "error");
  assert.ok(err);
  assert.equal(err.kind, "risk");
  assert.match(err.message, /风控验证/);
  assert.match(err.message, /豆包工作客户端/);
});

test("core.run: 没有候选账号且账号在冷却时说明恢复时间", async () => {
  resetAccounts();
  addAccount("cool-3", "冷却号");
  markAccountFailure("cool-3", new UpstreamError("rate limited", { code: 710022004 }));

  const events = [];
  for await (const ev of run({ modelKey: "9", effort: 4, prompt: "hi" })) events.push(ev);
  const err = events.find((e) => e.type === "error");
  assert.ok(err);
  assert.equal(err.kind, "risk");
  assert.match(err.message, /风控验证冷却中/);
  assert.match(err.message, /恢复/);
});

test("pacer: 同账号最小间隔排队，间隔为 0 时完全关闭", async () => {
  resetPacer();
  const t0 = Date.now();
  await paceRequest("pace-key", { minIntervalMs: 50, jitterMs: 0 });
  await paceRequest("pace-key", { minIntervalMs: 50, jitterMs: 0 });
  assert.ok(Date.now() - t0 >= 35, "第二次请求应等待最小间隔");

  resetPacer();
  const t1 = Date.now();
  await paceRequest("pace-off", { minIntervalMs: 0, jitterMs: 100 });
  await paceRequest("pace-off", { minIntervalMs: 0, jitterMs: 100 });
  assert.ok(Date.now() - t1 < 30, "间隔为 0 时不应等待");
});

test("consumeSSEEvents: 流提前 EOF 且未收到结束标记时返回 STREAM_TRUNCATED", async () => {
  async function* truncated() {
    yield {
      event: "STREAM_CHUNK",
      data: {
        patch_op: [{
          patch_object: 1,
          patch_value: {
            content_block: [{
              block_type: 10000,
              block_id: "b1",
              is_finish: false,
              content: { text_block: { text: "半截内容" } },
            }],
          },
        }],
      },
    };
  }
  const events = [];
  for await (const ev of consumeSSEEvents(truncated())) events.push(ev);
  const err = events.find((e) => e.type === "error");
  assert.ok(err);
  assert.equal(err.code, "STREAM_TRUNCATED");
  assert.equal(err.kind, "transport");
  assert.equal(err.retryable, true);
  assert.equal(events.some((e) => e.type === "end"), false);
});

function hangingResponse(signal) {
  const stream = new ReadableStream({
    start(controller) {
      const onAbort = () => controller.error(signal.reason || new Error("aborted"));
      if (signal.aborted) onAbort();
      else signal.addEventListener("abort", onAbort, { once: true });
    },
  });
  return new Response(stream, { headers: { "content-type": "text/event-stream" } });
}

test("streamCompletion: 首字超时守卫触发并返回 FIRST_TOKEN_TIMEOUT", async () => {
  const acc = { id: "guard-first", name: "首字超时号", cookies: COOKIES, identity: IDENTITY };
  let calls = 0;
  const events = [];
  for await (const ev of streamCompletion({
    text: "你好",
    modelKey: "9",
    account: acc,
    maxRetries: 0,
    _firstTokenTimeoutMs: 50,
    _stallTimeoutMs: 500,
    _fetch: async (_path, { signal }) => {
      calls++;
      return hangingResponse(signal);
    },
  })) {
    events.push(ev);
  }
  assert.equal(calls, 1);
  const err = events.find((e) => e.type === "error");
  assert.ok(err);
  assert.equal(err.code, "FIRST_TOKEN_TIMEOUT");
  assert.equal(err.kind, "transport");
  assert.equal(err.httpStatus, 504);
});

test("streamCompletion: 已输出正文后中途停滞守卫报 STREAM_STALL 且不重试", async () => {
  const acc = { id: "guard-stall", name: "停滞号", cookies: COOKIES, identity: IDENTITY };
  const encoder = new TextEncoder();
  const firstFrame =
    `event: STREAM_CHUNK\ndata: ${JSON.stringify({
      patch_op: [{
        patch_object: 1,
        patch_value: {
          content_block: [{
            block_type: 10000,
            block_id: "m1",
            is_finish: false,
            content: { text_block: { text: "部分内容" } },
          }],
        },
      }],
    })}\n\n`;

  let calls = 0;
  const events = [];
  for await (const ev of streamCompletion({
    text: "你好",
    modelKey: "9",
    account: acc,
    maxRetries: 2,
    _firstTokenTimeoutMs: 500,
    _stallTimeoutMs: 50,
    _sleep: async () => {},
    _fetch: async (_path, { signal }) => {
      calls++;
      const stream = new ReadableStream({
        start(controller) {
          controller.enqueue(encoder.encode(firstFrame));
          const onAbort = () => controller.error(signal.reason || new Error("aborted"));
          if (signal.aborted) onAbort();
          else signal.addEventListener("abort", onAbort, { once: true });
        },
      });
      return new Response(stream, { headers: { "content-type": "text/event-stream" } });
    },
  })) {
    events.push(ev);
  }

  assert.equal(calls, 1, "已吐出内容后不应重试");
  assert.equal(events.filter((e) => e.type === "text").map((e) => e.text).join(""), "部分内容");
  const err = events.find((e) => e.type === "error");
  assert.ok(err);
  assert.equal(err.code, "STREAM_STALL");
  assert.equal(err.kind, "upstream");
  assert.equal(err.retryable, false);
  assert.equal(events.some((e) => e.type === "end"), false);
});
