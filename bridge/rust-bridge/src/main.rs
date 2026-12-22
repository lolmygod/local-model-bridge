//! Rust 兼容层（std-only）：前门 8780 + 引擎启停。
//! 与 Node 桥读同一份 bridge.config.json，SSE 原字节转发，不解析不重编码。

mod binding;
mod config;
mod http;
mod json;
mod state;
mod types;

use config::Config;
use types::BridgeError;
use json::{b, json_array, obj, s, Json};
use state::MetricsCache;

use std::io::Write;
use std::net::{TcpListener, TcpStream};
use std::process::Child;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant};

#[cfg(windows)]
use std::os::windows::process::CommandExt;

const ENGINE_TIMEOUT: Duration = Duration::from_secs(600);
const CREATE_NO_WINDOW: u32 = 0x08000000;

struct Logger {
    file: Mutex<std::fs::File>,
}

impl Logger {
    fn open(root: &Path) -> Self {
        let dir = root.join("logs");
        let _ = std::fs::create_dir_all(&dir);
        let file = std::fs::OpenOptions::new().create(true).append(true)
            .open(dir.join("bridge-rs.log")).expect("日志打不开");
        Self { file: Mutex::new(file) }
    }

    fn line(&self, line: &str) {
        if let Ok(mut f) = self.file.lock() {
            let _ = writeln!(f, "{} [rs] {line}", clock_stamp());
        }
    }
}

/// 不用 chrono：Unix 秒 + 固定 UTC+8 偏移，够日志用。
fn clock_stamp() -> String {
    let secs = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0);
    let t = secs + 8 * 3600;
    format!("{:02}:{:02}:{:02}", (t / 3600) % 24, (t / 60) % 60, t % 60)
}

struct App {
    cfg: Config,
    engine_pid: Mutex<Option<u32>>,
    /// 引擎子进程句柄：后台等待循环用 try_wait() 检测"进程已死但 /health 未 loaded"，
    /// 立即放弃而不是干等 15 分钟（RAM 不足时引擎会加载完权重就退出）。
    engine_child: Mutex<Option<Child>>,
    /// 后台启动进行中标志：/api/start 立即受理后，后台线程执行实际启动。
    /// 防止重复 POST 触发多个引擎 spawn（引擎抢显存/端口）。
    starting: AtomicBool,
    /// 启动代际：每次 start/stop 递增。后台等待循环检测代际变化即退出，
    /// 让 stop 能取消旧的等待线程（否则旧线程会挂满 15 分钟）。
    start_gen: AtomicU64,
    request_count: AtomicU64,
    /// 桥启动时刻 + 最近一次推理请求信息：面板 status 契约要报 pid/uptime/请求新鲜度。
    /// 原版 Node 桥报的是桥进程自己的 pid 与 uptime（不是引擎的），这里对齐同一语义。
    started_at: Instant,
    last_request: Mutex<Option<(Instant, String)>>, // (完成时刻, model id)
    cache: MetricsCache,
    logger: Logger,
}

impl App {
    fn log(&self, line: &str) { self.logger.line(line); }

    /// 后台执行实际启动（等引擎 loaded）。gen 是受理时记下的启动代际：
    /// 期间若用户点了 stop，stop_engine 会递增代际，等待循环检测到就立刻放弃，
    /// 不再挂满 ready_ms（15 分钟）。
    fn start_engine(&self, gen: u64) -> Result<u32, BridgeError> {
        let cfg = &self.cfg;
        if let Some(pid) = *self.engine_pid.lock().unwrap() {
            if state::engine_ready(cfg) { return Ok(pid); }
        }
        // 先清残留：按镜像名补刀（Node 桥同一判据）
        if !cfg.serve.worker_image.is_empty() {
            let _ = std::process::Command::new("taskkill")
                .args(["/F", "/IM", &cfg.serve.worker_image]).output();
        }
        let argv = cfg.rendered_argv(None);
        let path = cfg.serve.path_env.replace("%PATH%", &std::env::var("PATH").unwrap_or_default());

        // 引擎 stdout/stderr 落盘：spawn 成功但立刻退出时，现场不能是零信息
        let log_path = cfg.root.join("logs").join("upstream-8095-rs.log");
        let _ = std::fs::create_dir_all(log_path.parent().unwrap());
        let out = std::fs::OpenOptions::new().create(true).append(true).open(&log_path)
            .map_err(|e| format!("引擎日志打不开 {}: {e}", log_path.display()))?;
        let err = out.try_clone().map_err(|e| e.to_string())?;

        let mut cmd = std::process::Command::new(&cfg.serve.exe);
        cmd.args(&argv).current_dir(&cfg.serve.cwd)
            .env("PATH", path)
            .env("PYTHONUTF8", &cfg.serve.python_utf8)
            .env("PYTHONPATH", &cfg.serve.python_path)
            .stdout(std::process::Stdio::from(out))
            .stderr(std::process::Stdio::from(err));
        #[cfg(windows)]
        cmd.creation_flags(CREATE_NO_WINDOW);

        let child = cmd.spawn().map_err(|e| format!("spawn 失败: {e}"))?;
        let pid = child.id();
        *self.engine_pid.lock().unwrap() = Some(pid);
        *self.engine_child.lock().unwrap() = Some(child);
        self.log(&format!("引擎已拉起 pid={pid}"));

        let deadline = Instant::now() + Duration::from_millis(cfg.serve.ready_ms);
        while Instant::now() < deadline {
            // 代际变了 = 期间点了 stop（或又一次 start），放弃这次等待。
            if self.start_gen.load(Ordering::SeqCst) != gen {
                self.log(&format!("启动 gen={gen} 已被取消（状态变化）"));
                return Err("启动已取消".into());
            }
            if state::engine_ready(cfg) { return Ok(pid); }
            // 进程已退出但 /health 从未 loaded：快速失败（典型是 RAM 不足，
            // 引擎加载完权重就退出）。不干等 15 分钟，让 starting 锁尽早释放、用户能重试。
            if let Some(c) = self.engine_child.lock().unwrap().as_mut() {
                if let Ok(Some(code)) = c.try_wait() {
                    self.log(&format!("引擎 pid={pid} 提前退出 code={code:?}，放弃本次启动"));
                    return Err(format!("引擎进程提前退出（code {:?}），常见原因：内存不足", code).into());
                }
            }
            thread::sleep(Duration::from_millis(500));
        }
        Err("启动超时：/health.loaded 一直未 true".into())
    }

    fn stop_engine(&self) {
        // 递增代际取消后台启动等待：否则用户点 stop 后，旧 start 线程还会挂满 15 分钟，
        // 期间若再点 start 会和它抢 spawn 引擎。清 starting 让下一次 start 能立即受理。
        self.start_gen.fetch_add(1, Ordering::SeqCst);
        self.starting.store(false, Ordering::SeqCst);
        // 丢掉上一次的 child 句柄：taskkill 后它已是僵尸，留着会让下次 start 的 try_wait 误判。
        let _ = self.engine_child.lock().unwrap().take();
        if let Some(pid) = self.engine_pid.lock().unwrap().take() {
            let _ = std::process::Command::new("taskkill")
                .args(["/T", "/F", "/PID", &pid.to_string()]).output();
            self.log(&format!("已结束 pid={pid}"));
        }
        if !self.cfg.serve.worker_image.is_empty() {
            let _ = std::process::Command::new("taskkill")
                .args(["/F", "/IM", &self.cfg.serve.worker_image]).output();
        }
    }

    /// 报实测上下文，不报配置值：引擎可能降级，客户端按错的窗口会出错。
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
                // 三个消费者三种读法：Basalt 读 meta.n_ctx，OpenAI 读 max_model_len，
                // smoke/客户端读 context_window —— 少给一个就有一条链路误判降级
                ("max_model_len", Json::Num(ctx)),
                ("context_window", Json::Num(ctx)),
                ("meta", obj(vec![("n_ctx", Json::Num(ctx))])),
            ])])),
        ])
    }

    /// 单一路由表：前门与控制面共用，消除两套 handle_* 的逐行重复。
    fn dispatch(self: &Arc<Self>, req: &http::Request, client: &mut TcpStream) -> Result<(), BridgeError> {
        let route = (req.method.as_str(), req.route());
        match route {
            ("GET", "/health") => {
                let j = state::health_of(&self.cfg, self.request_count.load(Ordering::Relaxed), &self.cache);
                http::write_json(client, 200, &j).map_err(BridgeError::from)
            }
            ("GET", "/v1/models") => {
                http::write_json(client, 200, &self.models_json()).map_err(BridgeError::from)
            }
            ("POST", "/v1/chat/completions") => {
                self.handle_completion(req, client)
            }
            ("GET", "/api/status") => {
                let total = self.request_count.load(Ordering::Relaxed);
                // 在 guard 内借用计算，避免 move 出 MutexGuard（Option<(Instant,String)> 不 Copy）。
                let guard = self.last_request.lock().unwrap();
                let (age_sec, last_model) = match guard.as_ref() {
                    Some((at, m)) => (Some(at.elapsed().as_secs()), Some(m.as_str())),
                    None => (None, None),
                };
                let runtime = (
                    std::process::id(),
                    self.started_at.elapsed().as_secs(),
                    age_sec,
                    last_model,
                );
                let j = state::panel_status_of(&self.cfg, total, &self.cache, runtime);
                http::write_json(client, 200, &j).map_err(BridgeError::from)
            }
            ("GET", "/") | ("GET", "/index.html") => self.serve_ui(client),
            ("GET", "/api/log") => self.serve_log(client),
            ("POST", "/api/bind") | ("POST", "/api/unbind") |
            ("POST", "/api/bind-workbuddy") | ("POST", "/api/unbind-workbuddy") => {
                let cmd = req.route().trim_start_matches("/api/");
                let (ok, lines) = binding::run(&self.cfg, cmd);
                http::write_json(client, if ok { 200 } else { 500 }, &obj(vec![
                    ("ok", b(ok)), ("lines", json_array(lines)),
                ])).map_err(BridgeError::from)
            }
            ("POST", "/api/start") => {
                // 异步受理：请求立即返回，实际启动（可能等 15 分钟）交给后台线程。
                // 前端靠轮询 /api/status 的 state 判定结果，不再让 HTTP 请求挂住。
                // 若引擎已就绪 → 幂等返回；若已在后台启动 → 幂等返回，不重复 spawn。
                let already = self.engine_pid.lock().unwrap()
                    .and_then(|pid| if state::engine_ready(&self.cfg) { Some(pid) } else { None });
                let lines = if let Some(pid) = already {
                    vec![format!("已在运行：pid {pid}")]
                } else if self.starting.load(Ordering::SeqCst) {
                    vec!["启动已在后台进行中，请观察状态".to_string()]
                } else {
                    // CAS 抢启动锁：只有一个线程能成为本次启动的执行者。
                    match self.starting.compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst) {
                        Ok(_) => {
                            let gen = self.start_gen.load(Ordering::SeqCst);
                            let app = Arc::clone(self);
                            thread::spawn(move || {
                                let result = app.start_engine(gen);
                                // 只有本次代际仍是最新时，才清 starting —— 防止旧线程
                                // 完成时把新一轮启动的锁误清掉。
                                if app.start_gen.load(Ordering::SeqCst) == gen {
                                    app.starting.store(false, Ordering::SeqCst);
                                }
                                match result {
                                    Ok(pid) => app.log(&format!("后台启动完成 gen={gen} pid={pid}")),
                                    Err(e) => app.log(&format!("后台启动结束 gen={gen}: {e}")),
                                }
                            });
                            vec!["已受理：引擎正在后台启动，请观察状态栏".to_string()]
                        }
                        Err(_) => vec!["启动已在后台进行中，请观察状态".to_string()],
                    }
                };
                http::write_json(client, 200, &obj(vec![
                    ("ok", b(true)), ("lines", json_array(lines)),
                ])).map_err(BridgeError::from)
            }
            ("POST", "/api/stop") => {
                self.stop_engine();
                http::write_json(client, 200, &obj(vec![
                    ("ok", b(true)), ("lines", json_array(vec!["已停止".to_string()])),
                ])).map_err(BridgeError::from)
            }
            _ => http::write_json(client, 404, &obj(vec![("error", s("not found"))]))
                .map_err(BridgeError::from),
        }
    }

    fn handle_completion(&self, req: &http::Request, client: &mut TcpStream) -> Result<(), BridgeError> {
        // 空 messages 必须 400：Node 桥有这条守门，原样转发会让引擎回 200 空答复，
        // 客户端把它当成「模型不干活」。
        let empty = json::parse(&String::from_utf8_lossy(&req.body)).ok()
            .and_then(|j| j.get("messages").map(|m| m.arr_len() == 0))
            .unwrap_or(true);
        if empty {
            return http::write_json(client, 400, &obj(vec![
                ("error", obj(vec![
                    ("message", s("messages 不能为空")),
                    ("type", s("invalid_request_error")),
                ])),
            ])).map_err(BridgeError::from);
        }
        self.request_count.fetch_add(1, Ordering::Relaxed);
        // 记最近请求的 model 与时刻：面板 badge 显示「本地请求 N 次 · 最近 X 秒前」。
        let req_model = json::parse(&String::from_utf8_lossy(&req.body)).ok()
            .and_then(|j| j.get("model").and_then(Json::as_str).map(str::to_string))
            .unwrap_or_else(|| self.cfg.model_id.clone());
        *self.last_request.lock().unwrap() = Some((Instant::now(), req_model));
        if let Err(e) = http::proxy_raw(client, req, "127.0.0.1", self.cfg.serve.port.get(), req.route(), ENGINE_TIMEOUT) {
            self.log(&format!("代理失败 {}: {e}", req.path));
            // 代理已经写过响应头时不能再写 502（会续在 SSE 流后面）；
            // 只有连接还没动过才回错误 JSON。这里 proxy_raw 失败前通常尚未写头。
            let _ = http::write_json(client, 502, &obj(vec![
                ("error", obj(vec![("message", s(e.to_string())), ("type", s("bridge_error"))])),
            ]));
        }
        Ok(())
    }

    /// 界面文件可能被配置在 rust-bridge/ 子目录（root=配置所在目录），
    fn serve_ui(&self, client: &mut TcpStream) -> Result<(), BridgeError> {
        let file = self.cfg.project_root.join("desktop").join("index.html");
        let text = std::fs::read_to_string(&file)
            .unwrap_or_else(|_| "<h1>界面文件缺失</h1>".into());
        http::write_text(client, 200, "text/html; charset=utf-8", &text).map_err(BridgeError::from)
    }

    fn serve_log(&self, client: &mut TcpStream) -> Result<(), BridgeError> {
        let file = self.cfg.root.join("logs").join("bridge-rs.log");
        let text = std::fs::read_to_string(&file).unwrap_or_default();
        let tail = text.lines().rev().take(120).collect::<Vec<_>>().into_iter().rev()
            .collect::<Vec<_>>().join("\n");
        http::write_json(client, 200, &obj(vec![("tail", s(tail))])).map_err(BridgeError::from)
    }
}

fn serve(listener: TcpListener, app: Arc<App>) {
    for stream in listener.incoming() {
        if let Ok(mut client) = stream {
            let app = Arc::clone(&app);
            thread::spawn(move || {
                match http::read_request(&mut client) {
                    Ok(req) => {
                        if let Err(e) = app.dispatch(&req, &mut client) {
                            app.log(&format!("请求 {} {} 失败: {e}", req.method, req.path));
                        }
                    }
                    Err(_) => {} // 客户端断开/空请求，静默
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
    logger.line(&format!("Rust 桥启动 profile={} 前门={} 控制面={}",
        cfg.profile, cfg.server_port, cfg.control_port));

    let app = Arc::new(App {
        cfg,
        engine_pid: Mutex::new(None),
        engine_child: Mutex::new(None),
        starting: AtomicBool::new(false),
        start_gen: AtomicU64::new(0),
        request_count: AtomicU64::new(0),
        started_at: Instant::now(),
        last_request: Mutex::new(None),
        cache: MetricsCache::new(),
        logger,
    });

    // 控制面端口与前门不同时才单起（验证用）。生产配置两者都设 8780。
    if app.cfg.control_port != app.cfg.server_port {
        let addr = format!("{}:{}", app.cfg.server_host, app.cfg.control_port);
        let listener = match TcpListener::bind(&addr) {
            Ok(l) => l,
            Err(e) => { eprintln!("控制面绑定失败 {addr}: {e}"); std::process::exit(1); }
        };
        let control_app = Arc::clone(&app);
        thread::spawn(move || serve(listener, control_app));
    }

    let addr = format!("{}:{}", app.cfg.server_host, app.cfg.server_port);
    let listener = match TcpListener::bind(&addr) {
        Ok(l) => l,
        Err(e) => { eprintln!("前门绑定失败 {addr}: {e}"); std::process::exit(1); }
    };
    serve(listener, app);
}
