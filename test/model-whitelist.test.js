import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import assert from "node:assert/strict";
import { after, test } from "node:test";

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "dob-whitelist-test-"));
process.env.DOB_DATA_DIR = dataDir;

const ALLOWED = [
  "person-kimi-k3-1-pro-261111",
  "person-kimi-k3-1-pro-highspeed-261111",
  "person-mimo-v2-6-pro",
  "person-qwen3-8-max",
];
fs.writeFileSync(
  path.join(dataDir, "config.json"),
  JSON.stringify({ defaultModel: ALLOWED[2], allowedModels: ALLOWED }),
);

const { BUILTIN_MODELS, listModels, resolveModel } = await import("../src/upstream/models.js");
const { saveModelCache } = await import("../src/config.js");

after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
saveModelCache(BUILTIN_MODELS);

test("allowedModels: 模型列表只保留白名单并按配置顺序返回", async () => {
  const models = await listModels();
  assert.deepEqual(models.map((m) => m.key), ALLOWED);
});

test("allowedModels: 未指定模型时落到 defaultModel", async () => {
  const r = await resolveModel("");
  assert.equal(r.key, "person-mimo-v2-6-pro");
  assert.equal(r.model.name, "MiMo V2.6 Pro");
});

test("allowedModels: 白名单内模型可正常解析", async () => {
  assert.equal((await resolveModel("person-qwen3-8-max")).key, "person-qwen3-8-max");
  assert.equal((await resolveModel("qwen")).key, "person-qwen3-8-max");
  assert.equal((await resolveModel("kimi")).key, "person-kimi-k3-1-pro-261111");
});

test("allowedModels: 白名单外模型与别名明确拒绝", async () => {
  await assert.rejects(() => resolveModel("person-deepseek-v4-1-flash-261017"), /模型不可用/);
  await assert.rejects(() => resolveModel("deepseek"), /模型不可用/);
  await assert.rejects(() => resolveModel("doubao"), /模型不可用/);
  await assert.rejects(() => resolveModel("person-glm-5-3-261111"), /模型不可用/);
});
