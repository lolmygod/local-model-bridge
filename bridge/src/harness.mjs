/**
 * DeepSeek Harness 接入层：把「本地模型可用」做成一枚可开关的绑定。
 *
 * 绑定 = patch 层里两个条目，缺一不可：
 *   · `llm-pi-ai`            声明 provider 路由 —— Harness 才知道存在这么个模型；
 *   · `agent-default-model`  把默认模型指向它。
 * 只写前者：模型出现在列表里但默认不走它；只写后者：默认指向一条不存在的路由，请求全失败。
 * 两个条目必须同进同退 —— 这是本模块存在的全部理由。
 *
 * ⚠⚠ 唯一能致命的契约：路由**必须带 Authorization 头**。
 *   pi-ai 的 openai-completions 实现在既无 apiKey 又无该头时直接 throw
 *   「No API key for provider」，**请求还没发出去**就失败。本地网关不校验，
 *   但客户端库不管这个。值写网关的 token，这样日后打开鉴权两边不会错位。
 *
 * ⚠ 关掉时要**还原** `agent-default-model` 而不是删条目：删了会落到 bundle 默认上，
 *   那未必是用户要的。做法是首次安装时把当时那段**原样存档**，卸载时据以恢复。
 *
 * ⚠ 用**行操作**而不是 YAML 序列化：patch 文件里混着用户的注释与十几个不相干的条目，
 *   过一遍 YAML 库会把注释抹掉、把格式重排。只动属于我们的那两段，其余原样保留。
 */
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

const ROUTE_PLUGIN = '@deepseek-ai/dsh-llm-pi-ai';
const DEFAULT_MODEL_PLUGIN = '@deepseek-ai/dsh-agent-default-model';
const ROUTE_ENTRY_ID = 'llm-pi-ai';
const DEFAULT_ENTRY_ID = 'agent-default-model';
const KEEP_BACKUPS = 8;

/**
 * @param {object} options
 * @param {string} options.profile     Harness profile 名（desktop）
 * @param {string} options.stateFile   原值存档路径
 * @param {object} options.fallback    没有存档时的回落目标 `{ provider, model, ... }`（构造期存下，uninstall 不再收）
 * @param {string} [options.profileDir] 直接指定 profile 目录 —— 这一项存在的唯一理由是**可测**：
 *   绑定层是唯一会改用户配置的地方，它的正确性只能靠「真写出去再逐字节读回来」证明，
 *   而自检绝不能碰用户真正的那份 patch 文件。
 */
export function createHarnessLink({ profile = 'desktop', stateFile, fallback, profileDir }) {
  const dir = profileDir ?? path.join(os.homedir(), '.dsh', 'profiles', profile);
  const patchFile = path.join(dir, 'cordis.patch.yml');

  /**
   * 没有存档时的还原目标，**构造期取一次**。
   * ⚠ 不做成 `uninstall({ fallback })` 的入参：三个调用点会各自去 config 里取同一份值，
   *   而漏传一处的后果是「还原」静默退化成「删条目」（删了会落到 bundle 默认上，
   *   未必是用户要的）—— 没有任何东西会报错。持有在实例上，新调用点自动正确。
   */
  const restoreTarget = fallback ?? null;

  const readLines = () => {
    if (!fs.existsSync(patchFile)) {
      throw new Error(`未找到 Harness 的 patch 文件: ${patchFile}\n  先启动一次 DeepSeek Harness，让它把 profile 建出来。`);
    }
    return fs.readFileSync(patchFile, 'utf8').split(/\r?\n/);
  };

  const readState = () => { try { return JSON.parse(fs.readFileSync(stateFile, 'utf8')); } catch { return {}; } };

  const writeState = (state) => {
    fs.mkdirSync(path.dirname(stateFile), { recursive: true });
    fs.writeFileSync(stateFile, `${JSON.stringify(state, null, 2)}\n`);
  };

  /** 带时间戳备份，保留现场以便回溯；只留最近 KEEP_BACKUPS 份，免得日常开关把目录堆满。 */
  const backup = () => {
    const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
    const name = `cordis.patch.yml.bak-${stamp}`;
    fs.copyFileSync(patchFile, path.join(dir, name));
    // 清旧备份是保洁不是绑定的一部分：此刻备份已写成，删不掉最多多留几份，
    // 抛出去却会让整次「启动」失败。
    try {
      const old = fs.readdirSync(dir).filter((entry) => entry.startsWith('cordis.patch.yml.bak-')).sort();
      for (const entry of old.slice(0, Math.max(0, old.length - KEEP_BACKUPS))) {
        fs.rmSync(path.join(dir, entry), { force: true });
      }
    } catch { /* 留到下次再清 */ }
    return name;
  };

  /** 顶层条目区间 [start, end)。end 是下一条 `- ` 开头的行或文件末尾。 */
  const locate = (lines, id) => {
    const start = lines.findIndex((line) => line.trim() === `- id: ${id}`);
    if (start < 0) return null;
    let end = lines.length;
    for (let i = start + 1; i < lines.length; i += 1) {
      if (/^-\s/.test(lines[i])) { end = i; break; }
    }
    return { start, end };
  };

  /**
   * 摘掉尾部空行，但**保住文件末尾那个换行**。
   * ⚠ 这不是洁癖：`'a\nb\n'.split('\n')` 的最后一个元素是空字符串，它代表**文件末尾的换行**，
   *   不是多余空行。天真地弹掉它，写回去就少一个换行 —— 而「逐字节还原」是这一层唯一的
   *   正确性判据，反复开关会一次次啃掉它。
   */
  const stripTrailingBlank = (lines) => {
    const next = [...lines];
    while (next.length > 1 && next[next.length - 1].trim() === '') next.pop();
    return next[next.length - 1] === '' ? next : [...next, ''];
  };

  const removeEntry = (lines, span) => stripTrailingBlank([...lines.slice(0, span.start), ...lines.slice(span.end)]);
  const appendEntry = (lines, entry) => [...stripTrailingBlank(lines), ...entry, ''];
  const replaceEntry = (lines, id, entry) => {
    const span = locate(lines, id);
    return span ? [...lines.slice(0, span.start), ...entry, ...lines.slice(span.end)] : appendEntry(lines, entry);
  };

  const entryValue = (lines, id, key) => {
    const span = locate(lines, id);
    if (!span) return null;
    const hit = lines.slice(span.start, span.end).find((line) => line.trim().startsWith(`${key}:`));
    return hit ? hit.split(':').slice(1).join(':').trim() : null;
  };

  /** 存档条目（行数组）里记的 provider —— 还原时判它是不是本地路由（脏档检测）。 */
  const defaultProviderOf = (entryLines) => entryValue(entryLines ?? [], DEFAULT_ENTRY_ID, 'provider');

  /**
   * 路由条目。`providers:` 是**按 routeId 索引的字典**（插件的契约就是
   * `z.dict(profile)`，不是数组），所以一条 `llm-pi-ai` 里可以并列多个 provider ——
   * 这就是「Harness 里同时看到 27B 与 4B」的落点：两者各占一个 routeId，各自声明
   * 自己的 modelId / contextWindow / maxTokens，互不覆盖。
   *
   * ⚠ 单个 route 的输出与「只有一个模型」时**逐字节一致**（下面的行序未变），
   *   否则绑定层的「反复开关逐字节还原」自检会被签名改动带崩。
   *
   * 注意 routeId 与 modelId 是两个不同的键：
   *   `providers:` 的键与 `agent-default-model.provider` 用 routeId；
   *   `models[].id` 与 `agent-default-model.model` 用 modelId。
   */
  const routeEntry = (routes) => [
    `- id: ${ROUTE_ENTRY_ID}`,
    `  name: "${ROUTE_PLUGIN}"`,
    '  config:',
    '    providers:',
    ...routes.flatMap(({ routeId, modelId, displayName, baseUrl, contextWindow, maxTokens, token }) => [
      `      ${routeId}:`,
      `        displayName: ${displayName}`,
      '        api: openai-completions',
      `        baseURL: ${baseUrl}`,
      // ⚠ 下面两行不是装饰：缺了它整条路由直接废（见文件头契约）。
      '        headers:',
      `          Authorization: "Bearer ${token}"`,
      '        models:',
      `          - id: ${modelId}`,
      `            name: ${displayName}`,
      `            contextWindow: ${contextWindow}`,
      `            maxTokens: ${maxTokens}`,
      '            reasoningEfforts: false',
    ]),
  ];

  /**
   * 默认模型条目。除 provider/model 外的键**原样续写** ——
   * 这样兜底值能逐字表达用户原值（例如 `reasoningEffort: max`），
   * 不因「兜底值比原值简」而在还原时把用户配置悄悄削掉一层。
   */
  const defaultEntry = ({ provider, model, ...rest }) => [
    `- id: ${DEFAULT_ENTRY_ID}`,
    `  name: "${DEFAULT_MODEL_PLUGIN}"`,
    '  config:',
    `    provider: ${provider}`,
    `    model: ${model}`,
    ...Object.entries(rest).map(([key, value]) => `    ${key}: ${value}`),
  ];

  return {
    patchFile,
    profileDir: dir,

    /**
     * 打开绑定：写路由 + 把默认模型切到本地。幂等，重复调用不重复写也不重复备份。
     *
     * @param {object} route      当前加载的那个（默认模型指向它）
     * @param {object[]} allRoutes 一并写进去的其它剖面；**不传就只写 route 一个**，
     *   这样老调用点（以及只知道自己那一份配置的入口）行为不变。
     *
     * ⚠ `allRoutes` 里必须含 route 自己：只写别人不写自己会让「当前这个」从列表里消失，
     *   而默认模型条目仍指向它 —— 那是最难归因的一种坏状态（界面上看不到、却又在用）。
     */
    install(route, allRoutes = [route]) {
      let lines = readLines();
      const before = lines.join('\n');
      const state = readState();
      const others = allRoutes.filter((entry) => entry.routeId !== route.routeId);
      const routes = [route, ...others];
      /** 本地路由全集：存档「原值」与还原的判据都按它来 —— 一个 provider 是不是「本地」，
       *  不能只跟当前 route 比，另一个本地剖面的路由Id 混进存档的后果见 uninstall。 */
      const localIds = new Set(routes.map((entry) => entry.routeId));

      // 首次安装留下原值。⚠ 若当前已经指向**任何一个本地路由**（重复 install、或从
      // 另一个本地剖面切过来），绝不能把它当成原值存档 —— 否则卸载时「恢复」成
      // 本地模型，越恢复越错（实测：local-27b 被存进档，卸载 27B-vision 后默认
      // 指向一条已被整条删除的本地路由 —— 「默认指向不存在路由」的最坏状态）。
      if (!state.defaultEntry && !localIds.has(entryValue(lines, DEFAULT_ENTRY_ID, 'provider'))) {
        const span = locate(lines, DEFAULT_ENTRY_ID);
        state.defaultEntry = span ? lines.slice(span.start, span.end) : null;
        state.savedAt = new Date().toISOString();
        writeState(state);
      }

      const existing = locate(lines, ROUTE_ENTRY_ID);
      if (existing) lines = removeEntry(lines, existing);
      lines = appendEntry(lines, routeEntry(routes));
      lines = replaceEntry(lines, DEFAULT_ENTRY_ID, defaultEntry({ provider: route.routeId, model: route.modelId }));

      if (lines.join('\n') === before) return { changed: false, contextWindow: route.contextWindow };
      const backupName = backup();
      fs.writeFileSync(patchFile, lines.join('\n'));
      return { changed: true, backup: backupName, contextWindow: route.contextWindow };
    },

    /**
     * 关掉绑定：移除路由 + 把默认模型还原成原值。
     *
     * ⚠ 关键取舍：**只有当默认模型当前还指着我们时，才去动它**。
     *   否则重复调用会把用户自己的配置反复「还原」一遍 —— 没有存档时按兜底值写，
     *   而兜底值通常比原值简（少了 reasoningEffort 这类字段），多按几次就把配置啃薄了。
     *
     * ⚠「我们」在多模型下是**全部本地路由**，不止 routeId 一个：路由条目是整条删除的
     *   （所有剖面共用同一个前门，服务一停谁都不通），默认若指着任何一个本地路由都是
     *   悬空的。`localRouteIds` 由调用方从名册装配；缺省时退回只认 routeId（老调用点不变）。
     *   还原值若自己就是本地路由（历史脏档，local-27b 实测中招），弃用存档、按兜底写 ——
     *   还原出一个「指向已删除路由」的默认，比还原成兜底糟糕得多。
     */
    uninstall({ routeId, localRouteIds = null }) {
      let lines = readLines();
      const state = readState();
      const before = lines.join('\n');
      const locals = localRouteIds ? new Set(localRouteIds) : new Set([routeId]);

      const routeSpan = locate(lines, ROUTE_ENTRY_ID);
      if (routeSpan) lines = removeEntry(lines, routeSpan);

      const span = locate(lines, DEFAULT_ENTRY_ID);
      if (span && locals.has(entryValue(lines, DEFAULT_ENTRY_ID, 'provider'))) {
        const archived = state.defaultEntry ? defaultProviderOf(state.defaultEntry) : null;
        const restore = (state.defaultEntry && !locals.has(archived))
          ? state.defaultEntry
          : (restoreTarget ? defaultEntry(restoreTarget) : null);
        lines = restore ? replaceEntry(lines, DEFAULT_ENTRY_ID, restore) : removeEntry(lines, span);
      }

      if (lines.join('\n') === before) return { changed: false };
      const source = state.defaultEntry && !locals.has(defaultProviderOf(state.defaultEntry)) ? '存档' : '配置兜底';
      const backupName = backup();
      fs.writeFileSync(patchFile, lines.join('\n'));
      if (state.defaultEntry) {
        delete state.defaultEntry;
        delete state.savedAt;
        writeState(state);
      }
      return { changed: true, backup: backupName, source };
    },

    /** 只报告，不改文件。 */
    status(routeId) {
      let lines;
      try {
        lines = readLines();
      } catch (error) {
        return { available: false, reason: error.message };
      }
      const span = locate(lines, ROUTE_ENTRY_ID);
      const body = span ? lines.slice(span.start, span.end) : [];
      const registered = body.length > 0;
      // 只写了 provider 却没带 Authorization 头的是会被 pi-ai 直接拒掉的半成品状态，
      // 必须与「完全没注册」区分开，否则状态会给出误导性的乐观结论。
      const authed = registered && body.some((line) => /^\s+Authorization:/.test(line));
      /**
       * 路由里**实际写着**的显示名。
       *
       * ⚠ 界面不能用「当前配置里的 displayName」去显示它 —— 那两者的生产者不是同一个：
       *   配置是「下次绑定时会写什么」，patch 是「Harness **即将看到**什么」。
       *   切换模型后（绑定时用的是目标剖面的配置）这两者会不一致，
       *   而界面显示的错的那份不会报任何错 —— 用户看到的是「切换成功了，但名字还是旧的」。
       */
      const routeDisplayName = registered
        ? (body.find((line) => /^\s+displayName:/.test(line))?.split(':').slice(1).join(':').trim() ?? null)
        : null;
      const defaultProvider = entryValue(lines, DEFAULT_ENTRY_ID, 'provider');
      return {
        available: true,
        file: patchFile,
        registered,
        authed,
        routeDisplayName,
        defaultProvider,
        defaultModel: entryValue(lines, DEFAULT_ENTRY_ID, 'model'),
        /** 三件事全对才算「真正在用本地模型」 */
        active: registered && authed && defaultProvider === routeId,
      };
    },
  };
}

/**
 * 把**全部剖面**都声明成路由 —— Harness 的下拉里于是同时出现 27B 与 4B。
 *
 * ⚠ 它们指向同一个 baseURL（前门只有一个端口），但**同时只有一个真的在显存里**。
 *   所以「声明两个」与「能同时用两个」是两回事：选中没加载的那个时，
 *   由请求侧给出明确拒绝（见 `src/roster.mjs`），绝不拿在跑的那个顶替 ——
 *   那等于「你选了 4B、实际是 27B 在答」，而界面不会有任何提示。
 *
 * 当前加载的那个排第一，且只有它用**实测**上下文（引擎可能降级过）。
 */
export function routesFromProfiles(allProfiles = [], { activeName, measuredContext } = {}) {
  const list = (allProfiles ?? []).filter((entry) => entry?.config);
  const rank = (name) => (name === activeName ? 0 : 1);
  return [...list]
    .sort((a, b) => rank(a.name) - rank(b.name))
    .map((entry) => ({
      ...routeFromConfig(entry.config, entry.name === activeName ? measuredContext : undefined),
      profileName: entry.name,
    }));
}

/** 从配置装配接入层。存档与运行状态同放一处，清理时一处即可。 */
export const linkFromConfig = (config) => createHarnessLink({
  profile: config.harness.profile,
  stateFile: path.join(config.runtime.stateDir, 'harness-state.json'),
  fallback: config.harness.fallback,
});

/**
 * 路由声明。contextWindow 优先取**实测值**而不是配置值：引擎在显存不足时会降级上下文，
 * 而 Harness 按声明值规划请求，两边错位 → 从第二轮起 context shift 失败。
 */
export const routeFromConfig = (config, measuredContext) => ({
  routeId: config.harness.routeId,
  modelId: config.model.id,
  displayName: config.harness.displayName,
  baseUrl: `http://${config.server.host}:${config.server.port}/v1`,
  contextWindow: measuredContext ?? config.model.context,
  maxTokens: config.sampling.maxTokens,
  token: config.authToken,
});
