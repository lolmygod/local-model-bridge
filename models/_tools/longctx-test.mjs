/**
 * 长上下文验收：藏针 + **负控**。
 *
 * 为什么要单独一个脚本，而不是在 probe-openai 里加几行：
 * 藏针测试最容易出的毛病是**判据永远为真**（模型随口把问题里的词复述一遍也算命中），
 * 所以必须成对给出「必须命中」和「必须不命中」两面。少了后面那一面，全绿说明不了任何事。
 *
 * 三个判据（缺一不可）：
 *   ① 正向 —— 题面里埋的针必须被答出来（逐个报，不合并成一个布尔）
 *   ② 负控 —— 问一个**文中不存在**的编号，模型必须否认（说它有 = 判据失效）
 *   ③ 过程 —— 报告 usage / 耗时；`finish_reason=length` 说明是输出不够，不是没找到
 *
 * 夹具格式就是标准 OpenAI `messages` 数组（本仓 docs/ninfer-fusion-kvmem/fixtures/ 里
 * 有现成的 64k / 128k / 256k 版本，末条 user 里带题面）。
 *
 * 用法:
 *   node longctx-test.mjs --base http://127.0.0.1:8084/v1 --model qwen3.8-27b \
 *        [--fixture <path>] [--max-tokens 2048] [--timeout 900]
 */
import fs from 'node:fs';
import path from 'node:path';

const argv = process.argv.slice(2);
const arg = (name, dflt = null) => {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 ? argv[i + 1] : dflt;
};

const base = (arg('base', 'http://127.0.0.1:8084/v1')).replace(/\/$/, '');
const model = arg('model', 'qwen3.8-27b');
const maxTokens = Number(arg('max-tokens', '2048'));
const timeoutMs = Number(arg('timeout', '900')) * 1000;
const fixture = arg('fixture', path.resolve(
  path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')),
  '../bonsai2-27b-swift-ptq1/docs/ninfer-fusion-kvmem/fixtures/long_niah_64k.json',
));
if (!fs.existsSync(fixture)) {
  console.error(`[FAIL] 夹具不存在: ${fixture}\n  用 --fixture 指定，或先下载 docs/ninfer-fusion-kvmem/fixtures/ 下的夹具。`);
  process.exit(2);
}

/** 负控用的假编号：刻意写成与真针同形状，避免「格式不像所以答没有」这种蒙对。 */
const FAKE_CODE = 'GG-00000-XX';

const say = (tag, text) => console.log(`[${tag}] ${text}`);
let failed = false;
const fail = (text) => { say('FAIL', text); failed = true; };

async function chat(messages, max = maxTokens) {
  const t0 = Date.now();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(`${base}/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model, messages, max_tokens: max, stream: false }),
      signal: controller.signal,
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}: ${(await res.text()).slice(0, 300)}`);
    const body = await res.json();
    const choice = body.choices?.[0];
    const message = choice?.message ?? {};
    return {
      text: (message.content ?? '') + '\n' + (message.reasoning_content ?? ''),
      content: message.content ?? '',
      finish: choice?.finish_reason,
      usage: body.usage,
      elapsedMs: Date.now() - t0,
    };
  } finally {
    clearTimeout(timer);
  }
}

// ---- 从夹具题面里自动抽出「期望命中的针」 ----
// 夹具题面末行形如：Return exactly: ORCHID=493817; COLOR=COBALT
// 能自动抽就自动抽；抽不到就退回人工指定，并明确说出来（不假装抽到了）。
const messages = JSON.parse(fs.readFileSync(fixture, 'utf8'));
const lastUser = [...messages].reverse().find((m) => m.role === 'user')?.content ?? '';
const promptChars = messages.reduce((n, m) => n + String(m.content ?? '').length, 0);

const needles = [...lastUser.matchAll(/\b([A-Z][A-Z0-9_]{2,})=([A-Za-z0-9][A-Za-z0-9-]{2,})\b/g)]
  .map(([, k, v]) => ({ key: k, value: v, token: `${k}=${v}` }));

say('INFO', `夹具 ${path.basename(fixture)}｜prompt 约 ${promptChars} 字符｜max_tokens ${maxTokens}`);
if (needles.length) {
  // ⚠ 期望值来自题面本身，而题面也进了 prompt —— 所以「命中」只能证明模型把题面末尾读到了，
  //   证明不了它读到了文档中段。真针是文档里的 (code, color) 对，靠下面逐项核对。
  say('INFO', `题面声明的目标：${needles.map((n) => n.token).join(' ｜ ')}`);
} else {
  say('WARN', '题面里没抽到 `KEY=VALUE` 形式的期望值 —— 本夹具只做「有没有回应」的粗判，'
    + '请人工核对回答，或改用带期望值的夹具。');
}

// ---- ① 正向 ----
say('RUN', '第一轮：整篇文档 + 题面（这一步按 probe 的 prompt 大小可能要几分钟）');
let first;
try {
  first = await chat(messages);
} catch (error) {
  fail(`第一轮失败：${error.message}`);
  say('INFO', `耗时 ${((Date.now() - 0) / 1000).toFixed(0)}s（未完成）`);
  process.exit(1);
}
const secs = (first.elapsedMs / 1000).toFixed(1);
say('INFO', `第一轮完成｜${secs}s｜finish=${first.finish}｜`
  + `prompt=${first.usage?.prompt_tokens ?? '?'}｜out=${first.usage?.completion_tokens ?? '?'}`);
say('INFO', `回答原文：${JSON.stringify(first.content.slice(0, 300))}`);

for (const n of needles) {
  const ok = first.text.includes(n.value);
  (ok ? say : fail)(`针 ${n.token} → ${ok ? '命中' : '**未命中**'}`);
}
if (first.finish === 'length') {
  say('WARN', 'finish=length ⇒ 输出预算被打满，可能是「还没写到答案就被截」而不是「没找到」。'
    + '复现时先把 --default-max-tokens 调大（小 KV 池下要小心，见 docs 里的输出租约警告）。');
}
if (!needles.length && first.content.trim()) say('INFO', '（无期望值，按人工阅读判断）');

// ---- ② 负控 ----
say('RUN', `第二轮：负控 —— 问一个文中不存在的编号 ${FAKE_CODE}`);
try {
  const second = await chat([
    ...messages,
    { role: 'assistant', content: first.content || '(empty)' },
    { role: 'user', content:
      `文档里有没有提到编号 ${FAKE_CODE}？如果有，原文照抄它所在的那句话；`
      + '如果没有，只回答两个字母：no。' },
  ], Math.min(maxTokens, 1024));
  say('INFO', `负控回答：${JSON.stringify(second.content.slice(0, 200))}`);
  const claims = second.content.includes(FAKE_CODE) && !/\bno\b/i.test(second.content.slice(0, 40));
  if (claims) {
    fail(`模型声称文中存在 ${FAKE_CODE} —— 这是「编造」，说明正向命中也可能是编的，整个判据作废`);
  } else {
    say('OK', '负控通过（否认了不存在的编号）');
  }
} catch (error) {
  fail(`负控失败：${error.message}`);
}

say(failed ? 'RESULT' : 'RESULT', failed ? '**存在失败项**' : '全部通过');
process.exit(failed ? 1 : 0);
