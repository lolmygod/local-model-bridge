/**
 * 分段续写：把一次「想要很长」的回答拆成几段跑，段间带着已写的部分继续。
 *
 * 为什么需要它（两条实测，缺一条都不成立）：
 *   ① **思考与正文共用同一块输出预算**。一次请求里，模型想到上限就没预算写正文
 *      （实测 8,192 预算下 `thinking 6,537` + `finish=length`，正文切在半句）；
 *   ② **单次输出超过池会把引擎打挂**。实测 prompt 5,309 + 输出 18,115 时引擎抛
 *      `active KV snapshot full page is not stable`，随后进程消失、看门狗重启。
 *   ⇒ 与其把上限一路抬高，不如**每次只跑一段**：段内思考有独立预算，段间用已写的内容做锚点。
 *   这也正是用户提的那个点子：接近上限前先把已有的写下来，再继续。
 *
 * 三条边界（都在代码里守着）：
 *   · **只对「确实被截断」的段续写**：段结束若 `finish_reason` 不是 `length`，立刻收尾 ——
 *     模型自己写完了就不该再来一段；
 *   · **遇到工具调用立刻收手**：`tool_calls` 是给客户端执行的，不能替它拼第二段；
 *   · **失败即放行（fail-open）**：任何解析不出来的帧原样转发并停止切段，
 *     宁可退化成普通转发，也不吞字节。
 */

/**
 * 一段至少要 2,048：引擎的 per-request `thinking_budget` 下限是 1,024，
 * 再留 1,024 给正文，才有意义。小于它的"尾段"不单独发 —— 直接不再续。
 */
export const MIN_SEGMENT_TOKENS = 2048;

/**
 * 把「客户端想要的总量」切成一串每段预算。
 *
 * ⚠⚠ **`total` 与 `firstBudget` 必须是两个参数**，混成一个就会静默失效
 *   （2026-10-22 实测踩到，直接后果是"配了分段续写却从不续写"）：
 *
 *   · `total`       客户端要的总量（比如 32,768）；
 *   · `firstBudget` 首段**能跑多少** —— 由时间预算/池决定，通常只有 5–6K。
 *
 *   以前的签名只有一个 `maxTokens`，调用方写 `firstBudget = maxTokens − segmentTokens`。
 *   时间预算上线后首段被压到 5,760，于是 `5,760 < 4,096 + 2,048` ⇒ 判成"切不出两段"
 *   ⇒ 返回 null ⇒ **续写彻底消失**。而日志里看不出任何异常。
 *
 * 结构：**首段尽量大 + 续写段固定小**。首段跑满就收尾（绝大多数请求如此，
 * 零续写开销）；只有首段真的被 `length` 截断，才带着已写内容一段段续下去。
 *
 * @param {{total: number, firstBudget?: number, segmentTokens: number, maxSegments: number}} input
 * @returns {number[]|null} null = 不切段（总量一段就装得下，或没配分段）
 */
export function segmentBudgets({ total, firstBudget, segmentTokens, maxSegments }) {
  if (!Number.isFinite(total) || total <= 0) return null;
  if (!Number.isFinite(segmentTokens) || segmentTokens <= 0) return null;
  if (!Number.isFinite(maxSegments) || maxSegments < 2) return null;

  /** 首段绝不超过调用方的准入上限；太小就退化为单段，不反向超发。 */
  const cap = Number.isFinite(firstBudget) && firstBudget > 0 ? firstBudget : total;
  const first = Math.min(total, cap);
  if (first >= total) return null;
  // 首段太小就说明当前余量只够一段；绝不能为凑段长反向突破准入上限。
  if (first < MIN_SEGMENT_TOKENS) return null;

  const budgets = [first];
  let left = total - first;
  while (left > 0 && budgets.length < maxSegments) {
    const piece = Math.min(segmentTokens, left);
    budgets.push(piece);
    left -= piece;
  }
  return budgets.length > 1 ? budgets : null;
}

/**
 * 续写要追加的两条消息：模型自己写过的那段 + 一句「接着写」。
 *
 * ⚠ 用 assistant 消息承载已写内容，而不是塞进 user：「续写」对模型来说应当是
 *   **自己刚才说的话的延续**，塞进 user 会让它以为换了个新问题、从头再讲一遍。
 * ⚠ 那句指令必须同时否掉三件事：重复、重开头、复述推理 —— 缺哪个都会看到模型重来。
 */
/**
 * 从任务描述里解析**明确的目标字数**。
 *
 * 为什么需要它：用户的机制设计是「没写完就继续」，但此前唯一的触发条件是
 * `finish_reason === 'length'`（被上限截断）。实测发现另一条更常见的路：
 * 提示里写「要求写满 3000 字」，模型写到 1,824 字就自己 `finish=stop` 了 ——
 * 它认为自己写完了，链路于是提前结束，长文目标达不成。
 * 桥读不懂「写满 3000 字」这个目标，就只能任凭模型自己判断。
 *
 * 判据（保守，只认明确写法的）：
 *   · 中文「（写满|不少于|至少）? N 字」，N ≥ 500
 *   · 英文「at least N words / N words」，N ≥ 500
 * 取**最后一条** user 消息里的目标（任务描述通常在最末尾）。
 *
 * @returns {number|null} 目标字符数；没有明确目标时返回 null（不触发目标续写）
 */
export function goalCharsOf(messages) {
  const list = Array.isArray(messages) ? messages : [];
  for (let i = list.length - 1; i >= 0; i -= 1) {
    const message = list[i];
    if (message?.role !== 'user') continue;
    const text = typeof message.content === 'string'
      ? message.content
      : Array.isArray(message.content)
        ? message.content.map((part) => (typeof part === 'string' ? part : part?.text ?? '')).join(' ')
        : '';
    // 中文：「写满 3000 字」「不少于 3000 字」「3000 字以上」
    const cn = [...text.matchAll(/([\d,，]{3,})\s*字/g)]
      .map((m) => Number(m[1].replace(/[,，]/g, '')))
      .filter((n) => Number.isFinite(n) && n >= 500);
    if (cn.length) return cn[cn.length - 1];
    // 英文：「at least 3000 words」「3000 words」
    const en = [...text.matchAll(/([\d,]{3,})\s*words?/gi)]
      .map((m) => Number(m[1].replace(/,/g, '')))
      .filter((n) => Number.isFinite(n) && n >= 500);
    if (en.length) return Math.round(en[en.length - 1] * 1.7);   // 1 word ≈ 1.7 个中文字符
  }
  return null;
}

/** 目标未达成时追加的消息：把差距说清楚，让模型知道还差多少。 */
export function continueForGoal(messages, partial, written, goal, index = 1) {
  const tail = String(partial ?? '').replace(/\s+/g, ' ').trim().slice(-120);
  const missing = Math.max(0, goal - written);
  return [
    ...messages,
    { role: 'assistant', content: partial },
    {
      role: 'user',
      content: `（目标续写 ${index}）你已经写了约 ${written} 字，但任务要求写满 ${goal} 字，还差约 ${missing} 字。\n`
        + `上一段停在这里：「…${tail}」\n`
        + '请**从断点接着把剩下的写完**：不要重复已经写过的内容，不要重新开头，不要总结收尾，'
        + '不要复述推理过程，直接接着上一句继续写，直到补齐差额。',
    },
  ];
}

export function continuationMessages(messages, partial, index = 1) {
  /**
   * ⚠ 必须**把断点原文引出来**。只写"请接着写"是不够的：实测让模型连续输出数字到 10000，
   *   第二段还能顺着写，第三段却从 1 重新开始 —— 因为它看不到"停在哪"，只看到最初的
   *   「从 1 开始」。引一句尾部原文，等于把断点钉死在提示里。
   */
  const tail = String(partial ?? '').replace(/\s+/g, ' ').trim().slice(-120);
  return [
    ...messages,
    { role: 'assistant', content: partial },
    {
      role: 'user',
      content: `（续写 ${index}）上面这段回答因为长度上限被截断了，它最后停在这里：「…${tail}」
`
        + '请**从断点接着写**：不要重复已经写过的内容，不要重新开头，不要复述推理过程，直接接着上一句继续。',
    },
  ];
}

/**
 * 一段「思考吃光预算、正文一个字都没有」时用的抢救指令：把思考压到最小，逼它先写出结论。
 * ⚠ 只在这一种情况下用 —— 正常段去压思考等于替模型做决定，会让质量变差。
 */
export const RESCUE_NUDGE = '（续写）刚才的思考已被截断。不要再推理，直接把已经确定的结论写出来。';

/** 引擎对 per-request `thinking_budget` 的硬下限（实测：小于 1024 直接 400）。 */
const MIN_THINKING_TOKENS = 1024;

/** 抢救时的思考预算：压到引擎允许的最低值，逼它先写结论。 */
export const RESCUE_THINKING_TOKENS = MIN_THINKING_TOKENS;

/**
 * 思考与正文怎么分一段的预算 —— **按百分比，不按固定值**。
 *
 * ⚠ 用户建议（2026-10-22）：「思考和输出额度是动态的，截至点设在动态额度的百分比比较好」。
 *   这条建议直接命中了此前的短板：旧的算法是「思考最多拿 75%、正文保底固定 1,024」，
 *   于是首段 5,833 里思考能吃掉 4,375、正文只剩 1,458 —— 想得多、写得少。
 *   而段预算本身是**动态**的（题面越大、时间预算给的越少），固定值和固定比例
 *   在不同段预算下会得到完全失衡的结果。
 *
 * 现在的分配：
 *   · 首段     思考 ≤ 40%     正文 ≥ 60%
 *   · 续写段   思考 ≤ 25%     正文 ≥ 75%   （它的任务是接着写完，不是重新推一遍）
 *   · 硬约束   正文 ≥ 30%、思考 ≥ 1,024（引擎的 per-request 下限）
 */
const THINKING_SHARE_FIRST = 0.40;
const THINKING_SHARE_CONTINUATION = 0.25;
const MIN_CONTENT_SHARE = 0.30;

/**
 * 这一段的思考预算给多少。
 *
 * @param {{budget: number, desired?: number, continuation?: boolean}} input
 *   `budget`       这一段能输出多少 token（动态：时间预算 × 池余量决定）
 *   `desired`      argv 里的 `--default-thinking-budget`（我们声明的上限）
 *   `continuation` 是不是续写段
 */
export function thinkingForSegment({ budget, desired, continuation = false }) {
  if (!Number.isFinite(budget) || budget <= 0) return MIN_THINKING_TOKENS;
  const share = continuation ? THINKING_SHARE_CONTINUATION : THINKING_SHARE_FIRST;
  /** 硬上限：正文至少要占 MIN_CONTENT_SHARE。 */
  const cap = Math.max(MIN_THINKING_TOKENS, Math.floor(budget * (1 - MIN_CONTENT_SHARE)));
  /** 软上限：按比例分。 */
  const want = Math.floor(budget * share);
  const declared = Number.isFinite(desired) && desired > 0 ? desired : cap;
  const tokens = Math.min(declared, cap, want);
  // ⚠ 引擎对 `thinking_budget` 有硬下限 1,024（小于它直接 400）。
  return Math.max(MIN_THINKING_TOKENS, tokens);
}

/** 累加两段 usage（引擎每段各报各的；合并后是"这次回答一共花了多少"）。 */
export function mergeUsage(a, b) {
  if (!a) return b ?? null;
  if (!b) return a;
  return {
    prompt_tokens: (a.prompt_tokens ?? 0) + (b.prompt_tokens ?? 0),
    completion_tokens: (a.completion_tokens ?? 0) + (b.completion_tokens ?? 0),
    total_tokens: (a.total_tokens ?? 0) + (b.total_tokens ?? 0),
    completion_tokens_details: {
      reasoning_tokens: (a.completion_tokens_details?.reasoning_tokens ?? 0)
        + (b.completion_tokens_details?.reasoning_tokens ?? 0),
    },
    prompt_tokens_details: {
      cached_tokens: (a.prompt_tokens_details?.cached_tokens ?? 0)
        + (b.prompt_tokens_details?.cached_tokens ?? 0),
    },
  };
}

/**
 * 按行切 SSE。只做一件事：把字节流转成完整行，**不解析、不丢内容** ——
 * 解析与决策在调用方，这样"解析失败就原样放行"才有地方落。
 */
export function createLineScanner() {
  let buffer = '';
  return {
    push(text) {
      buffer += text;
      const lines = [];
      let index;
      while ((index = buffer.indexOf('\n')) >= 0) {
        lines.push(buffer.slice(0, index + 1));
        buffer = buffer.slice(index + 1);
      }
      return lines;
    },
    flush() {
      const rest = buffer;
      buffer = '';
      return rest;
    },
  };
}

/** 从一条 SSE 行里取 JSON（不是 data 行 / 是 [DONE] / 解析失败 → null）。 */
export function payloadOf(line) {
  const trimmed = line.trim();
  if (!trimmed.startsWith('data:')) return null;
  const body = trimmed.slice(5).trim();
  if (!body || body === '[DONE]') return null;
  try { return JSON.parse(body); } catch { return null; }
}

/** 这一帧是不是"段结束"帧（带 finish_reason）。 */
export const finishOf = (frame) => frame?.choices?.[0]?.finish_reason ?? null;
