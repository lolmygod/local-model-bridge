/**
 * HTTP 层：OpenAI 兼容端点、串行队列、请求分派、优雅关停。
 *
 * 这一层只做三件事：**收请求 → 判模型名与工具表 → 交给转发层**。
 * 生成语义在引擎；预算、续写、异常帧与取消由 proxy/relay 统一处理。
 *
 * 三条硬约束（都来自实测）：
 *   · **一次只跑一个生成**：消费级显卡上并发只会互挤显存，串行反而更快更稳；
 *   · **客户端断开必须让上游停下**：否则权重会为一个没人等的结果继续算到 max_tokens；
 *   · 加载期**先监听再加载**（见 createLoadingServer）。
 */
import http from 'node:http';
import { pathnameOf, readJson, sendJson, sendPreflight } from './httpx.mjs';
import { errorBody, modelCard } from './openai.mjs';
import { applyToolPolicy, splitToolNames } from './tools.mjs';
import { proxyChat, requestStats } from './proxy.mjs';
import { rosterOf, resolveRequestedModel } from './roster.mjs';
import { engineMetricsOf } from './engine-metrics.mjs';

const errorType = (status) => (status >= 500 ? 'server_error' : 'invalid_request_error');

/** 串行队列：并发请求排成一队，保留待处理数量供 /health 观测。单个失败不影响后继。 */
function createQueue(max) {
  const lanes = Array.from({ length: Math.max(1, max) }, () => Promise.resolve());
  let waiting = 0;
  return {
    get pending() { return waiting; },
    run(task) {
      const lane = waiting % lanes.length;
      waiting += 1;
      const started = lanes[lane].then(task, task);
      const settle = () => { waiting -= 1; };
      lanes[lane] = started.then(settle, settle);
      return started;
    },
  };
}

/**
 * 加载期占位服务：模型还在读权重时先监听端口。
 *
 * ⚠ 为什么必须占位而不能「加载完再 listen」：客户端发请求时若端口没人应答，
 *   它看到的是 connection refused —— 那是「服务不存在」的语义，会被客户端当成配置错误；
 *   而 503 + 一句「仍在加载」是「服务在、还没好」的语义，客户端会重试。
 *
 * ⚠ `/v1/models` 也必须在这里就能答，而且**答的是声明值**：这是客户端开机后最先发的
 *   请求之一，此时 404 会让它把「模型不存在」当成结论，于是报配置错误甚至回退到云端。
 */
export function createLoadingServer({ config, log, vram }) {
  return http.createServer(async (req, res) => {
    const pathname = pathnameOf(req);
    if (req.method === 'OPTIONS') return sendPreflight(res);
    if (pathname === '/health') {
      return sendJson(res, 200, {
        status: 'loading',
        profile: config.activeProfile ?? null,
        model: { id: config.model.id },
        vram: await vram?.(),
      });
    }
    if (req.method === 'GET' && pathname === '/v1/models') {
      return sendJson(res, 200, {
        object: 'list',
        data: [modelCard(config.model.id, { contextSize: config.model.context }, config.sampling.maxTokens)],
      });
    }
    if (pathname.startsWith('/v1/')) {
      return sendJson(res, 503, errorBody('模型仍在加载，请稍候（/health 会转为 ok）', 'server_error', 503));
    }
    return sendJson(res, 404, errorBody(`加载中，未实现的端点: ${req.method} ${pathname}`, 'invalid_request_error', 404));
  });
}

/**
 * @param {object} options
 * @param {object} options.engine  createEngine() 的初始结果
 * @param {Function} [options.getEngine] 看门狗重启后读取当前实例；缺省用初始 engine
 * @param {object} options.config  已校验配置
 * @param {Function} options.log
 * @param {()=>Promise<object|null>} [options.vram]
 * @param {Array<{name: string, config: object}>} [options.allProfiles] 全部剖面 ——
 *   `/v1/models` 据此报出「这台服务能提供哪些模型」，点名另一个时也能给出明确拒绝。
 */
export function createServer({
  engine, getEngine = null, config, log, vram, allProfiles = [], onShutdown, onUpstreamDown = null,
}) {
  const currentEngine = () => getEngine?.() ?? engine;
  const queue = createQueue(config.server.maxConcurrent);
  const modelId = config.model.id;
  const roster = rosterOf(config, allProfiles);
  const limitBytes = config.server.requestBodyLimitMb * 1024 * 1024;
  const { sampling } = config;

  /**
   * 工具策略**只在这里拆一次** —— 分派点与 /health 用同一份，
   * 避免「两处各拆一次、Trim 规则还不一样」那种静默漂移。
   */
  const toolPolicy = {
    mode: config.tools.mode,
    keep: splitToolNames(config.tools.keep),
    deny: splitToolNames(config.tools.deny),
    log,
  };

  /**
   * ⚠ 单个请求的异常**绝不能升级成进程退出**：统一 catch 成一条应答，再挂进程级兜底。
   * ⚠ 请求体格式错误走 `readJson` 抛出的 400（带 status），不会被记成 error 日志 ——
   *   那是客户端的问题，不是服务端的问题，混在一起会把真故障淹掉。
   */
  const server = http.createServer((req, res) => {
    handle(req, res).catch((error) => {
      const status = error.status ?? 500;
      if (status >= 500) log.error(`请求处理失败: ${error.message}`);
      if (!res.headersSent) sendJson(res, status, errorBody(error.message, errorType(status), status));
      else if (!res.writableEnded) res.end();
    });
  });

  async function handle(req, res) {
    const pathname = pathnameOf(req);
    if (req.method === 'OPTIONS') return sendPreflight(res);
    /**
     * **自请关停**：控制面点「停止」时的首选路径。
     *
     * ⚠ 为什么不是「外部 taskkill」：杀进程靠 `netstat -ano` 找 PID，而这台机器上实测
     *   `netstat` 会偶发地枚举不到 node 的监听行（同一个端口 /health 答得响，
     *   netstat 里一条 LISTENING 都没有）⇒ 找不到人 ⇒ 用户点了停止什么也没发生。
     * ⚠ 顺序必须是**先回执、后关停**，且挂在 `finish` 上：shutdown() 最后是 process.exit，
     *   直接调用会把没 flush 的响应丢掉，调用方看到 ECONNRESET。
     */
    if (req.method === 'POST' && pathname === '/__shutdown') {
      res.once('finish', () => {
        setTimeout(() => { try { onShutdown?.('控制面请求停止'); } catch { /* 已在关停中 */ } }, 50);
      });
      return sendJson(res, 200, { ok: true, profile: config.activeProfile ?? null, pid: process.pid });
    }
    // 健康检查不设门槛：它是「进程活着吗」的探针，鉴权失败会与「进程死了」混为一谈。
    if (pathname === '/health') return health(res);
    if (req.method === 'GET' && pathname === '/v1/models') return models(res);
    if (req.method === 'POST' && pathname === '/v1/chat/completions') return chatCompletions(req, res);
    if (req.method === 'POST' && pathname === '/v1/completions') return legacyCompletions(req, res);
    return sendJson(res, 404, errorBody(`未实现的端点: ${req.method} ${pathname}`, 'invalid_request_error', 404));
  }

  async function health(res) {
    const status = currentEngine().status();
    // ⚠ /health 是给人和脚本看的**事实集合**，不是界面契约 —— 字段宁多勿少。
    sendJson(res, 200, {
      status: 'ok',
      profile: config.activeProfile ?? null,
      model: { id: modelId, ...status },
      vram: await vram?.(),
      server: {
        host: config.server.host,
        port: config.server.port,
        uptimeSec: Math.round(process.uptime()),
        pid: process.pid,
      },
      queue: { pending: queue.pending },
      /** ⚠ 这一项存在的唯一理由：分辨「界面写着本地」与「请求真的落在本地」。 */
      requests: requestStats(),
      tools: {
        mode: toolPolicy.mode,
        keep: toolPolicy.keep,
        // 被本层从工具表里删掉的名字。排查「模型为什么不用某个工具」时第一现场就在这里。
        deny: toolPolicy.deny,
      },
      sampling: { maxTokens: sampling.maxTokens },
      /**
       * 引擎自己的表盘读数（解码/预填速度、首字、命中率、SSD 占比、专家槽位）。
       * ⚠ 一律取引擎 `/metrics` 自报的值，本层不做任何换算；引擎没起或正在切换时为 null。
       */
      engine: await engineMetricsOf(config),
      // 客户端（含 Harness 路由声明）必须按**实际值**对齐，错位就是 context shift 失败。
      advisory: status.contextDowngraded
        ? `上下文已由 ${status.requestedContext} 降级到 ${status.contextSize}，请重跑 bind 对齐声明`
        : null,
    });
  }

  /**
   * 模型列表：名册里**全部**都报，并用 `display_name` 标出哪个没加载。
   * ⚠ 只报「在跑的那个」会让客户端以为这台服务只有一个模型；只报不标又会让客户端
   *   以为两个都能直接用。`display_name` 是 OpenAI 规范里本来就有的字段。
   */
  const models = (res) => sendJson(res, 200, {
    object: 'list',
    data: roster.map((entry) => {
      const card = modelCard(entry.modelId, {
        contextSize: entry.active ? currentEngine().status().contextSize : entry.context,
      }, entry.maxTokens ?? sampling.maxTokens);
      return {
        ...card,
        name: entry.displayName,
        display_name: entry.active ? entry.displayName : `${entry.displayName}（未加载）`,
      };
    }),
  });

  async function chatCompletions(req, res) {
    const body = await readJson(req, limitBytes);
    if (!Array.isArray(body.messages) || body.messages.length === 0) {
      throw Object.assign(new Error('messages 必须是非空数组'), { status: 400 });
    }
    return dispatchCompletion(req, res, body);
  }

  /** /v1/completions：老式 prompt 接口，包成一条 user 消息后走同一条路径。 */
  async function legacyCompletions(req, res) {
    const body = await readJson(req, limitBytes);
    const prompt = typeof body.prompt === 'string' ? body.prompt : String(body.prompt ?? '');
    if (!prompt) throw Object.assign(new Error('prompt 不能为空'), { status: 400 });
    return dispatchCompletion(req, res, { ...body, messages: [{ role: 'user', content: prompt }] });
  }

  /**
   * **唯一的分派点**：谁来做这次推理、用哪张工具表。
   *
   * ⚠ 工具表过滤必须**只在这一处**：engine 走原字节转发，生成路径根本不经过本层，
   *   写在内层（历史上写过）会变成「配置、日志、/health 都显示已生效，模型面前一张没少」。
   * ⚠ 「客户端点名的是哪个模型」也在这里判，**只有一条规则**（`roster.mjs`）：
   *   选 A 得 B 是这一层最不能出现的事故。
   */
  function dispatchCompletion(req, res, body) {
    const resolved = resolveRequestedModel({ config, allProfiles, log }, body);
    if (!resolved.ok) {
      log.warn(`拒绝请求：${resolved.message}`);
      return sendJson(res, resolved.status, errorBody(resolved.message, resolved.code, resolved.status));
    }
    const payload = applyToolPolicy(resolved.body, toolPolicy);
    const controller = new AbortController();
    const abort = () => controller.abort();
    const onClose = () => { if (!res.writableEnded) abort(); };
    req.once('aborted', abort);
    res.once('close', onClose);
    return queue.run(() => {
      if (controller.signal.aborted) return undefined;
      // 在真正出队时才读当前引擎：看门狗可能已在等待期间换了实例与池。
      const pool = currentEngine().status().pool?.resident ?? null;
      return proxyChat({
        config, body: payload, res, log, pool, onUpstreamDown, signal: controller.signal,
      });
    }).finally(() => {
      req.off('aborted', abort);
      res.off('close', onClose);
    });
  }

  /**
   * ⚠⚠ **必须关掉 Node 默认的 5 分钟请求超时**，否则长回答会被半路掐断。
   *   默认 `server.requestTimeout = 300000`：实测一次 9,563 token 的思考在 **5m07s** 时
   *   `connection closed`，引擎记 `cancelled`，客户端拿到 502 —— 看起来像"引擎不可达"，
   *   实际是桥自己的 HTTP 服务端把连接收了。
   *   本服务是**长生成**服务（一段几十秒到几分钟很常见），这个默认值不适用。
   */
  server.requestTimeout = 0;
  server.headersTimeout = 60000;
  server.timeout = 0;

  const listen = () => new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(config.server.port, config.server.host, () => resolve(server.address()));
  });

  const close = () => new Promise((resolve) => {
    server.closeAllConnections?.();
    server.close(() => resolve());
  });

  return { listen, close };
}
