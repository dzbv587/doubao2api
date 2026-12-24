// 检查页面 console 错误与异常

const url = process.argv[2] || "http://127.0.0.1:8787/";
const waitMs = Number(process.argv[3] || 5000);

const ver = await (await fetch("http://127.0.0.1:9222/json/version")).json();
const ws = new WebSocket(ver.webSocketDebuggerUrl);
let id = 0;
const pending = new Map();
const logs = [];

function send(method, params = {}, sessionId) {
  const msgId = ++id;
  ws.send(JSON.stringify({ id: msgId, method, params, ...(sessionId ? { sessionId } : {}) }));
  return new Promise((res, rej) => {
    pending.set(msgId, { res, rej });
    setTimeout(() => { if (pending.has(msgId)) { pending.delete(msgId); rej(new Error("timeout " + method)); } }, 30000);
  });
}

ws.addEventListener("message", (ev) => {
  const m = JSON.parse(ev.data);
  if (m.id && pending.has(m.id)) {
    const { res, rej } = pending.get(m.id);
    pending.delete(m.id);
    m.error ? rej(new Error(JSON.stringify(m.error))) : res(m.result);
    return;
  }
  if (m.method === "Runtime.consoleAPICalled") {
    const level = m.params.type;
    const text = (m.params.args || []).map((a) => a.value ?? a.description ?? "").join(" ");
    if (level === "error" || level === "warning") logs.push(`[console.${level}] ${text}`);
  }
  if (m.method === "Runtime.exceptionThrown") {
    const d = m.params.exceptionDetails;
    logs.push(`[exception] ${d.text} ${d.exception?.description || ""}`);
  }
  if (m.method === "Log.entryAdded") {
    const e = m.params.entry;
    if (e.level === "error") logs.push(`[log.${e.level}] ${e.text}`);
  }
});

await new Promise((r) => ws.addEventListener("open", r));

const ctx = await send("Target.createBrowserContext", { disposeOnDetach: false });
const t = await send("Target.createTarget", { url: "about:blank", browserContextId: ctx.browserContextId });
const att = await send("Target.attachToTarget", { targetId: t.targetId, flatten: true });
const sid = att.sessionId;

await send("Runtime.enable", {}, sid);
await send("Log.enable", {}, sid);
await send("Page.enable", {}, sid);
await send("Emulation.setDeviceMetricsOverride", { width: 1200, height: 900, deviceScaleFactor: 1, mobile: false }, sid);
await send("Page.navigate", { url }, sid);
await new Promise((r) => setTimeout(r, waitMs));

const st = await send("Runtime.evaluate", {
  expression: `JSON.stringify({
    title: document.title,
    hasShell: !!document.querySelector('.shell, .auth-card'),
    navCount: document.querySelectorAll('.nav-item').length,
    bodyLen: document.body.innerText.length
  })`,
  returnByValue: true,
}, sid);

console.log("page:", st.result?.value);
console.log("\n=== errors/warnings ===");
if (!logs.length) console.log("(none)");
else logs.slice(0, 20).forEach((l) => console.log(l));

await send("Target.closeTarget", { targetId: t.targetId });
await send("Target.disposeBrowserContext", { browserContextId: ctx.browserContextId }).catch(() => {});
ws.close();
