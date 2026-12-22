/**
 * 过程可见性验证：思考段与正文到底有没有在**流**。
 *
 *   node scripts/stream-probe.mjs ["<自定义提示词>"]
 *
 * 判据不是「有没有输出」，而是**时序**：
 *   · 第一帧（role）应该是毫秒级 —— 证明头先落了；
 *   · reasoning / content 帧应该在**生成过程中**陆续到达，而不是最后一次性涌出；
 *   · 带工具的任务（proxy 下内部要跑好几轮）应该在每一轮都有帧，全程不出现长空档。
 *
 * ⚠ 用户说「看不到思维链条 / 感觉它卡死了」时先跑这个 —— 它能一眼区分
 *   「真的卡住了」和「在跑但什么都没往外说」，而后者是本项目真踩过的那一种
 *   （proxy 模式下曾把正文与思考都关掉不流，用户看到的是几十秒的空白）。
 */
import fs from 'node:fs';
import path from 'node:path';
import { ROOT } from '../src/config.mjs';
import { requireExternal } from './lib/profile-guard.mjs';

const BASE = process.env.BRIDGE_URL ?? 'http://127.0.0.1:8780';
await requireExternal('scripts/stream-probe.mjs', { base: BASE, what: '思考段与正文的流式时序' });
const TOOLS = JSON.parse(fs.readFileSync(path.join(ROOT, 'scripts', 'fixtures', 'tools.json'), 'utf8'));
const SYSTEM = fs.readFileSync(path.join(ROOT, 'scripts', 'fixtures', 'system.txt'), 'utf8');

// ⚠ 路径从 ROOT 拼，不写死 —— 项目挪走之后写死的绝对路径会让默认用例打到一个
//   不存在的盘符上，症状是「模型说建好了、但你在项目里怎么都找不到」。
const prompt = process.argv[2]
  ?? `在 ${path.join(ROOT, '.e2e', 'work')} 建一个目录，往里写一个 hello.txt，内容是 hello，然后列出目录内容。`;
const started = Date.now();
const events = [];
let text = '';
let reasoning = '';
let toolFrames = 0;

const response = await fetch(`${BASE}/v1/chat/completions`, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({
    model: process.env.BRIDGE_MODEL ?? 'qwen4-35b-a3b',
    stream: true,
    messages: [{ role: 'system', content: SYSTEM }, { role: 'user', content: prompt }],
    tools: TOOLS,
    max_tokens: 4096,
  }),
});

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
    if (payload === '[DONE]') { events.push({ at: Date.now() - started, kind: 'DONE' }); continue; }
    let parsed;
    try { parsed = JSON.parse(payload); } catch { continue; }
    const choice = parsed.choices?.[0];
    if (!choice) continue;
    const delta = choice.delta ?? {};
    if (delta.role) events.push({ at: Date.now() - started, kind: 'role' });
    if (delta.reasoning_content) {
      reasoning += delta.reasoning_content;
      events.push({ at: Date.now() - started, kind: 'reasoning', size: delta.reasoning_content.length });
    }
    if (delta.content) {
      text += delta.content;
      events.push({ at: Date.now() - started, kind: 'content', size: delta.content.length });
    }
    if (delta.tool_calls) { toolFrames += 1; events.push({ at: Date.now() - started, kind: 'tool_calls' }); }
    if (choice.finish_reason) events.push({ at: Date.now() - started, kind: `finish:${choice.finish_reason}` });
  }
}

const kindCount = events.reduce((map, event) => map.set(event.kind, (map.get(event.kind) ?? 0) + 1), new Map());
console.log(`总耗时 ${Date.now() - started}ms｜帧 ${events.length} 个`);
console.log('帧类型分布:', JSON.stringify(Object.fromEntries(kindCount)));
console.log();
console.log('时间轴（前 30 个事件）:');
for (const event of events.slice(0, 30)) {
  console.log(`  ${String(event.at).padStart(6)}ms  ${event.kind}${event.size ? ` +${event.size}` : ''}`);
}
if (events.length > 30) console.log(`  … 还有 ${events.length - 30} 个`);

console.log();
console.log(`思考段 ${reasoning.length} 字符｜正文 ${text.length} 字符｜tool_calls 帧 ${toolFrames}`);
// 轮次之间会插一个空行 —— 数一下就近似知道跑了几轮（这正是用户能看到的「推进感」）。
const rounds = (reasoning.match(/\n\n/g) ?? []).length + 1;
console.log(`思考流里的轮次分隔 ${rounds - 1} 个 ⇒ 大约 ${rounds} 轮`);
console.log(`思考里是否残留 think 标记: ${/<\/?think>/i.test(reasoning) ? '⚠ 有' : '✓ 无'}`);
/**
 * 空档阈值。
 * ⚠ 不要设得太小：**工具执行期间本来就是静默的**（文件操作几毫秒，Godot 导出实测 6.4 秒），
 *   而模型在工具前后说的话已经把意图交代清楚了。3 秒会把正常执行报成异常。
 *   真正要抓的是「连思考都不吐」那种死等 —— 那是几十秒级的。
 */
const GAP_MS = 8000;
const blanks = [];
for (let i = 1; i < events.length; i += 1) {
  const gap = events[i].at - events[i - 1].at;
  if (gap > GAP_MS) blanks.push(`${events[i - 1].at}→${events[i].at}（${gap}ms，${events[i - 1].kind}→${events[i].kind}）`);
}
console.log(blanks.length
  ? `⚠ 超过 ${GAP_MS / 1000} 秒的空档 ${blanks.length} 处（留意是不是工具在跑，而不是卡住）:\n  ${blanks.join('\n  ')}`
  : `✓ 全程没有超过 ${GAP_MS / 1000} 秒的空档`);
console.log();
console.log(`思考预览: ${JSON.stringify(reasoning.slice(0, 200))}`);
console.log(`正文预览: ${JSON.stringify(text.slice(0, 200))}`);

// 收干净：默认用例会让模型在 `.e2e/work` 里真的建目录写文件。那是探针的副作用，
// 不是交付物 —— 留着它，下一次「整体性清理」又要再清一遍。
fs.rmSync(path.join(ROOT, '.e2e'), { recursive: true, force: true });
