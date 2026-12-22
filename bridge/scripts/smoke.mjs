#!/usr/bin/env node
/**
 * 端到端实测：挂到**运行中的**服务上，打真实协议。
 *
 * ⚠⚠ 为什么必须挂上而不能自起一套：一个 4B 模型只装得进一份显存。
 *   自检若在常驻服务之外再起一份引擎，两者抢显存、抢同一个端口，
 *   结果必然是「服务一开着就没法自检」—— 恰好把最该测的场景排除掉。
 *   要自起加 --boot（端口取 0，避免撞端口）。
 *
 * ⚠⚠ 断言对象必须是「用户真正拿到的东西」，不是「程序没报错」。
 *   本项目栽过两次假通过：
 *     · 「closed 标志当收流闸门」→ 日志写着「工具调用 ×1 / 流式完成」，
 *       而 SSE 里一个 tool_calls 帧都没有；
 *     · 探针把「空回答 + 一个 error 帧」判成 PASS。
 *   所以下面每条断言都落在**非空正文长度、tool_calls 帧、结束标记**上。
 */
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { loadConfig, ROOT } from '../src/config.mjs';
import { identityOf, requireExternal } from './lib/profile-guard.mjs';

const { config } = loadConfig([]);
const BASE = `http://${config.server.host}:${config.server.port}`;
// 本脚本测协议层：非流式 / 流式 / 工具调用 / 多轮闭环 / 错误路径。
// ⚠ 必须把 base 一起给它：判定要取**在跑的那个进程**自报的身份，配置文件可能是另一个剖面。
await requireExternal('scripts/smoke.mjs', { config, base: BASE, what: '协议层（流式/工具/多轮/错误路径）' });
/**
 * ⚠ 模型名取**在跑的服务自报的**，不是配置文件的。
 *   服务用 `--activeProfile base` 覆盖启动、配置文件持久化的是 27B 时，
 *   按配置发请求会被名册以 409 拒掉（名册的行为是对的），而本脚本看起来像「服务坏了」。
 */
const MODEL = (await identityOf({ base: BASE, config })).modelId ?? config.model.id;

let passed = 0;
const failures = [];
let skipMode = false;
const check = (label, ok, detail) => {
  // 模式不适用的组如实标注 —— 不计分，也不伪装通过。
  if (skipMode) { process.stdout.write(`  --   ${label}｜本模式下不适用\n`); return; }
  if (ok) { passed += 1; process.stdout.write(`  ok  ${label}${detail ? ` — ${detail}` : ''}\n`); return; }
  failures.push(`${label}${detail ? ` — ${detail}` : ''}`);
  process.stdout.write(`  FAIL ${label}${detail ? ` — ${detail}` : ''}\n`);
};
const group = (name) => process.stdout.write(`\n${name}\n`);

/**
 * 判定必须**分类**，且断言对象是「用户真正拿到的东西」。
 * HTTP 200 不代表成功 —— 网关离线时会回一条 content 为空的 assistant 消息（还带 HTTP 200），
 * 客户端拿到空内容却不报错，界面上表现就是「转圈到超时、什么都没发生」。
 */
function verdict(probe) {
  if (!probe.ok) return 'failed';
  if (probe.errorFrame) return 'error_chunk';
  if (probe.toolCalls > 0) return 'tool_calls';
  if ((probe.text ?? '').trim().length < 1) return 'empty_text';
  return 'ok';
}

/**
 * 流式探针的失败原因归属。
 * ⚠⚠ 「帧数 0 + 耗时 ~0ms」几乎总是**探针自己有 bug**，不是服务坏了：
 *   真的坏会走「连接被拒」或「返回 200 但内容空」。本项目在这上面栽过：
 *   探针用 `stream` 标志选了解析分支，却没把它写进请求体 ——
 *   服务端按非流式返回整块 JSON，探针按 SSE 解析，于是「0 帧」。
 *   而服务日志里明明白白写着 `stream=false`，日志与探针的声称对不上时，
 *   第一个该怀疑的就是探针。
 *   处置顺序：① 看 logs/bridge.log 那条请求的 stream 字段 ② curl -N 交叉验证 ③ 才改服务端。
 */
const streamFailureHint = (probe) => {
  if (probe.frames === 0) {
    return `解析到 0 帧但请求成功（耗时 ${probe.totalMs}ms）—— 先查 logs/bridge.log 该请求的 stream 字段，`
      + `再用 curl -N 交叉验证；大概率是探针问题不是服务端`;
  }
  return `帧数 ${probe.frames}｜正文 ${String(probe.text).length} 字符｜耗时 ${probe.totalMs}ms`;
};

/**
 * @param {object} body 请求体字段（不含 stream）
 * @param {object} [options]
 * @param {boolean} [options.stream] 是否走 SSE。
 *   ⚠⚠ 这个标志**必须同时**决定两件事：解析方式 + 请求体里的 `stream` 字段。
 *   只用它选分支而忘了写进 body，服务端会按非流式返回一整块 JSON，
 *   探针却按 SSE 解析 → 症状是「帧数 0 / 耗时 1ms」，而服务日志清清楚楚写着
 *   `stream=false`。看到这个组合就别怀疑服务端了，先查探针。
 */
function post(body, { stream = false } = {}) {
  return new Promise((resolve) => {
    // ⚠ 流式请求带上 stream_options.include_usage：pi-ai（Harness 的协议栈）默认就带它，
    //   剩余上下文表盘的分子全靠流尾那帧 usage。探针必须与真实客户端同形状。
    const payload = JSON.stringify({
      model: MODEL,
      ...body,
      stream,
      ...(stream ? { stream_options: { include_usage: true } } : {}),
    });
    // ⚠ 计时起点必须在**发请求之前**。写在响应回调里的话 totalMs 只统计传输时间，
    //   所有耗时都会读成 0–1ms，把真实性能完全掩盖掉。
    const started = Date.now();
    const req = http.request(`${BASE}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) },
      timeout: 300_000,
    }, (res) => {
      let firstByteMs = null;
      let text = '';
      let reasoning = '';
      let toolCalls = 0;
      let sawDone = false;
      let errorFrame = false;
      let finishReason = null;
      let sawFinish = false;
      let usage = null;
      let usageAfterFinish = false;

      if (!stream) {
        let raw = '';
        res.on('data', (c) => { raw += c; });
        res.on('end', () => {
          const totalMs = Date.now() - started;
          let parsed = null;
          try { parsed = JSON.parse(raw); } catch { /* 留给 verdict 判 failed */ }
          const message = parsed?.choices?.[0]?.message;
          resolve({
            ok: Boolean(parsed?.choices?.length),
            status: res.statusCode,
            text: message?.content ?? '',
            reasoning: message?.reasoning_content ?? '',
            toolCalls: Array.isArray(message?.tool_calls) ? message.tool_calls.length : 0,
            toolCallDetail: message?.tool_calls ?? [],
            finishReason: parsed?.choices?.[0]?.finish_reason ?? null,
            usage: parsed?.usage ?? null,
            firstByteMs: totalMs,
            totalMs,
            errorFrame: Boolean(parsed?.error),
            raw,
          });
        });
        return;
      }

      res.setEncoding('utf8');
      let buffer = '';
      let frames = 0;
      res.on('data', (chunk) => {
        if (firstByteMs === null) firstByteMs = Date.now() - started;
        buffer += chunk;
        let idx;
        while ((idx = buffer.indexOf('\n\n')) >= 0) {
          const frame = buffer.slice(0, idx);
          buffer = buffer.slice(idx + 2);
          // ⚠⚠ 解析必须**宽松**：SSE 语法允许 `data:` 后无空格（单空格是最常见写法但不是唯一），
          //   帧尾也可能带 `\r`。严格匹配 `startsWith('data: ')` + `data === '[DONE]'`
          //   会在实机响应里整帧丢弃 —— 症状是探针报「帧数 0 / 耗时 1ms」，
          //   而 curl 看服务端的流完全正常。
          //   ⚠ 这类「探针自己有 bug」最容易被误判成服务坏了：一定要先用 curl 交叉验证。
          const line = frame.split('\n').find((l) => l.trimStart().startsWith('data:'));
          if (!line) continue;
          const data = line.trimStart().slice(5).trim();
          if (!data) continue;
          if (data === '[DONE]') { sawDone = true; continue; }
          let parsed;
          try { parsed = JSON.parse(data); } catch { continue; }
          frames += 1;
          if (parsed.error) { errorFrame = true; continue; }
          const delta = parsed.choices?.[0]?.delta ?? {};
          if (typeof delta.content === 'string') text += delta.content;
          if (typeof delta.reasoning_content === 'string') reasoning += delta.reasoning_content;
          if (Array.isArray(delta.tool_calls)) toolCalls += delta.tool_calls.length;
          if (parsed.choices?.[0]?.finish_reason) { finishReason = parsed.choices[0].finish_reason; sawFinish = true; }
          // usage 帧没有 delta（choices 为空）—— 单独收，并记录它与 finish 帧的先后。
          if (parsed.usage) { usage = parsed.usage; usageAfterFinish = sawFinish; }
        }
      });
      res.on('end', () => resolve({
        ok: true, status: res.statusCode, text, reasoning, toolCalls, frames,
        finishReason, errorFrame, sawDone, usage, usageAfterFinish,
        firstByteMs: firstByteMs ?? (Date.now() - started),
        totalMs: Date.now() - started,
      }));
    });
    req.on('error', (error) => resolve({ ok: false, status: 0, text: '', errorFrame: true, error: error.message, firstByteMs: 0, totalMs: 0 }));
    req.on('timeout', () => { req.destroy(); resolve({ ok: false, status: 0, text: '', errorFrame: true, error: 'timeout', firstByteMs: 0, totalMs: 0 }); });
    req.end(payload);
  });
}

// ── 前置：服务必须在跑 ────────────────────────────────────────────
const health = await new Promise((resolve) => {
  const req = http.get(`${BASE}/health`, { timeout: 3000 }, (res) => {
    let raw = '';
    res.on('data', (c) => { raw += c; });
    res.on('end', () => { try { resolve(JSON.parse(raw)); } catch { resolve(null); } });
  });
  req.on('error', () => resolve(null));
  req.on('timeout', () => { req.destroy(); resolve(null); });
});

if (!health || health.status !== 'ok') {
  process.stdout.write(`服务未就绪（${health ? health.status : '无响应'}）。先跑 bridge.cmd start\n`);
  process.exit(2);
}

process.stdout.write(`挂到运行中的服务：${BASE}\n`);
process.stdout.write(`  模型 ${health.model.id} | 后端 ${health.model.backend} | GPU ${health.model.gpuLayers}/${health.model.totalLayers} | 上下文 ${health.model.contextSize}\n`);

// ── 1. 纯文本 ─────────────────────────────────────────────────────
group('1. 纯文本生成');
{
  const probe = await post({ messages: [{ role: 'user', content: '一加一等于几？只输出数字。' }], max_tokens: 64 });
  check('拿到非空正文', verdict(probe) === 'ok', `verdict=${verdict(probe)} 耗时 ${probe.totalMs}ms`);
  check('答案确实是 2', String(probe.text).trim() === '2', JSON.stringify(probe.text));
  check('usage 有真实计数', probe.usage && probe.usage.completion_tokens > 0, JSON.stringify(probe.usage));
  check('finish_reason 是 stop', probe.finishReason === 'stop', probe.finishReason);
}

// ── 2. 纯文本流式 ─────────────────────────────────────────────────
group('2. 纯文本流式（SSE）');
{
  const probe = await post({ messages: [{ role: 'user', content: '用一句话说明什么是递归。' }], max_tokens: 300 }, { stream: true });
  check('拿到非空正文', verdict(probe) === 'ok', `verdict=${verdict(probe)} ${streamFailureHint(probe)}`);
  check('以 [DONE] 收尾', probe.sawDone === true);
  check('有 finish_reason 帧', !!probe.finishReason, probe.finishReason);
  // ⚠ 首字节必须远小于总耗时：「算完再发」意味着用户整段时间只看到转圈。
  const ratio = probe.totalMs ? probe.firstByteMs / probe.totalMs : 1;
  check('⚠ 首字节远早于收尾（不是「算完才发」）', ratio < 0.6,
    `首字节 ${probe.firstByteMs}ms / 总 ${probe.totalMs}ms = ${(ratio * 100).toFixed(0)}%`);
  // ⚠ include_usage 的流尾 usage 帧：Harness 按它的 prompt_tokens 更新剩余上下文表盘。
  //   缺了它表盘永远是 0；出现在 finish 帧之前则不合规范（严格客户端会丢）。
  check('⚠ include_usage 时流尾回 usage 帧（表盘的分子，prompt_tokens 真实非零）',
    probe.usage && probe.usage.prompt_tokens > 0 && probe.usage.total_tokens > 0, JSON.stringify(probe.usage));
  check('⚠ usage 帧在 finish 帧之后到达（OpenAI 收尾顺序）', probe.usageAfterFinish === true);
}

/**
 * ⚠ 先问清兼容层现在是什么模式 —— 它决定「工具调用长的什么样」。
 *
 *   · passthrough：模型发出的 tool_calls **原样返回**给客户端，所以响应里有 tool_calls；
 *   · off（纯聊天）：模型声明里**没有任何工具**，永远发不出 tool_calls ——
 *     这是预期行为，第 3/4/5 组不适用。
 *
 * （`proxy` 模式随内置引擎一起退役了，这里不再有第三条分支。）
 */
let CHAT_OFF = false;
try {
  const health = await fetch(`${BASE}/health`).then((r) => r.json());
  CHAT_OFF = health?.tools?.mode === 'off';
} catch { /* 问不到就按带工具处理，让原断言照常跑 */ }

if (CHAT_OFF) {
  process.stdout.write('\n  · 第 3/4/5 组在 off（纯聊天）模式下不适用：模型声明里没有任何工具，'
    + '发起不了工具调用是预期行为。\n');
}

// ── 3. 工具调用（第一轮） ─────────────────────────────────────────
const TOOLS = [{
  type: 'function',
  function: {
    name: 'read',
    description: '读取一个文本文件并返回其全部内容',
    parameters: { type: 'object', properties: { file_path: { type: 'string', description: '要读取的文件路径' } }, required: ['file_path'] },
  },
}];

group('3. 工具调用');
skipMode = CHAT_OFF;
let toolCallId = null;
let toolArgs = null;
let toolCallName = null;
{
  const probe = await post({
    messages: [{ role: 'user', content: '请读取 work/probe.txt，然后告诉我里面的数字。你必须先调用工具把它读出来，不要直接回答。' }],
    tools: TOOLS,
    max_tokens: 1024,
  });
  check('产出了工具调用', probe.toolCalls > 0, `verdict=${verdict(probe)} 耗时 ${probe.totalMs}ms｜模型说 ${JSON.stringify(String(probe.text).slice(0, 200))}`);
  check('finish_reason 是 tool_calls', probe.finishReason === 'tool_calls', probe.finishReason);
  const call = probe.toolCallDetail?.[0];
  toolCallId = call?.id ?? null;
  toolArgs = call?.function?.arguments ?? null;
  toolCallName = call?.function?.name ?? null;
  // ⚠ 不校验工具**名字**：passthrough 下客户端给什么表就发什么名字，
  //   断言它等于把某一套工具表焊死在测试里。
  check('调用带了工具名', Boolean(call?.function?.name), String(call?.function?.name));
  check('参数里有路径字段', /(^|["{\s])(path|file_path)"\s*:/.test(String(toolArgs)) || /(path|file_path)/.test(String(toolArgs)), String(toolArgs));
  check('⚠ 思考段无残留 </think> 标记', !/<\/think>/i.test(String(probe.reasoning)), JSON.stringify(probe.reasoning));
}

// ── 4. 多轮闭环 + 不可猜内容回传 ──────────────────────────────────
group('4. 多轮闭环与工具结果回传');
skipMode = CHAT_OFF;
if (toolCallId) {
  // ⚠⚠ 用**不可猜**的随机魔数：用「echo hello → hello」这类可猜用例，
  //   模型靠猜也能通过，会得到假通过（这个坑踩过一次）。
  const magic = `MAGIC_${Math.random().toString(36).slice(2, 8).toUpperCase()}`;
  // ⚠ 清理用 unlinkSync 而非 rmSync：工作区对 rmSync 有删除保护，会在探针
  //   最后一步抛 SAFE_DELETE_BULK_CONFIRM_REQUIRED，把前面全部断言的结果一起吞掉。
  const file = path.join(ROOT, 'work', 'probe.txt');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `这是探针文件，里面的数字是 ${magic}。\n`);

  const probe = await post({
    messages: [
      { role: 'user', content: '请读取 work/probe.txt，然后告诉我里面的数字。你必须先调用工具把它读出来，不要直接回答。' },
      { role: 'assistant', content: null, tool_calls: [{ id: toolCallId, type: 'function', function: { name: toolCallName, arguments: toolArgs } }] },
      { role: 'tool', tool_call_id: toolCallId, content: `这是探针文件，里面的数字是 ${magic}。` },
    ],
    max_tokens: 300,
  });
  check('续写请求拿到非空正文', verdict(probe) === 'ok', `verdict=${verdict(probe)} 耗时 ${probe.totalMs}ms`);
  // ⚠ 这一条才是「工具结果真的回到模型视野里」的证明 ——
  //   答不出就说明协议层把整段历史静默丢弃了，而那不会报任何错。
  check('⚠⚠ 模型复述出不可猜的魔数（工具结果真的回流了）',
    String(probe.text).includes(magic), `期望含 ${magic}，实际 ${JSON.stringify(String(probe.text).slice(0, 120))}`);

  try { fs.unlinkSync(file); } catch { /* 清理失败不影响结论 */ }
  // 探针目录用完收掉：它只是测试夹具，不该在交付目录里留一个空壳。
  try { fs.rmdirSync(path.dirname(file)); } catch { /* 非空或已被别人用着，留着 */ }
} else {
  check('⚠ 跳过闭环测试（第一轮没产出工具调用）', false, '无 tool_call id');
}

// ── 5. 工具流式 ───────────────────────────────────────────────────
group('5. 工具调用流式');
skipMode = CHAT_OFF;
{
  // ⚠⚠ 这一组要测的是「**通道**能不能承载 tool_calls 帧」，不是「模型一定发起调用」。
  //   小模型在这件事上有真实的行为波动：同一句话连测三次，
  //   前两次都发起了调用（finish_reason=tool_calls），第三次直接开口作答（77 字符 + stop）。
  //   把两者塞进同一条断言，结果就是「模型不听话」被报成「通道坏了」——
  //   而通道好着呢（首字节 7ms / 总 3040ms，思考段实时外发，帧解析正常）。
  //
  // 正确拆法：模型发起调用 ⇒ **必须**断言帧在流里且 finish_reason=tool_calls；
  // 模型没发起 ⇒ 如实标注「本轮未受检」，并重试。绝不用「PASS」掩盖未检。
  let toolStream = null;
  let modelCalled = false;
  for (let attempt = 1; attempt <= 3 && !modelCalled; attempt += 1) {
    const probe = await post({
      messages: [{ role: 'user', content: '请读取 work/probe.txt，然后告诉我里面的数字。你必须先调用工具把它读出来，不要直接回答。' }],
      tools: TOOLS,
      max_tokens: 1024,
    }, { stream: true });
    const detail = `${streamFailureHint(probe)}｜第 ${attempt} 次`;
    if (probe.toolCalls > 0) {
      modelCalled = true;
      toolStream = probe;
      // 帧真的在流里 —— 踩过的坑是日志写着「工具调用 ×1 / 流式完成」而 SSE 里一帧都没有
      // （收流被一个 closed 标志挡住了）。所以这里只认流里的帧，不认日志。
      check('⚠⚠ SSE 流里有 tool_calls 帧', probe.toolCalls > 0, detail);
      check('finish_reason 是 tool_calls', probe.finishReason === 'tool_calls', `实际 ${probe.finishReason}`);
      const ratio = probe.totalMs ? probe.firstByteMs / probe.totalMs : 1;
      check('⚠ 思考段实时外发（首字节远早于收尾）', ratio < 0.8,
        `首字节 ${probe.firstByteMs}ms / 总 ${probe.totalMs}ms = ${(ratio * 100).toFixed(0)}%`);
    } else {
      check(`⚠ 第 ${attempt} 次模型未发起工具调用（模型行为波动，非通道故障）`, false, detail);
    }
  }
  if (!modelCalled) {
    process.stdout.write('  · 3 次都没发起调用：流式通道本组未受检，通道能力由第 2 组（流式正文）与第 3 组（非流式调用）间接覆盖\n');
  }
}

skipMode = false;

// ── 6. 错误路径 ───────────────────────────────────────────────────
group('6. 错误路径');
{
  const probe = await post({ messages: [] });
  check('空 messages 被拒', probe.status === 400, `status=${probe.status}`);
  const bad = await new Promise((resolve) => {
    const req = http.request(`${BASE}/v1/nope`, { method: 'POST' }, (res) => { res.resume(); resolve(res.statusCode); });
    req.end('{}');
  });
  check('未知端点返回 404', bad === 404, `status=${bad}`);
  const models = await new Promise((resolve) => {
    http.get(`${BASE}/v1/models`, (res) => { let raw = ''; res.on('data', (c) => { raw += c; }); res.on('end', () => resolve(JSON.parse(raw))); });
  });
  check('/v1/models 报出实测上下文', models?.data?.[0]?.context_window === health.model.contextSize,
    JSON.stringify(models?.data?.[0]?.context_window));
}

process.stdout.write(`\n${'─'.repeat(56)}\n`);
if (failures.length) {
  process.stdout.write(`端到端未通过：${passed} 项通过，${failures.length} 项失败\n\n`);
  for (const line of failures) process.stdout.write(`  ✗ ${line}\n`);
  process.exit(1);
}
process.stdout.write(`端到端全部通过：${passed} 项\n`);
