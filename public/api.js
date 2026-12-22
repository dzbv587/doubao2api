/**
 * 后端 API 封装。
 */

async function request(path, { method = "GET", body } = {}) {
  const res = await fetch(path, {
    method,
    headers: body ? { "Content-Type": "application/json" } : {},
    body: body ? JSON.stringify(body) : undefined,
  });

  let data = null;
  const text = await res.text();
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = { error: text };
  }

  if (res.status === 401) {
    const err = new Error(data?.error || "未登录");
    err.code = 401;
    throw err;
  }
  if (!res.ok) throw new Error(data?.error || data?.message || `HTTP ${res.status}`);
  return data;
}

export const API = {
  /* 登录 */
  login: (username, password) => request("/api/auth/login", { method: "POST", body: { username, password } }),
  logout: () => request("/api/auth/logout", { method: "POST" }),
  me: () => request("/api/auth/me"),

  /* 概览 */
  overview: () => request("/api/admin/overview"),
  setPassword: (password) => request("/api/admin/password", { method: "POST", body: { password } }),

  /* 系统用户（管理员） */
  users: () => request("/api/admin/users"),
  createUser: (payload) => request("/api/admin/users", { method: "POST", body: payload }),
  deleteUser: (id) => request(`/api/admin/users/${id}`, { method: "DELETE" }),
  resetUserPassword: (id, password) => request(`/api/admin/users/${id}/password`, { method: "POST", body: { password } }),
  setUserRole: (id, role) => request(`/api/admin/users/${id}`, { method: "PATCH", body: { role } }),

  /* 请求轨迹（会话复用校验） */
  traces: ({ limit = 30, session = "" } = {}) => {
    const q = new URLSearchParams();
    q.set("limit", String(limit));
    if (session) q.set("session", session);
    return request(`/api/admin/traces?${q.toString()}`);
  },

  /* 豆包账号 */
  newQr: () => request("/api/admin/qr", { method: "POST" }),
  pollQr: (token) => request(`/api/admin/qr/${encodeURIComponent(token)}`),
  importClient: (payload = {}) => request("/api/admin/accounts/import-client", { method: "POST", body: payload }),
  accounts: () => request("/api/admin/accounts"),
  setStrategy: (strategy) => request("/api/admin/accounts/strategy", { method: "PUT", body: { strategy } }),
  activate: (id) => request(`/api/admin/accounts/${id}/activate`, { method: "POST" }),
  refreshCredits: (id) => request(`/api/admin/accounts/${id}/refresh-credits`, { method: "POST" }),
  setCredits: (id, credits, note) => request(`/api/admin/accounts/${id}/credits`, { method: "PATCH", body: { credits, note } }),
  restoreAccount: (id) => request(`/api/admin/accounts/${id}/restore`, { method: "POST" }),
  setAccountEnabled: (id, enabled) => request(`/api/admin/accounts/${id}`, { method: "PATCH", body: { enabled } }),
  removeAccount: (id) => request(`/api/admin/accounts/${id}`, { method: "DELETE" }),

  /* API Key */
  keys: () => request("/api/admin/keys"),
  createKey: (payload) => request("/api/admin/keys", { method: "POST", body: payload }),
  deleteKey: (id) => request(`/api/admin/keys/${id}`, { method: "DELETE" }),
  toggleKey: (id, enabled) => request(`/api/admin/keys/${id}`, { method: "PATCH", body: { enabled } }),
};
