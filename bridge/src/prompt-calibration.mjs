/**
 * 题面估算的**闭环校准**。
 *
 * 为什么要它（2026-10-22 事故）：桥报「题面 10,731」，引擎实测 **30,106** —— 低估 2.8 倍。
 * 准入的题面侧因此完全失效：`prompt > 池` 的请求照样发出去，引擎要么静默丢中段，
 * 要么在 `demote-other` 上崩掉。
 *
 * 估算器为什么天生不准：token 密度随内容而变（纯英文 ≈ 0.24 token/字符、中文 ≈ 0.65、
 * 代码与 JSON 更高），而请求内容每天都在变。**靠调系数只能对准一个样本。**
 *
 * 所以这里改成**用引擎自己的读数收敛**：每次拿到 `usage.prompt_tokens`（或引擎日志里的
 * `prompt N`），就把它与"本次发给引擎的原始估算"相比，滑动更新一个比值 `bias`。
 *
 * 两个工程约束：
 *   ① **首次必须偏保守**（`INITIAL_BIAS > 1`）：估算偏低的代价是引擎崩，偏高的代价只是多裁，
 *      两者不对称 —— 没拿到任何实测读数之前，宁可高估。
 *   ② **异常比值不采纳**：`actual/estimated` 落在 [0.5, 6] 之外，说明两者数的不是同一个东西
 *      （例如估算算的是裁剪后、实测算的是别的东西），采纳它会把 bias 带歪。
 */
import fs from 'node:fs';
import path from 'node:path';
import { ROOT } from './root.mjs';

/**
 * 初始值 1.5 不是拍的：那次事故的真实比值是 30,106 / 10,731 ≈ 2.8，
 * 而 fixtures 校准样本的比值 ≈ 1.0。取它们的**保守侧** 1.5 —— 先多裁 50%，
 * 等三五个真实请求进来就会自己收敛到真值附近。
 */
const INITIAL_BIAS = 1.5;
const MIN_BIAS = 0.9;
const MAX_BIAS = 3;
/**
 * **只采信足够大的题面**。
 *
 * ⚠ 这是 2026-10-22 踩到的坑：ChatML 模板、BOS/EOS、工具定义的最小序列化都是**固定开销**，
 *   小请求上它占比极大。实测（smoke 的一堆小请求）：
 *     原始估算 13  → 实测 61  ⇒ 比值 **4.69**
 *     原始估算 100 → 实测 347 ⇒ 比值 **3.47**
 *   这些比值被当成真值采纳，系数一路飙到 **2.98**，把正常请求的题面高估近 3 倍 ——
 *   于是大量历史被白裁、输出额度被压掉。**小请求的比值没有统计意义。**
 */
const MIN_SAMPLE_TOKENS = 2048;
/** 比值落在这个区间之外就不采纳（见模块头 ②）。 */
const SANE_MIN_RATIO = 0.7;
const SANE_MAX_RATIO = 2.5;

const stateFile = (config) => path.join(config?.runtime?.stateDir ?? path.join(ROOT, 'state'),
  'prompt-bias.json');

let cache = null;
let cacheKey = null;

function readState(file) {
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (Number.isFinite(parsed?.bias) && parsed.bias > 0) {
      return { bias: parsed.bias, samples: parsed.samples ?? 0, updatedAt: parsed.updatedAt ?? null };
    }
  } catch { /* 没有/坏了就用初值 */ }
  return { bias: INITIAL_BIAS, samples: 0, updatedAt: null };
}

function writeState(file, state) {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.tmp`;
    fs.writeFileSync(tmp, `${JSON.stringify(state, null, 2)}\n`, 'utf8');
    fs.renameSync(tmp, file);
  } catch { /* 落盘失败不影响本次预算，下次仍可用内存值 */ }
}

/** 当前 bias（带进程内缓存，避免每个请求读盘）。 */
export function currentBias(config) {
  const file = stateFile(config);
  if (cache !== null && cacheKey === file) return cache.bias;
  const state = readState(file);
  cache = state;
  cacheKey = file;
  return state.bias;
}

/**
 * 用一次实测更新 bias。
 *
 * @param {object} config
 * @param {{actual: number, estimated: number, log?: Function}} sample
 *   `estimated` 必须是**本次请求发给引擎的原始估算**（未乘 bias），否则会自我强化。
 * @returns {number} 更新后的 bias
 */
export function observeBias(config, { actual, estimated, log }) {
  const file = stateFile(config);
  if (cache === null || cacheKey !== file) {
    cache = readState(file);
    cacheKey = file;
  }
  if (!Number.isFinite(actual) || !Number.isFinite(estimated) || estimated <= 0 || actual <= 0) {
    return cache.bias;
  }
  if (estimated < MIN_SAMPLE_TOKENS) {
    // 小题面不参与校准，但**要说清楚为什么**，否则下次看到"系数不动"会以为坏了。
    log?.(`题面校准跳过：题面只有 ${estimated} token，固定开销占比过高（比值无统计意义）`);
    return cache.bias;
  }
  const ratio = actual / estimated;
  if (ratio < SANE_MIN_RATIO || ratio > SANE_MAX_RATIO) {
    log?.(`题面校准跳过：实测 ${actual} / 估算 ${estimated} = ${ratio.toFixed(2)}，超出可信区间`);
    return cache.bias;
  }
  /**
   * 用**对数空间的滑动平均**（= 几何平均）而不是算术平均：
   * 算术平均会被单点拉飞（一次 1.64 就能把 1.29 拖到 1.37），
   * 几何平均对单点异常不敏感，且比值的乘积关系本来就该用乘法平均。
   */
  const next = Math.min(MAX_BIAS, Math.max(MIN_BIAS,
    Math.exp(Math.log(cache.bias) * 0.6 + Math.log(ratio) * 0.4)));
  const changed = Math.abs(next - cache.bias) > 0.02;
  cache = { bias: next, samples: (cache.samples ?? 0) + 1, updatedAt: new Date().toISOString() };
  writeState(file, cache);
  if (changed) {
    log?.(`题面校准：实测 ${actual} / 估算 ${estimated} = ${ratio.toFixed(2)}`
      + ` ⇒ 校准系数 ${(cache.bias).toFixed(2)}（第 ${cache.samples} 个样本）`);
  }
  return cache.bias;
}

