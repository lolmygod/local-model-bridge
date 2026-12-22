/**
 * WorkBuddy 接入层：把本地模型**写进 / 移出** WorkBuddy 的自定义模型列表。
 *
 * ── 与 harness.mjs 的本质差异（决定了两层形态不同，不是风格分歧）──────────
 *   · Harness 的 bind 改的是它的**当前生效态**（路由 + 默认模型）——
 *     改坏了它的每个请求都失败（连云端对话也失败：默认模型指向死端点），
 *     所以那层必须配：原值存档、悬空看门狗、stop 时自动解绑。
 *   · WorkBuddy 的接入写的是它的**模型列表**（持久登记）——条目在服务停着时
 *     只是一个"暂时选不了"的选项，不影响它的其它模型。所以它**不该**被
 *     看门狗收割、stop 也不该删条目。它像"往通讯录里加一个号码"，
 *     不像"把电话线改接"。
 *
 * ── 文件格式（2026-10-08 从 WorkBuddy 的 CustomModelsProvider 实测）──────
 *   · 顶层数组 `[{id, name, url, apiKey, …}]`，或对象 `{models: [...], availableModels: [...]}`；
 *   · 条目按 `id` 识别。本层只动**我们自己的条目**（见 ownedBy），其余条目、
 *     未知字段、键顺序一律原样保留；
 *   · WorkBuddy 带目录级 watch + 热加载（改完 1 秒内生效、不需要重启）——
 *     写坏一半会被读到 ⇒ **原子写**（写 tmp 再 rename；tmp 名不匹配 watch 的 basename）。
 *   · ⚠ 条目**不要带 `local: true`**：那会让 WorkBuddy 去找它自带的 llama-server，
 *     而且 LocalModelHardwareGate 会把"不认识的 local 条目"当孤儿**从文件里清掉**。
 *     判断归属用我们自己的 `_bridge` 标记（normalizeCustomModel 保留未知字段，实测）。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/** 归属标记：写在条目里的字段名。WorkBuddy 会原样保留它（normalize 是展开合并）。 */
const BRIDGE_MARK = '_bridge';
/** 备份保留份数（与 harness 层同规）。 */
const KEEP_BACKUPS = 8;

/**
 * 从一份剖面配置推导出 WorkBuddy 条目（**单一来源**：全部字段都从配置来，
 * 代码里没有第二个副本 —— 换端口 / 换模型名 / 改上下文都会自动跟着走）。
 *
 * @param {object} config 已校验的剖面配置
 * @returns {object} WorkBuddy 自定义模型条目
 */
function workbuddyEntryOf(config) {
  return {
    id: config.model.id,
    [BRIDGE_MARK]: true,
    name: config.harness?.displayName ?? config.model.id,
    vendor: 'Local',
    url: `http://${config.server.host}:${config.server.port}/v1/chat/completions`,
    apiKey: config.authToken,
    supportsToolCall: true,
    supportsImages: config.workbuddy?.images === true,
    maxInputTokens: config.model.context,
    maxOutputTokens: config.sampling.maxTokens,
  };
}

/** 名册 → 全部条目（base 剖面 + 各 profiles，顺序即界面里的顺序）。 */
function workbuddyEntriesOf(profiles = []) {
  return profiles.filter((profile) => profile?.config).map((profile) => workbuddyEntryOf(profile.config));
}

/**
 * WorkBuddy 的 models.json 位置。解析顺序**照抄 WorkBuddy 自己**（它的
 * `getUserConfigPath()` 前两层就是这两个环境变量，第三层"按产品名探测"依赖
 * 它的内部常量、复制不了；本机走默认路，行为一致）。
 * `ctx.workbuddyFile` 是**可测性**后门 —— 自检在临时文件上跑，不碰用户那份。
 */
function workbuddyFileOf(ctx) {
  if (ctx.workbuddyFile) return ctx.workbuddyFile;
  const dir = process.env.WORKBUDDY_CONFIG_DIR?.trim()
    || process.env.CODEBUDDY_CONFIG_DIR?.trim()
    || path.join(os.homedir(), '.workbuddy');
  return path.join(dir, 'models.json');
}

/**
 * 取用点：文件 + 从名册推导的期望条目 → 一个链接器。
 * ⚠ 放在本模块（不在 control.mjs）：inspect.mjs 也要用它，而 inspect ← control
 *   已经有一条 import 边 —— helper 留在 control 会形成环。
 */
export const workbuddyLinkOf = (ctx) => createWorkbuddyLink({
  file: workbuddyFileOf(ctx),
  entries: workbuddyEntriesOf(ctx.allProfiles ?? [{ config: ctx.config }]),
});

/** 期望与现值逐字段比较：只比我们关心的键，值用 JSON 序列化比（数组/对象都能比）。 */
const sameFields = (actual, expected) => Object.entries(expected)
  .every(([key, value]) => JSON.stringify(actual?.[key]) === JSON.stringify(value));

/** 是不是我们写的条目：有标记，或 id 在当前名册里（兼容标记出现之前手写的旧条目）。 */
const ownedBy = (entry, ids) => entry?.[BRIDGE_MARK] === true || ids.has(String(entry?.id ?? ''));

/**
 * @param {object} options
 * @param {string} options.file   WorkBuddy 的 models.json 绝对路径
 * @param {Array<object>} options.entries 期望条目（workbuddyEntriesOf 的结果）
 */
export function createWorkbuddyLink({ file, entries }) {
  const ids = new Set(entries.map((entry) => String(entry.id)));

  /** 读 + 定位容器。不存在 → `{ data: [], container: null }`（安装时按新文件处理）。 */
  const readFile = () => {
    if (!fs.existsSync(file)) return { data: [], text: null };
    const text = fs.readFileSync(file, 'utf8');
    let data;
    try {
      data = JSON.parse(text);
    } catch (error) {
      /**
       * ⚠⚠ **解析失败时绝不写入**。此刻把一份我们看不懂的文件"修好"的唯一方式
       *   是覆盖它 —— 而那意味着拿用户的全部条目去赌我们对格式的猜测。
       *   拒绝写入、如实报告，让人来看（WorkBuddy 自己也会记录 parse 失败）。
       */
      throw new Error(`models.json 解析失败，拒绝写入（以免覆盖用户数据）：${error.message}`);
    }
    return { data, text };
  };

  /** 取出条目数组的宿主（数组直接就是；对象取 .models，没有则补一个空数组）。 */
  const containerOf = (data) => {
    if (Array.isArray(data)) return data;
    if (data && typeof data === 'object') {
      if (!Array.isArray(data.models)) data.models = [];
      return data.models;
    }
    throw new Error('models.json 既不是数组也不是对象，不认识的形状');
  };

  const backup = () => {
    if (!fs.existsSync(file)) return null;
    const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
    const name = `models.json.bak-${stamp}`;
    fs.copyFileSync(file, path.join(path.dirname(file), name));
    // 清旧备份是保洁不是接入的一部分：备份已写成，删不掉最多多留几份。
    try {
      const dir = path.dirname(file);
      const old = fs.readdirSync(dir).filter((entry) => entry.startsWith('models.json.bak-')).sort();
      for (const entry of old.slice(0, Math.max(0, old.length - KEEP_BACKUPS))) {
        fs.rmSync(path.join(dir, entry), { force: true });
      }
    } catch { /* 留到下次再清 */ }
    return name;
  };

  /**
   * 原子写：先写同目录临时文件再 rename。
   * ⚠ WorkBuddy 在**目录级 watch** 上按 basename 匹配 `models.json`（实测）——
   *   临时文件名不同名，中途态不会被它读到；rename 是原子替换。
   *   rename 失败（文件被占用）时清掉临时文件再抛，不留垃圾。
   */
  const writeAtomic = (text) => {
    const tmp = `${file}.tmp-${process.pid}`;
    fs.writeFileSync(tmp, text);
    try {
      fs.renameSync(tmp, file);
    } catch (error) {
      try { fs.rmSync(tmp, { force: true }); } catch { /* 保洁失败不掩盖真错 */ }
      throw error;
    }
  };

  /** 现值快照：文件里我们条目的现状（install / status 共用一份读法）。 */
  const snapshot = () => {
    const { data, text } = readFile();
    const list = containerOf(data);
    const ours = list.filter((entry) => ownedBy(entry, ids));
    return { data, text, list, ours };
  };

  return {
    file,
    ids: [...ids],

    /**
     * 给界面/命令行的状态。**读不出来（损坏）也是一种状态**，照实报 ——
     * 「文件在但解析失败」与「文件不在」是两件事，界面要能区分。
     */
    status() {
      try {
        const { ours } = snapshot();
        const byId = new Map(ours.map((entry) => [String(entry.id), entry]));
        const present = entries.filter((entry) => byId.has(String(entry.id)));
        const stale = present.some((entry) => !sameFields(byId.get(String(entry.id)), entry));
        return {
          available: true,
          file,
          total: entries.length,
          present: present.map((entry) => String(entry.id)),
          /** 有条目但内容与当前配置不一致（换过端口/名字/上下文）⇒ 界面提示"重新接入"。 */
          stale,
        };
      } catch (error) {
        return { available: false, file, reason: error.message, total: entries.length, present: [], stale: false };
      }
    },

    /**
     * 写入/更新全部条目。返回改动计数 —— `changed=false` 意味着**一个字节都没写**
     * （没写就没备份；重复点"接入"不会把备份目录堆满，与 harness 层同规）。
     */
    install() {
      const { data, list } = snapshot();
      let added = 0;
      let updated = 0;
      for (const entry of entries) {
        const at = list.findIndex((candidate) => String(candidate?.id) === String(entry.id));
        if (at < 0) {
          list.push({ ...entry });
          added += 1;
        } else if (!sameFields(list[at], entry)) {
          // 原位替换：保留条目在列表里的位置（用户可能按自己的顺序摆过）。
          list[at] = { ...entry };
          updated += 1;
        }
      }
      if (added === 0 && updated === 0) return { changed: false, added: 0, updated: 0 };
      const backupName = backup();
      writeAtomic(`${JSON.stringify(data, null, 2)}\n`);
      return { changed: true, added, updated, backup: backupName };
    },

    /** 只删**我们的**条目（按标记 ∪ 当前 id）；其它条目原样。 */
    uninstall() {
      const { data, list } = snapshot();
      const kept = list.filter((entry) => !ownedBy(entry, ids));
      if (kept.length === list.length) return { changed: false, removed: 0 };
      const removed = list.length - kept.length;
      // 就地替换数组内容（data 可能是顶层数组也可能是对象的 .models —— 同一个引用）。
      list.length = 0;
      list.push(...kept);
      const backupName = backup();
      writeAtomic(`${JSON.stringify(data, null, 2)}\n`);
      return { changed: true, removed, backup: backupName };
    },
  };
}
