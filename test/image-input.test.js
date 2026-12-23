import test from "node:test";
import assert from "node:assert/strict";
import sharp from "sharp";
import {
  parseDataUrl,
  decodeBase64Image,
  sniffImage,
  extractImages,
  ImageError,
} from "../src/translate/media.js";
import { normalizeImage } from "../src/upstream/image.js";
import {
  loadImageBytes,
  uploadImage,
  prepareAttachments,
  clearImageCache,
  isPrivateAddress,
} from "../src/upstream/upload.js";
import { buildCompletionBody } from "../src/upstream/completion.js";
import { run, anthropicToMessages, responsesToMessages } from "../src/protocols/core.js";
import { buildPromptPlan } from "../src/translate/request.js";

const smallPng = await sharp({
  create: { width: 100, height: 80, channels: 3, background: { r: 20, g: 90, b: 200 } },
})
  .png()
  .toBuffer();
const alphaPng = await sharp({
  create: { width: 100, height: 80, channels: 4, background: { r: 255, g: 0, b: 0, alpha: 0.5 } },
})
  .png()
  .toBuffer();
const bigJpeg = await sharp({
  create: { width: 3000, height: 2000, channels: 3, background: { r: 20, g: 90, b: 200 } },
})
  .jpeg({ quality: 92 })
  .toBuffer();
const smallDataUrl = `data:image/png;base64,${smallPng.toString("base64")}`;

test("media: parseDataUrl 解析与拒绝非法类型", () => {
  const parsed = parseDataUrl(smallDataUrl);
  assert.equal(parsed.mediaType, "image/png");
  assert.match(parsed.data, /^[A-Za-z0-9+/=]+$/);
  assert.throws(() => parseDataUrl("data:image/svg+xml;base64,PHN2Zz4="), (e) => e.code === "IMAGE_UNSUPPORTED_FORMAT");
  assert.throws(() => parseDataUrl("data:image/png,notbase64"), (e) => e.code === "IMAGE_INVALID_DATA");
  assert.throws(() => parseDataUrl("data:image/png;base64,"), (e) => e.code === "IMAGE_INVALID_DATA");
});

test("media: decodeBase64Image 校验与大小上限", () => {
  const buf = decodeBase64Image(smallPng.toString("base64"));
  assert.equal(buf.length, smallPng.length);
  assert.throws(() => decodeBase64Image("not base64 !!!"), (e) => e.code === "IMAGE_INVALID_DATA");
  assert.throws(
    () => decodeBase64Image(smallPng.toString("base64"), { maxBytes: 10 }),
    (e) => e.code === "IMAGE_TOO_LARGE" && e.httpStatus === 413,
  );
});

test("media: sniffImage 识别 magic number 并拒绝 SVG/伪装内容", () => {
  assert.equal(sniffImage(smallPng), "png");
  assert.equal(sniffImage(bigJpeg), "jpeg");
  assert.throws(() => sniffImage(Buffer.from("<svg></svg>")), (e) => e.code === "IMAGE_UNSUPPORTED_FORMAT");
  assert.throws(() => sniffImage(Buffer.from("hello world")), (e) => e.code === "IMAGE_UNSUPPORTED_FORMAT");
});

test("media: extractImages 只抽最后一条 user 消息，历史图片计数；超限报错", () => {
  const messages = [
    { role: "system", content: "sys" },
    {
      role: "user",
      content: [
        { type: "text", text: "历史" },
        { type: "image_url", image_url: { url: smallDataUrl } },
      ],
    },
    { role: "assistant", content: "ok" },
    {
      role: "user",
      content: [
        { type: "text", text: "现在" },
        { type: "image_url", image_url: { url: smallDataUrl } },
        { type: "input_image", image_url: "https://example.com/a.png" },
      ],
    },
  ];
  const { images, historyImageCount, imageKeys } = extractImages(messages, { maxCount: 8 });
  assert.equal(images.length, 2);
  assert.equal(historyImageCount, 1);
  assert.equal(images[0].source.kind, "data");
  assert.equal(images[1].source.kind, "url");
  assert.equal(images[0].messageIndex, 3);
  assert.equal(imageKeys.size, 2);
  assert.throws(() => extractImages(messages, { maxCount: 1 }), (e) => e.code === "IMAGE_LIMIT_EXCEEDED");

  assert.throws(
    () =>
      extractImages([
        { role: "user", content: [{ type: "image_url", image_url: { url: "file:///etc/passwd" } }] },
      ]),
    (e) => e.code === "IMAGE_FETCH_FAILED" && e.httpStatus === 400,
  );
});

test("converter: Anthropic image 块与 Responses input_image 保留为结构化图片", () => {
  const anthropicMsgs = anthropicToMessages({
    system: "sys",
    messages: [
      {
        role: "user",
        content: [
          { type: "text", text: "看图" },
          { type: "image", source: { type: "base64", media_type: "image/png", data: smallPng.toString("base64") } },
          { type: "image", source: { type: "url", url: "https://example.com/x.png" } },
        ],
      },
    ],
  });
  const user = anthropicMsgs.find((m) => m.role === "user");
  assert.ok(Array.isArray(user.content));
  const imgs = user.content.filter((p) => p.type === "image_url");
  assert.equal(imgs.length, 2);
  assert.equal(imgs[0].image_url.url, smallDataUrl);
  assert.equal(imgs[1].image_url.url, "https://example.com/x.png");
  const extracted = extractImages(anthropicMsgs);
  assert.equal(extracted.images.length, 2);

  const responsesMsgs = responsesToMessages({
    input: [
      {
        role: "user",
        content: [
          { type: "input_text", text: "看图" },
          { type: "input_image", image_url: "https://example.com/y.png" },
        ],
      },
    ],
  });
  const rUser = responsesMsgs.find((m) => m.role === "user");
  assert.ok(Array.isArray(rUser.content));
  assert.equal(extractImages(responsesMsgs).images.length, 1);
  assert.equal(extractImages(responsesMsgs).images[0].source.url, "https://example.com/y.png");

  // 纯文本转换结果保持原样（仍是字符串）
  const textOnly = anthropicToMessages({ messages: [{ role: "user", content: [{ type: "text", text: "纯文本" }] }] });
  assert.equal(textOnly[0].content, "纯文本");
  const textOnlyResp = responsesToMessages({ input: [{ role: "user", content: [{ type: "input_text", text: "纯文本" }] }] });
  assert.equal(textOnlyResp[0].content, "纯文本");
});

test("image: normalizeImage 缩放、保透明、不放大、目标体积与损坏拒绝", async () => {
  const big = await normalizeImage(bigJpeg, { maxEdge: 1568, targetBytes: 1258291 });
  assert.equal(big.width, 1568);
  assert.equal(big.height, 1045);
  assert.equal(big.format, "jpeg");
  assert.ok(big.buffer.length <= 1258291);
  assert.equal(big.resized, true);

  const small = await normalizeImage(smallPng, { maxEdge: 1568, targetBytes: 1258291 });
  assert.equal(small.width, 100);
  assert.equal(small.height, 80);
  assert.equal(small.format, "jpeg");

  const alpha = await normalizeImage(alphaPng, { maxEdge: 1568, targetBytes: 1258291 });
  assert.equal(alpha.format, "png");
  assert.equal(alpha.width, 100);
  assert.equal(sniffImage(alpha.buffer), "png");

  // 目标体积压得很小：继续降质/缩小直至达标或报错
  const pressed = await normalizeImage(bigJpeg, { maxEdge: 1568, targetBytes: 12000 });
  assert.ok(pressed.buffer.length <= 12000);

  const corrupt = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from("broken")]);
  await assert.rejects(() => normalizeImage(corrupt), (e) => e.code === "IMAGE_INVALID_DATA");
});

test("upload: SSRF 地址判断与远程 URL 拦截", async () => {
  assert.equal(isPrivateAddress("127.0.0.1"), true);
  assert.equal(isPrivateAddress("10.0.0.5"), true);
  assert.equal(isPrivateAddress("169.254.169.254"), true);
  assert.equal(isPrivateAddress("192.168.1.1"), true);
  assert.equal(isPrivateAddress("::1"), true);
  assert.equal(isPrivateAddress("::ffff:127.0.0.1"), true);
  assert.equal(isPrivateAddress("8.8.8.8"), false);

  for (const url of ["http://127.0.0.1/a.png", "http://localhost/a.png", "http://169.254.169.254/latest", "file:///etc/passwd"]) {
    await assert.rejects(
      () => loadImageBytes({ kind: "url", url }),
      (e) => e.code === "IMAGE_FETCH_FAILED" && e.httpStatus === 400,
    );
  }
});

test("upload: loadImageBytes data URL 解码与上限", async () => {
  const bytes = await loadImageBytes({ kind: "data", mediaType: "image/png", data: smallPng.toString("base64") }, { maxBytes: 1024 * 1024 });
  assert.deepEqual(bytes, smallPng);
  await assert.rejects(
    () => loadImageBytes({ kind: "data", mediaType: "image/png", data: smallPng.toString("base64") }, { maxBytes: 8 }),
    (e) => e.code === "IMAGE_TOO_LARGE",
  );
});

test("upload: uploadImage 两步上传与错误分类（mock fetch）", async () => {
  const account = {
    id: "acc-1",
    cookies: [
      { name: "sessionid", value: "s" },
      { name: "passport_csrf_token", value: "csrf123" },
    ],
    identity: { deviceId: "d1", webId: "w1", webTabId: "t1", userAgent: "UA" },
  };
  const calls = [];
  const okFetch = async (url, opts) => {
    calls.push({ url: String(url), opts });
    if (String(url).includes("/samantha/pages/upload_image")) {
      return { status: 200, text: async () => JSON.stringify({ code: 0, data: { uri: "pages_upload_image_x.png", url: "https://cdn/x.png" } }) };
    }
    return {
      status: 200,
      text: async () =>
        JSON.stringify({
          code: 0,
          data: { file_urls: [{ uri: "ocean-cloud-tos/pages_upload_image_x.png", main_url: "https://cdn/full.png" }] },
        }),
    };
  };
  const result = await uploadImage(Buffer.from("img"), {
    account,
    width: 640,
    height: 360,
    format: "png",
    filename: "image-1.png",
    _fetch: okFetch,
  });
  assert.equal(result.uri, "ocean-cloud-tos/pages_upload_image_x.png");
  assert.equal(result.cdnUrl, "https://cdn/full.png");
  assert.equal(result.width, 640);
  assert.equal(calls.length, 2);
  assert.match(calls[0].url, /\/samantha\/pages\/upload_image\?/);
  assert.match(calls[1].url, /\/alice\/message\/get_file_url\?/);
  assert.equal(calls[0].opts.headers.Cookie.includes("sessionid=s"), true);
  assert.equal(calls[0].opts.headers["x-tt-passport-csrf-token"], "csrf123");
  const secondBody = JSON.parse(calls[1].opts.body);
  assert.deepEqual(secondBody.uris, ["pages_upload_image_x.png"]);
  assert.equal(secondBody.type, "image");

  const riskFetch = async () => ({ status: 200, text: async () => JSON.stringify({ code: 710022004, msg: "risk" }) });
  await assert.rejects(
    () => uploadImage(Buffer.from("img"), { account, format: "png", _fetch: riskFetch }),
    (e) => e.kind === "risk",
  );
  const badFetch = async () => ({ status: 500, text: async () => JSON.stringify({ code: 123, msg: "boom" }) });
  await assert.rejects(
    () => uploadImage(Buffer.from("img"), { account, format: "png", _fetch: badFetch }),
    (e) => e.code === "IMAGE_UPLOAD_FAILED" && e.httpStatus === 502,
  );
});

test("upload: prepareAttachments 缓存命中与并发去重", async () => {
  clearImageCache();
  const account = { id: "acc-cache" };
  let uploads = 0;
  const deps = {
    loadImage: async () => smallPng,
    normalize: async () => ({ buffer: Buffer.from("normalized-bytes"), width: 100, height: 80, format: "png", resized: true }),
    upload: async () => {
      uploads += 1;
      await new Promise((r) => setTimeout(r, 10));
      return { uri: `ocean-cloud-tos/u-${uploads}.png`, cdnUrl: "https://cdn/u.png", width: 100, height: 80, format: "png", filename: "image-1.png" };
    },
  };
  const imgs = [{ source: { kind: "data", mediaType: "image/png", data: "x" } }];
  const [a, b] = await Promise.all([
    prepareAttachments(imgs, account, deps),
    prepareAttachments(imgs, account, deps),
  ]);
  assert.equal(uploads, 1);
  assert.equal(a.attachments.length, 1);
  assert.equal(a.attachments[0].uri, b.attachments[0].uri);
  assert.equal(a.stats.uploaded + b.stats.uploaded, 1);
  assert.equal(a.stats.cached + b.stats.cached, 1);

  const c = await prepareAttachments(imgs, account, deps);
  assert.equal(uploads, 1);
  assert.equal(c.stats.cached, 1);
  clearImageCache();
});

test("completion: buildCompletionBody 附件块位于文本块前，无附件行为不变", () => {
  const base = {
    text: "看图",
    modelKey: "person-kimi-k3-1-pro-261111",
    reasoningEffort: 5,
    itemId: 0,
    agentMode: 1,
    modeId: "3",
    conversationMode: "office",
  };
  const plain = buildCompletionBody(base);
  assert.equal(plain.messages[0].content_block.length, 1);
  assert.equal(plain.messages[0].content_block[0].block_type, 10000);

  const withImg = buildCompletionBody({
    ...base,
    attachments: [
      { uri: "ocean-cloud-tos/a.png", cdnUrl: "https://cdn/a.png", width: 640, height: 360, format: "png", filename: "image-1.png" },
    ],
  });
  assert.equal(withImg.messages[0].content_block.length, 2);
  const block = withImg.messages[0].content_block[0];
  assert.equal(block.block_type, 10052);
  assert.equal(block.content.attachment_block.attachments[0].type, 1);
  assert.equal(block.content.attachment_block.attachments[0].image.uri, "ocean-cloud-tos/a.png");
  assert.equal(block.content.attachment_block.attachments[0].image.image_ori.width, 640);
  assert.equal(block.content.attachment_block.attachments[0].image.image_ori.height, 360);
  assert.equal(withImg.messages[0].content_block[1].block_type, 10000);
});

test("request: buildPromptPlan 把图片摘要混入对应用户输入哈希", () => {
  const mk = (data) => [
    { role: "user", content: [{ type: "text", text: "这是什么" }, { type: "image_url", image_url: { url: `data:image/png;base64,${data}` } }] },
  ];
  const m1 = mk(smallPng.toString("base64"));
  const { imageKeys: k1 } = extractImages(m1);
  const plan1 = buildPromptPlan(m1, { imageKeys: k1 });
  const plan1b = buildPromptPlan(m1, { imageKeys: extractImages(m1).imageKeys });
  assert.deepEqual(plan1.hashes, plan1b.hashes);

  const other = Buffer.from(smallPng).fill(1, 10);
  const m2 = mk(other.toString("base64"));
  const plan2 = buildPromptPlan(m2, { imageKeys: extractImages(m2).imageKeys });
  assert.notEqual(plan1.hashes[1], plan2.hashes[1]);

  // 纯文本：不传 imageKeys 时与旧哈希一致（sha256(role\0text)）
  const txt = [{ role: "user", content: "纯文本" }];
  const pA = buildPromptPlan(txt);
  const pB = buildPromptPlan(txt, { imageKeys: new Map() });
  assert.deepEqual(pA.hashes, pB.hashes);
});

test("core.run: 图片附件传递给 streamCompletion；图片错误快失败且不切号", async () => {
  const account = { id: "acc-run", name: "A", cookies: [{ name: "sessionid", value: "s" }], identity: { deviceId: "d" } };
  const seen = [];
  let captured = null;
  let markedFailure = 0;
  const events = [];
  for await (const ev of run({
    modelKey: "person-kimi-k3-1-pro-261111",
    effort: 5,
    prompt: "hi",
    itemId: 0,
    agentMode: 1,
    modeId: "3",
    conversationMode: "office",
    images: [{ source: { kind: "data", mediaType: "image/png", data: "x" }, messageIndex: 0, partIndex: 1 }],
    _getCandidates: () => [account],
    _prepareAttachments: async () => ({
      attachments: [{ uri: "ocean-cloud-tos/u.png", cdnUrl: "https://cdn/u.png", width: 10, height: 10, format: "png" }],
      stats: { requested: 1, uploaded: 1, cached: 0, bytes: 10, sentBytes: 10 },
    }),
    _streamCompletion: async function* (opts) {
      captured = opts;
      seen.push(opts.attachments);
      yield { type: "text", text: "ok" };
      yield { type: "end", reason: "stop" };
    },
    _markSuccess: () => {},
    _markFailure: () => {
      markedFailure += 1;
    },
    _deleteConversation: () => {},
    _now: Date.now,
  })) {
    events.push(ev);
  }
  assert.equal(seen.length, 1);
  assert.equal(captured.attachments.length, 1);
  assert.equal(captured.attachments[0].uri, "ocean-cloud-tos/u.png");
  assert.ok(events.some((e) => e.type === "text" && e.text === "ok"));

  // 图片调用方错误：两个候选账号也不切号、不标记账号失败
  const accounts = [account, { ...account, id: "acc-2", name: "B" }];
  let attempts = 0;
  const errorEvents = [];
  for await (const ev of run({
    modelKey: "person-kimi-k3-1-pro-261111",
    effort: 5,
    prompt: "hi",
    images: [{ source: { kind: "data", mediaType: "image/png", data: "x" } }],
    _getCandidates: () => accounts,
    _prepareAttachments: async () => {
      attempts += 1;
      throw new ImageError("图片过大", { code: "IMAGE_TOO_LARGE", httpStatus: 413 });
    },
    _streamCompletion: async function* () {
      throw new Error("should not call upstream");
    },
    _markSuccess: () => {},
    _markFailure: () => {
      markedFailure += 1;
    },
    _deleteConversation: () => {},
    _now: Date.now,
  })) {
    errorEvents.push(ev);
  }
  assert.equal(attempts, 1);
  assert.equal(markedFailure, 0);
  const err = errorEvents.find((e) => e.type === "error");
  assert.equal(err.code, "IMAGE_TOO_LARGE");
  assert.equal(err.httpStatus, 413);
  assert.equal(err.kind, "image");
});
