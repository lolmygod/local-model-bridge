/**
 * 端点：**一个剖面在这台机器上会占用的端口与进程**。推导 + 回收都收在这里。
 *
 * 为什么单独一个模块（这不是抽象洁癖，是把重复实现收成一处）：
 *   同一个「先按端口杀、等它真的释放、再按镜像名补刀」的序列，原先在三个地方各写了一遍
 *   —— `control.mjs` 的 stopLocalModel、`control.mjs` 的 stopEverything、
 *   `upstream.mjs` 的 stopUpstream。三份的等待毫秒、日志措辞、补刀顺序都不一样，
 *   而它们的正确性判据是同一条：「显存真的放掉了」。
 *   更麻烦的是「哪些端口算数」这件事原先散在 control.mjs 的**六处** `model.kind === 'external'`
 *   分支里 —— 加一种引擎就要把这六处全找出来改，漏一处表现为「切换之后显存没放掉、端口却是空的」。
 *   ⇒ 收敛成两张表：`endpointsOf(config)` 说「有哪些端点」，`reapEndpoint()` 说「怎么收干净」。
 *
 * ⚠ 补刀（killByImage）不是冗余：引擎**崩掉时不监听端口**，只按端口扫会漏掉它，
 *   而它照样占着几 GB 显存。症状是「端口是空的、显存没放掉」——最难归因的组合。
 *
 * ⚠ 显存放掉没有同步信号：`taskkill /F` 发出去 ≠ 内核已回收句柄与显存。
 *   所以每个端点收完都要 `waitPortFree` —— 不等就会在「旧的还没放开」时启新的，
 *   而后果不是报错，是目标模型静默降级或加载失败。
 */
import path from 'node:path';
import { killByPort, killByImage, killByCommandLine, waitPortFree } from './proc.mjs';

/** 引擎恒为本机：它是本服务 fork 出来的子进程，「远端引擎」不是这一层假装支持的东西。 */
export const ENGINE_HOST = '127.0.0.1';

/**
 * 一个剖面的全部端点。前门（本服务）恒有；引擎端点只在 external 下存在。
 * @param {object} config 已校验配置
 * @param {string} [name] 剖面名，只用于日志
 * @returns {Array<{role: string, port: number, host: string, image: string|null}>}
 */
export function endpointsOf(config, name = null) {
  const serve = config.model?.kind === 'external' ? config.model.serve : null;
  return [
    { role: '前门', name, port: config.server.port, host: config.server.host, image: null },
    ...(serve
      ? [{
        role: '引擎',
        name,
        port: serve.port,
        host: ENGINE_HOST,
        // 崩掉的引擎不监听端口，只能靠镜像名认出来。
        // ⚠ `workerImage` 覆盖的是「真正占显存的那个进程」与 `serve.exe` 不是同一个的情况：
        //   PolyStrata 的前端是 python.exe（监听端口），真正吃显存的是它拉起的 strata-poly.exe。
        //   按 python.exe 补刀会误伤本机其它 Python，按 strata-poly.exe 才是准的。
        exe: serve.exe ?? null,
        image: serve.workerImage ?? (serve.exe && /ninfer-serve\.exe$/i.test(serve.exe)
          ? path.basename(serve.exe)
          : null),
      }]
      : []),
  ];
}

/** 全部剖面的端点（切换时要一次停干净：只停「自己记住的那个」会漏掉手工起的残留）。 */
export function endpointsOfProfiles(allProfiles = []) {
  return allProfiles.flatMap((entry) => endpointsOf(entry.config, entry.name));
}

/**
 * 收干净一个端点。
 *
 * @param {{port: number, host: string, image?: string|null, role?: string}} endpoint
 * @param {{waitMs?: number, log?: Function}} [options] waitMs=0 表示不等释放（调用方自己有轮询时）
 * @returns {Promise<number>} 结束的进程数
 */
export async function reapEndpoint(endpoint, { waitMs = 8000, log } = {}) {
  let killed = 0;
  const byPort = await killByPort(endpoint.port);
  if (byPort.length) {
    log?.(`已按端口 ${endpoint.port} 结束 ${byPort.length} 个进程。`);
    killed += byPort.length;
  }
  if (endpoint.image) {
    const leftovers = await killByImage(endpoint.image);
    if (leftovers.length) {
      log?.(`又按镜像名结束了 ${leftovers.length} 个残留进程（${endpoint.image}）。`);
      killed += leftovers.length;
    }
  }
  if (waitMs > 0 && !(await waitPortFree(endpoint.port, endpoint.host, waitMs))) {
    if (endpoint.exe) {
      const owned = await killByCommandLine({ port: endpoint.port, exe: endpoint.exe });
      if (owned.length) {
        log?.(`按端口 + 可执行文件结束了 ${owned.length} 个残留前端（${endpoint.exe}）。`);
        killed += owned.length;
        await waitPortFree(endpoint.port, endpoint.host, 5000);
      }
    }
    if (await waitPortFree(endpoint.port, endpoint.host, 500)) {
      log?.(`端口 ${endpoint.port} 已释放。`);
    } else {
      log?.(`端口 ${endpoint.port} 在所有回收步骤后仍在监听。`);
    }
  }
  return killed;
}

/** 上游恒为本机：引擎是同一台机器上的子进程，「远端引擎」是另一个功能，不在这一层假装支持。 */
export const upstreamBaseUrl = (config) => `http://${ENGINE_HOST}:${config.model.serve.port}`;
