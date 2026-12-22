/**
 * doubao2api · 前端应用
 * 单页应用：hash 路由 + 事件委托 + 极简浅色界面
 */
import { icon, toast, modal, closeModal, isModalOpen, fmtTime, fmtNum, escapeHtml, copyText, animateNumber } from "./ui.js";
import { API } from "./api.js";

const root = document.getElementById("root");
const APP_VERSION = "0.4.0";

const BRAND_SVG = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round"><path d="M5 7h14"/><path d="M5 12h9"/><path d="M5 17h11"/><circle cx="18.5" cy="12" r="2" fill="#3b82f6" stroke="none"/></svg>`;

const state = {
  authed: false,
  data: null,          // overview
  me: null,            // 当前登录用户
  route: "overview",
  overviewTimer: null,
  tracesData: null,     // /api/admin/traces 响应
  tracesLoading: false,
  tracesError: "",
  tracesSession: "",
  tracesLimit: 30,
  tracesTimer: null,
  tracesSignature: "",
  loginUser: "",
  loginError: "",
  loginBusy: false,
};

const ALL_ROUTES = [
  { id: "overview", label: "概览", icon: "home" },
  { id: "accounts", label: "账号", icon: "users" },
  { id: "keys", label: "API Key", icon: "key" },
  { id: "users", label: "用户", icon: "shield", adminOnly: true },
  { id: "traces", label: "请求轨迹", icon: "activity", adminOnly: true },
  { id: "settings", label: "设置", icon: "settings" },
];

const DESCS = {
  overview: "调用趋势、豆包连接与接口地址",
  accounts: "从客户端读取登录态、多账号调度与积分管理",
  keys: "创建、启停与配额控制",
  users: "系统用户与角色管理（仅管理员）",
  traces: "会话复用命中、重建原因与跨轮 diff（默认不含正文）",
  settings: "密码安全与运行环境",
};

const STRATEGY_INFO = {
  credits: { label: "积分优先", desc: "优先使用积分余额高的账号，同分按最近最少使用轮转，故障自动切号" },
  round_robin: { label: "轮询调度", desc: "在所有正常账号间按最近最少使用顺序均衡分发请求，故障自动切号" },
  manual: { label: "手动指定", desc: "仅通过下方标为「使用中」的单个账号转发请求" },
};

function routes() {
  return ALL_ROUTES.filter((r) => !r.adminOnly || state.me?.role === "admin");
}

/* ============================================================
   启动
   ============================================================ */

async function boot() {
  const ok = await tryAuth();
  if (ok) {
    state.route = routeFromHash();
    renderShell();
    startOverviewPolling();
    startTracesPolling();
    if (state.route === "traces") loadTraces({ silent: true });
  } else {
    renderAuth();
  }
}

async function tryAuth() {
  try {
    state.data = await API.overview();
    state.me = state.data.me || null;
    state.authed = true;
    return true;
  } catch {
    state.authed = false;
    return false;
  }
}

function routeFromHash() {
  const id = location.hash.replace(/^#\/?/, "");
  const list = routes();
  return list.some((r) => r.id === id) ? id : "overview";
}

/* ============================================================
   登录页
   ============================================================ */

function renderAuth() {
  root.innerHTML = `
  <div class="auth-screen">
    <div class="auth-card">
      <div class="auth-head">
        <div class="brand-mark">${BRAND_SVG}</div>
        <h1>doubao2api</h1>
        <p>本地模型网关控制台</p>
      </div>

      ${state.loginError ? `<div class="auth-error">${icon("alert")}<span>${escapeHtml(state.loginError)}</span></div>` : ""}

      <form id="loginForm" autocomplete="on">
        <div class="field">
          <label for="username">用户名</label>
          <input class="input" id="username" name="username" autocomplete="username" placeholder="admin" value="${escapeHtml(state.loginUser)}" ${state.loginBusy ? "disabled" : ""} />
        </div>
        <div class="field">
          <label for="password">密码</label>
          <div class="input-wrap">
            <input class="input" id="password" name="password" type="password" autocomplete="current-password" placeholder="请输入密码" ${state.loginBusy ? "disabled" : ""} />
            <button class="input-eye" type="button" data-eye="password" tabindex="-1" title="显示或隐藏密码">${icon("eye")}</button>
          </div>
        </div>
        <button class="btn btn-primary auth-submit" type="submit" ${state.loginBusy ? "disabled" : ""}>
          ${state.loginBusy ? "正在登录…" : "登录"}
        </button>
      </form>

      <div class="auth-meta">
        <div class="auth-pills">
          <span class="auth-pill">OpenAI Chat</span>
          <span class="auth-pill">Responses</span>
          <span class="auth-pill">Anthropic</span>
        </div>
        <div class="auth-foot">首次部署时管理员密码会打印在服务终端</div>
      </div>
    </div>
  </div>`;

  bindEyeButtons(root);

  const form = document.getElementById("loginForm");
  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    if (state.loginBusy) return;
    const username = document.getElementById("username").value.trim();
    const password = document.getElementById("password").value;
    state.loginUser = username;

    if (!username || !password) {
      state.loginError = "请输入用户名和密码";
      renderAuth();
      return;
    }
    state.loginBusy = true;
    state.loginError = "";
    renderAuth();
    try {
      await API.login(username, password);
      const ok = await tryAuth();
      if (!ok) throw new Error("登录成功但读取数据失败");
      state.loginBusy = false;
      state.loginUser = "";
      state.route = routeFromHash();
      if (!location.hash) history.replaceState(null, "", "#/" + state.route);
      renderShell();
      startOverviewPolling();
      startTracesPolling();
      if (state.route === "traces") loadTraces({ silent: true });
      toast(`欢迎回来，${state.me?.username || ""}`);
    } catch (err) {
      state.loginBusy = false;
      state.loginError = err.message;
      renderAuth();
    }
  });

  setTimeout(() => {
    const u = document.getElementById("username");
    const p = document.getElementById("password");
    if (state.loginUser && p) p.focus();
    else u?.focus();
  }, 60);
}

/* ============================================================
   主框架
   ============================================================ */

function renderShell() {
  const list = routes();

  root.innerHTML = `
  <div class="shell">
    <aside class="sidebar">
      <div class="side-brand">
        <div class="brand-mark">${BRAND_SVG}</div>
        <div class="side-brand-info">
          <b>doubao2api <span class="ver-pill">v${APP_VERSION}</span></b>
          <span class="side-brand-sub">Model Gateway</span>
        </div>
      </div>

      <nav class="nav-list">
        ${list
          .map(
            (r) => `<div class="nav-item ${state.route === r.id ? "active" : ""}" data-nav="${r.id}">
            ${icon(r.icon)}<span>${r.label}</span>
          </div>`,
          )
          .join("")}
      </nav>

      <div class="side-foot">
        <div class="side-status" id="sideDoubao" data-nav="accounts" title="点击管理豆包账号"></div>
        <div class="side-user">
          <div class="user-avatar-sm">${avatarInitial(state.me?.username)}</div>
          <div class="side-user-info">
            <div class="side-user-name">${escapeHtml(state.me?.username || "")}</div>
            <div class="side-user-role">${state.me?.role === "admin" ? "管理员" : "普通用户"}</div>
          </div>
          <button class="icon-btn" type="button" data-act="logout" title="退出登录" aria-label="退出登录">${icon("logout")}</button>
        </div>
      </div>
    </aside>

    <div class="main">
      <header class="topbar">
        <div class="topbar-title-wrap">
          <h2 id="pageTitle"></h2>
          <div class="desc" id="pageDesc"></div>
        </div>
        <div class="spacer"></div>
        <div class="row" id="topActions"></div>
        <button class="icon-btn mobile-logout" type="button" id="mobileLogout" data-act="logout" title="退出登录" aria-label="退出登录">${icon("logout")}</button>
      </header>
      <main class="content" id="content"></main>
    </div>
  </div>`;

  bindShellEvents();
  syncSidebarStatus();
  syncHeader();
  renderPage({ animate: true });
}

function syncSidebarStatus() {
  const el = document.getElementById("sideDoubao");
  if (!el) return;
  const acc = state.data?.accounts?.find((a) => a.id === state.data.activeId);
  const ok = Boolean(state.data?.auth?.ok);
  el.innerHTML = `
    <span class="dot ${ok ? "dot-ok" : "dot-err"}"></span>
    <div class="side-status-text">
      <div class="side-status-label">豆包 · ${ok ? "在线" : "未就绪"}</div>
      <div class="side-status-name">${escapeHtml(acc?.name || "未绑定账号")}</div>
    </div>
    ${icon("chevron")}`;
}

function syncHeader() {
  const meta = ALL_ROUTES.find((r) => r.id === state.route);
  const t = document.getElementById("pageTitle");
  const d = document.getElementById("pageDesc");
  if (t) t.textContent = meta?.label || "";
  if (d) d.textContent = DESCS[state.route] || "";
  document.querySelectorAll(".nav-item").forEach((n) => {
    n.classList.toggle("active", n.dataset.nav === state.route);
  });
}

function bindShellEvents() {
  document.querySelector(".sidebar").addEventListener("click", (e) => {
    const act = e.target.closest("[data-act]");
    if (act?.dataset.act === "logout") return doLogout();
    const nav = e.target.closest("[data-nav]");
    if (nav) location.hash = "#/" + nav.dataset.nav;
  });

  document.getElementById("mobileLogout")?.addEventListener("click", doLogout);
  document.getElementById("content").addEventListener("click", onContentClick);
  document.getElementById("topActions").addEventListener("click", onContentClick);
}

window.addEventListener("hashchange", () => {
  if (!state.authed) return;
  state.route = routeFromHash();
  window.scrollTo(0, 0);
  syncHeader();
  renderPage({ animate: true });
  if (state.route === "traces") loadTraces({ silent: true });
});

async function doLogout() {
  await API.logout().catch(() => {});
  stopOverviewPolling();
  stopTracesPolling();
  state.tracesData = null;
  state.tracesSignature = "";
  state.tracesError = "";
  state.tracesSession = "";
  closeModal();
  state.authed = false;
  state.data = null;
  state.me = null;
  state.route = "overview";
  location.hash = "";
  renderAuth();
  toast("已退出登录");
}

/* ============================================================
   页面渲染
   ============================================================ */

function renderPage({ animate = false } = {}) {
  const content = document.getElementById("content");
  const topActions = document.getElementById("topActions");
  if (!content) return;

  const actionsMap = {
    overview: `
      <button class="btn btn-ghost btn-sm" type="button" data-act="refresh">${icon("refresh")}<span>刷新</span></button>
      <button class="btn btn-sm" type="button" data-act="show-curl">${icon("terminal")}<span>调用示例</span></button>`,
    accounts: `
      <button class="btn btn-ghost btn-sm" type="button" data-act="refresh">${icon("refresh")}<span>重新检测</span></button>
      <button class="btn btn-primary btn-sm" type="button" data-act="import-client" title="读取本机已登录的豆包工作客户端 Cookie">${icon("users")}<span>从客户端读取</span></button>`,
    keys: `
      <button class="btn btn-ghost btn-sm" type="button" data-act="show-curl">${icon("terminal")}<span>调用示例</span></button>
      <button class="btn btn-primary btn-sm" type="button" data-act="new-key">${icon("plus")}<span>生成新 Key</span></button>`,
    users:
      state.me?.role === "admin"
        ? `<button class="btn btn-primary btn-sm" type="button" data-act="new-user">${icon("plus")}<span>添加用户</span></button>`
        : "",
    traces: `
      <button class="btn btn-ghost btn-sm" type="button" data-act="refresh-traces">${icon("refresh")}<span>刷新</span></button>`,
    settings: "",
  };

  if (topActions) topActions.innerHTML = actionsMap[state.route] || "";

  const html =
    {
      overview: pageOverview,
      accounts: pageAccounts,
      keys: pageKeys,
      users: pageUsers,
      traces: pageTraces,
      settings: pageSettings,
    }[state.route]?.() || "";

  content.innerHTML = animate ? `<div class="page-enter">${html}</div>` : `<div>${html}</div>`;
  bindEyeButtons(content);

  // 设置页表单回车支持
  const pwdForm = content.querySelector("#pwdForm");
  if (pwdForm) {
    pwdForm.addEventListener("submit", (e) => {
      e.preventDefault();
      doSavePassword();
    });
  }

  content.querySelectorAll("[data-count]").forEach((el) => {
    const val = Number(el.dataset.count);
    if (animate) animateNumber(el, val);
    else {
      el.dataset.val = String(val);
      el.textContent = fmtNum(val);
    }
  });
}

/* ---------- 概览 ---------- */

function pageOverview() {
  const d = state.data || {};
  const keys = d.keys || [];
  const accounts = d.accounts || [];
  const acc = accounts.find((a) => a.id === d.activeId);
  const auth = d.auth || {};

  const today = todayKey();
  const todayCalls = keys.reduce((s, k) => s + (k.dayUsage?.[today] || 0), 0);
  const totalCalls = keys.reduce((s, k) => s + (k.usageCount || 0), 0);
  const activeKeysToday = keys.filter((k) => (k.dayUsage?.[today] || 0) > 0).length;
  const enabledKeys = keys.filter((k) => k.enabled).length;
  const series = usageSeries(keys, 7);
  const weekCalls = series.reduce((s, x) => s + x.value, 0);
  const max = Math.max(1, ...series.map((s) => s.value));
  const base = location.origin;
  const strategy = d.strategy || "credits";
  const summary = d.creditsSummary || { total: 0, knownCount: 0, okCount: accounts.length, totalCount: accounts.length };
  const strategyLabel = STRATEGY_INFO[strategy]?.label || strategy;

  return `
  <div class="stat-grid">
    ${statCard("activity", "今日调用", todayCalls, activeKeysToday ? `${activeKeysToday} 个 Key 有请求` : "今日暂无请求")}
    ${statCard("zap", "累计调用", totalCalls, `近 7 天 ${fmtNum(weekCalls)} 次`)}
    ${statCard("key", "API Key", keys.length, `${enabledKeys} 个启用中`)}
    ${statCard("users", "豆包账号", accounts.length, accounts.length ? `${summary.okCount} 可用 · ${strategyLabel}` : "尚未绑定")}
  </div>

  <div class="overview-grid">
    <div class="section">
      <div class="section-head">
        <h3>最近 7 天调用</h3>
        <div class="spacer"></div>
        <span class="badge tnum">今日 ${todayCalls} 次</span>
      </div>
      <div class="chart-wrap">
        <div class="chart-gridlines"><span></span><span></span><span></span></div>
        <div class="chart">
          ${series
            .map((s) => {
              const h = s.value ? Math.max(8, (s.value / max) * 100) : 0;
              return `
              <div class="bar-wrap ${s.today ? "is-today" : ""}" title="${s.label}：${s.value} 次">
                <div class="bar-value">${s.value || ""}</div>
                <div class="bar-track">
                  <div class="bar ${s.today ? "today" : ""} ${s.value === 0 ? "is-zero" : ""}" style="height:${s.value ? h + "%" : "3px"}"></div>
                </div>
                <div class="bar-label">${s.today ? "今天" : s.label}</div>
              </div>`;
            })
            .join("")}
        </div>
      </div>
    </div>

    <div>
      <div class="section">
        <div class="section-head">
          <h3>豆包连接</h3>
          <div class="spacer"></div>
          <span class="badge ${auth.ok ? "badge-ok" : "badge-err"}">
            <span class="dot ${auth.ok ? "dot-ok" : "dot-err"}"></span>${auth.ok ? "登录态有效" : "登录态异常"}
          </span>
        </div>
        ${
          acc
            ? `<div class="acc-inline">
                <div class="avatar">${avatarInitial(acc.name || acc.userInfo?.name)}</div>
                <div style="flex:1;min-width:0">
                  <div class="acc-name">${escapeHtml(acc.name || "未命名")}</div>
                  <div class="acc-meta mono">uid ${escapeHtml(acc.userInfo?.uid || "—")} · ${fmtTime(acc.updatedAt)}</div>
                </div>
                <button class="btn btn-sm" type="button" data-act="goto-accounts">管理</button>
              </div>`
            : `<div class="empty" style="padding:20px 10px">
                <div class="empty-title">未绑定豆包账号</div>
                <div>绑定后即可通过 API 调用上游模型</div>
                <button class="btn btn-primary btn-sm" type="button" data-act="goto-accounts" style="margin-top:12px">去绑定账号</button>
              </div>`
        }
      </div>

      <div class="section">
        <div class="section-head">
          <h3>接口地址</h3>
          <div class="spacer"></div>
          <span class="badge">Bearer / x-api-key</span>
        </div>
        <div class="endpoint-list">
          ${endpointRow("OpenAI", `${base}/v1`)}
          ${endpointRow("Anthropic", base)}
          ${endpointRow("模型列表", `${base}/v1/models`)}
        </div>
      </div>
    </div>
  </div>`;
}

function statCard(ic, label, value, sub) {
  return `
  <div class="stat">
    <div class="stat-top">
      <div class="label">${label}</div>
      <div class="stat-icon">${icon(ic)}</div>
    </div>
    <div class="value" data-count="${value}">0</div>
    <div class="sub">${escapeHtml(sub)}</div>
  </div>`;
}

function endpointRow(k, v) {
  return `
  <div class="endpoint">
    <div class="k">${k}</div>
    <div class="v mono">${escapeHtml(v)}</div>
    <button class="icon-btn" type="button" data-copy="${escapeHtml(v)}" title="复制">${icon("copy")}</button>
  </div>`;
}

/* ---------- 账号 ---------- */

function pageAccounts() {
  const accounts = state.data?.accounts || [];
  const activeId = state.data?.activeId;
  const auth = state.data?.auth || {};
  const strategy = state.data?.strategy || "credits";
  const summary = state.data?.creditsSummary || {
    total: 0,
    knownCount: 0,
    okCount: 0,
    disabledCount: 0,
    enabledCount: accounts.length,
    totalCount: accounts.length,
  };
  const sInfo = STRATEGY_INFO[strategy] || STRATEGY_INFO.credits;

  const statusMeta = (st) => {
    if (st === "invalid") return { label: "已失效", badge: "badge-err", color: "var(--danger)" };
    if (st === "exhausted") return { label: "额度耗尽", badge: "badge-warn", color: "var(--warn)" };
    return { label: "正常", badge: "badge-ok", color: "var(--ok-text)" };
  };

  return `
  <div class="status-banner ${auth.ok ? "is-ok" : "is-err"}">
    <span class="dot ${auth.ok ? "dot-ok" : "dot-err"}"></span>
    <strong>${auth.ok ? "当前登录态有效" : "当前登录态异常"}</strong>
    <span style="opacity:.85">${escapeHtml(auth.ok ? auth.name || auth.uid || "" : auth.reason || "请检查或重新从客户端读取登录态")}</span>
  </div>

  <div class="section strategy-bar">
    <div class="strategy-meta">
      <div class="strategy-title">
        <span>调度策略</span>
        <span class="badge tnum">${summary.okCount}/${summary.enabledCount ?? accounts.length} 可用</span>
        ${summary.disabledCount > 0 ? `<span class="badge">${summary.disabledCount} 已禁用</span>` : ""}
        ${summary.knownCount > 0 ? `<span class="badge badge-brand tnum">${icon("coins")}总积分 ${Number(summary.total).toLocaleString("zh-CN")}</span>` : ""}
      </div>
      <div class="strategy-desc">${escapeHtml(sInfo.desc)}</div>
    </div>
    <div class="strategy-group" role="group" aria-label="账号调度策略">
      ${Object.entries(STRATEGY_INFO)
        .map(
          ([k, v]) =>
            `<button class="strategy-btn ${strategy === k ? "active" : ""}" type="button" data-act="set-strategy" data-strategy="${k}">${v.label}</button>`,
        )
        .join("")}
    </div>
  </div>

  ${
    accounts.length
      ? `<div class="acc-grid">${accounts
          .map((a) => {
            const isActive = a.id === activeId;
            const isEnabled = a.enabled !== false;
            const st = statusMeta(a.status);
            const cooling = Boolean(a.cooldownUntil && a.cooldownUntil > Date.now());
            const coolingMinutes = cooling ? Math.max(1, Math.ceil((a.cooldownUntil - Date.now()) / 60000)) : 0;
            const hasCredits = typeof a.credits === "number";
            const creditsLabel = hasCredits ? Number(a.credits).toLocaleString("zh-CN") : "未探测";
            const creditsBreakdown = String(a.creditsNote || "")
              .split(/[；;]/)
              .map((s) => s.trim())
              .filter(Boolean)
              .map((s) => {
                const m = s.match(/^(.+?)剩余\s*([\d,]+)\s*\/\s*([\d,]+)$/);
                if (!m) return { raw: s };
                return { label: m[1].trim(), remain: m[2], total: m[3] };
              });
            return `
            <div class="acc-card ${strategy === "manual" && isActive ? "active" : ""} ${!isEnabled ? "is-disabled" : ""}">
              <div class="acc-top">
                <div class="avatar">${avatarInitial(a.name || a.userInfo?.name)}</div>
                <div style="flex:1;min-width:0">
                  <div class="acc-name">${escapeHtml(a.name || "未命名")}</div>
                  <div class="acc-meta mono">UID ${escapeHtml(a.userInfo?.uid || "—")}</div>
                </div>
                <div class="row" style="gap:4px">
                  ${strategy === "manual" && isActive ? '<span class="badge badge-brand">使用中</span>' : ""}
                  ${!isEnabled ? '<span class="badge badge-dark">已禁用</span>' : cooling ? `<span class="badge badge-warn">冷却中</span>` : `<span class="badge ${st.badge}">${st.label}</span>`}
                </div>
              </div>

              <div class="acc-kv">
                <div class="acc-kv-item">
                  <span>积分余额</span>
                  <b class="tnum acc-credits-value" title="${escapeHtml(hasCredits ? creditsLabel : "未探测")}">${escapeHtml(creditsLabel)}</b>
                </div>
                <div class="acc-kv-item">
                  <span>调用 / 失败</span>
                  <b class="tnum">${fmtNum(a.requests || 0)} 次 / ${a.failures || 0} 错</b>
                </div>
                <div class="acc-kv-item">
                  <span>上次使用</span>
                  <b>${a.lastUsedAt ? fmtTime(a.lastUsedAt) : "尚未使用"}</b>
                </div>
                <div class="acc-kv-item">
                  <span>更新 / 探测</span>
                  <b>${fmtTime(a.creditsUpdatedAt || a.updatedAt)}</b>
                </div>
              </div>

              ${
                creditsBreakdown.length
                  ? `<div class="credits-breakdown">
                      ${creditsBreakdown
                        .map((item) =>
                          item.raw !== undefined
                            ? `<span class="credits-chip">${escapeHtml(item.raw)}</span>`
                            : `<span class="credits-chip">
                                 <span class="credits-chip-name">${escapeHtml(item.label)}</span>
                                 <span class="credits-chip-val tnum">${escapeHtml(item.remain)}<i>/</i>${escapeHtml(item.total)}</span>
                               </span>`,
                        )
                        .join("")}
                    </div>`
                  : ""
              }

              ${
                cooling
                  ? `<div class="acc-error-line">${a.cooldownKind === "rate" ? "频控冷却" : "风控验证冷却"}中，约 ${coolingMinutes} 分钟后恢复${a.lastError ? `：${escapeHtml(a.lastError)}` : ""}</div>`
                  : a.lastError && a.status !== "ok"
                    ? `<div class="acc-error-line">${escapeHtml(a.lastError)}</div>`
                    : ""
              }

              <div class="acc-actions">
                ${
                  isEnabled
                    ? `<button class="btn btn-sm btn-ghost" type="button" data-act="refresh-credits" data-id="${a.id}" title="从豆包实时拉取积分">${icon("refresh")}刷新积分</button>`
                    : ""
                }
                <button class="btn btn-sm btn-ghost" type="button" data-act="edit-credits" data-id="${a.id}" title="手动设置积分">${icon("edit")}编辑</button>
                ${
                  isEnabled && (a.status !== "ok" || cooling)
                    ? `<button class="btn btn-sm" type="button" data-act="restore-account" data-id="${a.id}">恢复</button>`
                    : ""
                }
                ${
                  strategy === "manual" && isEnabled && !isActive
                    ? `<button class="btn btn-sm" type="button" data-act="activate" data-id="${a.id}">设为当前</button>`
                    : ""
                }
                <button class="btn btn-sm ${isEnabled ? "btn-ghost" : ""}" type="button" data-act="toggle-account" data-id="${a.id}" data-enabled="${isEnabled ? "0" : "1"}" title="${isEnabled ? "禁用后不参与调度、保活与积分探测" : "启用后参与调度"}">${icon("power")}${isEnabled ? "禁用" : "启用"}</button>
                <div class="spacer"></div>
                <button class="icon-btn btn-danger-ghost" type="button" data-act="del-account" data-id="${a.id}" title="删除账号">${icon("trash")}</button>
              </div>
            </div>`;
          })
          .join("")}</div>`
      : `<div class="section">
          <div class="empty">
            <div class="empty-icon">${icon("users")}</div>
            <div class="empty-title">还没有绑定豆包账号</div>
            <div>请在豆包工作客户端登录后，点击下方「从客户端读取」导入登录态，凭证仅保存在本地</div>
            <div class="row" style="justify-content:center;gap:8px;margin-top:14px">
              <button class="btn btn-primary btn-sm" type="button" data-act="import-client">${icon("users")}从客户端读取</button>
            </div>
          </div>
        </div>`
  }`;
}

/* ---------- API Key ---------- */

function pageKeys() {
  const keys = state.data?.keys || [];
  const today = todayKey();
  const base = location.origin;

  return `
  <div class="section section-flush">
    ${
      keys.length
        ? `<div class="table-head">
            <div>名称与密钥</div>
            <div>今日用量</div>
            <div>累计调用</div>
            <div style="text-align:right">操作</div>
          </div>
          ${keys
            .map((k) => {
              const used = k.dayUsage?.[today] || 0;
              const pct = k.quotaPerDay ? Math.min(100, (used / k.quotaPerDay) * 100) : 0;
              const barCls = pct >= 100 ? "is-full" : pct >= 80 ? "is-warn" : "";
              return `
              <div class="list-row ${k.enabled ? "" : "is-disabled"}">
                <div style="min-width:0">
                  <div class="kname">
                    <span>${escapeHtml(k.name || "未命名")}</span>
                    ${k.enabled ? '<span class="badge badge-ok">启用</span>' : '<span class="badge badge-err">已禁用</span>'}
                  </div>
                  <div class="kmask mono">${escapeHtml(k.masked || "")}</div>
                </div>
                <div class="col-hide-sm" data-label="今日">
                  <div class="knum">${used}${k.quotaPerDay ? `<span class="ksub"> / ${k.quotaPerDay}</span>` : `<span class="ksub"> / 不限</span>`}</div>
                  ${k.quotaPerDay ? `<div class="mini-bar ${barCls}"><i style="width:${pct}%"></i></div>` : ""}
                </div>
                <div class="col-hide-sm" data-label="累计">
                  <div class="knum">${fmtNum(k.usageCount || 0)}</div>
                  <div class="ksub">${k.lastUsedAt ? fmtTime(k.lastUsedAt) : "尚未使用"}</div>
                </div>
                <div class="row col-actions" style="gap:4px;justify-content:flex-end">
                  <button class="btn btn-sm btn-ghost" type="button" data-act="toggle-key" data-id="${k.id}" data-enabled="${k.enabled ? 0 : 1}">
                    ${icon("power")}${k.enabled ? "禁用" : "启用"}
                  </button>
                  <button class="icon-btn btn-danger-ghost" type="button" data-act="del-key" data-id="${k.id}" title="删除 Key">${icon("trash")}</button>
                </div>
              </div>`;
            })
            .join("")}`
        : `<div class="empty">
            <div class="empty-icon">${icon("key")}</div>
            <div class="empty-title">还没有 API Key</div>
            <div>生成密钥后即可在 OpenAI 或 Claude 客户端中接入</div>
            <button class="btn btn-primary btn-sm" type="button" data-act="new-key" style="margin-top:14px">${icon("plus")}生成新 Key</button>
          </div>`
    }
  </div>

  <div class="guide-grid">
    <div class="guide-box">
      <div class="guide-box-title">OpenAI 客户端接入</div>
      <div class="guide-line">
        <span>Base URL</span>
        <span class="row" style="gap:4px">
          <code class="guide-code mono">${escapeHtml(base)}/v1</code>
          <button class="icon-btn" type="button" data-copy="${escapeHtml(base)}/v1" title="复制">${icon("copy")}</button>
        </span>
      </div>
      <div class="guide-line">
        <span>鉴权头</span>
        <code class="guide-code mono">Authorization: Bearer sk-dob-...</code>
      </div>
    </div>

    <div class="guide-box">
      <div class="guide-box-title">Claude / Anthropic 接入</div>
      <div class="guide-line">
        <span>Base URL</span>
        <span class="row" style="gap:4px">
          <code class="guide-code mono">${escapeHtml(base)}</code>
          <button class="icon-btn" type="button" data-copy="${escapeHtml(base)}" title="复制">${icon("copy")}</button>
        </span>
      </div>
      <div class="guide-line">
        <span>环境变量</span>
        <code class="guide-code mono">ANTHROPIC_AUTH_TOKEN=sk-dob-...</code>
      </div>
    </div>
  </div>`;
}

/* ---------- 用户（管理员） ---------- */

function pageUsers() {
  if (state.me?.role !== "admin") {
    return `<div class="section"><div class="empty"><div class="empty-icon">${icon("shield")}</div><div class="empty-title">需要管理员权限</div></div></div>`;
  }
  const users = state.data?.users || [];

  return `
  <div class="section section-flush">
    ${
      users.length
        ? `<div class="table-head user-row">
            <div>用户</div>
            <div>角色</div>
            <div>最后登录</div>
            <div style="text-align:right">操作</div>
          </div>
          ${users
            .map((u) => {
              const isMe = u.id === state.me?.id;
              const isAdmin = u.role === "admin";
              return `
              <div class="list-row user-row">
                <div class="user-cell">
                  <div class="user-avatar-sm">${avatarInitial(u.username)}</div>
                  <div style="min-width:0">
                    <div class="kname">
                      <span>${escapeHtml(u.username)}</span>
                      ${isMe ? '<span class="badge badge-dark">当前</span>' : ""}
                    </div>
                    <div class="kmask">创建于 ${fmtTime(u.createdAt)}</div>
                  </div>
                </div>
                <div class="col-hide-sm" data-label="角色">
                  <span class="badge ${isAdmin ? "badge-brand" : ""}">${isAdmin ? "管理员" : "普通用户"}</span>
                </div>
                <div class="col-hide-sm" data-label="最后登录">
                  <div class="knum" style="font-size:12.5px;font-weight:500">${fmtTime(u.lastLoginAt)}</div>
                </div>
                <div class="row col-actions" style="gap:4px;justify-content:flex-end">
                  ${
                    !isMe
                      ? `<button class="btn btn-sm btn-ghost" type="button" data-act="toggle-role" data-id="${u.id}" data-name="${escapeHtml(u.username)}" data-role="${isAdmin ? "user" : "admin"}">
                          ${isAdmin ? "设为普通" : "设为管理"}
                        </button>`
                      : ""
                  }
                  <button class="btn btn-sm btn-ghost" type="button" data-act="reset-pwd" data-id="${u.id}" data-name="${escapeHtml(u.username)}">改密码</button>
                  ${
                    !isMe
                      ? `<button class="icon-btn btn-danger-ghost" type="button" data-act="del-user" data-id="${u.id}" data-name="${escapeHtml(u.username)}" title="删除用户">${icon("trash")}</button>`
                      : ""
                  }
                </div>
              </div>`;
            })
            .join("")}`
        : `<div class="empty"><div class="empty-icon">${icon("shield")}</div><div class="empty-title">暂无用户</div></div>`
    }
  </div>

  <div class="notice">
    ${icon("info")}
    <div>系统不开放自助注册，新用户由管理员创建。删除用户或重置密码后，该用户的现有登录会话会立即失效；系统至少保留一位管理员。</div>
  </div>`;
}

/* ---------- 请求轨迹（S07） ---------- */

const REBUILD_REASON_LABEL = {
  no_session: "首次请求",
  missing_cid: "缺少上游会话",
  expired: "会话过期",
  prefix_mismatch: "历史前缀不一致",
  system_changed: "系统提示/工具变化",
  no_new_messages: "没有新消息",
  empty_delta: "无可发送增量",
  model_changed: "切换模型",
  account_changed: "切换账号",
  reuse_disabled: "复用已关闭",
  unknown: "未知原因",
};

function traceReasonLabel(reason) {
  return REBUILD_REASON_LABEL[reason] || reason || "—";
}

function fmtPct(v) {
  if (v == null || !Number.isFinite(Number(v))) return "—";
  return `${Math.round(Number(v) * 1000) / 10}%`;
}

function traceClock(value) {
  if (!value) return "—";
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return "—";
  return [d.getHours(), d.getMinutes(), d.getSeconds()].map((x) => String(x).padStart(2, "0")).join(":");
}

function traceDateTime(value) {
  if (!value) return "—";
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return "—";
  return `${d.getMonth() + 1}/${d.getDate()} ${traceClock(value)}`;
}

function traceStatusBadge(tr) {
  const status = tr.status || "running";
  if (status === "ok") return `<span class="badge badge-ok">成功</span>`;
  if (status === "error") return `<span class="badge badge-err">失败</span>`;
  if (status === "aborted") return `<span class="badge badge-warn">中断</span>`;
  return `<span class="badge">进行中</span>`;
}

function traceReuseBadge(tr) {
  if (tr.reuseHit === true) {
    const delta = tr.deltaInputs != null ? `增量 ${tr.deltaInputs}` : "";
    return `<span class="badge badge-ok">复用命中</span>${delta ? `<span class="trace-dim">${delta}</span>` : ""}`;
  }
  if (tr.reuseHit === false) {
    return `<span class="badge badge-warn">全量重建</span><span class="trace-dim">${escapeHtml(traceReasonLabel(tr.rebuildReason))}</span>`;
  }
  return `<span class="trace-dim">未参与复用</span>`;
}

function traceStatCard(ic, label, value, sub) {
  return `
  <div class="stat">
    <div class="stat-top">
      <div class="label">${label}</div>
      <div class="stat-icon">${icon(ic)}</div>
    </div>
    <div class="value trace-stat-value">${escapeHtml(String(value))}</div>
    <div class="sub">${escapeHtml(sub)}</div>
  </div>`;
}

function traceRow(tr) {
  const model = tr.modelKey || tr.model || tr.modelRequested || "—";
  const sess = tr.sessionKey ? tr.sessionKey.replace(/^hdr:/, "") : "手动 / 无会话键";
  const sent = tr.sentPromptTokensApprox ?? tr.promptTokensApprox;
  const full = tr.fullPromptTokensApprox ?? tr.promptTokensApprox;
  const delta =
    tr.deltaMessages == null ? (tr.sessionDiff?.hasPrev === false ? "首轮" : "—") : `${tr.deltaMessages >= 0 ? "+" : ""}${tr.deltaMessages} 条`;
  const meta = [
    tr.toolsEnabled ? `工具 ${tr.toolNames?.length ?? 0}` : "无工具",
    tr.reasoningEffort != null ? `档位 ${tr.reasoningEffort}` : "",
    tr.stream ? "流式" : "非流式",
  ]
    .filter(Boolean)
    .join(" · ");
  return `
  <div class="trace-row" data-act="open-trace" data-id="${tr.id}" role="button" tabindex="0" title="点击查看本轮 vs 上一轮">
    <div class="mono trace-cell-time">${traceClock(tr.startedAt)}</div>
    <div class="trace-cell-status">${traceStatusBadge(tr)}<span class="trace-proto">${escapeHtml(tr.protocol || "")}</span></div>
    <div class="trace-cell-model">
      <span class="trace-model-name">${escapeHtml(model)}</span>
      <span class="trace-dim">${escapeHtml(meta)}</span>
    </div>
    <div class="trace-cell-session">
      <span class="mono trace-session" title="${escapeHtml(tr.sessionKey || "")}">${escapeHtml(sess)}</span>
      <div class="trace-reuse">${traceReuseBadge(tr)}</div>
    </div>
    <div class="trace-cell-tokens">
      <span class="knum">${fmtNum(sent ?? 0)}<span class="ksub"> / ${fmtNum(full ?? 0)}</span></span>
      <div class="trace-dim">本轮 diff ${escapeHtml(delta)}</div>
    </div>
    <div class="mono trace-cell-ms">${tr.durationMs != null ? `${tr.durationMs}ms` : "—"}</div>
  </div>`;
}

function pageTraces() {
  if (state.me?.role !== "admin") {
    return `<div class="section"><div class="empty"><div class="empty-icon">${icon("shield")}</div><div class="empty-title">需要管理员权限</div></div></div>`;
  }
  const d = state.tracesData;
  if (!d) {
    if (state.tracesError) {
      return `<div class="section"><div class="empty"><div class="empty-icon">${icon("alert")}</div><div class="empty-title">轨迹加载失败</div><div>${escapeHtml(state.tracesError)}</div></div></div>`;
    }
    return `<div class="section"><div class="empty"><div class="empty-icon">${icon("activity")}</div><div class="empty-title">正在加载轨迹…</div></div></div>`;
  }

  const traces = d.traces || [];
  const stats = d.stats || {};
  const reasonEntries = Object.entries(stats.rebuildReasons || {}).sort((a, b) => b[1] - a[1]);
  const reasonsText = reasonEntries.length ? reasonEntries.map(([k, v]) => `${traceReasonLabel(k)} ×${v}`).join(" · ") : "无重建";

  const statsHtml = `
  <div class="stat-grid trace-stat-grid">
    ${traceStatCard("activity", "窗口请求", stats.total ?? 0, `成功 ${stats.ok ?? 0} · 失败 ${stats.error ?? 0} · 中断 ${stats.aborted ?? 0}`)}
    ${traceStatCard("zap", "复用命中率", fmtPct(stats.reuseHitRate), `命中 ${stats.reuseHit ?? 0} · 重建 ${stats.reuseMiss ?? 0}`)}
    ${traceStatCard("layers", "估算发送 / 全量 tokens", `${fmtNum(stats.sentTokensApprox)} / ${fmtNum(stats.fullTokensApprox)}`, `估算节省 ${fmtPct(stats.savedRatio)}（${fmtNum(stats.savedTokensApprox)} tokens）`)}
    ${traceStatCard("clock", "重建原因 · 会话", reasonsText, `${stats.sessions ?? 0} 个会话 · 最近 ${state.tracesLimit} 条缓冲`)}
  </div>`;

  const filterBar = state.tracesSession
    ? `<div class="trace-filter-bar">
        <span class="badge badge-brand">筛选会话：<span class="mono">${escapeHtml(state.tracesSession)}</span></span>
        <button class="btn btn-sm btn-ghost" type="button" data-act="clear-trace-session">${icon("x")}<span>清除筛选</span></button>
        <span class="trace-dim">当前显示 ${traces.length} 条</span>
      </div>`
    : "";

  const table = traces.length
    ? `<div class="trace-table">
        <div class="trace-head">
          <div>时间</div>
          <div>状态 / 协议</div>
          <div>模型 / 请求</div>
          <div>会话 / 复用</div>
          <div>tokens 发/全 · diff</div>
          <div>耗时</div>
        </div>
        ${traces.map(traceRow).join("")}
      </div>`
    : `<div class="empty">
        <div class="empty-icon">${icon("activity")}</div>
        <div class="empty-title">${state.tracesSession ? "该会话暂无轨迹" : "暂无请求轨迹"}</div>
        <div>发起一次模型请求后，这里会显示每轮的复用命中、重建原因与跨轮 diff</div>
      </div>`;

  return `
  ${statsHtml}
  <div class="section section-flush">
    <div class="section-head trace-section-head">
      <div>
        <h3>最近请求</h3>
        <div class="sub">点击任意一行查看「本轮 vs 上一轮」详情${d.payloadEnabled ? "；已开启脱敏抓包预览" : "；正文默认不入轨迹"}</div>
      </div>
      <div class="spacer"></div>
      <span class="badge ${d.payloadEnabled ? "badge-warn" : ""}">${d.payloadEnabled ? `抓包预览开启 · TTL ${Math.round((d.payloadTtlMs || 0) / 1000)}s` : "正文不入轨迹"}</span>
    </div>
    ${filterBar}
    ${table}
  </div>`;
}

function traceDiffCell(label, valueHtml) {
  return `<div class="trace-diff-cell"><div class="trace-diff-label">${escapeHtml(label)}</div><div class="trace-diff-value">${valueHtml}</div></div>`;
}

function openTraceModal(id) {
  const tr = (state.tracesData?.traces || []).find((x) => x.id === id);
  if (!tr) return toast("该轨迹已被挤出缓冲区", "err");

  const model = tr.modelKey || tr.model || tr.modelRequested || "—";
  const kv = [
    ["请求", `#${tr.id} · ${traceDateTime(tr.startedAt)}`],
    ["协议 / 路径", `${tr.protocol || ""} ${tr.path || ""}`],
    ["状态", `${tr.status || "—"}${tr.httpStatus ? ` · HTTP ${tr.httpStatus}` : ""}${tr.error ? ` · ${tr.error}` : ""}`],
    ["耗时", tr.durationMs != null ? `${tr.durationMs}ms` : "—"],
    ["模型", `${model}${tr.responseModel && tr.responseModel !== model ? ` → ${tr.responseModel}` : ""}`],
    ["思考档位 / 流式", `${tr.reasoningEffort ?? "—"} · ${tr.stream ? "流式" : "非流式"}`],
    ["会话键", tr.sessionKey || "（无）"],
    ["会话键来源", tr.sessionKeySource || "—"],
    ["上游 cid", tr.conversationId || "—"],
    ["账号", tr.accountId || "—"],
    ["输入条数 / messages", `${tr.inputCount ?? "—"} / ${tr.messages ?? "—"}`],
    ["prompt 字符", tr.promptChars ?? "—"],
    ["prompt 哈希", tr.promptHash || "—"],
    ["系统提示哈希", tr.systemHash || "—"],
    ["工具", tr.toolsEnabled ? (tr.toolNames || []).join("、") || "（已启用）" : "未启用"],
  ];
  const kvHtml = `<div class="trace-kv">${kv
    .map(([k, v]) => `<div class="trace-kv-item"><span class="trace-kv-k">${escapeHtml(k)}</span><span class="trace-kv-v ${/哈希|路径|键|cid|账号|会话/.test(k) ? "mono" : ""}">${escapeHtml(String(v ?? "—"))}</span></div>`)
    .join("")}</div>`;

  const reuseHtml = `<div class="trace-section-title">会话复用（S06）</div>
    <div class="trace-kv">
      <div class="trace-kv-item"><span class="trace-kv-k">结果</span><span class="trace-kv-v">${
        tr.reuseHit === true
          ? '<span class="badge badge-ok">增量复用命中</span>'
          : tr.reuseHit === false
            ? `<span class="badge badge-warn">全量重建</span> <span class="trace-dim">${escapeHtml(traceReasonLabel(tr.rebuildReason))}</span>`
            : "未参与自动复用"
      }</span></div>
      <div class="trace-kv-item"><span class="trace-kv-k">复用 / 增量</span><span class="trace-kv-v">${tr.reusedInputCount ?? 0} 条已复用 · 本轮发送 ${tr.deltaInputs ?? "—"} 条输入</span></div>
      <div class="trace-kv-item"><span class="trace-kv-k">发送 / 全量</span><span class="trace-kv-v">${tr.sentPromptChars ?? "—"} / ${tr.fullPromptChars ?? "—"} 字符 · ${tr.sentPromptTokensApprox ?? "—"} / ${tr.fullPromptTokensApprox ?? "—"} 估算 tokens</span></div>
      <div class="trace-kv-item"><span class="trace-kv-k">其他标记</span><span class="trace-kv-v">${[
        tr.toolNudgeRetry ? `工具纠偏重试（${tr.toolNudgeReason || "未知"}）` : "",
        tr.finishReason ? `finish=${tr.finishReason}` : "",
        tr.textLength != null ? `输出 ${tr.textLength} 字符` : "",
        tr.toolCalls != null ? `工具调用 ${tr.toolCalls} 次` : "",
      ]
        .filter(Boolean)
        .join(" · ") || "—"}</span></div>
    </div>`;

  let diffHtml;
  const df = tr.sessionDiff;
  if (!df || !df.hasPrev) {
    diffHtml = `<div class="trace-diff-empty">${
      tr.sessionKey ? "该会话首轮（或无同 sessionKey 的成功历史可对比）" : "无自动会话键，不参与跨轮 diff"
    }</div>`;
  } else {
    const stateBadge = (changed) => (changed ? '<span class="badge badge-warn">变化</span>' : '<span class="badge badge-ok">一致</span>');
    const signed = (n) => `${n >= 0 ? "+" : ""}${n}`;
    const toolsDelta = [
      df.toolsAdded?.length ? `新增：${df.toolsAdded.join("、")}` : "",
      df.toolsRemoved?.length ? `移除：${df.toolsRemoved.join("、")}` : "",
    ]
      .filter(Boolean)
      .join("；");
    diffHtml = `<div class="trace-diff-grid">
      ${traceDiffCell("轮次", `第 ${df.turn} 轮 · 对比 #${df.prevTraceId ?? "—"} <span class="trace-dim">${df.prevAt ? traceClock(df.prevAt) : ""}</span>`)}      ${traceDiffCell("输入条数", `${df.prevInputCount ?? "—"} → ${df.inputCount ?? "—"}（${signed(df.deltaMessages)}）`)}
      ${traceDiffCell("原始 messages", `${df.prevRawMessages ?? "—"} → ${df.rawMessages ?? "—"}（${signed(df.deltaPayloadMessages)}）`)}
      ${traceDiffCell("prompt 字符", `${df.prevPromptChars ?? "—"} → ${df.promptChars ?? "—"}（${signed(df.deltaPromptChars)}）`)}
      ${traceDiffCell("上游 cid", `<span class="mono">${escapeHtml(df.prevCid || "—")} → ${escapeHtml(tr.conversationId || "—")}</span> ${stateBadge(df.cidChanged)}`)}
      ${traceDiffCell("模型", `<span class="mono">${escapeHtml(df.prevModelKey || "—")} → ${escapeHtml(tr.modelKey || model)}</span> ${stateBadge(df.modelChanged)}`)}
      ${traceDiffCell("账号", `<span class="mono">${escapeHtml(df.prevAccountId || "—")} → ${escapeHtml(tr.accountId || "—")}</span> ${stateBadge(df.accountChanged)}`)}
      ${traceDiffCell("系统提示", stateBadge(df.systemChanged))}
      ${traceDiffCell("工具清单", `${df.prevToolsCount} → ${df.toolsCount} 项 ${stateBadge(df.toolsChanged)}${toolsDelta ? ` <span class="trace-dim">${escapeHtml(toolsDelta)}</span>` : ""}`)}
      ${traceDiffCell("prompt 哈希", `<span class="mono">${escapeHtml(df.prevPromptHash || "—")} → ${escapeHtml(tr.promptHash || "—")}</span> ${df.promptHashChanged ? '<span class="badge badge-brand">新一轮</span>' : stateBadge(false)}`)}
    </div>`;
  }

  let payloadHtml = "";
  if (tr.tracePayload) {
    payloadHtml = `<div class="trace-section-title">脱敏抓包预览 <span class="trace-dim">${tr.tracePayload.expiresAt ? `至 ${traceDateTime(tr.tracePayload.expiresAt)} 过期` : "跟随缓冲"}</span></div>
      <div class="trace-dim">本轮实际发送（${tr.tracePayload.sentChars} 字符，已截断脱敏）</div>
      <pre class="trace-pre">${escapeHtml(tr.tracePayload.sentPreview || "")}</pre>
      <div class="trace-dim">全量 prompt（${tr.tracePayload.fullChars} 字符，已截断脱敏）</div>
      <pre class="trace-pre">${escapeHtml(tr.tracePayload.fullPreview || "")}</pre>`;
  }

  const sessionKey = tr.sessionKey || "";
  modal({
    title: `请求 #${tr.id}`,
    desc: `${tr.status || "—"} · ${model} · ${traceDateTime(tr.startedAt)}`,
    size: "lg",
    body: `
      <div class="trace-detail">
        ${kvHtml}
        <div class="trace-section-title">本轮 vs 上一轮（同 sessionKey）</div>
        ${diffHtml}
        ${reuseHtml}
        ${payloadHtml}
      </div>`,
    actions: [
      ...(sessionKey
        ? [
            {
              label: "筛选该会话",
              onClick: ({ close }) => {
                state.tracesSession = sessionKey;
                state.tracesSignature = "";
                close();
                loadTraces();
              },
            },
          ]
        : []),
      { label: "关闭", kind: "ghost", onClick: ({ close }) => close() },
    ],
  });
}

async function loadTraces({ silent = false } = {}) {
  if (state.tracesLoading) return;
  state.tracesLoading = true;
  try {
    const data = await API.traces({ limit: state.tracesLimit, session: state.tracesSession });
    const sig = JSON.stringify({ t: data.traces, s: data.stats, p: data.payloadEnabled, q: data.sessionKey });
    const changed = sig !== state.tracesSignature;
    state.tracesData = data;
    state.tracesError = "";
    state.tracesSignature = sig;
    if (state.route === "traces" && (changed || !silent)) renderPage({ animate: false });
  } catch (e) {
    if (e.code === 401) return doLogout();
    state.tracesError = e.message || "加载失败";
    if (state.route === "traces" && !silent) renderPage({ animate: false });
  } finally {
    state.tracesLoading = false;
  }
}

function startTracesPolling() {
  stopTracesPolling();
  state.tracesTimer = setInterval(() => {
    if (!state.authed || document.hidden || state.route !== "traces") return;
    loadTraces({ silent: true }).catch(() => {});
  }, 5000);
}

function stopTracesPolling() {
  if (state.tracesTimer) clearInterval(state.tracesTimer);
  state.tracesTimer = null;
}

/* ---------- 设置 ---------- */

function pageSettings() {
  return `
  <div class="grid-2" style="margin-bottom:16px">
    <div class="section" style="margin-bottom:0">
      <div class="section-head">
        <h3>修改我的密码</h3>
      </div>
      <p class="faint" style="font-size:12.5px;margin-bottom:14px">修改成功后会立即退出当前会话，需要使用新密码重新登录。</p>
      <form id="pwdForm">
        <div class="field">
          <label for="newPwd">新密码</label>
          <div class="input-wrap">
            <input class="input" type="password" id="newPwd" autocomplete="new-password" placeholder="请输入至少 6 位新密码" />
            <button class="input-eye" type="button" data-eye="newPwd" tabindex="-1" title="显示或隐藏密码">${icon("eye")}</button>
          </div>
        </div>
        <div class="row" style="gap:8px;margin-top:16px">
          <button class="btn btn-primary" type="submit">${icon("lock")}更新密码</button>
          <button class="btn btn-ghost" type="button" data-act="logout">${icon("logout")}退出登录</button>
        </div>
      </form>
    </div>

    <div class="section" style="margin-bottom:0">
      <div class="section-head">
        <h3>运行环境</h3>
      </div>
      <div class="kv-list">
        <div class="kv-row">
          <span class="kv-k">当前用户</span>
          <span class="kv-v mono">${escapeHtml(state.me?.username || "—")}</span>
        </div>
        <div class="kv-row">
          <span class="kv-k">用户角色</span>
          <span class="kv-v">${state.me?.role === "admin" ? "管理员" : "普通用户"}</span>
        </div>
        <div class="kv-row">
          <span class="kv-k">服务版本</span>
          <span class="kv-v mono">v${APP_VERSION}</span>
        </div>
        <div class="kv-row">
          <span class="kv-k">服务地址</span>
          <span class="kv-v mono">${escapeHtml(location.origin)}</span>
        </div>
        <div class="kv-row">
          <span class="kv-k">豆包账号 / API Key</span>
          <span class="kv-v tnum">${state.data?.accounts?.length || 0} 个账号 · ${state.data?.keys?.length || 0} 个 Key</span>
        </div>
      </div>
    </div>
  </div>

  <div class="notice">
    ${icon("info")}
    <div>本项目通过豆包客户端同款接口访问模型，非官方 API；使用会消耗对应账号额度。所有凭证与密钥均存储于本机 <code class="mono">data/</code> 目录，请妥善保管，切勿外发或提交至代码仓库。</div>
  </div>`;
}

/* ============================================================
   交互分发
   ============================================================ */

async function onContentClick(e) {
  const t = e.target.closest("[data-act], [data-copy]");
  if (!t) return;

  if (t.dataset.copy !== undefined) {
    const ok = await copyText(t.dataset.copy);
    if (ok) {
      t.classList.add("ok");
      t.innerHTML = icon("check");
      setTimeout(() => {
        t.classList.remove("ok");
        t.innerHTML = icon("copy");
      }, 1400);
      toast("已复制到剪贴板");
    } else toast("复制失败", "err");
    return;
  }

  switch (t.dataset.act) {
    case "refresh":
      await refreshData({ manual: true });
      toast("已刷新");
      break;
    case "goto-accounts":
      location.hash = "#/accounts";
      break;
    case "show-curl":
      showCurlModal();
      break;
    case "add-account":
      openAddAccountModal();
      break;
    case "import-client":
      await doImportClient(t);
      break;
    case "set-strategy":
      await doSetStrategy(t.dataset.strategy);
      break;
    case "activate":
      await doActivate(t.dataset.id);
      break;
    case "refresh-credits":
      await doRefreshCredits(t.dataset.id, t);
      break;
    case "edit-credits":
      openEditCreditsModal(t.dataset.id);
      break;
    case "restore-account":
      await doRestoreAccount(t.dataset.id);
      break;
    case "toggle-account":
      await doToggleAccount(t.dataset.id, t.dataset.enabled === "1");
      break;
    case "del-account":
      await doDeleteAccount(t.dataset.id);
      break;
    case "new-key":
      openNewKeyModal();
      break;
    case "toggle-key":
      await doToggleKey(t.dataset.id, t.dataset.enabled === "1");
      break;
    case "del-key":
      await doDeleteKey(t.dataset.id);
      break;
    case "new-user":
      openNewUserModal();
      break;
    case "toggle-role":
      await doToggleRole(t.dataset.id, t.dataset.name, t.dataset.role);
      break;
    case "del-user":
      await doDeleteUser(t.dataset.id, t.dataset.name);
      break;
    case "reset-pwd":
      openResetPasswordModal(t.dataset.id, t.dataset.name);
      break;
    case "refresh-traces":
      await loadTraces({ manual: true });
      toast("轨迹已刷新");
      break;
    case "open-trace":
      openTraceModal(Number(t.dataset.id));
      break;
    case "clear-trace-session":
      state.tracesSession = "";
      state.tracesSignature = "";
      await loadTraces();
      break;
    case "logout":
      await doLogout();
      break;
  }
}

function isUserEditing() {
  if (isModalOpen()) return true;
  const el = document.activeElement;
  if (!el) return false;
  const tag = el.tagName;
  return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT";
}

async function refreshData({ manual = false } = {}) {
  try {
    state.data = await API.overview();
    state.me = state.data.me || state.me;
    syncSidebarStatus();
    if (manual || !isUserEditing()) {
      // 轨迹页由自己的轮询刷新，概览轮询不重绘该页
      if (state.route === "traces" && !manual) return;
      renderPage({ animate: false });
      syncHeader();
    }
  } catch (e) {
    if (e.code === 401) return doLogout();
    if (manual) toast(e.message, "err");
  }
}

/* ---------- 账号 ---------- */

async function doSetStrategy(strategy) {
  if (!strategy || strategy === state.data?.strategy) return;
  try {
    await API.setStrategy(strategy);
    await refreshData({ manual: true });
    toast(`已切换调度策略：${STRATEGY_INFO[strategy]?.label || strategy}`);
  } catch (e) {
    toast(e.message, "err");
  }
}

async function doActivate(id) {
  try {
    await API.activate(id);
    await refreshData({ manual: true });
    toast("已切换当前账号");
  } catch (e) {
    toast(e.message, "err");
  }
}

async function doRefreshCredits(id, btn) {
  if (btn) btn.disabled = true;
  try {
    const r = await API.refreshCredits(id);
    await refreshData({ manual: true });
    const c = r.credits !== null && r.credits !== undefined ? r.credits : "未知";
    toast(`积分已刷新：${c}${r.note ? `（${r.note}）` : ""}`);
  } catch (e) {
    await refreshData({ manual: false });
    toast(`刷新积分失败：${e.message}`, "err");
  } finally {
    if (btn) btn.disabled = false;
  }
}

async function doImportClient(btn) {
  if (btn) btn.disabled = true;
  try {
    toast("正在读取本机豆包工作客户端登录态…");
    const r = await API.importClient({});
    await refreshData({ manual: true });
    toast(`已从客户端读取账号：${r.account?.name || "成功"}（${r.cookieCount || 0} 个 Cookie）`);
    // 导入后顺便探测一次真实积分
    if (r.account?.id) {
      try {
        const c = await API.refreshCredits(r.account.id);
        await refreshData({ manual: true });
        toast(`积分已刷新：${c.credits ?? "未知"}${c.note ? `（${c.note}）` : ""}`);
      } catch {}
    }
  } catch (e) {
    toast(`读取客户端失败：${e.message}`, "err");
  } finally {
    if (btn) btn.disabled = false;
  }
}

function openEditCreditsModal(id) {
  const acc = state.data?.accounts?.find((a) => a.id === id);
  if (!acc) return;
  modal({
    title: `编辑「${acc.name || "账号"}」积分`,
    desc: "留空将清除已记录的积分值；填入大于 0 的数值会自动恢复耗尽状态",
    body: `
      <div class="field">
        <label for="edCredits">积分余额</label>
        <input class="input" id="edCredits" type="number" min="0" placeholder="例如：1000" value="${acc.credits ?? ""}" />
      </div>
      <div class="field" style="margin-bottom:0">
        <label for="edNote">备注（可选）</label>
        <input class="input" id="edNote" placeholder="例如：会员赠送 / 手动校准" value="${escapeHtml(acc.creditsNote || "")}" />
      </div>`,
    actions: [
      { label: "取消", onClick: ({ close }) => close() },
      {
        label: "保存",
        kind: "primary",
        onClick: async ({ close, root: r }) => {
          const raw = r.querySelector("#edCredits").value.trim();
          const note = r.querySelector("#edNote").value.trim();
          const credits = raw === "" ? null : Number(raw);
          try {
            await API.setCredits(id, credits, note);
            close();
            await refreshData({ manual: true });
            toast("积分已更新");
          } catch (e) {
            toast(e.message, "err");
          }
        },
      },
    ],
  });
}

async function doRestoreAccount(id) {
  try {
    await API.restoreAccount(id);
    await refreshData({ manual: true });
    toast("账号已恢复为正常状态");
  } catch (e) {
    toast(e.message, "err");
  }
}

async function doToggleAccount(id, enabled) {
  const acc = state.data?.accounts?.find((a) => a.id === id);
  try {
    await API.setAccountEnabled(id, enabled);
    await refreshData({ manual: true });
    toast(`${enabled ? "已启用" : "已禁用"}账号：${acc?.name || id}`);
  } catch (e) {
    toast(e.message, "err");
  }
}

async function doDeleteAccount(id) {
  const acc = state.data?.accounts?.find((a) => a.id === id);
  modal({
    title: "删除豆包账号",
    desc: `确定删除「${acc?.name || "该账号"}」？删除后需重新登录才能恢复。`,
    actions: [
      { label: "取消", onClick: ({ close }) => close() },
      {
        label: "确认删除",
        kind: "danger",
        onClick: async ({ close }) => {
          try {
            await API.removeAccount(id);
            close();
            await refreshData({ manual: true });
            toast("账号已删除");
          } catch (e) {
            toast(e.message, "err");
          }
        },
      },
    ],
  });
}

function openAddAccountModal() {
  let timer = null;
  let closed = false;
  const stop = () => {
    if (timer) clearInterval(timer);
    timer = null;
  };

  const m = modal({
    title: "扫码绑定豆包账号",
    desc: "打开豆包 App → 对话 → 右下角 + → 扫一扫",
    onClose: () => {
      closed = true;
      stop();
    },
    body: `
      <div class="qr-stage is-loading" id="modalQr">
        <div class="skeleton" style="width:100%;height:100%;border-radius:6px"></div>
      </div>
      <div class="auth-status" id="modalQrStatus"><span class="dot dot-warn"></span><span>正在获取二维码…</span></div>
      <div id="modalQrRetry" style="display:none;text-align:center;margin-top:8px">
        <button class="btn btn-sm" type="button" id="btnRetryQr">${icon("refresh")}重新获取二维码</button>
      </div>`,
    actions: [{ label: "关闭", onClick: ({ close }) => close() }],
  });

  const retryBox = m.root.querySelector("#modalQrRetry");
  m.root.querySelector("#btnRetryQr").addEventListener("click", () => loadQr());

  function setStatus(text, kind) {
    const el = m.root.querySelector("#modalQrStatus");
    if (el) el.innerHTML = `<span class="dot dot-${kind}"></span><span>${escapeHtml(text)}</span>`;
  }

  async function loadQr() {
    stop();
    retryBox.style.display = "none";
    const stage = m.root.querySelector("#modalQr");
    stage.className = "qr-stage is-loading";
    stage.innerHTML = `<div class="skeleton" style="width:100%;height:100%;border-radius:6px"></div>`;
    setStatus("正在获取二维码…", "warn");

    try {
      const qr = await API.newQr();
      if (closed) return;
      stage.className = "qr-stage";
      stage.innerHTML = `<img src="${qr.qrcode}" alt="豆包扫码二维码"/><div class="scanline"></div>`;
      setStatus("等待扫码…", "warn");

      let n = 0;
      timer = setInterval(async () => {
        if (closed) return stop();
        if (++n > 160) {
          stop();
          setStatus("二维码已过期", "err");
          retryBox.style.display = "block";
          return;
        }
        try {
          const d = await API.pollQr(qr.token);
          if (closed) return stop();
          if (d.status === "scanned" || d.status === "scanning") {
            setStatus("已扫码，请在手机端确认登录", "warn");
          } else if (d.status === "success") {
            stop();
            setStatus("绑定成功", "ok");
            closeModal();
            await refreshData({ manual: true });
            toast("豆包账号已绑定");
          } else if (d.status === "confirmed_no_cookie") {
            stop();
            setStatus(d.message || "扫码已确认，但没拿到登录态，请重试", "err");
            retryBox.style.display = "block";
          } else if (d.status === "error") {
            stop();
            setStatus(d.message || "扫码状态查询失败，请重试", "err");
            retryBox.style.display = "block";
          } else if (d.status === "expired" || d.status === "canceled") {
            stop();
            setStatus(d.status === "canceled" ? "已取消扫码" : "二维码已过期", "err");
            retryBox.style.display = "block";
          } else if (d.status && d.status !== "new" && d.status !== "unknown") {
            setStatus(`扫码状态：${d.status}${d.message ? "（" + d.message + "）" : ""}`, "err");
          }
        } catch {}
      }, 2000);
    } catch (e) {
      if (closed) return;
      setStatus("获取失败：" + e.message, "err");
      retryBox.style.display = "block";
    }
  }

  loadQr();
}

/* ---------- API Key ---------- */

function openNewKeyModal() {
  modal({
    title: "生成 API Key",
    desc: "明文密钥仅在创建时展示一次，请及时保存",
    body: `
      <div class="field">
        <label for="keyName">名称</label>
        <input class="input" id="keyName" placeholder="例如：Cherry Studio / 本地开发" />
      </div>
      <div class="field" style="margin-bottom:0">
        <label for="keyQuota">每日调用额度（0 表示不限）</label>
        <input class="input" id="keyQuota" type="number" min="0" placeholder="0" />
      </div>`,
    actions: [
      { label: "取消", onClick: ({ close }) => close() },
      {
        label: "生成",
        kind: "primary",
        onClick: async ({ close, root: r }) => {
          const name = r.querySelector("#keyName").value.trim();
          const quota = Number(r.querySelector("#keyQuota").value) || 0;
          try {
            const k = await API.createKey({ name, quotaPerDay: quota });
            close();
            showSecretModal("API Key 已生成", "明文只显示这一次，关闭后无法再次查看", k.key);
            await refreshData({ manual: true });
          } catch (e) {
            toast(e.message, "err");
          }
        },
      },
    ],
  });
}

function showSecretModal(title, desc, secret) {
  const m = modal({
    title,
    desc,
    body: `
      <div class="endpoint" style="margin:0">
        <div class="v mono" style="font-size:12.5px">${escapeHtml(secret)}</div>
        <button class="icon-btn" type="button" data-copy-secret title="复制">${icon("copy")}</button>
      </div>`,
    actions: [
      {
        label: "复制并关闭",
        kind: "primary",
        onClick: async ({ close }) => {
          await copyText(secret);
          close();
          toast("已复制到剪贴板");
        },
      },
    ],
  });
  m.root.querySelector("[data-copy-secret]").addEventListener("click", async () => {
    const ok = await copyText(secret);
    toast(ok ? "已复制到剪贴板" : "复制失败", ok ? "ok" : "err");
  });
}

async function doToggleKey(id, enabled) {
  try {
    await API.toggleKey(id, enabled);
    await refreshData({ manual: true });
    toast(enabled ? "Key 已启用" : "Key 已禁用");
  } catch (e) {
    toast(e.message, "err");
  }
}

async function doDeleteKey(id) {
  const k = state.data?.keys?.find((x) => x.id === id);
  modal({
    title: "删除 API Key",
    desc: `删除「${k?.name || "该 Key"}」后，使用该密钥的客户端将立即失效。`,
    actions: [
      { label: "取消", onClick: ({ close }) => close() },
      {
        label: "确认删除",
        kind: "danger",
        onClick: async ({ close }) => {
          try {
            await API.deleteKey(id);
            close();
            await refreshData({ manual: true });
            toast("Key 已删除");
          } catch (e) {
            toast(e.message, "err");
          }
        },
      },
    ],
  });
}

/* ---------- 用户 ---------- */

function openNewUserModal() {
  modal({
    title: "添加用户",
    desc: "不填写密码将自动生成 12 位随机密码",
    body: `
      <div class="field">
        <label for="nuName">用户名</label>
        <input class="input" id="nuName" placeholder="3–32 位字母、数字、下划线" />
      </div>
      <div class="field">
        <label for="nuPwd">初始密码（至少 6 位）</label>
        <input class="input" id="nuPwd" placeholder="留空则自动生成" />
      </div>
      <div class="field" style="margin-bottom:0">
        <label for="nuRole">角色</label>
        <select class="input" id="nuRole">
          <option value="user">普通用户</option>
          <option value="admin">管理员</option>
        </select>
      </div>`,
    actions: [
      { label: "取消", onClick: ({ close }) => close() },
      {
        label: "创建",
        kind: "primary",
        onClick: async ({ close, root: r }) => {
          const username = r.querySelector("#nuName").value.trim();
          let password = r.querySelector("#nuPwd").value.trim();
          const role = r.querySelector("#nuRole").value;
          if (!password) password = randomPassword(12);
          try {
            await API.createUser({ username, password, role });
            close();
            showSecretModal("用户已创建", `账号 ${username} 的初始密码仅显示这一次，请转交给对方`, password);
            await refreshData({ manual: true });
          } catch (e) {
            toast(e.message, "err");
          }
        },
      },
    ],
  });
}

function openResetPasswordModal(id, name) {
  modal({
    title: `重置「${name}」的密码`,
    desc: "重置后该用户会被立即踢下线",
    body: `
      <div class="field" style="margin-bottom:0">
        <label for="rpPwd">新密码</label>
        <input class="input" id="rpPwd" placeholder="至少 6 位字符" />
      </div>`,
    actions: [
      { label: "取消", onClick: ({ close }) => close() },
      {
        label: "确认重置",
        kind: "primary",
        onClick: async ({ close, root: r }) => {
          const pwd = r.querySelector("#rpPwd").value.trim();
          if (pwd.length < 6) return toast("密码至少 6 位", "err");
          try {
            await API.resetUserPassword(id, pwd);
            close();
            toast("密码已重置");
            await refreshData({ manual: true });
          } catch (e) {
            toast(e.message, "err");
          }
        },
      },
    ],
  });
}

async function doToggleRole(id, name, nextRole) {
  const label = nextRole === "admin" ? "管理员" : "普通用户";
  modal({
    title: "修改用户角色",
    desc: `确定将「${name}」调整为${label}？`,
    actions: [
      { label: "取消", onClick: ({ close }) => close() },
      {
        label: "确认修改",
        kind: "primary",
        onClick: async ({ close }) => {
          try {
            await API.setUserRole(id, nextRole);
            close();
            await refreshData({ manual: true });
            toast(`已调整为${label}`);
          } catch (e) {
            toast(e.message, "err");
          }
        },
      },
    ],
  });
}

async function doDeleteUser(id, name) {
  modal({
    title: "删除用户",
    desc: `确定删除「${name}」？该用户的登录会话将立即失效。`,
    actions: [
      { label: "取消", onClick: ({ close }) => close() },
      {
        label: "确认删除",
        kind: "danger",
        onClick: async ({ close }) => {
          try {
            await API.deleteUser(id);
            close();
            await refreshData({ manual: true });
            toast("用户已删除");
          } catch (e) {
            toast(e.message, "err");
          }
        },
      },
    ],
  });
}

/* ---------- 设置 ---------- */

async function doSavePassword() {
  const input = document.getElementById("newPwd");
  const pwd = input?.value?.trim();
  if (!pwd || pwd.length < 6) return toast("新密码至少 6 位", "err");
  try {
    await API.setPassword(pwd);
    toast("密码已修改，请重新登录");
    setTimeout(() => {
      stopOverviewPolling();
      state.authed = false;
      state.data = null;
      state.me = null;
      renderAuth();
    }, 850);
  } catch (e) {
    toast(e.message, "err");
  }
}

/* ---------- 调用示例（Tab + 一键复制） ---------- */

function showCurlModal() {
  const key = "sk-dob-YOUR_API_KEY";
  const base = location.origin;

  const samples = [
    {
      id: "chat",
      label: "OpenAI Chat",
      endpoint: "POST /v1/chat/completions",
      cmd: `curl ${base}/v1/chat/completions \\\n  -H "Authorization: Bearer ${key}" \\\n  -H "Content-Type: application/json" \\\n  -d '{"model":"person-deepseek-v4-1-flash-261017","messages":[{"role":"user","content":"你好"}],"stream":true}'`,
    },
    {
      id: "anthropic",
      label: "Anthropic",
      endpoint: "POST /v1/messages",
      cmd: `curl ${base}/v1/messages \\\n  -H "x-api-key: ${key}" \\\n  -H "Content-Type: application/json" \\\n  -d '{"model":"person-deepseek-v4-1-flash-261017","max_tokens":1024,"messages":[{"role":"user","content":"你好"}]}'`,
    },
    {
      id: "responses",
      label: "OpenAI Responses",
      endpoint: "POST /v1/responses",
      cmd: `curl ${base}/v1/responses \\\n  -H "Authorization: Bearer ${key}" \\\n  -H "Content-Type: application/json" \\\n  -d '{"model":"person-deepseek-v4-1-flash-261017","input":"你好"}'`,
    },
  ];

  let active = samples[0];

  const m = modal({
    title: "API 调用示例",
    desc: "请将示例中的 sk-dob-YOUR_API_KEY 替换为你生成的真实 Key",
    size: "lg",
    body: `
      <div class="tabs" id="curlTabs">
        ${samples
          .map((s, i) => `<button class="tab-btn ${i === 0 ? "active" : ""}" type="button" data-tab="${s.id}">${s.label}</button>`)
          .join("")}
      </div>
      <div class="code-box">
        <div class="code-copy-bar">
          <span class="mono" id="curlEndpoint">${active.endpoint}</span>
          <button class="code-copy-btn" type="button" id="curlCopyBtn">${icon("copy")}<span>复制命令</span></button>
        </div>
        <pre class="mono" id="curlPre">${escapeHtml(active.cmd)}</pre>
      </div>`,
    actions: [{ label: "关闭", onClick: ({ close }) => close() }],
  });

  m.root.querySelector("#curlTabs").addEventListener("click", (e) => {
    const btn = e.target.closest("[data-tab]");
    if (!btn) return;
    const found = samples.find((s) => s.id === btn.dataset.tab);
    if (!found) return;
    active = found;
    m.root.querySelectorAll(".tab-btn").forEach((b) => b.classList.toggle("active", b === btn));
    m.root.querySelector("#curlEndpoint").textContent = active.endpoint;
    m.root.querySelector("#curlPre").textContent = active.cmd;
  });

  m.root.querySelector("#curlCopyBtn").addEventListener("click", async () => {
    const ok = await copyText(active.cmd);
    toast(ok ? "命令已复制" : "复制失败", ok ? "ok" : "err");
  });
}

/* ============================================================
   辅助工具
   ============================================================ */

function bindEyeButtons(container) {
  container.querySelectorAll("[data-eye]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const inp = container.querySelector(`#${btn.dataset.eye}`);
      if (!inp) return;
      const show = inp.type === "password";
      inp.type = show ? "text" : "password";
      btn.innerHTML = icon(show ? "eyeOff" : "eye");
      inp.focus();
    });
  });
}

function startOverviewPolling() {
  stopOverviewPolling();
  state.overviewTimer = setInterval(() => {
    if (!state.authed || document.hidden) return;
    refreshData({ manual: false }).catch(() => {});
  }, 15000);
}

function stopOverviewPolling() {
  if (state.overviewTimer) clearInterval(state.overviewTimer);
  state.overviewTimer = null;
}

function todayKey(d = new Date()) {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

function usageSeries(keys, days) {
  const out = [];
  for (let i = days - 1; i >= 0; i--) {
    const d = new Date();
    d.setDate(d.getDate() - i);
    const k = todayKey(d);
    const value = keys.reduce((s, x) => s + (x.dayUsage?.[k] || 0), 0);
    out.push({ label: `${d.getMonth() + 1}/${d.getDate()}`, value, today: i === 0 });
  }
  return out;
}

function avatarInitial(name) {
  const n = name || "?";
  return escapeHtml(String(n).trim().slice(0, 1).toUpperCase());
}

function randomPassword(len = 12) {
  const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789";
  const arr = new Uint8Array(len);
  crypto.getRandomValues(arr);
  return Array.from(arr, (b) => alphabet[b % alphabet.length]).join("");
}

boot();
