//! 状态：从引擎 /health 与 /metrics 现读，拼成 Node 桥的契约形状。
//! 本层不重算速度：所有读数都来自引擎自报字段，只做单位换算与字段搬运。

use crate::binding::BindingState;
use crate::config::Config;
use crate::http;
use crate::json::{self, Json};
use crate::types::{EngineState, Mib, Tokens};
use std::sync::Mutex;
use std::time::{Duration, Instant};

/// 引擎没起时 /metrics 必然超时：1.5 s × 多次会让 /api/status 慢到 4.5 s。
/// 600 ms 足够引擎活着时取回，失败时快速回落。
const UP_TIMEOUT: Duration = Duration::from_millis(600);
const CACHE_TTL: Duration = Duration::from_secs(1);

/// metrics 缓存归属 App（不是全局 static）：进程内只有一个配置，缓存随 App 生命周期。
pub struct MetricsCache(Mutex<Option<(Instant, Json)>>);

impl MetricsCache {
    pub fn new() -> Self { Self(Mutex::new(None)) }

    fn metrics(&self, cfg: &Config) -> Option<Json> {
        if let Ok(guard) = self.0.lock() {
            if let Some((at, value)) = guard.as_ref() {
                if at.elapsed() < CACHE_TTL { return Some(value.clone()); }
            }
        }
        let value = http::get_json("127.0.0.1", cfg.serve.port.get(), "/metrics", UP_TIMEOUT).ok()?;
        if let Ok(mut guard) = self.0.lock() {
            *guard = Some((Instant::now(), value.clone()));
        }
        Some(value)
    }
}

/// 读不到就给 null（界面显示「—」），绝不能给 0 —— 0 会被读成「实测为零」。
/// 泛型同时接受 f64 与 Option<f64>，避免每个调用点都包 Some()。
trait Numish { fn into_opt(self) -> Option<f64>; }
impl Numish for f64 { fn into_opt(self) -> Option<f64> { Some(self) } }
impl Numish for Option<f64> { fn into_opt(self) -> Option<f64> { self } }
fn num<V: Numish>(v: V) -> Json { json::num_opt(v.into_opt()) }

/// 引擎是否真的能服务：/health.loaded == true（Node 桥同一判据）。
pub fn engine_ready(cfg: &Config) -> bool {
    engine_state(cfg).is_running()
}

/// 引擎三态：一次探测，enum 表达，杜绝字符串比较散落。
pub fn engine_state(cfg: &Config) -> EngineState {
    let health = http::get_json("127.0.0.1", cfg.serve.port.get(), "/health", UP_TIMEOUT).ok();
    EngineState::from_health(health.as_ref().and_then(|j| j.bool("loaded")))
}

/// 把引擎 /metrics 的原始值拼成面板要的 engine 形状（纯函数，可单测）。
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
        .map(|a| a.iter().filter_map(Json::as_f64).collect::<Vec<_>>()).unwrap_or_default();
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
        ("finish", Json::Str(last.str("finish").unwrap_or("").to_string())),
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
        ("spark", Json::Arr(spark.into_iter().map(Json::Num).collect())),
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
            ("dtype", Json::Str(engine.str("kv").unwrap_or("").to_string())),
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

/// /health 契约（推理客户端、面板共用）。
pub fn health_of(cfg: &Config, requests: u64, cache: &MetricsCache) -> Json {
    let upstream = http::get_json("127.0.0.1", cfg.serve.port.get(), "/health", UP_TIMEOUT).ok();
    // 三态判据用 EngineState enum 表达：Stopped=端口不通、Loading=未 loaded、Running=可服务。
    // 杜绝「端口不通也被当成 loading、启动按钮永久灰」那类 bug 再次发生。
    let state = EngineState::from_health(upstream.as_ref().and_then(|j| j.bool("loaded")));
    let context = upstream.as_ref().and_then(|j| j.get("model"))
        .and_then(|m| m.num("context_size").or_else(|| m.num("context")))
        .map(Tokens::from_f64).unwrap_or(cfg.context);

    // 显存优先取引擎 /health.vram；没有才回落 /metrics（此时才读，避免无谓请求）
    let vram = upstream.as_ref().and_then(|j| j.get("vram").cloned())
        .or_else(|| {
            let m = cache.metrics(cfg)?;
            let gpu = m.get("hardware").and_then(|h| h.get("gpus")).and_then(Json::as_array)?.first()?;
            // /metrics 字段名是 mem_used / mem_total（字节），不是 memory_*
            let used = gpu.num("mem_used");
            let total = gpu.num("mem_total");
            Some(json::obj(vec![
                ("usedMb", num(used.map(|v| Mib::from_bytes(v).get()))),
                ("totalMb", num(total.map(|v| Mib::from_bytes(v).get()))),
                ("freeMb", num(used.zip(total).map(|(u, t)| Mib::from_bytes(t - u).get()))),
            ]))
        })
        .unwrap_or_else(|| json::obj(vec![
            ("usedMb", Json::Null), ("totalMb", Json::Null), ("freeMb", Json::Null),
        ]));

    // engine 只读一次：缓存命中后两次调用会用同一份，这里显式复用
    let engine = cache.metrics(cfg).as_ref().map(engine_shape).unwrap_or(Json::Null);

    json::obj(vec![
        ("status", Json::Str(state.as_status().into())),
        ("profile", Json::Str(cfg.profile.clone())),
        ("model", json::obj(vec![
            ("id", Json::Str(cfg.model_id.clone())),
            ("kind", Json::Str("external".into())),
            ("backend", Json::Str("external".into())),
            ("contextSize", num(context.get() as f64)),
            ("requestedContext", num(cfg.context.get() as f64)),
            ("contextDowngraded", Json::Bool(context < cfg.context)),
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
            ("mode", Json::Str("passthrough".into())),
            ("deny", Json::Arr(cfg.deny.iter().map(|s| Json::Str(s.clone())).collect())),
        ])),
        ("sampling", json::obj(vec![("maxTokens", num(cfg.max_tokens.get() as f64))])),
        ("engine", engine),
        ("advisory", Json::Null),
    ])
}

/// 桌面面板 /api/status 契约（字段集与 Node 的 payloadOf 一致）。
/// runtime: (桥 pid, 桥运行秒数, 最近请求适龄秒, 最近请求 model)；对齐 Node 桥的
/// inspect.payloadOf —— pid/uptime 是桥进程的，请求新鲜度来自 proxy.stats。
pub fn panel_status_of(
    cfg: &Config,
    requests: u64,
    cache: &MetricsCache,
    runtime: (u32, u64, Option<u64>, Option<&str>),
) -> Json {
    let h = health_of(cfg, requests, cache);
    let null = Json::Null;
    let model = h.get("model").unwrap_or(&null);
    let binding = BindingState::read(cfg);
    // 引擎 /health 说 "ok"，界面契约说 "running" —— 不映射启动按钮不会禁用
    let engine_state = EngineState::from_health_json(h.str("status"));
    let (pid, uptime_sec, age_sec, last_model) = runtime;
    // 请求对象：total 用实测计数，ageSec/lastModel 补上（原版 proxy.stats 有这三个字段，
    // 面板 render 读 req.ageSec 显示「最近 N 秒前」——缺了就永远空白）。
    let requests_json = json::obj(vec![
        ("total", num(requests as f64)),
        ("ageSec", num(age_sec.map(|v| v as f64))),
        ("lastAt", Json::Null),
        ("lastModel", last_model.map(|m| Json::Str(m.into())).unwrap_or(Json::Null)),
    ]);
    json::obj(vec![
        ("state", Json::Str(engine_state.as_panel().into())),
        ("profile", Json::Str(cfg.profile.clone())),
        ("modelKind", Json::Str("external".into())),
        ("profiles", Json::Arr(vec![json::obj(vec![
            ("name", Json::Str(cfg.profile.clone())),
            ("label", Json::Str(cfg.model_id.clone())),
        ])])),
        ("pid", Json::Num(pid as f64)),
        ("uptimeSec", Json::Num(uptime_sec as f64)),
        ("pending", num(0.0)),
        ("advisory", Json::Null),
        ("vram", h.get("vram").cloned().unwrap_or(Json::Null)),
        ("ram", {
            // 剩余物理内存：从 engine.ram 的 used/total 现算，读不到给 null（显示「—」）
            let er = h.get_path(&["engine", "ram"]);
            let used = er.and_then(|r| r.num("usedMb"));
            let total = er.and_then(|r| r.num("totalMb"));
            json::obj(vec![
                ("usedMb", num(used)),
                ("totalMb", num(total)),
                ("freeMb", num(used.zip(total).map(|(u, t)| t - u))),
            ])
        }),
        ("requests", requests_json),
        ("engine", h.get("engine").cloned().unwrap_or(Json::Null)),
        ("model", json::obj(vec![
            ("id", Json::Str(cfg.model_id.clone())),
            ("file", Json::Str(cfg.model_path.clone())),
            ("context", model.get("contextSize").cloned().unwrap_or(Json::Null)),
            ("contextConfigured", num(cfg.context.get() as f64)),
            ("contextDowngraded", Json::Bool(false)),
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
        ])),
    ])
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn engine_shape_null_safe() {
        let j = engine_shape(&Json::Obj(vec![]));
        // 空 metrics 不 panic，字段给 null 而不是 0
        assert_eq!(j.get("tokS"), Some(&Json::Null));
        assert!(j.get("experts").is_some());
        assert!(j.get("kv").is_some());
    }
}
