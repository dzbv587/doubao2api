/**
 * 单账号请求节流（RequestPacer 简化版）。
 *
 * 对一个账号的请求做“最小间隔 + 随机抖动”排队：同一 key 的下一次请求至少要等
 * minRequestIntervalMs，再叠加 0..requestJitterMs 的随机抖动，避免 agent 在工具循环里
 * 连续高速请求上游而被判定为脚本。minRequestIntervalMs <= 0 时完全关闭（测试用）。
 */
import { config } from "../config.js";

const nextAllowedAt = new Map();

export function resetPacer() {
  nextAllowedAt.clear();
}

function sleepWithSignal(ms, signal) {
  if (signal?.aborted) {
    const err = new Error("请求已取消");
    err.name = "AbortError";
    return Promise.reject(err);
  }
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      const err = new Error("请求已取消");
      err.name = "AbortError";
      reject(err);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * 为指定账号 key 占用一个发起时刻，必要时等待到该时刻。
 * @param {string} key 账号 id
 * @param {{ signal?: AbortSignal, minIntervalMs?: number, jitterMs?: number, now?: () => number }} [opts]
 */
export async function paceRequest(
  key,
  {
    signal,
    minIntervalMs = config.minRequestIntervalMs,
    jitterMs = config.requestJitterMs,
    now = Date.now,
  } = {},
) {
  const base = Math.max(0, Number(minIntervalMs) || 0);
  if (base <= 0) return;
  const jitterMax = Math.max(0, Number(jitterMs) || 0);
  const nowMs = now();
  const prev = nextAllowedAt.get(key) || 0;
  const jitter = jitterMax > 0 ? Math.random() * jitterMax : 0;
  const reservedAt = prev ? Math.max(nowMs, prev + base + jitter) : nowMs;
  nextAllowedAt.set(key, reservedAt);
  const wait = reservedAt - nowMs;
  if (wait > 0) await sleepWithSignal(wait, signal);
}
