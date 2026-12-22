import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import assert from "node:assert/strict";
import { after, test } from "node:test";

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "dob-models-test-"));
process.env.DOB_DATA_DIR = dataDir;

const { PATHS } = await import("../src/config.js");
const { upsertAccount } = await import("../src/store/accounts.js");
const { BUILTIN_MODELS, listModels } = await import("../src/upstream/models.js");

after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
upsertAccount({
  cookies: [{ name: "sessionid", value: "test-session" }],
  identity: { deviceId: "123", userAgent: "test" },
});

test("listModels: 冷启动合并刷新，优先读取内存，刷新失败后可再次尝试", async (t) => {
  const upstream = t.mock.method(globalThis, "fetch", async () => Response.json({
    data: {
      entry_list: [{
        active_switch_conf: { menu_conf: { item_list: [{ model_item_key: "model-test", name: "测试模型", item_id: 5 }] } },
      }],
    },
  }));
  const [regular, forced] = await Promise.all([listModels(), listModels({ force: true })]);
  assert.equal(upstream.mock.callCount(), 1);
  assert.deepEqual(regular, forced);
  assert.ok(regular.some(({ key }) => key === "model-test"));
  assert.ok(fs.existsSync(PATHS.modelsCache));

  fs.unlinkSync(PATHS.modelsCache);
  assert.deepEqual(await listModels(), regular);
  assert.equal(upstream.mock.callCount(), 1);

  upstream.mock.mockImplementationOnce(async () => new Response("测试上游异常", { status: 503 }));
  assert.deepEqual(await listModels({ force: true }), BUILTIN_MODELS);
  assert.deepEqual(await listModels(), regular);
  assert.deepEqual(await listModels({ force: true }), regular);
  assert.equal(upstream.mock.callCount(), 3);
});

test("listModels: 请求 mode_model/menu 并解析根结构 menu_conf_v2", async (t) => {
  const upstream = t.mock.method(globalThis, "fetch", async () => Response.json({
    data: {
      menu_conf_v2: {
        mode_list: {
          item_list: [{
            mode_id: "3",
            agent_mode: 1,
            default_conversation_mode: "office",
            model_list: {
              item_list: [{
                model_item_key: "person-deepseek-v4-1-flash-261017",
                name: "DeepSeek V4.1 Flash",
                item_id: 10001,
                reasoning_effort_config: { default_level: 5, option_list: [{ level: 3 }, { level: 5 }, { level: 7 }] },
                context_length_config: { option_list: [{ key: "256k" }, { key: "300k" }, { key: "1m" }] },
                model_extra_params: { memory_profile: "300k_230", total_window_size: "300000" },
              }],
            },
          }],
        },
      },
    },
  }));
  const models = await listModels({ force: true });
  const ds = models.find((m) => m.key === "person-deepseek-v4-1-flash-261017");
  assert.ok(ds);
  assert.equal(ds.itemId, 10001);
  assert.equal(ds.memoryProfileKey, "300k");
  assert.deepEqual(ds.contextProfiles, ["256k", "300k", "1m"]);
  assert.equal(ds.defaultLevel, 5);
  assert.deepEqual(ds.levels, [3, 5, 7]);
  const [url, options] = upstream.mock.calls[0].arguments;
  assert.match(String(url), /\/alice\/slot\/mode_model\/menu\?/);
  assert.match(String(options.body), /web_conversation/);
});
