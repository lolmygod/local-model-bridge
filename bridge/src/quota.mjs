/**
 * 额度：一块 KVMem 池里**到底能装多少输出** —— 全项目唯一一份算法。
 *
 * 为什么必须是一个模块：这条算式原先以三种形态散在四处（转发层的常数、降档日志里
 * 手抄的公式、配置校验里的口头描述、三份文档里的散文）。它们本该一起改，而
 * **漏改一处不报错** —— 只会让某个数字悄悄偏掉，然后由人去怀疑硬件。
 *
 * 算法的出处是**引擎自己**（`plan_kvmem_allocation`），本文件是它在 JS 侧的镜像。
 * 镜像会漂移，所以 → 自检拿**引擎自打的那一行**当期望值对齐，而不是按公式再算一遍。
 *
 * ── 三个量、三种归属（「显存没用完，输出就到顶了」的成因）──────────────────
 *
 *   cap        设备池。引擎自己定（`--kv-capacity auto`），我们只读它报的数。
 *   sink       ⌈前缀/64⌉×64，由**客户端的 system + 工具表**决定，不由我们决定。
 *   retrieval  max(⌊ctx/8⌋, ⌊9·ctx/64⌋)，再被池余量钳。**随地址空间涨，与「历史实际多长」无关**。
 *   output     cap − sink − retrieval  ← 真实输出额度
 *
 * ⇒ 只要 `cap` 没越过门限 `sink + 8192 + ⌊9·ctx/64⌋`，`output` **恒等于 8192**，池调大一点
 *   完全没用（阶跃）；越过之后才一比一增长。
 */

/** 页/块的大小。引擎的 `kPagedKVPageSize`。 */
const KV_BLOCK_TOKENS = 64;
/** 引擎写死的输出地板（`kvmem_allocation.h` 的 `output_min`）。 */
export const OUTPUT_FLOOR_TOKENS = 8192;

/**
 * KV 格式 → 每 token 每层的 K+V 字节数。出处：`core/paged_kv_storage.h` 的布局（head_dim=256），
 * 原表在项目的 `KVMem-长上下文配置.md` §7.3。
 *
 * ⚠ 这是「KV 格式有多贵」的**唯一一份事实**：按 dtype 换算的系数都从它推出来。
 */
const KV_BYTES_PER_TOKEN_LAYER = {
  bf16: 1024, int8: 528, fp8: 516, k8v4: 402, rk8v4: 408, nvfp4: 288, rk4v4: 272, 'rk4v4-e8': 272,
};

/** 某 KV 格式相对 `anchor` 的布局字节比。**认不出的格式按 1** —— 宁可多要，不可少要。 */
export function kvLayoutRatio(dtype, anchor) {
  const bytes = KV_BYTES_PER_TOKEN_LAYER[String(dtype ?? '').trim().toLowerCase()];
  const base = KV_BYTES_PER_TOKEN_LAYER[String(anchor ?? '').trim().toLowerCase()];
  return Number.isFinite(bytes) && Number.isFinite(base) ? bytes / base : 1;
}

/**
 * 真实前缀（Harness system + 工具表）的估算值。
 *
 * 它由**客户端负载**决定（工具表一变它就动），桥这边算不准 —— 只用于估算，措辞必须带「约」。
 *
 * ⚠ 2026-10-22 起引擎不再打每条请求的 `[kvmem-alloc] prefix=`（0.11.0 的日志切面变了），
 *   所以这个常数是**唯一**依据，而不是兜底。方向必须是**高估**：估高了 ⇒ 输出额度估小
 *   ⇒ 思考钳制更保守；估低了 ⇒ 思考可能把正文吃光。本机裁表后实测前缀 ≈4.5–5.1K（10 工具），
 *   11445 是 43 工具时代的读数，翻倍安全。
 */
export const OUTPUT_SINK_TOKENS = 11445;

/** 正文保底。思考与正文共用同一块输出预算，思考顶满就意味着正文一个字都没有。 */
export const ANSWER_FLOOR_TOKENS = 4096;

/** 思考钳制用的前缀安全边际（token）。接口保留给「将来接上实测前缀」的情形。 */
export const THINKING_SINK_MARGIN_TOKENS = 1024;

/** 思考钳制该用哪个 sink：有实测就用「实测 + 边际」，没有就退回典型负载常数。 */
export function thinkingSinkTokens(measuredPrefix) {
  return Number.isFinite(measuredPrefix) && measuredPrefix > 0
    ? measuredPrefix + THINKING_SINK_MARGIN_TOKENS
    : OUTPUT_SINK_TOKENS;
}

/**
 * 池记忆的过期时间。记忆是「上次开机时桌面占了多少显存」的产物，而那个量会变。
 * 过期后按「首次启动」处理（只影响思考上限的估算，不影响运行）。
 */
export const POOL_MEMORY_TTL_MS = 60 * 60 * 1000;

const down = (tokens) => Math.floor(tokens / KV_BLOCK_TOKENS) * KV_BLOCK_TOKENS;

/**
 * 宿主 KV 的字节账：锚点 0.0327 MiB/token @ rk8v4（实测两次一致）。
 * 认不出的 dtype 按锚点算 = **多要**。
 */
const HOST_MIB_PER_TOKEN_ANCHOR = 0.0327;
const HOST_MIB_PER_TOKEN_ANCHOR_DTYPE = 'rk8v4';

export function hostKvMibPerToken(dtype) {
  return HOST_MIB_PER_TOKEN_ANCHOR * kvLayoutRatio(dtype, HOST_MIB_PER_TOKEN_ANCHOR_DTYPE);
}

/** 满档上下文在宿主内存里要占多少 MiB（向上取整）。 */
export function hostKvMibForContext({ contextTokens, dtype }) {
  if (!Number.isFinite(contextTokens) || contextTokens <= 0) return 0;
  return Math.ceil(contextTokens * hostKvMibPerToken(dtype));
}

/**
 * 模型**实际想要的思考量**的实测下界（= 观测到的顶格点）。换模型 / 换任务类型时必须重测。
 *
 * 定标史：2026-10-07 一次性顶格 4096 → 2026-10-08 复杂 agentic 会话两天内 5 次顶满 12288
 * （4 次伴随引擎注入收尾）。它是**下界**：模型还想继续想，只是被切。
 */
export const THINKING_DEMAND_FLOOR_TOKENS = 12288;

/**
 * 顶格点 + 三分之一余量（= 16384）——「这一档够不够装下需求」的判据。
 * 不用「一倍余量」：它与「思考上限 ≤ 池输出的一半」在现有池上互相打架。
 */
export const THINKING_FLOOR_WITH_MARGIN = Math.ceil((THINKING_DEMAND_FLOOR_TOKENS * 4) / 3);

/**
 * ⚠⚠ 引擎在思考顶到上限时**强行注入**的收尾标记（`frontend.cpp` 里的
 * `constexpr kThinkingControl`，25 个 token，末尾带 `</think>`）。看到它出现在输出里，
 * 就说明 `thinking N/M` 里 `N == M`。
 *
 * **它不是模型说的话，也不是「限时」** —— 是引擎在强制从思考阶段转到正文阶段。
 * 正确应对是别让它触发（上限抬到需求之上 + 客户端预算够大），而不是在转发层过滤字节。
 */
export const ENGINE_THINKING_CONTROL = 'Considering the limited time by the user';

/**
 * 把思考上限钳到**这一档真的能给**的范围里。
 *
 * ⚠⚠ 为什么必须有它：思考与正文**共用同一块输出预算**。实测事故（2026-10-07 11:00）：
 *   池被钳到 32768 ⇒ `output = 12288`，而思考上限也是 12288 ⇒ 思考吃光预算、
 *   `finish=output limit`、**正文一个字都没有**。
 *
 * 两端都有实测依据：
 *   · 上界 `output − 正文保底`：不这么钳，思考可以把整块预算吃光；
 *   · 下界 `THINKING_FLOOR_WITH_MARGIN`：钳完低于它 ⇒ 这一档连「需求 + 余量」都装不下
 *     ⇒ 标 `pool-too-small`，优先保正文并让调用方告警。
 * 池小到两端打架时**保正文**：取上界。
 *
 * @returns {{tokens: number, reason: 'as-desired'|'output-clamped'|'pool-too-small'}}
 *   `tokens` 为 0 表示「算不出来，别动 argv」。
 */
export function clampThinkingBudget({ desired, outputTokens, floor = ANSWER_FLOOR_TOKENS }) {
  if (!Number.isFinite(desired) || desired <= 0) return { tokens: 0, reason: 'as-desired' };
  if (!Number.isFinite(outputTokens) || outputTokens <= 0) return { tokens: 0, reason: 'as-desired' };
  const upper = outputTokens - floor;
  if (upper < KV_BLOCK_TOKENS) return { tokens: 0, reason: 'pool-too-small' };
  if (desired <= upper) return { tokens: desired, reason: 'as-desired' };
  return { tokens: upper, reason: upper < THINKING_FLOOR_WITH_MARGIN ? 'pool-too-small' : 'output-clamped' };
}

/**
 * 给定池、地址空间与前缀，算出真实的分配（引擎 `plan_kvmem_allocation` 的镜像）。
 *
 * `retrieval_min = max(64, ⌊ctx/8⌋)` 与 `retrieval_target = max(retrieval_min, ⌊9·ctx/64⌋)`
 * 是中间量，不往外传：唯一有人要的是被池余量钳过之后的 `retrieval`。
 *
 * @returns {{feasible: boolean, cap: number, sink: number, retrieval: number, output: number}|null}
 *   `feasible=false` 表示池连「前缀 + 8192 输出」都装不下 —— 这时超池题面靠引擎的检索
 *   （B32）硬扛，能答但会变慢/降质，不是「一定失败」。
 */
export function planOutput({ residentTokens, contextTokens, sinkTokens = OUTPUT_SINK_TOKENS }) {
  if (!Number.isFinite(residentTokens) || !Number.isFinite(contextTokens)) return null;
  const cap = down(residentTokens);
  const sink = Math.max(KV_BLOCK_TOKENS, Math.ceil(sinkTokens / KV_BLOCK_TOKENS) * KV_BLOCK_TOKENS);
  const retrievalMin = Math.max(KV_BLOCK_TOKENS, down(contextTokens / 8));
  const retrievalTarget = Math.max(retrievalMin, down((contextTokens * 9) / 64));
  if (sink + OUTPUT_FLOOR_TOKENS + 2 * KV_BLOCK_TOKENS > cap) {
    return { feasible: false, cap, sink, retrieval: 0, output: 0 };
  }
  const retrieval = Math.min(retrievalTarget, down(cap - sink - OUTPUT_FLOOR_TOKENS));
  return { feasible: true, cap, sink, retrieval, output: cap - sink - retrieval };
}

