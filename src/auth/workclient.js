/**
 * 从本机已登录的豆包工作（DoubaoWork / Doubao）桌面客户端读取登录 Cookie。
 *
 * 复用 miaocell/magpie-doubao-work-auth 的 dpapi/sqlite/desktop 读取实现：
 * Local State 的 DPAPI 主密钥 → AES-256-GCM 解密 Cookies → 设备标识。
 */
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { importDesktop } from "./magpie/desktop.mjs";
import { buildQuery } from "../upstream/params.js";

const UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/147.0.0.0 Safari/537.36";

export function workUserDataDirCandidates() {
  const home = homedir();
  if (process.platform === "win32") {
    const local = process.env.LOCALAPPDATA || join(home, "AppData", "Local");
    const roaming = process.env.APPDATA || join(home, "AppData", "Roaming");
    return [
      join(local, "DoubaoWork", "User Data"),
      join(local, "Doubao", "User Data"),
      join(roaming, "DoubaoWork", "User Data"),
      join(roaming, "Doubao", "User Data"),
    ];
  }
  if (process.platform === "darwin") {
    const support = join(home, "Library", "Application Support");
    return [join(support, "DoubaoWork"), join(support, "Doubao")];
  }
  const config = process.env.XDG_CONFIG_HOME || join(home, ".config");
  return [join(config, "DoubaoWork"), join(config, "Doubao")];
}

function cookieHeader(cookies) {
  return (cookies || []).map((c) => `${c.name}=${c.value}`).join("; ");
}

function cookieValue(cookies, name) {
  return (cookies || []).find((c) => c.name === name)?.value || "";
}

/**
 * 从客户端读取 Cookie，并用 passport/launch 接口校验登录态、补全设备上下文。
 */
export async function importWorkClient({ userDataDir, profile = "auto" } = {}) {
  const dirs = userDataDir ? [userDataDir] : workUserDataDirCandidates();
  const failures = [];
  let picked = null;
  for (const dir of dirs) {
    if (!existsSync(join(dir, "Local State"))) {
      failures.push(`${dir}: 没有 Local State`);
      continue;
    }
    try {
      const res = await importDesktop(dir, profile);
      picked = { dir, ...res };
      break;
    } catch (e) {
      failures.push(`${dir}: ${e.message}`);
    }
  }
  if (!picked) {
    throw new Error(`没找到可用的豆包工作客户端登录态：\n${failures.join("\n")}`);
  }

  const cookies = picked.cookies;
  const clientInfo = picked.clientInfo || {};
  const identity = {
    deviceId: String(clientInfo.deviceId || ""),
    iid: String(clientInfo.installId || ""),
    webId: String(clientInfo.webId || clientInfo.deviceId || ""),
    teaUuid: String(clientInfo.teaUuid || clientInfo.webId || clientInfo.deviceId || ""),
    fingerprint: cookieValue(cookies, "s_v_web_id"),
    ttwid: cookieValue(cookies, "ttwid"),
    webTabId: randomUUID(),
    userAgent: UA,
    capturedAt: Date.now(),
  };
  if (!identity.deviceId) throw new Error("客户端登录态缺少 deviceId。");

  const headers = {
    "User-Agent": UA,
    Cookie: cookieHeader(cookies),
    "Content-Type": "application/json",
    "agw-js-conv": "str",
    Referer: "https://www.doubao.com/",
    Origin: "https://www.doubao.com",
  };

  // 用账号信息接口校验登录态
  const infoUrl = `https://www.doubao.com/passport/account/info/v2/?${buildQuery(identity, {
    account_sdk_source: "web",
    sdk_version: "2.2.5",
  })}`;
  const infoRes = await fetch(infoUrl, { method: "GET", headers });
  const infoJson = await infoRes.json().catch(() => null);
  const info = infoJson?.data || {};
  const uid = String(info.user_id_str ?? info.user_id ?? "");
  if (!uid || uid === "0" || info.is_visitor_account) {
    throw new Error(
      `客户端登录态无效或已过期（HTTP ${infoRes.status}，错误：${infoJson?.data?.description || infoJson?.message || "无用户信息"}）。请先在豆包工作客户端重新登录。`,
    );
  }

  // 调 launch 获取真实 bot_id / web_id / ttwid / country
  const launchUrl = `https://www.doubao.com/alice/user/launch?${buildQuery(identity)}`;
  const launchRes = await fetch(launchUrl, { method: "POST", headers, body: "{}" });
  const launchJson = await launchRes.json().catch(() => null);
  const launch = launchJson?.data || {};
  const launchWebId = String(launch.config?.web_id ?? launch.web_id ?? "");
  const launchTtwid = String(launch.config?.ttwid ?? launch.ttwid ?? "");
  if (/^[1-9]\d*$/.test(launchWebId)) {
    identity.webId = launchWebId;
    if (!identity.teaUuid) identity.teaUuid = launchWebId;
  }
  if (launchTtwid) identity.ttwid = launchTtwid;
  if (launch.country) identity.country = launch.country;

  return {
    userDataDir: picked.dir,
    profile: picked.profile,
    cookies,
    identity,
    userInfo: {
      uid,
      name: info.screen_name || info.name || `账号 ${uid}`,
      avatar: info.avatar_url || null,
    },
    launch,
  };
}
