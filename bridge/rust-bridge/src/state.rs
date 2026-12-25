//! 状态：从引擎 /health 与 /metrics 现读，拼成桥与面板的契约形状。
//! 原则：读数优先取引擎自报值；/metrics 瞬时抖动时回落上次成功值，不让界面数字闪「—」。

use crate::binding::BindingState;
use crate::config::Config;
use crate::http;
use crate::json::{self, Json};
use crate::types::{EngineState, Mib, Tokens};
use std::sync::{Mutex, MutexGuard};
use std::time::{Duration, Instant};

const HEALTH_TIMEOUT: Duration = Duration::from_millis(600);
const METRICS_TIMEOUT: Duration = Duration::from_millis(1200);
const CACHE_TTL: Duration = Duration::from_secs(1);

struct CacheInner {
    last_try: Option<Instant>,
    value: Option<Json>,
    refreshing: bool,
}

/// metrics 缓存归属 App；缓存窗口内不重复拉取，拉取失败保留上次成功值（Node engine-metrics.mjs 同语义）。
pub struct MetricsCache(Mutex<CacheInner>);

fn lock_unpoison<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|e| e.into_inner())
}

impl MetricsCache {
    pub fn new() -> Self {
        Self(Mutex::new(CacheInner { last_try: None, value: None, refreshing: false }))
    }

    pub fn metrics(&self, cfg: &Config) -> Option<Json> {
        {
            let mut g = lock_unpoison(&self.0);
            if let Some(at) = g.last_try {
                if at.elapsed() < CACHE_TTL { return g.value.clone(); }
            }
            // single-flight：已有线程在拉取 /metrics 时，其余并发请求直接吃上次成功值，
            // 不并发打上游 stats 接口、也不互相阻塞网络超时。
            if g.refreshing { return g.value.clone(); }
            g.refreshing = true;
        }
        // 网络请求在锁外做，避免持锁阻塞
        let fetched = http::get_json("127.0.0.1", cfg.serve.port.get(), "/metrics", METRICS_TIMEOUT).ok();
        let mut g = lock_unpoison(&self.0);
        g.refreshing = false;
        g.last_try = Some(Instant::now());
        if let Some(v) = fetched { g.value = Some(v); }
        g.value.clone()
    }
}

trait Numish { fn into_opt(self) -> Option<f64>; }
impl Numish for f64 { fn into_opt(self) -> Option<f64> { Some(self) } }
impl Numish for Option<f64> { fn into_opt(self) -> Option<f64> { self } }
fn num<V: Numish>(v: V) -> Json { json::num_opt(v.into_opt()) }

/// 由 /health HTTP 状态 + body 判三态（纯函数，可单测）：
/// - loaded=true → Running；loaded=false → Loading；
/// - 503 starting/loading（或任何 503 临时不可用）→ Loading，绝不能当成 Stopped 去重拉引擎。
pub fn engine_state_from_probe(http_status: u16, loaded: Option<bool>, status_str: Option<&str>) -> EngineState {
    match loaded {
        Some(true) => return EngineState::Running,
        Some(false) => return EngineState::Loading,
        None => {}
    }
    match http_status {
        503 => EngineState::Loading,
        200 if matches!(status_str, Some("starting") | Some("loading")) => EngineState::Loading,
        _ => EngineState::Stopped,
    }
}

fn probe_health(cfg: &Config) -> (EngineState, Option<Json>) {
    // 内核监听表短路：无人监听引擎端口时 100% 为 Stopped，直接返回，绝不发起 TCP connect。
    // 实测收益：本机开着加速器/WFP 过滤时，对未监听端口 connect 会被静默丢 SYN 卡满 600ms 超时；
    // 短路后 stopped 状态探测 <2ms，避免面板轮询与看门狗误判。
    if let Some(pids) = crate::syswin::listening_pids(cfg.serve.port.get()) {
        if pids.is_empty() { return (EngineState::Stopped, None); }
    }
    match http::get_json_response("127.0.0.1", cfg.serve.port.get(), "/health", HEALTH_TIMEOUT) {
        Ok((code, j)) => {
            let loaded = j.as_ref().and_then(|h| h.bool("loaded"));
            let st = j.as_ref().and_then(|h| h.str("status"));
            (engine_state_from_probe(code, loaded, st), j)
        }
        Err(_) => (EngineState::Stopped, None),
    }
}

pub fn engine_state(cfg: &Config) -> EngineState { probe_health(cfg).0 }
pub fn engine_ready(cfg: &Config) -> bool { engine_state(cfg).is_running() }

/// Basalt 实测上下文在 /health 顶层 max_context（model 是字符串），兼容 model.context_size 与 /metrics.engine.max_context。
pub fn measured_context(upstream: Option<&Json>, metrics: Option<&Json>, fallback: Tokens) -> (Tokens, bool) {
    let found = upstream.and_then(|h| h.num("max_context"))
        .or_else(|| upstream.and_then(|h| h.get_path(&["model", "context_size"]).and_then(Json::as_f64)))
        .or_else(|| metrics.and_then(|m| m.get("engine").and_then(|e| e.num("max_context"))))
        .filter(|v| v.is_finite() && *v > 0.0);
    match found {
        Some(v) => { let t = Tokens::from_f64(v); (t, t != fallback) }
        None => (fallback, false),
    }
}

pub fn engine_shape(raw: &Json) -> Json {
    let null = Json::Null;
    let live = raw.get("live").unwrap_or(&null);
    let best = raw.get("best").unwrap_or(&null);
    let last = raw.get("requests").and_then(Json::as_array).and_then(|a| a.first()).unwrap_or(&null);
    let engine = raw.get("engine").unwrap_or(&null);
    let hardware = raw.get("hardware").unwrap_or(&null);
    let gpu = hardware.get("gpus").and_then(Json::as_array).and_then(|a| a.first()).unwrap_or(&null);

    let best_prefill = best.get("prefill").and_then(|p| p.num("tok_s"));
    let last_prefill = last.num("prompt_ms").filter(|ms| *ms > 0.0).zip(last.num("prompt_tokens"))
        .map(|(ms, tok)| (tok / ms) * 1000.0);
    let prefill = best_prefill.or(last_prefill).or_else(|| live.num("prefill_tok_s_mean"));
    let source = if best_prefill.is_some() { "best" } else if last_prefill.is_some() { "last" } else { "live" };

    let spark = raw.get("history").and_then(|h| h.get("tok_s")).and_then(Json::as_array)
        .map(|a| a.iter().skip(a.len().saturating_sub(60)).map(|v| num(v.as_f64())).collect::<Vec<_>>())
        .unwrap_or_default();
    let slots = engine.num("expert_slots");
    let total = engine.num("expert_total");
    let spill = slots.zip(total).filter(|(_, t)| *t > 0.0).map(|(s, t)| ((t - s) / t) * 100.0);
    let offered = last.num("drafts_offered").unwrap_or(0.0);
    let draft_rate = if offered > 0.0 {
        last.num("drafts_accepted").map(|a| (a / offered) * 100.0)
    } else { None };

    let last_json = json::obj(vec![
        ("decodeTokS", num(last.num("decode_tok_s"))),
        ("ttftS", num(last.num("ttft_s"))),
        ("promptMs", num(last.num("prompt_ms"))),
        ("outputTokens", num(last.num("output_tokens"))),
        ("promptTokens", num(last.num("prompt_tokens"))),
        ("finish", last.str("finish").map(|s| Json::Str(s.into())).unwrap_or(Json::Null)),
        ("hitRate", num(last.num("hit_rate").map(|v| v * 100.0))),
        ("ssdShare", num(last.num("ssd_share").map(|v| v * 100.0))),
        ("draftRate", num(draft_rate)),
        ("draftLen", num(last.num("draft_len"))),
    ]);
    json::obj(vec![
        ("busy", Json::Bool(matches!(live.str("state"), Some("decoding") | Some("prefill") | Some("running")))),
        ("tokS", num(live.num("tok_s"))),
        ("tokSBest", num(best.get("decode").and_then(|d| d.num("tok_s")))),
        ("prefillTokS", num(prefill)),
        ("prefillSource", Json::Str(source.into())),
        ("spark", Json::Arr(spark)),
        ("last", last_json),
        ("experts", json::obj(vec![
            ("slots", num(slots)),
            ("total", num(total)),
            ("spillPct", num(spill)),
            ("cacheMib", num(engine.num("expert_cache_mib"))),
        ])),
        ("kv", json::obj(vec![
            ("cells", num(engine.num("context"))),
            ("resident", num(engine.num("kv_resident"))),
            ("dtype", engine.str("kv").map(|s| Json::Str(s.into())).unwrap_or(Json::Null)),
            ("freeMib", num(engine.num("vram_free_mib"))),
        ])),
        ("spec", num(engine.num("spec"))),
        ("gpu", json::obj(vec![
            ("util", num(gpu.num("util"))),
            ("temp", num(gpu.num("temp"))),
            ("powerW", num(gpu.num("power"))),
        ])),
        ("ram", json::obj(vec![
            ("usedMb", num(hardware.num("ram_used").map(|v| (v / 1048576.0).round()))),
            ("totalMb", num(hardware.num("ram_total").map(|v| (v / 1048576.0).round()))),
        ])),
        ("totals", json::obj(vec![
            ("requests", num(raw.get("totals").and_then(|t| t.num("requests")))),
            ("written", num(raw.get("totals").and_then(|t| t.num("written")))),
        ])),
    ])
}

pub fn health_of(cfg: &Config, requests: u64, cache: &MetricsCache) -> Json {
    let (engine_state, upstream) = probe_health(cfg);
    // 引擎停了不读旧 metrics：避免把上一个引擎进程的速度残留在面板上
    let metrics = if engine_state != EngineState::Stopped { cache.metrics(cfg) } else { None };

    let (context, downgraded) = measured_context(upstream.as_ref(), metrics.as_ref(), cfg.context);

    let vram = upstream.as_ref().and_then(|j| j.get("vram").cloned())
        .filter(|v| matches!(v, Json::Obj(_)))
        .or_else(|| {
            let m = metrics.as_ref()?;
            let gpu = m.get("hardware").and_then(|h| h.get("gpus")).and_then(Json::as_array)?.first()?;
            let used = gpu.num("mem_used");
            let total = gpu.num("mem_total");
            Some(json::obj(vec![
                ("usedMb", num(used.map(|v| Mib::from_bytes(v).get()))),
                ("totalMb", num(total.map(|v| Mib::from_bytes(v).get()))),
                ("freeMb", num(used.zip(total).map(|(u, t)| Mib::from_bytes((t - u).max(0.0)).get()))),
            ]))
        })
        .unwrap_or_else(|| json::obj(vec![
            ("usedMb", Json::Null), ("totalMb", Json::Null), ("freeMb", Json::Null),
        ]));

    let engine = metrics.as_ref().map(engine_shape).unwrap_or(Json::Null);

    json::obj(vec![
        ("status", Json::Str(engine_state.as_status().into())),
        ("profile", Json::Str(cfg.profile.clone())),
        ("model", json::obj(vec![
            ("id", Json::Str(cfg.model_id.clone())),
            ("kind", Json::Str("external".into())),
            ("backend", Json::Str("external".into())),
            ("contextSize", num(context.get() as f64)),
            ("requestedContext", num(cfg.context.get() as f64)),
            ("contextDowngraded", Json::Bool(downgraded)),
            ("pool", Json::Null),
            ("quota", Json::Null),
        ])),
        ("vram", vram),
        ("server", json::obj(vec![
            ("host", Json::Str(cfg.server_host.clone())),
            ("port", num(cfg.server_port.get() as f64)),
        ])),
        ("queue", json::obj(vec![("pending", num(0.0))])),
        ("requests", json::obj(vec![
            ("total", num(requests as f64)),
            ("lastAt", Json::Null),
            ("lastModel", Json::Null),
        ])),
        ("tools", json::obj(vec![
            ("mode", Json::Str(cfg.tools_mode.clone())),
            ("keep", Json::Arr(cfg.keep.iter().map(|s| Json::Str(s.clone())).collect())),
            ("deny", Json::Arr(cfg.deny.iter().map(|s| Json::Str(s.clone())).collect())),
        ])),
        ("sampling", json::obj(vec![("maxTokens", num(cfg.max_tokens.get() as f64))])),
        ("engine", engine),
        ("advisory", Json::Null),
    ])
}

/// 面板 /api/status 运行时信息（避免位置参数越传越长的裸元组）。
pub struct StatusRuntime {
    pub bridge_pid: u32,
    pub bridge_uptime_sec: u64,
    pub age_sec: Option<u64>,
    pub last_model: Option<String>,
    pub starting: bool,
    pub last_error: Option<String>,
    /// 真实监听引擎端口的进程 PID（内核表直读），引擎未运行时 None。
    pub engine_pid: Option<u32>,
}

pub fn panel_status_of(
    cfg: &Config,
    requests: u64,
    cache: &MetricsCache,
    runtime: StatusRuntime,
) -> Json {
    let h = health_of(cfg, requests, cache);
    let null = Json::Null;
    let model = h.get("model").unwrap_or(&null);
    let binding = BindingState::read(cfg);
    let engine_state = EngineState::from_health_json(h.str("status"));
    let StatusRuntime { bridge_pid, bridge_uptime_sec, age_sec, last_model, starting, last_error, engine_pid } = runtime;

    let requests_json = json::obj(vec![
        ("total", num(requests as f64)),
        ("ageSec", num(age_sec.map(|v| v as f64))),
        ("lastAt", Json::Null),
        ("lastModel", last_model.map(Json::Str).unwrap_or(Json::Null)),
    ]);
    json::obj(vec![
        ("state", Json::Str(engine_state.as_panel().into())),
        ("starting", Json::Bool(starting)),
        ("lastError", last_error.map(Json::Str).unwrap_or(Json::Null)),
        ("profile", Json::Str(cfg.profile.clone())),
        ("modelKind", Json::Str("external".into())),
        ("profiles", Json::Arr(vec![json::obj(vec![
            ("name", Json::Str(cfg.profile.clone())),
            ("label", Json::Str(cfg.model_id.clone())),
        ])])),
        ("pid", Json::Num(bridge_pid as f64)),
        ("enginePid", engine_pid.map(|p| Json::Num(p as f64)).unwrap_or(Json::Null)),
        ("enginePort", Json::Num(cfg.serve.port.get() as f64)),
        ("uptimeSec", Json::Num(bridge_uptime_sec as f64)),
        ("pending", num(0.0)),
        ("advisory", Json::Null),
        ("vram", h.get("vram").cloned().unwrap_or(Json::Null)),
        ("ram", {
            let er = h.get_path(&["engine", "ram"]);
            let used = er.and_then(|r| r.num("usedMb"));
            let total = er.and_then(|r| r.num("totalMb"));
            json::obj(vec![
                ("usedMb", num(used)),
                ("totalMb", num(total)),
                ("freeMb", num(used.zip(total).map(|(u, t)| (t - u).max(0.0)))),
            ])
        }),
        ("requests", requests_json),
        ("engine", h.get("engine").cloned().unwrap_or(Json::Null)),
        ("model", json::obj(vec![
            ("id", Json::Str(cfg.model_id.clone())),
            ("file", Json::Str(cfg.model_path.clone())),
            ("context", model.get("contextSize").cloned().unwrap_or(Json::Null)),
            ("contextConfigured", num(cfg.context.get() as f64)),
            ("contextDowngraded", model.get("contextDowngraded").cloned().unwrap_or(Json::Bool(false))),
            ("backend", Json::Str("external".into())),
            ("pool", Json::Null),
            ("quota", Json::Null),
            ("maxTokens", num(cfg.max_tokens.get() as f64)),
            ("thinkingBudget", Json::Null),
        ])),
        ("harness", binding.harness_json(cfg)),
        ("workbuddy", binding.workbuddy_json()),
        ("endpoints", json::obj(vec![
            ("inference", Json::Str(format!("http://{}:{}/v1", cfg.server_host, cfg.server_port))),
            ("engine", Json::Str(format!("http://127.0.0.1:{}/", cfg.serve.port.get()))),
        ])),
    ])
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn engine_shape_null_safe() {
        let j = engine_shape(&Json::Obj(vec![]));
        assert_eq!(j.get("tokS"), Some(&Json::Null));
        assert!(j.get("experts").is_some());
        assert!(j.get("kv").is_some());
    }

    #[test]
    fn probe_states_cover_503_starting() {
        assert_eq!(engine_state_from_probe(0, None, None), EngineState::Stopped);
        assert_eq!(engine_state_from_probe(503, None, Some("starting")), EngineState::Loading);
        assert_eq!(engine_state_from_probe(503, None, None), EngineState::Loading);
        assert_eq!(engine_state_from_probe(200, Some(false), None), EngineState::Loading);
        assert_eq!(engine_state_from_probe(200, Some(true), Some("ok")), EngineState::Running);
    }

    #[test]
    fn context_reads_top_level_max_context() {
        let h = json::parse(r#"{"max_context":131072,"model":"qwen4-35b-a3b","loaded":true}"#).unwrap();
        let (ctx, down) = measured_context(Some(&h), None, Tokens::new(196608));
        assert_eq!(ctx.get(), 131072);
        assert!(down);
    }
}
