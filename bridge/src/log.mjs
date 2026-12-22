/**
 * 日志：分级 → 时间戳 + 级别 + 正文，同时落盘与 stderr。
 *
 * ⚠ 写盘失败**不能抛**。日志是最外层的观测手段，它自己失败时把异常抛给调用方，
 *   等于用「记录失败」把「正在做的事」一起搞挂 —— 而这种时刻恰恰最需要它安静地降级。
 *   所以：文件写不进去就只写 stderr，一次都不往上抛。
 */
import fs from 'node:fs';
import path from 'node:path';

const LEVELS = { info: 1, warn: 2, error: 3 };
const MAX_BYTES = 4 * 1024 * 1024;

/** 单文件超过上限就滚动一次（只留一份 .1）。长驻服务不能无限长。 */
function openSink(file) {
  if (!file) return null;
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    if (fs.existsSync(file) && fs.statSync(file).size > MAX_BYTES) {
      fs.rmSync(`${file}.1`, { force: true });
      fs.renameSync(file, `${file}.1`);
    }
  } catch { /* 目录建不出来也不拦启动，退化到只写 stderr */ }
  let broken = false;
  return (line) => {
    if (broken) return;
    try { fs.appendFileSync(file, line); } catch { broken = true; }
  };
}

const stamp = () => {
  const now = new Date();
  const pad = (n, w = 2) => String(n).padStart(w, '0');
  return `${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())}`;
};

/**
 * @param {object} options
 * @param {'info'|'warn'|'error'} options.level 低于此级别的丢弃
 * @param {string|null} options.file 日志文件绝对路径；null = 只写 stderr
 * @returns {Function} log(msg) 以及 log.warn / log.error
 */
export function createLogger({ level = 'info', file = null } = {}) {
  const threshold = LEVELS[level] ?? LEVELS.info;
  const sink = openSink(file);
  // 前台调试（`node bin/serve.mjs` 直接跑）时把全部级别镜像到 stderr；
  // 被控制面 detached 拉起时 stdio 是 ignore，isTTY 为假，自然不镜像。
  const mirror = process.stderr.isTTY === true;

  const emit = (kind, args) => {
    if (LEVELS[kind] < threshold) return;
    const text = args
      .map((value) => (value instanceof Error ? value.stack ?? value.message : typeof value === 'string' ? value : JSON.stringify(value)))
      .join(' ');
    const line = `${stamp()} [${kind}] ${text}\n`;
    sink?.(line);
    if (mirror || kind === 'warn' || kind === 'error') process.stderr.write(line);
  };

  const log = (...args) => emit('info', args);
  /**
   * ⚠  之前**不存在** —— 只有主函数（info 级）与  / 。
   *   而代码里到处写 （或 ，后者更隐蔽：
   *   可选链让它**永远不执行**，于是该打的日志一条都没打）。
   *   2026-10-22 的启动失败就是  抛在启动路径上。
   * ⇒ 补上这个方法，让「主函数就是 info」这件事有个显式的别名。
   */
  log.info = (...args) => emit('info', args);
  log.warn = (...args) => emit('warn', args);
  log.error = (...args) => emit('error', args);
  return log;
}
