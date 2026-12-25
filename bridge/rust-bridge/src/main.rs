//! Rust 兼容层（std-only）：前门 + 控制面 + 引擎启停（读 prod.config.json 或指定配置）。
//! SSE 响应原字节转发；请求侧 tools.keep/deny 在唯一分派点真实过滤。

mod binding;
mod config;
mod http;
mod json;
mod state;
mod syswin;
mod types;

use config::Config;
use json::{b, json_array, obj, s, Json};
use state::{MetricsCache, StatusRuntime};
use types::{BridgeError, Context as _};

use std::fs;
use std::io::{Read, Seek, SeekFrom, Write};
use std::net::{TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Condvar, Mutex, MutexGuard};
use std::thread;
use std::time::{Duration, Instant};

#[cfg(windows)]
use std::os::windows::process::CommandExt;

const CREATE_NO_WINDOW: u32 = 0x0800_0000;
const SLOT_WAIT_TIMEOUT: Duration = Duration::from_secs(120);
/// 软上限内走常规 15s 读头超时；软上限外的连接不直接拒绝（保证急停/状态请求不被 503 饿死），
/// 但走 3s 短读头超时通道；只有达到硬上限才拒绝。
const MAX_ACTIVE_HTTP_CONNS: usize = 96;
const HARD_MAX_HTTP_CONNS: usize = 192;

fn lock_u<T>(m: &Mutex<T>) -> MutexGuard<'_, T> { m.lock().unwrap_or_else(|e| e.into_inner()) }

struct Logger {
    file: Mutex<fs::File>,
}

fn rotate_log(path: &Path, max_bytes: u64) {
    let len = fs::metadata(path).map(|m| m.len()).unwrap_or(0);
    if len > max_bytes {
        let bak = path.with_extension("log.1");
        let _ = fs::remove_file(&bak);
        let _ = fs::rename(path, bak);
    }
}

impl Logger {
    fn open(root: &Path) -> Self {
        let dir = root.join("logs");
        let _ = fs::create_dir_all(&dir);
        let path = dir.join("bridge-rs.log");
        rotate_log(&path, 5 * 1024 * 1024);
        let file = fs::OpenOptions::new().create(true).append(true).open(&path).expect("日志打不开");
        Self { file: Mutex::new(file) }
    }

    fn line(&self, line: &str) {
        if let Ok(mut f) = self.file.lock() { let _ = writeln!(f, "{} [rs] {line}", clock_stamp()); }
    }
}

fn clock_stamp() -> String {
    let secs = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0);
    let t = secs + 8 * 3600;
    format!("{:02}:{:02}:{:02}", (t / 3600) % 24, (t / 60) % 60, t % 60)
}

fn cmd_quiet(program: &str) -> Command {
    let mut c = Command::new(program);
    c.stdin(Stdio::null());
    #[cfg(windows)]
    c.creation_flags(CREATE_NO_WINDOW);
    c
}

fn run_capture(program: &str, args: &[&str]) -> String {
    match cmd_quiet(program).args(args).stdout(Stdio::piped()).stderr(Stdio::null()).output() {
        Ok(o) => String::from_utf8_lossy(&o.stdout).to_string(),
        Err(_) => String::new(),
    }
}

fn taskkill_pid(pid: u32) {
    let _ = cmd_quiet("taskkill")
        .args(["/T", "/F", "/PID", &pid.to_string()])
        .stdout(Stdio::null()).stderr(Stdio::null()).status();
}

fn taskkill_image(image: &str) {
    if image.is_empty() { return; }
    let _ = cmd_quiet("taskkill")
        .args(["/F", "/T", "/IM", image])
        .stdout(Stdio::null()).stderr(Stdio::null()).status();
}

/// netstat -ano -p tcp 的 LISTENING 行里取端口 PID（纯函数可单测，排除本进程）。
fn parse_netstat_listeners(text: &str, port: u16) -> Vec<u32> {
    let want = port.to_string();
    let me = std::process::id();
    let mut out = Vec::new();
    for line in text.lines() {
        let cols: Vec<&str> = line.split_whitespace().collect();
        if cols.len() < 5 || !cols[3].eq_ignore_ascii_case("LISTENING") { continue; }
        let port_match = cols[1].rsplit_once(':').map(|(_, p)| p == want).unwrap_or(false);
        if !port_match { continue; }
        if let Ok(pid) = cols[4].parse::<u32>() {
            if pid != 0 && pid != me && !out.contains(&pid) { out.push(pid); }
        }
    }
    out
}

fn pids_listening_on(port: u16) -> Vec<u32> {
    // 优先内核表直读（微秒级、零子进程），API 失败才回落 netstat 命令行
    if let Some(pids) = syswin::listening_pids(port) { return pids.into_iter().filter(|p| *p != std::process::id()).collect(); }
    parse_netstat_listeners(&run_capture("netstat", &["-ano", "-p", "tcp"]), port)
}

fn parse_tasklist_count(text: &str, image: &str) -> usize {
    text.lines().filter(|line| {
        let trimmed = line.trim();
        let name = trimmed.strip_prefix('"').and_then(|s| s.split('"').next()).unwrap_or("");
        name.eq_ignore_ascii_case(image)
    }).count()
}

fn count_image(image: &str) -> usize {
    if image.is_empty() { return 0; }
    if let Some(n) = syswin::count_process_image(image) { return n; }
    let filter = format!("IMAGENAME eq {image}");
    parse_tasklist_count(&run_capture("tasklist", &["/FI", &filter, "/FO", "CSV", "/NH"]), image)
}

fn tcp_connectable(port: u16) -> bool {
    // 用内核监听表判「端口是否有人服务」比 TCP connect 更准：不受 TIME_WAIT、SYN 丢弃与防火墙静默丢包干扰。
    if let Some(pids) = syswin::listening_pids(port) {
        return !pids.is_empty() && pids.into_iter().any(|p| p != std::process::id());
    }
    TcpStream::connect_timeout(
        &std::net::SocketAddr::from(([127, 0, 0, 1], port)), Duration::from_millis(250),
    ).is_ok()
}

#[derive(Default)]
struct Lifecycle {
    child: Option<Child>,
    pid: Option<u32>,
    starting: bool,
    gen: u64,
    last_error: Option<String>,
}

struct App {
    cfg: Config,
    /// 启停与代际状态；锁顺序铁律：先拿 op_lock（若需要），再拿 lifecycle，绝不在持 lifecycle 锁时做网络 IO。
    lifecycle: Mutex<Lifecycle>,
    /// 串行化 spawn 临界区与 stop 清理临界区：从根上消除「stop 清理完、旧 start 又 spawn 出来」的孤儿竞态。
    op_lock: Mutex<()>,
    inflight: Mutex<usize>,
    inflight_cv: Condvar,
    request_count: AtomicU64,
    started_at: Instant,
    last_request: Mutex<Option<(Instant, String)>>,
    cache: MetricsCache,
    logger: Logger,
}

struct SlotGuard<'a> { app: &'a App }
impl<'a> Drop for SlotGuard<'a> {
    fn drop(&mut self) {
        {
            let mut n = lock_u(&self.app.inflight);
            *n = n.saturating_sub(1);
        }
        self.app.inflight_cv.notify_one();
    }
}

fn tool_name(tool: &Json) -> Option<&str> {
    tool.get("function").and_then(|f| f.str("name")).or_else(|| tool.str("name"))
}

/// 与 Node src/tools.mjs 同一算法：mode=off → keep 白名单 → deny 黑名单。
/// 原地修改已解析的 Json，返回是否发生改动（没改动时调用方仍转发原始 req.body 字节，零重编码）。
fn apply_tool_policy_in_place(body: &mut Json, cfg: &Config) -> (bool, Vec<String>) {
    let mut dropped = Vec::new();
    if cfg.tools_mode == "off" {
        if let Json::Obj(items) = body {
            let has_tools = items.iter().any(|(k, v)| k == "tools" && matches!(v, Json::Arr(a) if !a.is_empty()));
            if has_tools {
                items.retain(|(k, _)| k != "tools");
                dropped.push("(全部工具: mode=off)".into());
                return (true, dropped);
            }
        }
        return (false, dropped);
    }
    let has_tools = body.get("tools").and_then(Json::as_array).map(|a| !a.is_empty()).unwrap_or(false);
    if !has_tools || (cfg.keep.is_empty() && cfg.deny.is_empty()) { return (false, dropped); }

    if let Json::Obj(items) = body {
        if let Some((_, Json::Arr(arr))) = items.iter_mut().find(|(k, _)| k == "tools") {
            let before: Vec<Json> = std::mem::take(arr);
            let mut after: Vec<Json> = Vec::with_capacity(before.len());
            for t in before {
                let name = tool_name(&t);
                let keep_ok = cfg.keep.is_empty() || name.map(|n| cfg.keep.iter().any(|k| k == n)).unwrap_or(false);
                let deny_hit = name.map(|n| cfg.deny.iter().any(|d| d == n)).unwrap_or(false);
                if keep_ok && !deny_hit { after.push(t); }
                else { dropped.push(name.unwrap_or("(无名)").to_string()); }
            }
            *arr = after;
            let changed = !dropped.is_empty();
            return (changed, dropped);
        }
    }
    (false, dropped)
}

/// 把提取出的工具数组 JSON 名列表用于调试/测试比较。
#[cfg(test)]
fn filtered_names(body: &Json) -> Vec<String> {
    body.get("tools").and_then(Json::as_array)
        .map(|a| a.iter().filter_map(|t| tool_name(t).map(str::to_string)).collect())
        .unwrap_or_default()
}

fn ok_lines(lines: Vec<String>) -> Json {
    obj(vec![("ok", b(true)), ("lines", json_array(lines))])
}

impl App {
    fn log(&self, line: &str) { self.logger.line(line); }

    fn acquire_slot(&self) -> Option<SlotGuard<'_>> {
        let mut g = lock_u(&self.inflight);
        let deadline = Instant::now() + SLOT_WAIT_TIMEOUT;
        while *g >= self.cfg.max_concurrent {
            let now = Instant::now();
            if now >= deadline { return None; }
            let (ng, timeout_res) = self.inflight_cv.wait_timeout(g, deadline - now).unwrap_or_else(|e| e.into_inner());
            g = ng;
            if timeout_res.timed_out() && *g >= self.cfg.max_concurrent { return None; }
        }
        *g += 1;
        Some(SlotGuard { app: self })
    }

    /// spawn 引擎子进程（调用方必须已持有 op_lock，且确认引擎当前不是 loading/running）。
    fn spawn_engine_child(&self) -> Result<Child, BridgeError> {
        let cfg = &self.cfg;
        let port = cfg.serve.port.get();

        // 清残留并等端口真正释放后再 spawn（旧实现杀完立刻 spawn，8095 未释放会导致新引擎 bind 失败退出）
        for p in pids_listening_on(port) { taskkill_pid(p); }
        if !cfg.serve.worker_image.is_empty() { taskkill_image(&cfg.serve.worker_image); }
        let port_deadline = Instant::now() + Duration::from_secs(5);
        while tcp_connectable(port) && Instant::now() < port_deadline {
            thread::sleep(Duration::from_millis(200));
        }
        if tcp_connectable(port) {
            return Err(format!("旧引擎端口 {port} 5 秒内未释放，拒绝叠加启动").into());
        }

        let log_dir = cfg.root.join("logs");
        let _ = fs::create_dir_all(&log_dir);
        let log_path = log_dir.join("upstream-8095-rs.log");
        rotate_log(&log_path, 20 * 1024 * 1024);
        let out = fs::OpenOptions::new().create(true).append(true).open(&log_path).map_err(BridgeError::Io)?;
        let err = out.try_clone().map_err(BridgeError::Io)?;

        let argv = cfg.rendered_argv(None);
        let cur_path = std::env::var("PATH").unwrap_or_default();
        let raw_path = if cfg.serve.path_env.is_empty() { cur_path.clone() }
            else { cfg.serve.path_env.replace("%PATH%", &cur_path) };
        // 防御嵌套字面 %PATH%（Windows 环境块本身不展开变量）
        let clean_path = raw_path.split(';')
            .map(str::trim).filter(|s| !s.is_empty() && !s.eq_ignore_ascii_case("%PATH%"))
            .collect::<Vec<_>>().join(";");

        let mut cmd = Command::new(&cfg.serve.exe);
        cmd.args(&argv).current_dir(&cfg.serve.cwd)
            .env("PATH", clean_path)
            .env("PYTHONUTF8", &cfg.serve.python_utf8)
            .env("PYTHONPATH", &cfg.serve.python_path)
            .stdin(Stdio::null())
            .stdout(Stdio::from(out)).stderr(Stdio::from(err));
        #[cfg(windows)]
        cmd.creation_flags(CREATE_NO_WINDOW);

        let child = cmd.spawn().map_err(BridgeError::Io).context("spawn 引擎失败")?;
        let pid = child.id();
        self.log(&format!("引擎已拉起 pid={pid}"));
        Ok(child)
    }

    /// 当前线程内执行后台启动观察（供 run_async_spawn 直接复用）。
    fn watch_start_loop(&self, gen: u64, owned_spawn: bool) {
        {
            let app = self;
            let max_wait = Duration::from_millis(app.cfg.serve.ready_ms);
            let deadline = Instant::now() + max_wait;
            loop {
                {
                    let lc = lock_u(&app.lifecycle);
                    if lc.gen != gen || !lc.starting {
                        app.log(&format!("启动观察 gen={gen} 已取消（代际变化或已停止）"));
                        return;
                    }
                }

                if state::engine_ready(&app.cfg) {
                    let mut lc = lock_u(&app.lifecycle);
                    if lc.gen == gen {
                        lc.starting = false;
                        lc.last_error = None;
                        app.log(&format!("后台启动完成 gen={gen} pid={:?}", lc.pid));
                    }
                    return;
                }

                // 只有我方 spawn 的子进程句柄在 lc.child 里；外部拉起的引擎 child=None，跳过早退检测
                let exited = {
                    let mut lc = lock_u(&app.lifecycle);
                    if lc.gen == gen && owned_spawn {
                        lc.child.as_mut().and_then(|c| c.try_wait().ok().flatten())
                    } else { None }
                };
                if let Some(code) = exited {
                    // 外层包装进程退出但端口仍有服务时，不急着判死刑；端口也不通才是真失败
                    if !state::engine_ready(&app.cfg) && !tcp_connectable(app.cfg.serve.port.get()) {
                        let mut lc = lock_u(&app.lifecycle);
                        if lc.gen == gen && lc.starting {
                            lc.starting = false;
                            lc.child = None;
                            lc.pid = None;
                            lc.last_error = Some(format!("引擎进程提前退出（code {code}），常见原因：内存不足"));
                            app.log(&format!("引擎提前退出 code={code}，本次启动失败"));
                        }
                        return;
                    }
                }

                if Instant::now() >= deadline {
                    let msg = format!("启动超时：{} ms 内 /health.loaded 未 true", max_wait.as_millis());
                    if owned_spawn {
                        // 我方拉起的超时半成品引擎必须收干净，否则后台继续吃内存/显存。
                        // 关键：清理必须全程在 op_lock 持锁内完成！旧实现先 drop(_op) 再 taskkill，
                        // 若用户此刻重点「启动」，新 start 拉起的新引擎会被旧清理的 taskkill_image 误杀。
                        let _op = lock_u(&app.op_lock);
                        let pid_taken = {
                            let mut lc = lock_u(&app.lifecycle);
                            if lc.gen != gen || !lc.starting { return; }
                            lc.starting = false;
                            lc.last_error = Some(msg.clone());
                            lc.child = None;
                            lc.pid.take()
                        };
                        // 此间只持 op_lock、不持 lifecycle 锁，遵守锁顺序铁律
                        if let Some(p) = pid_taken { taskkill_pid(p); }
                        for p in pids_listening_on(app.cfg.serve.port.get()) { taskkill_pid(p); }
                        taskkill_image(&app.cfg.serve.worker_image);
                        drop(_op);
                    } else {
                        let mut lc = lock_u(&app.lifecycle);
                        if lc.gen == gen && lc.starting {
                            lc.starting = false;
                            lc.last_error = Some(msg.clone());
                        }
                    }
                    app.log(&format!("启动超时 gen={gen}: {msg}"));
                    return;
                }
                thread::sleep(Duration::from_millis(500));
            }
        }
    }

    /// 后台执行清理与 spawn：op_lock 内复查代际，stop 若已先跑则不再 spawn；spawn 完成前 stop 进不来。
    fn run_async_spawn(&self, gen: u64) {
        {
            let _op = lock_u(&self.op_lock);
            {
                let lc = lock_u(&self.lifecycle);
                if lc.gen != gen || !lc.starting { return; } // 已被 stop 取消，零 spawn
            }
            // 网络状态探测放在后台线程（HTTP 受理已回完）；Running 幂等退出，Loading 外部引擎接管观察
            let es = state::engine_state(&self.cfg);
            if es.is_running() {
                let mut lc = lock_u(&self.lifecycle);
                lc.starting = false;
                lc.last_error = None;
                return;
            }
            if es == types::EngineState::Loading {
                drop(_op);
                self.watch_start_loop(gen, false);
                return;
            }
            match self.spawn_engine_child() {
                Ok(child) => {
                    let pid = child.id();
                    let mut lc = lock_u(&self.lifecycle);
                    // gen 只在持 op_lock 时递增，此处持 op_lock 故代际必未变
                    lc.pid = Some(pid);
                    lc.child = Some(child);
                    drop(lc);
                    drop(_op);
                }
                Err(e) => {
                    let msg = e.to_string();
                    {
                        let mut lc = lock_u(&self.lifecycle);
                        if lc.gen == gen {
                            lc.starting = false;
                            lc.last_error = Some(msg.clone());
                        }
                    }
                    drop(_op);
                    self.log(&format!("后台拉起引擎失败 gen={gen}: {msg}"));
                    return;
                }
            }
        }
        // 继续在本后台线程做就绪观察（释放 op_lock 后才进网络轮询）
        self.watch_start_loop(gen, true);
    }

    /// 毫秒级异步受理：请求线程只写内存状态（零网络探测），清理/判态/spawn 全部在后台。
    fn handle_start(self: &Arc<Self>) -> (u16, Json) {
        let gen = {
            let _op = lock_u(&self.op_lock);
            let mut lc = lock_u(&self.lifecycle);
            if lc.starting {
                return (200, obj(vec![
                    ("ok", b(true)), ("starting", b(true)),
                    ("lines", json_array(vec!["启动已在后台进行中，请观察状态".into()])),
                ]));
            }
            lc.gen += 1;
            lc.starting = true;
            lc.last_error = None;
            lc.pid = None;
            lc.gen
        };
        let app = Arc::clone(self);
        thread::spawn(move || app.run_async_spawn(gen));
        (200, obj(vec![
            ("ok", b(true)), ("starting", b(true)),
            ("lines", json_array(vec!["已受理：启动请求已交后台处理，请观察状态栏".into()])),
        ]))
    }

    fn handle_stop(&self) -> (u16, Json) {
        let _op = lock_u(&self.op_lock);
        let tracked_pid = {
            let mut lc = lock_u(&self.lifecycle);
            lc.gen += 1;
            lc.starting = false;
            lc.last_error = None;
            lc.child = None; // drop 旧 Child 句柄，随后按真实 PID/端口/镜像清理并外部验证
            lc.pid.take()
        };

        if let Some(p) = tracked_pid { taskkill_pid(p); }
        for p in pids_listening_on(self.cfg.serve.port.get()) { taskkill_pid(p); }
        taskkill_image(&self.cfg.serve.worker_image);

        // 判据取外部事实：端口不再监听 + worker 进程为 0（符合「收干净按端点表」）
        let port = self.cfg.serve.port.get();
        let deadline = Instant::now() + Duration::from_secs(10);
        let mut retried_at_4s = false;
        let mut clean_streak = 0u32;
        while Instant::now() < deadline {
            // 端点表判据优先：netstat 无 LISTENING 记录且连接不通，才算端口释放（避开 TIME_WAIT SYN 丢弃歧义）
            let port_free = pids_listening_on(port).is_empty() && !tcp_connectable(port);
            let workers = if port_free { count_image(&self.cfg.serve.worker_image) } else { usize::MAX };
            if port_free && workers == 0 {
                clean_streak += 1;
                if clean_streak >= 2 {
                    self.log("停止完成：引擎端口已释放、worker 进程为 0");
                    return (200, ok_lines(vec!["已停止：引擎进程与端口已清理".into()]));
                }
            } else {
                clean_streak = 0;
            }
            if !retried_at_4s && Instant::now() + Duration::from_secs(6) < deadline {
                retried_at_4s = true;
                for p in pids_listening_on(port) { taskkill_pid(p); }
                taskkill_image(&self.cfg.serve.worker_image);
            }
            thread::sleep(Duration::from_millis(200));
        }

        let left_pids = pids_listening_on(port);
        let left_workers = count_image(&self.cfg.serve.worker_image);
        let msg = format!(
            "停止未完全生效：端口 {port} 监听进程 {:?}，残留 worker 数 {}",
            left_pids, left_workers
        );
        self.log(&msg);
        (500, obj(vec![
            ("ok", b(false)),
            ("lines", json_array(vec![msg])),
        ]))
    }

    fn models_json(&self) -> Json {
        let h = state::health_of(&self.cfg, self.request_count.load(Ordering::Relaxed), &self.cache);
        let ctx = h.get_path(&["model", "contextSize"]).and_then(Json::as_f64)
            .unwrap_or(self.cfg.context.get() as f64);
        obj(vec![
            ("object", s("list")),
            ("data", Json::Arr(vec![obj(vec![
                ("id", s(self.cfg.model_id.clone())),
                ("object", s("model")),
                ("owned_by", s("local")),
                ("max_model_len", Json::Num(ctx)),
                ("context_window", Json::Num(ctx)),
                ("meta", obj(vec![("n_ctx", Json::Num(ctx))])),
            ])])),
        ])
    }

    fn dispatch(self: &Arc<Self>, req: &http::Request, client: &mut TcpStream) -> Result<(), BridgeError> {
        // 跨站来源守门：本地面板 file:// 是 Origin: null，浏览器同源打开是 http://127.0.0.1:* / localhost。
        // 非浏览器工具（curl/Harness/WorkBuddy）不带 Origin，照常放行。
        let origin_hdr = req.header("origin").map(str::trim).filter(|o| !o.is_empty());
        if !is_origin_allowed(origin_hdr) {
            return http::write_json(client, 403, &obj(vec![
                ("error", obj(vec![("message", s("已拒绝非本机来源的跨站请求")), ("type", s("forbidden"))])),
            ]), None);
        }
        // CORS 只回显白名单来源（绝不回 *），并允许 Content-Type/Authorization 预检
        let cors_owned = origin_hdr.map(str::to_string);
        let cors_origin = cors_owned.as_deref();

        let route = (req.method.as_str(), req.route());
        match route {
            ("OPTIONS", _) => http::write_options(client, cors_origin, req.header("access-control-request-headers")),
            ("GET", "/health") => {
                let j = state::health_of(&self.cfg, self.request_count.load(Ordering::Relaxed), &self.cache);
                http::write_json(client, 200, &j, cors_origin)
            }
            ("GET", "/v1/models") => http::write_json(client, 200, &self.models_json(), cors_origin),
            ("POST", "/v1/chat/completions") => self.handle_completion(req, client, cors_origin),
            ("GET", "/api/status") => {
                let total = self.request_count.load(Ordering::Relaxed);
                let runtime = {
                    let guard = lock_u(&self.last_request);
                    let (age_sec, last_model) = match guard.as_ref() {
                        Some((at, m)) => (Some(at.elapsed().as_secs()), Some(m.clone())),
                        None => (None, None),
                    };
                    drop(guard);
                    let lc = lock_u(&self.lifecycle);
                    let engine_port = self.cfg.serve.port.get();
                    let engine_pid = pids_listening_on(engine_port).into_iter().next();
                    StatusRuntime {
                        bridge_pid: std::process::id(),
                        bridge_uptime_sec: self.started_at.elapsed().as_secs(),
                        age_sec,
                        last_model,
                        starting: lc.starting,
                        last_error: lc.last_error.clone(),
                        engine_pid,
                    }
                };
                let j = state::panel_status_of(&self.cfg, total, &self.cache, runtime);
                http::write_json(client, 200, &j, cors_origin)
            }
            ("GET", "/") | ("GET", "/index.html") => self.serve_ui(client, cors_origin),
            ("GET", "/api/log") => self.serve_log(client, cors_origin),
            ("POST", "/api/bind") | ("POST", "/api/unbind") |
            ("POST", "/api/bind-workbuddy") | ("POST", "/api/unbind-workbuddy") => {
                let cmd = req.route().trim_start_matches("/api/").to_string();
                // 绑定动作放到后台？CLI 通常 0.2–2s，请求线程执行即可（带 30s 超时与互斥锁）
                let (ok, lines) = binding::run(&self.cfg, &cmd);
                http::write_json(client, if ok { 200 } else { 500 }, &obj(vec![
                    ("ok", b(ok)), ("lines", json_array(lines)),
                ]), cors_origin)
            }
            ("POST", "/api/start") => {
                let (code, j) = self.handle_start();
                http::write_json(client, code, &j, cors_origin)
            }
            ("POST", "/api/stop") => {
                let (code, j) = self.handle_stop();
                http::write_json(client, code, &j, cors_origin)
            }
            _ => http::write_json(client, 404, &obj(vec![("error", s("not found"))]), cors_origin),
        }
    }

    fn handle_completion(&self, req: &http::Request, client: &mut TcpStream, cors_origin: Option<&str>) -> Result<(), BridgeError> {
        let text = match std::str::from_utf8(&req.body) {
            Ok(t) => t,
            Err(_) => return http::write_json(client, 400, &obj(vec![
                ("error", obj(vec![("message", s("请求体不是有效 UTF-8")), ("type", s("invalid_request_error"))])),
            ]), cors_origin),
        };
        let mut body_json = match json::parse(text) {
            Ok(j) => j,
            Err(e) => return http::write_json(client, 400, &obj(vec![
                ("error", obj(vec![("message", s(format!("请求体 JSON 无效: {e}"))), ("type", s("invalid_request_error"))])),
            ]), cors_origin),
        };

        // 只解析这一次 JSON：messages 校验、model 提取、工具策略共用同一份解析结果
        let messages_ok = body_json.get("messages").map(|m| m.arr_len() > 0).unwrap_or(false);
        if !messages_ok {
            return http::write_json(client, 400, &obj(vec![
                ("error", obj(vec![
                    ("message", s("messages 不能为空且必须是数组")),
                    ("type", s("invalid_request_error")),
                ])),
            ]), cors_origin);
        }

        // 并发闸（server.maxConcurrent，配置=1）：超额请求排队等额度，超时明确回 503 而不是无限并发冲爆 KV/显存
        let _slot = match self.acquire_slot() {
            Some(s) => s,
            None => return http::write_json(client, 503, &obj(vec![
                ("error", obj(vec![("message", s("本地模型正忙，排队等待超时")), ("type", s("server_busy"))])),
            ]), cors_origin),
        };

        let (tools_changed, dropped) = apply_tool_policy_in_place(&mut body_json, &self.cfg);
        if tools_changed {
            self.log(&format!("已按工具策略过滤请求工具表，移除: {}", dropped.join(", ")));
        }

        self.request_count.fetch_add(1, Ordering::Relaxed);
        let req_model = body_json.str("model").map(str::to_string).unwrap_or_else(|| self.cfg.model_id.clone());
        *lock_u(&self.last_request) = Some((Instant::now(), req_model));

        // 工具表未改动时直接转发原始请求字节（保留 SSE/提示词原样与多模态字节）；改动时才重序列化 body
        let filtered_body;
        let send_bytes: &[u8] = if tools_changed {
            filtered_body = body_json.to_json().into_bytes();
            filtered_body.as_slice()
        } else {
            req.body.as_slice()
        };

        match http::proxy_raw(client, req, send_bytes, "127.0.0.1", self.cfg.serve.port.get(), cors_origin) {
            Ok(()) => Ok(()),
            Err(fail) if !fail.started => {
                self.log(&format!("代理连接失败 {}: {}", req.path, fail.error));
                http::write_json(client, 502, &obj(vec![
                    ("error", obj(vec![("message", s(fail.error.to_string())), ("type", s("bridge_error"))])),
                ]), cors_origin)
            }
            Err(fail) => {
                // 已写过 200/SSE 响应头（如上游中途断开或客户端主动断开）：只关流，绝不再写第二份 HTTP 头
                self.log(&format!("代理流中断 {}: {}", req.path, fail.error));
                Ok(())
            }
        }
    }

    fn serve_ui(&self, client: &mut TcpStream, origin: Option<&str>) -> Result<(), BridgeError> {
        let file = self.cfg.project_root.join("desktop").join("index.html");
        match fs::read_to_string(&file) {
            Ok(text) => http::write_text(client, 200, "text/html; charset=utf-8", &text, origin),
            Err(e) => http::write_text(client, 404, "text/plain; charset=utf-8", &format!("界面文件缺失: {e}"), origin),
        }
    }

    fn serve_log(&self, client: &mut TcpStream, origin: Option<&str>) -> Result<(), BridgeError> {
        let file = self.cfg.root.join("logs").join("bridge-rs.log");
        let mut tail_text = String::new();
        if let Ok(mut f) = fs::File::open(&file) {
            if let Ok(meta) = f.metadata() {
                let start = meta.len().saturating_sub(256 * 1024);
                let _ = f.seek(SeekFrom::Start(start));
                let mut buf = Vec::with_capacity((meta.len() - start) as usize);
                if f.read_to_end(&mut buf).is_ok() { tail_text = String::from_utf8_lossy(&buf).to_string(); }
            }
        }
        let lines: Vec<&str> = tail_text.lines().rev().take(120).collect();
        let tail = lines.into_iter().rev().collect::<Vec<_>>().join("\n");
        http::write_json(client, 200, &obj(vec![("tail", s(tail))]), origin)
    }
}

/// 只放行无 Origin（本机 CLI/客户端）、"null"（file:// 面板）与本机回环网页来源。
fn is_origin_allowed(origin: Option<&str>) -> bool {
    let Some(o) = origin else { return true };
    if o == "null" { return true; }
    let l = o.to_ascii_lowercase();
    matches!(l.as_str(),
        "http://127.0.0.1" | "http://localhost" | "https://127.0.0.1" | "https://localhost"
    ) || l.starts_with("http://127.0.0.1:") || l.starts_with("http://localhost:")
      || l.starts_with("https://127.0.0.1:") || l.starts_with("https://localhost:")
}

fn serve(listener: TcpListener, app: Arc<App>, active: Arc<AtomicUsize>) {
    for stream in listener.incoming() {
        if let Ok(mut client) = stream {
            let cur = active.load(Ordering::Relaxed);
            if cur >= HARD_MAX_HTTP_CONNS {
                let _ = client.write_all(b"HTTP/1.1 503 Service Unavailable\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
                drop(client);
                continue;
            }
            // 超过软上限的连接进入短超时降级通道（3s 内必须发完请求头），而不是直接 503 拒绝，
            // 保证慢连接洪峰下控制面的 /api/stop、/api/status 仍能立即挤进来执行。
            let shed = cur >= MAX_ACTIVE_HTTP_CONNS;
            active.fetch_add(1, Ordering::Relaxed);
            let active_clone = Arc::clone(&active);
            let app = Arc::clone(&app);
            thread::spawn(move || {
                struct ConnGuard(Arc<AtomicUsize>);
                impl Drop for ConnGuard { fn drop(&mut self) { self.0.fetch_sub(1, Ordering::Relaxed); } }
                let _cg = ConnGuard(active_clone);
                client.set_nodelay(true).ok();
                let t0 = Instant::now();
                let head_timeout = if shed { Duration::from_secs(3) } else { Duration::from_secs(15) };
                match http::read_request_with_timeout(&mut client, app.cfg.request_body_limit, head_timeout) {
                    Ok(req) => {
                        let route_path = req.route().to_string();
                        let res = app.dispatch(&req, &mut client);
                        let elapsed_ms = t0.elapsed().as_millis();
                        // 慢请求可观测性：非推理流式接口若超过 300ms 落一行日志（推理长流不在此报警范围外）
                        if elapsed_ms >= 300 && route_path != "/v1/chat/completions" {
                            app.log(&format!("慢请求 {} {} 耗时 {elapsed_ms}ms", req.method, route_path));
                        }
                        if let Err(e) = res {
                            app.log(&format!("请求 {} {} 处理错误: {e}", req.method, req.path));
                        }
                    }
                    Err(re) => {
                        let _ = http::write_json(&mut client, re.status, &obj(vec![
                            ("error", obj(vec![("message", s(re.message)), ("type", s("bad_request"))])),
                        ]), None);
                    }
                }
            });
        }
    }
}

fn main() {
    let root = std::env::current_dir().unwrap_or_else(|_| PathBuf::from("."));
    let config_path = std::env::args().nth(1)
        .unwrap_or_else(|| root.join("bridge.config.json").to_string_lossy().to_string());
    let cfg = match Config::load(Path::new(&config_path)) {
        Ok(c) => c,
        Err(e) => { eprintln!("配置读取失败: {e}"); std::process::exit(1); }
    };

    let logger = Logger::open(&cfg.root);
    logger.line(&format!("Rust 桥启动 profile={} 前门={} 控制面={}", cfg.profile, cfg.server_port, cfg.control_port));

    let app = Arc::new(App {
        cfg,
        lifecycle: Mutex::new(Lifecycle::default()),
        op_lock: Mutex::new(()),
        inflight: Mutex::new(0),
        inflight_cv: Condvar::new(),
        request_count: AtomicU64::new(0),
        started_at: Instant::now(),
        last_request: Mutex::new(None),
        cache: MetricsCache::new(),
        logger,
    });
    let active = Arc::new(AtomicUsize::new(0));

    if app.cfg.control_port != app.cfg.server_port {
        let addr = format!("{}:{}", app.cfg.server_host, app.cfg.control_port);
        let listener = match TcpListener::bind(&addr) {
            Ok(l) => l,
            Err(e) => { eprintln!("控制面绑定失败 {addr}: {e}"); std::process::exit(1); }
        };
        let control_app = Arc::clone(&app);
        let active_c = Arc::clone(&active);
        thread::spawn(move || serve(listener, control_app, active_c));
    }

    let addr = format!("{}:{}", app.cfg.server_host, app.cfg.server_port);
    let listener = match TcpListener::bind(&addr) {
        Ok(l) => l,
        Err(e) => { eprintln!("前门绑定失败 {addr}: {e}"); std::process::exit(1); }
    };
    serve(listener, app, active);
}

#[cfg(test)]
mod tests {
    use super::*;

    fn test_cfg(mode: &str, keep: &str, deny: &str) -> Config {
        let p = std::env::temp_dir().join(format!("lmb-cfg-test-{}.json", std::process::id()));
        let raw = format!(r#"{{
          "activeProfile":"t",
          "profiles":{{"t":{{
            "model":{{"id":"m","context":65536,"serve":{{"exe":"x","port":18095,"workerImage":"x.exe","env":{{}},"argv":[]}}}},
            "tools":{{"mode":"{mode}","keep":"{keep}","deny":"{deny}"}}
          }}}},
          "server":{{"host":"127.0.0.1","port":18780}}
        }}"#);
        fs::write(&p, raw).unwrap();
        let c = Config::load(&p).unwrap();
        let _ = fs::remove_file(&p);
        c
    }

    #[test]
    fn tool_policy_filters_deny_and_keep() {
        let mut body = json::parse(r#"{"messages":[{"role":"user","content":"😀"}],"tools":[{"type":"function","function":{"name":"web_search"}},{"type":"function","function":{"name":"WebSearch"}},{"type":"function","function":{"name":"read_file"}}]}"#).unwrap();
        let cfg = test_cfg("passthrough", "", "web_search,WebSearch");
        let (changed, dropped) = apply_tool_policy_in_place(&mut body, &cfg);
        assert!(changed && dropped.len() == 2);
        assert_eq!(filtered_names(&body), vec!["read_file"]);
        assert_eq!(body.get("messages").map(Json::arr_len), Some(1));
        let re = json::parse(&body.to_json()).unwrap();
        let content = re.get("messages").and_then(Json::as_array)
            .and_then(|a| a.first()).and_then(|m| m.str("content"));
        assert_eq!(content, Some("😀"));

        let keep_cfg = test_cfg("passthrough", "read_file", "");
        let mut b2 = json::parse(r#"{"messages":[{"role":"user","content":"x"}],"tools":[{"function":{"name":"read_file"}},{"name":"exec"}]}"#).unwrap();
        assert!(apply_tool_policy_in_place(&mut b2, &keep_cfg).0);
        assert_eq!(filtered_names(&b2), vec!["read_file"]);

        let no_deny_cfg = test_cfg("passthrough", "", "not_present");
        let mut b3 = json::parse(r#"{"messages":[1],"tools":[{"function":{"name":"read_file"}}]}"#).unwrap();
        assert!(!apply_tool_policy_in_place(&mut b3, &no_deny_cfg).0);
    }

    #[test]
    fn netstat_parser_matches_exact_port_and_excludes_self() {
        let me = std::process::id();
        let sample = format!(
            "  TCP    127.0.0.1:8095     0.0.0.0:0     LISTENING     1234\n  TCP    127.0.0.1:18095    0.0.0.0:0     LISTENING     5678\n  TCP    0.0.0.0:8095       0.0.0.0:0     TIME_WAIT     9999\n  TCP    [::]:8095          [::]:0        LISTENING     {me}\n"
        );
        assert_eq!(parse_netstat_listeners(&sample, 8095), vec![1234]);
    }

    #[test]
    fn origin_allowlist_blocks_external_sites() {
        assert!(is_origin_allowed(None));
        assert!(is_origin_allowed(Some("null")));
        assert!(is_origin_allowed(Some("http://127.0.0.1:8780")));
        assert!(!is_origin_allowed(Some("https://evil.example")));
    }
}
