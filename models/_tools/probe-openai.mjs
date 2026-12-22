/**
 * OpenAI 兼容端点的通用体检探针 —— 对任何 `baseURL + /v1` 都能用
 * （本桥接 8780 / NInfer 引擎 8084 / llama-server 8080 通用）。
 *
 * 为什么单独做成一个脚本：这三家跑起来之后要回答的是**同一组问题**，
 * 而每次手搓 curl 都会漏掉其中一两项 —— 尤其是「流式分支」，
 * 历史上只测非流式、结果客户端真正走的那条路从没被验证过。
 *
 * 检查项：
 *   ① 端点可达 + 模型名对得上
 *   ② 非流式一轮：usage / finish_reason 是否齐
 *   ③ 流式一轮：首帧延迟、**帧间最大空档**、是否有 [DONE]
 *      —— 空档是为了看心跳到底有没有在工作（客户端 idle 断连就死在这）
 *   ④ 长输出上限：max_tokens 给到 N，看它能不能**真的越过**旧上限；
 *      这一项慢（几百秒），用 --long N 单独跑，默认跳过
 *
 * 用法:
 *   node probe-openai.mjs --base http://127.0.0.1:8780/v1 --key local-model-bridge --model qwen3.5-4b
 *   node probe-openai.mjs --base http://127.0.0.1:8780/v1 --model xxx --long 8192
 */
const argv = process.argv.slice(2);
const arg = (name, dflt = null) => {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 ? argv[i + 1] : dflt;
};
const base = (arg('base', 'http://127.0.0.1:8780/v1')).replace(/\/$/, '');
const key = arg('key', '');
const wantModel = arg('model', null);
const long = Number(arg('long', '0'));

const headers = { 'Content-Type': 'application/json' };
if (key) headers.Authorization = `Bearer ${key}`;

const say = (tag, text) => console.log(`[${tag}] ${text}`);
const fail = (text) => { say('FAIL', text); process.exitCode = 1; };
const ms = (n) => `${(n / 1000).toFixed(1)}s`;

/**
 * 通用请求。
 * ⚠ 分支**只看 `body.stream`**，不能看「调用方有没有传回调」——
 *   那样一来「传了 stream:true 但忘了给回调」会静默走非流式解析，
 *   拿到 `data: {...}` 的原文去 JSON.parse，报一个看似是服务端格式错的错。
 */
async function post(body, onFrame = null) {
  const res = await fetch(`${base}/chat/completions`, { method: 'POST', headers, body: JSON.stringify(body) });
  if (!res.ok) throw new Error(`HTTP ${res.status}: ${(await res.text()).slice(0, 300)}`);
  if (!body.stream) return res.json();

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let frames = 0;
  let first = null;
  let last = null;
  let maxGap = 0;
  let text = '';
  let reasoning = 0;
  let sawDone = false;
  let done = null;
  const t0 = Date.now();
  for (;;) {
    const { value, done: ended } = await reader.read();
    if (ended) break;
    buffer += decoder.decode(value, { stream: true });
    const parts = buffer.split('\n\n');
    buffer = parts.pop();
    for (const part of parts) {
      const line = part.split('\n').find((l) => l.startsWith('data:'));
      if (!line) continue;
      const payload = line.slice(5).trim();
      const now = Date.now();
      if (first === null) first = now - t0;
      if (last !== null) maxGap = Math.max(maxGap, now - last);
      last = now;
      if (payload === '[DONE]') { sawDone = true; continue; }
      frames += 1;
      const chunk = JSON.parse(payload);
      onFrame?.(chunk);
      const delta = chunk.choices?.[0]?.delta ?? {};
      if (delta.content) text += delta.content;
      if (delta.reasoning_content) reasoning += delta.reasoning_content.length;
      if (chunk.usage) done = chunk.usage;
      if (chunk.choices?.[0]?.finish_reason) done = { ...(done ?? {}), finish_reason: chunk.choices[0].finish_reason };
    }
  }
  return { frames, first, maxGap, text, reasoning, sawDone, usage: done, elapsed: Date.now() - t0 };
}

async function main() {
  // ① 可达 + 模型名
  try {
    const res = await fetch(`${base}/models`, { headers });
    const body = await res.json();
    const ids = (body.data ?? []).map((m) => m.id);
    say('OK', `/models → ${res.status}｜${ids.join(', ') || '(空)'}`);
    if (wantModel && ids.length && !ids.includes(wantModel)) fail(`模型名不匹配：期望 ${wantModel}`);
  } catch (error) {
    fail(`/models 不可达：${error.message}`);
    return;
  }

  // ② 非流式
  try {
    const body = await post({
      model: wantModel ?? 'local',
      messages: [{ role: 'user', content: '用一句话说明你现在能正常工作。' }],
      max_tokens: 128, stream: false,
    });
    const choice = body.choices?.[0];
    say('OK', `非流式｜finish=${choice?.finish_reason}｜out=${body.usage?.completion_tokens} tok｜`
      + `正文 ${(choice?.message?.content ?? '').length} 字符`);
    if (!body.usage) fail('响应里没有 usage（Harness 的上下文表盘会瞎）');
    if (choice?.finish_reason === 'length') fail('还没说完就被 length 截断');
  } catch (error) {
    fail(`非流式失败：${error.message}`);
  }

  // ③ 流式 + 空档
  try {
    const r = await post({
      model: wantModel ?? 'local',
      messages: [{ role: 'user', content: '请分三步解释什么是「本地推理」，每步两句话。' }],
      max_tokens: 512, stream: true, stream_options: { include_usage: true },
    });
    say('OK', `流式｜${r.frames} 帧｜首帧 ${ms(r.first)}｜最大空档 ${ms(r.maxGap)}｜`
      + `正文 ${r.text.length} 字符｜思考 ${r.reasoning} 字符｜[DONE]=${r.sawDone}`);
    if (!r.sawDone) fail('流里没有 [DONE]');
    if (r.first > 3000) fail(`首帧 ${ms(r.first)} 太慢`);
  } catch (error) {
    fail(`流式失败：${error.message}`);
  }

  // ④ 长输出上限（慢，按需）
  if (long > 0) {
    say('RUN', `长输出测试：max_tokens=${long}，这一步可能要几分钟…`);
    const t0 = Date.now();
    try {
      const body = await post({
        model: wantModel ?? 'local',
        messages: [{ role: 'user', content:
          '不要解释、不要总结。请连续输出 1 到 1500 的整数，每行一个，格式为 `n. n`。必须写满 1500 行。' }],
        max_tokens: long, stream: false,
      });
      const ch = body.choices?.[0];
      const out = body.usage?.completion_tokens ?? 0;
      const secs = (Date.now() - t0) / 1000;
      say('OK', `长输出｜out=${out} tok｜finish=${ch?.finish_reason}｜${secs.toFixed(0)}s｜`
        + `≈${(out / secs).toFixed(1)} tok/s`);
      if (out > 4096) say('OK', `**已越过旧上限 4096**（这一条就是「输出没被截断」的实证）`);
      else say('WARN', `输出只有 ${out} tok，没越过 4096 —— 可能是模型自己写完了，不一定是被截断，`
        + `看 finish_reason=${ch?.finish_reason}（length = 被截）`);
    } catch (error) {
      fail(`长输出失败：${error.message}`);
    }
  }
}

await main();
