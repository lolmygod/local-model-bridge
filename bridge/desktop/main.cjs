/**
 * Electron 主进程：窗口 + 内嵌控制面。业务逻辑一行都没有。
 *
 * ⚠ 界面只有一份 HTML：桌面窗口与浏览器兜底看的是同一个文件（浏览器那条路跑
 *   `node control/panel.mjs`），不会出现「网页上能点、应用里点不动」这种双份实现的偏差。
 *
 * ⚠ `frame: false` 无边框 + 自绘标题栏。有系统标题栏就会露出「这是个浏览器壳」的痕迹；
 *   代价是要补 `-webkit-app-region: drag` 与最小化/关闭 IPC（走 preload 的 contextBridge，
 *   不开 nodeIntegration）。
 */
'use strict';

const { app, BrowserWindow, ipcMain, shell } = require('electron');
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

/**
 * ⚠⚠⚠ 必须在一切之前清掉 ELECTRON_RUN_AS_NODE。
 *   设了它，electron.exe 就不当自己是 Electron，`require('electron')` 里没有 app，
 *   报「Cannot read properties of undefined (reading 'whenReady')」，
 *   栈里还挂着 `node:electron/js2c/node_init` —— 没有任何一个字指向这个环境变量。
 *   父进程设了会继承，所以启动器 spawn 时也要显式删掉，两条一起做才算封住。
 */
delete process.env.ELECTRON_RUN_AS_NODE;

/**
 * ⚠ GPU 进程在这台机器上是硬故障（exit_code=-1073741819 访问违例），连崩十几次后
 *   electron 自己 FATAL 退出。`app.disableHardwareAcceleration()` 只是**第二道**防线 ——
 *   真正管用的是启动器给的 `--disable-gpu` 命令行开关（那时 GPU 进程还没起）。
 *   两道都留着：直接从命令行跑 electron 时没有启动器那一层。
 */
app.disableHardwareAcceleration();
app.commandLine.appendSwitch('disable-gpu');
app.commandLine.appendSwitch('disable-gpu-compositing');
app.commandLine.appendSwitch('in-process-gpu');

/** ⚠ 找项目根不能写死相对层级：目录联接与真目录会让 __dirname 给出两种形状。按候选顺序探测。 */
const here = __dirname;
const roots = [path.resolve(here, '..', '..'), path.resolve(here, '..'), here];
const ROOT = roots.find((dir) => fs.existsSync(path.join(dir, 'bridge.config.json'))) ?? roots[0];

const LOG = path.join(ROOT, 'logs', 'launcher.log');
const say = (line) => {
  try {
    fs.mkdirSync(path.dirname(LOG), { recursive: true });
    fs.appendFileSync(LOG, `${new Date().toISOString()} ${line}\n`);
  } catch { /* 记不上就算了，不能拦住启动 */ }
};

/**
 * ⚠⚠⚠ 把 Electron 的全部落盘位置搬进项目，**一条都不许留在 C 盘**。
 *   起因：双击桌面启动器后 C 盘会出现 `%APPDATA%\<productName>`（默认 userData，
 *   Cache / Code Cache / GPUCache / Local Storage …），以及 cwd 下的 `logs\`
 *   （双击时 cwd 是桌面）。
 *   ⚠⚠ 顺序有硬约束：**必须在 app ready 之前**调 setPath。Chromium 会在 ready 阶段
 *   按这些路径初始化 profile，ready 之后再改已经太晚，**且不报任何错**。
 *   ⚠ 崩溃转储是唯一 setPath 管不动的 C 盘写入（位置由 Windows 的「本地转储」策略决定），
 *   只能用启动器的 `--disable-crash-reporter` 关掉。
 */
const DATA_DIR = path.join(ROOT, 'state', 'electron');
for (const [name, dir] of [
  ['userData', DATA_DIR],
  ['sessionData', path.join(DATA_DIR, 'session')],
  ['logs', path.join(ROOT, 'logs', 'electron')],
  ['cache', path.join(DATA_DIR, 'cache')],
  ['temp', path.join(DATA_DIR, 'temp')],
]) {
  try {
    // ⚠ setPath 对某些名字要求目录**必须已存在**，否则抛错。单个失败不该让应用起不来。
    fs.mkdirSync(dir, { recursive: true });
    app.setPath(name, dir);
  } catch (error) {
    say(`setPath(${name}) 失败: ${error.message}`);
  }
}

// ⚠ cwd 也要钉住：Electron 的部分内部逻辑与崩溃转储路径按 cwd 推导。
try { process.chdir(ROOT); } catch { /* 换不了就算了，日志路径已显式指定 */ }

process.on('unhandledRejection', (reason) => say(`未处理的 Promise 拒绝: ${reason?.message ?? reason}`));
process.on('uncaughtException', (error) => say(`未捕获异常: ${error?.message ?? error}`));

/**
 * ⚠ 自己记录自己的生死。
 *   启动器已经把 electron **detached** 出去（它不再是父进程、杀启动器不会带走窗口），
 *   代价就是启动器再也看不到退出码 —— 所以这条回执必须由应用自己写。
 *   比从父进程代写更可靠：不管谁把窗口关掉，这里都留得下痕迹。
 */
process.on('exit', (code) => say(`[electron 退出] code=${code}`));
app.on('before-quit', () => say('收到退出请求（before-quit）'));

let control = null;
let win = null;
let controlPort = null;

/**
 * 只允许一个实例：双击两次不该开出两个窗口。
 * 已经有一个在跑时，第二次启动把那个窗口唤到前台然后自己退出。
 * ⚠ 第二份就算起来了也不会坏事（它的控制面会 listen 失败，界面会指向第一份的控制面），
 *   但那会留下两个「关不干净」的进程 —— 不如直接挡住。
 */
if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => {
    /**
     * ⚠⚠⚠ 窗口已关、进程还在时（幽灵实例持有单实例锁），**必须重新开窗口**。
     *   踩过：`if (!win) return;` —— 窗口关掉后进程若因任何原因没退干净，
     *   用户再双击 exe 就是「毫无反应」：锁被幽灵持有 → 新实例 app.quit() →
     *   而这边什么都不做。用户看到的只有「exe 坏了，启动不了」，没有任何日志指向它。
     *   重新开窗比默默返回严格更好：真要有两个窗口也是可见的异常，
     *   而「点了没反应」是不可见的死局。
     */
    if (!win || win.isDestroyed()) {
      say('[WARN] 收到第二次启动但窗口不在（幽灵实例？）→ 重新开窗口');
      createWindow();
      return;
    }
    if (win.isMinimized()) win.restore();
    win.focus();
  });
}

/**
 * 控制面**内嵌在主进程里**，不起子进程。
 * 它本来就是「服务不在时唯一还活着的进程」，主进程天然满足；少一个进程就少一处
 * 端口轮询、日志重定向与生命周期管理，也少一处「面板没起来」的故障面。
 *
 * ⚠⚠ `controlPort` 必须**在 listen 成功之后**才赋值：界面拿它拼 fetch 的地址，
 *   提前赋值等于「控制面没起来、界面照样往那个端口发请求」——
 *   而那个端口上可能坐着**别的进程**（上一次没退干净的实例、手工跑的 panel.mjs），
 *   于是界面显示的是**别人的状态**，用户对着一个不认识的模型点启动。
 *   失败时保持 null，界面回落同源地址、探不到就如实显示「控制面不可达」。
 */
async function startControl() {
  const { loadConfig } = await import(pathToFileURL(path.join(ROOT, 'src', 'config.mjs')).href);
  const { config } = loadConfig([]);
  /**
   * 2026-12-19：兼容层已切到 Rust 桥（前门 8780 同时提供 /api/*）。
   * 这里不再内嵌 Node 控制面，否则它会抢 8781、且点「启动」会拉起 Node 桥，
   * 与正在运行的 Rust 桥争 8780 —— 用户看到的就是「点启动没反应」。
   * 界面直接连前门：controlPort 指向 server.port，控件全部由 Rust 桥应答。
   */
  controlPort = config.server.port;
  say(`控制面指向 Rust 桥 127.0.0.1:${controlPort}`);
}

function createWindow() {
  win = new BrowserWindow({
    width: 1280,
    height: 820,
    frame: false,
    resizable: false,
    maximizable: false,
    backgroundColor: '#101216',
    show: false,
    webPreferences: {
      preload: path.join(here, 'preload.cjs'),
      sandbox: false,
      contextIsolation: true,
      nodeIntegration: false,
    },
  });

  /**
   * ⚠⚠ 三条「窗口不该没出来」的路径都必须留下痕迹，否则故障形态是
   *   **日志里每一行都写着成功、进程活着、控制面在监听，就是看不到窗口** ——
   *   从用户那边看就是「双击没反应」，而没有任何一条日志指向它。
   */
  win.webContents.on('did-fail-load', (_event, code, desc, url) => say(`[FAIL] did-fail-load ${code} ${desc} ${url}`));
  win.webContents.on('render-process-gone', (_event, details) => say(`[FAIL] render-process-gone ${JSON.stringify(details)}`));
  win.webContents.on('preload-error', (_event, file, error) => say(`[FAIL] preload-error ${file} ${error?.message}`));

  win.loadFile(path.join(here, 'index.html'));
  // 正常路径：画好了再显示，避免先闪一下纯色背景。
  win.once('ready-to-show', () => {
    say('窗口首次绘制完成');
    if (!win.isDestroyed() && !win.isVisible()) win.show();
    /**
     * 界面截图（证据用）：`BRIDGE_PANEL_SHOT=<路径>` 启动时，等界面画好再抓一张。
     * ⚠ 为什么不用 PowerShell 截屏：本机 PowerShell 禁 `Add-Type`（P/Invoke 拿不到窗口矩形），
     *   而 renderer 自己 `capturePage()` 拿到的就是**内容本身**（没有窗口边框、不受缩放影响）。
     */
    const shot = process.env.BRIDGE_PANEL_SHOT;
    if (shot) {
      setTimeout(() => {
        win.webContents.capturePage().then((image) => {
          fs.writeFileSync(shot, image.toPNG());
          say(`[shot] ${shot}`);
        }).catch((error) => say(`[shot] 失败: ${error.message}`));
      }, Number(process.env.BRIDGE_PANEL_SHOT_DELAY ?? 2500));
    }
  });

  /**
   * ⚠⚠⚠ 兜底：**绝不允许「进程活着、控制面在跑、窗口永远不出现」这种终态。**
   *   实测踩到过：`show: false` + `ready-to-show` 这条路在某些环境下不触发
   *   （GPU 开关被强制关掉、窗口初次不绘制……），于是 `win.show()` 永远不被调用。
   *   判据在外面看是「双击 exe 没反应」，在日志里却是「控制面已监听」——
   *   最坏的一种失败：**所有自检都通过，用户什么都看不到**。
   *   所以显示窗口不依赖任何事件，2 秒没等到就自己出来；`ready-to-show` 只用来
   *   避免白闪（先画好再显示），不能用来决定「显不显示」。
   */
  const showAnyway = setTimeout(() => {
    if (!win || win.isDestroyed() || win.isVisible()) return;
    say('[WARN] 2 秒内没收到 ready-to-show，强制显示窗口');
    win.show();
  }, 2000);

  win.once('show', () => clearTimeout(showAnyway));
  win.on('closed', () => { clearTimeout(showAnyway); win = null; });
}

app.whenReady().then(async () => {
  try {
    await startControl();
  } catch (error) {
    // 控制面起不来也要出窗口 —— 界面上会显示「控制面不可达」，比一片空白强。
    say(`控制面启动失败: ${error.message}`);
  }
  createWindow();
  app.on('activate', () => { if (!BrowserWindow.getAllWindows().length) createWindow(); });
});

app.on('window-all-closed', async () => {
  // ⚠ 关窗口 ≠ 停服务：本地模型可能正被 Harness 用着。释放显存是界面上的显式动作。
  //   但控制面（连同悬空绑定看门狗）随窗口一起收，避免留下一个看不见的常驻进程。
  say('窗口已全部关闭 → 收控制面并退出');
  /**
   * ⚠⚠ `server.close()` 在还有 keep-alive 连接时**不回调** —— 直接 await 它就可能永远
   *   停在这里：窗口没了、进程活着、单实例锁被它持有。用户再双击 exe 就是「没反应」，
   *   而日志里最后一行是「窗口已全部关闭」，看不出任何异常。
   *   所以两件事都要做：① close 加超时；② quit 之后再挂一个硬兜底。
   */
  try {
    await Promise.race([
      control?.close(),
      new Promise((resolve) => { setTimeout(resolve, 2000); }),
    ]);
  } catch { /* 关不掉就随进程退出 */ }
  app.quit();
  // 兜底：quit 之后 3 秒还没退（有东西拦住退出流程）就硬退。
  // 本进程不持有必须保住的内存状态（全在盘上），硬退的代价只是少一次优雅收尾。
  setTimeout(() => {
    say('[WARN] quit 后 3 秒仍未退出 → 强制退出');
    process.exit(0);
  }, 3000).unref();
});

ipcMain.handle('win:minimize', () => win?.minimize());
ipcMain.handle('win:close', () => win?.close());
ipcMain.handle('shell:open', (_event, target) => shell.openPath(String(target)));
/** 控制面端口注入给界面，避免界面自己写死一份 —— 写死就是「第二来源」。 */
ipcMain.handle('control:port', () => controlPort);
