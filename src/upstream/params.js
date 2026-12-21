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
