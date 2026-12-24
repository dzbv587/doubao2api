/**
 * 登录会话。
 *
 * 用户名 + 密码换一个内存 token，前端用 cookie 带上。
 * 会话里存 userId / role，权限判断都从这里读。
 */
import { randomBytes } from "node:crypto";
import { findByUsername, findById, verifyPassword, touchLogin } from "../store/users.js";

const sessions = new Map(); // token -> { userId, username, role, createdAt }
const SESSION_TTL = 7 * 24 * 60 * 60 * 1000;

/** 用户名密码登录，失败返回 null */
export function login(username, password) {
  const user = findByUsername(username);
  if (!user) return null;
  if (!verifyPassword(password, user.passwordHash)) return null;

  touchLogin(user.id);
  const token = randomBytes(24).toString("base64url");
  const sess = {
    userId: user.id,
    username: user.username,
    role: user.role,
    createdAt: Date.now(),
  };
  sessions.set(token, sess);
  return { token, user: publicUser(user) };
}

function publicUser(u) {
  return {
    id: u.id,
    username: u.username,
    role: u.role,
    createdAt: u.createdAt,
    lastLoginAt: u.lastLoginAt || null,
  };
}

function getSession(token) {
  if (!token) return null;
  const s = sessions.get(token);
  if (!s) return null;
  if (Date.now() - s.createdAt > SESSION_TTL) {
    sessions.delete(token);
    return null;
  }
  return s;
}

export function logout(token) {
  sessions.delete(token);
}

/** 用户被删/改密时，把他的会话全部踢掉 */
export function revokeUserSessions(userId) {
  for (const [token, s] of sessions) {
    if (s.userId === userId) sessions.delete(token);
  }
}

export function tokenFromRequest(req) {
  const auth = req.headers.authorization || "";
  if (auth.startsWith("Bearer ") && !auth.slice(7).startsWith("sk-")) {
    return auth.slice(7).trim();
  }
  const cookie = req.headers.cookie || "";
  const m = cookie.match(/(?:^|;\s*)dob_session=([^;]+)/);
  return m ? decodeURIComponent(m[1]) : null;
}

/** 当前请求的用户（可能为 null） */
export function currentUser(req) {
  const sess = getSession(tokenFromRequest(req));
  if (!sess) return null;
  const u = findById(sess.userId);
  if (!u) {
    logout(tokenFromRequest(req));
    return null;
  }
  return { ...publicUser(u), session: sess };
}

export { SESSION_TTL };
