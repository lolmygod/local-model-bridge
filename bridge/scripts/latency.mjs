/**
 * 延迟诊断：一次请求要等多久才吐出第一个字。
 *
 *   node scripts/latency.mjs        各跑 2 次
 *   node scripts/latency.mjs 5      各跑 5 次
 *
 * ⚠ 背景（本机实测，用户说「它好慢」时先跑这个）：
 *   同一份配置、同一台机器上，纯文本请求首帧 180–206ms，而带工具的请求 8–42 秒。
 *   差异不是模型的问题 —— 是 **prompt 体量**（清理前 system 10944 + 原生工具表 31167 字符）
 *   与 **GPU 被同机进程抢占**（Wallpaper Engine / Steam / Edge WebView 都在争）。
 *   现在 `tools.keep` 把工具表收窄到 10 个，这一项已经大幅缓解；剩下的是环境因素。
 *
 * ⚠ 测量口径：SSE 的**第一个字节**是服务端立刻发出的 role 帧（毫秒级），
 *   它只证明 HTTP 通了。真正有意义的是第一个**带内容**的帧 —— 那才是模型开始算的证据。
 */
import fs from 'node:fs';
import path from 'node:path';
import { ROOT } from '../src/config.mjs';
import { requireExternal } from './lib/profile-guard.mjs';

const BASE = process.env.BRIDGE_URL ?? 'http://127.0.0.1:8780';
// 延迟基线随引擎/档位变，换引擎要重新标定，不能拿旧基线比。
await requireExternal('scripts/latency.mjs', { base: BASE, what: '首帧延迟诊断（换引擎后需重新标定）' });
const ROUNDS = Number.parseInt(process.argv[2] ?? '2', 10);
const CUT_MS = 90000;

const toolsPath = path.join(ROOT, 'scripts', 'fixtures', 'tools.json');
const systemPath = path.join(ROOT, 'scripts', 'fixtures', 'system.txt');
const TOOLS = fs.existsSync(toolsPath) ? JSON.parse(fs.readFileSync(toolsPath, 'utf8')) : null;
const SYSTEM = fs.existsSync(systemPath) ? fs.readFileSync(systemPath, 'utf8') : '';

/** 发一次请求，返回「第一个带内容的帧」延迟与产出量。 */
function probe({ prompt, withTools }) {
  return new Promise((resolve) => {
    const controller = new AbortController();
    const startedAt = Date.now();
    let firstContentAt = null;
    let chars = 0;
    let calls = 0;
    let settled = false;
    const finish = (note) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({
        firstContent: firstContentAt === null ? null : firstContentAt - startedAt,
        chars, calls, total: Date.now() - startedAt, note,
      });
    };
    const timer = setTimeout(() => { controller.abort(); finish('超时'); }, CUT_MS);

    (async () => {
      try {
        const response = await fetch(`${BASE}/v1/chat/completions`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          signal: controller.signal,
          body: JSON.stringify({
            model: process.env.BRIDGE_MODEL ?? 'qwen4-35b-a3b',
            stream: true,
            messages: [
              ...(withTools && SYSTEM ? [{ role: 'system', content: SYSTEM }] : []),
              { role: 'user', content: prompt },
            ],
            ...(withTools && TOOLS ? { tools: TOOLS } : {}),
            max_tokens: 256,
          }),
        });
        if (!response.ok) { finish(`HTTP ${response.status}`); return; }
        let buffer = '';
        const decoder = new TextDecoder();
        for await (const chunk of response.body) {
          buffer += decoder.decode(chunk, { stream: true });
          const frames = buffer.split('\n\n');
          buffer = frames.pop();
          for (const frame of frames) {
            const line = frame.split('\n').find((part) => part.startsWith('data: '));
            if (!line) continue;
            const payload = line.slice(6).trim();
            if (payload === '[DONE]') { finish('完成'); return; }
            let parsed;
            try { parsed = JSON.parse(payload); } catch { continue; }
            const delta = parsed.choices?.[0]?.delta ?? {};
            if ((delta.content || delta.reasoning_content || (delta.tool_calls ?? []).length) && firstContentAt === null) {
              firstContentAt = Date.now();
            }
            if (delta.content) chars += delta.content.length;
            calls += (delta.tool_calls ?? []).length;
          }
        }
        finish('EOF');
      } catch (error) {
        finish(error?.name === 'AbortError' ? '超时' : String(error?.message ?? error).slice(0, 60));
      }
    })();
  });
}

const PLANS = [
  { label: '纯文本', prompt: '用一句话说明什么是递归', withTools: false },
  { label: '带工具', prompt: '建一个目录', withTools: true },
];

console.log(`目标 ${BASE}｜各跑 ${ROUNDS} 次｜夹具：工具 ${TOOLS?.length ?? 0} 个、system ${SYSTEM.length} 字符\n`);
for (const plan of PLANS) {
  for (let round = 1; round <= ROUNDS; round += 1) {
    const result = await probe(plan);
    const first = result.firstContent === null ? '未到达' : `${result.firstContent}ms`;
    console.log(`${plan.label} #${round}  首个内容帧 ${String(first).padStart(9)}`
      + `｜正文 ${String(result.chars).padStart(4)} 字｜调用 ${result.calls}｜总 ${String(result.total).padStart(6)}ms｜${result.note}`);
  }
}

console.log('\n读数提示：纯文本与带工具的**首帧延迟差**主要是 prompt prefill；');
console.log('两者都慢说明 GPU 被同机进程抢占（本机常见：Wallpaper Engine / Steam）。');
