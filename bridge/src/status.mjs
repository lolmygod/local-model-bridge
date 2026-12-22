/**
 * 服务状态：跨进程唯一的事实来源。
 *
 * 推理服务与控制面是两个进程，所以「它活着吗、在干什么」只能落盘 + 探活两件事合起来看。
 *
 * ⚠ 两处时序极易搞反，两处都会让界面撒谎：
 *   ① **写要早**：加载 4 GB 权重要 20–60 秒，这期间端口还没监听（服务先起占位 HTTP）。
 *      若等就绪后才写状态文件，用户点了启动只能读到「已停止」，盯着一个说没在跑的面板等半分钟。
 *   ② **清要早**：退出时若先释放显存（要几秒）再清状态文件，这几秒里端口已关、文件还在，
 *      控制面会把「正在退出」读成「正在加载」。顺序是：清状态文件 → 关端口 → 释放显存。
 *
 * ⚠ 三态判定靠「端口通不通 + /health 说什么」两件事，**不掺 pid** ——
 *    pid 是状态文件里最不可靠的字段（进程一崩文件还在，pid 一旦被回收还会指向别的进程）。
 */
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { isPortListening } from './proc.mjs';

const RUN_FILE = 'serve.json';

const runPath = (config) => path.join(config.runtime.stateDir, RUN_FILE);

/** 读状态文件；不可读一律当「没有」。 */
export function readRun(config) {
  try {
    return JSON.parse(fs.readFileSync(runPath(config), 'utf8'));
  } catch {
    return null;
  }
}

/** 浅合并写入：没传的字段保留原值（启动那次写的 startedAt 就靠这条保住）。 */
export function writeRun(config, patch) {
  const file = runPath(config);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const current = readRun(config) ?? {};
  fs.writeFileSync(file, `${JSON.stringify({ ...current, ...patch }, null, 2)}\n`);
}

/** 保洁操作：删不掉最多留一份陈迹，抛出去却会让「正当的事」整体失败。 */
export function clearRun(config) {
  try { fs.rmSync(runPath(config), { force: true }); } catch { /* 留到下次 */ }
}

/**
 * 「用户要求停止」的跨进程意图文件。
 *
 * ⚠ 为什么需要它（2026-10-19 事故）：停止动作发生在**控制面进程**，而引擎看门狗
 *   活在**服务进程**里。控制面「按端口杀进程」一旦没杀干净（见 proc.mjs pidsOnPort
 *   的说明），服务进程还活着 ⇒ 它把刚被收掉的引擎当成「意外死亡」，
 *   15 秒后自动重启 —— 用户点「停止并释放显存」，看着显存掉下去又满回来。
 *   ⇒ 停止意图必须能被看门狗读到，而且必须**先于**杀引擎落地。
 *
 * ⚠ 语义是「直到下一次显式启动」，不是 TTL：
 *   · stop 成功 → 由 stop 清掉（服务已死，标记只是垃圾）；
 *   · stop 失败（前门没杀干净）→ **必须留着**，否则看门狗立刻复活引擎，用户永远停不下来；
 *   · 下一次 start 开头清掉 —— 用户要跑，看门狗就该重新上班。
 *   用 TTL 会让「stop 失败」在过期后自动变成「引擎复活」，那是最坏的默认。
 */
const STOP_FILE = 'stopping.json';

const stopPath = (config) => path.join(config.runtime.stateDir, STOP_FILE);

export function markStopping(config, reason = '') {
  try {
    fs.mkdirSync(path.dirname(stopPath(config)), { recursive: true });
    fs.writeFileSync(stopPath(config), `${JSON.stringify({ at: new Date().toISOString(), reason }, null, 2)}\n`);
  } catch { /* 写不下就退化成旧行为，至少别拦住停止本身 */ }
}

export function clearStopping(config) {
  try { fs.rmSync(stopPath(config), { force: true }); } catch { /* 留到下一次 start */ }
}

export function isStopping(config) {
  try { return fs.existsSync(stopPath(config)); } catch { return false; }
}

/**
 * 持久偏好：**用户显式表达过的选择**，跨会话生效（与"运行状态"是两回事 ——
 * 那个随进程生死，这个随用户意愿）。
 *
 * 现在只有一项：`harnessAutoBind`。动机（v21 实测场景）：用户手动解绑 Harness
 * 之后（"我暂时不用它"），下一次点「启动本地模型」不该悄悄替他绑回来 ——
 * 否则界面上的"解绑"按钮变成一次性的摆设。手动绑定会把偏好复位。
 *
 * ⚠ 只由**显式动作**更新（CLI / 界面的 bind / unbind）；`stop` 里的顺带解绑
 * （uninstallQuietly）与看门狗**不碰它** —— 那些是保洁，不是用户意愿。
 */
const PREF_FILE = 'bind-preference.json';

const prefPath = (config) => path.join(config.runtime.stateDir, PREF_FILE);

/** 读偏好；文件缺失 / 读坏一律按默认（true = 启动时自动绑定 Harness）。 */
export function readPreference(config) {
  try {
    const data = JSON.parse(fs.readFileSync(prefPath(config), 'utf8'));
    return { harnessAutoBind: data?.harnessAutoBind !== false };
  } catch {
    return { harnessAutoBind: true };
  }
}

/** 浅合并写入（与 writeRun 同规）。 */
export function writePreference(config, patch) {
  const file = prefPath(config);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify({ ...readPreference(config), ...patch }, null, 2)}\n`);
}

/** GET /health。读不到（超时、非 JSON、连接被拒）一律返回 null。 */
function fetchHealth(config, timeoutMs = 1500) {
  const { host, port } = config.server;
  return new Promise((resolve) => {
    const req = http.get(`http://${host}:${port}/health`, { timeout: timeoutMs }, (res) => {
      let text = '';
      res.on('data', (chunk) => { text += chunk; });
      res.on('end', () => { try { resolve(JSON.parse(text)); } catch { resolve(null); } });
    });
    req.on('error', () => resolve(null));
    req.on('timeout', () => { req.destroy(); resolve(null); });
  });
}

/**
 * 三态：
 *   端口不通                        → stopped（顺手清陈迹，否则下一次轮询又读到同一个假状态）
 *   端口通 + /health.status = 'ok'  → running
 *   端口通 + 其它                    → loading（占位服务在应答，模型还在读权重）
 *
 * @returns {Promise<{state: 'stopped'|'loading'|'running', health: object|null, pid: number|null, startedAt: string|null}>}
 */
export async function probe(config) {
  const run = readRun(config);
  if (!(await isPortListening(config.server.port, config.server.host))) {
    if (run) clearRun(config);
    return { state: 'stopped', health: null, pid: null, startedAt: null };
  }
  const health = await fetchHealth(config);
  return {
    state: health?.status === 'ok' ? 'running' : 'loading',
    health,
    pid: run?.pid ?? null,
    startedAt: run?.startedAt ?? null,
  };
}
