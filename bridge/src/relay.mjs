/** 统一完成转发：单段是多段预算的特例，流式与非流式共用字段、异常与取消语义。 */
import { upstreamBaseUrl } from './endpoints.mjs';
import { openUpstream, postJson, readAll, isAbortError } from './upstream-http.mjs';
import { streamChunk, sseFrame, wireId, errorBody, usageChunk } from './openai.mjs';
import {
  continuationMessages, goalCharsOf, continueForGoal, createLineScanner, payloadOf, finishOf,
  mergeUsage, thinkingForSegment, RESCUE_NUDGE, RESCUE_THINKING_TOKENS,
} from './continuation.mjs';
import { observeBias } from './prompt-calibration.mjs';

const SSE_HEADERS = {
  'Content-Type': 'text/event-stream; charset=utf-8',
  'Cache-Control': 'no-cache',
  Connection: 'keep-alive',
  'X-Accel-Buffering': 'no',
};
const BRIDGE_TAG = '〔桥〕';
const MALFORMED_TOOL_NAME = 'malformed_tool_call';
const MALFORMED_NOTE = '（这一次的工具调用格式损坏，模型没有给出合法的工具调用，已跳过。）';
const MALFORMED_RETRY = '你上一条的工具调用无法被解析（JSON 结构损坏）。'
  + '请重新输出同一个工具调用：arguments 必须是严格的 JSON 对象，'
  + '不要包含注释、尾逗号、未转义的换行或代码围栏。';
const MAX_GOAL_ROUNDS = 2;
const GOAL_TOLERANCE = 0.9;

export const bridgeNoteFrame = (modelId, text) =>
  sseFrame(streamChunk(modelId, wireId('bridge'), { reasoning_content: `${BRIDGE_TAG}${text}\n\n` }));

export function injectNotesIntoJson(json, notes) {
  if (!notes?.length || !json?.choices?.[0]?.message) return json;
  const message = json.choices[0].message;
  const prefix = notes.map((note) => `${BRIDGE_TAG}${note}`).join('\n') + '\n\n';
  json.choices[0].message = { ...message, reasoning_content: prefix + (message.reasoning_content ?? '') };
  return json;
}

const hasMalformedCall = (calls) => Array.isArray(calls)
  && calls.some((call) => call?.function?.name === MALFORMED_TOOL_NAME);

function notifyUpstreamDown(callback, error, log) {
  if (typeof callback !== 'function') return;
  const text = String(error?.message ?? error ?? '');
  const code = error?.code ?? error?.cause?.code ?? '';
  if (!/ECONNREFUSED|ECONNRESET|EPIPE|fetch failed|socket hang up|terminated/i.test(text)
    && !['ECONNREFUSED', 'ECONNRESET', 'EPIPE'].includes(code)) return;
  try { callback(text); } catch (error2) { log.warn(`通知看门狗失败（已忽略）：${error2.message}`); }
}

const thinkingDefaultOf = (config) => {
  const argv = config.model?.serve?.argv ?? [];
  const at = argv.indexOf('--default-thinking-budget');
  const value = at >= 0 ? Number(argv[at + 1]) : NaN;
  return Number.isFinite(value) ? value : 0;
};

export async function relayCompletion({
  config, payload, budgets, res, log, heartbeatMs, onUpstreamDown, notes = [],
  calibration = null, onUsage = null, requestT0 = Date.now(), signal = null,
}) {
  const stream = Boolean(payload.stream);
  const modelId = config.model.id;
  const url = `${upstreamBaseUrl(config)}/v1/chat/completions`;
  const desiredThinking = thinkingDefaultOf(config);
  const beatId = wireId('bridge-hb');
  const pending = [...notes];
  const t0 = Date.now();
  let headersSent = false;
  let done = false;
  let beats = 0;
  let bytes = 0;
  let firstByteMs = null;
  let lastAt = t0;
  let maxGapMs = 0;

  const touch = () => {
    if (firstByteMs === null) firstByteMs = Date.now() - t0;
    maxGapMs = Math.max(maxGapMs, Date.now() - lastAt);
    lastAt = Date.now();
  };
  const write = (text) => {
    if (!res.destroyed && !res.writableEnded) res.write(text);
  };
  const flushNotes = () => {
    if (!stream || !pending.length) return;
    for (const note of pending.splice(0)) write(bridgeNoteFrame(modelId, note));
  };
  const ensureHeaders = () => {
    if (headersSent || res.writableEnded) return;
    headersSent = true;
    if (stream) {
      res.writeHead(200, SSE_HEADERS);
      res.flushHeaders?.();
      flushNotes();
    } else {
      res.writeHead(200, { 'Content-Type': 'application/json' });
    }
  };
  if (stream) ensureHeaders();

  const heartbeat = stream && heartbeatMs > 0 ? setInterval(() => {
    if (res.destroyed || res.writableEnded) return;
    ensureHeaders();
    beats += 1;
    write(sseFrame(streamChunk(modelId, beatId, { content: '' })));
  }, heartbeatMs) : null;

  const fail = (error, status = 502) => {
    const message = String(error?.message ?? error ?? '上游生成失败');
    log.warn(message);
    notifyUpstreamDown(onUpstreamDown, error, log);
    if (stream) {
      ensureHeaders();
      if (!done) {
        write(sseFrame(errorBody(message, 'server_error', status)));
        write('data: [DONE]\n\n');
        done = true;
      }
    } else if (!res.writableEnded) {
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(errorBody(message, 'server_error', status)));
    }
    return null;
  };

  async function runNonStream(request) {
    let result;
    try { result = await postJson(url, request, { signal }); }
    catch (error) { return { error }; }
    if (result.status >= 300) {
      return { error: Object.assign(new Error(`上游 HTTP ${result.status}：${result.text.slice(0, 300)}`), { status: result.status }) };
    }
    let json;
    try { json = JSON.parse(result.text); }
    catch (error) { return { error: new Error(`上游返回了损坏的 JSON：${error.message}`) }; }
    const choice = json?.choices?.[0];
    if (!choice?.message || typeof choice.message !== 'object') {
      return { error: new Error('上游 JSON 缺少 choices[0].message') };
    }
    if (!choice.finish_reason) return { error: new Error('上游 JSON 缺少 finish_reason') };
    const message = choice.message;
    return {
      envelope: json,
      choice,
      content: typeof message.content === 'string' ? message.content : '',
      reasoning: typeof message.reasoning_content === 'string' ? message.reasoning_content : '',
      finish: choice.finish_reason ?? null,
      tool: Array.isArray(message.tool_calls) && message.tool_calls.length > 0,
      malformed: hasMalformedCall(message.tool_calls),
      usage: json.usage ?? null,
      sawUsage: Boolean(json.usage),
    };
  }

  async function runStream(request) {
    let upstream;
    try { upstream = await openUpstream(url, request, { signal }); }
    catch (error) { return { error }; }
    if ((upstream.statusCode ?? 500) >= 300) {
      const status = upstream.statusCode ?? 500;
      const text = await readAll(upstream).catch(() => '');
      return { error: Object.assign(new Error(`上游 HTTP ${status}：${text.slice(0, 300)}`), { status }) };
    }

    const seg = {
      content: '', reasoning: '', finish: null, finishFrame: null, usage: null,
      sawUsage: false, tool: false, malformed: false,
    };
    const scanner = createLineScanner();
    const decoder = new TextDecoder();
    const handle = (line) => {
      if (!line) return;
      const trimmed = line.trim();
      if (!trimmed || !trimmed.startsWith('data:')) { write(line); return; }
      if (trimmed.slice(5).trim() === '[DONE]') return;
      const frame = payloadOf(line);
      if (!frame) throw new Error('上游 SSE 含损坏或不完整的 JSON 帧');
      if (frame.usage) {
        seg.usage = frame.usage;
        seg.sawUsage = true;
      }
      const choice = frame.choices?.[0];
      if (!choice) return;
      const calls = choice?.delta?.tool_calls;
      if (line.includes(MALFORMED_TOOL_NAME) || hasMalformedCall(calls)) {
        seg.malformed = true;
        write(sseFrame(streamChunk(modelId, beatId, { content: MALFORMED_NOTE })));
        return;
      }
      if (Array.isArray(calls) && calls.length) seg.tool = true;
      if (typeof choice?.delta?.content === 'string') seg.content += choice.delta.content;
      if (typeof choice?.delta?.reasoning_content === 'string') seg.reasoning += choice.delta.reasoning_content;
      const finish = finishOf(frame);
      if (finish) {
        seg.finish = finish;
        seg.finishFrame = frame;
        return;
      }
      write(line);
    };

    try {
      for await (const value of upstream) {
        if (signal?.aborted || res.destroyed || res.writableEnded) {
          upstream.destroy();
          return { aborted: true };
        }
        touch();
        bytes += value.length;
        for (const line of scanner.push(decoder.decode(value, { stream: true }))) handle(line);
      }
      const tail = decoder.decode() + scanner.flush();
      if (tail) for (const line of tail.split(/(?<=\n)/)) if (line) handle(line);
    } catch (error) {
      upstream.destroy();
      return signal?.aborted || isAbortError(error, signal) ? { aborted: true } : { error };
    }
    if (!seg.finish) return { error: new Error('上游流结束但没有 finish_reason，已按异常截断处理') };
    if (seg.malformed) {
      seg.tool = false;
      seg.finish = 'stop';
      if (seg.finishFrame) seg.finishFrame.choices[0].finish_reason = 'stop';
    }
    return seg;
  }

  async function requestSegment(request) {
    const seg = stream ? await runStream(request) : await runNonStream(request);
    if (seg?.usage && calibration && !calibration.done) {
      calibration.done = true;
      const actual = seg.usage.prompt_tokens;
      if (Number.isFinite(actual)) observeBias(config, { actual, estimated: calibration.estimated, log });
    }
    return seg;
  }

  async function attemptSegment({ base, budget, index, continuation }) {
    let retryKind = null;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const correction = attempt === 0 ? null : retryKind === 'rescue' ? RESCUE_NUDGE : MALFORMED_RETRY;
      if (correction) {
        pending.push(retryKind === 'rescue'
          ? '上一段把预算全用在思考上、没有正文，已改用「先写结论」指令重跑这一段。'
          : '工具调用 JSON 损坏，已要求模型按严格 JSON 重试一次。');
        flushNotes();
      }
      const thinking = correction ? RESCUE_THINKING_TOKENS
        : thinkingForSegment({ budget, desired: desiredThinking, continuation });
      const request = {
        ...payload,
        max_tokens: budget,
        max_completion_tokens: budget,
        messages: correction ? [...base, { role: 'user', content: correction }] : base,
        thinking_budget: thinking,
      };
      const seg = await requestSegment(request);
      if (!seg || seg.error || seg.aborted) return seg;
      if (seg.malformed && !stream && attempt === 0) {
        retryKind = 'malformed';
        continue;
      }
      if (seg.malformed && !stream) {
        const calls = seg.choice?.message?.tool_calls ?? [];
        seg.content = `${MALFORMED_NOTE}\n模型当时想调用：${JSON.stringify(calls)}`;
        seg.choice.message.tool_calls = [];
        seg.tool = false;
        seg.finish = 'stop';
      }
      const emptyCut = seg.finish === 'length' && !seg.content && !seg.tool;
      if (emptyCut && attempt === 0) {
        retryKind = 'rescue';
        continue;
      }
      if (emptyCut) return { error: new Error('模型连续两次只生成思考、没有正文，已按失败处理而非返回空成功') };
      log(`  第 ${index + 1} 段（预算 ${budget}，思考 ≤ ${thinking}）｜+${seg.content.length} 字`
        + `｜finish=${seg.finish}${seg.tool ? '（工具调用）' : ''}${attempt ? '｜重跑' : ''}`);
      return seg;
    }
    return { error: new Error('段落重试后仍无有效结果') };
  }

  let content = '';
  let reasoning = '';
  let usage = null;
  let lastFinish = null;
  let finalSeg = null;
  let finalChoice = null;
  let finalEnvelope = null;
  let toolSeen = false;

  const accept = (seg) => {
    finalSeg = seg;
    content += seg.content;
    reasoning += seg.reasoning ?? '';
    usage = mergeUsage(usage, seg.usage);
    if (seg.finish) lastFinish = seg.finish;
    if (seg.choice) finalChoice = seg.choice;
    if (seg.envelope) finalEnvelope = seg.envelope;
    if (seg.tool) toolSeen = true;
  };

  try {
    const goal = goalCharsOf(payload.messages);
    for (let index = 0; index < budgets.length; index += 1) {
      if (signal?.aborted || res.destroyed) break;
      const continuation = index > 0;
      const base = continuation ? continuationMessages(payload.messages, content, index) : payload.messages;
      if (continuation) {
        const thinking = thinkingForSegment({ budget: budgets[index], desired: desiredThinking, continuation: true });
        pending.push(`第 ${index} 段写满 ${budgets[index - 1]} token，带着已写的 ${content.length} 字进入第 ${index + 1} 段`
          + `（这一段思考 ≤ ${thinking}）。`);
        flushNotes();
      }
      const seg = await attemptSegment({ base, budget: budgets[index], index, continuation });
      if (seg?.aborted || signal?.aborted) break;
      if (!seg) { fail(new Error('上游没有返回有效段落')); break; }
      if (seg.error) { fail(seg.error, seg.error.status ?? 502); break; }
      accept(seg);
      if (seg.tool || seg.finish !== 'length' || !seg.content) break;
    }

    let goalRounds = 0;
    while (goal && finalSeg && !toolSeen && !signal?.aborted && !finalSeg.error
      && goalRounds < MAX_GOAL_ROUNDS && content.length > 0 && content.length < goal * GOAL_TOLERANCE) {
      goalRounds += 1;
      const budget = budgets.at(-1);
      pending.push(`已写 ${content.length}/${goal} 字，还差约 ${Math.max(0, goal - content.length)} 字，`
        + `继续补写（第 ${goalRounds}/${MAX_GOAL_ROUNDS} 轮）。`);
      flushNotes();
      const base = continueForGoal(payload.messages, content, content.length, goal, goalRounds);
      const seg = await attemptSegment({
        base, budget, index: budgets.length - 1 + goalRounds, continuation: true,
      });
      if (seg?.aborted || signal?.aborted) break;
      if (!seg) { fail(new Error('目标续写没有返回有效段落')); break; }
      if (seg.error) { fail(seg.error, seg.error.status ?? 502); break; }
      accept(seg);
      if (seg.tool || !seg.content) break;
    }

    if (!signal?.aborted && !res.destroyed && !done) {
      if (!finalSeg) fail(new Error('上游没有返回任何有效内容'));
      else if (stream) {
        ensureHeaders();
        if (finalSeg.finishFrame) write(`data: ${JSON.stringify(finalSeg.finishFrame)}\n\n`);
        else write(sseFrame(streamChunk(modelId, beatId, {}, lastFinish ?? 'stop')));
        if (finalSeg.sawUsage && usage) write(sseFrame(usageChunk(modelId, beatId, usage)));
        write('data: [DONE]\n\n');
        done = true;
      } else {
        ensureHeaders();
        const message = {
          ...(finalChoice?.message ?? { role: 'assistant' }),
          content,
          ...(reasoning ? { reasoning_content: reasoning } : {}),
          ...(toolSeen ? { tool_calls: finalChoice?.message?.tool_calls ?? [] } : {}),
        };
        const choice = { ...(finalChoice ?? { index: 0 }), message, finish_reason: lastFinish ?? 'stop' };
        const body = {
          ...(finalEnvelope ?? {
            id: `chatcmpl-${Date.now().toString(36)}`,
            object: 'chat.completion',
            created: Math.floor(Date.now() / 1000),
            model: modelId,
          }),
          choices: [choice],
          ...(usage ? { usage } : {}),
        };
        res.end(JSON.stringify(injectNotesIntoJson(body, pending)));
      }
    }
  } catch (error) {
    if (!signal?.aborted) fail(error);
  } finally {
    if (heartbeat) clearInterval(heartbeat);
    if (!res.writableEnded) res.end();
  }

  if (usage) onUsage?.(usage, Date.now() - requestT0);
  maxGapMs = Math.max(maxGapMs, Date.now() - lastAt);
  log(`← 转发完成｜${budgets.length} 段预算｜正文 ${content.length} 字｜首内容 ${firstByteMs ?? '-'} ms`
    + `｜最长空档 ${maxGapMs} ms｜${(bytes / 1024).toFixed(1)} KiB｜心跳 ${beats}`
    + `｜${((Date.now() - t0) / 1000).toFixed(1)} s`);
}
