/**
 * SEA 启动器脚本（构建时注入进 exe 里执行）。
 *
 * ⚠⚠ 全脚本**不许碰 stdout/stderr**：产物被设成 GUI 子系统，双击时根本没有控制台，
 *   往一个不存在的控制台写东西会让 Node 在**启动阶段**就崩掉。所有输出一律落盘；
 *   出错必须让人看得见，所以兜底弹一个系统对话框 —— GUI 进程既没控制台、
 *   也不能直接弹 Win32 消息框，只能绕道 .vbs 交给 Windows Script Host。
 *
 * ⚠ 它**不再需要解析「谁来跑下一段 Node」**：项目里自带 runtime/node/node.exe，
 *   而孙子进程（控制面 → 推理服务）由 src/proc.mjs 的 resolveNode 统一解析。
 *   启动器自己只负责一件事：把 Electron 用正确的 cwd 与开关拉起来。
 *
 * ⚠ 只有改本文件才必须重建启动器；desktop/、src/、control/ 都由磁盘实时加载。
 */
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');

const ROOT = __ROOT__;
const LOG_DIR = path.join(ROOT, 'logs');

const say = (line) => {
  try {
    fs.mkdirSync(LOG_DIR, { recursive: true });
    fs.appendFileSync(path.join(LOG_DIR, 'launcher.log'), `${new Date().toISOString()} ${line}\n`);
  } catch { /* 记日志失败不能阻止启动 */ }
};

/**
 * ⚠⚠ 必须 chdir 回项目根，**在任何 spawn 之前**（子进程继承 cwd）。
 *   双击时 cwd 是「桌面」或「用户目录」，而 Electron 的崩溃转储路径、Chromium 的
 *   一堆内部路径都按 cwd 推导 —— 于是桌面会长出 `logs\` 这类目录。实测踩过。
 */
try { process.chdir(ROOT); } catch (error) { say(`chdir 失败: ${error.message}`); }

/**
 * ⚠ .vbs 内容必须纯 ASCII：wscript 与 cmd.exe 一样按**字节偏移**读文件，
 *   非 ASCII 会把脚本打散（代码页切换前读到的字节被当成乱码命令）。
 */
function alertBox(text) {
  const vbs = path.join(LOG_DIR, 'alert.vbs');
  const safe = String(text).replace(/"/g, "'").replace(/[\r\n]+/g, ' ');
  try {
    fs.writeFileSync(vbs, `MsgBox "${safe}", 48, "local-model-bridge"\r\n`);
    spawn('wscript.exe', [vbs], { detached: true, stdio: 'ignore', windowsHide: true }).unref();
  } catch { /* 连弹窗都失败就只能留日志了 */ }
}

const electron = path.join(ROOT, 'node_modules', 'electron', 'dist', 'electron.exe');
if (!fs.existsSync(electron)) {
  say(`[FAIL] electron missing: ${electron}`);
  alertBox('桌面应用尚未构建。请在项目目录运行：node build/build-app.mjs');
  process.exit(1);
}

/**
 * ⚠⚠⚠ 必须从子进程环境里**删掉** ELECTRON_RUN_AS_NODE。
 *   设了它，electron.exe 就不当自己是 Electron、而是一个纯 node 运行时：
 *   `require('electron').app` 是 undefined，主进程直接死在
 *   「Cannot read properties of undefined (reading 'whenReady')」，
 *   栈里还挂着 `node:electron/js2c/node_init` —— 没有任何一个字指向这个环境变量。
 *   父进程设了会继承，所以这里删的是我们**自己**的 process.env。
 */
delete process.env.ELECTRON_RUN_AS_NODE;
const childEnv = { ...process.env };
delete childEnv.ELECTRON_RUN_AS_NODE;
delete childEnv.NODE_OPTIONS;

/**
 * ⚠⚠ 必须显式给的开关，缺一个窗口就起不来：
 *   `--disable-gpu --disable-gpu-compositing --in-process-gpu`
 *     这台机器的 GPU 进程会直接崩（exit_code=-1073741819 访问违例），
 *     连崩十几次后 electron 自己 FATAL 退出。主进程里调 disableHardwareAcceleration()
 *     **不够** —— 它在 GPU 进程起来之后才生效，而崩的就是那个进程。必须命令行先关。
 *   `--disable-crash-reporter`
 *     用户要求「任何文件都不许生成在 C 盘」，而崩溃转储是**唯一一处应用侧管不住**的
 *     写入（位置由 Windows 的「本地转储」策略决定，app.setPath 改不动它）。
 *     ⚠ 只有「本来就不崩」时才安全地关：转储对排查崩溃有用。
 */
const FLAGS = ['--disable-gpu', '--disable-gpu-compositing', '--in-process-gpu', '--disable-crash-reporter'];

say('--- launcher start');
const child = spawn(electron, [...FLAGS, path.join(ROOT, 'desktop')], {
  // ⚠⚠⚠ 这里**绝不能**加 `windowsHide: true`。
  //   它由 Windows 的 `STARTF_USESHOWWINDOW` + `nShowWindow = SW_HIDE` 实现，而这个
  //   初始显示状态会被子进程**继承到它自己的第一个窗口上** —— 于是 Electron 一切正常
  //   （控制面在监听、`ready-to-show` 触发、`win.show()` 也调了），窗口就是不出来。
  //   实测：`windowsHide: true` → `tasklist /v` 的窗口标题是「暂缺」；
  //         去掉它        → 标题是「本地模型」，窗口正常显示。
  //   ⚠ 这一条只针对 GUI 子进程。nvidia-smi / netstat / taskkill / node.exe 全都是
  //     控制台子系统，那几处**必须**保留 windowsHide，否则会闪黑框。
  windowsHide: false,
  // ⚠⚠ `detached: true` + `unref()`：**启动器是启动器，不是父进程。**
  //   不脱离的话，任务管理器里结束 `LocalModelBridge.exe`、或宿主回收整棵进程树，
  //   都会**连窗口一起带走** —— 表现是「用得好好的，窗口自己没了」。
  //   脱离之后窗口独立存活；退出码改由 electron 自己写进 launcher.log（见 desktop/main.cjs）。
  //   （`detached` 只设 DETACHED_PROCESS / 新进程组，不碰窗口显示状态，与上面那条互不干扰。）
  detached: true,
  stdio: 'ignore',
  env: childEnv,
  cwd: ROOT,
});
child.once('error', (error) => {
  say(`[FAIL] electron spawn: ${error.message}`);
  alertBox(`桌面程序启动失败：${error.message}`);
});
// spawn 错误是异步事件；真正的就绪证据仍是主进程随后写下的「窗口首次绘制完成」。
say(`[OK] electron spawned pid=${child.pid}（已请求派生并脱离，启动器即刻退出）`);
child.unref();

/**
 * ⚠ 启动器不再等 electron，所以它**看不到退出码** —— 代价换来了「窗口不被父进程带走」。
 *   退出码改由 electron 自己写（`desktop/main.cjs` 的 `[electron 退出] code=`）。
 *   ⇒ 读日志的规矩：
 *     · 只有 `--- launcher start` + `[OK] electron spawned pid=…` 后面什么都没有
 *       → electron **根本没起来**（被杀软拦了、node_modules 里缺 electron）。
 *     · 出现 `控制面已监听` / `窗口首次绘制完成` → 应用起来了。
 *     · 出现 `[electron 退出] code=…` → 它自己退了，紧邻的 `before-quit` 会说明是谁要求的。
 */
