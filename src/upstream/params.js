/**
 * 豆包工作 Web 端通用 query 参数。
 *
 * 参考 miaocell/magpie-doubao-work-auth 的实测参数：
 * aid 必须是 497858（1044603 属于另一条产品线，拿不到工作版模型菜单）。
 */

export const FIXED = {
  version_code: "20800",
  language: "zh",
  device_platform: "web",
  doubao_device_platform: "web",
  aid: "497858",
  real_aid: "497858",
  pkg_type: "release_version",
  region: "CN",
  sys_region: "CN",
  samantha_web: "1",
  web_platform: "browser",
  "use-olympus-account": "1",
  tz_name: "Asia/Shanghai",
};

/** 豆包工作 Windows 客户端（2.41.23）版本特征，取自 2026-12-21 真实客户端抓包 */
export const CLIENT_VERSIONS = {
  pcVersion: "2.41.23",
  runtimeVersion: "3.50.7",
  chromiumVersion: "147.0.7727.149",
  versionCode: "20800",
  aid: "1044603",
};

/**
 * @param {object} identity  { deviceId, webId, teaUuid, fingerprint, ttwid, webTabId, country }
 * @param {object} extra     额外参数（如 msToken）
 */
export function buildQuery(identity, extra = {}) {
  const params = {
    ...FIXED,
    device_id: identity.deviceId,
    web_id: identity.webId,
    tea_uuid: identity.teaUuid || identity.deviceId,
    ...(identity.fingerprint ? { fp: identity.fingerprint } : {}),
    ...(identity.ttwid ? { ttwid: identity.ttwid } : {}),
    web_tab_id: identity.webTabId,
    ...(identity.country ? { region: identity.country, sys_region: identity.country } : {}),
    ...extra,
  };
  // 去掉 undefined / null，避免拼出 "key=undefined"
  const sp = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined && v !== null && v !== "") sp.set(k, String(v));
  }
  return sp.toString();
}

/**
 * `/chat/completion` 专用 query：对齐真实豆包工作客户端。
 *
 * 与通用 buildQuery 的差异（均来自真实抓包）：
 * - aid=1044603、doubao_device_platform=desktop、web_platform=desktop
 * - 带 pc_version / runtime_version / chromium_version / client_platform / iid 等桌面客户端参数
 * - fp 为 verify_<deviceId>（install_id 作为 iid）
 * - 不带 ttwid / msToken / web_tab_id（客户端该接口确实不发）
 */
export function buildCompletionQuery(identity, extra = {}) {
  const params = {
    device_platform: "web",
    aid: CLIENT_VERSIONS.aid,
    real_aid: CLIENT_VERSIONS.aid,
    device_id: identity.deviceId,
    web_id: identity.webId,
    version_code: CLIENT_VERSIONS.versionCode,
    language: "zh",
    os: "windows",
    tz_name: "Asia/Shanghai",
    doubao_device_platform: "desktop",
    runtime: "web",
    runtime_version: CLIENT_VERSIONS.runtimeVersion,
    pc_version: CLIENT_VERSIONS.pcVersion,
    doubao_pc_version: CLIENT_VERSIONS.pcVersion,
    chromium_version: CLIENT_VERSIONS.chromiumVersion,
    channel: "win",
    client_platform: "pc_client",
    iid: identity.iid || identity.deviceId,
    tea_uuid: identity.teaUuid || identity.deviceId,
    fp: identity.deviceId ? `verify_${identity.deviceId}` : identity.fingerprint,
    region: identity.country || "CN",
    sys_region: identity.country || "CN",
    samantha_web: "1",
    "use-olympus-account": "1",
    pkg_type: "release_version",
    web_platform: "desktop",
    ...extra,
  };
  // 保持插入顺序，与真实客户端 URL 参数顺序一致
  const sp = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined && v !== null && v !== "") sp.set(k, String(v));
  }
  return sp.toString();
}
