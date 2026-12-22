#!/usr/bin/env node
/**
 * 命令行工具
 *   node cli/dob.js doctor   自检
 *   node cli/dob.js models   列出可用模型
 *   node cli/dob.js import-client  从本机豆包工作客户端导入登录态（推荐，正常用管理台「从客户端读取」）
 */
import { randomUUID } from "node:crypto";
import { config, ensureDataDir } from "../src/config.js";
import { listModels } from "../src/upstream/models.js";
import { checkAuth, fetchAccountCredits } from "../src/upstream/client.js";
import { listAccounts, getActiveAccount, getStrategy, getCreditsSummary, upsertAccount } from "../src/store/accounts.js";
import { listKeys, createKey } from "../src/store/apikeys.js";
import { listUsers } from "../src/store/users.js";
import { importWorkClient } from "../src/auth/workclient.js";

const CDP_PORT = Number(process.env.DOB_CDP_PORT || 9222);

class CDP {
  constructor(wsUrl) {
    this.ws = new WebSocket(wsUrl);
    this.id = 0;
    this.pending = new Map();
    this.ws.addEventListener("message", (ev) => {
      const m = JSON.parse(ev.data);
      if (m.id && this.pending.has(m.id)) {
        const { res, rej } = this.pending.get(m.id);
        this.pending.delete(m.id);
        m.error ? rej(new Error(JSON.stringify(m.error))) : res(m.result);
      }
    });
  }
  ready() {
    return new Promise((res, rej) => {
      this.ws.addEventListener("open", res);
      this.ws.addEventListener("error", () => rej(new Error("CDP 连接失败")));
    });
  }
  send(method, params = {}) {
    const id = ++this.id;
    this.ws.send(JSON.stringify({ id, method, params }));
    return new Promise((res, rej) => {
      this.pending.set(id, { res, rej });
      setTimeout(() => {
        if (this.pending.has(id)) {
          this.pending.delete(id);
          rej(new Error(`CDP ${method} 超时`));
        }
      }, 15000);
    });
  }
  close() {
    try { this.ws.close(); } catch {}
  }
}

async function cmdLogin() {
  ensureDataDir();
  let list;
  try {
    list = await (await fetch(`http://127.0.0.1:${CDP_PORT}/json/list`)).json();
  } catch {
    throw new Error(
      `连不上豆包工作调试端口 ${CDP_PORT}。\n` +
        `先完全退出客户端，再用这条命令启动它：\n` +
        `  "%LOCALAPPDATA%\\DoubaoWork\\Application\\app\\DoubaoWork.exe" --remote-debugging-port=${CDP_PORT}\n` +
        `（正常登录建议直接用管理台「从客户端读取」）`,
    );
  }
  const page = list.find((t) => (t.url || "").includes("doubaowork-chat/chat")) || list.find((t) => t.type === "page");
  if (!page) throw new Error("找不到客户端页面");

  const cdp = new CDP(page.webSocketDebuggerUrl);
  await cdp.ready();
  try {
    await cdp.send("Network.enable");
    const { cookies } = await cdp.send("Network.getCookies", {
      urls: ["https://www.doubao.com/", "https://accounts.doubao.com/"],
    });
    const probe = await cdp.send("Runtime.evaluate", {
      expression: `(() => {
        const info = localStorage.getItem('client_device_info');
        let deviceId = null;
        try { deviceId = JSON.parse(info || '{}').deviceId || null; } catch {}
        return JSON.stringify({ deviceId, webId: localStorage.getItem('desktop_device_id') || null, ua: navigator.userAgent });
      })()`,
      returnByValue: true,
    });
    const meta = JSON.parse(probe.result.value || "{}");
    if (!cookies?.length) throw new Error("没拿到 cookie");
    if (!meta.deviceId) throw new Error("没拿到 deviceId");

    const acc = upsertAccount({
      name: "客户端导入",
      cookies,
      identity: {
        deviceId: String(meta.deviceId),
        webId: String(meta.webId || Date.now()),
        webTabId: randomUUID(),
        userAgent: meta.ua,
        capturedAt: Date.now(),
      },
    });
    console.log(`已导入 ${cookies.length} 个 cookie，账号：${acc.name}`);
    const auth = await checkAuth();
    console.log(auth.ok ? `登录态有效：${auth.name || auth.uid}` : `校验未通过：${auth.reason}`);
  } finally {
    cdp.close();
  }
}

async function cmdDoctor() {
  ensureDataDir();
  const ok = (s) => console.log(`  [ok]   ${s}`);
  const bad = (s) => console.log(`  [FAIL] ${s}`);
  const warn = (s) => console.log(`  [warn] ${s}`);

  console.log("doubao2api · 自检\n");

  const accounts = listAccounts();
  const summary = getCreditsSummary();
  accounts.length
    ? ok(`账号: ${accounts.length} 个（${summary.okCount} 可用，调度策略=${getStrategy()}）`)
    : bad("账号: 无，打开管理台「从客户端读取」登录");

  const active = getActiveAccount();
  if (active) {
    ok(`当前账号: ${active.name || active.id.slice(0, 8)}  device_id=${active.identity?.deviceId}`);
    const auth = await checkAuth(active);
    auth.ok ? ok(`登录态: ${auth.name || auth.uid}`) : bad(`登录态失效: ${auth.reason}`);
    if (auth.ok) {
      try {
        const cr = await fetchAccountCredits(active);
        ok(`积分余额: ${cr.credits ?? "未知"}${cr.note ? `（${cr.note}）` : ""}`);
      } catch (e) {
        warn(`积分探测失败: ${e.message}`);
      }
    }
  }

  try {
    const models = await listModels({ force: true });
    ok(`模型: ${models.length} 个`);
    const ds = models.find((m) => m.key.includes("deepseek-v4-1-flash"));
    ds ? ok(`DeepSeek V4.1 Flash: ${ds.name} 可用`) : warn("DeepSeek V4.1 Flash: 不在列表");
  } catch (e) {
    bad(`模型列表: ${e.message}`);
  }

  const keys = listKeys();
  keys.length ? ok(`API Key: ${keys.length} 个`) : warn("API Key: 无（首次启动会自动生成）");

  const users = listUsers();
  users.length ? ok(`系统用户: ${users.length} 个（${users.filter(u=>u.role==='admin').length} 管理员）`) : warn("系统用户: 无");

  console.log(`\n管理台:   http://${config.host}:${config.port}/admin`);
  console.log(`OpenAI:   http://${config.host}:${config.port}/v1`);
  console.log(`Anthropic:http://${config.host}:${config.port}`);
}

async function cmdModels() {
  const models = await listModels({ force: true });
  console.log("可用模型：\n");
  for (const m of models) {
    console.log(`  ${m.key}`);
    console.log(`      ${m.name}   推理档位 ${m.levels.join("/")}（默认 ${m.defaultLevel}）`);
  }
}

async function cmdKey() {
  const k = createKey({ name: "cli" });
  console.log(k.key);
}

async function cmdImportClient() {
  ensureDataDir();
  const userDataDir = process.argv[3] || undefined;
  const profile = process.argv[4] || "auto";
  const r = await importWorkClient({ userDataDir, profile });
  const acc = upsertAccount({
    name: `${r.userInfo.name}（豆包工作客户端）`,
    cookies: r.cookies,
    identity: r.identity,
    userInfo: r.userInfo,
  });
  console.log(`已从豆包工作客户端导入账号：${acc.name}`);
  console.log(`  profile=${r.profile}  uid=${r.userInfo.uid}  cookies=${r.cookies.length}`);
  console.log(`  deviceId=${r.identity.deviceId}  webId=${r.identity.webId}`);
}

const cmd = process.argv[2];
const commands = { login: cmdLogin, "import-client": cmdImportClient, doctor: cmdDoctor, models: cmdModels, key: cmdKey };

if (!cmd || !commands[cmd]) {
  console.log("用法: node cli/dob.js <doctor|models|login|import-client|key>");
  process.exit(cmd ? 1 : 0);
}

commands[cmd]().catch((e) => {
  console.error(`\n失败: ${e.message}`);
  process.exit(1);
});
