/**
 * 读 Harness 的真实用量，用来给「输出上限该设多少」提供依据。
 *
 * 为什么要有这个脚本：`sampling.maxTokens` 不该是拍脑袋值。Harness 已经把每次调用的
 * 用量写进本地存储了，判断「上限太小」的硬证据是——真实分布里有一批请求的输出 token
 * **恰好等于**当前钳位值，那就是被 `finish_reason=length` 截断了，不是真的写完了。
 *
 * 只读、不联网、不改任何东西。
 *
 *   node scripts/dsh-usage.mjs               # 按模型分组的用量分布 + 截断指纹
 *   node scripts/dsh-usage.mjs --v4 6        # 额外解最近 6 个 v4 会话（多帧 zstd，较慢）
 *   node scripts/dsh-usage.mjs --dump        # 打印原始结构样本（形状变了时用它）
 */
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { planOutput } from '../src/quota.mjs';

const HOME = os.homedir();
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CONFIG_FILE = path.join(ROOT, 'bridge.config.json');
const PROJCACHE_DIR = path.join(HOME, '.dsh', 'storages', 'session_projcache', 'sessions');
const V4_DIR = path.join(HOME, '.dsh', 'sessions');
const V4_FILE = 'session.v4.jsonl.zstd';

/** 只读 JSON，坏了就当没有——诊断脚本不该因为配置写坏而崩。 */
function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

/**
 * 从配置取「上下文额度 → 模型名」，避免把 73728/16384 这类数字写死在标注里
 * （写死后配置一改，标注就静默过期，而且看不出它过期了）。
 */
function knownWindows() {
  const config = readJson(CONFIG_FILE);
  if (!config) return new Map();
  const entries = [
    [config.model?.context, config.harness?.displayName ?? 'base'],
    ...Object.entries(config.profiles ?? {}).map(([name, p]) => [
      p.model?.context,
      p.harness?.displayName ?? name,
    ]),
  ];
  return new Map(entries.filter(([w]) => Number.isFinite(w)));
}

/** 当前在用的输出上限，直接拿它当「截断指纹」的判定阈值。 */
function currentCaps() {
  const config = readJson(CONFIG_FILE);
  if (!config) return [];
  return [config.sampling?.maxTokens, ...Object.values(config.profiles ?? {}).map((p) => p.sampling?.maxTokens)]
    .filter((v) => Number.isFinite(v));
}

/**
 * 第二个数：**池能给的**额度（`src/quota.mjs`）。
 *
 * ⚠ `sampling.maxTokens` 只是桥接**放行**的上限，真正能写多长由池决定 —— 两个数不一样时，
 *   「上限够不够」这个问题只有一个正确答案。而 `--kv-capacity` 又是**目标**，引擎还会按本机
 *   预算再钳一次，所以这里给的是「声明池下」的上界；实测值在启动日志的「输出额度 ≈ …」那一行，
 *   或 `/health.model.quota`。
 */
function poolCaps() {
  const config = readJson(CONFIG_FILE);
  return Object.entries(config?.profiles ?? {}).flatMap(([name, profile]) => {
    const argv = profile?.model?.serve?.argv;
    const at = Array.isArray(argv) ? argv.indexOf('--kv-capacity') : -1;
    const cap = at >= 0 ? Number(argv[at + 1]) : NaN;
    if (!Number.isFinite(cap)) return [];
    const quota = planOutput({ residentTokens: cap, contextTokens: profile.model.context });
    return quota ? [`${name} ≈${quota.output}（声明池 ${cap}）`] : [];
  });
}

const args = process.argv.slice(2);
const numFlag = (name, fallback) => {
  const i = args.indexOf(`--${name}`);
  const v = Number(args[i + 1]);
  return i >= 0 && Number.isFinite(v) ? v : fallback;
};
const v4Limit = numFlag('v4', 0);
const dump = args.includes('--dump');

/**
 * Harness 的用量桶键名：`uncachedInputTokens / cacheReadTokens / cacheWriteTokens / outputTokens`。
 * 没有 reasoningTokens —— 思考量在 Harness 侧不单独分桶，所以「思考吃掉了多少输出」
 * 只能从引擎侧（`--default-thinking-budget`）看，不能从这里反推。
 */
const bucketOf = (buckets) => {
  const output = buckets?.outputTokens;
  if (!Number.isFinite(output)) return null;
  return {
    output,
    input: (buckets.uncachedInputTokens ?? 0) + (buckets.cacheReadTokens ?? 0) + (buckets.cacheWriteTokens ?? 0),
  };
};

/**
 * 上下文额度在存储里是**独立的行类型**（`rows.contextPressure.val.contextWindow`），
 * 不在 `tokenUsage` 那一行里。所以要在公共祖先上取，再往下传 —— 只在用量节点上找会一直拿不到。
 * 几种见过的形状都列出来，取第一个可用的。
 */
const windowOf = (node) => [
  node.contextWindow,
  node.contextPressure?.contextWindow,
  node.contextPressure?.val?.contextWindow,
  node.val?.contextPressure?.val?.contextWindow,
].find((v) => Number.isFinite(v));

/**
 * 递归找用量块。不写死路径——Harness 的存储格式换过多次版，
 * 写死 `record.rows[i].tokenUsage.last` 这种路径，格式一变就静默返回 0 条。
 *
 * ⚠ 只认 `last`（单次调用），不认 `totals`（会话累计）。累计值量级在十万级，
 * 混进分布里会把「单次输出多少」完全带偏（2026-10-05 实测最大 313136）。
 */
function collectUsage(node, out, window) {
  if (!node || typeof node !== 'object') return;
  if (Array.isArray(node)) {
    for (const item of node) collectUsage(item, out, window);
    return;
  }
  const nextWindow = windowOf(node) ?? window;
  const bucket = bucketOf(node.last?.buckets);
  if (bucket) out.push({ ...bucket, window: nextWindow ?? 0 });
  if (Number.isFinite(node.completion_tokens) && !node.totals) {
    out.push({
      output: node.completion_tokens,
      input: node.prompt_tokens ?? 0,
      window: nextWindow ?? 0,
    });
  }
  for (const value of Object.values(node)) collectUsage(value, out, nextWindow);
}

async function readProjcache() {
  if (!fs.existsSync(PROJCACHE_DIR)) return [];
  const rows = [];
  const files = fs.readdirSync(PROJCACHE_DIR).filter((f) => f.endsWith('.json'));
  for (const name of files) {
    let parsed;
    try {
      parsed = JSON.parse(fs.readFileSync(path.join(PROJCACHE_DIR, name), 'utf8'));
    } catch {
      continue;
    }
    collectUsage(parsed, rows, null);
  }
  return rows;
}

/** 多帧 zstd：必须用流，`zstdDecompressSync` 只解第一帧，多帧文件会静默丢掉后面全部内容。 */
function decompressZstd(file) {
  return new Promise((resolve) => {
    const chunks = [];
    const stream = fs.createReadStream(file).pipe(zlib.createZstdDecompress());
    stream.on('data', (c) => chunks.push(c));
    stream.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    stream.on('error', () => resolve(''));
  });
}

/** v4 会话是「工作区 / 会话 / 文件」三层，只按一层找会静默扫到 0 个。 */
function findV4Files(limit) {
  const found = [];
  const walk = (dir, depth) => {
    if (depth > 3) return;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full, depth + 1);
      else if (entry.name === V4_FILE) found.push(full);
    }
  };
  walk(V4_DIR, 1);
  return found
    .map((full) => ({ full, mtime: fs.statSync(full).mtimeMs }))
    .sort((a, b) => b.mtime - a.mtime)
    .slice(0, limit)
    .map((x) => x.full);
}

async function readV4(limit) {
  if (!limit || !fs.existsSync(V4_DIR)) return [];
  const rows = [];
  for (const full of findV4Files(limit)) {
    const text = await decompressZstd(full);
    for (const line of text.split('\n')) {
      if (!line.trim().startsWith('{')) continue;
      try {
        collectUsage(JSON.parse(line), rows, null);
      } catch {
        /* 半行残留，跳过 */
      }
    }
  }
  return rows;
}

const percentile = (sorted, p) => sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * p))];

function line(values, label) {
  const sorted = [...values].sort((a, b) => b - a);
  return `  ${label.padEnd(6)} 最大 ${String(sorted[0]).padStart(6)}｜`
    + `p95 ${String(percentile(sorted, 0.05)).padStart(6)}｜`
    + `中位 ${String(percentile(sorted, 0.5)).padStart(5)}`;
}

/**
 * 截断指纹：输出 token **恰好等于**上限。自然分布不会堆在一个整数上。
 * 阈值取「当前配置里的上限」+ 一条常用阶梯，前者才是真正要判定的那一档。
 */
function report(window, rows, labels, caps) {
  const name = labels.get(window);
  const tag = name ? `  ← ${name}` : '  （不在当前配置里）';
  console.log(`\n【上下文 ${window}】${rows.length} 次调用${tag}`);
  console.log(line(rows.map((r) => r.output), '输出'));
  console.log(line(rows.map((r) => r.input), '输入'));
  for (const n of [...new Set([...caps, 2048, 4096, 8192])].sort((a, b) => a - b)) {
    const hits = rows.filter((r) => r.output >= n);
    if (!hits.length) continue;
    const exact = rows.filter((r) => r.output === n);
    console.log(`    ≥${String(n).padStart(5)}: ${String(hits.length).padStart(4)} 次`
      + `（**恰好 ${n}** 的 ${exact.length} 次${exact.length ? ' ← 截断指纹' : ''}）`);
  }
}

/** output=0 是未落定的快照，不是一次调用；留着会把中位数拖成 0。 */
const rows = [...(await readProjcache()), ...(await readV4(v4Limit))]
  .filter((r) => r.window > 0 && r.output > 0);

if (!rows.length) {
  console.log('一条用量都没读到。跑 --dump 看形状，再改 collectUsage / bucketOf 的取值键。');
} else {
  console.log('Harness 真实用量（只统计单次调用，已排除会话累计值）\n');
  const byWindow = new Map();
  for (const row of rows) {
    if (!byWindow.has(row.window)) byWindow.set(row.window, []);
    byWindow.get(row.window).push(row);
  }
  const labels = knownWindows();
  const caps = currentCaps();
  for (const window of [...byWindow.keys()].sort((a, b) => a - b)) {
    report(window, byWindow.get(window), labels, caps);
  }
  console.log(`\n当前配置的输出上限（桥接放行）：${caps.join(' / ') || '（读不到配置）'}`);
  const pools = poolCaps();
  if (pools.length) console.log(`池能给的额度（声明池下的上界）：${pools.join(' / ')}`);
  console.log('判据：某个上限「恰好等于」的次数非 0，就说明它正在切掉真实回答。');
}

if (dump) {
  const first = fs.existsSync(PROJCACHE_DIR)
    ? fs.readdirSync(PROJCACHE_DIR).filter((f) => f.endsWith('.json'))[0]
    : null;
  console.log(first
    ? '\n--- 原始结构样本 ---\n' + fs.readFileSync(path.join(PROJCACHE_DIR, first), 'utf8').slice(0, 1500)
    : `\n目录不存在：${PROJCACHE_DIR}`);
}
