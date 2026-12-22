#!/usr/bin/env node
/**
 * 端到端编排：起服务 → 等就绪 → 跑 smoke / longctx → **停干净并报显存**。
 *
 * ⚠ 为什么需要它（不是「多一个脚本」）：这些脚本都要求「服务在跑」，而
 *   「起服务 + 验证 + 停服务」写在一行 shell 里时，任何一步失败都会把服务留在后台占着显存 ——
 *   下一次验证于是以「显存不足」开始，而原因是上一次没收拾干净。
 *   在 agent 宿主里还有第二条：shell 一结束就回收整棵进程树，所以这三步**必须**在同一次调用里完成。
 *
 * ⚠ 收尾**按端点表收干净**（前门 + 引擎），不是只杀前门端口 —— 只杀前门会把
 *   ninfer-serve 这类独立引擎进程留在后台占着 6.7 GB 显存（2026-10-06 实测踩过）。
 *
 * 用法：
 *   node scripts/e2e-stack.mjs                    # 默认剖面：smoke
 *   node scripts/e2e-stack.mjs bonsai2-27b smoke         # 27B 协议层
 *   node scripts/e2e-stack.mjs bonsai2-27b longctx        # 27B 长上下文藏针
 *   node scripts/e2e-stack.mjs bonsai2-27b web-tools      # 27B 联网工具（工具透传）
 */
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { loadAllProfiles } from '../src/config.mjs';
import { isPortListening, waitPortFree, delay } from '../src/proc.mjs';
import { endpointsOf, endpointsOfProfiles, reapEndpoint } from '../src/endpoints.mjs';
import { stopUpstream } from '../src/upstream.mjs';
import { vram } from '../src/vram.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const NODE = process.execPath;
const profile = process.argv[2] ?? 'base';
const which = process.argv.slice(3).length ? process.argv.slice(3) : ['smoke'];
const { config, allProfiles } = loadAllProfiles(['--activeProfile', profile]);
const endpoints = endpointsOf(config);
const front = endpoints.find((entry) => entry.role === '前门');

const run = (args) => new Promise((resolve) => {
  const child = spawn(NODE, args, { cwd: ROOT, stdio: 'inherit', windowsHide: true });
  child.on('close', (code) => resolve(code ?? 1));
});

/**
 * 收干净：**按端点表逐个收，不能只收前门端口**。
 *
 * ⚠⚠ 踩过（2026-10-06）：这里原先只有 `killByPort(front.port)`。
 *   `serve.kill()` 在 Windows 上走 TerminateProcess —— `bin/serve.mjs` 里的
 *   SIGTERM/SIGINT 处理器**一个都不会运行**，于是它永远不会去 `engine.dispose()`。
 *   而外部引擎是本服务拉起来的**独立进程**（ninfer-serve.exe，实测占 6.7 GB 显存）。
 *   结果：退出码写着 0，前门没了，引擎却还在 —— 日志最后一行是
 *   「停服后显存 7671 MB」，下一次验证以「显存不足」开始。
 *   **这正是本脚本头部声称要防的那件事**，防漏了。
 *
 * ⚠ 顺带它也是「端点表」这张抽象存在的理由：前门与引擎本来就是两个端点，
 *   加一种引擎不该让人回来改这个清理块（见 src/endpoints.mjs）。
 */
async function reapAll() {
  for (const entry of endpoints) {
    await reapEndpoint(entry, { waitMs: 0, log: (line) => process.stdout.write(`  [收] ${entry.role}：${line}\n`) });
  }
  for (const entry of endpoints) await waitPortFree(entry.port, entry.host, 8000);
}

/**
 * 别的剖面留下的引擎**只报告、不代杀**：它可能是用户特意留着在跑的那个模型。
 * 但必须说出来 —— 沉默地留一个占 6.7 GB 的进程，就是在制造下一次「显存不足」。
 */
async function reportStrays() {
  const mine = new Set(endpoints.map((entry) => `${entry.host}:${entry.port}`));
  const strays = [];
  for (const entry of endpointsOfProfiles(allProfiles)) {
    if (mine.has(`${entry.host}:${entry.port}`)) continue;
    if (await isPortListening(entry.port, entry.host)) strays.push(`${entry.name}/${entry.role}:${entry.port}`);
  }
  if (strays.length) {
    process.stdout.write(`\n[注意] 还有别的剖面的端点在监听：${strays.join(' / ')}`
      + '（不是本次起的，没有代杀；要清掉请 bridge.cmd stop 或 switch）\n');
  }
  return strays;
}

const health = async () => {
  try {
    const res = await fetch(`http://${front.host}:${front.port}/health`, { signal: AbortSignal.timeout(2000) });
    return await res.json();
  } catch { return null; }
};

let serve = null;
const codes = {};
try {
  serve = spawn(NODE, [path.join(ROOT, 'bin', 'serve.mjs'), '--activeProfile', profile], {
    cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
  });
  serve.stdout.on('data', () => {});
  serve.stderr.on('data', () => {});

  const deadline = Date.now() + 240_000;
  let state = null;
  while (Date.now() < deadline) {
    await delay(1500);
    state = await health();
    if (state?.status === 'ok') break;
  }
  if (state?.status !== 'ok') {
    process.stdout.write(`[FAIL] 服务未就绪：${JSON.stringify(state)}\n`);
    process.exitCode = 1;
  } else {
    const m = state.model;
    process.stdout.write(`\n[OK] /health status=${state.status} profile=${state.profile} kind=${m.kind}`
      + ` ctx=${m.contextSize} layers=${m.gpuLayers}/${m.totalLayers} backend=${m.backend}`
      + ` vram=${state.vram?.usedMb}/${state.vram?.totalMb}\n`);
    // 额度跟着打出来：它是「输出为什么短」的答案，而这一行是每次端到端都会看的地方。
    // ⚠ 它一定是**估算**：池是引擎实测的，但前缀只能按客户端典型负载假设
    //   （启动这一刻日志里那条 `[kvmem-alloc]` 是引擎自己的预热请求，prefix≈42，
    //   照它算会虚高 34%）。真实额度由这一次请求的工具表决定。
    if (m.quota) {
      process.stdout.write(`     池 ${m.quota.cap}（声明 ${m.pool?.declared ?? '?'}）`
        + `｜输出额度 ≈ ${m.quota.output} token（前缀 ${m.quota.sink} + 检索 ${m.quota.retrieval}）`
        + (Number.isFinite(m.quota.thinkingBudget) ? `｜思考上限 ${m.quota.thinkingBudget}` : '')
        + '｜估算\n\n');
    }
    for (const name of which) codes[name] = await run([path.join(ROOT, 'scripts', `${name}.mjs`)]);
  }
} finally {
  try { serve?.kill(); } catch { /* 已退出 */ }
  try {
    await stopUpstream(config, (line) => process.stdout.write(`  [收] 引擎树：${line}\n`));
  } catch { /* 端点表继续兜底 */ }
  await reapAll();
  const strays = await reportStrays();
  process.stdout.write(`\n退出码 ${Object.entries(codes).map(([k, v]) => `${k}=${v}`).join(' ') || '-'}`
    + `｜停服后显存 ${(await vram())?.usedMb ?? '?'} MB\n`);
  // ⚠ 显存没回落就是「没停干净」，必须反映到退出码里 ——
  //   否则 CI / agent 侧只看退出码，会把一次漏掉引擎的运行当成通过。
  if (strays.length) process.exitCode = 1;
  if (Object.values(codes).some((code) => code !== 0)) process.exitCode = 1;
}
