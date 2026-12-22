#!/usr/bin/env node
/**
 * 控制面 HTTP 服务：给桌面窗口（以及浏览器兜底）提供状态查询与开关动作。
 *
 * ⚠ 这里**不实现任何启停逻辑**，只把动作转给 src/control.mjs —— 与命令行同一份实现。
 *   两份实现必然漂移，表现为「界面上能点、命令行能跑，但两者行为不同」。
 *
 * ⚠ 长驻进程的三条自保规则（被一次真实崩溃逼出来的）：
 *   ① 单个请求的异常绝不能升级成进程退出：统一 catch 成一条 500，再挂进程级兜底；
 *   ② ⚠ 错误处理的兜底路径上**不能调用会失败的东西** —— catch 里做的事通常更复杂
 *      （补详情、顺带清理、再查一次状态），而它们此刻运行在一个已被证明会出错的环境里；
 *   ③ 保洁操作一律吞掉：清陈旧状态、清旧备份失败最多留点垃圾，抛出去却会让正事整体失败。
 *   敢这么做的前提：本进程不持有必须保住的内存状态（全在盘上），且失联立刻可见
 *   （窗口每 2 秒轮询一次）。满足这两条，活着严格优于消失。
 *
 * ⚠ 悬空绑定看门狗在这里，不在推理服务里。`taskkill /F` 走 TerminateProcess，
 *   Node 的 JS 处理器一个都不会运行（exit 事件、信号、finally 全部跳过），
 *   所以「进程一停就解绑」这件事只能由**另一个常驻进程**做。控制面正好是那个进程。
 */
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig, loadAllProfiles, ROOT } from '../src/config.mjs';
import { pathnameOf, sendJson, sendText } from '../src/httpx.mjs';
import { probe } from '../src/status.mjs';
import { linkFromConfig } from '../src/harness.mjs';
import { payloadOf, startLocalModel, stopLocalModel, bindHarness, unbindHarness, bindWorkbuddy, unbindWorkbuddy, switchProfile } from '../src/control.mjs';

const WATCHDOG_INTERVAL_MS = 5000;
const LOG_TAIL_LINES = 120;

const ACTIONS = {
  start: startLocalModel,
  stop: stopLocalModel,
  bind: bindHarness,
  unbind: unbindHarness,
  // WorkBuddy 侧（v21）：接入/移除它的模型条目。与 Harness 的绑定是两件独立的事。
  'bind-workbuddy': bindWorkbuddy,
  'unbind-workbuddy': unbindWorkbuddy,
};

/**
 * @param {object} ctx `{ config, file }`
 * @param {(line:string)=>void} [ctx.log] 控制面自己的日志出口（可选）
 */
export function createControlServer(ctx, onLine) {
  const { config } = ctx;
  // 控制面是长驻进程：每个动作都现读唯一配置文件，避免切换后仍操作旧剖面。
  const live = () => {
    const loaded = loadAllProfiles(ctx.file ? ['--config', ctx.file] : []);
    return { ...ctx, config: loaded.config, file: loaded.file, allProfiles: loaded.allProfiles };
  };

  async function handle(req, res) {
    const pathname = pathnameOf(req);

    /**
     * 界面就在这里发出去 —— 桌面窗口与浏览器看的是**同一份 HTML**。
     * ⚠ 这条路由不是可选项：独立跑控制面时它承诺了「浏览器打开它即可」，
     *   少了它那句承诺就是空话（浏览器会拿到 404）。
     *   浏览器里 `window.bridge` 不存在，界面自动退回同源地址，正是靠这一点走通。
     */
    if (req.method === 'GET' && (pathname === '/' || pathname === '/index.html')) {
      const file = path.join(ROOT, 'desktop', 'index.html');
      if (!fs.existsSync(file)) return sendJson(res, 404, { error: '界面文件缺失' });
      return sendText(res, 200, 'text/html; charset=utf-8', fs.readFileSync(file));
    }

    /**
     * ⚠ 交给 payloadOf 的必须是**带 allProfiles 的那份 ctx**。
     *   界面靠 `profiles` 渲染模型下拉 —— 少了它下拉是空的、切换按钮恒禁用，
     *   而接口本身一切正常（面板能报状态、能启动），故障表现成「界面上少了点东西」，
     *   没有任何一处报错。本层已经算过 allProfiles，顺手带上即可。
     */
    if (req.method === 'GET' && pathname === '/api/status') {
      return sendJson(res, 200, await payloadOf(live()));
    }

    /**
     * 切换剖面。**单独一条路由，不走下面的通用 ACTIONS 表** ——
     * 那个表的每个动作签名都是 `(ctx, emit)`，而切换还需要一个「切到谁」的参数；
     * 硬塞进 ctx 会让「上下文」变成「隐式参数袋」，是这类接口最容易长歪的地方。
     *
     * 目标用 query 传：`POST /api/switch?profile=bonsai2-27b`
     */
    if (req.method === 'POST' && pathname === '/api/switch') {
      const current = live();
      const { allProfiles } = current;
      const name = new URL(req.url, 'http://x').searchParams.get('profile') ?? '';
      const target = allProfiles.find((entry) => entry.name === name);
      if (!target) {
        return sendJson(res, 400, {
          error: `未知剖面: ${name}`,
          available: allProfiles.map((entry) => entry.name),
        });
      }
      const lines = [];
      const result = await switchProfile(
        { ...current, config: target.config, allProfiles },
        (line) => lines.push(line),
      );
      return sendJson(res, result.ok ? 200 : 500, { ok: result.ok, profile: name, lines });
    }

    if (req.method === 'POST' && pathname.startsWith('/api/')) {
      const action = ACTIONS[pathname.slice('/api/'.length)];
      if (!action) return sendJson(res, 404, { error: `未实现的端点: POST ${pathname}` });
      const lines = [];
      /**
       * ⚠ 这里同样必须是**带 allProfiles 的那份 ctx**（与上面 `/api/status` 同一个坑）。
       *   少了它，`start` / `bind` 只知道当前这一个剖面 —— 写进 Harness 的路由就只有一条，
       *   于是「桌面 exe 点启动」与「命令行 bind」写出来的结果不一样：
       *   前者会把另一个模型从 Harness 的下拉里抹掉，而没有任何报错。
       */
      const result = await action(live(), (line) => lines.push(line));
      return sendJson(res, result.ok ? 200 : 500, { ok: result.ok, lines });
    }

    if (req.method === 'GET' && pathname === '/api/log') {
      // ⚠ 只认**受控的固定集合**，绝不接收调用方给的任意路径 ——
      //   否则这个端点就成一台「任意开文件」的机器。
      const which = new URL(req.url, 'http://x').searchParams.get('which');
      const allowed = {
        service: config.runtime.logFile,
        launcher: path.join(ROOT, 'logs', 'launcher.log'),
        control: path.join(ROOT, 'logs', 'control.log'),
      };
      const file = allowed[which];
      if (!file || !fs.existsSync(file)) return sendJson(res, 404, { error: '日志不存在' });
      const tail = fs.readFileSync(file, 'utf8').split('\n').slice(-LOG_TAIL_LINES).join('\n');
      return sendJson(res, 200, { path: file, tail });
    }

    return sendJson(res, 404, { error: `未实现的端点: ${req.method} ${pathname}` });
  }

  const server = http.createServer((req, res) => {
    handle(req, res).catch((error) => {
      // ⚠ 兜底路径只做最朴素的事：把已经拿到的错误写出去。
      //   这里绝不能再调 payloadOf / probe —— 它们刚刚证明过会失败。
      try {
        if (!res.headersSent) sendJson(res, 500, { error: String(error?.message ?? error) });
        else res.end();
      } catch { /* 连兜底都失败还有进程级那层 */ }
    });
  });

  /**
   * ⚠ 只在「绑定确实生效中、而服务确实不在」时才动手。
   *   不能用「没探到就修」的写法 —— 服务**正在加载**那段时间端口本来就还没应答，
   *   那种写法会把一次正常的启动拆掉。这里用的是偏正向的判据：
   *   `active === true`（路由在 + 带鉴权头 + 默认模型还指着我们）才认为是悬空。
   */
  function startWatchdog() {
    setInterval(async () => {
      try {
        const current = live();
        if ((await probe(current.config)).state !== 'stopped') return;
        const link = linkFromConfig(current.config);
        const localRouteIds = current.allProfiles.map((entry) => entry.config?.harness?.routeId).filter(Boolean);
        if (!localRouteIds.some((routeId) => link.status(routeId).active)) return;
        const result = link.uninstall({ routeId: current.config.harness.routeId, localRouteIds });
        if (result.changed) onLine?.(`服务已停但绑定仍在，已自动解绑（按${result.source}还原）`);
      } catch (error) {
        // 看门狗自己绝不能把控制面带下去。它失败最多让绑定多挂一会儿。
        onLine?.(`看门狗异常（忽略）: ${error?.message ?? error}`);
      }
    }, WATCHDOG_INTERVAL_MS).unref?.();
  }

  const listen = () => new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(config.control.port, config.control.host, () => {
      startWatchdog();
      resolve(server.address());
    });
  });

  const close = () => new Promise((resolve) => {
    server.closeAllConnections?.();
    server.close(() => resolve());
  });

  /**
   * 只暴露两个生命周期动作。**故意不返回 `server`** —— 调用方（Electron 主进程、
   * 独立运行那条路）都只用这两个；给出句柄等于把「可以直接关服务器」变成许可，
   * 而关它的正路是 `close()`（它还要断连接）。
   */
  return { listen, close };
}

/**
 * 独立运行 = 「浏览器兜底」那条路：`node control/panel.mjs`，然后浏览器开控制面地址。
 * ⚠ 进程级兜底只在这里装 —— 被 Electron 主进程内嵌时，主进程有自己的那一套。
 */
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const write = (line) => {
    process.stdout.write(`${line}\n`);
    try { fs.appendFileSync(path.join(ROOT, 'logs', 'control.log'), `${new Date().toISOString()} ${line}\n`); } catch { /* 记不上就算了 */ }
  };
  process.on('unhandledRejection', (reason) => write(`未处理的 Promise 拒绝: ${reason?.message ?? reason}`));
  process.on('uncaughtException', (error) => write(`未捕获异常: ${error?.message ?? error}`));

  const { config, file } = loadConfig(process.argv.slice(2));
  createControlServer({ config, file }, write).listen()
    .then(() => write(`控制面已监听 http://${config.control.host}:${config.control.port}（浏览器打开它即可）`))
    .catch((error) => { write(`控制面启动失败: ${error.message}`); process.exitCode = 1; });
}
