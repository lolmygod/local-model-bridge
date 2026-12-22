/**
 * 池的记忆：`state/kv-capacity.json`。
 *
 * 记住「上一次引擎实测到的池」只有一个用途：**启动前**估输出额度，好把思考上限钳到
 * 装得下的范围（见 `upstream.mjs` 的 budgetedArgv）。启动这一刻引擎还没起，
 * 这是唯一可用的依据。
 *
 * ⚠ 它只是估算的输入，不是判据：写坏了、过期了，最坏退化成「首次启动」的行为。
 *   真正的池一律以引擎自打的那一行为准。
 */
import fs from 'node:fs';
import path from 'node:path';
import { POOL_MEMORY_TTL_MS } from './quota.mjs';

const FILE = 'kv-capacity.json';
const fileOf = (config) => path.join(config.runtime.stateDir, FILE);

/** @returns {{cap: number, at: number}|null} */
export function readPoolMemory(config, now = Date.now()) {
  try {
    const raw = JSON.parse(fs.readFileSync(fileOf(config), 'utf8'));
    const cap = Number(raw?.cap);
    const at = Date.parse(raw?.at);
    if (!Number.isFinite(cap) || cap <= 0) return null;
    if (Number.isFinite(at) && now - at > POOL_MEMORY_TTL_MS) return null;
    return { cap, at: Number.isFinite(at) ? at : now };
  } catch {
    return null;
  }
}

/** 落盘失败只告警 —— 记忆丢了不会让服务起不来。 */
export function rememberPool(config, log, cap) {
  if (!Number.isFinite(cap) || cap <= 0) return;
  try {
    fs.mkdirSync(config.runtime.stateDir, { recursive: true });
    fs.writeFileSync(fileOf(config), `${JSON.stringify({ cap, at: new Date().toISOString() }, null, 2)}\n`);
  } catch (error) {
    log?.warn(`池的记忆写不进去（不影响本次运行）: ${error.message}`);
  }
}
