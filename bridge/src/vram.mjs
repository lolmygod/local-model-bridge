/**
 * 物理显存读数（nvidia-smi）。只报告，不推理。
 *
 * ⚠ 不用 `llama.getVramState()` 那类后端估算：Vulkan 上它把**共享内存**也算进预算，
 *   实测网关占着模型时 nvidia-smi 只剩 1289 MiB，而它报 7123 MB —— 高估五倍有余。
 *   面板与 /health 要的是物理事实。
 *
 * ⚠⚠⚠ **为什么要绕经 wscript 而不是直接 spawn nvidia-smi**（2026-11-01 三次实测换来的）：
 *
 *   `nvidia-smi` 是 CONSOLE 子系统程序，而调用它的进程（桥服务、Electron）**没有控制台**
 *   （`detached: true` 的进程按定义就没有），于是系统得给它**新分配一个**控制台 ——
 *   本机的默认终端是 **Windows Terminal**，分配就会在屏幕上闪一个标签页。
 *   试过且**都不行**的两条路：
 *     · `windowsHide: true` —— 对「父进程本来就没有控制台」这种情况不生效，照样闪；
 *     · `detached: true`（DETACHED_PROCESS）—— 更糟，明确告诉系统「它不需要控制台」，
 *       于是子进程更理直气壮地去申请一个。
 *
 *   ⇒ 唯一稳的是**不走「有窗口的控制台」这条路**：让 `wscript.exe`（GUI 子系统，本身不弹）
 *     以 `Run(cmd, 0, True)` 起 `cmd /c nvidia-smi > 文件`，窗口样式 0 = 隐藏。
 *     实测零 `OpenConsole`、零 `WindowsTerminal`，代价是每次多 ~150 ms（有 3 s 缓存兜着）。
 *
 * 判据：改这里之后要采样验证 —— 读显存期间不出现 `OpenConsole` / `WindowsTerminal`，
 * 且读数与手动跑 `nvidia-smi` 一致。
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { ROOT } from './root.mjs';

const CACHE_MS = 3000;
const PROBE_TIMEOUT_MS = 8000;
let cache = { at: 0, value: null };

/** 落盘位置：服务在跑时由 `vram()` 写，界面侧只读。 */
const CACHE_FILE = () => path.join(ROOT, 'state', 'vram.json');
const STATE_DIR = () => path.join(ROOT, 'state');

/**
 * @param {{cacheMs?: number}} [options]
 * @returns {Promise<{usedMb: number, totalMb: number, freeMb: number}|null>} null = 读不到
 */
export async function vram({ cacheMs = CACHE_MS } = {}) {
  if (Date.now() - cache.at < cacheMs) return cache.value;
  const value = await probeHidden();
  cache = { at: Date.now(), value };
  if (value) remember(value);
  return value;
}

/** 用 wscript 以「隐藏窗口」跑一次 nvidia-smi，结果经临时文件取回。 */
function probeHidden() {
  return new Promise((resolve) => {
    const dir = STATE_DIR();
    const stamp = `${process.pid}-${Date.now().toString(36)}`;
    const outFile = path.join(dir, `vram-${stamp}.txt`);
    const vbsFile = path.join(dir, `vram-${stamp}.vbs`);
    // 0 = 隐藏窗口；True = 等它跑完（wscript 自己是 GUI 子系统，不会弹任何东西）。
    const cmd = `cmd /c nvidia-smi --query-gpu=memory.used,memory.total --format=csv,noheader,nounits > "${outFile}" 2>nul`;
    const cleanup = () => {
      try { fs.rmSync(vbsFile, { force: true }); } catch { /* 保洁失败不影响读数 */ }
      try { fs.rmSync(outFile, { force: true }); } catch { /* 同上 */ }
    };
    try {
      fs.mkdirSync(dir, { recursive: true });
      // ⚠ VBS 里的双引号要写成两个（`""`），且文件必须是纯 ASCII/单字节编码。
      fs.writeFileSync(vbsFile, `CreateObject("WScript.Shell").Run "${cmd.replace(/"/g, '""')}", 0, True\r\n`, 'latin1');
    } catch {
      resolve(null);
      return;
    }
    const child = spawn('wscript.exe', [vbsFile], { windowsHide: true, stdio: 'ignore' });
    const timer = setTimeout(() => {
      try { child.kill(); } catch { /* 已退出 */ }
      cleanup();
      resolve(null);
    }, PROBE_TIMEOUT_MS);
    child.on('error', () => { clearTimeout(timer); cleanup(); resolve(null); });
    child.on('close', () => {
      clearTimeout(timer);
      let value = null;
      try {
        const [used, total] = fs.readFileSync(outFile, 'utf8').trim().split(/[,\s]+/).map((n) => Number.parseInt(n, 10));
        // 格式随驱动版本变化，读不到就返回 null —— 读不到显存不该被当成「服务挂了」。
        if (Number.isFinite(used) && Number.isFinite(total) && total > 0) {
          value = { usedMb: used, totalMb: total, freeMb: total - used };
        }
      } catch { /* 文件没生成：驱动不可用或超时 */ }
      cleanup();
      resolve(value);
    });
  });
}

/** 把读数落盘（含时间戳）。写失败不影响任何判断。 */
export function remember(value) {
  try {
    fs.mkdirSync(path.dirname(CACHE_FILE()), { recursive: true });
    fs.writeFileSync(CACHE_FILE(), JSON.stringify({ ...value, at: new Date().toISOString() }), 'utf8');
  } catch { /* 记不上就算了 */ }
}

/**
 * 只读落盘读数 —— 界面侧优先用它（不 spawn 任何进程）。
 *
 * @returns {{usedMb: number, totalMb: number, freeMb: number, at: string, ageSec: number}|null}
 */
export function vramRemembered() {
  try {
    const saved = JSON.parse(fs.readFileSync(CACHE_FILE(), 'utf8'));
    if (!Number.isFinite(saved?.usedMb) || !Number.isFinite(saved?.totalMb)) return null;
    const ageSec = Math.max(0, Math.round((Date.now() - Date.parse(saved.at)) / 1000));
    return { ...saved, ageSec: Number.isFinite(ageSec) ? ageSec : null };
  } catch {
    return null;
  }
}
