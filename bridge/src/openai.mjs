/**
 * OpenAI 线格式：响应体、SSE 帧、错误体、模型卡片。
 * 纯函数，不知道 HTTP 也不知道引擎 —— 换个协议只需换掉这一个文件。
 */

export const wireId = (prefix) => `${prefix}-${Math.random().toString(36).slice(2, 14)}`;

const now = () => Math.floor(Date.now() / 1000);

/** OpenAI 相容的错误体。 */
export const errorBody = (message, type = 'invalid_request_error', code = 400) => ({
  error: { message, type, code },
});

/**
 * 内部 usage → 线格式。非流式体与流式收尾帧共用同一份换算。
 *
 * ⚠ 两种键名都要认：**非流式**路径传进来的是适配层转换过的驼峰（`promptTokens`），
 *   **流式**路径传进来的是引擎原始帧里的下划线（`prompt_tokens`，OpenAI 协议格式）。
 *   2026-10-22 之前只认驼峰 ⇒ 流式的 usage 帧除 `total_tokens: null` 外全丢 ——
 *   客户端的上下文表盘一直拿不到用量，而 JSON 会把 `undefined` 静默省略，
 *   所以症状只是「usage 看起来是空的」，不报错、最难发现。
 */
const wireUsage = (usage) => {
  const prompt = usage?.prompt_tokens ?? usage?.promptTokens ?? 0;
  const completion = usage?.completion_tokens ?? usage?.completionTokens ?? 0;
  const reasoning = usage?.completion_tokens_details?.reasoning_tokens
    ?? usage?.completion_tokens_details?.reasoningTokens
    ?? usage?.reasoning_tokens;
  const out = {
    prompt_tokens: prompt,
    completion_tokens: completion,
    total_tokens: prompt + completion,
  };
  // 思考量：客户端（含 Harness）会把它单独显示，有就给，没有就不加这个键。
  if (Number.isFinite(reasoning) && reasoning > 0) {
    out.completion_tokens_details = { reasoning_tokens: reasoning };
  }
  return out;
};


/** 流式增量帧。 */
export const streamChunk = (modelId, id, delta, finishReason = null) => ({
  id,
  object: 'chat.completion.chunk',
  created: now(),
  model: modelId,
  choices: [{ index: 0, delta, finish_reason: finishReason }],
});

/**
 * 流式收尾的 usage 帧（OpenAI 规范形状：choices 为空数组）。
 *
 * ⚠ 仅在客户端请求了 `stream_options.include_usage` 时发送 —— 这是规范行为，
 *   不是可省略的优化：DeepSeek Harness 的「剩余上下文」表盘只按响应里的
 *   usage 更新（prompt_tokens → pressure），不发它表盘永远是空的。
 */
export const usageChunk = (modelId, id, usage) => ({
  id,
  object: 'chat.completion.chunk',
  created: now(),
  model: modelId,
  choices: [],
  usage: wireUsage(usage),
});

/** SSE 编码。 */
export const sseFrame = (payload) => `data: ${JSON.stringify(payload)}\n\n`;

/**
 * /v1/models 的卡片。
 * 容量字段给全别名：不同客户端挑自己认的那个读（pi-ai 读 context_window / max_output_tokens）。
 * ⚠ context_window 一律用**实测值** —— 引擎可能因显存降级，而客户端按声明值规划请求，
 *   两边错位就是第二轮起 context shift 失败。
 */
export function modelCard(modelId, status, maxTokens) {
  return {
    id: modelId,
    object: 'model',
    created: now(),
    owned_by: 'local-model-bridge',
    name: modelId,
    display_name: modelId,
    context_window: status.contextSize,
    max_input_tokens: status.contextSize,
    max_output_tokens: maxTokens,
    max_tokens: maxTokens,
  };
}
