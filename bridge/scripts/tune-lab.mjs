/**
 * 引擎参数的 A/B 实验台 —— 一次只改一个变量，读引擎自报的三行，不靠感觉。
 *
 *   node scripts/tune-lab.mjs list           列出全部臂
 *   node scripts/tune-lab.mjs run base       跑指定臂
 *   node scripts/tune-lab.mjs run a b c      跑多个臂（顺序执行，每臂之间等显存回落）
 *   node scripts/tune-lab.mjs matrix         跑全套
 *
 * 每条臂记录：weights / capacity 行 / runtime / free / 池页数 /
 *             decode tok/s / prefill tok/s / TTFT / 前缀缓存命中率。
 *
 * ⚠ 三条纪律（沿用 PITFALLS）：
 *   1. 端口用 8099，不碰生产 8084/8780 —— 桥可能在跑。
 *   2. 每臂结束按 PID 杀 + 等显存回落，否则下一臂以「显存不足」开始。
 *   3. 判据只取引擎自己打的 `req#N done` 行与 `capacity | KV` 行，不自己算。
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const cfg = JSON.parse(fs.readFileSync(path.join(ROOT, 'bridge.config.json'), 'utf8'));
const serve = cfg.profiles['bonsai2-27b'].model.serve;
const modelPath = cfg.profiles['bonsai2-27b'].model.path;

const PORT = 8099;
const OUTDIR = path.join(ROOT, 'logs', 'tune');
fs.mkdirSync(OUTDIR, { recursive: true });

/** 基线 argv：与 bridge.config.json 一致，只把端口、日志路径改成本实验用。 */
const BASE_ARGV = [
  '{model}', '--host', '127.0.0.1', '--port', String(PORT), '--model-id', 'qwen3.8-27b',
  '--kv-dtype', 'rk4v4-e8', '--kv-capacity', 'auto', '--kv-headroom-mib', '320',
  '--max-context', '262144', '--max-concurrency', '1', '--prefill-chunk', '256',
  '--gdn-state-fp16', '--post-thinking-temperature', '0.2',
  '--default-max-tokens', '32768', '--default-thinking-budget', '6144',
  '--host-kv-mib', '16384', '--device-state-slots', '0', '--no-cuda-graph',
  '--log-level', 'info', '--recover-invariant-failures',
];

const BASE_ENV = {
  NINFER_KV_WINDOW: '65536',
  NINFER_KV_RING: '1',
  NINFER_HOST_PAGEABLE: '1',
  NINFER_KV_REUSE_HOSTBACKED: '1',
  NINFER_TERNARY_PTQ1_FAST: '1',
};

/**
 * 固定池：A/B 速度时必须固定，否则每臂池大小不同（随桌面占用浮动 14K–40K），
 * 测出来的差值是「池大不大」而不是「开关有没有用」。
 * 312 页 = 19,968 token ≈ 343 MiB，本机任何桌面负载下都装得下。
 */
const FIXED_POOL = process.env.TUNE_FIXED_POOL === '0'
  ? null
  : (process.env.TUNE_FIXED_POOL ?? '19968');

/** 臂定义：drop = 从基线移除的开关，add = 追加的开关，env = 覆盖的环境变量。 */
const ARMS = {
  base:        { note: '当前生产配置', drop: [], add: [], env: {} },

  // ── 显存：把权重/工作区压小，池就能变大 ─────────────────────────
  head4:       { note: '输出头 Q4（+0.69% ppl）', drop: [], add: ['--lm-head-q4'], env: {} },
  head6:       { note: '输出头 Q6（+0.01% ppl）', drop: [], add: ['--lm-head-q6'], env: {} },
  emb4:        { note: '词嵌入 Q4', drop: [], add: ['--embedding-q4'], env: {} },
  head4emb4:   { note: '输出头 + 词嵌入 都 Q4', drop: [], add: ['--lm-head-q4', '--embedding-q4'], env: {} },
  headroom128: { note: 'KV 余量 320→128', drop: [], add: [], env: {}, patch: { kvHeadroom: 128 }, autoPool: true },
  headroom64:  { note: 'KV 余量 320→64', drop: [], add: [], env: {}, patch: { kvHeadroom: 64 }, autoPool: true },
  headroom192: { note: 'KV 余量 320→192', drop: [], add: [], env: {}, patch: { kvHeadroom: 192 }, autoPool: true },

  // ── 速度：decode ────────────────────────────────────────────
  graph:       { note: '开 CUDA Graph（默认就是开的）', drop: ['--no-cuda-graph'], add: [], env: {} },
  graph256:    { note: '开图 + 256 MiB 允许额', drop: ['--no-cuda-graph'], add: ['--cuda-graph-allowance-mib', '256'], env: {} },
  a8:          { note: 'MLP 整数激活（decode 宽）', drop: [], add: ['--mlp-a8-decode'], env: {} },

  // ── 速度：prefill ───────────────────────────────────────────
  fastpf:      { note: '快速 prompt-attention 内核（rk* 适用）', drop: [], add: ['--fast-prefill-kernel'], env: {} },
  cublas:      { note: '宽 prefill 走 cuBLAS，chunk 512', drop: [], add: ['--prefill-cublas'], env: {}, patch: { prefillChunk: 512 } },
  chunk512:    { note: 'prefill chunk 256→512', drop: [], add: [], env: {}, patch: { prefillChunk: 512 } },

  // ── 缓存命中 ────────────────────────────────────────────────
  rolling:     { note: '滚动缓存策略（单会话递增 prompt）', drop: [], add: ['--context-cache-policy', 'rolling'], env: {} },
  derive:      { note: '无 session key 时派生（保住会话谱系）', drop: [], add: ['--derive-session-keys'], env: {} },
  shared0:     { note: '共享前缀目录 0（超池配方要求）', drop: [], add: ['--max-shared-prefixes', '0'], env: {} },
  evict:       { note: '压力下先淘汰最不值钱的', drop: [], add: ['--recency-eviction', '--value-aware-demote'], env: {} },
  thorough:    { note: '准入搜索 250ms（并发时才值）', drop: [], add: ['--thorough-admission-search'], env: {} },

  // ── 组合 ────────────────────────────────────────────────────
  lean:        { note: '低显存组合：头/嵌入 Q4 + fastpf + a8', drop: [], add: ['--lm-head-q4', '--embedding-q4', '--fast-prefill-kernel', '--mlp-a8-decode'], env: {} },
  fast:        { note: '速度组合：开图 + a8 + fastpf', drop: ['--no-cuda-graph'], add: ['--cuda-graph-allowance-mib', '256', '--mlp-a8-decode', '--fast-prefill-kernel'], env: {} },

  // ── auto 池（看开关对池的代价，速度不可比）───────────────────
  baseAuto:    { note: '基线 + auto 池（对照）', drop: [], add: [], env: {}, autoPool: true },
  graphAuto:   { note: '开图 + auto 池（看池代价）', drop: ['--no-cuda-graph'], add: [], env: {}, autoPool: true },
  a8Auto:      { note: 'MLP A8 + auto 池', drop: [], add: ['--mlp-a8-decode'], env: {}, autoPool: true },
  shared0Auto: { note: '共享前缀 0 + auto 池', drop: [], add: ['--max-shared-prefixes', '0'], env: {}, autoPool: true },
  evictAuto:   { note: '淘汰策略 + auto 池', drop: [], add: ['--recency-eviction', '--value-aware-demote'], env: {}, autoPool: true },
  hk4Auto:     { note: 'host-kv 16GiB→4GiB + auto 池', drop: [], add: [], env: {}, autoPool: true, patch: { hostKv: 4096 } },
};

function buildArm(name) {
  const arm = ARMS[name];
  if (!arm) throw new Error(`未知臂 ${name}`);
  let argv = BASE_ARGV.filter((a) => !arm.drop.includes(a));
  // patch：替换单值参数
  if (arm.patch?.prefillChunk) {
    argv = argv.map((a, i, arr) => (arr[i - 1] === '--prefill-chunk' ? String(arm.patch.prefillChunk) : a));
  }
  if (arm.patch?.kvHeadroom) {
    argv = argv.map((a, i, arr) => (arr[i - 1] === '--kv-headroom-mib' ? String(arm.patch.kvHeadroom) : a));
  }
  if (arm.patch?.maxContext) {
    argv = argv.map((a, i, arr) => (arr[i - 1] === '--max-context' ? String(arm.patch.maxContext) : a));
  }
  if (arm.patch?.hostKv) {
    argv = argv.map((a, i, arr) => (arr[i - 1] === '--host-kv-mib' ? String(arm.patch.hostKv) : a));
  }
  argv = argv.concat(arm.add);
  // 固定池（除非该臂自己声明要 auto —— pool 系列臂要看引擎能开多大）
  if (FIXED_POOL && !arm.autoPool) {
    argv = argv.map((a, i, arr) => (arr[i - 1] === '--kv-capacity' ? FIXED_POOL : a));
    // --kv-headroom-mib 只与 auto 同用，显式池时必须去掉（否则 usage 拒启）
    argv = argv.filter((a, i, arr) => a !== '--kv-headroom-mib' && arr[i - 1] !== '--kv-headroom-mib');
  }
  const env = { ...process.env, ...BASE_ENV, ...arm.env };
  // 去掉 undefined 值（base 的 env 覆盖里可能有空）
  for (const [k, v] of Object.entries(env)) if (v === undefined || v === '') delete env[k];
  return { argv: argv.map((a) => (a === '{model}' ? modelPath : a)), env };
}

/** 长题面：确定性生成，约 8k token，避免重复文本带来的压缩偏差。salt 让两次题面不同，绕开前缀缓存。 */
function longPrompt(targetTokens = 8000, salt = 0) {
  const base = `系统记录：第 %d 号巡检条目，设备状态正常，温度区间 %d 摄氏度，无异常。
线程池当前并发 %d，队列深度 %d，平均等待 %d 毫秒，内存余量 %d 兆字节。
本次采样的关键指标为 %d，与上一周期的 %d 相比变化 %d 个百分点，仍在阈值以内。`;
  const parts = [];
  let n = 1 + salt * 100003;
  while (parts.join('').length < targetTokens * 1.45) {
    parts.push(base.replace(/%d/g, () => String((n++ * 37) % 997)));
  }
  return `批次编号 ${salt}-${salt * 7919 % 1000}。\n` + parts.join('\n');
}

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

async function gpuFreeMb() {
  return new Promise((resolve) => {
    const p = spawn('nvidia-smi', ['--query-gpu=memory.free', '--format=csv,noheader,nounits'], { windowsHide: true });
    let out = '';
    p.stdout.on('data', (d) => { out += d; });
    p.on('close', () => resolve(Number.parseInt(out.trim(), 10)));
    p.on('error', () => resolve(NaN));
  });
}

async function waitVram(targetMb = 2600, limitMs = 40000) {
  const t0 = Date.now();
  while (Date.now() - t0 < limitMs) {
    const free = await gpuFreeMb();
    if (Number.isFinite(free) && free >= targetMb) return free;
    await sleep(500);
  }
  return await gpuFreeMb();
}

async function killTree(pid) {
  await new Promise((resolve) => {
    const p = spawn('taskkill', ['/F', '/T', '/PID', String(pid)], { windowsHide: true });
    p.on('close', () => resolve());
    p.on('error', () => resolve());
  });
}

function runEngine(argv, env, logPath) {
  return new Promise((resolve, reject) => {
    const fd = fs.openSync(logPath, 'w');
    const child = spawn(serve.exe, argv, { cwd: serve.cwd, env, windowsHide: true, stdio: ['ignore', fd, fd] });
    let ready = false;
    let tail = '';
    const watcher = setInterval(() => {
      try {
        const text = fs.readFileSync(logPath, 'utf8');
        if (!ready && /listening on http:\/\/127\.0\.0\.1:\d+/.test(text)) {
          ready = true;
          clearInterval(watcher);
          resolve({ child, logPath, readLog: () => fs.readFileSync(logPath, 'utf8') });
        }
      } catch { /* 文件还没建好 */ }
    }, 150);
    child.on('exit', (code) => {
      if (!ready) {
        clearInterval(watcher);
        try { tail = fs.readFileSync(logPath, 'utf8').slice(-1600); } catch { /* ignore */ }
        reject(new Error(`引擎在就绪前退出 code=${code}\n${tail}`));
      }
    });
    child.on('error', (err) => { clearInterval(watcher); reject(err); });
    setTimeout(() => {
      if (!ready) { clearInterval(watcher); reject(new Error('就绪超时 240s')); }
    }, 240000);
  });
}

async function chat(body) {
  const t0 = Date.now();
  const res = await fetch(`http://127.0.0.1:${PORT}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(600000),
  });
  const text = await res.text();
  return { ok: res.ok, status: res.status, text, ms: Date.now() - t0 };
}

function parseArm(readLog) {
  const log = readLog();
  const grab = (re) => { const m = log.match(re); return m ? m[1] : null; };
  const capacityLine = (log.match(/capacity \| KV [^\n]+/) ?? [null])[0];
  const done = [...log.matchAll(/req#\d+ done \|[^\n]*/g)].map((m) => m[0]);
  const overPool = /prompt exceeds the resident Device KV pool/.test(log);
  const fatal = /FATAL|error|Error|invalid|rejected|requires/.test(log) ? (log.match(/^.*(FATAL|rejected|requires|invalid).*$/m) ?? [null])[0] : null;
  return {
    weights: grab(/weights ready \| ([\d.]+ GiB)/),
    capacityLine,
    pool: grab(/KV ([\d,]+) tokens/),
    pages: grab(/pages ([\d,]+\/[\d,]+)/),
    runtime: grab(/runtime ([\d.]+ (?:MiB|GiB))/),
    free: grab(/free ([\d.]+ (?:MiB|GiB))/),
    spec: grab(/\[spec\] backend=(\S+)/),
    done,
    overPool,
    fatal,
  };
}

async function runArm(name) {
  const arm = ARMS[name];
  const { argv, env } = buildArm(name);
  const logPath = path.join(OUTDIR, `${name}.log`);
  process.stdout.write(`\n── 臂 ${name}：${arm.note}\n`);
  const freeBefore = await waitVram();
  process.stdout.write(`   起前显存 free ${freeBefore} MiB\n`);

  let engine;
  try {
    engine = await runEngine(argv, env, logPath);
  } catch (err) {
    process.stdout.write(`   ✗ 起不来：${String(err.message).split('\n')[0]}\n`);
    return { name, error: String(err.message).split('\n').slice(0, 6).join(' | ') };
  }

  const result = { name, note: arm.note, argv, env: Object.fromEntries(Object.entries(env).filter(([k]) => k.startsWith('NINFER_'))) };
  try {
    const DECODE_PROMPT = '用一段话说明什么是 KV 缓存的前缀复用，要求术语准确。';
    // 预热一条：第一次请求要付 kernel 选择/JIT/autotune 的账，不能计入稳态
    await chat({ model: 'qwen3.8-27b', messages: [{ role: 'user', content: DECODE_PROMPT }], max_tokens: 64, temperature: 0, stream: false });
    await sleep(300);

    // decode：3 条 256 输出，取中位数
    for (let i = 0; i < 3; i += 1) {
      const r = await chat({ model: 'qwen3.8-27b', messages: [{ role: 'user', content: DECODE_PROMPT }], max_tokens: 256, temperature: 0, stream: false });
      result[`decodeStatus${i}`] = r.status;
      await sleep(200);
    }
    // prefill：2 条互不相同的 8k 题面（salt 不同 ⇒ 前缀缓存不命中，才是真 prefill）
    for (let i = 0; i < 2; i += 1) {
      const r = await chat({
        model: 'qwen3.8-27b',
        messages: [{ role: 'user', content: longPrompt(8000, i + 1) + '\n\n以上共多少行？只答数字。' }],
        max_tokens: 8, temperature: 0, stream: false,
      });
      result[`prefillStatus${i}`] = r.status;
      await sleep(200);
    }
  } catch (err) {
    result.requestError = String(err.message ?? err);
  }

  const parsed = parseArm(engine.readLog);
  Object.assign(result, parsed);

  await killTree(engine.child.pid);
  await sleep(1200);
  result.freeAfter = await waitVram();

  // 从 done 行取中位数：预热那条（output 64）不参与 decode 稳态
  const median = (xs) => { const s = xs.filter(Number.isFinite).sort((a, b) => a - b); return s.length ? s[Math.floor(s.length / 2)] : null; };
  const rows = parsed.done.map((l) => ({
    output: Number.parseInt((/output ([\d,]+)/.exec(l)?.[1] ?? '0').replace(/,/g, ''), 10),
    prompt: Number.parseInt((/prompt ([\d,]+)/.exec(l)?.[1] ?? '0').replace(/,/g, ''), 10),
    decode: Number.parseFloat(/decode ([\d.]+) tok\/s/.exec(l)?.[1] ?? 'NaN'),
    prefill: Number.parseFloat(/prefill ([\d.]+) tok\/s/.exec(l)?.[1] ?? 'NaN'),
    ttft: /TTFT ([\d.]+m?s|[\d.]+s)/.exec(l)?.[1] ?? null,
    cache: /cache [\d,]+ \(([\d.]+)%\)/.exec(l)?.[1] ?? null,
  }));
  result.decodeMedian = median(rows.filter((r) => r.output >= 200).map((r) => r.decode));
  // prefill 只取「缓存基本没命中」的样本 —— 命中 99.9% 时引擎报的是那几个重算 token 的速度，不是 prefill
  result.prefillMedian = median(rows.filter((r) => r.prompt >= 4000 && Number.parseFloat(r.cache ?? '100') < 50).map((r) => r.prefill));
  result.cacheHit = median(rows.filter((r) => r.prompt >= 4000).map((r) => Number.parseFloat(r.cache ?? 'NaN')));

  // 摘出最有信息量的两行
  process.stdout.write(`   weights ${result.weights} | 池 ${result.pool} tokens (${result.pages}) | runtime ${result.runtime} | free ${result.free}\n`);
  if (parsed.capacityLine) process.stdout.write(`   ${parsed.capacityLine}\n`);
  if (result.decodeMedian !== null) process.stdout.write(`   decode 中位 ${result.decodeMedian} tok/s（${rows.filter((r) => r.output >= 200).length} 样本）\n`);
  if (result.prefillMedian !== null) process.stdout.write(`   prefill 中位 ${result.prefillMedian} tok/s（${rows.filter((r) => r.prompt >= 4000).length} 样本）\n`);
  if (parsed.overPool) process.stdout.write(`   ⚠ 本题超池（prompt > pool）\n`);
  if (parsed.fatal) process.stdout.write(`   ⚠ ${parsed.fatal.slice(0, 200)}\n`);
  return result;
}

// ── 入口 ──────────────────────────────────────────────────────
const cmd = process.argv[2] ?? 'list';
if (cmd === 'list') {
  for (const [k, v] of Object.entries(ARMS)) process.stdout.write(`${k.padEnd(12)} ${v.note}\n`);
  process.exit(0);
}
if (cmd !== 'run') {
  process.stdout.write('用法：node scripts/tune-lab.mjs list | run <臂名...> | matrix\n');
  process.exit(1);
}

const names = process.argv.slice(3).length ? process.argv.slice(3) : Object.keys(ARMS);
const all = [];
for (const name of names) {
  try { all.push(await runArm(name)); }
  catch (err) { all.push({ name, error: String(err.message ?? err) }); process.stdout.write(`   ✗ ${err.message}\n`); }
  await sleep(800);
}

const outFile = path.join(OUTDIR, `results-${Date.now()}.json`);
fs.writeFileSync(outFile, JSON.stringify(all, null, 2));
process.stdout.write(`\n结果 → ${outFile}\n`);

// 汇总表
process.stdout.write('\n臂            权重      池        页           runtime   free     decode中位 prefill中位 cache%  超池\n');
for (const r of all) {
  process.stdout.write(
    `${String(r.name).padEnd(13)} ${String(r.weights ?? '-').padEnd(9)} ${String(r.pool ?? '-').padEnd(9)} ${String(r.pages ?? '-').padEnd(12)} ${String(r.runtime ?? '-').padEnd(8)} ${String(r.free ?? '-').padEnd(8)} ${String(r.decodeMedian ?? '-').padEnd(10)} ${String(r.prefillMedian ?? '-').padEnd(10)} ${String(r.cacheHit ?? '-').padEnd(8)} ${r.overPool ? 'Y' : 'n'}\n`,
  );
}
