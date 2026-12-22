/**
 * 上下文准入：普通引擎按设备 KV 池，ring 引擎按 model.context 的逻辑地址空间。
 *
 * ring 的设备占用由引擎 capped at pool，超出部分在 Host 层检索；桥若仍按 pool 裁历史，
 * 会把 262K 能力错误压到十几 K。`admission.ring` 只给经过真机藏针验证的剖面开启。
 *
 * 两种模式共用三条规则：时间预算限制单段输出；超容量先成组裁最老历史
 * （assistant(tool_calls) 与 tool 结果不可拆开）；仍装不下则明确 503，不硬发给引擎。
 */

/** 估算系数的口径见 `estimateTextTokens`。这里只放大一点点，覆盖消息模板开销。 */
const TEMPLATE_TOKENS_PER_MESSAGE = 4;
const TEMPLATE_TOKENS_PER_TOOL = 9;
/** 一张图片按 Qwen-VL 的视觉 token 中位数粗估（只在多模态请求里出现）。 */
const IMAGE_TOKENS = 1024;
/** 给 ring 的骨架/检索页留的余量（页 = 64 token 时约 8 页）。导出是为了让 `status` 用同一个数。 */
export const SAFETY_MARGIN_TOKENS = 512;

/**
 * CJK 与拉丁字符的 token 密度差得很大，混在一起用一个系数会系统性估错。
 *
 * ⚠ 这两个数字是**实测校准**的，不是拍的：拿 `scripts/fixtures/system.txt`（10,944 字符，
 *   其中中文仅 46 个）+ 10 个工具（JSON 10,343 字符、零中文）去对引擎自报的
 *   `req# done | prompt 5,163`（扣掉那一问本身 ≈ 32 token）：
 *
 *   | 系数 | 估出固定部分 | 与实测（5,131）差 |
 *   |---|---|---|
 *   | 0.30 / 0.68（初版） | 6,404 | **+1,273（高估 25%）** |
 *   | 0.24 / 0.65（现用） | 5,128 | **−3（0.06%）** |
 *
 *   高估 25% 的代价不是"更安全"，而是**可用额度凭空少 1.3K**、历史被白裁。
 *   第一版就是这么错的：以为"宁可高估"，实际是把池的保护额度浪费掉了。
 */
const CJK_RE = /[\u3000-\u303f\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uff00-\uffef]/;

/** 纯文本 → token 估算。 */
export function estimateTextTokens(text) {
  if (typeof text !== 'string' || text.length === 0) return 0;
  let cjk = 0;
  let other = 0;
  for (const ch of text) {
    if (CJK_RE.test(ch)) cjk += 1;
    else other += 1;
  }
  return Math.ceil(cjk * 0.65 + other * 0.24);
}

/** 一条消息（含 tool_calls / 多模态 part）→ token 估算。 */
function estimateMessageTokens(message) {
  if (!message || typeof message !== 'object') return 0;
  let total = TEMPLATE_TOKENS_PER_MESSAGE;
  const content = message.content;
  if (typeof content === 'string') {
    total += estimateTextTokens(content);
  } else if (Array.isArray(content)) {
    for (const part of content) {
      if (typeof part === 'string') total += estimateTextTokens(part);
      else if (part?.type === 'text') total += estimateTextTokens(part.text ?? '');
      else if (part?.type === 'image_url' || part?.type === 'image') total += IMAGE_TOKENS;
      else if (part) total += estimateTextTokens(JSON.stringify(part));
    }
  } else if (content != null) {
    total += estimateTextTokens(JSON.stringify(content));
  }
  if (Array.isArray(message.tool_calls) && message.tool_calls.length > 0) {
    total += estimateTextTokens(JSON.stringify(message.tool_calls));
  }
  return total;
}

/** 整个请求的题面估算。`tools` 走 JSON 序列化——工具表本来就是以 JSON 进模板的。 */
export function estimatePromptTokens({ messages, tools } = {}) {
  let total = 0;
  for (const message of messages ?? []) total += estimateMessageTokens(message);
  if (Array.isArray(tools) && tools.length > 0) {
    total += estimateTextTokens(JSON.stringify(tools));
    total += tools.length * TEMPLATE_TOKENS_PER_TOOL;
  }
  return total;
}

/**
 * 时间预算：**单轮请求最多允许多久**。
 *
 * 为什么需要它（2026-10-22 实测）：这一层此前完全不存在 —— 准入只看「池装得下」，
 * 于是 `max_tokens` 被夹到池的余量（实测 12,043），思考再拿走 75%（9,033），
 * 结果**单轮 7 分 15 秒**。而客户端（DeepSeek Harness）有自己的超时，
 * 超时后**回滚重试** —— 实测同一会话 `msgs 11→23` 的模式重复了 3 次，
 * 每次都在第 5 轮被打断。用户感受到的就是「顽固、怎么都跑不完」。
 *
 * 这与「思考太短」是**同一个根因的两面**：把思考加到 16K 就能跑 7 分钟，
 * 压到 4K 又嫌短。真正的解不是二选一，而是**先定单轮时长上限，再倒推 token 数**。
 *
 * 速度常数来自本机实测（`logs/upstream-8084.log` 的 prefill/decode 读数），
 * 不拍脑袋：prefill 600–800 tok/s、decode 28–31 tok/s。
 *
 * ⚠ 这三个数是**按引擎标定的**，不是宇宙常数：ninfer 27B 的 prefill ≈650、decode ≈28；
 *   PolyStrata 35B-A3B 实测 prefill 320（长文档）–825（短题）、decode 27–40。
 *   ⇒ 用剖面配置覆盖（`admission.*`），别改这里的默认值 —— 改了会让另一个剖面跟着漂。
 */
export const ROUND_TIME_BUDGET_MS = 210_000;   // 3.5 分钟
export const PREFILL_TPS = 650;                // 预填速度（tok/s）
export const DECODE_TPS = 28;                  // 解码速度（tok/s）

/** 把配置里的 `admission.*` 归一成一组速度参数；缺项回落默认值。 */
export function speedOf(admission = {}) {
  const pick = (value, fallback) => (Number.isFinite(value) && value > 0 ? value : fallback);
  return {
    budgetMs: pick(admission.timeBudgetSec, ROUND_TIME_BUDGET_MS / 1000) * 1000,
    prefillTps: pick(admission.prefillTps, PREFILL_TPS),
    decodeTps: pick(admission.decodeTps, DECODE_TPS),
  };
}

/**
 * 按时间预算反推「这一轮最多能给多少输出 token」。
 *
 * 算术：`题面/PREFILL_TPS + 输出/DECODE_TPS ≤ 预算`
 *   ⇒ `输出 ≤ (预算 − 题面/PREFILL_TPS) × DECODE_TPS`
 * 题面越大，预填越久，留给输出的时间越少 —— 这正是长会话越跑越慢的那条曲线。
 *
 * @param {{promptTokens: number, budgetMs?: number}} input
 * @returns {number} 输出 token 上限（至少 1,024，保证有可用的正文）
 */
export function outputTokensForTime({
  promptTokens, budgetMs = ROUND_TIME_BUDGET_MS, prefillTps = PREFILL_TPS, decodeTps = DECODE_TPS,
}) {
  const prefillSeconds = Math.max(0, promptTokens) / prefillTps;
  const remainingMs = Math.max(0, budgetMs - prefillSeconds * 1000);
  return Math.max(1024, Math.floor((remainingMs / 1000) * decodeTps));
}

/**
 * 题面的**分项**估算，用于诊断「为什么估算与引擎实测差好几倍」。
 *
 * 2026-10-22 的事故里，桥报「题面 10,731」，引擎实测 **30,106** —— 低估 2.8 倍，
 * 准入的题面侧完全失效。只报一个总数时查不出是哪一类消息吃掉的，所以这里按角色拆开：
 * 一条 `tool` 消息里塞了整份文件、还是 `system` 里塞了长文档，看数字就能分辨。
 */
export function breakdownPrompt({ messages, tools } = {}) {
  const byRole = {};
  let messageTokens = 0;
  const list = Array.isArray(messages) ? messages : [];
  for (const message of list) {
    const tokens = estimateMessageTokens(message);
    messageTokens += tokens;
    const role = typeof message?.role === 'string' ? message.role : '?';
    byRole[role] = (byRole[role] ?? 0) + tokens;
  }
  const toolsTokens = Array.isArray(tools) && tools.length > 0
    ? estimateTextTokens(JSON.stringify(tools)) + tools.length * TEMPLATE_TOKENS_PER_TOOL
    : 0;
  return {
    total: messageTokens + toolsTokens,
    messageTokens,
    toolsTokens,
    count: list.length,
    byRole,
  };
}

/** 一行诊断文本，给日志用。 */
export function describeBreakdown(parts) {
  const roles = Object.entries(parts.byRole ?? {})
    .sort((a, b) => b[1] - a[1])
    .filter(([, v]) => v > 0)
    .map(([role, v]) => `${role} ${v}`)
    .join(' · ');
  return `${parts.count} 条（${roles}）＋工具表 ${parts.toolsTokens} = ${parts.total}`;
}

/**
 * 把消息切成**不可分割的组**。
 *
 * ⚠ 这是裁剪能成立的前提：assistant 带 `tool_calls` 的那条与紧随其后的所有 `tool` 结果
 *   是同一个协议单元。从中间切开，剩下的 `tool` 消息会因为找不到 `tool_call_id` 的属主
 *   而被引擎判成畸形历史（比"少一段历史"更糟）。
 *
 * 第一条 `system` 单独成组并**永远保留**（它是行为约定，删了模型就变了个样）。
 */
export function groupMessages(messages) {
  const list = Array.isArray(messages) ? messages : [];
  const groups = [];
  let pinned = null;
  let index = 0;
  if (list.length > 0 && list[0]?.role === 'system') {
    pinned = { kind: 'system', start: 0, items: [list[0]] };
    index = 1;
  }
  while (index < list.length) {
    const message = list[index];
    if (message?.role === 'assistant' && Array.isArray(message.tool_calls) && message.tool_calls.length > 0) {
      const items = [message];
      index += 1;
      while (index < list.length && list[index]?.role === 'tool') {
        items.push(list[index]);
        index += 1;
      }
      groups.push({ kind: 'tool-exchange', start: index - items.length, items });
      continue;
    }
    groups.push({ kind: 'plain', start: index, items: [message] });
    index += 1;
  }
  return { pinned, groups };
}

/**
 * 从最老的一组开始丢，直到估算装进预算。
 *
 * 保留策略：`pinned`（首条 system）+ 越新的越优先留。**最后一条消息永不丢** ——
 * 它是这一轮的用户输入，丢了就等于答非所问。
 *
 * @returns {{messages: object[], droppedGroups: number, droppedMessages: number, tokens: number}}
 */
export function trimToBudget({ messages, tools, budget }) {
  const { pinned, groups } = groupMessages(messages);
  const pinnedTokens = pinned ? estimateMessageTokens(pinned.items[0]) : 0;
  const toolsTokens = Array.isArray(tools) && tools.length > 0
    ? estimateTextTokens(JSON.stringify(tools)) + tools.length * TEMPLATE_TOKENS_PER_TOOL
    : 0;
  const header = pinnedTokens + toolsTokens;

  let kept = groups.slice();
  let tokens = header;
  for (const group of kept) {
    for (const item of group.items) tokens += estimateMessageTokens(item);
  }
  let droppedGroups = 0;
  let droppedMessages = 0;
  // 至少留一组（最后一条用户输入）；`kept.length > 1` 是硬约束。
  while (tokens > budget && kept.length > 1) {
    const victim = kept[0];
    // 别把最后一条用户输入当垃圾丢掉：它是这一问本身。
    if (victim.start === groups.length - 1 && kept.length === 1) break;
    kept = kept.slice(1);
    droppedGroups += 1;
    for (const item of victim.items) {
      tokens -= estimateMessageTokens(item);
      droppedMessages += 1;
    }
  }
  const out = [
    ...(pinned ? pinned.items : []),
    ...kept.flatMap((group) => group.items),
  ];
  return { messages: out, droppedGroups, droppedMessages, tokens };
}

/**
 * 准入判定。
 *
 * @param {object} input
 * @param {object[]} input.messages 客户端原始消息
 * @param {object[]} [input.tools]  工具表（已按 tools.keep/deny 处理过）
 * @param {number} input.pool       本档实测设备池（token）
 * @param {number} [input.contextTokens] 逻辑上下文；ring 模式使用
 * @param {boolean} [input.ring]    是否由引擎管理设备工作集与 Host 检索
 * @param {number} input.maxTokens  客户端想要的输出预算（已按配置封顶）
 * @param {number} input.floorTokens 续写参考下限；实际取 min(maxTokens, floorTokens)，绝不反向放大请求
 * @param {number} [input.reserve]  额外预留（续写时带着已写内容重发，要给这部分留位置）
 * @returns {{
 *   ok: boolean, reason: 'fits'|'shrink-output'|'trim-history'|'reject',
 *   messages: object[], maxTokens: number, promptTokens: number,
 *   available: number, droppedGroups: number, droppedMessages: number,
 *   detail?: string
 * }}
 */
export function planAdmission({
  messages, tools, pool, contextTokens = null, ring = false,
  maxTokens, floorTokens, reserve = 0, bias = 1, speed = {},
}) {
  const budgetMs = Number.isFinite(speed.budgetMs) && speed.budgetMs > 0 ? speed.budgetMs : ROUND_TIME_BUDGET_MS;
  const prefillTps = Number.isFinite(speed.prefillTps) && speed.prefillTps > 0 ? speed.prefillTps : PREFILL_TPS;
  const decodeTps = Number.isFinite(speed.decodeTps) && speed.decodeTps > 0 ? speed.decodeTps : DECODE_TPS;
  const factor = Number.isFinite(bias) && bias > 0 ? bias : 1;
  const floor = Math.max(1, Math.min(maxTokens, floorTokens));
  const poolAvailable = Number.isFinite(pool) && pool > 0
    ? pool - SAFETY_MARGIN_TOKENS - Math.max(0, reserve)
    : null;
  const ringActive = ring && Number.isFinite(contextTokens) && contextTokens > 0;
  // ring 的设备占用由引擎 capped at pool；桥管逻辑地址空间，不再把设备池当成上下文硬上限。
  const available = ringActive
    ? contextTokens - SAFETY_MARGIN_TOKENS - Math.max(0, reserve)
    : poolAvailable;
  const rawEstimate = estimatePromptTokens({ messages, tools });
  let promptTokens = Math.ceil(rawEstimate * factor);
  let sentRawEstimate = rawEstimate;
  let sentMessages = messages;
  let droppedGroups = 0;
  let droppedMessages = 0;

  if (available != null && promptTokens + floor > available) {
    const rawBudget = Math.max(0, Math.floor((available - floor) / factor));
    const trimmed = trimToBudget({ messages, tools, budget: rawBudget });
    sentMessages = trimmed.messages;
    sentRawEstimate = trimmed.tokens;
    promptTokens = Math.ceil(trimmed.tokens * factor);
    droppedGroups = trimmed.droppedGroups;
    droppedMessages = trimmed.droppedMessages;
  }

  if (available != null && promptTokens + floor > available) {
    return {
      ok: false, reason: 'reject', messages, maxTokens, promptTokens, rawEstimate, sentRawEstimate,
      available, poolAvailable, mode: ringActive ? 'ring' : 'pool', droppedGroups, droppedMessages,
      detail: `题面 ${promptTokens} token（裁剪后）仍装不进可用 ${available}。`
        + (ringActive ? '请缩短单条消息或新开对话。' : '请腾显存后重启，或收窄 tools.keep。'),
    };
  }

  const timeCap = outputTokensForTime({ promptTokens, budgetMs, prefillTps, decodeTps });
  const room = available == null ? maxTokens : available - promptTokens;
  const granted = Math.max(1, Math.min(maxTokens, room, timeCap));
  const trimmed = droppedGroups > 0;
  const reason = trimmed ? 'trim-history' : granted < maxTokens ? 'shrink-output' : 'fits';
  const timeLimited = timeCap <= Math.min(maxTokens, room);
  const detail = reason === 'fits' ? undefined : [
    trimmed ? `丢掉最老 ${droppedGroups} 组消息（${droppedMessages} 条），题面降到 ${promptTokens}` : null,
    granted < maxTokens
      ? timeLimited
        ? `按 ${budgetMs / 1000} 秒时间预算，输出为 ${granted}`
        : `按可用余量 ${room}，输出为 ${granted}`
      : null,
  ].filter(Boolean).join('；');

  return {
    ok: true, reason, messages: sentMessages, maxTokens: granted,
    promptTokens, rawEstimate, sentRawEstimate, available, poolAvailable,
    mode: ringActive ? 'ring' : 'pool', droppedGroups, droppedMessages, detail,
  };
}
