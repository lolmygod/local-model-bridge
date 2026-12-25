//! local-model-bridge-panel — Rust/WebView2 desktop panel。
//! 无边框窗口 + 官方 Basalt 表盘 + 启停/绑定按钮；业务走 Rust 桥 /api/*。

#![windows_subsystem = "windows"]

use std::fs;
use std::io::{Read, Write};
use std::net::{TcpListener, TcpStream};
use std::os::windows::process::CommandExt;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tao::{
    dpi::LogicalSize,
    event::{Event, WindowEvent},
    event_loop::{ControlFlow, EventLoopBuilder, EventLoopProxy},
    window::{Icon, WindowBuilder},
};
use wry::{http::Request, WebContext, WebViewBuilder};
use windows::Win32::UI::WindowsAndMessaging::{
    GetWindowLongPtrW, SetWindowLongPtrW, SetWindowPos, GWL_EXSTYLE, GWL_STYLE,
    SWP_FRAMECHANGED, SWP_NOMOVE, SWP_NOSIZE, SWP_NOZORDER,
};

const CREATE_NO_WINDOW: u32 = 0x0800_0000;
const PANEL_CONTROL_PORT: u16 = 8798;
const SINGLE_INSTANCE_PORT: u16 = 8799;

fn panel_log(msg: &str) {
    let path = r"E:\local-model-bridge\logs\panel-rs.log";
    // 日志超过 2 MiB 简单轮转一次，防长期驻留无限增大
    if let Ok(meta) = fs::metadata(path) {
        if meta.len() > 2 * 1024 * 1024 {
            let _ = fs::rename(path, format!("{path}.1"));
        }
    }
    if let Ok(mut f) = fs::OpenOptions::new().create(true).append(true).open(path) {
        let secs = SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0);
        let _ = writeln!(f, "{secs} {msg}");
    }
}

/// 清无边框窗口白边（tao set_decorations(false) 时机不可靠，用 Win32 + DWM 同步做）。
fn strip_window_border(hwnd: isize) {
    use windows::Win32::Foundation::HWND;
    const WS_BORDER: i32 = 0x0080_0000;
    const WS_CAPTION: i32 = 0x00C0_0000;
    const WS_THICKFRAME: i32 = 0x0004_0000;
    const WS_EX_WINDOWEDGE: i32 = 0x0000_0100;
    const DWMWA_BORDER_COLOR: u32 = 34;
    const DWMWA_WINDOW_CORNER_PREFERENCE: u32 = 33;
    const DWMWCP_DONOTROUND: u32 = 1;
    const DWMWA_USE_IMMERSIVE_DARK_MODE: u32 = 20;
    unsafe {
        let h = HWND(hwnd as *mut core::ffi::c_void);
        let style = GetWindowLongPtrW(h, GWL_STYLE);
        let cleared = style & !(WS_BORDER | WS_CAPTION | WS_THICKFRAME) as isize;
        SetWindowLongPtrW(h, GWL_STYLE, cleared);
        let ex = GetWindowLongPtrW(h, GWL_EXSTYLE);
        SetWindowLongPtrW(h, GWL_EXSTYLE, ex & !(WS_EX_WINDOWEDGE as isize));
        let _ = SetWindowPos(h, None, 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE | SWP_NOZORDER | SWP_FRAMECHANGED);
        let dark: u32 = 1;
        let border_color: u32 = 0x110d0b;
        let corner: u32 = DWMWCP_DONOTROUND;
        use windows::Win32::Graphics::Dwm as DwmApi;
        let _ = DwmApi::DwmSetWindowAttribute(h, DwmApi::DWMWINDOWATTRIBUTE(DWMWA_USE_IMMERSIVE_DARK_MODE as i32), &dark as *const u32 as *const core::ffi::c_void, 4);
        let _ = DwmApi::DwmSetWindowAttribute(h, DwmApi::DWMWINDOWATTRIBUTE(DWMWA_BORDER_COLOR as i32), &border_color as *const u32 as *const core::ffi::c_void, 4);
        let _ = DwmApi::DwmSetWindowAttribute(h, DwmApi::DWMWINDOWATTRIBUTE(DWMWA_WINDOW_CORNER_PREFERENCE as i32), &corner as *const u32 as *const core::ffi::c_void, 4);
    }
}

/// 构建脚本从 E:\local-model-bridge\desktop\index.html 复制到 OUT_DIR 的唯一 HTML。
const PANEL_HTML: &str = include_str!(concat!(env!("OUT_DIR"), "/panel.html"));
const ICON_RGBA: &[u8] = include_bytes!("icon.rgba");

fn project_root() -> PathBuf {
    if let Ok(p) = std::env::var("LMB_PROJECT_ROOT") {
        let pb = PathBuf::from(p);
        if pb.join("rust-bridge").is_dir() { return pb; }
    }
    PathBuf::from(r"E:\local-model-bridge")
}

/// 面板与自动拉桥共用同一份生产配置 prod.config.json（不再读 bridge.config.json 却拿 prod 拉桥）。
fn prod_config_path(root: &Path) -> PathBuf {
    root.join("rust-bridge").join("prod.config.json")
}

/// 在 JSON 文本中从某个对象起始位置找指定 key 的值位置（跳过嵌套对象/数组与字符串转义，不用脆弱的 find 字符串）。
fn find_json_key_value(text: &str, key: &str, object_pos: usize) -> Option<usize> {
    let bytes = text.as_bytes();
    if bytes.get(object_pos) != Some(&b'{') { return None; }
    let mut i = object_pos + 1;
    let mut depth = 1usize;
    while i < bytes.len() && depth > 0 {
        match bytes[i] {
            b'"' => {
                let start = i + 1;
                i += 1;
                while i < bytes.len() && bytes[i] != b'"' {
                    if bytes[i] == b'\\' { i += 1; }
                    i += 1;
                }
                let key_str = &text[start..i];
                i += 1;
                if depth == 1 && key_str == key {
                    while i < bytes.len() && (bytes[i] as char).is_whitespace() { i += 1; }
                    if bytes.get(i) == Some(&b':') {
                        i += 1;
                        while i < bytes.len() && (bytes[i] as char).is_whitespace() { i += 1; }
                        return Some(i);
                    }
                }
            }
            b'{' | b'[' => { depth += 1; i += 1; }
            b'}' | b']' => { depth = depth.saturating_sub(1); i += 1; }
            _ => { i += 1; }
        }
    }
    None
}

fn control_port(root: &Path) -> u16 {
    const DEFAULT: u16 = 8780;
    let text = match fs::read_to_string(prod_config_path(root)) { Ok(t) => t, Err(_) => return DEFAULT };
    let Some(server_val) = find_json_key_value(&text, "server", text.find('{').unwrap_or(0)) else { return DEFAULT };
    let mut pos = server_val;
    while pos < text.len() && (text.as_bytes()[pos] as char).is_whitespace() { pos += 1; }
    if text.as_bytes().get(pos) != Some(&b'{') { return DEFAULT; }
    let Some(port_pos) = find_json_key_value(&text, "port", pos) else { return DEFAULT };
    let digits: String = text[port_pos..].trim_start().chars().take_while(|c| c.is_ascii_digit()).collect();
    digits.parse::<u16>().ok().filter(|p| *p != 0).unwrap_or(DEFAULT)
}

/// 判据取在下游：光 TCP 握手通不算桥活着（端口可能被无关进程占用或进程卡死在 backlog），
/// 必须真实发出 HTTP GET /health 并收到 200 状态行才算桥健康。
fn bridge_alive(port: u16) -> bool {
    let addr = match format!("127.0.0.1:{port}").parse() { Ok(a) => a, Err(_) => return false };
    let Ok(mut s) = TcpStream::connect_timeout(&addr, Duration::from_millis(400)) else { return false };
    s.set_read_timeout(Some(Duration::from_millis(1500))).ok();
    s.set_write_timeout(Some(Duration::from_millis(400))).ok();
    if s.write_all(b"GET /health HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n").is_err() { return false; }
    let mut head = Vec::with_capacity(64);
    let mut one = [0u8; 1];
    while head.len() < 16 {
        match s.read(&mut one) { Ok(1) => head.push(one[0]), _ => break }
    }
    head.starts_with(b"HTTP/1.1 200") || head.starts_with(b"HTTP/1.0 200")
}

/// 桥不在时自动拉起 Rust 桥（串行化互斥锁防并发重入）。
/// 注意：只拉桥进程，绝不主动拉起模型引擎——模型加载与释放始终由用户点击决定。
/// CreateProcess 环境块不做 %PATH% 展开，必须拼当前进程真实 PATH。
fn ensure_bridge(root: &Path, port: u16) {
    static ENSURE_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());
    let _guard = ENSURE_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    if bridge_alive(port) { return; }
    let exe = root.join("rust-bridge").join("target").join("release").join("local-model-bridge-rs.exe");
    let cfg = prod_config_path(root);
    if !exe.is_file() || !cfg.is_file() {
        panel_log("自动拉桥跳过：桥 exe 或 prod.config.json 不存在");
        return;
    }
    let cuda = r"E:\local-models\_toolchain\cuda\13.3\bin\x64";
    let sys = r"C:\Windows\system32;C:\Windows";
    let cur_path = std::env::var("PATH").unwrap_or_default();
    let path = format!("{cuda};{sys};{cur_path}");
    // 桥 stderr/stdout 落盘到桥目录 logs/bridge-stderr.log：GUI 拉起的子进程一旦 bind 失败或 panic，
    // 错误有据可查（旧版默认继承 GUI 无效控制台句柄，退出原因完全丢失）。
    let bridge_log_dir = root.join("rust-bridge").join("logs");
    let _ = fs::create_dir_all(&bridge_log_dir);
    let stderr_file = fs::OpenOptions::new().create(true).append(true).open(bridge_log_dir.join("bridge-stderr.log")).ok();
    let mut cmd = std::process::Command::new(&exe);
    cmd.arg(&cfg)
        .current_dir(root.join("rust-bridge"))
        .env("PATH", path)
        .env("PYTHONPATH", "")
        .stdin(std::process::Stdio::null())
        .stdout(match &stderr_file { Some(f) => f.try_clone().map(std::process::Stdio::from).unwrap_or_else(|_| std::process::Stdio::null()), None => std::process::Stdio::null() })
        .stderr(match &stderr_file { Some(f) => f.try_clone().map(std::process::Stdio::from).unwrap_or_else(|_| std::process::Stdio::null()), None => std::process::Stdio::null() })
        .creation_flags(CREATE_NO_WINDOW);
    match cmd.spawn() {
        Ok(child) => {
            let pid = child.id();
            drop(child); // 不持有 Child 句柄（桥生命周期独立于面板）；不阻塞主线程
            panel_log(&format!("已拉起桥进程 pid={pid}"));
        }
        Err(e) => {
            panel_log(&format!("自动拉桥 spawn 失败: {e}"));
            return;
        }
    }
    // 在后台调用线程内最多等 3s 端口就绪（主线程从不调这里，不会被卡住）
    for _ in 0..30 {
        if bridge_alive(port) { break; }
        std::thread::sleep(Duration::from_millis(100));
    }
}

/// 面板驻留期间的桥看门狗：桥被外部回收/崩溃退出后自动拉起桥（不碰模型）。
/// 判据：连续 2 拍（每拍间隔 3s）TCP 探测失败才认定桥不在，避免瞬时抖动误拉。
/// 限频：60 秒窗口内最多自动拉起 4 次，防配置损坏导致无限重启风暴。
/// 限频窗口纯函数：60s 内最多允许 4 次重启；通过时把当前时间压入窗口队列。
fn allow_restart(times: &mut std::collections::VecDeque<std::time::Instant>, now: std::time::Instant) -> bool {
    while times.front().map(|t| now.duration_since(*t) > Duration::from_secs(60)).unwrap_or(false) {
        times.pop_front();
    }
    if times.len() >= 4 { return false; }
    times.push_back(now);
    true
}

fn spawn_bridge_supervisor(root: PathBuf, port: u16) {
    std::thread::spawn(move || {
        let watchdog_on = std::env::var("LMB_PANEL_WATCHDOG").map(|v| v != "0").unwrap_or(true);
        // 启动首轮立即确保桥在（与旧 ensure_bridge 语义一致，但放后台线程跑）
        ensure_bridge(&root, port);
        if !watchdog_on { return; }

        let mut misses = 0u32;
        let mut restart_times: std::collections::VecDeque<std::time::Instant> = std::collections::VecDeque::new();
        loop {
            std::thread::sleep(Duration::from_secs(3));
            if bridge_alive(port) { misses = 0; continue; }
            misses += 1;
            if misses < 2 { continue; }
            misses = 0;
            let now = std::time::Instant::now();
            while restart_times.front().map(|t| now.duration_since(*t) > Duration::from_secs(60)).unwrap_or(false) {
                restart_times.pop_front();
            }
            if !allow_restart(&mut restart_times, now) {
                panel_log("看门狗限频：60 秒内自动拉桥已达 4 次，本窗口期内暂停重试");
                continue;
            }
            panel_log("看门狗检测到桥不可达（连续 2 拍），自动拉起桥进程");
            ensure_bridge(&root, port);
        }
    });
}

fn acquire_single_instance() -> Option<TcpListener> {
    TcpListener::bind(("127.0.0.1", SINGLE_INSTANCE_PORT)).ok()
}

/// 生成面板会话随机 token：用于 8798 控制端点路径，防任意网页 <img>/fetch 触发关闭。
fn make_token() -> String {
    static COUNTER: AtomicU64 = AtomicU64::new(1);
    let t = SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_nanos() as u64).unwrap_or(0);
    let pid = std::process::id() as u64;
    let addr = (&t as *const u64 as usize) as u64;
    let c = COUNTER.fetch_add(1, Ordering::Relaxed);
    let mut s1 = String::new();
    for salt in [0x9E3779B97F4A7C15u64, 0xBF58476D1CE4E5B9u64] {
        use std::hash::{Hash, Hasher};
        let mut h = std::collections::hash_map::DefaultHasher::new();
        (t ^ salt).hash(&mut h);
        pid.hash(&mut h);
        addr.hash(&mut h);
        c.hash(&mut h);
        s1.push_str(&format!("{:016x}", h.finish()));
    }
    s1
}

fn token_file(root: &Path) -> PathBuf {
    root.join("state").join("webview2-panel").join("panel-token.txt")
}

fn write_token_file(root: &Path, token: &str) {
    let p = token_file(root);
    let _ = fs::create_dir_all(p.parent().unwrap_or(root));
    let _ = fs::write(p, token);
}

fn post_local_control(path: &str, timeout: Duration) -> bool {
    post_control_on(PANEL_CONTROL_PORT, path, timeout)
}

fn post_control_on(port: u16, path: &str, timeout: Duration) -> bool {
    let addr = format!("127.0.0.1:{port}");
    let Ok(mut s) = TcpStream::connect_timeout(&addr.parse().unwrap(), timeout) else { return false };
    s.set_read_timeout(Some(timeout)).ok();
    s.set_write_timeout(Some(timeout)).ok();
    let req = format!(
        "POST {path} HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
    );
    if s.write_all(req.as_bytes()).is_err() { return false; }
    let mut buf = [0u8; 128];
    matches!(s.read(&mut buf), Ok(n) if n >= 12 && &buf[..12] == b"HTTP/1.1 200")
}

#[derive(Debug)]
enum UserEvent {
    Minimize,
    Close,
    OpenPath(String),
    StripBorder,
    Show,
    Activate,
}

fn handle_control_stream(mut stream: TcpStream, token: &str, proxy: &EventLoopProxy<UserEvent>) {
    stream.set_read_timeout(Some(Duration::from_millis(1500))).ok();
    stream.set_write_timeout(Some(Duration::from_millis(1500))).ok();

    let mut buf = Vec::with_capacity(512);
    loop {
        if buf.len() > 8192 { break; }
        let mut chunk = [0u8; 1024];
        match stream.read(&mut chunk) {
            Ok(0) | Err(_) => break,
            Ok(n) => {
                buf.extend_from_slice(&chunk[..n]);
                if buf.windows(4).any(|w| w == b"\r\n\r\n") || buf.windows(2).any(|w| w == b"\n\n") { break; }
            }
        }
    }
    if buf.is_empty() { return; }
    let text = String::from_utf8_lossy(&buf);
    let first = text.split('\n').next().unwrap_or("").trim_end_matches('\r');
    let mut parts = first.split_whitespace();
    let method = parts.next().unwrap_or("");
    let path = parts.next().unwrap_or("");

    // 精确匹配 method=POST + token 前缀路径；绝不模糊 contains
    let p_close = format!("/{token}/close");
    let p_show = format!("/{token}/show");
    let p_min = format!("/{token}/minimize");
    let p_act = format!("/{token}/activate");

    if method != "POST" || ![&p_close, &p_show, &p_min, &p_act].iter().any(|p| p.as_str() == path) {
        let _ = stream.write_all(b"HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
        let _ = stream.flush();
        return;
    }

    let _ = stream.write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok");
    let _ = stream.flush();
    drop(stream);

    let _ = proxy.send_event(match path {
        p if p == p_close => UserEvent::Close,
        p if p == p_show => UserEvent::Show,
        p if p == p_min => UserEvent::Minimize,
        _ => UserEvent::Activate,
    });
}

fn spawn_control_endpoint(token: String, proxy: EventLoopProxy<UserEvent>) {
    let listener = match TcpListener::bind(("127.0.0.1", PANEL_CONTROL_PORT)) {
        Ok(l) => l,
        Err(e) => {
            panel_log(&format!("8798 控制端点绑定失败（窗口 X 按钮将依赖 IPC 兜底）: {e}"));
            return;
        }
    };
    use std::sync::{Arc, atomic::{AtomicUsize, Ordering}};
    let active = Arc::new(AtomicUsize::new(0));
    std::thread::spawn(move || {
        for stream in listener.incoming() {
            let Ok(s) = stream else { continue };
            // 每个连接独立处理线程：半开慢连接只占自己的线程，绝不拖慢随后的关闭/最小化点击。
            if active.load(Ordering::Relaxed) >= 16 { drop(s); continue; }
            active.fetch_add(1, Ordering::Relaxed);
            let active_c = Arc::clone(&active);
            let token_c = token.clone();
            let proxy_c = proxy.clone();
            std::thread::spawn(move || {
                handle_control_stream(s, &token_c, &proxy_c);
                active_c.fetch_sub(1, Ordering::Relaxed);
            });
        }
    });
}

fn main() {
    let root = project_root();
    let _lock = match acquire_single_instance() {
        Some(l) => l,
        None => {
            // 已有实例：读取其会话 token 调 /activate 把窗口恢复并置前，而不是静默退出让用户以为没点上。
            if let Ok(token) = fs::read_to_string(token_file(&root)) {
                let token = token.trim();
                if !token.is_empty() { let _ = post_local_control(&format!("/{token}/activate"), Duration::from_millis(800)); }
            }
            return;
        }
    };

    let port = control_port(&root);

    let data_dir = root.join("state").join("webview2-panel");
    let _ = fs::create_dir_all(&data_dir);
    let mut web_context = WebContext::new(Some(data_dir));

    let panel_dir = root.join("state").join("webview2-panel");
    let panel_path = panel_dir.join("index.html");
    if let Err(e) = fs::write(&panel_path, PANEL_HTML) {
        panel_log(&format!("写出面板 index.html 失败: {e}"));
    }
    let panel_url = format!("file:///{}", panel_path.to_string_lossy().replace('\\', "/"));

    let token = make_token();
    write_token_file(&root, &token);

    let event_loop = EventLoopBuilder::<UserEvent>::with_user_event().build();
    let proxy = event_loop.create_proxy();

    let icon = Icon::from_rgba(ICON_RGBA.to_vec(), 64, 64).ok();

    // 立即显示窗口（WebView 背景已设为 #0b0d11 不会白闪）：拉桥放到后台看门狗线程执行，
    // 消除旧版「同步 ensure_bridge 最多 3s + 固定 3s 后才 Show」最坏 6 秒无窗口假死感。
    let window = WindowBuilder::new()
        .with_title("本地模型 · Basalt 控制台")
        .with_decorations(false)
        .with_resizable(false)
        .with_visible(true)
        .with_inner_size(LogicalSize::new(1280.0, 820.0))
        .build(&event_loop)
        .expect("创建窗口失败");

    if let Some(icon) = icon { window.set_window_icon(Some(icon)); }
    {
        use tao::platform::windows::WindowExtWindows;
        window.set_undecorated_shadow(false);
    }
    if let Some(monitor) = window.current_monitor() {
        let pos = monitor.position();
        let size = window.outer_size();
        window.set_outer_position(tao::dpi::PhysicalPosition::new(
            pos.x + (monitor.size().width as i32 - size.width as i32) / 2,
            pos.y + (monitor.size().height as i32 - size.height as i32) / 2,
        ));
    }

    // 注入 JS：window.ipc 在 file:// 下不可靠，业务控制走 token 化 HTTP 8798；保留 ipcFallback 兜底。
    let init_script = format!(
        r#"
(() => {{
  const PORT = {port};
  const BASE = 'http://127.0.0.1:{cport}/{token}';
  window.bridge = {{
    nativeHttpPanel: true,
    panelControlBase: BASE,
    controlPort: () => Promise.resolve(PORT),
  }};
}})();
"#,
        port = port, cport = PANEL_CONTROL_PORT, token = token,
    );

    let handler = move |req: Request<String>| {
        let body = req.body();
        match body.as_str() {
            "minimize" => { let _ = proxy.send_event(UserEvent::Minimize); }
            "close" => { let _ = proxy.send_event(UserEvent::Close); }
            "show" => { let _ = proxy.send_event(UserEvent::Show); }
            _ => {
                if let Some(target) = body.strip_prefix("open:") {
                    let _ = proxy.send_event(UserEvent::OpenPath(target.to_string()));
                }
            }
        }
    };

    let builder = WebViewBuilder::new_with_web_context(&mut web_context)
        .with_url(panel_url)
        .with_initialization_script(init_script)
        .with_ipc_handler(handler)
        .with_background_color((11, 13, 17, 255))
        .with_accept_first_mouse(true);

    let webview = builder.build(&window).expect("创建 WebView 失败");
    let mut webview = Some(webview);
    let border_proxy = event_loop.create_proxy();

    {
        use tao::platform::windows::WindowExtWindows;
        let hwnd_raw = window.hwnd() as isize;

        strip_window_border(hwnd_raw);
        // 控制端点与后台拉桥都在建窗后立即启动：二次双击 /activate 随时可用，桥稍后自动就绪
        spawn_control_endpoint(token.clone(), border_proxy.clone());
        spawn_bridge_supervisor(root.clone(), port);

        // 兜底：窗口句柄消失 300ms 后进程若仍未退出，防 WebView2 关闭卡住留下幽灵进程
        std::thread::spawn(move || {
            use windows::Win32::Foundation::HANDLE;
            use windows::Win32::System::Threading::TerminateProcess;
            use windows::Win32::UI::WindowsAndMessaging::IsWindow;
            let h = windows::Win32::Foundation::HWND(hwnd_raw as *mut core::ffi::c_void);
            let mut gone_since: Option<std::time::Instant> = None;
            loop {
                std::thread::sleep(Duration::from_millis(150));
                let alive = unsafe { IsWindow(Some(h)).as_bool() };
                if !alive {
                    let since = *gone_since.get_or_insert_with(std::time::Instant::now);
                    if since.elapsed() >= Duration::from_millis(300) {
                        unsafe { let _ = TerminateProcess(HANDLE(-1isize as *mut core::ffi::c_void), 0); }
                        break;
                    }
                } else { gone_since = None; }
            }
        });
    }

    event_loop.run(move |event, _, control_flow| {
        *control_flow = ControlFlow::Wait;
        match event {
            Event::NewEvents(tao::event::StartCause::Init) => {
                use tao::platform::windows::WindowExtWindows;
                strip_window_border(window.hwnd() as isize);
                let _ = border_proxy.send_event(UserEvent::StripBorder);
            }
            Event::UserEvent(UserEvent::StripBorder) => {
                use tao::platform::windows::WindowExtWindows;
                strip_window_border(window.hwnd() as isize);
            }
            Event::UserEvent(UserEvent::Show) => {
                window.set_visible(true);
            }
            Event::UserEvent(UserEvent::Activate) => {
                window.set_minimized(false);
                window.set_visible(true);
                window.set_focus();
            }
            Event::WindowEvent { event: WindowEvent::CloseRequested, .. }
            | Event::UserEvent(UserEvent::Close) => {
                window.set_visible(false);
                let _ = webview.take();
                *control_flow = ControlFlow::Exit;
            }
            Event::UserEvent(UserEvent::Minimize) => {
                window.set_minimized(true);
            }
            Event::UserEvent(UserEvent::OpenPath(target)) => {
                // explorer.exe 不经 cmd 解析，避免 & / | 命令拼接风险，也不弹黑框
                let mut cmd = std::process::Command::new("explorer.exe");
                cmd.arg(&target).creation_flags(CREATE_NO_WINDOW);
                let _ = cmd.spawn();
            }
            _ => {}
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn server_port_parsed_from_object_not_lookalike() {
        let t = r#"{
          "model": {"note": "\"server\"", "port": 8095},
          "other": {"server": {"port": 1111}},
          "server": {"host": "127.0.0.1", "port": 8785}
        }"#;
        let server_val = find_json_key_value(t, "server", t.find('{').unwrap()).unwrap();
        let obj_pos = server_val + t[server_val..].find('{').unwrap();
        let port_pos = find_json_key_value(t, "port", obj_pos).unwrap();
        assert_eq!(&t[port_pos..port_pos + 4], "8785");
    }

    #[test]
    fn restart_rate_limit_allows_4_per_60s_window() {
        use std::collections::VecDeque;
        let t0 = std::time::Instant::now();
        let mut q = VecDeque::new();
        for i in 0..4 {
            assert!(allow_restart(&mut q, t0 + Duration::from_secs(i * 5)));
        }
        assert!(!allow_restart(&mut q, t0 + Duration::from_secs(59)));
        // 61s 后最早的记录滑出窗口，恢复允许
        assert!(allow_restart(&mut q, t0 + Duration::from_secs(61)));
    }

    #[test]
    fn post_control_requires_http_200_not_just_any_bytes() {
        let l = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = l.local_addr().unwrap().port();
        let h = std::thread::spawn(move || {
            if let Ok((mut s, _)) = l.accept() {
                let mut b = [0u8; 256];
                let _ = s.read(&mut b);
                let _ = s.write_all(b"HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\n\r\n");
            }
        });
        assert!(!post_control_on(port, "/x/activate", Duration::from_millis(500)));
        h.join().unwrap();

        let l2 = TcpListener::bind("127.0.0.1:0").unwrap();
        let port2 = l2.local_addr().unwrap().port();
        let h2 = std::thread::spawn(move || {
            if let Ok((mut s, _)) = l2.accept() {
                let mut b = [0u8; 256];
                let _ = s.read(&mut b);
                let _ = s.write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nok");
            }
        });
        assert!(post_control_on(port2, "/x/activate", Duration::from_millis(500)));
        h2.join().unwrap();
    }
}
