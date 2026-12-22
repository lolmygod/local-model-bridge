/**
 * 模型名册：这台服务**能**提供哪几个模型、当前加载的是哪个、客户端点名要的那个该怎么处理。
 *
 * 为什么单独一个模块：以前这个判断分散在两处，而且两处脾气不一样 ——
 * 内置路**完全忽略** `body.model`（发什么都用自己的模型），外部路才做归一。
 * 同一扇前门两种语义，是本项目最忌讳的那类不一致；现在两个模型要在客户端里
 * 「分开对应」，这个问题就从「不影响使用」升级成「选了 4B 却是 27B 在答」。
 *
 * 三条规则（顺序有意义）：
 *   ① 没写 / 写的就是当前加载的 → 照发；
 *   ② 写的是名册里**另一个**模型 → **明确拒绝**，不拿在跑的顶替；
 *   ③ 写的名字名册里没有 → 归一化并留痕（老客户端还停在旧声明上的兜底路）。
 */

/** 客户端点名了名册里另一个模型时的错误类型。线格式见 `openai.mjs` 的 errorBody。 */
const ROUTE_NOT_LOADED = 'model_not_loaded';

/**
 * @param {object} config 当前剖面的配置
 * @param {Array<{name: string, config: object}>} allProfiles 全部剖面
 */
export function rosterOf(config, allProfiles = []) {
  const list = (allProfiles ?? []).filter((entry) => entry?.config);
  const source = list.length ? list : [{ name: config.activeProfile ?? 'base', config }];
  /**
   * ⚠ 已加载的那个必须排第一：不少客户端（以及手写的探针）默认取 `data[0]`，
   *   让它落到一个「未加载」的模型上，第一条请求就以 409 收场，
   *   而报错信息再清楚，用户看到的第一印象也是「这个服务坏了」。
   */
  const rank = (entry) => (entry.config.model?.id === config.model?.id ? 0 : 1);
  return [...source]
    .sort((a, b) => rank(a) - rank(b))
    .map((entry) => ({
      profileName: entry.name,
      routeId: entry.config.harness?.routeId,
      modelId: entry.config.model?.id,
      displayName: entry.config.harness?.displayName ?? entry.config.model?.id,
      context: entry.config.model?.context,
      maxTokens: entry.config.sampling?.maxTokens,
      active: entry.config.model?.id === config.model?.id,
    }));
}

/**
 * 判定一次请求点名的模型。不改调用方传进来的对象。
 *
 * @returns {{ok: true, body: object} | {ok: false, status: number, message: string}}
 */
export function resolveRequestedModel({ config, allProfiles = [], log }, body) {
  const wanted = typeof body?.model === 'string' ? body.model : '';
  if (!wanted || wanted === config.model.id) return { ok: true, body };

  const roster = rosterOf(config, allProfiles);
  const hit = roster.find((entry) => entry.modelId === wanted);
  if (hit) {
    // ⚠ 这里一旦改成「拿在跑的顶替」，客户端界面会显示 4B 而答案是 27B 写的，
    //   且没有任何提示 —— 数字不对但看起来一切正常，正是这个项目一直在躲的那类故障。
    return {
      ok: false,
      status: 409,
      message: `当前加载的是「${config.harness?.displayName ?? config.model.id}」（${config.model.id}），`
        + `你选的是「${hit.displayName}」（${hit.modelId}）——两者不能同时在显存里。`
        + `请在桌面「本地模型」面板切到「${hit.displayName}」，`
        + `或命令行执行：node bin/control.mjs switch ${hit.profileName}`,
      code: ROUTE_NOT_LOADED,
    };
  }

  log?.(`模型名归一：客户端要「${wanted}」，本服务当前只有「${config.model.id}」`
    + ' —— 多半是客户端还停在旧声明上（Harness 只在启动时读一次路由，切完模型要完全退出重开）。');
  return { ok: true, body: { ...body, model: config.model.id } };
}
