/**
 * 通用小工具：可取消等待、AbortError 构造、Cookie 头拼接。
 * 供 completion / pacer / conversations / client / upload / workclient 共用。
 */

export function createAbortError(signal) {
  if (signal?.reason instanceof Error) return signal.reason;
  const err = new Error("请求已取消");
  err.name = "AbortError";
  return err;
}

/** 等待 ms 毫秒；期间 signal 中止会立即 reject AbortError */
export function sleep(ms, signal) {
  if (signal?.aborted) return Promise.reject(createAbortError(signal));
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(createAbortError(signal));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/** Cookie 数组 [{ name, value }] → 请求头 Cookie 字符串 */
export function cookieHeader(cookies) {
  return (cookies || []).map((c) => `${c.name}=${c.value}`).join("; ");
}
