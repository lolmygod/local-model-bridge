/** 请求规划：输出预算、上下文准入、思考预算与续写计划；实际收发在 relay.mjs。 */
import { errorBody } from './openai.mjs';
import {
  segmentBudgets, thinkingForSegment, MIN_SEGMENT_TOKENS,
} from './continuation.mjs';
import { planAdmission, breakdownPrompt, describeBreakdown, speedOf } from './admission.mjs';
import { currentBias } from './prompt-calibration.mjs';
import { relayCompletion } from './relay.mjs';

export { bridgeNoteFrame, injectNotesIntoJson } from './relay.mjs';

/** 引擎优先读 max_completion_tokens；两个官方字段始终写同一个值。 */
export function withOutputBudget(body, value) {
  return Number.isFinite(value) ? { ...body, max_tokens: value, max_completion_tokens: value } : body;
}

export function requestedOutputOf(body) {
  const a = Number.isFinite(body?.max_completion_tokens) ? body.max_completion_tokens : null;
  const b = Number.isFinite(body?.max_tokens) ? body.max_tokens : null;
  if (a === null) return b;
  if (b === null) return a;
  return Math.min(a, b);
}

export function clampOutputBudget(config, body, log) {
  const cap = config.sampling.maxTokens;
  const wanted = requestedOutputOf(body);
  if (!Number.isFinite(wanted) || wanted <= cap) return body;
  log(`输出预算封顶：客户端要 ${wanted}，按 sampling.maxTokens 钳到 ${cap}。`);
  return withOutputBudget(body, cap);
}

export function fillModelId(config, body) {
  return typeof body?.model === 'string' && body.model.trim() ? body : { ...body, model: config.model.id };
}

const stats = {
  total: 0, lastAt: null, lastModel: null,
  lastPromptTokens: null, lastOutputTokens: null, lastMs: null,
  byModel: {},
};

export const requestStats = () => ({
  ...stats,
  byModel: { ...stats.byModel },
  ageSec: stats.lastAt ? Math.round((Date.now() - stats.lastAt) / 1000) : null,
});

function noteStart(model) {
  const key = model || '（未声明）';
  stats.total += 1;
  stats.lastAt = Date.now();
  stats.lastModel = key;
  stats.byModel[key] = (stats.byModel[key] ?? 0) + 1;
}

function noteUsage(usage, ms) {
  if (Number.isFinite(usage?.prompt_tokens)) stats.lastPromptTokens = usage.prompt_tokens;
  if (Number.isFinite(usage?.completion_tokens)) stats.lastOutputTokens = usage.completion_tokens;
  if (Number.isFinite(ms)) stats.lastMs = Math.round(ms);
}

export async function proxyChat({
  config, body, res, log, heartbeatMs = 15000, pool = null, onUpstreamDown = null, signal = null,
}) {
  const requestT0 = Date.now();
  const payload = fillModelId(config, clampOutputBudget(config, body, log));
  const wanted = requestedOutputOf(payload) ?? config.sampling.maxTokens;
  noteStart(payload.model);

  const bias = currentBias(config);
  const admission = planAdmission({
    messages: payload.messages,
    tools: payload.tools,
    pool,
    contextTokens: config.model.context,
    ring: config.admission?.ring === true,
    maxTokens: wanted,
    floorTokens: MIN_SEGMENT_TOKENS,
    bias,
    speed: speedOf(config.admission),
  });
  const breakdown = breakdownPrompt({ messages: payload.messages, tools: payload.tools });
  log(`题面 ${admission.promptTokens}（校准 ${bias.toFixed(2)}×｜原始 ${describeBreakdown(breakdown)}）`
    + `｜可用 ${admission.available ?? '?'}｜输出 ${admission.maxTokens}`
    + `${admission.mode === 'ring' ? '｜ring 逻辑上下文' : ''}`);
  if (!admission.ok) {
    log.error(`准入拒绝｜${admission.detail}`);
    res.writeHead(503, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(errorBody(
      `上下文超出本档容量，未发送给引擎：${admission.detail}`, 'context_length_exceeded', 503)));
    return;
  }

  const notes = [];
  if (admission.reason === 'trim-history') {
    log.warn(`准入裁剪｜${admission.detail}`);
    notes.push(`历史过长，已裁掉最老的消息（${admission.detail}）。裁掉的部分模型看不到。`);
  } else if (admission.reason === 'shrink-output') {
    log(`准入夹紧｜${admission.detail}`);
    notes.push(`本轮单段输出预算为 ${admission.maxTokens} token（${admission.detail}）。`);
  }

  Object.assign(payload, withOutputBudget(payload, admission.maxTokens), {
    messages: admission.messages,
  });
  if (payload.stream) payload.stream_options = { ...(payload.stream_options ?? {}), include_usage: true };

  const argv = config.model?.serve?.argv ?? [];
  const at = argv.indexOf('--default-thinking-budget');
  const desiredThinking = at >= 0 ? Number(argv[at + 1]) : 0;
  payload.thinking_budget = thinkingForSegment({ budget: admission.maxTokens, desired: desiredThinking });

  const poolRoom = admission.available == null
    ? wanted
    : Math.max(0, admission.available - admission.promptTokens);
  const total = Math.min(wanted, poolRoom);
  const budgets = segmentBudgets({
    total,
    firstBudget: admission.maxTokens,
    segmentTokens: config.sampling.segmentTokens,
    maxSegments: config.sampling.maxSegments,
  });
  const plan = budgets ?? [admission.maxTokens];
  const allocated = plan.reduce((sum, value) => sum + value, 0);
  if (total < wanted || allocated < total) {
    notes.push(`受当前容量或段数上限影响，本次最多安排 ${allocated} token（客户端请求 ${wanted}）。`);
  }
  if (budgets) {
    log(`分段续写：总量 ${total}，首段 ${budgets[0]}，后续 ${budgets.slice(1).join(' + ')}。`);
  }

  return relayCompletion({
    config,
    payload,
    budgets: plan,
    res,
    log,
    heartbeatMs,
    onUpstreamDown,
    notes,
    signal,
    requestT0,
    calibration: { estimated: admission.sentRawEstimate ?? admission.rawEstimate },
    onUsage: noteUsage,
  });
}
