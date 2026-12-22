#!/usr/bin/env node
/**
 * 纯逻辑自检：**不加载模型、不占显存**，只测「判据」本身。
 *
 * 为什么存在：这台机器上一次只能跑一个模型，任何需要真模型的自检都得停服务、等加载、
 * 再恢复 —— 于是没人愿意在改一行代码后跑它。而真正会悄悄错掉的东西（额度算式、
 * 配置校验、工具表收窄、路由判定）全是纯函数，本来就不需要模型。
 *
 * 三条纪律：
 *   · 期望值尽量**抄现场**（引擎自打的日志行、实测读数），不按公式再算一遍 —— 那样两边会一起错；
 *   · 每条断言都要能说清「错了会怎样」，说不清的就别写；
 *   · 静态结构也算一条：模块不可达 / 引用了已删文件 / src 里直接 console.log，都算失败。
 */
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import http from 'node:http';
import { fileURLToPath } from 'node:url';

import { loadConfig, loadAllProfiles, validate, ROOT } from '../src/config.mjs';
import {
  planOutput, clampThinkingBudget, thinkingSinkTokens,
  hostKvMibForContext, hostKvMibPerToken, kvLayoutRatio,
  OUTPUT_SINK_TOKENS, ANSWER_FLOOR_TOKENS,
  THINKING_DEMAND_FLOOR_TOKENS, THINKING_FLOOR_WITH_MARGIN, POOL_MEMORY_TTL_MS,
} from '../src/quota.mjs';
import { parseEnginePool, maxOutputIn, lastEngineMaxOutput, engineLogSince, engineLogSize } from '../src/engine-log.mjs';
import { applyToolPolicy, splitToolNames } from '../src/tools.mjs';
import {
  estimateTextTokens, estimatePromptTokens, groupMessages, trimToBudget, planAdmission,
  outputTokensForTime, ROUND_TIME_BUDGET_MS, PREFILL_TPS, DECODE_TPS,
} from '../src/admission.mjs';
import {
  segmentBudgets, continuationMessages, mergeUsage, createLineScanner, payloadOf, finishOf,
  thinkingForSegment, goalCharsOf, continueForGoal,
} from '../src/continuation.mjs';
import { rosterOf, resolveRequestedModel } from '../src/roster.mjs';
import {
  fillModelId, clampOutputBudget, proxyChat, withOutputBudget, requestedOutputOf,
  bridgeNoteFrame, injectNotesIntoJson, requestStats,
} from '../src/proxy.mjs';
import { createServer } from '../src/http.mjs';
import { assertEngine } from '../src/engine.mjs';
import { errorBody, modelCard } from '../src/openai.mjs';
import { sendJson, readJson } from '../src/httpx.mjs';
import { endpointsOf, upstreamBaseUrl } from '../src/endpoints.mjs';
import { routeFromConfig, routesFromProfiles, createHarnessLink } from '../src/harness.mjs';
import { createWorkbuddyLink } from '../src/workbuddy.mjs';
import { writeRun, readRun, clearRun, markStopping, clearStopping, isStopping } from '../src/status.mjs';
import { parsePidsOnPort, isPortListening, delay } from '../src/proc.mjs';
import { createLogger } from '../src/log.mjs';
import { readPoolMemory, rememberPool } from '../src/kv-memory.mjs';
import { createReporter } from './lib/assert.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const { check, group, finish } = createReporter({ title: '纯逻辑自检' });
const CONFIG_FILE = path.join(ROOT, 'bridge.config.json');
const base = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8'));
const clone = (value) => JSON.parse(JSON.stringify(value));

const tmpFiles = [];
function loadFrom(mutate) {
  const raw = clone(base);
  mutate?.(raw);
  const file = path.join(os.tmpdir(), `bridge-selftest-${Math.random().toString(36).slice(2)}.json`);
  fs.writeFileSync(file, JSON.stringify(raw, null, 2));
  tmpFiles.push(file);
  return loadConfig(['--config', file]);
}
/** 直接在「已合并」的配置上跑校验，用来证明每条守门真有牙。 */
function problemsOf(mutate, profile = 'qwen4-35b-a3b') {
  const raw = clone(base);
  const picked = raw.profiles[profile];
  if (!picked) throw new Error(`problemsOf: 剖面 ${profile} 不存在`);
  mutate?.(raw);
  const merged = { ...raw, ...raw.profiles[profile] };
  delete merged.profiles;
  return validate(JSON.parse(JSON.stringify(merged)));
}

// ── 1. 配置与剖面 ──────────────────────────────────────────────────────────
group('1. 配置与剖面');

const live = loadConfig(['--config', CONFIG_FILE]);
check('默认剖面可用', live.profileNames.includes(live.config.activeProfile),
  live.config.activeProfile);
check('剖面名单只剩一条（2026-12-12 起单引擎 Basalt）',
  live.profileNames.length === 1 && live.profileNames.includes('qwen4-35b-a3b'),
  live.profileNames.join(' / '));
check('配置里所有路径都指向真实文件', validate(live.config).length === 0, validate(live.config).join('; '));
check('引擎 argv 含 {model} 占位', live.config.model.serve.argv.some((entry) => entry.includes('{model}')));
/**
 * Basalt 的 argv 契约：`--max-context` 与 `--alias`（后者就是它 `/v1/models` 里报的那个 id）。
 * ⚠ 名字必须与 `validate.mjs` 的别名表是同一批 —— 换引擎时漏一组，那一组的守门就**静默失效**。
 */
const argvOf = (cfg) => cfg.model.serve.argv;
const valueAfter = (argv, flag) => argv[argv.indexOf(flag) + 1];
check('Basalt 剖面：--max-context 与 model.context 同值',
  valueAfter(argvOf(live.config), '--max-context') === String(live.config.model.context),
  `${valueAfter(argvOf(live.config), '--max-context')} vs ${live.config.model.context}`);
check('Basalt 剖面：--alias 与 model.id 同值',
  valueAfter(argvOf(live.config), '--alias') === live.config.model.id,
  valueAfter(argvOf(live.config), '--alias'));
/**
 * ⚠ Basalt 的 `/health` 里**没有 pool**（它有 expert cache，没有「设备池」这个概念），
 *   所以剖面不能写 `--kv-capacity`：写了就等于让桥按一个永远不会出现的读数算额度。
 */
check('Basalt 剖面不自称有设备池（argv 无 --kv-capacity）',
  !argvOf(live.config).includes('--kv-capacity'));
const all = loadAllProfiles(['--config', CONFIG_FILE]).allProfiles;
check('全部剖面都能解析并通过校验', all.length === 1 && all.every((entry) => validate(entry.config).length === 0));
check('识图：Qwen4 包内含视觉塔，剖面声明支持图片', live.config.workbuddy?.images === true);

check('命令行覆盖生效', loadConfig(['--config', CONFIG_FILE, '--server.port', '8799']).config.server.port === 8799);

let unknownProfile = null;
try { loadConfig(['--config', CONFIG_FILE, '--activeProfile', 'nope']); } catch (error) { unknownProfile = error.message; }
check('未知剖面报错并列出可用值',
  Boolean(unknownProfile) && unknownProfile.includes('qwen4-35b-a3b'), unknownProfile?.split('\n')[1]);

check('未知名配置项被拒', problemsOf((raw) => { raw.server.portt = 1; })
  .some((problem) => problem.includes('server.portt')));
check('已退役字段被拒（model.gpu）', problemsOf((raw) => { raw.profiles['qwen4-35b-a3b'].model.gpu = 'cuda'; })
  .some((problem) => problem.includes('model.gpu')));
check('kind=embedded 被拒', problemsOf((raw) => { raw.profiles['qwen4-35b-a3b'].model.kind = 'embedded'; })
  .some((problem) => problem.includes('model.kind')));
check('缺必填字段被拒', problemsOf((raw) => { delete raw.server.host; })
  .some((problem) => problem.includes('server.host 缺失')));
check('端口冲突被拒', problemsOf((raw) => { raw.control.port = raw.server.port; })
  .some((problem) => problem.includes('不能与 server.port 相同')));

/** 改 argv 里已有的 flag 值。 */
const withArgv = (mutate) => problemsOf((raw) => {
  const argv = raw.profiles['qwen4-35b-a3b'].model.serve.argv;
  argv[argv.indexOf(mutate.flag) + 1] = mutate.value;
});
/**
 * 把一对 `--flag 值` 强制塞进 argv。
 * ⚠ 现在这份 Basalt 配方**不写** `--default-max-tokens` / `--default-thinking-budget` / `--host-kv-mib`，
 *   但 `validate.mjs` 里这三条守门必须仍然有牙 —— 它们靠合成 argv 测，不靠生产配方里恰好有那几个 flag。
 */
const withInjected = (pairs, extra) => problemsOf((raw) => {
  const argv = raw.profiles['qwen4-35b-a3b'].model.serve.argv;
  for (const [flag, value] of pairs) {
    const at = argv.indexOf(flag);
    if (at >= 0) argv[at + 1] = value; else argv.push(flag, value);
  }
  extra?.(raw);
});
check('max-context 与 model.context 不一致被拒',
  // ⚠ 错误值必须由**当前配置**推出来：写死一个数（原先是 65536）在上下文调到 65536 之后
  //   就变成「改成一个正确的值」，这条断言会以「守门失效」的假象失败。
  withArgv({ flag: '--max-context', value: String(live.config.model.context * 2) })
    .some((problem) => problem.includes('不一致')));
check('alias 与 model.id 不一致被拒',
  withArgv({ flag: '--alias', value: 'other' }).some((problem) => problem.includes('模型名')));
check('default-max-tokens 小于 sampling.maxTokens 被拒',
  withInjected([['--default-max-tokens', '1024']])
    .some((problem) => problem.includes('--default-max-tokens')));
/**
 * ⚠ 语义在分段续写上线后变了：sampling.maxTokens 现在是**客户端能要的总量**，
 *   由分段续写分摊；每一段内部由 thinkingForSegment 保证留出正文。
 *   ⇒ 只有**没开分段**时，「思考 + 保底 > maxTokens」才是配置错误。
 */
// ⚠ 同样不能写死 44000：额度上调后它会变成「合法值」，让守门看起来失效。
const overBudget = String(live.config.sampling.maxTokens + 1000);
check('没开分段时，思考预算吃光输出仍被拒',
  withInjected([['--default-thinking-budget', overBudget]], (raw) => {
    raw.profiles['qwen4-35b-a3b'].sampling.segmentTokens = 0;
  }).some((problem) => problem.includes('正文保底')));
check('开了分段后，同一件事不再算错（总量可以超过思考+保底）',
  !withInjected([['--default-thinking-budget', overBudget]])
    .some((problem) => problem.includes('正文保底')));
check('segmentTokens 小于 2048 被拒（引擎的 thinking_budget 下限是 1024）',
  problemsOf((raw) => { raw.profiles['qwen4-35b-a3b'].sampling.segmentTokens = 1024; })
    .some((problem) => problem.includes('segmentTokens')));
check('宿主池装不下满档上下文被拒',
  withInjected([['--host-kv-mib', '1024']])
    .some((problem) => problem.includes('host-kv-mib')));

// ── 2. 额度 ────────────────────────────────────────────────────────────────
group('2. 额度（池 → 输出）');

const edge = planOutput({ residentTokens: 65536, contextTokens: 131072 });
check('额度三项自洽', edge.feasible && edge.output === edge.cap - edge.sink - edge.retrieval,
  JSON.stringify(edge));
check('池按 64 取整', edge.cap % 64 === 0);
check('小池判不可行（前缀 + 地板都装不下）',
  planOutput({ residentTokens: 4096, contextTokens: 131072 })?.feasible === false);
check('池越大额度不减', planOutput({ residentTokens: 65536, contextTokens: 8192 }).output
  >= planOutput({ residentTokens: 16384, contextTokens: 8192 }).output);
check('sink 取块对齐', planOutput({ residentTokens: 65536, contextTokens: 8192 }).sink % 64 === 0);
check('入参非法返回 null', planOutput({ residentTokens: Number.NaN, contextTokens: 1024 }) === null);

// 引擎自打的两行（现场抄，不按公式算）
const newLog = 'loading weights | 5.94 GiB\ncapacity | KV 4,352 tokens, rk4v4-e8, auto | pages 68/270 | runtime 329.8 MiB\n';
const oldLog = '[kv-capacity-trace] explicit=65536 resolved_tokens=52224\n';
check('解析 0.11.0 的池（带千分位）', parseEnginePool(newLog)?.resident === 4352,
  String(parseEnginePool(newLog)?.resident));
check('解析旧件的池（兼容）', parseEnginePool(oldLog)?.resident === 52224);
check('没有池行时返回 null', parseEnginePool('loading weights | 5.94 GiB\n') === null);
check('前缀：无实测时用高估常数', thinkingSinkTokens(null) === OUTPUT_SINK_TOKENS);
check('前缀：有实测时加边际', thinkingSinkTokens(4504) > 4504);

check('思考上限：装得下就不动',
  clampThinkingBudget({ desired: 4096, outputTokens: 20000 }).tokens === 4096);
check('思考上限：装不下就压到「输出 − 正文保底」',
  clampThinkingBudget({ desired: 20000, outputTokens: 12288 }).tokens === 12288 - ANSWER_FLOOR_TOKENS);
check('思考上限：池太小标 pool-too-small',
  clampThinkingBudget({ desired: 20000, outputTokens: 8192 }).reason === 'pool-too-small');
check('思考上限：池比地板还小则不动 argv',
  clampThinkingBudget({ desired: 4096, outputTokens: 4096 }).tokens === 0);
check('思考上限按 max_tokens 算，不再被「估算额度」二次砍',
  clampThinkingBudget({ desired: 12288, outputTokens: 20480 }).tokens === 12288);
check('顶格余量常数 = 顶格点 × 4/3', THINKING_FLOOR_WITH_MARGIN === Math.ceil((THINKING_DEMAND_FLOOR_TOKENS * 4) / 3));

check('宿主账：rk4v4-e8 比 rk8v4 便宜', hostKvMibPerToken('rk4v4-e8') < hostKvMibPerToken('rk8v4'));
check('宿主账：认不出的格式按最贵的算', kvLayoutRatio('mystery', 'rk8v4') === 1);
check('宿主账：131072 @ rk4v4-e8 ≈ 2858 MiB（0.0327 × 131072 × 272/408）',
  Math.abs(hostKvMibForContext({ contextTokens: 131072, dtype: 'rk4v4-e8' }) - 2858) < 30,
  String(hostKvMibForContext({ contextTokens: 131072, dtype: 'rk4v4-e8' })));

// ── 3. 工具表策略 ──────────────────────────────────────────────────────────
group('3. 工具表策略（唯一改动点）');

const warnings = [];
const log2 = Object.assign(() => {}, {
  warn: (text) => warnings.push(text),
  error: (text) => warnings.push(text),
  info: (text) => warnings.push(text),
});
const table = ['read', 'write', 'grep', 'web_search'].map((name) => ({ type: 'function', function: { name } }));
check('名单拆分去除空白', splitToolNames(' read , write ,, ').join('|') === 'read|write');
check('空名单返回空数组', splitToolNames(undefined).length === 0);

const kept = applyToolPolicy({ tools: table, model: 'm' }, { keep: ['read', 'grep'], deny: [], log: log2 });
check('keep 只留白名单', kept.tools.map((tool) => tool.function.name).join(',') === 'read,grep');
check('keep 留痕', warnings.some((text) => text.includes('tools.keep')));
check('body 其余字段不动', kept.model === 'm');

const denied = applyToolPolicy({ tools: table }, { keep: [], deny: ['web_search'], log: log2 });
check('deny 删掉指定名字', !denied.tools.some((tool) => tool.function.name === 'web_search'));
const untouched = { tools: table };
check('空策略返回原对象（零开销）', applyToolPolicy(untouched, { keep: [], deny: [], log: log2 }) === untouched);
const noTools = applyToolPolicy({ tools: table, messages: [] }, { mode: 'off', log: log2 });
check('off 丢弃工具表', noTools.tools === undefined && Array.isArray(noTools.messages));

// ── 3.5 分段续写 ──────────────────────────────────────────────────────────
group('3.4 引擎日志读取（engine-log）');

/**
 * 这一组守着两个曾经真实发生过的事故：
 *   · 池读数解析 —— 0.11.0 的 `capacity | KV N tokens` **带千分位**，旧件的
 *     `[kv-capacity-trace] resolved_tokens=N` 也要能读（换引擎时两条格式并存）；
 *   · 水位线 —— 日志被截断时（`spawnDetached` 覆盖模式开文件）水位会大于文件大小，
 *     不从 0 读就会得到空串，症状是「重启后 /health.model.pool 变成 null」。
 */
check('parseEnginePool 读新件格式（带千分位）',
  parseEnginePool('capacity | KV 26,432 tokens, rk4v4-e8, auto')?.resident === 26432);
check('parseEnginePool 读旧件 trace 格式',
  parseEnginePool('[kv-capacity-trace] resolved_tokens=18432')?.resident === 18432);
check('parseEnginePool 取最后一条（多次启动时以最新为准）',
  parseEnginePool('capacity | KV 3,328 tokens\ncapacity | KV 29,504 tokens')?.resident === 29504);
check('parseEnginePool 对空/无关文本返回 null',
  parseEnginePool('') === null && parseEnginePool('nothing here') === null);
check('maxOutputIn 取最后一条且去千分位',
  maxOutputIn('max output 7,104\nmax output 16,404') === 16404);
check('maxOutputIn 对空文本返回 null', maxOutputIn('') === null);

/**
 * 真实日志：**用当前剖面的引擎日志，不用写死的端口**。
 * ⚠ 2026-12-12 之前这里写死 `port: 8084`（ninfer 的档位）—— 那两个日志文件一归档，
 *   这条就变成「被测的东西已经不在磁盘上」：它不再证明什么，只是要求一个历史文件别被删。
 *   判据改成「在跑的那个剖面的日志有没有内容」，这才是用户能感知的事实。
 */
{
  const size = engineLogSize(live.config);
  check('引擎日志存在且非空（服务在跑）', size > 0, String(size));
  if (size > 0) {
    // ⚠ 读**全文**而不是尾部：启动段的行会被每 5 秒一条的 throughput 挤出任何固定尾部窗口
    //   （这正是"重启后 pool 变 null"的成因）。真实用法是从启动水位读（见 upstream.mjs）。
    const text = engineLogSince(live.config, 0);
    check('从水位读日志能拿到内容', text.length > 0, String(text.length));
    check('水位 = 当前大小时没有新增（不会重复读）', engineLogSince(live.config, size) === '');
    check('水位超过文件大小（日志被截断）时从 0 读，不返回空',
      engineLogSince(live.config, size + 999999).length > 0);
  }
}

group('3.5 分段续写');

const plan = segmentBudgets({ total: 20480, firstBudget: 12288, segmentTokens: 4096, maxSegments: 4 });
check('首段按池裁、续写段固定、总和 = 请求量',
  JSON.stringify(plan) === '[12288,4096,4096]', JSON.stringify(plan));
check('池够大（首段 = 请求量）⇒ 不切段',
  segmentBudgets({ total: 20480, firstBudget: 30000, segmentTokens: 4096, maxSegments: 4 }) === null);
check('关闭（segmentTokens=0）不切段',
  segmentBudgets({ total: 20480, firstBudget: 12288, segmentTokens: 0, maxSegments: 4 }) === null);
check('maxSegments=1 等同关闭',
  segmentBudgets({ total: 20480, firstBudget: 12288, segmentTokens: 4096, maxSegments: 1 }) === null);
check('段数上限生效（2 段只够 16,384）',
  JSON.stringify(segmentBudgets({ total: 20480, firstBudget: 12288, segmentTokens: 4096, maxSegments: 2 })) === '[12288,4096]');
check('首段不得突破准入上限；太小时退化为单段',
  segmentBudgets({ total: 20480, firstBudget: 500, segmentTokens: 4096, maxSegments: 3 }) === null);
check('尾量也纳入预算，不再静默少给几十 token',
  segmentBudgets({ total: 10000, firstBudget: 5880, segmentTokens: 4096, maxSegments: 3 })
    .reduce((sum, value) => sum + value, 0) === 10000);
/**
 * ⚠ 2026-10-22 起改成**按动态额度的百分比**分（用户建议）：
 *   首段思考 40%、续写段 25%、正文硬下限 30%。
 *   旧算法是「思考 ≤75%、正文保底固定 1,024」，首段 5,833 下只给正文留 1,458。
 */
check('首段思考 = 40% 段预算（正文留 60%）',
  thinkingForSegment({ budget: 8192, desired: 12288 }) === 3276
  && thinkingForSegment({ budget: 4096, desired: 12288 }) === 1638
  && thinkingForSegment({ budget: 5833, desired: 6144 }) === 2333);
check('续写段思考 = 25% 段预算（正文留 75%）',
  thinkingForSegment({ budget: 8192, desired: 12288, continuation: true }) === 2048
  && thinkingForSegment({ budget: 4096, desired: 12288, continuation: true }) === 1024);
check('引擎下限 1024 不会被突破', thinkingForSegment({ budget: 1024, desired: 12288 }) === 1024);
check('max_tokens 2,048 ⇒ 思考本该 819（40%），但引擎下限 1,024 把它抬回去了',
  thinkingForSegment({ budget: 2048, desired: 16384 }) === 1024);
check('max_tokens 8,192 ⇒ 思考 3,276（40%）',
  thinkingForSegment({ budget: 8192, desired: 16384 }) === 3276);
check('max_tokens 32,768 ⇒ 思考 13,107（40%），不超过默认 16,384',
  thinkingForSegment({ budget: 32768, desired: 16384 }) === 13107);
check('正文硬下限 30%：段预算再小也至少留三成',
  thinkingForSegment({ budget: 2000, desired: 6144 }) === 1024   // 1024 是引擎下限，三成是 600
  && thinkingForSegment({ budget: 5000, desired: 6144 }) === 2000);  // 5000×40%，三成=1500 留足

const original = [{ role: 'user', content: '写一份长文档' }];
const continued = continuationMessages(original, '第一部分……', 1);
check('续写追加 assistant 片段 + 续写指令', continued.length === 3
  && continued[1].role === 'assistant' && continued[2].role === 'user');
check('指令同时否掉重复/重开头/复述推理',
  ['不要重复', '不要重新开头', '不要复述推理'].every((word) => continued[2].content.includes(word)));
check('未经改写时引用断点原文（钉住续写位置）', continued[2].content.includes('第一部分……'));
check('不改动调用方的 messages', original.length === 1);

const summed = mergeUsage(
  { prompt_tokens: 100, completion_tokens: 50, total_tokens: 150, completion_tokens_details: { reasoning_tokens: 30 } },
  { prompt_tokens: 200, completion_tokens: 70, total_tokens: 270, completion_tokens_details: { reasoning_tokens: 10 } },
);
check('两段 usage 相加', summed.prompt_tokens === 300 && summed.completion_tokens === 120
  && summed.total_tokens === 420 && summed.completion_tokens_details.reasoning_tokens === 40);

const scanner = createLineScanner();
check('行扫描能跨 chunk 拼接（含帧间空行 → 3 行）',
  scanner.push('data: {"a"').length === 0
  && scanner.push(':1}\n\ndata: [DONE]\n').length === 3);
check('flush 吐出没有换行的尾巴', createLineScanner().push('tail').length === 0
  && (() => { const s = createLineScanner(); s.push('tail'); return s.flush() === 'tail'; })());

check('payloadOf 解析 data 行', payloadOf('data: {"choices":[]}').choices.length === 0);
check('payloadOf 对 [DONE]/非 data 行/坏 JSON 都返回 null',
  payloadOf('data: [DONE]') === null && payloadOf('event: x') === null && payloadOf('data: {oops') === null);
check('finishOf 取段末原因',
  finishOf({ choices: [{ finish_reason: 'length' }] }) === 'length');

group('3.5.1 目标感知续写（模型提前 finish=stop 时）');

/**
 * 这一组来自实测：提示写「要求写满 3000 字」，模型写到 1,824 字就自己
 * `finish=stop` —— 它认为写完了，续写链于是提前结束，长文目标达不成。
 * 桥此前读不懂这个目标，现在能读，并且差得多就明确告诉它还差多少。
 */
check('解析中文目标「写满 3000 字」', goalCharsOf([
  { role: 'user', content: '写一篇短篇小说，要求写满 3000 字，情节连贯。' },
]) === 3000);
check('解析带千分位/逗号与「不少于」', goalCharsOf([
  { role: 'user', content: '请写一份报告，不少于 2,000 字。' },
]) === 2000);
check('取最后一条 user 消息里的目标（任务描述在末尾）', goalCharsOf([
  { role: 'user', content: '先随便聊聊' },
  { role: 'user', content: '正式任务：写满 5000 字的评测。' },
]) === 5000);
check('英文目标按 1 word ≈ 1.7 字符折算', goalCharsOf([
  { role: 'user', content: 'Write at least 3000 words about pelicans.' },
]) === 5100);
check('没有明确目标时返回 null（不触发）', goalCharsOf([
  { role: 'user', content: '帮我想个点子' },
  { role: 'user', content: '写个故事吧' },
]) === null);
check('目标太小不触发（< 500 字，续写开销不划算）', goalCharsOf([
  { role: 'user', content: '写满 200 字' },
]) === null);
check('空消息/数组内容都不炸', goalCharsOf([]) === null
  && goalCharsOf([{ role: 'user', content: [{ type: 'text', text: '写满 1200 字的总结' }] }]) === 1200
  && goalCharsOf([{ role: 'user' }]) === null);

const goalMsgs = continueForGoal(
  [{ role: 'user', content: '写满 3000 字的小说' }], '已经写了的前文……', 1824, 3000, 1);
check('目标续写消息带差额（还差多少字）',
  goalMsgs.length === 3 && goalMsgs[2].role === 'user'
  && goalMsgs[2].content.includes('还差约 1176 字')
  && goalMsgs[2].content.includes('写满 3000 字'));
check('目标续写同样引用断点原文', goalMsgs[2].content.includes('已经写了的前文……'));
check('目标续写要求「不要总结收尾」（防止模型提前收尾）',
  goalMsgs[2].content.includes('不要总结收尾'));

// ── 3.6 分段续写：对着**假引擎**真跑一遍转发路径 ──────────────────────────
group('3.6 分段续写（假引擎端到端）');

/**
 * 假的 OpenAI 引擎：按请求体决定这一"段"返回什么。
 * ⚠ 这里测的是 `proxyChat` 的分段决策与帧处理，不需要真模型 —— 真模型没法稳定复现"被截断"。
 */
async function fakeEngine(handler) {
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => handler(JSON.parse(body || '{}'), res));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { server, port: server.address().port };
}

function fakeConfig(port) {
  const config = clone(live.config);
  config.model.serve.port = port;
  config.sampling.maxTokens = 20480;
  // ⚠ segmentTokens 取 2048：时间预算会把 maxTokens 压到 ~5.9K（短题面），
  //   4,096 的话 5,880 < 4,096 + 2,048 会判成"切不出两段"⇒ 不切 ⇒ 这组断言就失效了。
  config.sampling.segmentTokens = 2048;
  config.sampling.maxSegments = 4;
  /**
   * ⚠ 这里必须把 `admission` 摘掉，不能让夹具继承**当前剖面**的标定值：
   *   PolyStrata 剖面的预算是 900 s / prefill 320，用它算出来的 timeCap 大到压不到
   *   分段阈值 ⇒ 这组「切段」断言会因为「服务端没切」而失效（现场是 seen[1] undefined）。
   *   本组测的是分段机制本身，所以要的是默认速度常数。
   */
  delete config.admission;
  config.model.serve.argv = ['{model}', '--default-thinking-budget', '12288'];
  return config;
}

function mockRes() {
  const res = {
    chunks: [], headersSent: false, writableEnded: false, destroyed: false,
    writeHead(status, headers) { res.status = status; res.headers = headers; res.headersSent = true; return res; },
    flushHeaders() {},
    write(chunk) { res.chunks.push(Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk)); return true; },
    end(chunk) { if (chunk) res.write(chunk); res.writableEnded = true; },
    once() {}, on() {},
  };
  return res;
}
const textOf = (res) => res.chunks.join('');

// 非流式：第一段 length（有正文）→ 应自动续一段，最后 stop
{
  const seen = [];
  const fake = await fakeEngine((body, res) => {
    seen.push(body);
    const last = body.messages[body.messages.length - 1];
    const continued = String(last?.content ?? '').includes('续写');
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      choices: [{
        index: 0,
        message: { role: 'assistant', content: continued ? 'BBB' : 'AAA' },
        finish_reason: seen.length < 2 ? 'length' : 'stop',
      }],
      usage: { prompt_tokens: 100, completion_tokens: 7, total_tokens: 107 },
    }));
  });
  const res = mockRes();
  await proxyChat({
    config: fakeConfig(fake.port), body: { messages: [{ role: 'user', content: '写长文' }], max_tokens: 20480 },
    res, log: log2, pool: 46080,
  });
  fake.server.close();
  const out = JSON.parse(textOf(res));
  check('非流式：确实切了段（假引擎收到 2 次请求）', seen.length === 2, `calls=${seen.length}`);
  check('非流式：两段正文被拼起来', out.choices[0].message.content === 'AAABBB', out.choices[0].message.content);
  check('非流式：finish 取最后一段（stop）', out.choices[0].finish_reason === 'stop');
  check('非流式：usage 相加', out.usage.completion_tokens === 14 && out.usage.prompt_tokens === 200,
    JSON.stringify(out.usage));
  check('非流式：续写请求带上了已写内容', String(seen[1]?.messages?.at(-2)?.content) === 'AAA');
  check('非流式：续写请求的思考被压到 1024', seen[1].thinking_budget === 1024, String(seen[1].thinking_budget));
  /**
   * ⚠⚠ 这条是 2026-10-22「看不到输出」的回归判据。
   *   主路径 `singleShot` 过去**从不设** `thinking_budget`，于是引擎一直用
   *   `--default-thinking-budget`（16,384）：`max_tokens` 被准入夹到 2,048 时，
   *   思考仍可吃满 2,048 ⇒ 正文 0 字，而且总预算先耗尽 ⇒ **连强制收尾都不触发**。
   *   判据：每个请求都要带 `thinking_budget`，且它必须给正文留够位置。
   */
  check('主路径也带了 thinking_budget（不再掉回 16,384 的默认值）',
    Number.isFinite(seen[0].thinking_budget), String(seen[0].thinking_budget));
  check('首段思考 ≤ max_tokens − 1024（正文有位置）',
    seen[0].thinking_budget <= seen[0].max_tokens - 1024,
    `thinking=${seen[0].thinking_budget} max=${seen[0].max_tokens}`);
}

// 流式：第一段 SSE 以 finish_reason=length 收尾 → 不应把 [DONE] 提前发给客户端
{
  let calls = 0;
  const fake = await fakeEngine((body, res) => {
    calls += 1;
    const first = calls === 1;
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    const frame = (obj) => res.write(`data: ${JSON.stringify(obj)}\n\n`);
    frame({ choices: [{ index: 0, delta: { content: first ? 'AAA' : 'BBB' }, finish_reason: null }] });
    frame({ choices: [{ index: 0, delta: {}, finish_reason: first ? 'length' : 'stop' }] });
    res.write('data: [DONE]\n\n');
    res.end();
  });
  const res = mockRes();
  await proxyChat({
    config: fakeConfig(fake.port),
    body: { messages: [{ role: 'user', content: '写长文' }], max_tokens: 20480, stream: true },
    res, log: log2, pool: 46080,
  });
  fake.server.close();
  const text = textOf(res);
  const doneCount = (text.match(/data: \[DONE\]/g) ?? []).length;
  const finishes = [...text.matchAll(/"finish_reason":"(\w+)"/g)].map((m) => m[1]);
  check('流式：两段都到了客户端', text.includes('AAA') && text.includes('BBB'));
  check('流式：只发一个 [DONE]', doneCount === 1, String(doneCount));
  check('流式：段末帧没提前发（只有最后那个 finish）',
    finishes.length === 1 && finishes[0] === 'stop', JSON.stringify(finishes));
}

// 工具调用：段内出现 tool_calls 就收手，不再续
{
  let calls = 0;
  const fake = await fakeEngine((body, res) => {
    calls += 1;
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      choices: [{
        index: 0,
        message: {
          role: 'assistant', content: '', reasoning_content: '先读文件再回答。',
          tool_calls: [{ id: 'c1', type: 'function', function: { name: 'read', arguments: '{}' } }],
        },
        finish_reason: 'tool_calls',
      }],
    }));
  });
  const res = mockRes();
  await proxyChat({
    config: fakeConfig(fake.port), body: { messages: [{ role: 'user', content: '读文件' }], max_tokens: 20480 },
    res, log: log2, pool: 46080,
  });
  fake.server.close();
  check('工具调用段不续写（只发一次请求）', calls === 1, `calls=${calls}`);
  check('工具调用原样交给客户端', textOf(res).includes('tool_calls'));
  const out = JSON.parse(textOf(res));
  check('非流式续写不丢模型思考与工具结构',
    out.choices[0].message.reasoning_content.endsWith('先读文件再回答。')
    && out.choices[0].message.tool_calls[0].function.name === 'read',
    JSON.stringify(out.choices[0].message));
}

// 小预算不得被 floorTokens 反向放大；usage 统计必须真的更新。
{
  const seen = [];
  const fake = await fakeEngine((body, res) => {
    seen.push(body);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      choices: [{ message: { role: 'assistant', content: '2' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 10, completion_tokens: 1, total_tokens: 11 },
    }));
  });
  for (const wanted of [64, 300]) {
    const res = mockRes();
    await proxyChat({
      config: fakeConfig(fake.port), body: { messages: [{ role: 'user', content: '1+1' }], max_tokens: wanted },
      res, log: log2, pool: 46080,
    });
  }
  fake.server.close();
  check('客户端要 64/300 token 时，引擎两个字段都原样收到',
    seen.every((body, index) => body.max_tokens === [64, 300][index]
      && body.max_completion_tokens === [64, 300][index]),
    seen.map((body) => body.max_tokens).join(','));
  check('非流式 usage 统计读回真实值', requestStats().lastOutputTokens === 1
    && requestStats().lastPromptTokens === 10);
}

// 非流式坏 JSON：必须返回非空 502，不能是空 200。
{
  const fake = await fakeEngine((body, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end('{truncated');
  });
  const res = mockRes();
  await proxyChat({
    config: fakeConfig(fake.port), body: { messages: [{ role: 'user', content: '写长文' }], max_tokens: 20480 },
    res, log: log2, pool: 46080,
  });
  fake.server.close();
  check('坏 JSON 返回非空 502 错误体', res.status === 502 && textOf(res).includes('损坏的 JSON'),
    `status=${res.status} body=${textOf(res).slice(0, 100)}`);
}

// 流中途断开：必须有错误语义和 [DONE]，不能静默结束半截回答。
{
  const fake = await fakeEngine((body, res) => {
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: 'AAA' }, finish_reason: null }] })}\n\n`);
    setTimeout(() => res.socket.destroy(), 10);
  });
  const res = mockRes();
  await proxyChat({
    config: fakeConfig(fake.port), body: { messages: [{ role: 'user', content: '写长文' }], max_tokens: 20480, stream: true },
    res, log: log2, pool: 46080,
  });
  fake.server.close();
  const text = textOf(res);
  check('SSE 中途断开会返回错误帧与 [DONE]', text.includes('"error"') && text.includes('data: [DONE]'),
    text.slice(-240));
}

// 中文字符跨 TCP 分片：不能解码成 U+FFFD。
{
  const fake = await fakeEngine((body, res) => {
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    const raw = `data: ${JSON.stringify({ choices: [{ delta: { content: '中' }, finish_reason: null }] })}\n\n`
      + `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }] })}\n\ndata: [DONE]\n\n`;
    const bytes = Buffer.from(raw);
    const cut = bytes.indexOf(Buffer.from('中')) + 1;
    res.write(bytes.subarray(0, cut));
    setTimeout(() => { res.end(bytes.subarray(cut)); }, 10);
  });
  const res = mockRes();
  await proxyChat({
    config: fakeConfig(fake.port), body: { messages: [{ role: 'user', content: '写长文' }], max_tokens: 20480, stream: true },
    res, log: log2, pool: 46080,
  });
  fake.server.close();
  check('UTF-8 中文跨分片仍逐字节正确', textOf(res).includes('"content":"中"') && !textOf(res).includes('�'));
}

// PolyStrata 的 finish 与 usage 同帧：两个字段都必须留下。
{
  const fake = await fakeEngine((body, res) => {
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: '答' }, finish_reason: null }] })}\n\n`);
    res.write(`data: ${JSON.stringify({
      choices: [{ delta: {}, finish_reason: 'stop' }],
      usage: { prompt_tokens: 19, completion_tokens: 7, total_tokens: 26 },
    })}\n\ndata: [DONE]\n\n`);
    res.end();
  });
  const res = mockRes();
  await proxyChat({
    config: fakeConfig(fake.port), body: { messages: [{ role: 'user', content: '答' }], max_tokens: 300, stream: true },
    res, log: log2, pool: 46080,
  });
  fake.server.close();
  check('finish 与 usage 同帧时不再丢 finish',
    textOf(res).includes('"finish_reason":"stop"') && textOf(res).includes('"prompt_tokens":19'));
}

// 分段流也走畸形工具防护，且不得留下 tool_calls 的空结束。
{
  const fake = await fakeEngine((body, res) => {
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.write(`data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, function: { name: 'malformed_tool_call', arguments: '{broken' } }] }, finish_reason: null }] })}\n\n`);
    res.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'tool_calls' }] })}\n\ndata: [DONE]\n\n`);
    res.end();
  });
  const res = mockRes();
  await proxyChat({
    config: fakeConfig(fake.port), body: { messages: [{ role: 'user', content: '读文件' }], max_tokens: 20480, stream: true },
    res, log: log2, pool: 46080,
  });
  fake.server.close();
  check('分段流不转发 malformed_tool_call，收尾改为 stop',
    !textOf(res).includes('malformed_tool_call') && textOf(res).includes('"finish_reason":"stop"'));
}

// 预填阶段取消：不再等待响应头，直接断开上游并结束代理。
{
  const controller = new AbortController();
  let received = 0;
  const fake = await fakeEngine((body, res) => { received += 1; controller.abort(); });
  const res = mockRes();
  await proxyChat({
    config: fakeConfig(fake.port), body: { messages: [{ role: 'user', content: '长预填' }], max_tokens: 20480 },
    res, log: log2, pool: 46080, signal: controller.signal,
  });
  fake.server.close();
  check('响应头前取消会立刻结束，不留下挂起请求', received === 1 && res.writableEnded);
}

// ring 只放开逻辑上下文；普通引擎仍按设备池拒绝同一个 64K 请求。
{
  const messages = [{ role: 'user', content: 'x'.repeat(256000) }];
  const ring = planAdmission({
    messages, tools: [], pool: 13504, contextTokens: 262144, ring: true,
    maxTokens: 2048, floorTokens: 2048, bias: 1,
  });
  const dense = planAdmission({
    messages, tools: [], pool: 13504, contextTokens: 262144, ring: false,
    maxTokens: 2048, floorTokens: 2048, bias: 1,
  });
  check('ring 剖面按 262K 逻辑上下文放行 64K，不按 13K 设备池误杀',
    ring.ok && ring.messages === messages && ring.mode === 'ring');
  check('非 ring 剖面仍拒绝同一超池请求', !dense.ok && dense.reason === 'reject');
}

// 裁剪后仍按同一个 bias 与时间预算验收，不能换单位或绕过时间夹。
{
  const messages = [
    { role: 'system', content: 'S' },
    ...Array.from({ length: 8 }, (_, i) => ({ role: i % 2 ? 'assistant' : 'user', content: 'x'.repeat(12000) })),
  ];
  const planned = planAdmission({
    messages, tools: [], pool: 30000, maxTokens: 32768, floorTokens: 2048, bias: 1.5,
  });
  check('trim-history 后满足校准后的池不变量',
    !planned.ok || planned.promptTokens + planned.maxTokens <= planned.available);
  check('trim-history 分支仍受时间预算限制',
    !planned.ok || planned.maxTokens <= outputTokensForTime({ promptTokens: planned.promptTokens }));
}

// 目标补写被 length 截断时也要继续到达上限，不得提前结束。
{
  const seen = [];
  const fake = await fakeEngine((body, res) => {
    seen.push(body);
    const last = String(body.messages.at(-1)?.content ?? '');
    const round = seen.length;
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      choices: [{
        message: { role: 'assistant', content: round === 1 ? '短' : round === 2 ? '补'.repeat(1000) : '完'.repeat(2000) },
        finish_reason: round === 2 ? 'length' : 'stop',
      }],
    }));
  });
  const res = mockRes();
  await proxyChat({
    config: fakeConfig(fake.port),
    body: { messages: [{ role: 'user', content: '写满 3000 字' }], max_tokens: 20480 },
    res, log: log2, pool: 46080,
  });
  fake.server.close();
  check('目标补写遇 length 仍继续到达补写上限', seen.length === 3 && lastGoalText(seen), `calls=${seen.length}`);
}
function lastGoalText(seen) {
  return seen.at(-1)?.messages?.at(-1)?.content?.includes('目标续写 2') ?? false;
}

// 看门狗换引擎后，HTTP 必须读新实例的新池。
{
  let current = { status: () => ({ contextSize: 262144, pool: { resident: 111 } }) };
  const config = fakeConfig(65534);
  config.server.port = 0;
  const server = createServer({ engine: current, getEngine: () => current, config, log: log2, vram: async () => null });
  const address = await server.listen();
  const readPool = async () => (await (await fetch(`http://127.0.0.1:${address.port}/health`)).json()).model.pool.resident;
  const before = await readPool();
  current = { status: () => ({ contextSize: 262144, pool: { resident: 222 } }) };
  const after = await readPool();
  await server.close();
  check('引擎重启后 /health 立即使用新池', before === 111 && after === 222, `${before} -> ${after}`);
}

// 目标续写：第一段 finish=stop 但远未达到 prompt 里要求的字数 ⇒ 桥必须主动再要一段
{
  const seen = [];
  const fake = await fakeEngine((body, res) => {
    seen.push(body);
    const last = String(body.messages[body.messages.length - 1]?.content ?? '');
    const goalRound = last.includes('目标续写');
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      choices: [{
        index: 0,
        message: { role: 'assistant', content: goalRound ? '补写的内容。'.repeat(200) : '只写了一点点。' },
        finish_reason: 'stop',
      }],
      usage: { prompt_tokens: 100, completion_tokens: 5, total_tokens: 105 },
    }));
  });
  const res = mockRes();
  await proxyChat({
    config: fakeConfig(fake.port),
    body: {
      messages: [{ role: 'user', content: '写一篇小说，要求写满 3000 字。' }],
      max_tokens: 20480,
    },
    res, log: log2, pool: 46080,
  });
  fake.server.close();
  const out = JSON.parse(textOf(res));
  check('目标续写触发（假引擎收到 ≥2 次请求）', seen.length >= 2, `calls=${seen.length}`);
  check('目标续写把「还差多少字」告诉模型',
    String(seen[1]?.messages?.at(-1)?.content ?? '').includes('还差约'));
  check('目标续写有上限（不会无限补轮）', seen.length <= 3, `calls=${seen.length}`);
  check('两段正文拼在一起', out.choices[0].message.content.length > 1000,
    String(out.choices[0].message.content.length));
}

// 没有字数目标时，模型提前 stop 就正常收尾（不无端续写）
{
  let calls = 0;
  const fake = await fakeEngine((body, res) => {
    calls += 1;
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      choices: [{ index: 0, message: { role: 'assistant', content: '简答完毕。' }, finish_reason: 'stop' }],
    }));
  });
  const res = mockRes();
  await proxyChat({
    config: fakeConfig(fake.port),
    body: { messages: [{ role: 'user', content: '帮我想个点子' }], max_tokens: 20480 },
    res, log: log2, pool: 46080,
  });
  fake.server.close();
  check('无字数目标 ⇒ 提前 stop 就收尾（不续写）', calls === 1, `calls=${calls}`);
}

// ── 4. 名册与分派 ──────────────────────────────────────────────────────────
group('3.7 上下文准入（题面超池的回归）');
/**
 * 这一组全部来自 2026-10-22 14:57 的事故：池 14,720、题面 19,483，
 * 旧的「max_tokens ≤ 池 − 常数 8192」放行了 6,528 的输出，
 * 引擎接着打 `adopt host-backed need=306 usable=230 host_backed=77`
 * → `demote-other short: freed=62 want=77` → 整进程退出。
 */

const SYSTEM = '你是本地模型桥接助手。'.repeat(40);
const TOOL = {
  type: 'function',
  function: {
    name: 'read', description: 'Read a file from disk',
    parameters: { type: 'object', properties: { file_path: { type: 'string' } }, required: ['file_path'] },
  },
};

check('中文按 0.65 token/字 估（实测校准，1.5 字/token）',
  estimateTextTokens('中文字符测试') === 4, String(estimateTextTokens('中文字符测试')));
check('ASCII 按 0.24 token/字符 估（≈4.2 字符/token）',
  estimateTextTokens('abcdefghij') === 3, String(estimateTextTokens('abcdefghij'))
  && estimateTextTokens('x'.repeat(100)) === 24, String(estimateTextTokens('x'.repeat(100))));
check('空串与非字符串返回 0',
  estimateTextTokens('') === 0 && estimateTextTokens(null) === 0);

const plainHistory = [
  { role: 'system', content: SYSTEM },
  { role: 'user', content: '第一个问题' },
  { role: 'assistant', content: '第一个回答' },
];
check('题面估算 = 消息累加 + 工具表',
  estimatePromptTokens({ messages: plainHistory, tools: [TOOL] })
    > estimatePromptTokens({ messages: plainHistory })
  && estimatePromptTokens({ messages: plainHistory })
    > estimatePromptTokens({ messages: plainHistory.slice(0, 2) }));

// 工具组：assistant(tool_calls) + 紧随的 tool 结果必须同组
const withTool = [
  { role: 'system', content: 'S' },
  { role: 'user', content: 'U1' },
  {
    role: 'assistant', content: '',
    tool_calls: [{ id: 'c1', type: 'function', function: { name: 'read', arguments: '{}' } }],
  },
  { role: 'tool', tool_call_id: 'c1', content: 'R1' },
  { role: 'assistant', content: 'A1' },
  { role: 'user', content: 'U2' },
];
const grouped = groupMessages(withTool);
check('首条 system 被钉住、不参与裁剪', grouped.pinned?.kind === 'system');
check('tool_calls 与 tool 结果成一组（不可切开）',
  grouped.groups.some((g) => g.kind === 'tool-exchange' && g.items.length === 2),
  JSON.stringify(grouped.groups.map((g) => g.kind)));

const trimmed = trimToBudget({ messages: withTool, tools: [], budget: 40 });
check('裁剪后 system 仍在第一位', trimmed.messages[0]?.role === 'system');
check('裁剪不会留下孤立的 tool 消息（它的 assistant 被一起丢掉）', (() => {
  const ids = new Set(trimmed.messages
    .filter((m) => m.role === 'assistant' && Array.isArray(m.tool_calls))
    .flatMap((m) => m.tool_calls.map((c) => c.id)));
  return trimmed.messages
    .filter((m) => m.role === 'tool')
    .every((m) => ids.has(m.tool_call_id));
})(), JSON.stringify(trimmed.messages.map((m) => m.role)));
check('裁剪后最后一条消息仍在（这一问本身不能丢）',
  trimmed.messages.at(-1)?.role === 'user', String(trimmed.messages.at(-1)?.role));

// 真实事故参数：池 14,720、题面 19,483、客户端要 32,768
const bigMessages = [{ role: 'system', content: SYSTEM }];
for (let i = 0; i < 24; i += 1) {
  bigMessages.push({ role: 'user', content: `第 ${i} 轮：请把 src/proxy.mjs 的第 ${i} 段读完并总结。` });
  bigMessages.push({ role: 'assistant', content: '这一段做了三件事：算额度、转发、收尾。'.repeat(50) });
}
bigMessages.push({ role: 'user', content: '把上面的结论整理成三条。' });

const bigEst = estimatePromptTokens({ messages: bigMessages, tools: [TOOL] });
check('构造的题面量级与事故现场同阶（>10K）', bigEst > 10000, String(bigEst));

const accident = planAdmission({
  messages: bigMessages, tools: [TOOL], pool: 14720, maxTokens: 32768, floorTokens: 2048,
});
check('⚠ 池 14,720 时绝不放行「题面 + 输出 > 池」（本次事故的直接判据）',
  accident.ok === false
    || (accident.promptTokens + accident.maxTokens <= accident.available + 1),
  `${accident.reason} 题面 ${accident.promptTokens} 输出 ${accident.maxTokens} 可用 ${accident.available}`);
check('题面超池时走 trim-history 或 reject，不会走 fits',
  accident.reason === 'trim-history' || accident.reason === 'reject', accident.reason);
if (accident.reason === 'trim-history') {
  check('裁剪确实丢了最老的组', accident.droppedGroups > 0, String(accident.droppedGroups));
  check('裁剪后题面装进可用额度', accident.promptTokens <= accident.available - 2048 + 1);
}

const roomy = planAdmission({
  messages: bigMessages, tools: [TOOL], pool: 46080, maxTokens: 32768, floorTokens: 2048,
});
check('池够大（46,080）时不裁历史', roomy.droppedGroups === 0 && roomy.messages.length === bigMessages.length);

const tight = planAdmission({
  messages: [{ role: 'user', content: '短问题' }], tools: [], pool: 14720, maxTokens: 32768, floorTokens: 2048,
});
check('题面很小时只夹输出、不动消息', tight.reason === 'shrink-output'
  && tight.droppedGroups === 0 && tight.maxTokens <= 14720);

check('池未知（引擎刚起）时不拦、但 available 为 null',
  planAdmission({ messages: plainHistory, tools: [], pool: null, maxTokens: 4096, floorTokens: 2048 })
    .available === null);

const impossible = planAdmission({
  messages: [
    { role: 'system', content: 'X'.repeat(70000) },
    { role: 'user', content: '这一问' },
  ],
  tools: [], pool: 14720, maxTokens: 4096, floorTokens: 2048,
});
check('system 本身就超池 ⇒ reject（不许硬发给引擎）',
  impossible.ok === false && impossible.reason === 'reject', impossible.reason);

/**
 * ⚠ 系数回归：`scripts/fixtures/system.txt` + 10 工具的固定部分，引擎实测 5,131
 *   （`req# done | prompt 5,163` 减掉那一问的 32）。估算必须贴着它 ——
 *   高估 25% 就等于把可用额度白送掉 1.3K，历史会被过度裁剪。
 */
const fixtureRoot = path.join(ROOT, 'scripts', 'fixtures');
if (fs.existsSync(path.join(fixtureRoot, 'system.txt'))) {
  const realSystem = fs.readFileSync(path.join(fixtureRoot, 'system.txt'), 'utf8');
  const rawTools = JSON.parse(fs.readFileSync(path.join(fixtureRoot, 'tools.json'), 'utf8'));
  const keepNames = new Set(['read', 'write', 'edit', 'glob', 'grep', 'pwsh', 'todo_write',
    'web_fetch', 'ask_user_question', 'exit_plan_mode']);
  const realTools = rawTools.filter((t) => keepNames.has(t.name))
    .map((t) => ({ type: 'function', function: { name: t.name, description: t.description, parameters: t.parameters } }));
  const fixed = estimatePromptTokens({
    messages: [{ role: 'system', content: realSystem }], tools: realTools,
  }) - 4; // 减掉那条 system 消息自身的模板开销
  check('固定部分（system + 10 工具）估算贴合引擎实测 5,131（容差 5%）',
    Math.abs(fixed - 5131) / 5131 < 0.05, `估 ${fixed}，实测 5131，偏 ${((fixed / 5131 - 1) * 100).toFixed(1)}%`);
}

group('3.9 时间预算（单轮不许跑成 7 分钟）');
/**
 * 这一组来自 2026-10-22 最顽固的那次故障：单轮 **7 分 15 秒**
 * （思考 9,033 顶格），客户端超时回滚，同一会话 msgs 11→23 重试了 3 次。
 * 「思考太短」与「顽固跑不完」是同一个根因的两面 —— 解法是先定时长，再倒推 token。
 */
for (const prompt of [108, 5000, 8430, 15530, 25000, 39200]) {
  const cap = outputTokensForTime({ promptTokens: prompt });
  const total = prompt / PREFILL_TPS + cap / DECODE_TPS;
  check(`题面 ${prompt} ⇒ 单轮总时长 ≤ ${ROUND_TIME_BUDGET_MS / 1000}s（实际 ${total.toFixed(0)}s）`,
    total <= ROUND_TIME_BUDGET_MS / 1000 + 0.001, `${total.toFixed(1)}s`);
}
check('题面越大，留给输出的时间越少（长会话不会越跑越久）',
  outputTokensForTime({ promptTokens: 39200 }) < outputTokensForTime({ promptTokens: 5000 }));
check('题面小到预填可忽略时给满预算（210s × 28 tok/s）',
  outputTokensForTime({ promptTokens: 0 }) === 5880, String(outputTokensForTime({ promptTokens: 0 })));
check('题面大到预填就超预算时退到下限 1,024（不返回 0 或负数）',
  outputTokensForTime({ promptTokens: 10 ** 9 }) === 1024);
check('时间预算比池更严时，它说了算',
  planAdmission({
    messages: [{ role: 'user', content: 'x'.repeat(30000) }],
    tools: [], pool: 60000, maxTokens: 32768, floorTokens: 2048, bias: 1,
  }).maxTokens <= outputTokensForTime({ promptTokens: 7200 }));

group('3.8 输出预算字段 + 畸形工具调用');
/**
 * 这一组对着 2026-10-22 的两个根因：
 *   ① 输出预算写在了引擎**不读**的字段上（`max_completion_tokens` 优先于 `max_tokens`）；
 *   ② 引擎把畸形工具调用包装成 `malformed_tool_call` 上报，客户端不认识 ⇒ 行动凭空消失。
 */

// ── ① 双字段 ────────────────────────────────────────────────────────────
check('withOutputBudget 同时写两个字段',
  withOutputBudget({}, 4096).max_tokens === 4096
  && withOutputBudget({}, 4096).max_completion_tokens === 4096);
check('客户端发了 max_completion_tokens 时也会被改写',
  withOutputBudget({ max_completion_tokens: 32768, max_tokens: 32768 }, 1024)
    .max_completion_tokens === 1024);
check('requestedOutputOf 取两者较严的（不是相加，也不是取大）',
  requestedOutputOf({ max_tokens: 8192, max_completion_tokens: 4096 }) === 4096
  && requestedOutputOf({ max_tokens: 8192 }) === 8192
  && requestedOutputOf({ max_completion_tokens: 2048 }) === 2048
  && requestedOutputOf({}) === null);
check('clampOutputBudget 改完两个字段（引擎读哪个都一样）',
  (() => {
    const capped = clampOutputBudget(
      { sampling: { maxTokens: 2048 } },
      { max_tokens: 32768, max_completion_tokens: 32768 },
      () => {},
    );
    return capped.max_tokens === 2048 && capped.max_completion_tokens === 2048;
  })());
check('客户端要得比上限小则原样透传（不无谓改写）',
  clampOutputBudget({ sampling: { maxTokens: 2048 } }, { max_tokens: 512 }, () => {}).max_tokens === 512);

// ── ② 畸形工具调用：非流式重试 ──────────────────────────────────────────
{
  const seen = [];
  const fake = await fakeEngine((body, res) => {
    seen.push(body);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    const malformed = seen.length === 1;
    res.end(JSON.stringify({
      choices: [{
        index: 0,
        message: malformed
          ? {
            role: 'assistant', content: '',
            tool_calls: [{
              id: 'x1', type: 'function',
              function: { name: 'malformed_tool_call', arguments: '{\"name\":\"read\",' },
            }],
          }
          : { role: 'assistant', content: '好的，已调用。', tool_calls: [] },
        finish_reason: malformed ? 'tool_calls' : 'stop',
      }],
    }));
  });
  const res = mockRes();
  await proxyChat({
    config: fakeConfig(fake.port),
    body: { messages: [{ role: 'user', content: '读文件' }], max_completion_tokens: 2048 },
    res, log: log2, pool: 46080,
  });
  fake.server.close();
  const out = JSON.parse(textOf(res));
  check('非流式：畸形工具调用触发了一次重试', seen.length === 2, `calls=${seen.length}`);
  check('非流式：重试后拿到正常结果（不再有 malformed_tool_call）',
    !textOf(res).includes('malformed_tool_call'),
    textOf(res).slice(0, 120) + ' || warnings=' + JSON.stringify(warnings.slice(-3)));
  check('非流式：重试请求里带了格式提示',
    String(seen[1]?.messages?.at(-1)?.content ?? '').includes('严格的 JSON'), '无提示');
}

// 连续畸形与连续零正文都不能伪装成正常成功。
{
  const fake = await fakeEngine((body, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      choices: [{
        message: {
          role: 'assistant', content: '',
          tool_calls: [{ id: 'bad', function: { name: 'malformed_tool_call', arguments: '{broken' } }],
        },
        finish_reason: 'tool_calls',
      }],
    }));
  });
  const res = mockRes();
  await proxyChat({
    config: fakeConfig(fake.port), body: { messages: [{ role: 'user', content: '读文件' }], max_tokens: 20480 },
    res, log: log2, pool: 46080,
  });
  fake.server.close();
  const message = JSON.parse(textOf(res)).choices[0].message;
  check('连续畸形后只给明确说明，不把陌生工具结构交给客户端',
    message.tool_calls.length === 0 && message.content.includes('工具调用格式损坏'));
}
{
  let calls = 0;
  const fake = await fakeEngine((body, res) => {
    calls += 1;
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      choices: [{
        message: { role: 'assistant', content: '', reasoning_content: '仍在思考' },
        finish_reason: 'length',
      }],
    }));
  });
  const res = mockRes();
  await proxyChat({
    config: fakeConfig(fake.port), body: { messages: [{ role: 'user', content: '写长文' }], max_tokens: 20480 },
    res, log: log2, pool: 46080,
  });
  fake.server.close();
  check('抢救后仍零正文返回 502 而非空成功', calls === 2 && res.status === 502 && textOf(res).includes('连续两次'));
}

// ── ②.5 桥的介入要在客户端可见（Harness 的 reasoning 面板）────────────────
group('3.6.1 桥的介入可见化');

/**
 * 此前准入夹紧/分段续写/目标补写/抢救重跑**只进 bridge.log**，用户在 Harness 上
 * 看到的只有答案和模型思考 —— 于是每一次桥的介入都像「模型自己变短了」。
 * 现在以 `〔桥〕` 前缀的 reasoning 帧发出：Harness 把 reasoning 显示在独立面板，
 * 正文不被污染。
 */
const noteFrame = JSON.parse(bridgeNoteFrame('m1', '本轮输出预算被压到 5833 token。').slice(6));
check('桥说明是 reasoning 帧（不污染正文）',
  noteFrame.choices[0].delta.reasoning_content.startsWith('〔桥〕本轮输出预算被压到 5833 token。')
  && !('content' in noteFrame.choices[0].delta));
check('桥说明帧没有 finish_reason（不会提前结束流）',
  noteFrame.choices[0].finish_reason === null);

const noted = injectNotesIntoJson(
  { choices: [{ message: { role: 'assistant', content: '答案', reasoning_content: '模型在想' } }] },
  ['说明一', '说明二'],
);
check('非流式：桥说明并进 reasoning_content 开头',
  noted.choices[0].message.reasoning_content.startsWith('〔桥〕说明一\n〔桥〕说明二\n\n模型在想'));
check('非流式：正文一个字节都没动', noted.choices[0].message.content === '答案');
check('没有说明时原样返回',
  injectNotesIntoJson({ choices: [{ message: { content: 'x' } }] }, []).choices[0].message.content === 'x'
  && injectNotesIntoJson(null, ['a']) === null);

// 端到端：池小到要夹紧输出 ⇒ 客户端必须收到一条 〔桥〕 说明
{
  const fake = await fakeEngine((body, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      choices: [{ index: 0, message: { role: 'assistant', content: '短答' }, finish_reason: 'stop' }],
    }));
  });
  const res = mockRes();
  await proxyChat({
    config: fakeConfig(fake.port),
    body: { messages: [{ role: 'user', content: 'x'.repeat(40000) }], max_tokens: 20480 },
    res, log: log2, pool: 20000,
  });
  fake.server.close();
  const out = JSON.parse(textOf(res));
  check('端到端：准入夹紧时客户端收到 〔桥〕 说明',
    String(out.choices[0].message.reasoning_content ?? '').startsWith('〔桥〕本轮单段输出预算为'),
    String(out.choices[0].message.reasoning_content ?? '(无)').slice(0, 80));
  check('端到端：夹紧后正文仍在', out.choices[0].message.content === '短答');
}

// 端到端（流式）：同样的夹紧 ⇒ 流里出现 〔桥〕 reasoning 帧
{
  const fake = await fakeEngine((body, res) => {
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: '短答' }, finish_reason: null }] })}\n\n`);
    res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })}\n\n`);
    res.write('data: [DONE]\n\n');
    res.end();
  });
  const res = mockRes();
  await proxyChat({
    config: fakeConfig(fake.port),
    body: { messages: [{ role: 'user', content: 'x'.repeat(40000) }], max_tokens: 20480, stream: true },
    res, log: log2, pool: 20000,
  });
  fake.server.close();
  const text = textOf(res);
  check('端到端（流式）：〔桥〕 说明帧进了流', text.includes('〔桥〕本轮单段输出预算为'));
  check('端到端（流式）：说明帧带 reasoning_content 字段',
    /"reasoning_content":"〔桥〕/.test(text));
}

// ── ③ 畸形工具调用：流式拦截 ────────────────────────────────────────────
{
  let calls = 0;
  const fake = await fakeEngine((body, res) => {
    calls += 1;
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    const frame = (obj) => res.write(`data: ${JSON.stringify(obj)}\n\n`);
    frame({ choices: [{ index: 0, delta: { content: '好的' } }] });
    frame({
      choices: [{
        index: 0,
        delta: {
          tool_calls: [{
            index: 0, id: 'x1', type: 'function',
            function: { name: 'malformed_tool_call', arguments: '{broken' },
          }],
        },
      }],
    });
    frame({ choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] });
    res.write('data: [DONE]\n\n');
    res.end();
  });
  const res = mockRes();
  await proxyChat({
    config: fakeConfig(fake.port),
    body: { messages: [{ role: 'user', content: '读文件' }], max_completion_tokens: 2048, stream: true },
    res, log: log2, pool: 46080,
  });
  fake.server.close();
  const text = textOf(res);
  check('流式：畸形工具调用帧没有原样发给客户端', !text.includes('malformed_tool_call'), text.slice(0, 200));
  check('流式：换成了一句人能读的话', text.includes('工具调用格式损坏'), text.slice(0, 200));
  check('流式：正常内容仍然发出去了', text.includes('好的'), text.slice(0, 120));
  check('流式：只发一个 [DONE]',
    (text.match(/data: \[DONE\]/g) ?? []).length === 1,
    String((text.match(/data: \[DONE\]/g) ?? []).length));
}

group('4. 名册与分派');

const ctx = { config: live.config, allProfiles: all };
const roster = rosterOf(live.config, all);
check('名册覆盖全部剖面', roster.length === all.length, String(roster.length));
check('已加载的排第一', roster[0].active && roster[0].modelId === live.config.model.id);

/**
 * ⚠ 2026-12-12 起只剩一个剖面（Basalt + Qwen4），但「点名一个**配置里有、当前没加载**的模型
 *   → 409 并告诉用户怎么切」这条守门不能因为「本机恰好只有一个模型」就失去覆盖 ——
 *   它正是「切换后以为成功、其实在跑旧的」那类事故的挡板。所以用**合成剖面**测。
 */
const otherProfile = {
  name: 'not-running',
  config: { ...live.config, model: { ...live.config.model, id: 'not-running-model' } },
};
const rejected = resolveRequestedModel(
  { config: live.config, allProfiles: [...all, otherProfile] },
  { model: otherProfile.config.model.id },
);
check('点名未加载的模型 → 409', rejected.ok === false && rejected.status === 409);
check('拒绝信息给出切法', rejected.message.includes('switch'), rejected.message.slice(0, 40));
check('点名不存在的模型 → 归一化', resolveRequestedModel(ctx, { model: 'ghost' }).body.model === live.config.model.id);
const passthroughBody = { model: live.config.model.id, messages: [] };
check('点名当前模型 → 原样通过', resolveRequestedModel(ctx, passthroughBody).body === passthroughBody);
check('不写 model 也通过', resolveRequestedModel(ctx, { messages: [] }).ok === true);

// ── 5. 转发原语 ────────────────────────────────────────────────────────────
group('5. 转发原语');

check('缺 model 时补上', fillModelId(live.config, { messages: [] }).model === live.config.model.id);
const withModel = { model: 'x' };
check('有 model 时返回原对象', fillModelId(live.config, withModel) === withModel);
check('超上限的输出预算被钳',
  clampOutputBudget(live.config, { max_tokens: 999999 }, log2).max_tokens === live.config.sampling.maxTokens);
const small = { max_tokens: 1024 };
check('未超上限时返回原对象', clampOutputBudget(live.config, small, log2) === small);

// ── 6. HTTP 助手 ───────────────────────────────────────────────────────────
group('6. HTTP 助手');

const card = modelCard('m1', { contextSize: 131072 }, 45056);
check('模型卡字段齐全', card.id === 'm1' && card.object === 'model' && card.context_window === 131072,
  JSON.stringify(card));
check('错误体形状', errorBody('x', 'server_error', 500).error.code === 500);

/** 起一个一次性服务，跑一段请求并收集响应。 */
async function withServer(handler, run) {
  const server = http.createServer(handler);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try { return await run(`http://127.0.0.1:${server.address().port}`); } finally { server.close(); }
}
const jsonReply = await withServer((req, res) => sendJson(res, 200, { ok: true }), async (url) => {
  const res = await fetch(url);
  return { type: res.headers.get('content-type'), body: await res.json() };
});
check('sendJson 带 charset', jsonReply.type === 'application/json; charset=utf-8', jsonReply.type);
check('sendJson 正文可解析', jsonReply.body.ok === true);

const tooBig = await withServer((req, res) => {
  readJson(req, 16)
    .then((body) => sendJson(res, 200, body))
    .catch((error) => sendJson(res, error.status ?? 500, { error: error.message }));
}, async (url) => {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ pad: 'x'.repeat(200) }),
  });
  return { status: res.status };
});
check('超长请求体 → 413', tooBig.status === 413, String(tooBig.status));

// ── 7. 引擎契约与端点 ──────────────────────────────────────────────────────
group('7. 引擎契约与端点');

const endpoints = endpointsOf(live.config, 'qwen4-35b-a3b');
check('端点表含前门与引擎', endpoints.length === 2 && endpoints[1].role === '引擎');
// 补刀打的必须是**真正占显存**的那个进程：Basalt 是子进程里的 basalt.exe --serve 引擎，不是前端 python.exe。
const expectedImage = live.config.model.serve.workerImage
  ?? path.basename(live.config.model.serve.exe);
check('引擎端点带镜像名（崩掉也能补刀）', endpoints[1].image === expectedImage, endpoints[1].image);
check('转发地址取引擎端口', upstreamBaseUrl(live.config).endsWith(`:${live.config.model.serve.port}`));

let contractError = null;
try { assertEngine({ kind: 'external', status: () => ({}) }); } catch (error) { contractError = error.message; }
check('残缺引擎启动期就炸', Boolean(contractError) && contractError.includes('dispose'), contractError?.slice(0, 40));
check('完整引擎通过',
  assertEngine({ kind: 'external', baseUrl: 'x', status: () => ({}), dispose: () => {} }).kind === 'external');

// ── 8. 接入层（Harness / WorkBuddy）────────────────────────────────────────
group('8. 接入层');

const route = routeFromConfig(live.config, 120000);
check('路由声明用实测上下文', route.contextWindow === 120000);
check('路由声明带 token（pi-ai 契约）', route.token === live.config.authToken);
check('路由声明指向桥前门', route.baseUrl.endsWith(':8780/v1'), route.baseUrl);
check('路由表把已加载的排第一', routesFromProfiles(all, { activeName: 'qwen4-35b-a3b' })[0].profileName === 'qwen4-35b-a3b');

const patchDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-patch-'));
const patchFile = path.join(patchDir, 'cordis.patch.yml');
fs.writeFileSync(patchFile, `${live.config.harness.routeId}: null\n`);
const link = createHarnessLink({
  profile: 'selftest',
  stateFile: path.join(patchDir, 'state.json'),
  fallback: live.config.harness.fallback,
  profileDir: patchDir,
  patchFile,
});
check('Harness 链接器能读到 patch 文件', link.status(live.config.harness.routeId).available !== false);
fs.rmSync(patchDir, { recursive: true, force: true });

const wbFile = path.join(os.tmpdir(), `wb-${Math.random().toString(36).slice(2)}.json`);
tmpFiles.push(wbFile);
const wb = createWorkbuddyLink({
  file: wbFile,
  entries: all.map((entry) => ({
    id: entry.config.model.id,
    name: entry.config.harness.displayName,
    url: 'http://127.0.0.1:8780/v1/chat/completions',
    apiKey: 'local-model-bridge',
    supportsToolCall: true,
    supportsImages: entry.config.workbuddy?.images === true,
    maxInputTokens: entry.config.model.context,
    maxOutputTokens: entry.config.sampling.maxTokens,
  })),
});
wb.install();
const written = JSON.parse(fs.readFileSync(wbFile, 'utf8'));
const entries = Array.isArray(written) ? written : (written.models ?? []);
check('WorkBuddy 写入条数 = 剖面数', Array.isArray(entries) && entries.length === all.length, JSON.stringify(written).slice(0, 80));
const firstEntry = (Array.isArray(entries) ? entries : [])[0] ?? {};
check('条目不带 local:true（会被硬件门当孤儿清掉）', firstEntry.local === undefined);
check('条目带 apiKey（客户端库契约）', typeof firstEntry.apiKey === 'string' && firstEntry.apiKey.length > 0);
check('条目不声明 reasoning（本地引擎不认 effort）', firstEntry.reasoning === undefined);

// ── 9. 运行状态与池记忆 ────────────────────────────────────────────────────
group('9. 运行状态与池记忆');

const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-state-'));
const stateConfig = { ...live.config, runtime: { ...live.config.runtime, stateDir } };
writeRun(stateConfig, { pid: 1234, state: 'running', port: 8780 });
check('运行状态可写可读', readRun(stateConfig)?.pid === 1234);
markStopping(stateConfig, 'selftest');
check('停止意图可读（看门狗据此闭嘴）', isStopping(stateConfig) === true);
clearStopping(stateConfig);
check('停止意图可清', isStopping(stateConfig) === false);
clearRun(stateConfig);
check('运行状态可清', readRun(stateConfig) === null || readRun(stateConfig).state === 'stopped');

rememberPool(stateConfig, log2, 4352);
check('池记忆可写可读', readPoolMemory(stateConfig)?.cap === 4352);
check('池记忆过期后不算数', readPoolMemory(stateConfig, Date.now() + POOL_MEMORY_TTL_MS + 1000) === null);
fs.rmSync(stateDir, { recursive: true, force: true });

// ── 10. 进程与端口 ─────────────────────────────────────────────────────────
group('10. 进程与端口');

const sample = [
  '  Proto  Local Address          Foreign Address        State           PID',
  '  TCP    127.0.0.1:8780         0.0.0.0:0              LISTENING       4242',
  '  TCP    127.0.0.1:8780         127.0.0.1:51234        ESTABLISHED     4242',
  '  TCP    127.0.0.1:87800        0.0.0.0:0              LISTENING       9999',
].join('\r\n');
check('端口解析只认精确匹配', parsePidsOnPort(sample, 8780).join(',') === '4242',
  parsePidsOnPort(sample, 8780).join(','));
const closedPort = await new Promise((resolve) => {
  const probe = http.createServer();
  probe.listen(0, '127.0.0.1', () => {
    const { port } = probe.address();
    probe.close(() => resolve(port));
  });
});
await delay(50);
check('关掉的端口判为不通', (await isPortListening(closedPort, '127.0.0.1', 300)) === false);

// ── 11. 静态结构（防回归：死代码 / 断链）──────────────────────────────────
group('11. 静态结构');

const SRC = path.join(ROOT, 'src');
const modules = fs.readdirSync(SRC).filter((name) => name.endsWith('.mjs'));
const graph = new Map();
for (const name of modules) {
  const source = fs.readFileSync(path.join(SRC, name), 'utf8');
  graph.set(name, [...source.matchAll(/from '\.\/([^']+)'/g)].map((match) => match[1]));
}
const missing = [...graph].flatMap(([name, deps]) => deps
  .filter((dep) => !modules.includes(dep))
  .map((dep) => `${name} → ${dep}`));
check('没有指向已删模块的 import', missing.length === 0, missing.join(', '));

// 入口在 src/ 之外，从它们引用的 src 模块起步做可达性。
const reachable = new Set();
const queue = [];
for (const entry of ['bin/serve.mjs', 'bin/control.mjs', 'control/panel.mjs']) {
  const file = path.join(ROOT, entry);
  if (!fs.existsSync(file)) continue;
  const source = fs.readFileSync(file, 'utf8');
  for (const match of source.matchAll(/from '\.\.\/src\/([^']+)'/g)) queue.push(match[1]);
}
while (queue.length) {
  const name = queue.pop();
  if (reachable.has(name) || !graph.has(name)) continue;
  reachable.add(name);
  for (const dep of graph.get(name)) queue.push(dep);
}
const orphans = modules.filter((name) => !reachable.has(name));
check('每个 src 模块都从入口可达（死模块=0）', orphans.length === 0, orphans.join(', '));

const sources = new Map(modules.map((name) => [name, fs.readFileSync(path.join(SRC, name), 'utf8')]));

/**
 * 导入卫生：**每条 import 的符号都要在本文件里真的用到，且确实被对方导出**。
 *
 * ⚠ 2026-10-22 拆 doctor.mjs 时真实发生过两次：删掉 `import { vram }`（stop 还在用）、
 *   删掉整行 `import { readPoolMemory, rememberPool }`（rememberPool 还在用）。
 *   `node --check` 只查语法、不管标识符，所以两次都能过语法检查，
 *   直到运行到那一行才 ReferenceError —— 而它们是**启动/停止路径**，只在真机暴露。
 * ⇒ 把这道闸做成静态检查，拆分模块时手滑会在这里当场拦住。
 */
const IMPORT_RE = /import\s+(?:(\w+)\s*,?\s*)?(?:\{([^}]*)\})?\s*from\s+'([^']+)'/g;
const NODE_BUILTINS = new Set(['fs', 'path', 'http', 'os', 'url', 'crypto', 'zlib', 'net', 'child_process']);
const unusedImports = [];
const unresolvedImports = [];
for (const [name, text] of sources) {
  // 去掉 import 行之后的「正文」：符号只在正文里出现才算被用
  const body = text.split('\n').filter((line) => !/^import\s/.test(line.trim())).join('\n');
  let match;
  IMPORT_RE.lastIndex = 0;
  while ((match = IMPORT_RE.exec(text))) {
    const def = match[1];
    const named = (match[2] ?? '').split(',')
      .map((part) => part.trim().split(/\s+as\s+/).pop())
      .filter(Boolean);
    for (const symbol of [def, ...named].filter(Boolean)) {
      const used = NODE_BUILTINS.has(symbol)
        ? new RegExp('\\b' + symbol + '\\.').test(body)
        : new RegExp('\\b' + symbol + '\\b').test(body);
      if (!used) unusedImports.push(`${name}: ${symbol}`);
      const from = match[3];
      if (!from.startsWith('./')) continue;
      const dep = sources.get(from.slice(2));
      if (!dep) continue;
      const exported = new RegExp('export\\s+(?:async\\s+)?(?:function|const|class|let|var)\\s+' + symbol + '\\b')
        .test(dep) || new RegExp('export\\s*\\{[^}]*\\b' + symbol + '\\b').test(dep);
      if (!exported) unresolvedImports.push(`${name} → ${from}: ${symbol}`);
    }
  }
}
check('src 里没有未使用的 import（拆分模块时删错行的自动版）',
  unusedImports.length === 0, unusedImports.join(', '));
check('import 的符号都在被导入模块里真的导出',
  unresolvedImports.length === 0, unresolvedImports.join(', '));

const consoleUsers = [...sources].filter(([, text]) => /console\.(log|info)\(/.test(text)).map(([name]) => name);
check('src 里不直接 console.log（统一走 log.mjs）', consoleUsers.length === 0, consoleUsers.join(', '));

const todoUsers = [...sources].filter(([, text]) => /TODO|FIXME|XXX/.test(text)).map(([name]) => name);
check('src 里没有 TODO/FIXME 空指令', todoUsers.length === 0, todoUsers.join(', '));


check('日志器仍是接口（createLogger 可调用）', typeof createLogger({ level: 'error', file: null }) === 'function');

// 收尾
for (const file of tmpFiles) { try { fs.unlinkSync(file); } catch { /* 已删 */ } }
process.exit(finish());
