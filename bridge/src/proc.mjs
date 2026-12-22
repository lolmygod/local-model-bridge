/**
 * 进程与端口工具。
 *
 * ⚠⚠ 判活**只能用「端口通不通」**（net.connect）。这个项目为此在 Windows 上踩过三代错法，
 *   每一代都只让界面「点了没反应」而日志干干净净：
 *     · `process.kill(pid, 0)`      → 对已退出未回收的进程仍返回成功；
 *     · `spawnSync('taskkill')`     → 进程不存在与无权限都不产生 error 对象，恒判活；
 *     · `spawnSync('tasklist')`     → 某些执行环境直接 EBUSY 拒绝一切**同步**派生进程，连自己都判死。
 *
 * ⚠ 同理，本模块**一律不出现同步派生**：全部走异步 spawn。
 * ⚠ 每个 spawn/execFile 都必须带 `windowsHide: true` —— 目标程序若是控制台子系统
 *   （读取 PE 头可见 Subsystem=3，例如 nvidia-smi），漏了这个键会真的弹出一个黑窗口，
 *   而调用点如果处在轮询路径上，用户看到的就是「黑框不停闪」。
 */
import fs from 'node:fs';
import path from 'node:path';
import net from 'node:net';
import { spawn } from 'node:child_process';
import { ROOT } from './config.mjs';

/** 长驻子进程的日志滚动阈值（只留一份 .1）。理由见 spawnDetached。 */
const LOG_ROTATE_BYTES = 8 * 1024 * 1024;

/**
 * 结束一整棵进程树的超时。**不能沿用探测器那 4 s** —— 详由见 killPid。
 * 20 s 是「等驱动回收 5.7 GiB 显存 + 系统调度抖动」的实测上界再留一倍。
 */
const KILL_TREE_TIMEOUT_MS = 20_000;

/**
 * 轮询与退避共用的一把 sleep。
 * ⚠ 全项目只有这一份：控制面、模型加载回退、端口等待原先各写一遍内联 Promise，
 *   而「等多久」这类常量散在四处时，改一处忘一处的症状是**某条路径等得比别的短**，
 *   表现成随机超时 —— 没有任何一处报错。
 */
export const delay = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

/**
 * 跑一条命令，永不抛异常。超时/失败都归一到 `{ ok, code, stdout, stderr }`。
 * stdout 一律按 utf8 解；中文回执实际是 GBK 字节，会解码成乱码 ——
 * 所以调用方**只用退出码或 ASCII 标记判断成败**，永远不要拿回执文本做判据。
 *
 * ⚠ **不导出**：唯一的使用点是本文件里的 `pidsOnPort`。原先它带着 `export`，
 *   而「导出了没人 import」的死导出守门只看**跨文件**的 import 行，看不到本文件内部的使用 ——
 *   于是它被误判成死代码删掉过一次（2026-10-06，删除后 `killByPort` 立刻
 *   `ReferenceError: run is not defined`，端到端在**收尾那一步**才炸）。
 *   ⇒ 本文件内使用的工具函数一律不带 `export`；那条守门现在也会把
 *     「只在本文件内使用」单独标出来（要收回导出，不是删函数）。
 */
function run(command, args, { timeoutMs = 4000, cwd, stdin, env } = {}) {
  return new Promise((resolve) => {
    let child;
    try {
      /**
       * ⚠ 这里**不要** `detached: true`（2026-11-01 实测反直觉）。
       *
       *   `DETACHED_PROCESS` 的语义是「这个进程没有控制台」。看起来更干净，实际更糟：
       *   它自己的子进程（nvidia-smi、worker……）一旦需要控制台，系统就得**新分配一个**，
       *   而本机的默认终端是 **Windows Terminal** —— 于是屏幕上闪一个标签页出来。
       *   反过来 `CREATE_NO_WINDOW`（= `windowsHide`）是「给一个隐藏控制台」：
       *   子进程**继承**它，谁都不用新建，一个窗口都不会出现。
       *   从 bash 里跑不弹、从桌面跑就弹，差别就在父进程有没有那个（隐藏）控制台。
       */
      child = spawn(command, args, { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'], cwd, env });
    } catch (error) {
      resolve({ ok: false, code: null, stdout: '', stderr: String(error?.message ?? error) });
      return;
    }
    let stdout = '';
    let stderr = '';
    let settled = false;
    const finish = (result) => { if (!settled) { settled = true; resolve(result); } };
    const timer = setTimeout(() => { try { child.kill(); } catch { /* 已退出 */ } finish({ ok: false, code: null, stdout, stderr: 'timeout' }); }, timeoutMs);
    child.stdout.on('data', (chunk) => { stdout += chunk.toString(); });
    child.stderr.on('data', (chunk) => { stderr += chunk.toString(); });
    child.on('error', (error) => { clearTimeout(timer); finish({ ok: false, code: null, stdout, stderr: String(error?.message ?? error) }); });
    child.on('close', (code) => { clearTimeout(timer); finish({ ok: code === 0, code, stdout, stderr }); });
    try { child.stdin.end(stdin ?? ''); } catch { /* 子进程已死，走 close 分支 */ }
  });
}

/**
 * 端口上是否有人在应答。零派生、零歧义 —— 这是「进程是否活着」唯一可靠的判据。
 *
 * 连接失败/超时就返回 false；调用方若不能承受误判，必须再用状态文件或端点表交叉核对。
 */
export function isPortListening(port, host = '127.0.0.1', timeoutMs = 800) {
  if (!Number.isInteger(port) || port < 1 || port > 65535) return Promise.resolve(false);
  return new Promise((resolve) => {
    const socket = new net.Socket();
    let settled = false;
    const done = (alive) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(alive);
    };
    socket.setTimeout(timeoutMs);
    socket.once('connect', () => done(true));
    socket.once('timeout', () => done(false));
    socket.once('error', () => done(false));
    socket.connect(port, host);
  });
}

/**
 * 从 `netstat -ano` 的文本里挑出「占着这个端口」的 PID。**纯函数**，自检直接喂样本。
 *
 * ⚠⚠ 判据是「**本地地址的端口是它** + PID > 0」，**不是**「状态列写着 LISTENING」。
 *   2026-10-19 实测踩到：服务被 taskkill 打了个半死，监听 socket 落到 `CLOSED`
 *   而进程没退 —— `TCP 127.0.0.1:8780 0.0.0.0:0 CLOSED 7100`。
 *   此时 `isPortListening()`（connect 探测）仍然是 true，而按 LISTENING 过滤的这里
 *   返回空 ⇒ 两套判据互相矛盾，停止流程永远 stuck：**既认为端口被占，又找不到人杀**。
 *   后果不是报个错就算了 —— 前门活着 ⇒ 它体内的引擎看门狗 15 秒后把引擎复活，
 *   用户点「停止并释放显存」看到的是显存又满了。
 *   `TIME_WAIT` 与已建立连接的行 PID 恒为 0，天然被排除；只认本地端口，
 *   也排除了「外部地址恰好是这个端口」的连出行。
 */
export function parsePidsOnPort(output, port) {
  const pids = new Set();
  for (const line of String(output ?? '').split(/\r?\n/)) {
    const parts = line.trim().split(/\s+/);
    if (parts.length < 4) continue;
    if (!(parts[1] ?? '').endsWith(`:${port}`)) continue;
    const pid = Number.parseInt(parts[parts.length - 1], 10);
    if (Number.isInteger(pid) && pid > 0) pids.add(pid);
  }
  return [...pids];
}

/** 占用某端口的 PID 列表。取 netstat -ano 的最后一列 —— 表头语言会变，列位置不变。 */
async function pidsOnPort(port) {
  const result = await run('netstat', ['-ano']);
  if (!result.ok) return [];
  return parsePidsOnPort(result.stdout, port);
}

/**
 * 结束一个进程树。
 *
 * ⚠⚠ 三件事都不能省（2026-10-19 事故）：
 *   ① **超时要松**：`/T` 要连子进程一起收，而 27B 引擎退出时驱动回收 5.7 GiB 显存
 *      不是瞬时的。原先共用 `run()` 的 4 s 超时 —— 超时分支会 `child.kill()` **把
 *      taskkill 自己杀掉**，于是「引擎死了、前门还活着」：内部任务半途而废，
 *      而调用点只看到一句 ok=false 被丢弃。
 *   ② **结果要看**：原先 `await run(...)` 把返回值丢了，失败与成功长得一模一样。
 *   ③ **失败要兜底**：taskkill 拿不下（权限、句柄）就直接 TerminateProcess。
 * @returns {Promise<boolean>} 是否已把它结束（taskkill 成功或兜底成功）
 */
export async function killPid(pid) {
  const result = await run('taskkill', ['/PID', String(pid), '/T', '/F'], { timeoutMs: KILL_TREE_TIMEOUT_MS });
  if (result.ok) return true;
  try {
    process.kill(pid);
    return true;
  } catch {
    return false;
  }
}

/** 按端口精确停服：只关窗口不管用，外层 shell 退出后 node 子进程还留着占显存。 */
export async function killByPort(port) {
  const killed = [];
  for (const pid of await pidsOnPort(port)) {
    if (await killPid(pid)) killed.push(pid);
  }
  return killed;
}

/**
 * 等端口真的释放。
 * ⚠ `taskkill /F` 发出去 **≠** 进程已退出：内核还要回收句柄、释放显存、注销监听，
 *   通常几十到几百毫秒。立刻查必然还「在监听」，于是每次停止都误报
 *   「端口仍在监听，请手动确认残留进程」—— 用户会去任务管理器里翻一个不存在的进程。
 */
export async function waitPortFree(port, host = '127.0.0.1', timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!(await isPortListening(port, host, 300))) return true;
    await delay(250);
  }
  return !(await isPortListening(port, host, 300));
}

/**
 * ⚠ 这里曾有一个 `waitPortListening`（等端口**出现**）。它已被 `upstream.mjs` 的
 *   自建轮询取代 —— 那条路要在同一循环里同时看**引擎日志**（引擎报 FATAL 时端口
 *   永远不会出现，死等端口就是白等满 readyMs）。留着它只会让下一次改这块的人
 *   又去挑那个「看起来更正规」的封装。
 */

/**
 * 按可执行文件名结束进程 —— 只在「按端口没杀干净」时作为补刀。
 *
 * ⚠ 为什么需要补刀：外部引擎（ninfer-serve）与桥接**不在同一棵进程树**里
 *   （它是独立 spawn 的），而且它自己可能已经崩了但留下一个不监听端口的残留。
 *   只按端口杀会漏掉这种，表现为「显存没放掉、端口却是空的」——最难查的组合。
 */
export async function killByImage(imageName) {
  const result = await run('tasklist', ['/FI', `IMAGENAME eq ${imageName}`, '/FO', 'CSV', '/NH']);
  if (!result.ok) return [];
  const candidates = [];
  for (const line of result.stdout.split(/\r?\n/)) {
    const match = /^"([^"]+)","(\d+)"/.exec(line.trim());
    if (match && match[1].toLowerCase() === imageName.toLowerCase()) candidates.push(Number(match[2]));
  }
  const killed = [];
  for (const pid of candidates) {
    if (await killPid(pid)) killed.push(pid);
  }
  return killed;
}

/**
 * 按「端口 + 可执行文件」双条件找并结束进程。
 *
 * 只在端口明明可达、netstat/镜像名都收不到时兜底。PolyStrata 的 Python 前端在 worker
 * 死后会继续监听并答空模型列表，而本机 netstat 会偶发看不到 LISTEN；这两个条件一起
 * 足以认领本项目进程，又不会误伤其它 Python。
 */
export async function killByCommandLine({ port, exe }) {
  if (!Number.isInteger(port) || !exe) return [];
  const script = [
    "Get-CimInstance Win32_Process | Where-Object {",
    "  $_.CommandLine -and $_.CommandLine.Contains($env:BRIDGE_PORT)",
    "  -and $_.CommandLine.Contains($env:BRIDGE_EXE)",
    "} | ForEach-Object { $_.ProcessId }",
  ].join(' ');
  const result = await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
    timeoutMs: 15000,
    env: { ...process.env, BRIDGE_PORT: `--port ${port}`, BRIDGE_EXE: exe },
  });
  if (!result.ok) return [];
  const pids = result.stdout.split(/\s+/).map(Number)
    .filter((pid) => Number.isInteger(pid) && pid > 0 && pid !== process.pid);
  const killed = [];
  for (const pid of [...new Set(pids)]) {
    if (await killPid(pid)) killed.push(pid);
  }
  return killed;
}

/**
 * 拉起一个长驻子进程。
 *
 * ⚠ `detached + unref` 是必要条件但**不充分**：调用方一旦退出，Windows 在某些宿主下
 *   （IDE 终端、任务计划、agent 环境的 shell）会把整棵进程树一起回收，
 *   症状是「服务刚就绪、几秒后就没了」，日志戛然而止、连关停记录都没有。
 *   所以真正的持有者另有其人（桌面 exe 双击时父进程是 explorer.exe），
 *   命令行路径上则由调用方自己等到就绪再返回。
 *
 * ⚠ `logFile` 必须给长驻引擎用：`stdio: 'ignore'` 会把启动期报错**全部丢弃**，
 *   而引擎恰好在规划期就可能失败（130 ms、权重还没加载）—— 没有日志就只能靠
 *   手动复跑引擎抓现场（2026-10-05 实测被它拖了一轮）。给了 logFile，
 *   stdout/stderr 追加落盘；文件句柄在派生后由父进程侧关掉，子进程持有自己的。
 */
export function spawnDetached(execArgv, args, { cwd = ROOT, env = process.env, logFile, detached = true } = {}) {
  let stdio = 'ignore';
  let fd = null;
  if (logFile) {
    // ⚠ 滚动一次：这两个日志（引擎 stdout、服务 stderr）由**子进程自己**追加写，
    //   不接 log.mjs 的那套轮转，而它们是跨月积累的 —— 实测一轮调参就能写到 5 MB，
    //   长期跑下去会变成「几十 MB 的日志文件」而没有任何东西提示。
    //   只留一份 .1，够回溯最近一次启动的现场即可。
    try {
      if (fs.existsSync(logFile) && fs.statSync(logFile).size > LOG_ROTATE_BYTES) {
        fs.rmSync(`${logFile}.1`, { force: true });
        fs.renameSync(logFile, `${logFile}.1`);
      }
    } catch { /* 转不动就继续追加，不拦启动 */ }
    fs.mkdirSync(path.dirname(logFile), { recursive: true });
    fd = fs.openSync(logFile, 'a');
    stdio = ['ignore', fd, fd];
  }
  const child = spawn(execArgv, args, {
    cwd,
    /**
     * ⚠⚠ `detached: true` **必须留着** —— 它是「父进程（一次 CLI 调用 / 一次面板动作）结束后，
     *   服务还活着」的唯一保证。2026-11-01 试过去掉它（想顺便解决黑框），结果
     *   `control start` 一返回，serve.mjs 就被调用方的进程组回收 —— 8780 立刻不通，
     *   而日志最后一行是「看门狗已启动」，看不出任何异常。
     *
     * ⚠ 但它有个副作用要单独处理：`DETACHED_PROCESS` 的进程**没有控制台**，它 spawn 的
     *   CONSOLE 子进程就得自己申请一个 —— 默认终端是 Windows Terminal 时会闪。
     *   ⇒ 本进程内的子进程一律用 `windowsHide`（hidden console）；需要读显存的地方
     *   则绕开「子进程」这条路（`vram.mjs` 用 wscript 以隐藏窗口跑，零窗口）。
     *
     * ⚠⚠⚠ 2026-12-12：上面那条「本进程内的子进程一律用 windowsHide」**只对 windowsHide 生效的前提成立**——
     *   `DETACHED_PROCESS` 与 `CREATE_NO_WINDOW` 同时给时，**DETACHED 赢**，子进程等于「没有控制台」，
     *   于是它再拉起的 CONSOLE 子进程（Basalt 的 `.venv\Scripts\python.exe`）
     *   **自己申请一个** ⇒ 屏幕上出现一个 Windows Terminal 窗口，里面刷 `[server] ...` 日志。
     *   判据：`Get-Process WindowsTerminal` 里有 `StartTime` 与引擎启动同秒、标题是那个 python 路径的窗口。
     *   ⇒ **引擎那一层传 `detached: false`**（它的父进程 serve.mjs 是长驻的，不需要脱离）；
     *     只有「必须活过调用方」的那一次 spawn（serve.mjs 自己）才用 detached。
     */
    detached,
    stdio,
    windowsHide: true,
    env,
  });
  child.unref();
  if (fd !== null) fs.closeSync(fd);
  return child;
}

async function isSea() {
  try {
    const sea = await import('node:sea');
    return sea.isSea();
  } catch {
    return false;
  }
}

/**
 * 解析「谁来跑下一段 Node」。
 *
 * ⚠⚠ 打包成 exe 之后 `process.execPath` **就是那个 exe 自己**，
 *   `spawn(process.execPath, [...])` 会变成「启动器拉起启动器」——
 *   递归每层都在等一个永远不会就绪的端口，日志里同一句话高频重复而 PID 递增。
 *   Electron 是同一个坑的第二形态：主进程里 process.execPath 是应用 exe，
 *   不带 `ELECTRON_RUN_AS_NODE=1` 去 spawn 它，得到的是**再开一个窗口**，不是跑脚本。
 *
 * ⇒ 规则只有一条：**永远不把「正在跑的这个程序」当解释器**，除非它确实是普通 node。
 *   项目自带的 `runtime/node/node.exe` 是主力档位，所以 Electron 那条岔路根本不需要走。
 *
 * ⚠ 结果写回环境变量：否则每一层（启动器 → 控制面 → 服务）都会各自再猜一次，
 *   而猜错的那次就是递归的起点。
 */
export async function resolveNode() {
  const candidates = [
    ['环境变量 LOCAL_MODEL_NODE', process.env.LOCAL_MODEL_NODE],
    ['当前进程', !(await isSea()) && !process.versions.electron ? process.execPath : null],
    ['项目自带', path.join(ROOT, 'runtime', 'node', 'node.exe')],
    ['PATH', 'node'],
  ];
  for (const [from, exec] of candidates) {
    if (!exec) continue;
    if (exec !== 'node' && !fs.existsSync(exec)) continue;
    process.env.LOCAL_MODEL_NODE = exec;
    return { from, exec };
  }
  throw new Error('找不到可用的 node 解释器。把一份 node.exe 放到 runtime/node/ 下，或设置 LOCAL_MODEL_NODE。');
}
