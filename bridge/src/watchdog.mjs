/**
 * 引擎看门狗：**引擎死掉的时候，让会话有机会活下来**。
 *
 * 为什么需要它（2026-10-13 实测事故）：27B 引擎在一条长 agentic 会话的第 8 个请求上
 * 抛出 `forced-token sequence frontier is invalid`（HTTP 500）后**进程直接退没** ——
 * 桥接还活着，但此后每个请求都是 connection refused，用户的会话就这样死了，
 * 而界面上只看得到「已停止」。手动重启要 30–60 秒（重新加载 5.68 GiB 权重），
 * 中间用户能做的只有干等。
 *
 * 四条设计约束：
 *   ① **有界**。每次「一条命」内最多 `maxRestarts` 次、全程最多 `maxTotalRestarts` 次，
 *      且有最小间隔 —— 反复崩溃的引擎不能被无限重启成抖动源；上限打满就明说；
 *   ② **两次判定**。单次探活失败就重启，会把「引擎正忙」误杀成「引擎死了」；
 *      连续两次失败才认定死亡；
 *   ③ **恢复再待命**。引擎自己活过来（比如用户手动重启）后，计数归零重新待命 ——
 *      看门狗防的是「死了没人管」，不是「死了就永远不管」；
 *   ④ **不拦启动**。看门狗在引擎就绪之后才启动；关停路径上 `stop()` 必须立刻安静。
 *
 * ⚠ 它只对 external 剖面有意义：内置（4B）引擎就在本进程里，进程死了什么都留不下。
 */
import { isPortListening } from './proc.mjs';

/**
 * 看门狗的决策纯函数（自检直接喂样本，不碰定时器与进程）。
 *
 * @param {{alive: boolean, fails: number, restarts: number, totalRestarts: number,
 *          lastRestartAt: number, gaveUp: boolean, now: number,
 *          maxRestarts: number, maxTotalRestarts: number, minGapMs: number}} state
 * @returns {{action: 'recover'|'none'|'declare-dead'|'wait'|'gave-up', patch: object}}
 *   `recover`     活过来了：连续失败/本轮重启/放弃标记一起归零；
 *   `none`        第一次失败：只记数，不动手（等第二次确认）；
 *   `declare-dead`连续第二次失败：呼叫方记录并执行重启；
 *   `wait`        已死但距上次重启太近：这一拍只等；
 *   `gave-up`     已死且重启预算用尽：只告警一次，之后不再重启。
 */
function watchdogDecide(state) {
  const {
    alive, fails, restarts, totalRestarts, lastRestartAt, gaveUp, now,
    maxRestarts, maxTotalRestarts, minGapMs,
  } = state;
  if (alive) return { action: 'recover', patch: { fails: 0, restarts: 0, gaveUp: false } };
  if (fails < 1) return { action: 'none', patch: { fails: fails + 1 } };
  if (gaveUp) return { action: 'gave-up', patch: {} };
  if (totalRestarts >= maxTotalRestarts || restarts >= maxRestarts) {
    return { action: 'gave-up', patch: { gaveUp: true } };
  }
  if (now - lastRestartAt < minGapMs) return { action: 'wait', patch: {} };
  return { action: 'declare-dead', patch: {} };
}

/**
 * @param {object} options
 * @param {number} [options.intervalMs] 探活间隔（默认 15 s）
 * @param {number} [options.maxRestarts] 一条命内自动重启次数上限（默认 3）
 * @param {number} [options.maxTotalRestarts] 全程重启总上限（默认 10）
 * @param {number} [options.minGapMs] 两次重启之间的最小间隔（默认 60 s）
 * @param {() => Promise<boolean>} [options.check] 「引擎还活着吗」；默认按端口探活
 * @param {() => boolean} [options.gate] 「现在适合判定吗」；返回 false 时**整拍跳过**
 * @param {() => Promise<{restarted: boolean, detail?: string}>} options.onDeath 重启尝试
 * @param {Function} options.log
 * @param {{host: string, port: number}} options.endpoint 探活目标
 */
export function createWatchdog({
  intervalMs = 15000,
  maxRestarts = 3,
  maxTotalRestarts = 10,
  minGapMs = 60000,
  check,
  gate,
  onDeath,
  log,
  endpoint,
}) {
  let timer = null;
  let fails = 0;
  let restarts = 0;
  let totalRestarts = 0;
  let lastRestartAt = 0;
  let gaveUp = false;
  let busy = false;

  const state = () => ({ fails, restarts, totalRestarts, gaveUp, running: timer !== null });

  const applyPatch = (patch) => {
    if ('fails' in patch) fails = patch.fails;
    if ('restarts' in patch) restarts = patch.restarts;
    if ('gaveUp' in patch) gaveUp = patch.gaveUp;
  };

  const attemptRestart = async () => {
    lastRestartAt = Date.now();
    restarts += 1;
    totalRestarts += 1;
    log(`看门狗：第 ${restarts}/${maxRestarts} 次（全程 ${totalRestarts}/${maxTotalRestarts}）自动重启引擎…`);
    try {
      const result = await onDeath();
      if (result?.restarted) {
        fails = 0;
        log('看门狗：引擎已恢复。（注意：KV 缓存随引擎重启丢失，下一条请求会重新预填。）');
      } else {
        log.warn(`看门狗：重启未能完成${result?.detail ? `（${result.detail}）` : ''}。`);
      }
    } catch (error) {
      log.error(`看门狗：重启失败: ${error?.message ?? error}`);
    }
  };

  const probe = async () => {
    if (busy) return; // 上一轮判定/重启还没收尾就跳过这一拍（重启要几十秒）
    /**
     * ⚠⚠ 用户正在/刚刚要求停止时，**整拍跳过**，不要「探活 → 判死 → 重启」。
     *   2026-10-19 事故：停止由控制面进程发起，它杀引擎与杀前门是两个独立动作；
     *   前门一旦没杀干净（taskkill 被超时打断），这边就把「刚被收掉的引擎」
     *   读成「意外死亡」，15 秒后原样复活 —— 用户点「停止并释放显存」，
     *   看到的是显存掉下去又满回来，界面上却写着「已停止」。
     *   gate 由调用方给（它知道「停止意图」落在哪个文件），本模块不碰文件系统。
     *   ⚠ 判定放在 busy 之后、探活之前：跳过时不能动 fails/restarts 计数，
     *     否则停止流程结束后的第一次真实死亡会被误判成「第二次」。
     */
    if (typeof gate === 'function') {
      let allowed = true;
      try { allowed = gate(); } catch { allowed = true; } // 读不到意图就按旧行为走
      if (!allowed) return;
    }
    busy = true;
    try {
      const alive = typeof check === 'function'
        ? await check()
        : await isPortListening(endpoint.port, endpoint.host, 1500);
      const wasDown = gaveUp || restarts > 0 || fails > 0;
      const decision = watchdogDecide({
        alive, fails, restarts, totalRestarts, lastRestartAt, gaveUp,
        now: Date.now(), maxRestarts, maxTotalRestarts, minGapMs,
      });
      applyPatch(decision.patch);
      switch (decision.action) {
        case 'declare-dead':
          log.error(`看门狗：引擎连续两次探活失败（${endpoint.host}:${endpoint.port}），判定为已死亡。`);
          await attemptRestart();
          break;
        case 'recover':
          if (wasDown) log('看门狗：引擎恢复响应，重新待命。');
          break;
        case 'gave-up':
          if (decision.patch.gaveUp) {
            log.error(`看门狗：引擎已死，自动重启预算已用尽（本条命 ${restarts}/${maxRestarts}，`
              + `全程 ${totalRestarts}/${maxTotalRestarts}）—— 不再自动重启。`
              + '请手动重启服务；引擎日志尾部有本次死亡的原因。');
          }
          break;
        default:
          break; // 'none' / 'wait'：静默
      }
    } catch (error) {
      // 看门狗自己出错绝不能炸掉主进程：退化成「这一拍没盯」
      log.warn(`看门狗探活出错（已忽略）: ${error?.message ?? error}`);
    } finally {
      busy = false;
    }
  };

  return {
    state,
    /**
     * 立刻判死：把 `fails` 直接抬到「已经确认过一次」的高度，然后马上跑一拍探活。
     *
     * 为什么需要它：默认判死要**连续两次探活**（间隔 15 s ⇒ 约 30 s 空窗）。而引擎崩掉之后，
     * 客户端会在几秒内重试四五次，于是用户看到的是一串 `fetch failed`（2026-10-22 实测：
     * 14:57:05 崩，到 14:57:33 已经打了 5 次失败）。请求路径**已经知道**连接被拒了 ——
     * 那是比端口探活更硬的证据，没必要再等第二拍。
     *
     * ⚠ 只跳过「再确认一次」，不跳过重启预算、最小间隔与 gate —— 反复崩溃的引擎仍然有界。
     */
    kick() {
      if (gaveUp || busy) return;
      if (fails < 1) fails = 1;
      return probe();
    },
    start() {
      if (timer) return;
      timer = setInterval(probe, intervalMs);
      if (typeof timer.unref === 'function') timer.unref();
      log(`看门狗已启动：每 ${Math.round(intervalMs / 1000)} s 探活一次引擎，`
        + `死亡后自动重启（每条命上限 ${maxRestarts} 次，全程 ${maxTotalRestarts} 次）。`);
    },
    stop() {
      if (!timer) return;
      clearInterval(timer);
      timer = null;
    },
  };
}
