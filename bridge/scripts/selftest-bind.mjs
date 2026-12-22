#!/usr/bin/env node
/**
 * Harness 绑定层自检：在**临时 profile** 上跑真实的 install / uninstall。
 *
 * ⚠ 全程不碰用户真正的那份 cordis.patch.yml —— 用临时目录当 profile，验完删掉。
 *   这一层的正确性只能靠「真写出去再逐字节读回来」证明，读代码看不出它会不会
 *   把用户的字段啃薄（反复开关 → 没有存档就按兜底值写 → 比原值简 → 越还原越少）。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHarnessLink } from '../src/harness.mjs';
import { createReporter } from './lib/assert.mjs';

/** 逐条印出来（项少，全印更有说服力）；计数与退出码在 `lib/assert.mjs`。 */
const { check, finish } = createReporter({ title: '绑定层自检', verbose: true });

const SANDBOX = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-bind-'));
const PROFILE_DIR = path.join(SANDBOX, 'profiles', 'desktop');
fs.mkdirSync(PROFILE_DIR, { recursive: true });
const PATCH = path.join(PROFILE_DIR, 'cordis.patch.yml');
const STATE = path.join(SANDBOX, 'state.json');
const FALLBACK = { provider: 'deepseek-account', model: 'deepseek-flash', reasoningEffort: 'max' };

/** 带用户注释与无关条目的真实形状 —— 行操作必须原样保留它们。 */
const ORIGINAL = [
  '# 我的 patch 层，注释不能被抹掉',
  '- id: agent-default-model',
  '  name: "@deepseek-ai/dsh-agent-default-model"',
  '  config:',
  '    provider: deepseek-account',
  '    model: deepseek-flash',
  '    reasoningEffort: max',
  '- id: ui-settings',
  '  name: "@deepseek-ai/dsh-client-ui-settings"',
  '  config:',
  '    enabled: true',
  '- id: my-own-thing',
  '  config:',
  '    foo: bar',
  '',
].join('\n');
fs.writeFileSync(PATCH, ORIGINAL);

const link = createHarnessLink({ stateFile: STATE, fallback: FALLBACK, profileDir: PROFILE_DIR });
const ROUTE = {
  routeId: 'local', modelId: 'qwen3.5-4b', displayName: 'Qwen3.5 4B 本地',
  baseUrl: 'http://127.0.0.1:8780/v1', contextWindow: 16384, maxTokens: 4096, token: 'local-model-bridge',
};

process.stdout.write('\nHarness 绑定层\n');

{
  const before = link.status('local');
  check('初始：未注册', before.registered === false && before.active === false);
  check('初始：读得出默认 provider', before.defaultProvider === 'deepseek-account');
}

{
  const result = link.install(ROUTE);
  check('install 报告已改动', result.changed === true);
  const text = fs.readFileSync(PATCH, 'utf8');
  check('写入了路由条目', text.includes('- id: llm-pi-ai'));
  check('⚠ 路由带 Authorization 头（缺了整条路由直接废）', /Authorization: "Bearer local-model-bridge"/.test(text));
  check('路由带 baseURL', text.includes('http://127.0.0.1:8780/v1'));
  check('⚠ 显式声明 reasoningEfforts', text.includes('reasoningEfforts: false'));
  check('默认模型切到本地', /provider: local/.test(text) && /model: qwen3\.5-4b/.test(text));
  check('⚠ 用户注释原样保留', text.startsWith('# 我的 patch 层，注释不能被抹掉'));
  check('⚠ 无关条目原样保留', text.includes('- id: my-own-thing') && text.includes('foo: bar'));
  check('生成了备份', fs.readdirSync(PROFILE_DIR).some((entry) => entry.startsWith('cordis.patch.yml.bak-')));
  const state = link.status('local');
  check('status: active（三件事全对）', state.active === true, JSON.stringify(state));
  check('status: 认得出带鉴权头', state.authed === true);
}

{
  const again = link.install(ROUTE);
  check('⚠ 重复 install 幂等（不重复写、不重复备份）', again.changed === false, JSON.stringify(again));
  const state = JSON.parse(fs.readFileSync(STATE, 'utf8'));
  check('⚠ 原值只存一次，且存的是原值不是本地值',
    state.defaultEntry?.some((line) => line.includes('deepseek-account')), JSON.stringify(state.defaultEntry));
}

{
  const result = link.uninstall({ routeId: 'local' });
  check('uninstall 报告已改动', result.changed === true);
  const after = fs.readFileSync(PATCH, 'utf8');
  check('⚠⚠ 逐字节还原成原文（反复开关不会啃薄用户配置）', after === ORIGINAL,
    after === ORIGINAL ? '' : `\n--- 期望 ---\n${JSON.stringify(ORIGINAL)}\n--- 实际 ---\n${JSON.stringify(after)}`);
  check('还原走的是存档', result.source === '存档', result.source);
}

{
  // ⚠⚠ 关键取舍：只有当默认模型还指着我们时才动它。
  //   否则重复 stop 会把用户自己改过的配置反复「还原」一遍。
  fs.writeFileSync(PATCH, ORIGINAL.replace('model: deepseek-flash', 'model: 用户自己改的模型'));
  const result = link.uninstall({ routeId: 'local' });
  const text = fs.readFileSync(PATCH, 'utf8');
  check('⚠⚠ 默认模型已不指向我们时，一行都不动', result.changed === false && text.includes('model: 用户自己改的模型'),
    text.split('\n').filter((line) => line.includes('model:')).join(' | '));
}

{
  // 没有存档时的兜底：兜底值必须能表达全部字段，否则会把 reasoningEffort 抹掉
  const stateFile = path.join(SANDBOX, 'none.json');
  const link2 = createHarnessLink({ stateFile, fallback: FALLBACK, profileDir: PROFILE_DIR });
  fs.writeFileSync(PATCH, ORIGINAL);
  link2.install(ROUTE);
  fs.rmSync(stateFile, { force: true });   // 模拟存档丢失
  const result = link2.uninstall({ routeId: 'local' });
  const text = fs.readFileSync(PATCH, 'utf8');
  check('无存档时兜底还原仍保留 reasoningEffort', text.includes('reasoningEffort: max'));
  check('无存档时来源标为「配置兜底」', result.source === '配置兜底', result.source);
}

{
  /**
   * ⚠⚠ 多模型坑（实测中招）：默认模型已指向**另一个本地路由**（如 local-27b）时
   *   再 install 4B —— 旧判据「provider !== route.routeId」会把它当原值存档；
   *   随后卸载把「还原」写成 local-27b，而那时路由条目已整条删除 —— 默认指向
   *   一条不存在的路由，请求全失败（界面上看不到、却又在用的最坏状态）。
   *   修法：存档与还原的判据都按**全部本地路由**判断（localRouteIds）。
   */
  const ROUTE_4B = { ...ROUTE, routeId: 'local-4b', modelId: 'qwen3.5-4b', displayName: 'Qwen3.5 4B 本地' };
  const ROUTE_27B = { ...ROUTE, routeId: 'local-27b', modelId: 'qwen3.8-27b', displayName: 'Bonsai2 27B 本地', contextWindow: 73728, maxTokens: 26432 };
  const multiState = path.join(SANDBOX, 'multi.json');
  const linkM = createHarnessLink({ stateFile: multiState, fallback: FALLBACK, profileDir: PROFILE_DIR });
  fs.writeFileSync(PATCH, ORIGINAL.replace('provider: deepseek-account', 'provider: local-27b').replace('model: deepseek-flash', 'model: qwen3.8-27b'));
  linkM.install(ROUTE_4B, [ROUTE_4B, ROUTE_27B]);
  // 未存档时 state 文件根本不会写出 —— 它的不存在本身就是「没存档」的证据。
  check('⚠⚠ 默认已指向另一个本地路由时不存档（存了就会在卸载时「还原」成本地）',
    !fs.existsSync(multiState));
  const r = linkM.uninstall({ routeId: 'local-4b', localRouteIds: ['local-4b', 'local-27b'] });
  const txt = fs.readFileSync(PATCH, 'utf8');
  check('⚠⚠ 卸载时默认指向任何本地路由都被还原为兜底（不留悬空默认）',
    txt.includes('provider: deepseek-account') && !/provider: local-/.test(txt),
    txt.split('\n').filter((line) => line.includes('provider:')).join(' | '));
  check('⚠⚠ 该场景来源标为「配置兜底」', r.source === '配置兜底', r.source);
}

{
  /**
   * ⚠ 历史脏档（上面那个 bug 的既有产物）：存档里已经是本地路由 ——
   *   还原时必须弃用它、按兜底写，否则等于把 bug 再放回 patch 里。
   */
  const dirtyState = path.join(SANDBOX, 'dirty.json');
  const linkD = createHarnessLink({ stateFile: dirtyState, fallback: FALLBACK, profileDir: PROFILE_DIR });
  fs.writeFileSync(PATCH, ORIGINAL);
  linkD.install(ROUTE);
  // 手工把存档污染成本地路由（模拟旧版本遗留）
  const st = JSON.parse(fs.readFileSync(dirtyState, 'utf8'));
  st.defaultEntry = st.defaultEntry.map((line) => line
    .replace('provider: deepseek-account', 'provider: local-27b')
    .replace('model: deepseek-flash', 'model: qwen3.8-27b'));
  fs.writeFileSync(dirtyState, JSON.stringify(st));
  linkD.uninstall({ routeId: 'local', localRouteIds: ['local', 'local-27b'] });
  const txt = fs.readFileSync(PATCH, 'utf8');
  check('⚠⚠ 脏档（存档值本身是本地路由）被弃用、按兜底还原',
    txt.includes('provider: deepseek-account') && !/provider: local-/.test(txt),
    txt.split('\n').filter((line) => line.includes('provider:')).join(' | '));
}

{
  // 半成品状态：写了 provider 却没有 Authorization —— 必须与「完全没注册」区分开
  fs.writeFileSync(PATCH, [
    '- id: llm-pi-ai', '  name: "@deepseek-ai/dsh-llm-pi-ai"', '  config:', '    providers:',
    '      local:', '        displayName: X', '        api: openai-completions', '',
  ].join('\n'));
  const state = link.status('local');
  check('⚠ 半成品状态：registered=true 但 authed=false',
    state.registered === true && state.authed === false, JSON.stringify(state));
  check('⚠ 半成品状态不报 active（否则界面给出乐观的假象）', state.active === false);
}

{
  const missing = createHarnessLink({ stateFile: STATE, fallback: FALLBACK, profileDir: path.join(SANDBOX, 'no-such-profile') });
  const state = missing.status('local');
  check('patch 文件不存在时如实报告不可用', state.available === false && Boolean(state.reason));
}

{
  /**
   * ── 两个模型「分开对应」：一条 `llm-pi-ai` 里并列两个 provider。
   *
   * ⚠ 这一层是唯一会改用户 Harness 配置的地方，而「多写一个 provider」带来的风险是
   *   **结构性的**：写坏了不是报错，而是 Harness 读到一个畸形路由。
   *   所以这里必须真写出去再读回来验，包括「卸载会不会只删一半」。
   */
  fs.writeFileSync(PATCH, ORIGINAL);
  fs.rmSync(STATE, { force: true });
  const link3 = createHarnessLink({ stateFile: STATE, fallback: FALLBACK, profileDir: PROFILE_DIR });
  const base = 'http://127.0.0.1:8780/v1';
  const R27 = {
    routeId: 'local-27b', modelId: 'qwen3.8-27b', displayName: 'Bonsai2 27B 本地',
    baseUrl: base, contextWindow: 73728, maxTokens: 8192, token: 'local-model-bridge',
  };
  const R4 = {
    routeId: 'local-4b', modelId: 'qwen3.5-4b', displayName: 'Qwen3.5 4B 本地',
    baseUrl: base, contextWindow: 20480, maxTokens: 8192, token: 'local-model-bridge',
  };

  link3.install(R27, [R27, R4]);
  const both = fs.readFileSync(PATCH, 'utf8');
  check('⚠ 两个 provider 并列写进同一条 llm-pi-ai', both.includes('local-27b:') && both.includes('local-4b:'));
  check('⚠ 两个模型各自声明自己的上下文与上限（不互相覆盖）',
    both.includes('contextWindow: 73728') && both.includes('contextWindow: 20480'));
  check('⚠ 每条 provider 都带自己的 Authorization（缺一条那条就废）',
    (both.match(/Authorization: "Bearer /g) ?? []).length === 2);
  check('默认模型指向当前加载的那个', /provider: local-27b/.test(both) && /model: qwen3.8-27b/.test(both));
  check('用户的注释与无关条目仍然原样', both.includes('# 我的 patch 层') && both.includes('foo: bar'));
  check('幂等：重复 install 不再改写也不再备份', link3.install(R27, [R27, R4]).changed === false);

  // ⚠ 只给了「别人」时自己不能消失 —— 那会变成「默认指向一条列表里看不见的路由」
  link3.install(R27, [R4]);
  check('⚠ allRoutes 里没有自己时，自己仍在（默认指向的那条不能是隐形的）',
    fs.readFileSync(PATCH, 'utf8').includes('local-27b:'));

  // 老调用点（不知道名册）行为不变：只写自己
  fs.writeFileSync(PATCH, ORIGINAL);
  link3.install(R27);
  const single = fs.readFileSync(PATCH, 'utf8');
  check('不传名册时只写自己（老调用点行为不变）',
    single.includes('local-27b:') && !single.includes('local-4b:'));

  // 卸载必须整条拿掉，且逐字节还原
  fs.writeFileSync(PATCH, ORIGINAL);
  link3.install(R27, [R27, R4]);
  link3.uninstall({ routeId: 'local-27b' });
  const after = fs.readFileSync(PATCH, 'utf8');
  check('⚠ 卸载后整条路由消失（不会留下半个 provider）', !after.includes('llm-pi-ai'));
  check('⚠⚠ 双路由卸载后仍逐字节还原成原文', after === ORIGINAL, JSON.stringify(after.slice(0, 80)));
}

fs.rmSync(SANDBOX, { recursive: true, force: true });

process.exit(finish());
