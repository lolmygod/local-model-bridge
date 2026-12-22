/**
 * 只读事实：服务在跑什么、绑没绑上、显存多少 —— **给界面和 status 命令看的字段集**。
 *
 * 拆出来的理由：它们与「动作」（`control.mjs` 的 start/stop/switch/bind）是两类东西 ——
 * 动作会改世界、必须在错误时回滚；这里是纯读、只要求「字段齐、来源对」。
 * 混在一起时，改一个显示字段要在 switch/unbind 的事务代码里翻。
 *
 * ⚠ 本文件里**所有字段都现读**，不缓存启动时那份配置快照：
 *   名字 / 模型 id / 路由只要生产者 > 1，就必然出现「显示的和实际的不一致」，
 *   而长驻进程启动时读一次配置正是最常见的第二来源。
 */
import fs from 'node:fs';
import { argOf } from './argv.mjs';
import path from 'node:path';
import { linkFromConfig } from './harness.mjs';
import { workbuddyLinkOf } from './workbuddy.mjs';
import { probe } from './status.mjs';
import { vramRemembered } from './vram.mjs';

/** 绑定层的取用点。写成一行是因为它只有一个语义：从配置造一个 Harness 链接器。 */
const linkOf = (ctx) => linkFromConfig(ctx.config);

/** 服务状态 + 绑定状态。只给命令行渲染用 —— 界面走 payloadOf，两者字段口径不同。 */
export async function statusOf(ctx) {
  const state = await probe(ctx.config);
  const binding = linkOf(ctx).status(ctx.config.harness.routeId);
  return { ...state, binding };
}


/**
 * 给桌面窗口 / 浏览器用的**界面契约**。只放界面真的会渲染的字段 ——
 * 「给人排查用的事实」在 /health 上，两边职责不同，不要在这里堆字段。
 * ⚠ 所有字段一律**现读**，不用启动时那份配置快照：名字 / 模型 id / 路由这类信息
 *   只要生产者 > 1，就必然出现「显示的和实际的不一致」，而长驻进程启动时读一次配置
 *   正是最常见的第二来源。
 */
export async function payloadOf(ctx) {
  const { config } = ctx;
  const state = await probe(config);
  const binding = linkOf(ctx).status(config.harness.routeId);

  /**
   * ⚠⚠ 「谁在跑」一律取**在跑的那个进程自报的**（`/health.model`），配置只作兜底。
   *
   *   踩过：面板自己的 ctx 是启动时加载的那份配置（base 剖面），
   *   于是切到 27B 之后面板仍然显示「qwen3.5-4b / embedded」，
   *   而同一次响应里的 `backend` 与 `context` 却来自在跑的服务（external / 73728）
   *   —— 一份响应里两套说法，这是最难被相信、也最容易误导人的故障形态。
   *   模型 id / 文件 / kind 的生产者是**那个进程**，不是这份配置。
   */
  const live = state.health?.model ?? null;
  const liveFile = live?.modelFile ?? null;
  const configFile = path.basename(config.model.path);
  // 只有「在跑的文件 == 配置指向的文件」时，配置里那个路径的 stat 才代表现实。
  let modelSizeMb = null;
  if (!liveFile || liveFile === configFile) {
    try { modelSizeMb = Math.round(fs.statSync(config.model.path).size / 1048576); } catch { /* 文件缺失时别让整个面板 500 */ }
  }
  return {
    state: state.state,
    // 剖面名必须现读现发：同一个端口上跑的可能是 4B 也可能是 27B，
    // 而两者的接口形状一模一样 —— 界面不写名字，用户就没有任何办法分辨。
    profile: state.health?.profile ?? config.activeProfile,
    modelKind: live?.kind ?? config.model.kind,
    /** 可供切换的全部剖面。界面拿它渲染下拉，**不自己写一份名单** —— 那就是第二来源。 */
    /**
     * 下拉的每一项给 `name`（内部键）与 `label`（给人看的名字）。
     * 只给内部名的话，用户要在 `base` 与 `bonsai2-27b` 之间挑 —— 而 Harness 里
     * 同一个模型叫「Qwen3.5 4B 本地」。两个界面两套叫法，选错就切错。
     */
    profiles: (ctx.allProfiles ?? []).map((entry) => ({
      name: entry.name,
      label: entry.config.harness?.displayName ?? entry.name,
    })),
    pid: state.pid,
    uptimeSec: state.health?.server?.uptimeSec ?? null,
    pending: state.health?.queue?.pending ?? 0,
    advisory: state.health?.advisory ?? null,
    // 显存必须两路都能取：服务在 → /health 里的值；服务不在 → 直接问 nvidia-smi。
    // 少了后一路，「已停止」状态下这一栏就永远是空的 —— 而那恰恰是用户最想确认
    // 「真的放掉了」的时刻。
    // ⚠ 界面侧**不 spawn nvidia-smi**：用户打开桌面程序时服务通常没起，那条路径每轮询一次
    //   就要拉起一个控制台程序 —— 默认终端是 Windows Terminal 时就是「打开闪一下黑框」。
    //   这里只读服务落盘的读数（带旧化时间戳），服务在跑时优先用 /health 的实时值。
    vram: state.health?.vram ?? vramRemembered(),
    /** ⚠ 界面写「本地」不等于请求真落在本地（2026-11-01 用户的会话实际绑的是云端）。
     *  这一项是唯一的反证：服务收到过几次、最后一次是什么时候、模型名是什么。 */
    requests: state.health?.requests ?? null,
    /**
     * 引擎自报的实时表盘（2026-12-19 用户要求桌面启停面板增加表盘后接入）。
     * 原样透传 `/health.engine`（已由 src/engine-metrics.mjs 摘取并 1 s 缓存），
     * 本层**不重算任何速度**；服务停着时为 null，界面显示「—」而不是 0。
     */
    engine: state.health?.engine ?? null,
    model: {
      id: live?.id ?? config.model.id,
      file: liveFile ?? configFile,
      sizeMb: modelSizeMb,
      context: live?.contextSize ?? null,
      contextConfigured: config.model.context,
      contextDowngraded: live?.contextDowngraded ?? false,
      backend: live?.backend ?? null,
      gpuLayers: live?.gpuLayers ?? null,
      totalLayers: live?.totalLayers ?? null,
      /**
       * 本剖面**真正拿到**的池与输出额度（服务自报；服务不在时为空）。
       * 界面要显示的就这一件事：配置里那个 `--kv-capacity` 是**目标**，引擎会按本机预算再钳 ——
       * 两个数不一样时，只有这里说的是现实。
       */
      pool: live?.pool ?? null,
      quota: live?.quota ?? null,
      /**
       * **实际上限**：我们允许客户端一次要多少 token（`sampling.maxTokens`）。
       * ⚠ 必须和 `quota.output`（公式估算）分开给：界面只印后者时，
       *   「上限 32768」会被读成「只能写 8192」—— 2026-10-22 真实发生过，
       *    CLI 的 status 已经分成两行，桌面端原先还只印一个数。
       */
      maxTokens: config.sampling.maxTokens,
      thinkingBudget: Number(argOf(config.model.serve.argv, '--default-thinking-budget')) || null,
    },
    harness: {
      available: binding.available ?? false,
      active: binding.active ?? false,
      registered: binding.registered ?? false,
      // ⚠ displayName 取**路由里实际写着的那份**（patch 是 Harness 即将看到的东西），
      //   配置值只作兜底 —— 见 harness.mjs 里 routeDisplayName 的注释。
      displayName: binding.routeDisplayName ?? config.harness.displayName,
      defaultProvider: binding.defaultProvider ?? null,
      defaultModel: binding.defaultModel ?? null,
    },
    /**
     * WorkBuddy 接入状态（v21）。它是**持久登记**、与服务状态无关 ——
     * 所以这一段在服务停止时也照常读文件、照常报告（与 harness 段的脾气不同）。
     * 字段：available（文件可读且可解析）/ present（已写入的我们的条目 id）/
     * total（名册应有条数）/ stale（条目在但内容与当前配置不一致 ⇒ 该重接一次）。
     */
    workbuddy: workbuddyLinkOf(ctx).status(),
    endpoints: { inference: `http://${config.server.host}:${config.server.port}/v1` },
  };
}
