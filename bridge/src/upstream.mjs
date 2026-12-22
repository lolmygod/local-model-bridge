/**
 * 外部引擎的生命周期：拉起 → 等它真的能服务 → 报告它自己算出的池。
 *
 * 只做三件事，判据全部取自**引擎自己打的日志**，不猜：
 *   ① 起停子进程；② 探活并核对身份；③ 把「这一档到底开了多大池」读回来。
 *
 * ⚠ 2026-10-22 起引擎用 `--kv-capacity auto`：池由引擎按「窗口 + 本机可用显存」自己定。
 *   于是原先那套「我们声明池 → 引擎拒绝 → 按引擎报的两个数降一档 → 重试」的阶梯
 *   整个不需要了 —— 它是为「池必须由我们报一个数」的旧引擎写的。现在只剩下一种
 *   引擎会拒绝的情况：连**预留余量**都腾不出来（桌面把显存吃满了），此时按它报的
 *   可用量把余量降到装得下为止，只重试一次。
 */
import fs from 'node:fs';
import path from 'node:path';
import { ENGINE_HOST, reapEndpoint, upstreamBaseUrl } from './endpoints.mjs';
import { delay, isPortListening, killPid, spawnDetached } from './proc.mjs';
import { planOutput, clampThinkingBudget, thinkingSinkTokens } from './quota.mjs';
import { engineLogPath, engineLogSince, engineLogSize, engineLogTail, parseEnginePool } from './engine-log.mjs';
import { rememberPool } from './kv-memory.mjs';
import { argOf, withArgValue } from './argv.mjs';
import { ROOT } from './root.mjs';


export { upstreamBaseUrl };

/** 我们 spawn 的前端进程的 pid 落点（见 launchEngine 里的说明）。 */
const ENGINE_PID_FILE = () => path.join(ROOT, 'state', 'engine.pid.json');

/** argv 渲染：{model} → model.path，{port} → model.serve.port。只认这两个占位符。 */
const renderArgv = (config) => config.model.serve.argv.map((entry) => entry
  .split('{model}').join(config.model.path)
  .split('{port}').join(String(config.model.serve.port)));

/**
 * `serve.env` 里允许写 `%NAME%` 引用父进程的环境变量。
 *
 * 为什么需要：PolyStrata 的 worker 要 `runtime/cuda` 里的 cuBLAS 才起得来，缺了直接
 * `0xC0000135`（找不到 DLL），而 PATH 是要**追加**而不是覆盖的 —— 配置里把系统 PATH
 * 抄一份进去，等于让它在系统更新后静默失效。合并之后再展开，`%PATH%` 取到的就是本进程的。
 */
const expandEnv = (env) => Object.fromEntries(Object.entries(env).map(([key, value]) => [
  key,
  typeof value === 'string'
    ? value.replace(/%([^%]+)%/g, (whole, name) => process.env[name] ?? whole)
    : value,
]));

/** 从引擎日志里取它自己算出的可用量（失败现场的唯一判据）。 */
const shortfallOf = (text) => {
  const hit = /requires (\d+) bytes, but only (\d+) bytes are available/.exec(text);
  return hit ? { needed: Number(hit[1]), available: Number(hit[2]) } : null;
};

/**
 * 探活 + 取身份。
 *
 * ⚠ 判据必须是**上游自己报的模型名与容量**，不能只看端口通不通：
 *   「端口有人应答」可能是上一个模型还没退干净，或者是别的程序占了端口。
 */
async function probeUpstream(config, { timeoutMs = 2000 } = {}) {
  try {
    const res = await fetch(`${upstreamBaseUrl(config)}/v1/models`, { signal: AbortSignal.timeout(timeoutMs) });
    if (!res.ok) return { ok: false, error: `HTTP ${res.status}` };
    const body = await res.json();
    const first = body?.data?.[0] ?? {};
    /**
     * ⚠⚠ `/v1/models` 返回空列表**不算就绪**，哪怕 HTTP 200。
     *   实测事故（2026-11-01）：stop 时 worker 已死、前端 python 还活着占着 8095，
     *   下一次 start 的新前端绑不上端口就退出，探活却连到了那个**残留前端** ——
     *   它答 `{"data": []}`，旧写法把 `id` 记成 null 就直接判「就绪」，
     *   于是界面显示「已就绪、上下文 262144」，而发什么请求都没有模型。
     *   判据必须是**引擎自报的模型名非空**。
     */
    if (!first.id) {
      return { ok: false, error: '/v1/models 里没有模型（引擎还在加载，或端口上是残留的前端进程）' };
    }
    /**
     * ⚠⚠ 2026-12-12 补：**Basalt 会「先列模型、后装权重」**。
     *   它的 `/v1/models` 在权重还没装完时就把 `id` 列出来了（`status.value = "loading"`），
     *   所以只按 `id` 非空判就绪 ⇒ 桥在加载期就报「已就绪、上下文 32768」，
     *   而界面上的「就绪」是假的：那段时间发请求只会排在加载后面等着。
     *   判据加在**它自己的 `/health` 的 `loaded` 字段**上（上游文档指定的就绪位）。
     *   只在字段存在时才检查 —— ninfer / llama.cpp 没有这个字段，行为不变。
     */
    const loaded = await loadStateOf(config, timeoutMs);
    if (loaded === 'loading') {
      return { ok: false, error: '引擎的 /health 说还在装权重（loaded=false 或 503 starting）' };
    }
    return {
      ok: true,
      id: first.id,
      // 两种引擎的自报字段不同：ninfer 用 max_model_len，llama.cpp 用 meta.n_ctx。
      contextSize: [first.max_model_len, first.meta?.n_ctx].find((value) => Number.isFinite(value)) ?? null,
    };
  } catch (error) {
    return { ok: false, error: error.message };
  }
}

/**
 * 读引擎 `/health` 的就绪状态：`'loaded' | 'loading' | 'unknown'`。
 *
 * ⚠ 两段都要覆盖，少一段启动就会被提前判成「就绪」：
 *   ① 前端刚起、路由还没注册完时，/health 回 **503** `{"status":"starting"}` —— 没有 `loaded` 字段；
 *   ② 前端已就绪、权重还在装时，/health 回 **200** `{"loaded":false,"loading":true}`。
 *   只有 `loaded:true`（或引擎根本没有这个契约）才算能服务。
 */
async function loadStateOf(config, timeoutMs) {
  try {
    const res = await fetch(`${upstreamBaseUrl(config)}/health`, { signal: AbortSignal.timeout(timeoutMs) });
    if (res.status === 503) return 'loading';
    if (!res.ok) return 'unknown';
    const body = await res.json();
    if (typeof body?.loaded !== 'boolean') return 'unknown';
    return body.loaded ? 'loaded' : 'loading';
  } catch {
    return 'unknown';
  }
}

/** 拉起一次引擎并等到它真的能服务。抛错时现场留在引擎日志里。 */
async function launchEngine(config, argv, log) {
  const { serve } = config.model;
  const logFile = engineLogPath(config);
  // ⚠ 水位线必须在 spawn **之前**取：引擎一起来就可能开始写日志。
  const mark = engineLogSize(config);
  log(`拉起外部引擎：${serve.exe}`);
  log(`  工作目录 ${serve.cwd}`);
  log(`  参数 ${argv.join(' ')}`);
  log(`  引擎输出 → ${logFile}`);
  const child = spawnDetached(serve.exe, argv, {
    cwd: serve.cwd,
    env: expandEnv({ ...process.env, ...(serve.env ?? {}) }),
    logFile,
    /**
     * ⚠⚠ 引擎**不能 detached**（2026-12-12 实测）：detached 的进程没有控制台，
     *   而 Basalt 的 `serve` 会拉起 `.venv\Scripts\python.exe` —— 那是 CONSOLE 子系统程序，
     *   没有可继承的控制台就**自己申请一个**，Windows 11 把它交给 Windows Terminal，
     *   于是用户看到「启动时冒出一个刷 `[server]` 日志的黑窗口」。
     *   它的父进程是长驻的 serve.mjs，不需要靠 detached 活过调用方 ⇒
     *   这里传 false，让 `windowsHide`（CREATE_NO_WINDOW）真正生效：给一个**隐藏**控制台，
     *   python 与引擎都继承它，一个窗口都不会出现。
     */
    detached: false,
  });
  let childFailure = null;
  child.once('error', (error) => { childFailure = error; });
  child.once('exit', (code) => {
    childFailure = new Error(`引擎在就绪前退出（code=${code ?? '?'}）`);
  });
  /**
   * ⚠⚠ 记下**我们 spawn 的那个 pid**，停止时靠它收，而不是靠端口。
   *
   *   本机的 `netstat` 会偶发枚举不到监听行（HANDOFF §1 已记过），而 PolyStrata 的
   *   前端 python 一旦 worker 先死，它会**继续监听端口但答空模型列表** —— 于是：
   *   ① stop 报「端口仍在监听，继续按镜像名补刀」，补的是 worker，python 留着；
   *   ② 下次 start 的新前端绑不上端口就退出，探活连到那个残留前端。
   *   pid 是唯一不依赖枚举的判据（`taskkill /PID /T /F` 还能把 worker 一起带走）。
   */
  try {
    fs.mkdirSync(path.join(ROOT, 'state'), { recursive: true });
    fs.writeFileSync(ENGINE_PID_FILE(), JSON.stringify({
      pid: child.pid, exe: serve.exe, at: new Date().toISOString(),
    }), 'utf8');
  } catch { /* 记不上不影响启动 */ }

  /**
   * ⚠ 等端口的同时**盯着日志**：引擎把失败写在日志里然后立刻退出，端口永远不会出现。
   *   只等端口就会死等满 readyMs（实测失败只要一百多毫秒，却让人对着「正在加载」
   *   白等几分钟）。见到本次启动的 FATAL 就立刻抛。
   */
  const deadline = Date.now() + serve.readyMs;
  let listening = false;
  while (Date.now() < deadline) {
    if (childFailure) throw childFailure;
    if (await isPortListening(serve.port, ENGINE_HOST, 500)) { listening = true; break; }
    const fresh = engineLogSince(config, mark);
    const shortfall = shortfallOf(fresh);
    if (shortfall) {
      throw Object.assign(new Error(`外部引擎起不来：显存不够。引擎要 ${mib(shortfall.needed)} MiB，`
        + `实测只有 ${mib(shortfall.available)} MiB 可用。\n  引擎日志：${logFile}`), { shortfall });
    }
    if (/FATAL/.test(fresh)) throw new Error(`外部引擎启动期报 FATAL：\n  ${engineLogTail(config, 3)}`);
    await delay(500);
  }
  if (!listening) {
    throw new Error(`外部引擎在 ${serve.readyMs} ms 内没有监听 ${serve.port}。启动期报错看日志尾部：\n  ${engineLogTail(config)}`);
  }
  /**
   * ⚠ 探活要重试：ninfer 是**先监听后加载**（加载期 /v1/models 回 503），
   *   只探一次会把「正在加载」误判成「起不来」。与监听等待共用同一上限。
   */
  for (;;) {
    if (childFailure) throw childFailure;
    const probe = await probeUpstream(config, { timeoutMs: 10000 });
    if (probe.ok) {
      if (probe.id && probe.id !== config.model.id) {
        // 名字对不上 ⇒ 端口上坐的是另一个模型，正是「切换后以为成功、其实在跑旧的」。
        throw new Error(`端口 ${serve.port} 上的模型是 ${probe.id}，配置期望 ${config.model.id}`
          + '（是不是上一个模型没退干净？）');
      }
      return { ...probe, ...engineQuotaOf(config, mark, argv) };
    }
    const fresh = engineLogSince(config, mark);
    const shortfall = shortfallOf(fresh);
    if (shortfall) {
      throw Object.assign(new Error(`外部引擎起不来：显存不够（权重已载入后失败）。\n  引擎日志：${logFile}`), { shortfall });
    }
    if (/FATAL/.test(fresh)) throw new Error(`外部引擎启动期报 FATAL：\n  ${engineLogTail(config, 3)}`);
    if (Date.now() > deadline) {
      throw new Error(`端口 ${serve.port} 已监听但 ${serve.readyMs} ms 内探不到可服务的模型：${probe.error}`);
    }
    await delay(1000);
  }
}

/**
 * 读回引擎**实际采用**的池，并据此算输出额度。
 *
 * ⚠ `--kv-capacity auto` 下，「我们声明了多少」不再有答案（argv 里是字符串 auto），
 *   所以 `declared` 为 null；唯一的判据是引擎自己打的 `capacity | KV N tokens`。
 * ⚠ 启动这一刻还没有真实请求，`sink` 只能用实测前缀估（`[kvmem-alloc]` 要等第一个请求）。
 *   结果里带 `measuredPrefix`，别把估算值当实测值传给下游做判据。
 */
function engineQuotaOf(config, mark, argv) {
  const parsed = parseEnginePool(engineLogSince(config, mark));
  if (!parsed?.resident) return { pool: null, quota: null };
  const declaredRaw = argOf(argv, '--kv-capacity');
  const declared = Number(declaredRaw);
  /**
   * 前缀只能估：0.11.0 不再打每条请求的 `[kvmem-alloc] prefix=`（实测日志里一条都没有），
   * 所以没有「实测前缀」可用。常数取的是高估方向（见 quota.mjs 的 OUTPUT_SINK_TOKENS），
   * 估算因此偏保守 —— 偏保守的代价只是思考上限小一点，偏乐观的代价是正文被吃光。
   */
  const measuredPrefix = null;
  const quota = planOutput({
    residentTokens: parsed.resident,
    contextTokens: config.model.context,
    sinkTokens: thinkingSinkTokens(measuredPrefix),
  });
  const budget = Number(argOf(argv, '--default-thinking-budget'));
  return {
    pool: { resident: parsed.resident, declared: Number.isFinite(declared) ? declared : null },
    quota: quota ? { ...quota, thinkingBudget: Number.isFinite(budget) ? budget : null, measuredPrefix } : null,
  };
}

/**
 * 把思考上限钳到**这一档真的能给**的范围里。
 *
 * ⚠ 为什么必须钳：推理模型的思考与正文共用同一块输出预算。实测事故 —— 池被桌面压力压小
 *   ⇒ 输出 12288，而思考上限也是 12288 ⇒ 思考吃光预算、`finish=length`、**正文 0 字符**。
 * ⚠ 上限取哪一档：先按「上次实测的池」算输出额度，再套一个固定安全网
 *   （`THINKING_SAFETY_CAP`）。实测自然思考中位 ≈200、最大 2906，6K 的安全网
 *   几乎不会咬到，却能在池被压小时保住正文。**别把它当分配旋钮** ——
 *   压思考换不到正文，只会让答案变差。
 */
function budgetedArgv(config, argv, log) {
  const at = argv.indexOf('--default-thinking-budget');
  if (at < 0) return argv;
  const desired = Number(argv[at + 1]);
  /**
   * ⚠ 2026-10-22 修正：这里**不再用「估算的输出额度」去砍思考上限**。
   *
   * 旧写法用 `planOutput(上次的池)` 估一个输出额度（`池 − 前缀 − 检索`），再把思考压到
   * `额度 − 正文保底`。两个误差叠在一起，把 20480 一路砍到 **4096**：
   *   ① 前缀用的还是 43 工具时代的常数 11,445，而实际前缀 ≈4.5K ⇒ 额度被低估约 7K；
   *   ② 额度本身是**公式镜像**，而引擎 0.11.0 的真实约束是「输出租约（max_tokens）≤ 池」，
   *      不是「思考 ≤ 池−前缀−检索」。
   * 判据（上游 README 第 2 条 + docs/03 §A7）：`max_tokens ≥ 思考预算 + 交付物`。
   * ⇒ 思考上限只跟 **max_tokens** 对齐，池的事交给「max_tokens ≤ 池」那条守门去管。
   */
  const clamped = clampThinkingBudget({ desired, outputTokens: config.sampling.maxTokens });
  const tokens = clamped.tokens;
  if (!Number.isFinite(tokens) || tokens <= 0 || tokens === desired) return argv;
  log(`思考上限 ${desired} → ${tokens}（sampling.maxTokens ${config.sampling.maxTokens}`
    + ` − 正文保底 ${clamped.reason === 'pool-too-small' ? '后装不下' : '4096'}）`);
  return withArgValue(argv, '--default-thinking-budget', tokens) ?? argv;
}

/**
 * 拉起外部引擎。
 *
 * 显存不够时只做**一件事**：按引擎报的可用量把 `--kv-headroom-mib` 降到装得下，重试一次。
 * 再不够就如实报错 —— 引擎的账比我们的估算准，它说装不下就是装不下。
 */
export async function startUpstream(config, log) {
  let argv = budgetedArgv(config, renderArgv(config), log);
  for (let attempt = 0; ; attempt += 1) {
    try {
      const probe = await launchEngine(config, argv, log);
      if (Number.isFinite(probe.pool?.resident)) rememberPool(config, log, probe.pool.resident);
      reportQuota(config, probe, log);
      /**
       * ⚠ 上游 README 的硬规则：**客户端 `max_tokens` 不要超过设备池**（输出租约别占着不放），
       *   否则可能撞 `Paged KV reservation invariant was violated`（整机 503，而 /v1/models 仍 200）。
       *   这条只能告警不能改：真正决定要多少的是客户端，改它等于替用户做决定。
       */
      if (probe.pool?.resident && config.sampling.maxTokens > probe.pool.resident) {
        /**
         * ⚠ 这里曾经是 warn，每次启动都刷一次「maxTokens 大于池」。
         *   现在它是**误导**：准入层（admission.mjs）会按池把单次预算夹到
         *   「池 − 题面 − 余量」，而且写的是引擎真正读的 `max_completion_tokens`。
         *   所以 `sampling.maxTokens` 现在只是「我们允许的上限」，不是「引擎会拿到的数」。
         *   降成 info，并把这句说清楚 —— 一条每次启动都刷、且结论是错的告警，
         *   会让人以为池有问题，而真正要看的是 `status` 里的「引擎上次收到 N」。
         */
        log.info(`sampling.maxTokens ${config.sampling.maxTokens} 大于本档设备池 ${probe.pool.resident}：`
          + (config.admission?.ring
            ? 'ring 剖面按逻辑上下文与时间预算分配输出，设备池由引擎作为工作集管理。'
            : '实际会由准入层按池夹紧，引擎拿到的是夹紧后的数。'));
      }
      return probe;
    } catch (error) {
      /**
       * ⚠ 启动失败必须**把已经拉起的引擎收干净**：`launchEngine` 是先 spawn 再探活的，
       *   探活失败（模型名不符 / 超时 / 参数错）时子进程可能还活着并占着显存。
       *   实测事故：失败的这次留下一个 30K 池的引擎，下一次 `start` 探到端口有人、
       *   身份也对，于是**接管了那个残留进程** —— 而它的 capacity 行在本次日志水位之前，
       *   桥读不到池（/health 的 pool 变成 null），排查时看起来像"引擎不自报池"。
       */
      try { await stopUpstream(config, log); } catch { /* 保洁失败不掩盖真错 */ }
      const shortfall = error.shortfall ?? null;
      const headroom = Number(argOf(argv, '--kv-headroom-mib'));
      // 只在「预留余量要得比机器能给的多」这一种失败上退让，且只退一次。
      const next = shortfall && Number.isFinite(headroom) && attempt === 0
        ? Math.max(128, Math.floor(shortfall.available / 1048576) - 64)
        : null;
      if (!next || next >= headroom) throw error;
      log.warn(`⚠ 显存余量不够：引擎要求 ${mib(shortfall.needed)} MiB，实测可用 ${mib(shortfall.available)} MiB`
        + ` → --kv-headroom-mib ${headroom} 降到 ${next} 重试（只退这一档）`);
      argv = withArgValue(argv, '--kv-headroom-mib', next) ?? argv;
    }
  }
}

/**
 * 把本次拿到的额度写进日志 —— 这一行是核心读数，缺了它「输出为什么短」只能读源码。
 * ⚠ 措辞必须说清哪部分是实测、哪部分是估算。
 */
function reportQuota(config, probe, log) {
  const { pool, quota } = probe;
  if (!quota) {
    /**
     * ⚠ 只有**会自报池的引擎**（ninfer 的 `capacity | KV …`）缺这行才值得告警。
     *   PolyStrata 的架构里没有「池」这个概念（历史住 RAM、显存只放当前请求），
     *   对它每次启动刷一条 warn，会让人以为启动有毛病 —— 而它什么都好。
     */
    const declaresPool = config.model.serve.argv.includes('--kv-capacity');
    if (declaresPool) {
      log.warn('引擎没有打 `capacity | KV …` 那一行，本次拿不到池的实测值（额度未知）。');
    } else {
      log.info('本引擎不自报池（历史在系统内存、显存只放当前请求）；准入层按「池未知」放行，'
        + '超长题面由引擎自己的容量检查负责。');
    }
    return;
  }
  const clamped = Number.isFinite(pool?.declared) && pool.declared > pool.resident
    ? `；声明 ${pool.declared} 已被引擎按本机预算钳到 ${pool.resident}`
    : '';
  const amount = quota.feasible ? quota.output : '< 8192';
  log(`每响应上限 ${config.sampling.maxTokens} token（sampling.maxTokens；思考上限 ${quota.thinkingBudget ?? '?'}）`);
  log(config.admission?.ring
    ? `准入：ring 按逻辑上下文 ${config.model.context} 分配；设备池 ${quota.cap} 只是引擎工作集，时间预算限制单段输出`
    : `准入：题面 + 输出 ≤ 池 ${quota.cap} 才放行；超了先裁最老历史，仍超就 503（不发给引擎）`);
  log(`公式估算 ${amount} token（池 ${quota.cap} − 前缀 ${quota.sink} − 检索 ${quota.retrieval}`
    + `｜思考上限 ${quota.thinkingBudget ?? '?'}`
    + `｜池为引擎实测，前缀按${Number.isFinite(quota.measuredPrefix) ? '实测+边际' : '客户端典型负载'}假设）${clamped}`);
  if (!quota.feasible) {
    log.warn('  池小于「系统+工具前缀 + 8192 输出」：超池题面会走检索（能答，但更慢、长文可能降质）。'
      + '关掉占显存的程序后重启可拿回额度，或换更小的工具表。');
  }
}

/**
 * 停外部引擎：先按端口杀，再按镜像名补刀（崩掉的残留不监听端口，只按端口会漏）。
 * 序列本身在 `endpoints.mjs` —— 控制面那两条停止路径用的是同一份实现。
 */
export async function stopUpstream(config, log) {
  const { serve } = config.model;
  /**
   * ⚠ 先按**记下的 pid** 收（`/T` 会带走 worker），再走原来的端点表兜底。
   *   为什么这一层不能省：端口枚举在本机偶发失灵，而 PolyStrata 的前端在 worker 死后
   *   仍占着端口、答空模型列表 —— 只按端口与镜像名收，会把它留成下一次启动的路障。
   */
  let killedByPid = 0;
  try {
    const saved = JSON.parse(fs.readFileSync(ENGINE_PID_FILE(), 'utf8'));
    if (Number.isFinite(saved?.pid) && await killPid(saved.pid)) {
      killedByPid = 1;
      log?.(`已按上次记录的 pid ${saved.pid} 结束前端进程树。`);
    }
  } catch { /* 没有记录 / 已经退出 / 格式不对：交给端点表 */ }
  try { fs.rmSync(ENGINE_PID_FILE(), { force: true }); } catch { /* 删不掉无所谓 */ }

  const killed = await reapEndpoint({
    role: '引擎',
    port: serve.port,
    host: ENGINE_HOST,
    exe: serve.exe ?? null,
    // 与 endpointsOf 同一口径：补刀要打真正占显存的那个进程名（见 schema 的 workerImage）。
    image: serve.workerImage ?? (serve.exe ? path.basename(serve.exe) : null),
  }, { waitMs: 10000, log });
  return killed + killedByPid;
}
