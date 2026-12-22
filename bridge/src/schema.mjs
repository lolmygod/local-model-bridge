/**
 * 配置的**形状**：字段表、类型强制、取值校验、相对路径解析。
 *
 * 拆出来的理由：这一层与「跨字段规则」（`validate.mjs`）与「加载与剖面叠加」
 * （`config.mjs`）是**三种改动节奏** —— 加一个配置项动这里，改一条额度规则动 validate，
 * 换配置来源动 config。混在一个 495 行的文件里时，改一条规则要在无关代码里翻半天。
 *
 * ⚠ `config.mjs` 仍是这一层的**唯一入口**（它把本文件的导出原样转出去），
 *   所以外部调用点一个都不用改。
 */
import path from 'node:path';
import { ROOT } from './root.mjs';

/**
 * type 取值：string / bool / int / number / port / enum / path / pathOrNull / intOrNull / object
 *            / stringArray / stringMap
 * mustExist 只对 path 有意义；相对路径会在加载时解析成绝对路径。
 * 只有 object / stringArray / stringMap 不能从命令行覆盖（表达不了）。
 */
export const FIELDS = {
  'activeProfile': { type: 'string', note: '选中的模型剖面名' },
  'server.host': { type: 'string', note: '推理监听地址' },
  'server.port': { type: 'port', note: '推理端口' },
  'server.maxConcurrent': { type: 'int', min: 1, max: 4, note: '同时生成数，消费级显卡上 1 最稳' },
  'server.requestBodyLimitMb': { type: 'int', min: 1, max: 512 },
  'control.host': { type: 'string' },
  'control.port': { type: 'port', note: '控制面端口（桌面窗口用）' },
  'authToken': { type: 'string', minLength: 1, note: '写进 Harness 路由的 Bearer 值；本服务默认不校验' },
  // 只剩一种引擎。保留这个字段是为了让老配置得到一句明确的「内置引擎已退役」，而不是被静默忽略。
  'model.kind': { type: 'enum', values: ['external'], note: '恒为 external（内置 node-llama-cpp 引擎已于 2026-10-21 退役）' },
  'model.path': { type: 'path', mustExist: true, note: '权重文件；argv 里 {model} 的取值' },
  'model.id': { type: 'string', minLength: 1, note: '对外暴露的模型名，必须与 Harness 路由声明一致' },
  'model.context': { type: 'int', min: 512, note: '逻辑上下文 token 数（引擎地址空间）；超池部分由引擎的环/宿主层承接' },
  'model.serve.exe': { type: 'path', mustExist: true, note: '引擎可执行文件' },
  'model.serve.cwd': { type: 'path', note: '子进程工作目录（引擎的 DLL 都在这里）' },
  'model.serve.port': { type: 'port', note: '引擎自己的监听端口；也是转发目标（恒为 127.0.0.1）' },
  'model.serve.argv': { type: 'stringArray', note: '完整 argv（不含 exe）。占位符 {model} → model.path，{port} → model.serve.port' },
  'model.serve.env': { optional: true, type: 'stringMap', note: '追加/覆盖的环境变量（NINFER_KV_WINDOW 这类开关住在这里）' },
  'model.serve.workerImage': { optional: true, type: 'string', note: '真正占显存的进程名（与 serve.exe 不同时用）——PolyStrata 前端是 python.exe、worker 是 strata-poly.exe；停止时按它补刀' },
  'model.serve.readyMs': { type: 'int', min: 1000, note: '等就绪的超时（毫秒）；含加载 + 探活重试' },
  'sampling.maxTokens': { type: 'int', min: 1, note: '输出上限：客户端要得更多时按它钳（池能装多少由 quota.mjs 现算）' },
  'sampling.segmentTokens': { optional: true, type: 'int', min: 0, note: '分段续写：每段的输出预算；0 = 关闭。开它以后一次长回答被切成几段跑，段间带着已写内容继续（见 continuation.mjs）' },
  'sampling.maxSegments': { optional: true, type: 'int', min: 1, max: 8, note: '分段续写最多跑几段；1 = 等同关闭' },
  'admission.ring': { optional: true, type: 'bool', note: '引擎支持 KVMem ring：按 model.context 管逻辑上下文，设备池只作引擎内部工作集；仅实测支持的剖面开启' },
  'admission.timeBudgetSec': { optional: true, type: 'int', min: 30, max: 3600, note: '单轮时长上限（秒）；不填 = 210。长上下文预填慢的引擎要放宽，否则题面一大就被时间夹子压输出' },
  'admission.prefillTps': { optional: true, type: 'int', min: 50, max: 20000, note: '本剖面的预填速度（tok/s，实测标定）；不填 = 650' },
  'admission.decodeTps': { optional: true, type: 'int', min: 5, max: 500, note: '本剖面的解码速度（tok/s，实测标定）；不填 = 28' },
  'tools.mode': { type: 'enum', values: ['off', 'passthrough'], note: 'off = 纯聊天（丢弃工具表）；passthrough = 原样透传 Harness 的工具表' },
  'tools.keep': { type: 'string', note: '工具表白名单（逗号分隔）：只保留这些名字。实测每省 ≈1K 前缀 ⇒ 输出 ≈+1K。空串 = 不收窄' },
  'tools.deny': { type: 'string', note: '工具表里要**删掉**的名字（逗号分隔）。用来切断已知不可用或已知会花钱的能力（如 web_search）；空串 = 不删' },
  'harness.profile': { type: 'string', note: 'DeepSeek Harness profile 名' },
  'harness.routeId': { type: 'string' },
  'harness.displayName': { type: 'string' },
  'harness.fallback': { type: 'object', note: '没有存档时把默认模型还原成这个' },
  'workbuddy.images': { optional: true, type: 'bool', note: '该剖面在 WorkBuddy 的模型条目里声明支持图片（只有带 mmproj 的识图剖面为 true）；不填 = false' },
  'runtime.logFile': { type: 'pathOrNull', note: 'null = 只写 stderr' },
  'runtime.logLevel': { type: 'enum', values: ['info', 'warn', 'error'] },
  'runtime.stateDir': { type: 'path' },
};

const BOOLS = { true: true, false: false };
export const isPlain = (value) => typeof value === 'object' && value !== null && !Array.isArray(value);


export const getPath = (target, dotted) => dotted.split('.').reduce((node, key) => node?.[key], target);

export function setPath(target, dotted, value) {
  const keys = dotted.split('.');
  const last = keys.pop();
  let node = target;
  for (const key of keys) {
    if (!isPlain(node[key])) node[key] = {};
    node = node[key];
  }
  node[last] = value;
}

/** 命令行字符串 → 该字段应有的类型。`none` 是 null 的显式写法（null 没法从命令行直接表达）。 */
export function fromArgv(name, raw, field) {
  if (raw === 'none') {
    if (field.type === 'intOrNull' || field.type === 'pathOrNull') return null;
    throw new Error(`${name} 不接受 none`);
  }
  switch (field.type) {
    case 'bool': {
      const value = BOOLS[raw];
      if (value === undefined) throw new Error(`${name} 需要 true 或 false`);
      return value;
    }
    case 'int':
    case 'port': {
      if (!/^-?\d+$/.test(raw)) throw new Error(`${name} 需要整数`);
      return Number.parseInt(raw, 10);
    }
    case 'number': {
      const value = Number(raw);
      if (!Number.isFinite(value)) throw new Error(`${name} 需要数值`);
      return value;
    }
    case 'enum': {
      if (!field.values.includes(raw)) throw new Error(`${name} 只能是 ${field.values.join(' / ')}`);
      return raw;
    }
    case 'object':
    case 'stringArray':
    case 'stringMap':
      throw new Error(`${name} 是结构体，只能写在配置文件里`);
    default:
      return raw;
  }
}

/** 对已经解析成 JSON 的值做类型与范围校验。返回问题描述数组（空数组 = 通过）。 */
export function checkValue(dotted, value, field) {
  const problems = [];
  const fail = (expect) => problems.push(`${dotted} ${expect}（当前 ${JSON.stringify(value)}）`);
  switch (field.type) {
    case 'string':
    case 'path':
      if (typeof value !== 'string') fail('必须是字符串');
      else if (field.minLength && value.length < field.minLength) fail(`至少 ${field.minLength} 个字符`);
      break;
    case 'enum':
      if (!field.values.includes(value)) fail(`只能是 ${field.values.join(' / ')}`);
      break;
    case 'bool':
      if (typeof value !== 'boolean') fail('必须是 true 或 false');
      break;
    case 'int':
    case 'port':
      if (!Number.isInteger(value)) fail('必须是整数');
      else if (field.min !== undefined && value < field.min) fail(`不得小于 ${field.min}`);
      else if (field.max !== undefined && value > field.max) fail(`不得大于 ${field.max}`);
      break;
    case 'number':
      if (typeof value !== 'number' || !Number.isFinite(value)) fail('必须是有限数值');
      else if (field.min !== undefined && value < field.min) fail(`不得小于 ${field.min}`);
      else if (field.max !== undefined && value > field.max) fail(`不得大于 ${field.max}`);
      break;
    case 'intOrNull':
      if (value !== null) {
        if (!Number.isInteger(value)) fail('必须是整数或 null');
        else if (field.min !== undefined && value < field.min) fail(`不得小于 ${field.min}`);
      }
      break;
    case 'pathOrNull':
      if (value !== null && typeof value !== 'string') fail('必须是字符串或 null');
      break;
    case 'object':
      if (!isPlain(value)) fail('必须是对象');
      break;
    case 'stringArray':
      if (!Array.isArray(value)) fail('必须是数组');
      else if (value.some((entry) => typeof entry !== 'string')) fail('数组元素必须都是字符串');
      break;
    case 'stringMap':
      if (!isPlain(value)) fail('必须是对象');
      else if (Object.values(value).some((entry) => typeof entry !== 'string')) {
        fail('对象的值必须都是字符串（环境变量只能是字符串）');
      }
      break;
    default:
      break;
  }
  return problems;
}

export const absolute = (value) => (path.isAbsolute(value) ? value : path.resolve(ROOT, value));

/** 相对路径一律以项目根为基准 → 从任何工作目录启动都得到同一份事实。 */
export function resolvePaths(config) {
  for (const [dotted, field] of Object.entries(FIELDS)) {
    if (field.type !== 'path' && field.type !== 'pathOrNull') continue;
    const value = getPath(config, dotted);
    if (typeof value === 'string' && value) setPath(config, dotted, absolute(value));
  }
  return config;
}
