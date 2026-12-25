//! 微基准：量化 JSON 解析/序列化与状态拼装的纯 CPU 开销。
//! 运行：cargo run --release --bin bench
//! 样本：../_rust/metrics-sample.json（真实引擎 /metrics，约 14 KB）。

#![allow(dead_code)]

#[path = "../config.rs"]
mod config;
#[path = "../binding.rs"]
mod binding;
#[path = "../json.rs"]
mod json;
#[path = "../http.rs"]
mod http;
#[path = "../syswin.rs"]
mod syswin;
#[path = "../state.rs"]
mod state;
#[path = "../types.rs"]
mod types;

use std::time::Instant;

fn bench<F: FnMut()>(name: &str, n: usize, mut f: F) {
    for _ in 0..20 { f(); }                       // 预热
    let t0 = Instant::now();
    for _ in 0..n { f(); }
    let d = t0.elapsed();
    println!("{name:<26} {n:>6} ops  {:>9.3} ms  {:>9.1} µs/op",
        d.as_secs_f64() * 1000.0, d.as_secs_f64() * 1e6 / n as f64);
}

fn main() {
    let sample = std::fs::read_to_string("../_rust/metrics-sample.json")
        .expect("先抓一份 metrics 样本到 ../_rust/metrics-sample.json");
    let parsed = json::parse(&sample).expect("样本解析失败");
    let shape = state::engine_shape(&parsed);

    println!("=== 基线：纯 CPU 微基准（样本 {} bytes）===\n", sample.len());
    bench("json::parse(metrics)", 3000, || { let _ = json::parse(&sample).unwrap(); });
    bench("json::to_json(metrics)", 3000, || { let _ = parsed.to_json(); });
    bench("state::engine_shape", 3000, || { let _ = state::engine_shape(&parsed); });
    bench("to_json(engine_shape)", 3000, || { let _ = shape.to_json(); });
    // 端到端：一次 /api/status 里最重的两步
    bench("shape+serialize(status)", 2000, || {
        let s = state::engine_shape(&parsed);
        let _ = s.to_json();
    });
}
