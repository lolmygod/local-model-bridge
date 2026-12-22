#!/usr/bin/env node
/**
 * 常驻服务入口：先起占位 HTTP → 加载模型 → 预热 → 换真服务 → 处理信号。
 *
 * ⚠ 顺序上的三条硬约束：
 *   ① **先 listen 再加载**。反过来会让「服务可达但一收到请求就崩」—— 探针以为服务活着，
 *      第一条消息就把它打挂。这里改成：写 loading 状态 → 起占位 HTTP（503 + loading）
 *      → 加载模型 → 预热 → 关占位 → 真服务监听同一个端口。
 *   ② 状态文件的写/清时序见 src/status.mjs。
 *   ③ 单个请求的异常绝不能升级成进程退出，见下面的进程级兜底。
 */
import { loadConfig, loadAllProfiles, USAGE } from '../src/config.mjs';
import { createLogger } from '../src/log.mjs';
import { createEngine } from '../src/engine.mjs';
import { vram } from '../src/vram.mjs';
import { createServer, createLoadingServer } from '../src/http.mjs';
import { writeRun, clearRun, isStopping } from '../src/status.mjs';
import { linkFromConfig } from '../src/harness.mjs';
import { createWatchdog } from '../src/watchdog.mjs';

const { config, help } = loadConfig(process.argv.slice(2));
if (help) {
  process.stdout.write(USAGE);
  process.exit(0);
}

/**
 * 名册：这台服务能提供的**全部**模型（当前这个 + 其它剖面）。
 * 有了它 `/v1/models` 才报得出两个，客户端点名另一个时也才认得出、能给明确拒绝。
 *
 * ⚠ 取不到就退化成空名册（等于旧行为：只声明当前模型），**绝不能因此起不来服务** ——
 *   另一个剖面配置写坏了，不该连累当前这个。这是「多一个数据源」必须付的保险费：
 *   它带来的是列表更全，不是启动的必要条件。
 */
const allProfiles = (() => {
  try {
    return loadAllProfiles(process.argv.slice(2)).allProfiles ?? [];
  } catch (error) {
    return [];
  }
})();

const log = createLogger({ level: config.runtime.logLevel, file: config.runtime.logFile });
if (!allProfiles.length) log('名册为空：只声明当前模型（另一个剖面的配置可能不可用）');

// ⚠ 状态写在最前面：加载 4 GB 权重要 20–60 秒，这期间控制面必须能读到「加载中」，
//   否则用户点了启动只能看到「已停止」，盯一个说没在跑的面板等半分钟。
writeRun(config, { pid: process.pid, state: 'loading', port: config.server.port, startedAt: new Date().toISOString() });
log(`启动中… 模型 ${config.model.id}，端口 ${config.server.port}`);

/**
 * ⚠ 外部注入的 `--require` hook 会**改写文件系统调用**，而这件事在日志里完全不可见。
 *   实测：agent 宿主通过 `NODE_OPTIONS` 注入的 safe-delete shim 按「单轮累计删除次数」
 *   限流（阈值 50），服务的「删文件」于是稳定失败，错误长相是一个陌生的
 *   `[safe-delete][SAFE_DELETE_BULK_CONFIRM_REQUIRED]` —— 不知道有这层注入就无从查起。
 *   把它作为启动事实写下来，一次就够。
 *   （该 hook 只在带 `CODEBUDDY_SESSION_ID` 之类变量的宿主里生效；用户双击 exe 起服务时没有。）
 */
log(`NODE_OPTIONS: ${String(process.env.NODE_OPTIONS ?? '').trim() || '（空）'}`);

/**
 * 长驻进程的自保规则 —— 敢吞掉未捕获异常是有前提的，别照搬到别处：
 *   · 本进程**不持有必须保住的内存状态**（pid、状态、日志、绑定全在盘上，重启一份就恢复）；
 *   · **失联立刻可见**（控制面每 2 秒轮询一次状态）。
 * 满足这两条，活着严格优于消失。反例：持有未落盘任务的进程绝不能这么干。
 *
 * ⚠ 兜底路径上**不能调用会失败的东西**：catch 里做的事通常更复杂（补详情、顺带清理、
 *   再查一次状态），而它们此刻运行在一个已被证明会出错的环境里。历史上正是
 *   「catch 里再读一次状态 → 二次抛错 → 未捕获拒绝 → 进程消失」把整个面板搞成过一片空白。
 */
process.on('unhandledRejection', (reason) => {
  try { log.error(`未处理的 Promise 拒绝: ${reason?.message ?? reason}`); } catch { /* 兜底路径上不再调用别的东西 */ }
});
process.on('uncaughtException', (error) => {
  try { log.error(`未捕获异常: ${error?.message ?? error}`); } catch { /* 同上 */ }
});

const placeholder = createLoadingServer({ config, log, vram });
await new Promise((resolve, reject) => {
  placeholder.once('error', reject);
  placeholder.listen(config.server.port, config.server.host, resolve);
});
log(`端口 ${config.server.port} 已监听（加载中），开始载入模型…`);

let engine = null;
let server = null;
let watchdog = null;
let shuttingDown = false;

async function shutdown(reason) {
  if (shuttingDown) return;
  shuttingDown = true;
  // 看门狗必须第一个停：它活着就会在 engine.dispose() 关引擎的当口判定「引擎死了」
  // 并触发重启 —— 那会把一次正常的关停变成「关了又起」。
  watchdog?.stop();
  log(`收到 ${reason}，开始关停…`);
  try {
    // 顺序不能换：① 先摘状态文件，对外立刻就是「已停止」；② 解绑；③ 关端口；④ 释放显存。
    clearRun(config);
    // ⚠ 解绑要放在服务里也做一遍：`taskkill /F` 走 TerminateProcess，JS 处理器一个都不运行，
    //   那种情况下只能靠常驻的控制面看门狗兜底；而正常关停时这一段就把状态收拾干净。
    try {
      linkFromConfig(config).uninstall({
        routeId: config.harness.routeId,
        localRouteIds: allProfiles.map((entry) => entry.config?.harness?.routeId).filter(Boolean),
      });
    } catch { /* 没有 patch 文件就算了，绝不让保洁拦住关停 */ }
    await server?.close();
    await engine?.dispose();
  } catch (error) {
    log.error(`关停出错（忽略，进程即将退出）: ${error.message}`);
  }
  process.exit(0);
}

process.on('SIGINT', () => { shutdown('SIGINT'); });
process.on('SIGTERM', () => { shutdown('SIGTERM'); });

try {
  engine = await createEngine(config, log);
  // 预热由引擎自己做（新件启动期就 warmup 完了），桥这边不再有第二条生成路径要预热。
  await new Promise((resolve) => {
    placeholder.closeAllConnections?.();
    placeholder.close(resolve);
  });
  /**
   * ⚠ `onUpstreamDown` 传的是**函数引用**而不是值：看门狗在本行之后才创建
   *   （见下面 `engine.kind === 'external'` 段），而且引擎可能被看门狗自己换成新实例 ——
   *   闭包保证拿到的永远是当前那个。
   */
  server = createServer({
    engine, getEngine: () => engine, config, log, vram, allProfiles,
    onShutdown: (reason) => { shutdown(reason); },
    onUpstreamDown: () => watchdog?.kick(),
  });
  await server.listen();
  writeRun(config, { state: 'running' });
  const status = engine.status();
  log(`就绪 | 后端 ${status.backend} | 上下文 ${status.contextSize} tokens`
    + ` | 池 ${status.pool?.resident ?? '?'}（引擎实测）| 模型 ${status.modelFile}`);
  log(`模型已挂到 http://${config.server.host}:${config.server.port}/v1`);

  /**
   * 引擎看门狗：只给 external 引擎装（现在只有这一种）。引擎是**被本服务拉起的子进程**，
   * 它自己会死
   * （2026-10-13 实测：长会话第 8 个请求上抛出 frontier 异常后进程退没），
   * 死了之后桥接还活着但每个请求都 connection refused —— 用户侧就是「会话突然全断」。
   * 详见 src/watchdog.mjs 顶部的事故记录与四条设计约束。
   */
  if (engine.kind === 'external') {
    watchdog = createWatchdog({
      endpoint: { host: config.server.host, port: config.model.serve.port },
      log,
      /**
       * ⚠⚠ 「用户要求停止」期间看门狗必须闭嘴（2026-10-19 事故，详见 watchdog.mjs probe）。
       *   停止是**另一个进程**（控制面 / 桌面 exe）发起的，它先杀引擎、再杀本进程；
       *   中间只要隔了一拍探活，这边就会把「被收掉的引擎」当成意外死亡并重启 ——
       *   显存掉下去又满回来，而两边日志都写着成功。
       *   意图文件由 control.mjs 的 stop 在动手之前写下，stop 成功时清掉；
       *   失败则留着（语义「直到下一次显式启动」），由下一次 start 清。
       */
      gate: () => !isStopping(config),
      onDeath: async () => {
        try {
          // 重新走一遍完整的启动路径（含显存降档阶梯与池记忆）——
          // 引擎死掉之后显存格局可能也变了，照搬旧 argv 有可能起不来。
          engine = await createEngine(config, log);
          return { restarted: true };
        } catch (error) {
          return { restarted: false, detail: error.message };
        }
      },
    });
    watchdog.start();
  }
} catch (error) {
  log.error(`启动失败: ${error.message}`);
  // 已经拉起的引擎要收干净：否则它会占着显存活到下一次启动，而端口是空的（最难查的组合）。
  try { await engine?.dispose(); } catch { /* 保洁失败不掩盖真错 */ }
  clearRun(config);
  placeholder.closeAllConnections?.();
  placeholder.close();
  process.exit(1);
}
