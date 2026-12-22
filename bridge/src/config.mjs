/**
 * 配置层：唯一真相是项目根的 bridge.config.json。
 *
 * ⚠ 这里刻意**不放任何默认值副本**。上一版在代码里存了一份默认值，于是「换模型要改两处」，
 *   只改一处时缺失字段会静默回落到旧值（而旧模型文件已删）—— 启动失败却指不到原因。
 *   现在缺字段一律在校验期一次性报全，配置文件是唯一的改动点。
 *
 * 本文件是这一层的**唯一入口**，内部按改动节奏拆成三块：
 *   · `schema.mjs`   —— 字段表 / 类型强制 / 取值校验 / 相对路径解析
 *   · `validate.mjs` —— 跨字段规则（含引擎额度、思考上限那些实测出来的约束）
 *   · 本文件          —— 读盘、剖面叠加、用法文本
 * 三块都在同一个入口后面，所以加一个配置项、改一条规则、换一个配置来源互不打扰。
 */
import fs from 'node:fs';
import { ROOT } from './root.mjs';
import { FIELDS, getPath, isPlain, setPath, fromArgv, absolute, resolvePaths } from './schema.mjs';
import { validate } from './validate.mjs';

export { ROOT, FIELDS, getPath, validate };

const CONFIG_FILE = 'bridge.config.json';

function parseArgv(argv) {
  const overrides = {};
  let configFile = null;
  let help = false;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') { help = true; continue; }
    if (arg === '--config') {
      configFile = argv[++i];
      if (configFile === undefined) throw new Error('--config 缺少取值');
      continue;
    }
    if (!arg.startsWith('--')) throw new Error(`未知参数: ${arg}（--help 看用法）`);
    const name = arg.slice(2);
    const field = FIELDS[name];
    if (!field) throw new Error(`未知配置项: ${name}（--help 列出全部）`);
    const raw = argv[++i];
    if (raw === undefined) throw new Error(`${name} 缺少取值`);
    setPath(overrides, name, fromArgv(name, raw, field));
  }
  return { overrides, configFile, help };
}

/** 深度合并只服务于命令行覆盖这一件事，所以只认「已有结构上的同层对象」。 */
function merge(base, overlay) {
  const out = { ...base };
  for (const [key, value] of Object.entries(overlay)) {
    out[key] = isPlain(value) && isPlain(out[key]) ? merge(out[key], value) : value;
  }
  return out;
}

/**
 * 解析「选哪个剖面」并把它叠到基座上。
 *
 * 为什么做成**叠加**而不是「每份配置文件写全」：
 * 两处写同一件事就必然漂移 —— 换端口时只改了一处、换日志级别时只改了一处，
 * 而症状是「面板显示的和实际跑的不一致」。叠加只有一个改动点。
 *
 * `activeProfile` 的取值：`"base"`（不叠加，**仅当根配置自带 model 时存在**）或 `profiles` 的某个键。
 * 未知名字**直接报错并列出可选值** —— 静默回落到 base 的后果是
 * 「你以为切到了 27B，其实还在跑另一个模型」，而所有日志都正常。
 */
function resolveProfile(raw, overrides) {
  const profiles = isPlain(raw.profiles) ? raw.profiles : {};
  /**
   * ⚠ `base` 不是一个可选的剖面，而是**根配置自带模型**时的那一份。
   *   旧版把 base 无条件当成「空叠加」，于是「根配置里其实没有模型」这件事只在
   *   校验期以「model.kind 缺失」露头 —— 看起来像选错了剖面，实际是退错了路。
   *   4B 退役后模型全部住在 profiles 里，base 从此不存在：要么不被列出，要么直接报错。
   */
  const hasBase = isPlain(raw.model) && typeof raw.model.path === 'string';
  const known = hasBase ? ['base', ...Object.keys(profiles)] : Object.keys(profiles);
  const name = overrides?.activeProfile ?? raw.activeProfile ?? known[0];
  if (name === 'base' && !hasBase) {
    throw new Error('根配置里没有 model（base 剖面只存在于「根配置自带你自己的模型」时）'
      + `\n  可用：${known.join(' / ')}`);
  }
  const overlay = name === 'base' ? {} : profiles[name];
  if (name !== 'base' && !isPlain(overlay)) {
    throw new Error(`未知的 activeProfile: ${name}\n  可用：${known.join(' / ')}`);
  }
  // profiles 本身不参与校验（它是「多份配置的容器」，不是运行时配置）。
  const rest = { ...raw };
  delete rest.profiles;
  const merged = merge(merge(rest, overlay), { ...overrides, activeProfile: name });
  return { config: merged, profileName: name, profileNames: known };
}

/** 读配置文件并解析 JSON。这是全项目**唯一**的读盘点。 */
function readConfigFile(file) {
  if (!fs.existsSync(file)) {
    throw new Error(`配置文件不存在: ${file}\n  它是项目唯一的配置来源，缺失即无法启动。`);
  }
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (error) {
    throw new Error(`配置文件不是合法 JSON: ${file}\n  ${error.message}`);
  }
}

/** 把「文件内容 + 命令行覆盖」解析成一份**已校验**的生效配置。 */
function resolveConfig(fromFile, overrides, file) {
  const { config: merged, profileName, profileNames } = resolveProfile(fromFile, overrides);
  const config = resolvePaths(merged);
  const problems = validate(config);
  if (problems.length) {
    throw new Error(`配置校验未通过（${file}，profile=${profileName}）:\n  - ${problems.join('\n  - ')}`);
  }
  return { config, profileName, profileNames };
}

/**
 * @param {string[]} argv 不含 node 与脚本路径
 * @returns {{config: object|null, help: boolean, file: string|null, profileName?: string, profileNames?: string[]}}
 */
export function loadConfig(argv = []) {
  const { overrides, configFile, help } = parseArgv(argv);
  if (help) return { config: null, help: true, file: null };
  const file = absolute(configFile ?? CONFIG_FILE);
  return { ...resolveConfig(readConfigFile(file), overrides, file), help: false, file };
}

/**
 * 把**全部剖面**都解析一遍，连同基座一起返回。
 *
 * 为什么需要它：切换（switch）要停掉「现在在跑的那一个」，
 * 而唯一可靠的做法是把每个剖面的端口/引擎路径都拿出来逐一确认 ——
 * 只停自己记住的那个，会漏掉手工起的、或上一个剖面留下的进程（它们照样占显存）。
 *
 * ⚠ **只读一次盘**：剖面叠加是纯函数，没有理由每个剖面各读一遍文件、各解析一遍 JSON。
 *   （旧写法是 N+1 次 `loadConfig`，等于同一个文件被读了 N+1 遍。）
 */
export function loadAllProfiles(argv = []) {
  const { overrides, configFile, help } = parseArgv(argv);
  if (help) return { config: null, help: true, file: null, allProfiles: [] };
  const file = absolute(configFile ?? CONFIG_FILE);
  const fromFile = readConfigFile(file);
  const active = overrides.activeProfile ?? fromFile.activeProfile
    ?? (isPlain(fromFile.model) ? 'base' : Object.keys(fromFile.profiles ?? {})[0]);
  const every = resolveConfig(fromFile, { ...overrides, activeProfile: active }, file);
  return {
    ...every,
    help: false,
    file,
    allProfiles: every.profileNames.map((name) => ({
      name,
      config: name === active ? every.config : resolveConfig(fromFile, { ...overrides, activeProfile: name }, file).config,
    })),
  };
}

export const USAGE = `local-model-bridge —— 本地模型接入 DeepSeek Harness / WorkBuddy

  node bin/serve.mjs   [--config <file>] [--activeProfile <name>] [覆盖项…]   常驻推理服务
  node bin/control.mjs <start|stop|restart|switch|status|bind|unbind|bind-workbuddy|unbind-workbuddy|doctor>
  桌面面板 = 双击 LocalModelBridge.exe（界面读 desktop/ 与 control/panel.mjs，不在命令行里）

模型剖面（profiles）：
  基座配置 + profiles[activeProfile] 的叠加 = 实际生效配置。可用值见 bridge.config.json 的 profiles 键。
  一次只跑一个剖面（显存只装得下一份）。

覆盖项就是配置里的点号路径，取值一律按该字段的类型解析：

  --server.port 8780            --model.context 131072
  --model.path <xxx.ninfer>     --sampling.maxTokens 45056
  --tools.mode passthrough      --tools.keep read,write,edit

  全部可覆盖项：
${Object.entries(FIELDS).map(([name, field]) => `    ${name.padEnd(28)}${field.note ?? field.type}`).join('\n')}
`;
