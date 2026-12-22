import { EventEmitter, once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import assert from "node:assert/strict";
import { after, test } from "node:test";

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "dob-server-test-"));
process.env.DOB_DATA_DIR = dataDir;
process.env.DOB_AUTO_DELETE_CONVERSATION = "false";
process.env.DOB_MAX_CONCURRENCY = "1";
process.env.DOB_MIN_REQUEST_INTERVAL_MS = "0";
const fetchGateway = globalThis.fetch;

const { saveModelCache } = await import("../src/config.js");
const { createServer } = await import("../src/server.js");
const { upsertAccount } = await import("../src/store/accounts.js");
const { createKey } = await import("../src/store/apikeys.js");
const { BUILTIN_MODELS } = await import("../src/upstream/models.js");

after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
saveModelCache(BUILTIN_MODELS);
upsertAccount({
  id: "test-account",
  cookies: [{ name: "sessionid", value: "test-session" }],
  identity: { deviceId: "123", userAgent: "test" },
});
const { key } = createKey();
const sseHeaders = { "Content-Type": "text/event-stream" };
const ackFrame = 'event: SSE_ACK\ndata: {"ack_client_meta":{"conversation_id":"cid-1"}}\n\n';
const endFrame = 'event: SSE_REPLY_END\ndata: {"end_type":1}\n\n';

async function startGateway(t) {
  const server = createServer();
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise((resolve) => {
    server.close(resolve);
    server.closeAllConnections();
  }));
  return { server, url: `http://127.0.0.1:${server.address().port}` };
}

function post(url, payload, { signal, reuse = false } = {}) {
  const headers = { "Content-Type": "application/json", Authorization: `Bearer ${key}` };
  if (reuse) headers["x-doubao-conversation-id"] = "new";
  return fetchGateway(url, {
    method: "POST",
    headers,
    body: JSON.stringify(payload),
    signal,
  });
}

const messages = [{ role: "user", content: "你好" }];

test("HTTP 流式请求断开后取消上游，并释放唯一的账号并发槽", { timeout: 5000 }, async (t) => {
  const { url } = await startGateway(t);
  const events = new EventEmitter();
  let calls = 0;
  const upstream = t.mock.method(globalThis, "fetch", async (_url, { signal }) => {
    if (++calls > 1) return new Response(endFrame, { headers: sseHeaders });
    const stream = new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(ackFrame));
        signal.addEventListener("abort", () => {
          controller.error(signal.reason);
          events.emit("upstream-aborted");
        }, { once: true });
      },
    });
    return new Response(stream, { headers: sseHeaders });
  });
  const endpoint = `${url}/v1/chat/completions`;
  const client = new AbortController();
  const response = await post(endpoint, { stream: true, messages }, { signal: client.signal, reuse: true });
  assert.equal(response.headers.get("x-doubao-conversation-id"), "cid-1");
  const aborted = once(events, "upstream-aborted", { signal: AbortSignal.timeout(1500) });
  client.abort();
  await aborted;

  const next = await post(endpoint, { stream: true, messages }, { signal: AbortSignal.timeout(1500) });
  assert.match(await next.text(), /data: \[DONE\]/);
  assert.equal(upstream.mock.callCount(), 2);
});

test("HTTP SSE 写入背压时暂停读流，收到 drain 后继续", { timeout: 5000 }, async (t) => {
  const { server, url } = await startGateway(t);
  const upstream = t.mock.method(globalThis, "fetch", async () => new Response(endFrame, { headers: sseHeaders }));
  let downstream;
  server.prependOnceListener("request", (_req, res) => {
    downstream = res;
    const write = res.write;
    res.write = function (...args) {
      res.write = write;
      write.apply(this, args);
      return false;
    };
  });

  const response = await post(`${url}/v1/chat/completions`, { stream: true, messages });
  assert.equal(upstream.mock.callCount(), 0);
  downstream.emit("drain");
  assert.match(await response.text(), /data: \[DONE\]/);
  assert.equal(upstream.mock.callCount(), 1);
});

test("三套 HTTP 协议均可返回 SSE、JSON 和复用会话头", { timeout: 5000 }, async (t) => {
  const { url } = await startGateway(t);
  const block = { block_type: 10000, is_finish: true, content: { text_block: { text: "测试回答" } } };
  const textFrame = `event: STREAM_MSG_NOTIFY\ndata: ${JSON.stringify({ content_block: [block] })}\n\n`;
  t.mock.method(globalThis, "fetch", async () => new Response(ackFrame + textFrame + endFrame, { headers: sseHeaders }));

  const protocols = [
    ["/v1/chat/completions", { messages }, /data: \[DONE\]/, (body) => body.choices[0].message.content],
    ["/v1/responses", { input: "你好" }, /event: response\.completed/, (body) => body.output[0].content[0].text],
    ["/v1/messages", { messages }, /event: message_stop/, (body) => body.content[0].text],
  ];
  for (const [endpoint, payload, terminalFrame, readText] of protocols) {
    const streamed = await post(url + endpoint, { ...payload, stream: true }, { reuse: true });
    assert.equal(streamed.status, 200, endpoint);
    assert.equal(streamed.headers.get("x-doubao-conversation-id"), "cid-1", endpoint);
    const frames = await streamed.text();
    assert.match(frames, /测试回答/, endpoint);
    assert.match(frames, terminalFrame, endpoint);

    const json = await post(url + endpoint, payload, { reuse: true });
    assert.equal(json.status, 200, endpoint);
    assert.equal(json.headers.get("x-doubao-conversation-id"), "cid-1", endpoint);
    assert.equal(readText(await json.json()), "测试回答", endpoint);
  }
});

test("HTTP 静态资源和 SPA 路由可直接访问", async (t) => {
  const { url } = await startGateway(t);
  const asset = await fetchGateway(`${url}/app.js`);
  assert.equal(asset.status, 200);
  assert.match(asset.headers.get("content-type"), /^application\/javascript/);
  await asset.text();

  const page = await fetchGateway(`${url}/overview`);
  assert.equal(page.status, 200);
  assert.match(await page.text(), /<html/i);
});
