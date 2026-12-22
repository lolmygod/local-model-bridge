/**
 * 引擎自己的表盘读数 —— 把 `/metrics` 里**界面真的要看的几个数**摘出来。
 *
 * 为什么单独一个模块：这份数据有三个消费者（`/health`、桌面面板、命令行 status），
 * 而它有两个坑：
 *   ① `/metrics` 是一次 100 KB 级的全量快照（含 10,240 项的专家图与 60 点历史），
 *      桌面每 2 秒轮询一次就会把它当性能测试跑 ⇒ 必须缓存；
 *   ② 引擎在加载/切换/退出的瞬间会 502/超时，**不能让一次抖动把面板上的数字清零**，
 *      否则用户看到的是「速度突然变成 —」，而实际一切正常。
 * 所以这里只做两件事：摘字段、缓存 + 失败回落到上次的值。
 *
 * ⚠ 字段的语义全部来自引擎自报（`live` / `best` / `requests[0]` / `engine` / `hardware`），
 *   本层**不计算任何速度** —— 自己除以时长会得到与引擎不一样的数（这正是
 *   「同一个量由两边各算一遍」那类故障的入口）。
 */
import { upstreamBaseUrl } from './endpoints.mjs';

/** 缓存窗口：桌面轮询 2 s、status 偶发调用，1 s 足够把重复请求吃掉。 */
const CACHE_MS = 1000;
/** 单次读超时：引擎忙时 /metrics 会慢，但不应把 /health 一起拖住。 */
const TIMEOUT_MS = 1200;

let cache = { base: null, at: 0, value: null };

/** 千分位/小数都收成「人能读的数」，null 一律保留为 null（界面显示 —，不要 0）。 */
const num = (value, digits = 1) => (Number.isFinite(value)
  ? Number(value.toFixed(digits))
  : null);

function shapeOf(raw) {
  const live = raw?.live ?? {};
  const best = raw?.best ?? {};
  const engine = raw?.engine ?? {};
  const last = Array.isArray(raw?.requests) && raw.requests.length ? raw.requests[0] : null;
  const gpu = raw?.hardware?.gpus?.[0] ?? null;
  const slots = engine.expert_slots ?? null;
  const total = engine.expert_total ?? null;
  /**
   * 预填速度：**优先取引擎记录的最快值**（它自己算的）；没有记录时用最近一次的
   * `prompt_tokens / prompt_ms` 补一个 —— 两个数都是引擎给的，这里只做除法。
   * ⚠ 必须带来源标记：短题面的一次除法（如 34 tok / 700 ms = 49 tok/s）会被误读成
   * 引擎峰值预填能力，而长题面实测是 1,420–1,627 tok/s。
   */
  const bestPrefill = num(best.prefill?.tok_s, 0);
  const lastPrefill = last && Number.isFinite(last.prompt_ms) && last.prompt_ms > 0 && Number.isFinite(last.prompt_tokens)
    ? num((last.prompt_tokens / last.prompt_ms) * 1000, 0) : null;
  const livePrefill = num(live.prefill_tok_s_mean, 0);
  return {
    // 正在跑的时候是实时速度；空闲时引擎给 null —— 界面这时该显示「最近一次」。
    busy: live.state === 'decoding' || live.state === 'prefill' || live.state === 'running',
    tokS: num(live.tok_s),
    tokSBest: num(best.decode?.tok_s),
    prefillTokS: bestPrefill ?? lastPrefill ?? livePrefill,
    prefillSource: bestPrefill != null ? 'best' : lastPrefill != null ? 'last' : 'live',
    /** 最近 60 个采样点的解码速度（引擎自己推的，末位是最新）。 */
    spark: Array.isArray(raw?.history?.tok_s) ? raw.history.tok_s.slice(-60).map((v) => num(v, 1)) : null,
    last: last && {
      at: Number.isFinite(last.time) ? Math.round(last.time * 1000) : null,
      decodeTokS: num(last.decode_tok_s),
      ttftS: num(last.ttft_s, 2),
      promptMs: num(last.prompt_ms, 0),
      outputTokens: last.output_tokens ?? null,
      promptTokens: last.prompt_tokens ?? null,
      finish: last.finish ?? null,
      /** 专家缓存命中率：本机上它决定速度，是最该被看见的一个数。 */
      hitRate: num((last.hit_rate ?? 0) * 100, 1),
      ssdShare: num((last.ssd_share ?? 0) * 100, 1),
      draftRate: Number.isFinite(last.drafts_offered) && last.drafts_offered > 0
        ? num((last.drafts_accepted / last.drafts_offered) * 100, 0)
        : null,
      draftLen: num(last.draft_len, 1),
    },
    experts: {
      slots,
      total,
      /** 留在 SSD 的专家占比：内存不够时它就是 100% 那一侧的证据。 */
      spillPct: Number.isFinite(slots) && Number.isFinite(total) && total > 0
        ? num(((total - slots) / total) * 100, 1)
        : null,
      cacheMib: engine.expert_cache_mib ?? null,
    },
    kv: {
      cells: engine.context ?? null,
      resident: engine.kv_resident ?? 0,
      dtype: engine.kv ?? null,
      freeMib: engine.vram_free_mib ?? null,
    },
    spec: engine.spec ?? null,
    gpu: gpu && { util: gpu.util, temp: gpu.temp, powerW: num(gpu.power, 1) },
    ram: raw?.hardware && {
      usedMb: Math.round((raw.hardware.ram_used ?? 0) / 1048576),
      totalMb: Math.round((raw.hardware.ram_total ?? 0) / 1048576),
    },
    totals: raw?.totals && { requests: raw.totals.requests ?? null, written: raw.totals.written ?? null },
    at: Date.now(),
  };
}

/**
 * 读一次引擎表盘。**永不抛**：读不到就返回上次的值（或 null）。
 * @param {object} config 已校验配置
 */
export async function engineMetricsOf(config) {
  const base = upstreamBaseUrl(config);
  const fresh = cache.base === base && Date.now() - cache.at < CACHE_MS;
  if (fresh) return cache.value;
  try {
    const res = await fetch(`${base}/metrics`, { signal: AbortSignal.timeout(TIMEOUT_MS) });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    cache = { base, at: Date.now(), value: shapeOf(await res.json()) };
    return cache.value;
  } catch {
    // ⚠ 服务刚起/正在切换时这里必然失败；返回 null 之外的「上次值」，
    //   代价只是数字停留在 1 秒前的真实读数，而不是变成「—」。
    return cache.base === base ? cache.value : null;
  }
}

/** 停止服务时清掉缓存：否则下次启动的头一秒会显示上一个进程的读数。 */
export function forgetEngineMetrics() {
  cache = { base: null, at: 0, value: null };
}
