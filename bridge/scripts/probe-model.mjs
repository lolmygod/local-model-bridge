#!/usr/bin/env node
/**
 * 单模型探针：直接打引擎的 OpenAI 端点，量四件事。
 *
 *   1. /v1/models 自报的上下文（不是配置值）
 *   2. decode 速度（长题面与短题面各一次，看衰减）
 *   3. `reasoning_content` 帧是否存在（没有它 Harness 里看不到思考）
 *   4. 工具调用能不能真的吐出 `tool_calls`
 *
 * 用法：node scripts/probe-model.mjs --port 8091 [--fast]
 *
 * 为什么不走桥：桥会把请求改写、切段、注入 〔桥〕 帧，测出来的速度不是引擎的。
 * 要判断「换模型值不值」，必须看裸引擎。
 */
import { setTimeout as sleep } from 'node:timers/promises';

const argOf = (name, fallback) => {
  const i = process.argv.indexOf(name);
  return i > 0 ? process.argv[i + 1] : fallback;
};

const PORT = Number(argOf('--port', '8091'));
const FAST = process.argv.includes('--fast');
const BASE = `http://127.0.0.1:${PORT}`;

const t0 = Date.now();
let first = true;
const log = (...a) => {
  const ms = Date.now() - t0;
  const tag = first ? '' : '';
  first = false;
  console.log(`[${String(ms).padStart(6)}ms]${tag}`, ...a);
};

async function post(path, body) {
  const res = await fetch(`${BASE}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`${path} -> HTTP ${res.status}: ${(await res.text()).slice(0, 300)}`);
  return res;
}

/** 流式读一条，统计「思考 token / 正文 token / 首字延迟」。 */
async function streamOnce(label, body) {
  const started = Date.now();
  const res = await post('/v1/chat/completions', { ...body, stream: true, stream_options: { include_usage: true } });
  let ttft = null;
  let reasoning = '';
  let content = '';
  let usage = null;
  let toolCalls = null;
  let finish = null;
  let pending = '';
  const decoder = new TextDecoder();
  for await (const chunk of res.body) {
    pending += decoder.decode(chunk, { stream: true });
    const blocks = pending.split('\n\n');
    // 最后一段可能被网络切断在半路 —— 留着它，下一轮再拼，不能丢（丢了会少算 token）
    pending = blocks.pop() ?? '';
    for (const block of blocks) {
      const line = block.split('\n').find((l) => l.startsWith('data: '));
      if (!line) continue;
      const payload = line.slice(6).trim();
      if (payload === '[DONE]') continue;
      let json;
      try { json = JSON.parse(payload); } catch { continue; }
      if (json.usage) usage = json.usage;
      const ch = json.choices?.[0];
      if (!ch) continue;
      if (ch.finish_reason) finish = ch.finish_reason;
      const d = ch.delta ?? {};
      if (d.reasoning_content) reasoning += d.reasoning_content;
      if (d.content) content += d.content;
      if (d.tool_calls) {
        toolCalls = toolCalls ?? [];
        for (const call of d.tool_calls) {
          const idx = call.index ?? 0;
          toolCalls[idx] = toolCalls[idx] ?? { name: '', args: '' };
          if (call.function?.name) toolCalls[idx].name += call.function.name;
          if (call.function?.arguments) toolCalls[idx].args += call.function.arguments;
        }
      }
      if (ttft === null && (d.reasoning_content || d.content)) ttft = Date.now() - started;
    }
  }
  const wall = Date.now() - started;
  const out = usage?.completion_tokens ?? 0;
  /**
   * ⚠ 速度必须**扣掉首帧**再算，否则长题面会被自己冤枉：
   * 8K 题面的 prefill 要 4–5 秒，这 5 秒是「读题」不是「写字」，
   * 混进分母会把 62 tok/s 读成 29 tok/s，进而得出「长上下文衰减 29%」这种假结论。
   */
  const decodeMs = ttft === null ? wall : wall - ttft;
  const tps = out > 1 && decodeMs > 0 ? ((out - 1) / (decodeMs / 1000)).toFixed(1) : '—';
  const wallTps = out > 0 ? (out / (wall / 1000)).toFixed(1) : '—';
  log(`${label}: ${out} tok  解码 ${tps} tok/s（含读题 ${wallTps} tok/s）  `
    + `首帧 ${ttft ?? '—'}ms  prefill ${ttft ? (out > 0 ? ((usage?.prompt_tokens ?? 0) / (ttft / 1000)).toFixed(0) : '—') : '—'} tok/s  `
    + `思考 ${reasoning.length} 字  正文 ${content.length} 字  finish=${finish}`);
  return { out, wall, tps: Number(tps) || 0, wallTps: Number(wallTps) || 0, ttft, reasoning, content, toolCalls, finish, usage };
}

const TOOLS = [
  { type: 'function', function: { name: 'read', description: 'Read a file', parameters: { type: 'object', properties: { file_path: { type: 'string' } }, required: ['file_path'] } } },
  { type: 'function', function: { name: 'grep', description: 'Search file contents', parameters: { type: 'object', properties: { pattern: { type: 'string' }, path: { type: 'string' } }, required: ['pattern'] } } },
  { type: 'function', function: { name: 'write', description: 'Write a file', parameters: { type: 'object', properties: { file_path: { type: 'string' }, content: { type: 'string' } }, required: ['file_path', 'content'] } } },
];

const main = async () => {
  log(`探针目标 ${BASE}`);
  const models = await (await fetch(`${BASE}/v1/models`)).json();
  const m = models.data?.[0] ?? {};
  log(`模型 id=${m.id}  meta.n_ctx=${m.meta?.n_ctx ?? m.meta?.n_ctx_train ?? '未报'}   context_length=${m.context_length ?? '未报'}`);

  const props = await (await fetch(`${BASE}/props`)).json().catch(() => ({}));
  if (props?.default_generation_settings) {
    log(`props: n_ctx=${props.default_generation_settings.n_ctx}  slots=${props.total_slots}  chat_template=${(props.chat_template ?? '').slice(0, 40).replace(/\n/g, ' ')}…`);
  }

  // 预热：第一条请求要付内核 autotune / CUDA graph 的账，量它等于量冷启动
  await streamOnce('预热(丢弃)', {
    model: m.id ?? 'x',
    max_tokens: 16,
    messages: [{ role: 'user', content: '你好' }],
  });

  // ① 短题面：纯速度
  const short = await streamOnce('短题面(纯速度)', {
    model: m.id ?? 'x',
    max_tokens: 384,
    messages: [{ role: 'user', content: '用一句话说明什么是二分查找。' }],
  });

  if (FAST) return;

  // ② 长题面：约 8K token 的代码密集输入，看衰减
  const filler = Array.from({ length: 220 }, (_, i) =>
    `function step${i}(state) { const next = state.map((v, k) => (v * ${i + 3} + k) % 997); return next.filter((v) => v % 7 !== 0); }`).join('\n');
  const long = await streamOnce('长题面(~8K)', {
    model: m.id ?? 'x',
    max_tokens: 384,
    messages: [{ role: 'user', content: `下面是一段代码，读完后只用一句话概括它在做什么。\n\n${filler}` }],
  });
  log(`  长/短 衰减: ${short.tps > 0 ? ((1 - long.tps / short.tps) * 100).toFixed(0) + '%' : '—'}（短 ${short.tps} → 长 ${long.tps} tok/s）`);

  // ③ 思考帧
  const think = await streamOnce('思考帧', {
    model: m.id ?? 'x',
    max_tokens: 1536,
    messages: [{ role: 'user', content: '一个笼子里有鸡和兔共 35 只，脚共 94 只。各几只？请先想清楚再答。' }],
  });
  log(`  reasoning_content ${think.reasoning.length > 0 ? '✅ 存在' : '❌ 缺失'}`);

  // ④ 工具调用
  const tool = await streamOnce('工具调用', {
    model: m.id ?? 'x',
    max_tokens: 512,
    tools: TOOLS,
    tool_choice: 'auto',
    messages: [{ role: 'user', content: '帮我看看 E:\\local-model-bridge\\README.md 这个文件里都写了什么。' }],
  });
  const calls = (tool.toolCalls ?? []).filter(Boolean);
  log(`  tool_calls ${calls.length ? `✅ ${calls.map((c) => `${c.name}(${c.args.slice(0, 60)})`).join(' | ')}` : '❌ 没有吐出'}`);
};

main().catch((e) => {
  console.error('探针失败:', e.message);
  process.exit(1);
});
