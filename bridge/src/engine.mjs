/**
 * 引擎：本项目只有**一种**引擎 —— 外部进程（ninfer-serve / llama-server），
 * 由本服务负责拉起、探活、转发、回收。
 *
 * 2026-10-22 之前还有一条 `kind=embedded`（node-llama-cpp 进程内推理）的路。
 * 那条路随 4B 一起退役（运行时与权重都已卸载），留下 250 行永远执行不到的
 * 装配代码与一整套只为它存在的配置字段。删掉而不是留着，理由很简单：
 * **一个永远走不到的分支，在排查时会被当成可能的原因**。
 *
 * 加一种新引擎的落点因此只有一个：`config.model.serve`（exe / argv / env / port），
 * 以及下面这张契约表。argv 方言差异全部收敛在配置里，代码不认引擎品牌。
 */
import path from 'node:path';
import { startUpstream, stopUpstream, upstreamBaseUrl } from './upstream.mjs';

/**
 * 引擎契约。缺一项就在启动期炸，而不是等到某条分支上变成 undefined
 * （那会表现成「模型答非所问」或「界面少了一块」）。
 *
 * | 成员 | 谁用 |
 * |---|---|
 * | `kind` | 分派点（现在是常量 'external'，保留是为了日志与 /health 的显式判别符） |
 * | `status()` | /health、绑定、面板 |
 * | `dispose()` | 关停（幂等） |
 * | `baseUrl` | 协议转发 |
 */
const ENGINE_MEMBERS = ['kind', 'status', 'dispose', 'baseUrl'];

/** 导出是为了让自检能喂一份残缺的引擎，证明这道闸真有牙。 */
export function assertEngine(engine) {
  const missing = ENGINE_MEMBERS.filter((key) => engine?.[key] === undefined);
  if (missing.length) {
    throw new Error(`引擎实现不完整（kind=${engine?.kind ?? '?'}），缺少: ${missing.join(', ')}`
      + '\n  契约见 src/engine.mjs 顶部；加一种引擎要补齐表里那一行。');
  }
  return engine;
}

/**
 * @param {object} config 已校验配置
 * @param {Function} log
 */
export async function createEngine(config, log) {
  const probe = await startUpstream(config, log);
  const contextSize = probe.contextSize ?? config.model.context;
  log(`外部引擎就绪｜模型 ${probe.id ?? config.model.id}｜`
    + `地址空间 ${contextSize} tokens（配置声明 ${config.model.context}）`);
  if (contextSize !== config.model.context) {
    log.warn('上游自报容量与配置不一致，绑定 Harness 时以**上游实测值**为准。');
  }

  let disposed = false;
  return assertEngine({
    kind: 'external',
    baseUrl: upstreamBaseUrl(config),
    status: () => ({
      kind: 'external',
      backend: 'external',
      contextSize,
      requestedContext: config.model.context,
      contextDowngraded: contextSize !== config.model.context,
      modelFile: path.basename(config.model.path),
      /**
       * 本剖面**真正拿到**的输出额度。它是「输出为什么短」的答案所在，
       * 因此跟着 /health 一路走到界面与命令行。`source` 必须原样带出去 ——
       * 估算值与实测值不是一回事，混着说就没人再信任何数字。
       */
      pool: probe.pool ?? null,
      quota: probe.quota ?? null,
    }),
    async dispose() {
      if (disposed) return;
      disposed = true;
      // 引擎是本服务拉起来的，所以**由本服务负责关掉** —— 否则「停服务」只停掉前门，
      // 几 GB 显存还挂在那里，下一次启动会以「显存不足」失败，而端口是空的。
      await stopUpstream(config, log);
    },
  });
}
