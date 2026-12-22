/**
 * 轻量请求轨迹（内存环形缓冲）。
 *
 * 只保留最近 N 条请求的元信息摘要，用于排查超时/风控/工具调用异常：
 * - 不保存 prompt 正文、messages、Cookie、API Key 等敏感内容
 * - 仅内存保存，重启清空，不落盘
 */
import { config } from "./config.js";

const capacity = Math.max(0, Math.floor(Number(config.traceBufferSize) || 0));
const records = [];
let nextId = 1;

function clone(obj) {
  try {
    return JSON.parse(JSON.stringify(obj));
  } catch {
    return obj;
  }
}

export function resetTraces() {
  records.length = 0;
  nextId = 1;
}

/**
 * 开始记录一条请求轨迹。
 * @param {object} meta 初始元信息（路径、模型、工具数量等，不含敏感内容）
 * @returns {{ id: number, update: (patch?: object) => void, finish: (patch?: object) => void, snapshot: () => object }}
 */
export function startTrace(meta = {}) {
  const id = nextId++;
  const startedAt = Date.now();
  const rec = {
    id,
    startedAt: new Date(startedAt).toISOString(),
    status: "running",
    ...meta,
  };
  if (capacity > 0) {
    records.push(rec);
    while (records.length > capacity) records.shift();
  }
  return {
    id,
    update(patch = {}) {
      if (patch && typeof patch === "object") Object.assign(rec, patch);
    },
    finish(patch = {}) {
      if (patch && typeof patch === "object") Object.assign(rec, patch);
      rec.finishedAt = new Date().toISOString();
      rec.durationMs = Date.now() - startedAt;
    },
    snapshot() {
      return clone(rec);
    },
  };
}

/** 返回最近的轨迹（新的在前） */
export function listTraces(limit = 20) {
  if (capacity <= 0) return [];
  const n = Math.max(1, Math.min(Number(limit) || 20, capacity));
  return records.slice(-n).reverse().map(clone);
}
