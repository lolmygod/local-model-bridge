/**
 * 跨字段规则：单个字段的类型/范围由 `schema.mjs` 管，**字段之间的关系**在这里。
 *
 * 为什么单独一个文件：这套规则的**改动频率最高**（换引擎、换 dtype、改额度都要动它），
 * 而每条规则都对应一次实测事故 —— 它们的注释与判据一样重要，混在大文件里容易被顺手删掉。
 *
 * ⚠ 它跑在**叠加之后**的配置上（`config.mjs` 的 `resolveConfig`），所以能同时看见
 *   「剖面覆盖后的值」与「基座的值」—— 这是它成立的前提。
 */
import fs from 'node:fs';
import { FIELDS, getPath, checkValue } from './schema.mjs';
import { planOutput, hostKvMibForContext, OUTPUT_SINK_TOKENS, OUTPUT_FLOOR_TOKENS, ANSWER_FLOOR_TOKENS } from './quota.mjs';

/**
 * 校验一份**已解析**的配置，返回问题清单（空数组 = 通过）。
 * 单独导出是为了让守门能被自检直接驱动 —— 两处写同一额度这种漂移，
 * 只在真实启动路径上等它发生，代价是被白停一次模型。
 */
export function validate(config) {
  const problems = [];
  for (const [dotted, field] of Object.entries(FIELDS)) {
    const value = getPath(config, dotted);
    if (value === undefined) {
      // ⚠ 可选字段只对「某些剖面才有意义」的项开放；它们的必填性由下面的跨字段规则表达。
      if (!field.optional) problems.push(`${dotted} 缺失（配置文件中必须有这一项）`);
      continue;
    }
    problems.push(...checkValue(dotted, value, field));
    if (field.mustExist && typeof value === 'string' && !fs.existsSync(value)) {
      problems.push(`${dotted} 指向的路径不存在: ${value}`);
    }
  }
  problems.push(...unknownPaths(config));
  const { server, control } = config;
  if (server?.port === control?.port) problems.push('control.port 不能与 server.port 相同');
  for (const key of ['provider', 'model']) {
    if (typeof config.harness?.fallback?.[key] !== 'string') {
      problems.push(`harness.fallback.${key} 必须是字符串`);
    }
  }

  /**
   * 分段续写：`segmentTokens` 必须**小于** `maxTokens`，否则永远切不出第二段 ——
   * 而配置看起来"开了"，行为与关闭一模一样（最坏的一种"配了没用"）。
   */
  const segment = config.sampling?.segmentTokens;
  if (Number.isFinite(segment) && segment > 0
    && segment >= (config.sampling?.maxTokens ?? 0)) {
    problems.push(`sampling.segmentTokens (${segment}) 必须小于 sampling.maxTokens`
      + ` (${config.sampling.maxTokens})：否则一段就装下了，永远切不出第二段`);
  }

  const argv = config.model?.serve?.argv;
  // argv 里没有 {model} 的后果是「引擎起来了但没有模型」——它可能监听端口却拒绝一切请求，
  // 而排查要从几百行参数里找一个没写的占位符。在配置期挡掉。
  if (Array.isArray(argv) && !argv.some((entry) => entry.includes('{model}'))) {
    problems.push('model.serve.argv 里必须有一项包含占位符 {model}（会被替换成 model.path）');
  }
  /**
   * ⚠ 下面几条是「同一个量写在两处」的漂移守门。它们都**不会报错**，只会让症状出现在别处：
   *   · `--default-max-tokens` 与 sampling.maxTokens 各存一份输出额度，谁小谁生效，
   *     而小的一方藏在几百行 argv 里 —— 症状是「客户端要 8192、引擎只给 2048」；
   *   · 思考预算与正文共用同一块输出：思考上限顶到 maxTokens ⇒ 正文一个字都写不出来；
   *   · `--max-context` 与 model.context 错位 ⇒ 绑定用的是上游自报值，输出预算按错的算。
   */
  const declared = argvValue(argv, '--default-max-tokens');
  if (Number.isFinite(declared) && declared < config.sampling?.maxTokens) {
    problems.push(`--default-max-tokens (${declared}) 小于 sampling.maxTokens (${config.sampling.maxTokens})`
      + '：桥接按后者放行，引擎却按前者截断');
  }
  const budget = argvValue(argv, '--default-thinking-budget');
  /**
   * ⚠⚠ 这条校验的**语义**在分段续写上线后必须改，否则它会把用户的长文本需求直接钳死。
   *
   * 旧语义：「sampling.maxTokens 是单次输出的上限」，所以思考 + 正文保底不能超过它。
   * 新语义：**sampling.maxTokens 是客户端能要的总量**，由分段续写分摊到多段
   *   （首段受时间预算、续写段受 `segmentTokens`），每一段内部由
   *   `thinkingForSegment()` 保证「思考 ≤ 段预算 − 正文保底」。
   *
   * 2026-10-22 实测踩到：为了让这条校验通过，把 maxTokens 压到 12,288，
   * 结果客户端要 32,768 时被 `clampOutputBudget` 半路钳掉 —— 用户感受到的就是
   * 「长文本永远写不出来」，而日志里只有一行不显眼的封顶提示。
   *
   * ⇒ 只在**没开分段**时严格校验（那时 maxTokens 确实是单次上限）；
   *   开了分段就校验续写段本身是否合理。
   */
  const segments = config.sampling?.segmentTokens ?? 0;
  if (Number.isFinite(budget) && segments <= 0
    && budget + ANSWER_FLOOR_TOKENS > config.sampling?.maxTokens) {
    problems.push(`--default-thinking-budget (${budget}) + 正文保底 (${ANSWER_FLOOR_TOKENS})`
      + ` 超过 sampling.maxTokens (${config.sampling?.maxTokens})：思考顶满后正文一个字都写不出来`
      + '（要么调大 maxTokens，要么开 sampling.segmentTokens 让长回答分段续写）');
  }
  if (segments > 0 && segments < 2048) {
    problems.push(`sampling.segmentTokens (${segments}) 小于 2048：引擎的 per-request`
      + ' thinking_budget 下限是 1024，再留不出正文，续写段只会空转');
  }
  // ⚠ 别名按**引擎**分组：ninfer 用 `--max-context` / `--model-id`，llama.cpp 用 `-c` / `--alias`，
  //   PolyStrata 的 frontend 用 `--context` / `--model-alias`。漏掉一组，那一组的守门就默默不生效。
  const argvContext = argvValue(argv, '--max-context', '-c', '--context');
  if (Number.isFinite(argvContext) && argvContext !== config.model?.context) {
    problems.push(`引擎 argv 的上下文 (${argvContext}) 与 model.context (${config.model?.context}) 不一致`
      + '：两处必须同进同退（前者是给引擎的地址空间，后者是桥接的声明与兜底）');
  }
  // 模型名同理：引擎启动时会自报模型名，与配置不一致会被 startUpstream 判成
  // 「端口上坐着另一个模型」而拒绝启动 —— 配置期就能挡掉。llama.cpp 的对应 flag 是 `--alias`，
  // PolyStrata frontend 是 `--model-alias`（它就是 `/v1/models` 里那个 id）。
  const argvModelId = argvString(argv, '--model-id', '--alias', '--model-alias');
  if (argvModelId && argvModelId !== config.model?.id) {
    problems.push(`引擎 argv 的模型名 (${argvModelId}) 与 model.id (${config.model?.id}) 不一致`);
  }
  /**
   * 宿主池必须装得下**一整条满档上下文**，否则长文跑到一半只能被迫换出，
   * 症状是很难归因的 `no page to stage in`（HTTP 500）—— 而起因只是这个数写小了。
   * ⚠ 需求按 `--kv-dtype` 现算：写死一种格式的常数会让这条守门在另一种格式上差 41%。
   */
  const hostKv = argvValue(argv, '--host-kv-mib');
  const kvDtype = argvString(argv, '--kv-dtype');
  if (Number.isFinite(hostKv) && Number.isFinite(argvContext)) {
    const needed = hostKvMibForContext({ contextTokens: argvContext, dtype: kvDtype });
    if (hostKv < needed) {
      problems.push(`--host-kv-mib (${hostKv} MiB) 装不下满档上下文所需 ≈${needed} MiB`
        + `（按 --kv-dtype ${kvDtype ?? '未声明 → 按最费的 rk8v4 估'} 折算）`
        + '；长文会被迫换出，可能出现 `no page to stage in` 的 500');
    }
  }
  /**
   * `--kv-capacity` 若写成**显式值**，它必须装得下「前缀 + 输出地板」。
   * `auto` 不参与 —— 池由引擎定，这里没有可校验的声明。
   */
  const cap = argvValue(argv, '--kv-capacity');
  if (Number.isFinite(cap)) {
    const quota = planOutput({ residentTokens: cap, contextTokens: config.model?.context });
    if (quota && !quota.feasible) {
      problems.push(`--kv-capacity (${cap}) 连「系统+工具前缀（约 ${OUTPUT_SINK_TOKENS} token）`
        + ` + ${OUTPUT_FLOOR_TOKENS} 输出」都装不下：超池题面只能靠检索硬扛，几乎不可用`);
    }
  }
  return problems;
}

/**
 * 配置里出现**字段表没有的路径** ⇒ 拼错或已退役。静默忽略是最坏的选项：
 * 用户以为改生效了，而程序从来没读过它。
 */
function unknownPaths(config) {
  const problems = [];
  // 字段表是「叶子路径」；`model.serve` 这类中间层不是叶子，但它是合法的容器。
  const containers = new Set();
  for (const dotted of Object.keys(FIELDS)) {
    const parts = dotted.split('.');
    for (let i = 1; i < parts.length; i += 1) containers.add(parts.slice(0, i).join('.'));
  }
  const isPlain = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
  const walk = (node, prefix) => {
    for (const [key, value] of Object.entries(node ?? {})) {
      const dotted = prefix ? `${prefix}.${key}` : key;
      const field = FIELDS[dotted];
      if (field) {
        // 容器型字段（object / stringMap）整体校验，不再往下钻。
        const container = ['object', 'stringMap', 'stringArray'].includes(field.type);
        if (!container && isPlain(value)) walk(value, dotted);
        continue;
      }
      if (isPlain(value) && containers.has(dotted)) {
        walk(value, dotted);
        continue;
      }
      // 未知的**父级**只报一次，不下钻 —— 否则一个写错的根键会引出十几条噪音。
      problems.push(`${dotted} 不是认识的配置项（拼错了，或者已经从 schema.mjs 里退役）`);
    }
  };
  walk(config, '');
  return problems;
}

/** 取 argv 里某个 `--flag 值` 形式的取值（数值）。同一语义的 flag 可以传多个别名（`--max-context` / `-c`）。 */
function argvValue(argv, ...flags) {
  const raw = argvString(argv, ...flags);
  const value = Number(raw);
  return Number.isFinite(value) ? value : undefined;
}

/** 取 argv 里某个 `--flag 值` 形式的取值（字符串）。按别名顺序取第一个命中的。 */
function argvString(argv, ...flags) {
  if (!Array.isArray(argv)) return undefined;
  for (const flag of flags) {
    const index = argv.indexOf(flag);
    const value = index >= 0 ? argv[index + 1] : undefined;
    if (typeof value === 'string') return value;
  }
  return undefined;
}
