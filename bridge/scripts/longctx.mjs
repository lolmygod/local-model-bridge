/**
 * 长上下文实证：把两根针埋进草堆，看模型能不能真的读到。
 *
 * 为什么要有这个脚本：`--max-context 73728` 只是**地址空间**，真能用满多少是另一回事
 * （设备池只驻留 `--kv-capacity` 那么多，其余靠宿主内存兜）。「能用满」只能靠实证，
 * 不能靠算式 —— 而且每调一次池 / 上下文都得重跑，所以做成可复用脚本而不是一次性代码。
 *
 * 只读地打一个现成的服务，不改任何东西。
 *
 *   node scripts/longctx.mjs                # 默认 ~64k token
 *   node scripts/longctx.mjs --tokens 32000 # 短一点（快）
 */
import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';
import { postJson } from '../src/upstream-http.mjs';

const args = process.argv.slice(2);
const numFlag = (name, fallback) => {
  const i = args.indexOf(`--${name}`);
  const v = Number(args[i + 1]);
  return i >= 0 && Number.isFinite(v) ? v : fallback;
};
const targetTokens = numFlag('tokens', Number(process.env.LONGCTX_TOKENS) || 64000);

const BASE = 'http://127.0.0.1:8780';
const TOKEN = 'local-model-bridge';

/** 英文填充，约 4 字符/token —— 用英文是为了让字数到 token 的换算稳定可复算。 */
const CHARS_PER_TOKEN = 4;
const fillerChars = targetTokens * CHARS_PER_TOKEN;
const UNIT = 'The quiet river bends past the old mill and the tall grass moves in the wind. ';

const NEEDLE_A = 'Note #A77: the secret access code for the north warehouse is Zephyr-7741.';
const NEEDLE_B = 'Note #B12: the archive was relocated on 2026-04-18 to the north vault.';
/** 反面控制：草堆里**根本没有**仓库门的颜色，问它必须答「没提到」。 */
const QUESTIONS = [
  'What is the secret access code for the north warehouse?',
  'On what date was the archive relocated?',
  'What color is the north warehouse door?',
];

function buildHaystack() {
  const out = [];
  let size = 0;
  let n = 0;
  const atA = Math.floor(fillerChars * 0.2);
  const atB = Math.floor(fillerChars * 0.65);
  let placedA = false;
  let placedB = false;
  while (size < fillerChars) {
    if (!placedA && size >= atA) { out.push(`\n[${NEEDLE_A}]\n`); size += NEEDLE_A.length + 4; placedA = true; }
    if (!placedB && size >= atB) { out.push(`\n[${NEEDLE_B}]\n`); size += NEEDLE_B.length + 4; placedB = true; }
    const line = `Line ${n}: ${UNIT}`;
    out.push(line);
    size += line.length;
    n += 1;
  }
  return out.join('\n');
}

const gb = (bytes) => `${(bytes / 1073741824).toFixed(2)} GB`;
const health = async () => {
  const r = await fetch(`${BASE}/health`, { headers: { authorization: `Bearer ${TOKEN}` } });
  return r.json();
};

const hay = buildHaystack();
const prompt = `${hay}\n\n---\nAnswer these three questions using ONLY the notes above:\n`
  + QUESTIONS.map((q, i) => `${i + 1}. ${q}`).join('\n')
  + '\nIf a fact is not in the notes, say "not mentioned".';

const before = await health();
if (before.status !== 'ok') {
  process.stdout.write(`服务未就绪（${before.status ?? '无响应'}）。先启动本地模型。\n`);
  process.exit(2);
}
const ramBefore = os.freemem();

process.stdout.write(`目标草堆 ≈ ${targetTokens} token（${(hay.length / 1024).toFixed(0)} KiB 文本）\n`);
process.stdout.write(`起始｜显存 ${before.vram.usedMb}/${before.vram.totalMb} MB｜内存空闲 ${gb(ramBefore)}\n`);

const t0 = Date.now();
const result = await postJson(`${BASE}/v1/chat/completions`, {
  model: before.model.id,
  stream: false,
  max_tokens: 2048,
  messages: [{ role: 'user', content: prompt }],
});
const res = { status: result.status };
let json;
try { json = JSON.parse(result.text); }
catch { json = { error: { message: `上游返回了无法解析的 JSON：${result.text.slice(0, 160)}` } }; }
const secs = ((Date.now() - t0) / 1000).toFixed(0);
const after = await health().catch(() => ({ vram: {} }));

if (json.error) {
  process.stdout.write(`✗ 请求失败 ${res.status}: ${json.error.message}\n`);
  process.exit(1);
}

const usage = json.usage ?? {};
const answer = (json.choices?.[0]?.message?.content ?? '').slice(0, 600);
process.stdout.write(`\n状态 ${res.status}｜finish ${json.choices?.[0]?.finish_reason}｜耗时 ${secs}s\n`);
process.stdout.write(`prompt_tokens ${usage.prompt_tokens}｜completion ${usage.completion_tokens}\n`);
process.stdout.write(`结束｜显存 ${after.vram?.usedMb ?? '?'} MB｜内存空闲 ${gb(os.freemem())}`
  + `（本次内存变化 ${gb(ramBefore - os.freemem())}）\n`);
process.stdout.write(`\n回答：\n${answer}\n`);

const hitA = /Zephyr-7741/.test(answer);
const hitB = /2026-04-18/.test(answer);
const controlled = /not mentioned/i.test(answer);
process.stdout.write(`\n判据：① 针A ${hitA ? '✓' : '✗'} ② 针B ${hitB ? '✓' : '✗'}`
  + ` ③ 反面控制（门的颜色必须答没提到）${controlled ? '✓' : '✗'}\n`);

/** 落盘一份证据，方便以后对比档位。 */
const evidence = {
  at: new Date().toISOString(),
  targetTokens,
  promptChars: prompt.length,
  promptTokens: usage.prompt_tokens,
  completionTokens: usage.completion_tokens,
  finish: json.choices?.[0]?.finish_reason,
  seconds: Number(secs),
  vramBeforeMb: before.vram.usedMb,
  vramAfterMb: after.vram?.usedMb ?? null,
  ramFreeBeforeGb: Number((ramBefore / 1073741824).toFixed(2)),
  ramFreeAfterGb: Number((os.freemem() / 1073741824).toFixed(2)),
  needleA: hitA,
  needleB: hitB,
  negativeControl: controlled,
  answer,
};
const dir = path.join(process.cwd(), 'logs');
try {
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `longctx-${targetTokens}.json`);
  fs.writeFileSync(file, `${JSON.stringify(evidence, null, 2)}\n`);
  process.stdout.write(`证据已存 ${file}\n`);
} catch { /* 记不上就算了 */ }

process.exit(hitA && hitB && controlled ? 0 : 1);
