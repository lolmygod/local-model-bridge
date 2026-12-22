/**
 * 引擎日志：**唯一一处**读 `logs/upstream-<port>.log` 的地方。
 *
 * 为什么单独一个模块：启动期要读它取容量（`upstream.mjs`）、控制面要读它取
 * 「引擎上次收到的输出预算」（`control.mjs`）、解析器要从文本里抠池大小
 * （原先住在 `quota.mjs` —— 一个纯算法模块里放日志正则，是分层错位）。
 * 三处各写一遍读取逻辑的后果：水位线/截断处理只在一处有，另两处会静默读到旧数据。
 *
 * ⚠ 日志是**追加写**的（`spawnDetached` 用覆盖模式开文件，但同一进程内持续追加），
 *   所以「读新增部分」必须传水位线；水位大于文件大小说明日志被截断，要从 0 读。
 */
import fs from 'node:fs';
import path from 'node:path';
import { ROOT } from './root.mjs';

/** 引擎日志落点。 */
export const engineLogPath = (config) =>
  path.join(ROOT, 'logs', `upstream-${config.model?.serve?.port}.log`);

/** 读 `fromOffset` 之后新增的日志；水位大于文件大小（被截断）时从 0 读。 */
export function engineLogSince(config, fromOffset) {
  try {
    const fd = fs.openSync(engineLogPath(config), 'r');
    try {
      const size = fs.fstatSync(fd).size;
      const start = fromOffset > size ? 0 : fromOffset;
      if (start >= size) return '';
      const buf = Buffer.alloc(size - start);
      fs.readSync(fd, buf, 0, buf.length, start);
      return buf.toString('utf8');
    } finally { fs.closeSync(fd); }
  } catch {
    return '';
  }
}

/** 当前日志大小（水位线起点）。文件不存在 = 0。 */
export const engineLogSize = (config) => {
  try { return fs.statSync(engineLogPath(config)).size; } catch { return 0; }
};

/** 读最后几行，用于启动失败时的现场汇报。 */
export function engineLogTail(config, lines = 6) {
  try {
    return fs.readFileSync(engineLogPath(config), 'utf8').trimEnd()
      .split(/\r?\n/).slice(-lines).join('\n  ');
  } catch {
    return '(引擎日志不存在)';
  }
}

/**
 * 从引擎日志文本里取它自己算出的 KV 池。
 *
 * 0.11.0 打的是 `capacity | KV 26,432 tokens, rk4v4-e8, auto`（**带千分位**）；
 * 旧件的 `[kv-capacity-trace] … resolved_tokens=N` 也认（换引擎时两条都要能读）。
 */
export function parseEnginePool(text) {
  if (!text) return null;
  const capacity = [...text.matchAll(/capacity \| KV ([\d, ]+) tokens/g)].pop();
  if (capacity) {
    const resident = Number(capacity[1].replace(/[^\d]/g, ''));
    if (Number.isFinite(resident) && resident > 0) return { resident };
  }
  const trace = [...text.matchAll(/\[kv-capacity-trace\][^\n]*/g)].pop();
  const resolved = trace ? Number(/resolved_tokens=(\d+)/.exec(trace[0])?.[1]) : NaN;
  return Number.isFinite(resolved) ? { resident: resolved } : null;
}

/**
 * 引擎日志里**最后一条** `req# … started | max output N`。
 *
 * 那一行是「我们的输出预算有没有真的送达引擎」的**唯一真值** ——
 * 客户端的 usage 帧里没有这个字段，而 2026-10-22 整场事故都是"改了但没到引擎"
 * （`max_completion_tokens` 与 `max_tokens` 的字段优先级）。
 *
 * ⚠ 读**最后 512 KB** 而不是全文件：引擎每 5 秒打一行 `throughput`，
 *   全文件会到几十 MB；而 `started` 行每次请求一条，512 KB 足够覆盖最近若干次。
 */
export function lastEngineMaxOutput(config) {
  try {
    const fd = fs.openSync(engineLogPath(config), 'r');
    try {
      const size = fs.fstatSync(fd).size;
      const len = Math.min(size, 512 * 1024);
      const buf = Buffer.alloc(len);
      fs.readSync(fd, buf, 0, len, size - len);
      return maxOutputIn(buf.toString('utf8'));
    } finally { fs.closeSync(fd); }
  } catch {
    return null;
  }
}

/** 文本里最后一条 `max output N`（N 可能带千分位）。 */
export function maxOutputIn(text) {
  const hits = [...String(text ?? '').matchAll(/max output ([\d,]+)/g)];
  return hits.length ? Number(hits[hits.length - 1][1].replace(/,/g, '')) : null;
}
