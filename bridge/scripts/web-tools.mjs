#!/usr/bin/env node
/**
 * 联网工具端到端：**付费那条路被切断，免费那条路留着**。
 *
 * 判据（这就是本脚本存在的全部理由）：
 *   发一张同时带 `web_search` 与 `web_fetch` 的工具表过去，看**模型拿到了什么**。
 *   · `web_search` 必须**不在**表里 —— 绑本地模型时它必然失败（凭据链缺口，见 README「联网」），
 *     而一旦别处补上了 key，它又会按「一个完整模型轮次」开始扣费；
 *   · `web_fetch` 必须**还在** —— 匿名 HTTP 抓取，零凭据零费用，是留下来那条能用的路。
 *
 * ⚠⚠ 这条断言必须**真跑**，不能只看配置：本层第一次把过滤写在了内置生成路径里，
 *   而 27B 走的是 external 的**原字节转发**，那条路径根本不经手 ⇒ 配置读出来是对的、
 *   `/health` 报得也对，可 `web_search` 照样出现在模型面前。
 *   判据只能是「模型实际拿到了什么」，配置与自报字段都不算数。
 *
 * ⚠ 它**只验桥接侧**，不等于「Harness 里 web_fetch 可用」：真正的抓取由 Harness 执行。
 *   那条边界不在本进程里，脚本管不到。
 *
 * 用法（需服务在跑，`e2e-stack.mjs` 会自动带上）：
 *   node scripts/e2e-stack.mjs bonsai2-27b web-tools
 */
import { loadAllProfiles } from '../src/config.mjs';
import { endpointsOf } from '../src/endpoints.mjs';

/** 探针表：两张都发过去，看本层会不会把该断的那张拿掉。 */
const TOOLS = [
  {
    type: 'function',
    function: {
      name: 'web_search',
      description: 'Search the web for a query.',
      parameters: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] },
    },
  },
  {
    type: 'function',
    function: {
      name: 'web_fetch',
      description: 'Fetch a URL and return its text.',
      parameters: { type: 'object', properties: { url: { type: 'string' } }, required: ['url'] },
    },
  },
];
const DENIED = 'web_search';
const KEPT = 'web_fetch';

let passed = 0;
const failures = [];
const check = (label, ok, detail) => {
  if (ok) { passed += 1; process.stdout.write(`  ok  ${label}${detail === undefined ? '' : ` — ${detail}`}\n`); return; }
  failures.push(label);
  process.stdout.write(`  FAIL ${label}${detail === undefined ? '' : ` — ${detail}`}\n`);
};

/**
 * ⚠ 配置里必须点名 `web_search`：否则下面那条「模型没拿到它」可能是因为探针没发对，
 *   而不是因为本层删掉了它 —— 那种绿是假绿。
 */
const { config } = loadAllProfiles([]);
const denyList = String(config.tools.deny ?? '').split(',').map((n) => n.trim());
const front = endpointsOf(config).find((entry) => entry.role === '前门');
const base = `http://${front.host}:${front.port}`;

const health = await fetch(`${base}/health`, { signal: AbortSignal.timeout(5000) })
  .then((res) => res.json()).catch(() => null);
if (health?.status !== 'ok') {
  process.stdout.write(`[FAIL] 服务未就绪（${base}/health 没回 ok）—— 先让服务跑起来。\n`);
  process.exit(1);
}
process.stdout.write(`\n挂到运行中的服务：${base}｜profile=${health.profile}｜模型 ${health.model?.id}\n`);
process.stdout.write(`工具模式 ${health.tools?.mode}｜本层删掉的工具 ${JSON.stringify(health.tools?.deny)}\n\n`);

/**
 * ⚠⚠ `max_tokens` **不能给小**。这是一个会思考的模型，而引擎把思考预算钳成
 *   `min(--default-thinking-budget, max_tokens − 64)`（实测日志里的 `thinking 448/448`，
 *   就是 `512 − 64`）—— 给 512 等于**只留 64 token 写正文**，模型想把话想完就必然
 *   `finish=length` 且零调用。那**不是「调用被吞了」**，判据会把人引向协议层去查一个不存在的问题。
 *   实测：512 三次里红一次（`finish=length`），2048 连跑两次全绿（`finish=tool_calls`）。
 *   2048 才是「真实客户端会给的量级」。
 */
const MAX_TOKENS = 2048;

const ask = (stream) => fetch(`${base}/v1/chat/completions`, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({
    model: health.model?.id,
    stream,
    max_tokens: MAX_TOKENS,
    messages: [
      { role: 'system', content: 'You are a coding agent. Use the provided tools when they are needed.' },
      { role: 'user', content: '请用搜索工具查一下「DeepSeek Harness」是什么，先发起调用，不要凭记忆回答。' },
    ],
    tools: TOOLS,
  }),
  signal: AbortSignal.timeout(180_000),
});

/**
 * 解析 SSE，把 tool_calls 增量拼成完整调用，并**分别数思考与正文的字符数**。
 * ⚠ 两个字符数是「红的时候能不能归因」的判据：`finish=length` + 零调用 + 思考占满
 *   = 预算太小（测试的问题）；思考为 0 才是真的疑似丢帧（协议的问题）。
 */
function fromSse(text) {
  const calls = new Map();
  let finish = null;
  let reasoning = 0;
  let content = 0;
  for (const line of text.split(/\r?\n/)) {
    if (!line.startsWith('data: ')) continue;
    const payload = line.slice(6).trim();
    if (payload === '[DONE]') break;
    let frame;
    try { frame = JSON.parse(payload); } catch { continue; }
    const choice = frame.choices?.[0];
    if (!choice) continue;
    if (choice.finish_reason) finish = choice.finish_reason;
    reasoning += (choice.delta?.reasoning_content ?? '').length;
    content += (choice.delta?.content ?? '').length;
    for (const delta of choice.delta?.tool_calls ?? []) {
      const slot = calls.get(delta.index ?? 0) ?? { name: '', args: '' };
      if (delta.function?.name) slot.name = delta.function.name;
      if (delta.function?.arguments) slot.args += delta.function.arguments;
      calls.set(delta.index ?? 0, slot);
    }
  }
  return { finish, calls: [...calls.values()], reasoning, content };
}

const names = (calls) => calls.map((call) => call.name ?? call.function?.name ?? '?');

// ── 0. 前置：这是「切断」而不是「探针自己没发」 ──────────────────────
process.stdout.write('0. 前置（判据的判据）\n');
check('配置里确实点名了 web_search', denyList.includes(DENIED), JSON.stringify(denyList));
check('⚠ /health 报的 deny 与配置一致（配置生效的判据）',
  Array.isArray(health.tools?.deny) && health.tools.deny.includes(DENIED), JSON.stringify(health.tools?.deny));
check('web_fetch 不在 deny 名单里', !denyList.includes(KEPT));

// ── 1. 非流式 ──────────────────────────────────────────────────────
process.stdout.write('\n1. 非流式：模型拿到的是哪张表\n');
{
  const res = await ask(false);
  const body = await res.json().catch(() => null);
  const calls = body?.choices?.[0]?.message?.tool_calls ?? [];
  check('HTTP 200', res.status === 200, `status=${res.status}`);
  check(`⚠⚠ 模型**没有**发起 ${DENIED}（付费那条路已断）`, !names(calls).includes(DENIED), names(calls).join(', ') || '(零调用)');
  check(`⚠ 若发起了调用，名字只能是 ${KEPT}（能用的那条路留着）`,
    calls.length === 0 || names(calls).every((name) => name === KEPT), names(calls).join(', ') || '(零调用)');
  const first = calls[0];
  if (first) {
    const raw = first.function?.arguments ?? '';
    let args = null;
    try { args = JSON.parse(raw); } catch { /* 下面单独断言 */ }
    check('参数是合法 JSON（不是半截）', args !== null, String(raw).slice(0, 80));
    check('参数字段与声明一致（query / url）',
      args !== null && ['query', 'url'].some((key) => typeof args[key] === 'string'), JSON.stringify(args));
  }
}

// ── 2. 流式（Harness 实际走的传输方式）──────────────────────────────
process.stdout.write('\n2. 流式（Harness 走的是这条）\n');
{
  const res = await ask(true);
  const { finish, calls, reasoning, content } = fromSse(await res.text());
  check('HTTP 200', res.status === 200, `status=${res.status}`);
  check(`⚠⚠ 流里也没有 ${DENIED}`, !names(calls).includes(DENIED), names(calls).join(', ') || '(零调用)');
  /**
   * ⚠ 判据要能**归因**：`finish != stop` 且零调用有两种完全不同的原因 ——
   *   「调用被吞了」（协议问题，要查转发）与「预算被思考吃光」（测试问题，要加 max_tokens）。
   *   把它们说成同一句话，就会把人送去查一个不存在的问题。
   */
  check(`⚠ finish_reason 不是 stop 却零调用（调用被吞了）`,
    !(finish && finish !== 'stop' && calls.length === 0),
    `finish=${String(finish)}｜思考 ${reasoning} 字 / 正文 ${content} 字`
    + (reasoning > 0 && content === 0 ? '（全是思考 ⇒ 预算不够，不是丢帧）' : ''));
  check('若有调用，流式与非流式给同一个结论',
    calls.length === 0 || names(calls).every((name) => name === KEPT), names(calls).join(', ') || '(零调用)');
}

process.stdout.write(`\n${'-'.repeat(56)}\n`);
if (failures.length) {
  process.stdout.write(`联网工具未通过：${passed} 项通过，${failures.length} 项失败\n\n`);
  for (const line of failures) process.stdout.write(`  x ${line}\n`);
  process.exit(1);
}
process.stdout.write(`联网工具全部通过：${passed} 项\n`);
