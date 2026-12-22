/**
 * 控制面逻辑：start / stop / restart / switch / bind / unbind / status。
 * （装机检查在 `doctor.mjs` —— 它是唯一不产生副作用的动作，单独一个模块。）
 *
 * **唯一的实现** —— 命令行、桌面窗口、浏览器兜底三条入口都调这里的函数。
 * 两份实现必然漂移，表现为「面板说运行中、命令行说已停止」，那是最难查的一类偏差。
 *
 * ⚠ 启动必须**先解绑再拉起**：绑定指向一条不存在的路由时，用户发的任何一句话都失败，
 *   连本该正常的云端对话也失败（默认模型指着死端点）—— 症状是「本地模型功能全废」，
 *   真实原因只是绑定没跟着服务一起死。所以 start 第一行就清掉可能残留的旧绑定，
 *   剩下的一定是「干净」而不是「毒」。
 */
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { ROOT } from './config.mjs';
import { endpointsOf, endpointsOfProfiles, reapEndpoint } from './endpoints.mjs';
import { stopUpstream } from './upstream.mjs';
import { linkFromConfig, routeFromConfig, routesFromProfiles } from './harness.mjs';
import { workbuddyLinkOf } from './workbuddy.mjs';
import { doctor } from './doctor.mjs';
import { vram } from './vram.mjs';
import { probe, clearRun, readRun, readPreference, writePreference, markStopping, clearStopping } from './status.mjs';

import { SAFETY_MARGIN_TOKENS } from './admission.mjs';
import { lastEngineMaxOutput } from './engine-log.mjs';
import { MIN_SEGMENT_TOKENS } from './continuation.mjs';
import { isPortListening, waitPortFree, delay, spawnDetached, resolveNode, killPid } from './proc.mjs';
import { statusOf, payloadOf } from './inspect.mjs';

export { payloadOf };

const START_GRACE_MS = 30_000;
const noop = () => {};

const linkOf = (ctx) => linkFromConfig(ctx.config);
/** 名册（缺省退化成"只有当前这一个剖面"，与其余调用点口径一致）。 */
const profilesOf = (ctx) => ctx.allProfiles ?? [{ config: ctx.config }];
/** 名册里全部本地路由的 routeId —— uninstall 的还原判据按它来（见 harness.mjs uninstall）。 */
const localRouteIdsOf = (ctx) => profilesOf(ctx)
  .map((entry) => entry.config?.harness?.routeId)
  .filter(Boolean);
const uninstallQuietly = (ctx) => {
  // 解绑是保洁：没有 patch 文件、或文件正被占着，都不该拦住「启动」这件正事。
  try {
    return linkOf(ctx).uninstall({ routeId: ctx.config.harness.routeId, localRouteIds: localRouteIdsOf(ctx) });
  } catch {
    return { changed: false };
  }
};

/** 拉起服务并等到 /health 说 ok。⚠ 绑定要按**实测**上下文写，不能按配置值 —— 引擎可能已降级。 */
export async function startLocalModel(ctx, emit = noop) {
  /**
   * ⚠ 显式启动 = 用户改主意了：先撤掉「停止意图」。
   *   不撤的话，服务进程里的看门狗还在被它抑制（语义见 status.mjs markStopping），
   *   引擎之后死了不会自动恢复 —— 而界面上一切正常，只有下一次长会话崩了才发现。
   */
  clearStopping(ctx.config);
  const before = await probe(ctx.config);
  if (before.state === 'running') { emit('已在运行，无需启动。'); return { ok: true, state: 'running' }; }
  if (before.state === 'loading') { emit('正在加载中，请稍候（用 status 看进度）。'); return { ok: true, state: 'loading' }; }

  uninstallQuietly(ctx);
  try { clearRun(ctx.config); } catch { /* 同上：保洁失败不影响正事 */ }

  /**
   * ⚠ 起服务之前把**上一个残留引擎**收掉。
   *
   *   `probe()` 只看前门端口 —— 前门死了但引擎还活着时，它报 `stopped`，于是这里照常 spawn，
   *   而新引擎撞端口起不来、旧引擎被 `launchEngine` 的探活当成"自己的"接管下来。
   *   实测后果：桥读不到本次的 capacity 行（`/health.model.pool` 变 null），
   *   排查时会以为"引擎不自报池"。判据是**端点表**，不是 probe 的状态。
   */
  const residualEngines = endpointsOf(ctx.config).filter((entry) => entry.role === '引擎');
  if (residualEngines.length) {
    const killed = await stopUpstream(ctx.config, emit);
    if (killed) emit(`已清掉上一个残留引擎（${killed} 个进程，含前端进程树）。`);
  }

  const node = await resolveNode();
  emit(`正在拉起本地模型（node=${node.exec}，profile=${ctx.config.activeProfile}`
    + '，首次加载权重约 5–60 秒）…');
  const serveArgv = [path.join(ROOT, 'bin', 'serve.mjs'), '--config', ctx.file];
  // ⚠ 剖面名必须显式传下去：serve.mjs 是**独立进程**，它自己再读一次配置文件时
  //   读到的只会是 `activeProfile` 的默认值 —— 于是「面板显示切到了 27B、
  //   实际跑的还是 4B」，而两边日志都正常。
  if (ctx.config.activeProfile !== 'base') serveArgv.push('--activeProfile', ctx.config.activeProfile);
  /**
   * ⚠ 从**桌面双击**启动时，服务进程会继承宿主的 `NODE_OPTIONS`（实测是
   *   `--require=…/node-language-shim.cjs`）。那个 shim 是给 agent 宿主用的，
   *   本地模型服务不需要，却会在每个 node 子进程里被加载一次 —— 属于「看不见的第三方代码」。
   *   从命令行起时它是空的，所以这个差异只在用户那条路上出现（19:00 的日志里抓到）。
   */
  const childEnv = { ...process.env };
  delete childEnv.NODE_OPTIONS;
  const child = spawnDetached(node.exec, serveArgv, { cwd: ROOT, env: childEnv });
  let launchError = null;
  let running = false;
  child.once('error', (error) => { launchError = error; });
  child.once('exit', (code) => {
    if (!running) launchError = new Error(`服务在就绪前退出（code=${code ?? '?'}）`);
  });

  const deadline = Date.now() + ctx.config.model.serve.readyMs + START_GRACE_MS;
  while (Date.now() < deadline) {
    await delay(1500);
    if (launchError) {
      emit(`启动失败：${launchError.message}`);
      await stopLocalModel(ctx, emit);
      return { ok: false, state: 'launch-failed', error: launchError.message };
    }
    const state = await probe(ctx.config);
    if (state.state === 'running') {
      running = true;
      const measured = state.health?.model?.contextSize;
      const routes = routesFromProfiles(ctx.allProfiles, { activeName: ctx.config.activeProfile, measuredContext: measured });
      /**
       * ★ 自动绑定**尊重用户的显式选择**（v21）：用户手动解绑过 Harness（"我暂时不用它"）
       *   就不再自动绑 —— 否则界面上的「解绑」按钮是一次性的摆设，下次启动就被悄悄绑回来。
       *   手动绑定会把偏好复位（见 bindHarness）。stop 的顺带解绑与看门狗**不碰偏好**。
       */
      const autoBind = readPreference(ctx.config).harnessAutoBind;
      if (autoBind) {
        linkOf(ctx).install(routeFromConfig(ctx.config, measured), routes);
        emit(`已就绪：后端 ${state.health?.model?.backend}，上下文 ${measured} tokens，`
          + `池 ${state.health?.model?.pool?.resident ?? '?'}（引擎实测），Harness 默认模型已切到本地。`);
      } else {
        emit(`已就绪：后端 ${state.health?.model?.backend}，上下文 ${measured} tokens，`
          + `池 ${state.health?.model?.pool?.resident ?? '?'}（引擎实测）。`
          + 'Harness 未自动绑定（你上次手动解绑过，要绑请点「绑定 Harness」）。');
      }
      if (routes.length > 1) emit(`Harness 里现在有 ${routes.length} 个本地模型可选（${routes.map((r) => r.displayName).join(' / ')}），`
        + '但只有一个在显存里 —— 选中另一个时服务会明确拒绝，不会拿在跑的顶替。');
      if (autoBind) emit('提示：Harness 只在启动时读一次配置，需要完全退出并重开才生效。');
      return { ok: true, state: 'running' };
    }
  }
  emit('启动超时。请看 logs/bridge.log 最后的报错；本次拉起的进程会被收干净。');
  await stopLocalModel(ctx, emit);
  return { ok: false, state: 'timeout' };
}

/**
 * 请服务**自己**关停（`POST /__shutdown`，服务端在 src/http.mjs）。
 *
 * ⚠ 为什么这是首选而不是 taskkill（2026-10-19 实测）：
 *   强制结束要靠 `netstat -ano` 找到 PID，而这台机器上 netstat 会**偶发地枚举不到
 *   node 的监听行** —— 同一个 8780，`/health` 答得响，netstat 里却一条 LISTENING 都没有。
 *   于是「停止」既咬定端口被占、又找不到人杀，返回一句「请用任务管理器结束」。
 *   进程自己关不依赖任何枚举，而且它的 shutdown 顺序是对的：
 *   停看门狗 → 清状态 → 关端口 → 引擎 dispose（显存由引擎自己交还）。
 *
 * @returns {Promise<boolean>} 服务是否**应答了**这次请求（不等于已经退完，退完看端口）
 */
function requestGracefulStop(port, host, timeoutMs = 5000) {
  return new Promise((resolve) => {
    const req = http.request({ host, port, path: '/__shutdown', method: 'POST', timeout: timeoutMs }, (res) => {
      res.resume();
      // ⚠ 只认 200：老版本服务没有这个端点，404 也是「应答了」，但它什么都没做 ——
      //   把它当成功会白等 12 秒，然后才退到强制结束。
      res.on('end', () => resolve(res.statusCode === 200));
    });
    req.on('timeout', () => { req.destroy(); resolve(false); });
    req.on('error', () => resolve(false));
    req.end();
  });
}

/**
 * 停止：**先解绑再停服务**。
 * 顺序反了会留下一段「默认模型指向死端点」的窗口 —— 那种状态下 Harness 发的
 * **每一个**请求都失败，连本该正常的云端对话也失败。
 */
export async function stopLocalModel(ctx, emit = noop) {
  /**
   * ⚠ 第一件事就落「停止意图」，不能等到杀进程前后才写：
   *   从这一刻起服务进程里的看门狗不再重启引擎。写了没杀干净最多留一个标记
   *   （下一次显式 start 会清掉），不写的代价是「引擎被收掉 → 15 秒后看门狗把它复活」——
   *   用户点「停止并释放显存」，看到的是显存掉下去又满回来。详见 status.mjs markStopping。
   */
  markStopping(ctx.config, 'stop');

  const result = uninstallQuietly(ctx);
  emit(result.changed
    ? `已解绑：Harness 默认模型按${result.source}还原。`
    : '本来就未绑定（无需还原）。');

  const endpoints = endpointsOf(ctx.config);
  const front = endpoints.find((entry) => entry.role === '前门');
  const engines = endpoints.filter((entry) => entry.role !== '前门');
  if (!(await isPortListening(front.port, front.host))) {
    try { clearRun(ctx.config); } catch { /* 保洁 */ }
  } else {
    /**
     * ① **首选「自请关停」**：零枚举、零误杀，显存由引擎自己交还。
     *    （为什么不用 taskkill 打头，见 requestGracefulStop 上面那段实测记录。）
     */
    const asked = await requestGracefulStop(front.port, front.host);
    emit(asked ? '已请服务自行关停（先停看门狗、再放显存）…' : '服务没应答关停请求（可能已卡死），改为强制结束。');
    // 给它 12 秒：engine.dispose() 要把 5.7 GiB 交还驱动，强杀快、自退慢（实测 2–4 s）。
    let freed = await waitPortFree(front.port, front.host, asked ? 12_000 : 0);
    /**
     * ② 强制结束：没人应答 / 应答了但端口没放。
     * ⚠ 杀完必须**等一下再判**：taskkill /F 发出去 ≠ 进程已退出，
     *   内核还要回收句柄、释放显存、注销监听。立刻查必然还「在监听」，
     *   于是每次都误报「请手动确认残留进程」，而服务其实早停了。
     */
    if (!freed) {
      await reapEndpoint(front, { waitMs: 0, log: emit });
      freed = await waitPortFree(front.port, front.host);
    }
    /**
     * ③ 兜底：按**记录在案的 pid** 补刀 —— 前门是本服务拉起的子进程，pid 就在状态文件里。
     *   2026-10-19 实测：`netstat` 会偶发地枚举不到 node 的监听行（同一个 8780，
     *   `/health` 答得响、netstat 里一条 LISTENING 都没有），于是按端口杀返回空，
     *   停止流程咬定端口被占却找不到人杀。那时唯一还认得出的身份就是 run 文件里的 pid。
     */
    if (!freed) {
      const run = readRun(ctx.config);
      if (run?.pid) {
        emit(`端口 ${front.port} 上还有进程（状态文件记录 pid=${run.pid}），按 pid 直接结束…`);
        const killed = await killPid(run.pid);
        emit(killed ? '已结束前门进程，等端口释放…' : `结束 pid ${run.pid} 失败（可能已不存在）。`);
        freed = await waitPortFree(front.port, front.host, 10_000);
      }
    }
    if (!freed) {
      emit(`端口 ${front.port} 仍在监听：请用任务管理器结束占用它的进程。`);
      /**
       * ⚠⚠ 前门没放掉也**必须继续收引擎** —— 引擎才是占几 GB 显存的那个。
       *   踩过：这里直接 return，于是「停止」看起来失败了、显存却一点没放，
       *   下一次启动以「显存不足」收场，而真正的原因（引擎还挂着）已经不在视野里。
       *   前门是不是干净决定「服务通不通」，引擎是不是干净决定「显存回不回来」，
       *   两者各自独立，不能因为一个没成就不做另一个。
       */
      if (engines.length) await stopUpstream(ctx.config, emit);
      try { clearRun(ctx.config); } catch { /* 保洁 */ }
      /**
       * ⚠ 这里**故意不 clearStopping**：前门还活着，它体内的看门狗只要看到标记消失，
       *   就会把刚收掉的引擎重新拉起来。标记的语义是「直到下一次显式启动」，
       *   所以宁可留着 —— 显存先放开，比状态好看重要。
       */
      emit(`前端未停干净，但引擎已收：当前显存 ${(await vram())?.usedMb ?? '?'} MB。`
        + '看门狗已被「停止意图」压住，不会再把引擎拉起来。');
      return { ok: false, state: 'stuck' };
    }
    // ⚠ 杀完必须把状态文件摘掉：服务是被 TerminateProcess 带走的，它自己没机会清。
    //   留下一份自称 `state: running` 的陈迹，会让下一个读它的人（面板 / 脚本）先被骗一次 ——
    //   虽然 probe 会在探到端口不通时自愈，但「先撒谎再自愈」不该是默认行为。
    try { clearRun(ctx.config); } catch { /* 保洁失败不影响结论 */ }
  }
  // ⚠ 外部引擎是本服务拉起来的子进程。taskkill /T 在多数情况下会带走它，
  //   但「多数情况」不够 —— 漏掉它 = 前门停了、7 GB 显存还挂着，
  //   下一次启动以「显存不足」失败而端口是空的。端点表里它本来就是一个独立条目，
  //   这里对**表的其余成员**逐一收干净即可（加一种引擎不用改这里）。
  if (engines.length) {
    // 前端 Python 不监听已死 worker 的端口时，按镜像名只杀 worker 会把它留下占着 8095。
    // stopUpstream 按 engine.pid.json 收前端进程树，再走端点/镜像兜底。
    await stopUpstream(ctx.config, emit);
  }
  // 前门与引擎都收干净了：标记只是垃圾，清掉，别让下一次启动读到一份假的「用户要停」。
  clearStopping(ctx.config);
  emit(`已停止。当前显存 ${(await vram())?.usedMb ?? '?'} MB。`);
  return { ok: true, state: 'stopped' };
}

/** 停止再启动。两个动作各自都是完整的（含解绑/绑定），所以这里只是顺序调用。 */
const restartLocalModel = async (ctx, emit = noop) => {
  const stopped = await stopLocalModel(ctx, emit);
  if (!stopped.ok) return stopped;
  return startLocalModel(ctx, emit);
};

/**
 * 显存回落的判据（**实测值**，不是拍的）：27B 三元权重常驻 5.94 GiB（新件，含 MTP）
 * + KV/运行期 ≈ 0.5–1.1 GiB ⇒ 要能起来，空闲至少得 ~6.7 GB。取 6800。
 *
 * 意义是「**别在旧的还没放开时就启新的**」—— 不等就启的后果不是报错，
 * 而是目标模型静默降级或加载失败，最难归因。
 */
const VRAM_FLOOR_MB = { external: 6800 };
const VRAM_RELEASE_MS = 45000;

async function waitVramRelease(floorMb, emit) {
  const deadline = Date.now() + VRAM_RELEASE_MS;
  let last = null;
  while (Date.now() < deadline) {
    const now = await vram();
    last = now;
    if (now && now.freeMb >= floorMb) return now;
    await delay(1000);
  }
  emit(`等显存回落超时（需要空闲 ≥ ${floorMb} MB，当前 ${last?.freeMb ?? '?'} MB）。`
    + '不硬启 —— 显存不足时启动，目标模型会静默降级或加载失败。');
  return null;
}

/**
 * 现在跑的是**哪个剖面**。
 *
 * ⚠ 端口本身**答不出这个问题** —— 所有剖面共用同一个 `server.port`（前门只有一个），
 *   按端口逐剖面去探会把每个剖面都报成「在跑」。实测踩过：切换时打印出
 *   「有 2 个剖面同时在监听（base / bonsai2-27b）」，而实际只有一个进程。
 *   唯一可靠的判据是**服务自己报**：/health 里的 `profile` 字段。
 *
 * 所以：按**端口去重**探活 → 对每个活着的端口读它自报的 profile。
 * 读不到就如实说「未知（端口 N）」，不猜。
 */
async function detectRunning(configs) {
  const byPort = new Map();
  for (const { config } of configs) byPort.set(config.server.port, config);
  const up = [];
  for (const [port, config] of byPort) {
    if (!(await isPortListening(port, config.server.host))) continue;
    const state = await probe(config).catch(() => null);
    up.push(state?.health?.profile ?? `未知（端口 ${port}）`);
  }
  return up;
}

/**
 * 把**所有**剖面的端点都收干净，而不是只收「当前这个」。
 *
 * ⚠ 为什么按全量扫：切换时我们唯一确定的是「想要目标在跑」，
 *   并不能确定「现在跑的是哪一个」—— 可能是上一个 profile 的残留、
 *   也可能是手工起的引擎（端口对得上但没记录）。只停自己记住的那个，
 *   会留下一个抢显存的隐形进程，而它的端口可能是空的。
 *
 * ⚠ 「一个端点」指什么要说清：`server.port`（前门）与 `serve.port`（引擎）本来就是两个 ——
 *   前门永远在，引擎是它背后的那个。写成「只能有一个端口在听」是错的。
 */
async function stopEverything(configs, emit) {
  const endpoints = endpointsOfProfiles(configs);
  let killed = 0;
  let clean = true;
  for (const entry of endpoints) {
    const before = await isPortListening(entry.port, entry.host);
    const n = await reapEndpoint(entry, { waitMs: 0, log: (line) => emit(`  ${entry.name ?? ''}${entry.role}：${line}`) });
    killed += n;
    if (before && !n) emit(`  ${entry.name ?? ''}${entry.role} ${entry.port} 在监听但没有可结束的进程。`);
  }
  // 端点表收完后再按 engine.pid.json 收一次前端进程树：PolyStrata 的 python 前端在
  // worker 死后仍可能占着端口，只按镜像名会漏掉它。
  for (const { config } of configs) {
    try { await stopUpstream(config, emit); } catch { /* 保洁失败交给端口判定 */ }
  }
  // 端口真正释放（taskkill 发出 ≠ 内核已回收监听与显存）。
  for (const entry of endpoints) {
    if (!(await waitPortFree(entry.port, entry.host, 8000))) clean = false;
  }
  return { killed, clean };
}

/**
 * 切换模型剖面。
 *
 * 四个动作的顺序不是任意的，每一步对应一条不变量：
 *   ① **先解绑**  —— 任何时刻都不存在「默认模型指向一个死端点」
 *                    （那种状态下客户端发的**每一条**请求都失败，连云端对话也失败）
 *   ② **停干净**  —— 任意时刻最多一个模型端点在监听
 *   ③ **等显存**  —— 不等就启 = 两个模型抢显存，症状是目标静默降级
 *   ④ **核对身份再绑** —— 启动成功 ≠ 启对了模型；按「端口有人应答」收工会
 *                    在端口上坐着上一个模型时给出完全乐观的结论
 */
export async function switchProfile(ctx, emit = noop) {
  const { config, allProfiles = [] } = ctx;
  const target = config.activeProfile;
  if (!allProfiles.length) {
    emit('switch 需要知道全部剖面的端口 —— 请通过 bin/control.mjs 调用。');
    return { ok: false };
  }

  const running = await detectRunning(allProfiles);
  if (running.length === 1 && running[0] === target) {
    const state = await probe(config);
    if (state.state === 'running') {
      emit(`已经是「${target}」在跑，无需切换。`);
      return { ok: true, changed: false };
    }
  }
  if (running.length > 1) {
    emit(`注意：有 ${running.length} 个剖面同时在监听（${running.join(' / ')}）—— 先全部停掉。`);
  }

  // ① 解绑（用目标配置解绑即可：routeId 在各剖面之间是同一个补丁位）
  uninstallQuietly(ctx);

  // ② 停干净
  emit(`停止当前在跑的一切（${running.length ? running.join(' / ') : '没有在跑的'}）…`);
  const stopped = await stopEverything(allProfiles, emit);
  if (!stopped.killed) emit('  没有需要停的进程。');
  if (!stopped.clean) {
    emit('停止未收干净，取消本次切换；不会带着残留端点硬启另一个模型。');
    return { ok: false, state: 'stop-failed', profile: target };
  }

  // ③ 等显存回落
  const floorMb = VRAM_FLOOR_MB.external;
  emit(`等显存回落到空闲 ≥ ${floorMb} MB…`);
  const released = await waitVramRelease(floorMb, emit);
  if (!released) {
    // 干净 idle，不是「半开」：没绑定、没进程、状态如实。
    try { clearRun(config); } catch { /* 保洁 */ }
    return { ok: false, state: 'vram-not-released', profile: target };
  }
  emit(`  当前空闲 ${released.freeMb} MB。`);

  // ④ 启目标并核对身份（startLocalModel 内部已含「等到 /health ok → 按实测上下文绑定」）
  const started = await startLocalModel(ctx, emit);
  if (!started.ok) return { ...started, profile: target };

  const state = await probe(config);
  const actual = state.health?.model?.id;
  if (actual !== config.model.id) {
    emit(`身份核对失败：端口上自报的模型是 ${actual ?? '?'}，期望 ${config.model.id}。`);
    // ⚠ 起错的进程必须**真的停掉** —— 只解绑不停服，留下的是「端口通、身份错」的
    //   假就绪服务，背后还挂着几 GB 显存的引擎。实测踩过：文案说「已停服」而
    //   vision 服务和 llama-server 全活着，下一次启动以 EADDRINUSE / 显存不足收场。
    //   stopEverything 按全量端点表收，不依赖「记得是谁起的」。
    emit('停掉起错的这个服务，避免「以为切到了 A、其实在跑 B」。');
    const undone = uninstallQuietly(ctx);
    if (undone.changed) emit('（已解绑）');
    await stopEverything(allProfiles, emit);
    try { clearRun(config); } catch { /* 保洁 */ }
    return { ok: false, state: 'identity-mismatch', profile: target, actual };
  }

  emit(`切换完成：「${target}」在跑，模型 ${actual}，上下文 ${state.health?.model?.contextSize} tokens。`);

  /**
   * 最后一条不变量：**除目标之外，不该有别的剖面的引擎还在监听**。
   *
   * ⚠ 说清楚「一个端点」指什么：`server.port`（前门）和引擎端口本来就是两个 ——
   *   前门永远在，引擎是它背后的那个。所以这条约束的是**引擎端点**，不是所有端口。
   *   写成「只能有一个端口在听」是错的，而且会让检查永远为假、从而永远不报警。
   */
  const currentEnginePort = endpointsOf(config).find((entry) => entry.role === '引擎')?.port;
  const strays = [];
  for (const entry of endpointsOfProfiles(allProfiles)) {
    if (entry.role !== '引擎' || entry.port === currentEnginePort) continue;
    if (await isPortListening(entry.port, entry.host)) strays.push(`${entry.name}:${entry.port}`);
  }
  if (strays.length) {
    emit(`警告：还有别的剖面引擎在监听（${strays.join(' / ')}）—— 显存可能仍被占着。`);
  }

  /**
   * ⚠ 切换**必须落盘**，否则它是一个只活到下次启动的假动作：
   * 目标剖面是作为 `--activeProfile` 覆盖传给服务的，配置文件里写的还是旧值。
   * 于是「面板切到 27B → 关掉桌面 exe → 重开」会静默退回 4B，
   * 而所有日志都正常，只有模型名和上下文额度悄悄变了。
   */
  const persisted = persistActiveProfile(ctx.file, target, emit);
  return { ok: true, changed: true, profile: target, modelId: actual, strays, persisted };
}

/**
 * 把剖面名写进配置文件的**文本**。纯函数，不做 IO —— 落盘那一步在下面。
 *
 * ⚠ 只改那一个值，其余字节保持原样，不是「重新序列化整份 JSON」。
 *   配置文件是手写的（键序、空行都是人排的），整体重写会在下次手改时
 *   产生一大片无意义 diff，而 diff 一大，真正被改坏的那一行就看不出来了。
 *
 * @returns {string} 新文本；若已是要写的值，原样返回（调用方据此判断「没变」）
 */
function withActiveProfile(raw, name) {
  const keyed = /("activeProfile"\s*:\s*)"[^"]*"/.exec(raw);
  if (keyed) return raw.replace(keyed[0], `${keyed[1]}"${name}"`);
  return raw.replace(/^(\s*\{)/m, `$1\n  "activeProfile": "${name}",`);
}

function persistActiveProfile(file, name, emit) {
  if (!file || !name) return false;
  try {
    const raw = fs.readFileSync(file, 'utf8');
    const next = withActiveProfile(raw, name);
    if (next === raw) return false;
    fs.writeFileSync(file, next);
    emit(`  配置文件已记为「${name}」（下次启动直接就是它）。`);
    return true;
  } catch (error) {
    // 落盘失败不该让切换本身失败：模型已经起来了，如实告知改文件那一步没成。
    emit(`  ⚠ 配置文件没能更新（${error.message.split('\n')[0]}）——下次启动会回到旧剖面。`);
    return false;
  }
}

/** 只绑 Harness 那一侧，不动模型进程 —— 「模型留着、只把默认切回云端」是常见需求。 */
export async function bindHarness(ctx, emit = noop) {
  const state = await probe(ctx.config);
  if (state.state !== 'running') {
    emit('服务未运行 —— 绑定一条没人应的路由会让 Harness 的请求全部失败。请先 start。');
    return { ok: false };
  }
  const measured = state.health?.model?.contextSize;
  const routes = routesFromProfiles(ctx.allProfiles, { activeName: ctx.config.activeProfile, measuredContext: measured });
  const result = linkOf(ctx).install(routeFromConfig(ctx.config, measured), routes);
  // 显式绑定 = 「我要用它」：把"启动时自动绑"的偏好复位（解绑会把它关掉）。
  writePreference(ctx.config, { harnessAutoBind: true });
  emit(result.changed ? '已绑定。请完全退出并重开 Harness。' : '配置已是目标状态，无需改动。');
  return { ok: true, changed: result.changed };
}

export async function unbindHarness(ctx, emit = noop) {
  try {
    const result = linkOf(ctx).uninstall({
      routeId: ctx.config.harness.routeId,
      localRouteIds: localRouteIdsOf(ctx),
    });
    writePreference(ctx.config, { harnessAutoBind: false });
    emit(result.changed ? `已解绑（按${result.source}还原）。` : '未处于绑定状态。');
    return { ok: true, changed: result.changed };
  } catch (error) {
    emit(`解绑失败：${error.message}`);
    return { ok: false, error: error.message };
  }
}

/**
 * WorkBuddy 侧的「接入」：把当前名册写成它的自定义模型条目（持久登记）。
 *
 * ⚠ 与 bindHarness 的两条有意差异（不是漏写）：
 *   · **不探活**：WorkBuddy 的条目在服务没跑时只是"暂时选不了"，不影响它的其它模型 ——
 *     而 Harness 的绑定改的是默认模型，服务不在时会让它的每个请求都失败。两种风险不对称。
 *   · **不参与看门狗 / stop 不撤销**：同上 —— 条目是"通讯录里的号码"，不是"改接的电话线"。
 */
export async function bindWorkbuddy(ctx, emit = noop) {
  const link = workbuddyLinkOf(ctx);
  try {
    const result = link.install();
    emit(result.changed
      ? `已接入 WorkBuddy：新增 ${result.added} 条、更新 ${result.updated} 条（${link.file}）。`
        + 'WorkBuddy 会热加载，不需要重启；在它的模型选择器里选「… 本地」即可。'
      : `WorkBuddy 已是目标状态（${link.ids.length} 条），无需改动。`);
    return { ok: true, changed: result.changed };
  } catch (error) {
    // 解析失败 / 权限不足这类问题**如实上报**：这层刻意不做"自动修复"——
    // 唯一的修复手段是覆盖用户的文件，而那是拿他的全部条目去赌。
    emit(`接入失败：${error.message}`);
    return { ok: false };
  }
}

/** 撤掉我们写进 WorkBuddy 的条目（只删自己的：标记 ∪ 当前 id）；其它条目原样。 */
export async function unbindWorkbuddy(ctx, emit = noop) {
  const link = workbuddyLinkOf(ctx);
  try {
    const result = link.uninstall();
    emit(result.changed
      ? `已从 WorkBuddy 移除 ${result.removed} 个本地模型条目（${link.file}）。`
      : 'WorkBuddy 里本来就没有我们的条目。');
    return { ok: true, changed: result.changed };
  } catch (error) {
    emit(`移除失败：${error.message}`);
    return { ok: false };
  }
}



const COMMANDS = {
  start: startLocalModel,
  stop: stopLocalModel,
  restart: restartLocalModel,
  switch: switchProfile,
  bind: bindHarness,
  unbind: unbindHarness,
  // WorkBuddy 侧（v21）：接入 = 写它的模型列表；与 Harness 的"绑定"互不影响，可同时开。
  'bind-workbuddy': bindWorkbuddy,
  'unbind-workbuddy': unbindWorkbuddy,
  doctor,
};

export const COMMAND_NAMES = [...Object.keys(COMMANDS), 'status'];

/** 命令行的渲染层。逻辑全在上面，这里只负责措辞与退出码。 */
export async function runCli(ctx, command, emit) {
  if (command === 'status') {
    const state = await statusOf(ctx);
    /**
     * ⚠ 剖面名**以服务自报的为准**，配置文件只是兜底。
     *   服务可以是「用 `--activeProfile` 覆盖启动」的（不落盘），那种状态下配置文件写的是 base、
     *   实际跑的是 27B —— 打印配置值会得到自相矛盾的两行（剖面 base/embedded，
     *   模型 27B/external），而读者会以为切换没生效。端口答不出这个问题，只有 /health.profile 能。
     */
    const liveProfile = state.health?.profile ?? ctx.config.activeProfile ?? 'base';
    // ⚠ 这里要的是**引擎种类**（embedded/external），不是后端名（vulkan/cuda）。
    //   旧写法取的是 `model.backend`，于是打印出 `model.kind=vulkan` —— 一个不存在的取值。
    const liveKind = state.health?.model?.kind ?? ctx.config.model.kind;
    emit(`剖面: ${liveProfile}（model.kind=${liveKind}）`
      + (liveProfile === (ctx.config.activeProfile ?? 'base') ? '' : `｜配置文件写的是 ${ctx.config.activeProfile ?? 'base'}`));
    emit(`服务: ${state.state}${state.pid ? `（pid ${state.pid}）` : ''}`);
    if (state.health?.model) {
      const model = state.health.model;
      emit(`模型: ${model.id}｜后端 ${model.backend}`
        + `｜上下文 ${model.contextSize}${model.contextDowngraded ? `（已由 ${model.requestedContext} 降级）` : ''}`
        + `｜池 ${model.pool?.resident ?? '?'}（引擎实测）`);
      // 额度是「为什么输出会短」的答案，所以它必须出现在最常用的那条命令里。
      // ⚠ 思考那一项是**我们设的上限**，不是引擎最终给的那个 —— 后者由每个请求自己的
      //   `max_tokens` 决定（`min(上限, 客户端预算 − 64)`），启动时无从得知。
      /**
       * 这一组数回答的是「**为什么上一篇回答变短了 / 为什么历史被裁了**」。
       *
       * ⚠ 三套数各有各的用途，混着印就会被读错（2026-10-22 就发生过）：
       *   · `sampling.maxTokens` —— 我们允许的上限，**不保证拿得到**；
       *   · `池` —— 引擎实测的设备 KV 池，随桌面占用在 14.7K–40K 间摆；
       *   · **准入** —— 真正决定「题面能多大、输出能给多少」的那条线（`admission.mjs`）。
       * 以前只印「公式估算 8192」，于是「上限 20480」被读成「只能写 8192」；
       * 现在的主角是准入，公式估算退场（它只是引擎分配器的镜像，不决定任何事）。
       */
      const limit = ctx.config.sampling.maxTokens;
      const think = Number.isFinite(model.quota?.thinkingBudget) ? model.quota.thinkingBudget : null;
      emit(`输出上限 ${limit} token／响应${think ? `（思考上限 ${think}）` : ''}`
        + `｜实际由准入按${ctx.config.admission?.ring ? '逻辑上下文与时间预算' : '池'}夹紧`);
      /**
       * 「引擎上次收到多少」是这条链路的真值：桥说夹到 X，引擎那边就必须是 X。
       * 2026-10-22 的整场事故都是"改了但没到引擎"（字段优先级），所以把它摆在最显眼处。
       */
      const lastMax = lastEngineMaxOutput(ctx.config);
      if (Number.isFinite(lastMax)) {
        /**
         * ⚠ 判据只有**一个方向**：引擎收到的数**大于**我们的上限 ⇒ 预算没送达（改的字段引擎不读）。
         *   小于上限是正常的，有两种来源：客户端自己 `max_tokens` 要得少，或准入按池夹过。
         *   2026-11-01 之前这里对两个方向都报「对不上」，于是每跑一次 smoke（它传 2048）
         *   就留一条假警报 —— 而假警报会训练人忽略真警报。
         */
        const overshoot = Number.isFinite(limit) && lastMax > limit;
        emit(`引擎上次收到 ${lastMax}（引擎日志的 max output｜`
          + (overshoot ? `大于上限 ${limit} ⇒ 预算没送达` : '在上限内 = 正常，客户端的要价或准入夹紧') + '）');
      }
      const pool = model.pool?.resident;
      if (ctx.config.admission?.ring) {
        emit(`准入     ring 逻辑上下文 ${ctx.config.model.context}（设备池 ${Number.isFinite(pool) ? pool : '?'} 仅作工作集）；`
          + '时间预算限制单段输出，超出逻辑上下文才裁历史或 503');
      } else if (Number.isFinite(pool) && pool > 0) {
        const usable = pool - SAFETY_MARGIN_TOKENS;
        emit(`准入     池 ${pool} ⇒ 题面 ≤ ${Math.max(0, usable - MIN_SEGMENT_TOKENS)} 时可回 ${MIN_SEGMENT_TOKENS}+ 输出；`
          + '超出先裁最老历史，仍装不下就 503（不发给引擎）');
      } else {
        /**
         * ⚠ 两种「池未知」要分开说：ninfer 是**该报却没报**（启动日志里找 capacity 行），
         *   PolyStrata 是**架构上没有池**（历史住 RAM、显存只放当前请求）—— 对它说
         *   「看 capacity 行」会让人去翻一个永远不会出现的字段。
         */
        const declaresPool = ctx.config.model?.serve?.argv?.includes('--kv-capacity');
        emit(declaresPool
          ? '准入     池未知（引擎未自报）⇒ 本轮不拦，但也不保证安全；看启动日志的 capacity 行'
          : '准入     本引擎没有「池」这个概念（历史在系统内存、显存只放当前请求）⇒ 不拦；'
            + '超长题面由引擎自己的容量检查负责');
      }
    }
    const binding = state.binding;
    emit(`绑定: ${binding.available === false
      ? `不可用（${String(binding.reason).split('\n')[0]}）`
      : binding.active
        ? `生效中（${binding.defaultProvider}/${binding.defaultModel}）`
        : `未生效（注册=${binding.registered} 带鉴权头=${binding.authed} 默认=${binding.defaultProvider}）`}`);
    if (state.health?.advisory) emit(`提示: ${state.health.advisory}`);
    return { ok: true };
  }
  const action = COMMANDS[command];
  if (!action) {
    emit(`未知命令: ${command}`);
    emit(`可用: ${COMMAND_NAMES.join(' | ')}`);
    return { ok: false };
  }
  return action(ctx, emit);
}
