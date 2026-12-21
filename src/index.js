#!/usr/bin/env node
/**
 * 入口：启动服务 + 账号保活。
 */
import { createServer } from "./server.js";
import { config, ensureDataDir } from "./config.js";
import { log } from "./logger.js";
import { checkAuth } from "./upstream/client.js";
import { listAccounts, getActiveAccount, getAccount, markAccountStatus } from "./store/accounts.js";
import { listKeys, createKey } from "./store/apikeys.js";
import { ensureAdminUser } from "./store/users.js";

ensureDataDir();

const server = createServer();

/** 逐个检查豆包账号登录态，失效打标记 */
async function keepAliveTick() {
  const accounts = listAccounts();
  if (!accounts.length) return;
  for (const a of accounts) {
    if (a.enabled === false) continue;
    const full = getAccount(a.id);
    if (!full) continue;
    const r = await checkAuth(full);
    if (!r.ok) {
      markAccountStatus(a.id, { status: "invalid", error: r.reason });
      log.warn(`豆包账号「${a.name}」登录态失效：${r.reason}`);
    } else if (full.status === "invalid") {
      markAccountStatus(a.id, { status: "ok", error: null });
    }
  }
}

server.listen(config.port, config.host, async () => {
  log.info(`服务已启动: http://${config.host}:${config.port}`);
  log.info(`管理台:     http://${config.host}:${config.port}/admin`);
  log.info(`OpenAI:     http://${config.host}:${config.port}/v1`);
  log.info(`Anthropic:  http://${config.host}:${config.port}`);

  // 首次部署：自动创建管理员
  const admin = ensureAdminUser();
  if (admin.created) {
    console.log("");
    console.log("  ┌──────────────────────────────────────────────┐");
    console.log("  │  已创建管理员账号（仅显示这一次，请立即保存） │");
    console.log("  ├──────────────────────────────────────────────┤");
    console.log(`  │  用户名: ${admin.username.padEnd(35)}│`);
    console.log(`  │  密  码: ${admin.password.padEnd(35)}│`);
    console.log("  └──────────────────────────────────────────────┘");
    console.log("");
    log.warn("登录后请到「用户」页修改密码");
  }

  const accounts = listAccounts();
  if (!accounts.length) {
    log.warn("还没有绑定豆包账号，登录后到「账号」页扫码");
  } else {
    const active = getActiveAccount();
    if (!active) {
      log.warn("没有启用的豆包账号（账号均已禁用）");
    } else {
      const auth = await checkAuth(active);
      log.info(`豆包账号: ${active.name || "?"}  ${auth.ok ? "登录态有效" : "登录态失效：" + auth.reason}`);
    }
  }

  if (!listKeys().length) {
    const k = createKey({ name: "默认" });
    log.warn(`已生成默认 API Key：${k.key}（只显示这一次）`);
  }

  if (config.keepAliveIntervalMs > 0) {
    setInterval(() => {
      keepAliveTick().catch((e) => log.warn("保活检查失败:", e.message));
    }, config.keepAliveIntervalMs).unref();
    log.info(`豆包账号保活：每 ${Math.round(config.keepAliveIntervalMs / 60000)} 分钟检查一次`);
  }
});

function shutdown(sig) {
  log.info(`收到 ${sig}，正在关闭…`);
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 3000).unref();
}
process.on("SIGINT", () => shutdown("SIGINT"));
process.on("SIGTERM", () => shutdown("SIGTERM"));
