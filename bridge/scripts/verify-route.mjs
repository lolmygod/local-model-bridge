#!/usr/bin/env node
/**
 * 路由实证：用 DeepSeek Harness **自带的那一份 pi-ai** 打本地网关。
 *
 * 为什么不是「读源码推断」而是「真跑一遍」：
 * 本地网关自己跑通只证明 HTTP 层没问题；能不能在 Harness 里用，取决于 pi-ai 的
 * openai-completions 实现认不认这条路由。而这层判断藏在 asar 里、版本会变。
 * 与其推断，不如把它抽出来当依赖直接调 —— 测的就是用户机器上实际生效的那份代码。
 *
 * A/B 对照，唯一变量是 profile 侧有没有 Authorization 头：
 *   A 无头 → 预期抛 `No API key for provider`（漏配时的症状）
 *   B 有头 → 预期拿到非空回答
 * 两条都符合预期才算这条路由真的接住了。
 *
 * ⚠⚠ 2026-10-03 修过一次假 PASS，值得记住：
 *   旧判定只看「B 组有没有抛错」，于是下面这组被判成了通过：
 *     B 带 Authorization 头 : 通过 | 25ms | 回答「」| 流块 {"error":1}
 *   **空回答 + 一个 error 流块，脚本照样说「这条路由在 Harness 里可用」。**
 *   后果很隐蔽：界面上真实的失败被假 PASS 掩盖，排查会被引到网关侧（网关其实是好的），
 *   而问题在上游。所以 B 组必须同时满足三条：无 error 流块、有非空正文、有结束事件。
 *
 * 用法:
 *   node scripts/verify-route.mjs [--asar <app.asar>] [--json] [--refresh]
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { loadConfig } from '../src/config.mjs';
import { requireExternal } from './lib/profile-guard.mjs';
import { routeFromConfig } from '../src/harness.mjs';
import { extractPackage } from './lib/asar.mjs';

/** pi-ai 的 openai-completions 协议在 import 期需要的包（实测得出的最小集）。 */
const PROBE_PACKAGES = ['@earendil-works/pi-ai', 'openai', 'partial-json', 'typebox'];

/** 没给 --asar 时按序尝试的位置。 */
const ASAR_CANDIDATES = [
  'E:/deepseek/resources/app.asar',
  'C:/Program Files/DeepSeek Harness/resources/app.asar',
  path.join(os.homedir(), 'AppData', 'Local', 'Programs', 'DeepSeek Harness', 'resources', 'app.asar'),
];

/** 正文最短长度。低于它就算「通了但没产出」，不能算通过。 */
const REQUIRED_TEXT_MIN = 1;

function resolveAsar(explicit) {
  const tried = [];
  for (const candidate of [explicit, process.env.DSH_ASAR, ...ASAR_CANDIDATES]) {
    if (!candidate) continue;
    tried.push(candidate);
    if (fs.existsSync(candidate)) return candidate;
  }
  throw new Error(`找不到 Harness 的 app.asar。试过:\n  ${tried.join('\n  ')}\n用 --asar <路径> 或 DSH_ASAR 指定。`);
}

/**
 * 抽包目录带上 asar 的大小与 mtime。
 * ⚠ 不带版本戳的话，Harness 一升级就会复用上次的旧包 —— 探针就会对着
 *   已经被替换掉的那份代码给结论，而且不会有任何提示。
 */
function probeDirFor(asarPath) {
  const stat = fs.statSync(asarPath);
  const stamp = `${stat.size}-${Math.round(stat.mtimeMs)}`;
  return path.join(os.tmpdir(), 'local-model-bridge-piai-probe', stamp);
}

function ensurePackages(asarPath, { refresh }) {
  const dir = probeDirFor(asarPath);
  const modules = path.join(dir, 'node_modules');
  if (refresh) fs.rmSync(dir, { recursive: true, force: true });
  if (fs.existsSync(modules)) return { dir, modules, extracted: false };
  for (const pkg of PROBE_PACKAGES) extractPackage(asarPath, pkg, path.join(modules, pkg));
  return { dir, modules, extracted: true };
}

async function loadPiAiApi(modules) {
  const entry = path.join(modules, '@earendil-works/pi-ai', 'dist', 'api', 'openai-completions.js');
  if (!fs.existsSync(entry)) throw new Error(`抽出的包里没有 ${entry}；Harness 版本可能已改结构`);
  return import(pathToFileURL(entry).href);
}

/**
 * 跑一次「pi-ai → 网关」的完整流式对话。
 * headers 为 null 时完全不带认证头，用来复现漏配症状。
 */
async function probeOnce({ api, route, headers, prompt, maxTokens }) {
  const model = {
    id: route.modelId,
    name: route.modelId,
    provider: route.routeId,
    baseUrl: route.baseUrl,
    contextWindow: route.contextWindow,
    maxTokens,
    reasoning: false,
    input: ['text'],
    /**
     * ⚠ cost 必须带上（零费率）：pi-ai 收到流里的 usage 帧时会走 calculateCost，
     *   它无条件读 `model.cost.tiers` —— 裸模型对象没有 cost 就抛 TypeError，
     *   流被折成 error 块（正文其实已经到了）。真实 Harness 不受此影响：
     *   它在 resolveEntry 里对目录外的模型统一补 `NO_COST`。探针必须同形状。
     */
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    ...(headers ? { headers } : {}),
  };
  const context = { messages: [{ role: 'user', content: [{ type: 'text', text: prompt }] }] };
  const started = Date.now();
  try {
    const stream = await api.streamSimple(model, context, { maxTokens, ...(headers ? { headers } : {}) });
    let text = '';
    const chunkTypes = new Map();
    /**
     * error 流块的原文要留下：网关在 SSE 里吐 `{"error":...}` 时，pi-ai 会把它当成
     * 一个普通 chunk 交给上层，**既不抛错也不产出文本** —— 只看 ok 就会漏掉。
     */
    const errors = [];
    let finished = false;
    for await (const chunk of stream) {
      chunkTypes.set(chunk.type, (chunkTypes.get(chunk.type) ?? 0) + 1);
      if (chunk.type === 'text') text += chunk.text ?? '';
      if (chunk.type === 'text_delta') text += chunk.delta ?? chunk.text ?? '';
      if (chunk.type === 'error') errors.push(String(chunk.error?.message ?? chunk.message ?? JSON.stringify(chunk)));
      if (chunk.type === 'finish' || chunk.type === 'done') finished = true;
    }
    return {
      ok: true,
      ms: Date.now() - started,
      text: text.trim(),
      finished,
      errors,
      chunkTypes: Object.fromEntries(chunkTypes),
    };
  } catch (error) {
    return { ok: false, ms: Date.now() - started, error: `${error.constructor.name}: ${String(error.message).split('\n')[0]}` };
  }
}

/** 判断一次探针是否「真的通了」——不只看有没有抛异常。 */
function verdictOf(probe) {
  if (!probe.ok) return 'failed';
  if ((probe.errors ?? []).length) return 'error_chunk';
  if (!probe.finished) return 'no_finish';
  if ((probe.text ?? '').trim().length < REQUIRED_TEXT_MIN) return 'empty_text';
  return 'ok';
}

async function main() {
  const argv = process.argv.slice(2);
  const flag = (name) => argv.includes(name);
  const value = (name) => {
    const at = argv.indexOf(name);
    return at >= 0 ? argv[at + 1] : undefined;
  };

  const { config } = loadConfig([]);
  /**
   * ⚠ 判据取**在跑的那个服务自报的剖面**，而不是配置文件写的 activeProfile ——
   *   面板切过模型或覆盖启动后，两者会不一致；对着配置文件的剖面装配路由，
   *   就会拿 27B 的模型名去请求 4B 的服务，被名册 409 拒掉，脚本看起来像坏了
   *   （与 profile-guard 的 identityOf 同一条教训：身份认进程，不认文件）。
   *   服务不在跑时沿用配置文件 —— 后面的探活报错会如实说明。
   */
  let activeProfile = config.activeProfile ?? 'base';
  try {
    const health = await fetch(`http://${config.server.host}:${config.server.port}/health`).then((r) => r.json());
    if (health?.profile) activeProfile = health.profile;
  } catch { /* 服务不在跑：沿用配置文件里的剖面 */ }
  const { config: activeConfig } = loadConfig(['--activeProfile', activeProfile]);
  // 路由实证靠 Harness 自带的 pi-ai 适配器；但下面读的是**在跑的那个引擎**自报的上下文，
  // 不同引擎/档位下那个字段的来源不同，结论不能直接照搬。
  // ⚠ base 一起给：判定取在跑的那个进程自报的身份，配置文件可能是另一个剖面。
  await requireExternal('scripts/verify-route.mjs', {
    config: activeConfig,
    base: `http://${activeConfig.server.host}:${activeConfig.server.port}`,
    what: '在跑引擎的实测上下文声明',
  });
  const asarPath = resolveAsar(value('--asar'));
  const { dir, modules, extracted } = ensurePackages(asarPath, { refresh: flag('--refresh') });
  const piAiVersion = JSON.parse(
    fs.readFileSync(path.join(modules, '@earendil-works', 'pi-ai', 'package.json'), 'utf8'),
  ).version;

  // contextWindow 用配置值即可 —— 本脚本验的是「路由通不通」，不是上下文对齐
  // （对齐由 start 流程读 /health 实测值后写入，这一层另由 smoke.mjs 的 /v1/models 断言覆盖）。
  const route = routeFromConfig(activeConfig);
  const prompt = '只回答两个字：就绪';
  const maxTokens = 64;

  const api = await loadPiAiApi(modules);
  const withoutAuth = await probeOnce({ api, route, headers: null, prompt, maxTokens });
  const withAuth = await probeOnce({ api, route, headers: { Authorization: `Bearer ${config.authToken}` }, prompt, maxTokens });

  const withoutAuthVerdict = verdictOf(withoutAuth);
  const withAuthVerdict = verdictOf(withAuth);
  const asExpected = withoutAuthVerdict === 'failed' && withAuthVerdict === 'ok';
  const verdict = asExpected
    ? 'PASS'
    : withoutAuthVerdict !== 'failed' ? 'INCONCLUSIVE' : 'FAIL';

  const result = {
    verdict,
    asarPath,
    piAiVersion,
    piAiSource: `${dir}${extracted ? ' （本次新抽出）' : ' （命中缓存）'}`,
    route,
    withoutAuthorizationHeader: { ...withoutAuth, verdict: withoutAuthVerdict },
    withAuthorizationHeader: { ...withAuth, verdict: withAuthVerdict },
  };

  if (flag('--json')) {
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  } else {
    const line = (p) => {
      if (!p.ok) return `拒绝 | ${p.ms}ms | ${p.error}`;
      const tail = p.errors?.length ? ` | ⚠ error 流块 ${p.errors.length} 个: ${p.errors[0].slice(0, 120)}` : '';
      return `通过 | ${p.ms}ms | 回答「${p.text}」| 流块 ${JSON.stringify(p.chunkTypes)}${tail}`;
    };
    // 三种坏法的症状完全不同，写清楚才能对症排查。
    const why = {
      error_chunk: '网关在流里吐了 error 帧，pi-ai 不抛错、只是没有内容',
      no_finish: '流结束了但没有结束事件 —— 网关的收流可能不完整',
      empty_text: 'HTTP 通了但没有正文 —— 多半是路由指向了错误的模型或参数不对',
      failed: '请求被拒绝或抛出异常',
    };
    process.stdout.write(
      `pi-ai ${piAiVersion}（取自 ${asarPath}）\n`
      + `路由 ${route.routeId} → ${route.baseUrl} / ${route.modelId}\n\n`
      + `A 不带 Authorization 头 : ${line(withoutAuth)}\n`
      + `B 带   Authorization 头 : ${line(withAuth)}\n\n`
      + (asExpected
        ? `结论: PASS —— 漏配的症状已复现，补上 header 即通；这条路由在 Harness 里可用（拿到 ${withAuth.text.length} 字正文）。\n`
        : withoutAuthVerdict !== 'failed'
          ? '结论: INCONCLUSIVE —— 不带认证头也被接受了，pi-ai 行为可能已变，请重核。\n'
          : `结论: FAIL —— 带认证头仍未通过（${why[withAuthVerdict] ?? withAuthVerdict}），检查网关是否在跑、baseURL 是否正确。\n`),
    );
  }
  process.exit(asExpected ? 0 : 1);
}

main().catch((error) => {
  process.stderr.write(`\n失败: ${error.message}\n`);
  process.exit(1);
});
