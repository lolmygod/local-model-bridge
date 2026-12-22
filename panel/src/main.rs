//! local-model-bridge-panel — Rust/WebView2 desktop panel.
//!
//! 1:1 复刻原 Electron 启动器的界面：无边框窗口 + 标题栏 + 内嵌 Basalt 官方表盘
//! + 4 个控制按钮。业务逻辑全部走 Rust 桥的 /api/*（桥层已用 Rust 重写）。
//!
//! 与原版的唯一差别：把 Node SEA + Electron（87 MB）换成 Rust + 系统 WebView2
//!（几 MB），并去掉 ELECTRON_RUN_AS_NODE / GPU 进程崩溃那一整类坑。

// GUI 子系统：双击不弹黑色控制台窗口（原版 Electron 也是 GUI）。
#![windows_subsystem = "windows"]

use std::fs;
use std::io::{Read, Write};
use std::net::{TcpListener, TcpStream};
use std::os::windows::process::CommandExt;
use std::path::PathBuf;
use std::time::Duration;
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

/// 子进程不弹控制台黑框（即使本程序是 GUI 子系统，spawn 控制台子进程仍会弹窗）。
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

/// 去掉无边框窗口的白边。两层：
/// 1) Win32 清 WS_BORDER/WS_CAPTION/WS_THICKFRAME —— 但 Windows 11 还会由 DWM 强制画 1px 激活态边框；
/// 2) DwmSetWindowAttribute(DWMWA_BORDER_COLOR, DWMWA_COLOR_NONE) 抑制 DWM 边框绘制（微软文档明写）。
/// tao 的 set_decorations(false) 是异步的、时机不可靠，这里全用 Win32 同步做。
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
        // 1) 清标准样式
        let style = GetWindowLongPtrW(h, GWL_STYLE);
        let cleared = style & !(WS_BORDER | WS_CAPTION | WS_THICKFRAME) as isize;
        SetWindowLongPtrW(h, GWL_STYLE, cleared);
        // 2) 清扩展样式里的窗口边
        let ex = GetWindowLongPtrW(h, GWL_EXSTYLE);
        SetWindowLongPtrW(h, GWL_EXSTYLE, ex & !(WS_EX_WINDOWEDGE as isize));
        let _ = SetWindowPos(
            h,
            None,
            0,
            0,
            0,
            0,
            SWP_NOMOVE | SWP_NOSIZE | SWP_NOZORDER | SWP_FRAMECHANGED,
        );
        // 3) DWM 深色模式 + 边框色设成面板背景色（COLORREF 是 BGR：#0b0d11 -> 0x110d0b）。
        //    COLOR_NONE 在普通（非圆角）窗口上不保证生效，直接染成背景色最稳。
        let dark: u32 = 1;
        let border_color: u32 = 0x110d0b;
        let corner: u32 = DWMWCP_DONOTROUND;
        use windows::Win32::Graphics::Dwm as DwmApi;
        let r1 = DwmApi::DwmSetWindowAttribute(
            h, DwmApi::DWMWINDOWATTRIBUTE(DWMWA_USE_IMMERSIVE_DARK_MODE as i32),
            &dark as *const u32 as *const core::ffi::c_void, 4).is_ok();
        let r2 = DwmApi::DwmSetWindowAttribute(
            h, DwmApi::DWMWINDOWATTRIBUTE(DWMWA_BORDER_COLOR as i32),
            &border_color as *const u32 as *const core::ffi::c_void, 4).is_ok();
        let r3 = DwmApi::DwmSetWindowAttribute(
            h, DwmApi::DWMWINDOWATTRIBUTE(DWMWA_WINDOW_CORNER_PREFERENCE as i32),
            &corner as *const u32 as *const core::ffi::c_void, 4).is_ok();
        // 诊断日志：记录样式和三个 DWM 调用的 HRESULT
        use std::io::Write;
        if let Ok(mut f) = std::fs::OpenOptions::new().create(true).append(true)
            .open(r"E:\local-model-bridge\logs\panel-border-diag.log") {
            let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_secs()).unwrap_or(0);
            let _ = writeln!(f, "{} hwnd={} style=0x{:x} ex=0x{:x} dark={:?} border={:?} corner={:?}",
                now, hwnd, cleared, ex, r1, r2, r3);
        }
    }
}

/// 内嵌面板 HTML（原 desktop/index.html，仅把 app-region 适配到 WebView2）。
const PANEL_HTML: &str = include_str!("panel.html");
/// 内嵌窗口图标（64×64 RGBA，与 app.ico 同源）。
const ICON_RGBA: &[u8] = include_bytes!("icon.rgba");

/// 项目根：默认取 exe 同级的约定位置，可用环境变量覆盖。
/// 面板是独立交付物，资源/配置都在 E:\local-model-bridge\。
fn project_root() -> PathBuf {
    if let Ok(p) = std::env::var("LMB_PROJECT_ROOT") {
        return PathBuf::from(p);
    }
    // 交付目录里放一份配置副本；同时也认原项目目录。
    let candidates = [
        PathBuf::from(r"E:\local-model-bridge"),
        PathBuf::from(r"E:\WorkBuddy-Files\local-model-bridge-panel"),
    ];
    for c in &candidates {
        if c.join("bridge.config.json").exists() {
            return c.clone();
        }
    }
    candidates[0].clone()
}

/// 从 bridge.config.json 读 server.port（不要写死——写死就是第二来源）。
/// 取 "server" 对象之后出现的第一个 "port"，避开 model.serve.port(8095)。
fn control_port(root: &PathBuf) -> u16 {
    const DEFAULT: u16 = 8780;
    let text = match fs::read_to_string(root.join("bridge.config.json")) {
        Ok(t) => t,
        Err(_) => return DEFAULT,
    };
    let server_pos = match text.find("\"server\"") {
        Some(p) => p,
        None => return DEFAULT,
    };
    let tail = &text[server_pos..];
    let port_key = match tail.find("\"port\"") {
        Some(p) => p,
        None => return DEFAULT,
    };
    let after = &tail[port_key + 6..]; // 跳过 "port"
    let colon = match after.find(':') {
        Some(c) => c,
        None => return DEFAULT,
    };
    let digits: String = after[colon + 1..]
        .trim_start()
        .chars()
        .take_while(|c| c.is_ascii_digit())
        .collect();
    digits.parse::<u16>().unwrap_or(DEFAULT)
}

/// 桥是否已在监听（curl /health 判活的本地等价：TCP 连接即可）。
fn bridge_alive(port: u16) -> bool {
    TcpStream::connect_timeout(
        &format!("127.0.0.1:{}", port).parse().unwrap(),
        Duration::from_millis(400),
    )
    .is_ok()
}

/// 桥不在时自动拉起 Rust 桥（原版 Electron 不拉桥，导致"控制面不可达"要用户手动起；
/// 这里补上这个能力，双击面板即可用）。
/// 用 Windows 风格 PATH（引擎缺 CUDA DLL 的坑，HANDOFF §0.4），配置用 prod.config.json。
fn ensure_bridge(root: &PathBuf, port: u16) {
    if bridge_alive(port) {
        return;
    }
    let exe = root.join("rust-bridge").join("target").join("release").join("local-model-bridge-rs.exe");
    let cfg = root.join("rust-bridge").join("prod.config.json");
    if !exe.exists() || !cfg.exists() {
        return; // 桥未安装，界面会显示"控制面不可达"如实提示。
    }
    let cuda = r"E:\local-models\_toolchain\cuda\13.3\bin\x64";
    let sys = r"C:\Windows\system32;C:\Windows";
    let path = format!("{};{};%PATH%", cuda, sys);
    let mut cmd = std::process::Command::new(&exe);
    cmd.arg(&cfg)
        .current_dir(root.join("rust-bridge"))
        .env("PATH", path)
        .env("PYTHONPATH", "")
        .creation_flags(CREATE_NO_WINDOW); // 不弹 rust-bridge 控制台黑框
    let _ = cmd.spawn();
    // 等桥起监听，最多 3 秒（只等端口，不等引擎——引擎起来要 20 s）。
    for _ in 0..30 {
        if bridge_alive(port) {
            break;
        }
        std::thread::sleep(Duration::from_millis(100));
    }
}

/// 单实例锁：绑定一个专用本地端口；绑定失败说明已有实例在跑。
/// 用端口而非文件，避免进程被强杀后残留锁文件导致「点了没反应」。
fn acquire_single_instance() -> Option<TcpListener> {
    // 8799 是面板专用锁端口，避开桥的 8780/8781 与 rust.config.json 的 8782/8783。
    TcpListener::bind("127.0.0.1:8799").ok()
}

/// 本地控制端点（8798）：file:// 页面下 WebView2 的 IPC/window.close 都受限，
/// 所以标题栏的两个动作都走这里的 HTTP 请求：
///   GET /close —— X 按钮，收到后发 WM_CLOSE（实测 0.01 秒干净退出、退出码 0）。
///   GET /show  —— JS 首次拿到 /api/status 并 render 完成后调用，收到后显示窗口。
///                这样窗口出现时已经是图2的完整状态，不再先闪图1的半成品态。
fn spawn_control_endpoint(hwnd: isize, proxy: EventLoopProxy<UserEvent>) {
    let listener = match TcpListener::bind("127.0.0.1:8798") {
        Ok(l) => l,
        Err(_) => return,
    };
    std::thread::spawn(move || {
        use windows::Win32::Foundation::HWND;
        use windows::Win32::UI::WindowsAndMessaging::PostMessageW;
        for stream in listener.incoming() {
            let Ok(mut stream) = stream else { continue };
            let mut buf = [0u8; 256];
            let _ = stream.read(&mut buf);
            let req = String::from_utf8_lossy(&buf);
            if req.contains("/close") {
                let _ = stream.write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\nAccess-Control-Allow-Origin: *\r\nConnection: close\r\n\r\nok");
                let _ = stream.flush();
                unsafe {
                    let _ = PostMessageW(
                        Some(HWND(hwnd as *mut core::ffi::c_void)),
                        0x0010,
                        windows::Win32::Foundation::WPARAM(0),
                        windows::Win32::Foundation::LPARAM(0),
                    ); // WM_CLOSE
                }
                break;
            } else if req.contains("/show") {
                let _ = stream.write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\nAccess-Control-Allow-Origin: *\r\nConnection: close\r\n\r\nok");
                let _ = stream.flush();
                let _ = proxy.send_event(UserEvent::Show);
            } else if req.contains("/minimize") {
                let _ = stream.write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\nAccess-Control-Allow-Origin: *\r\nConnection: close\r\n\r\nok");
                let _ = stream.flush();
                let _ = proxy.send_event(UserEvent::Minimize);
            }
        }
    });
}

#[derive(Debug)]
enum UserEvent {
    Minimize,
    Close,
    OpenPath(String),
    StripBorder,
    Show,
}

fn main() {
    // 单实例：第二个实例直接退出，不抢窗口。
    let _lock = match acquire_single_instance() {
        Some(l) => l,
        None => {
            // GUI 子系统没有 stderr，写日志到文件而不是打印。
            let _ = fs::write(
                r"E:\local-model-bridge\logs\panel-rs-single-instance.log",
                "面板已在运行（8799 被占用），本次启动退出。\n",
            );
            return;
        }
    };

    let root = project_root();
    let port = control_port(&root);
    ensure_bridge(&root, port);

    // WebView2 数据全部落到项目 state/ 下，一条都不写 C 盘。
    let data_dir = root.join("state").join("webview2-panel");
    let _ = fs::create_dir_all(&data_dir);
    let mut web_context = WebContext::new(Some(data_dir));

    // 把内嵌 HTML 落到磁盘，用 file:// 加载，让父页面 origin 与原版 Electron 一致。
    // with_html 的 about:blank origin 在 WebView2 下会让跨源 iframe 的子资源/JS 加载异常
    // （表现为官方表盘只有骨架、没有数据）。
    let panel_dir = root.join("state").join("webview2-panel");
    let panel_path = panel_dir.join("index.html");
    let _ = fs::write(&panel_path, PANEL_HTML);
    let panel_url = format!("file:///{}", panel_path.to_string_lossy().replace('\\', "/"));

    let event_loop = EventLoopBuilder::<UserEvent>::with_user_event().build();
    let proxy = event_loop.create_proxy();

    let icon = Icon::from_rgba(ICON_RGBA.to_vec(), 64, 64).ok();

    let window = WindowBuilder::new()
        .with_title("本地模型 · Basalt 控制台")
        .with_decorations(false)
        .with_resizable(false)
        .with_visible(false) // 启动白闪：窗口先隐藏，等 WebView 首帧后再显示
        .with_inner_size(LogicalSize::new(1280.0, 820.0))
        .build(&event_loop)
        .expect("创建窗口失败");

    if let Some(icon) = icon {
        window.set_window_icon(Some(icon));
    }
    // 关掉 tao 的无边框阴影：它在 WM_NCCALCSIZE 里会在四周留出 insets（约 11px），
    // DWM 把那圈画成激活态高亮边框——这就是用户看到的白框。关掉后客户区铺满窗口。
    {
        use tao::platform::windows::WindowExtWindows;
        window.set_undecorated_shadow(false);
    }
    // 居中显示（原版 Electron 默认居中）。
    if let Some(monitor) = window.current_monitor() {
        let pos = monitor.position();
        let size = window.outer_size();
        window.set_outer_position(tao::dpi::PhysicalPosition::new(
            pos.x + (monitor.size().width as i32 - size.width as i32) / 2,
            pos.y + (monitor.size().height as i32 - size.height as i32) / 2,
        ));
    }

    // 注入与原 Electron preload 同名的 bridge。
    // 注意：file:// 页面下 window.ipc（WebView2 postMessage）受限，
    // 关闭不走 IPC，而走 X 按钮 fetch 本地 8798 端点 -> WM_CLOSE。
    // controlPort() 返回 Promise<number> 仍可用（纯 JS，不依赖 IPC）。
    let init_script = format!(
        r#"
(() => {{
  const PORT = {port};
  window.bridge = {{
    controlPort: () => Promise.resolve(PORT),
    minimize: () => window.ipc.postMessage('minimize'),
    close: () => window.ipc.postMessage('close'),
    openPath: (t) => window.ipc.postMessage('open:' + String(t)),
  }};
}})();
"#,
        port = port,
    );

    let handler = move |req: Request<String>| {
        let body = req.body();
        if body == "minimize" {
            let _ = proxy.send_event(UserEvent::Minimize);
        } else if body == "close" {
            let _ = proxy.send_event(UserEvent::Close);
        } else if let Some(target) = body.strip_prefix("open:") {
            let _ = proxy.send_event(UserEvent::OpenPath(target.to_string()));
        }
    };

    let builder = WebViewBuilder::new_with_web_context(&mut web_context)
        .with_url(panel_url)
        .with_initialization_script(init_script)
        .with_ipc_handler(handler)
        .with_background_color((11, 13, 17, 255)) // #0b0d11
        .with_accept_first_mouse(true);

    let webview = builder.build(&window).expect("创建 WebView 失败");
    let mut webview = Some(webview);
    let border_proxy = event_loop.create_proxy();

    {
        use tao::platform::windows::WindowExtWindows;
        let hwnd_raw = window.hwnd() as isize;

        // WebView2 创建时会把窗口样式加回 WS_BORDER/WS_CAPTION（白框根因），同步清掉。
        strip_window_border(hwnd_raw);
        // 起本地控制端点：/show = JS 数据画好后显示窗口，/close = X 按钮关闭。
        spawn_control_endpoint(hwnd_raw, border_proxy.clone());

        // 窗口显示的正路：JS render 完首个 /api/status 后 fetch /show。
        // 这里只兜底：万一桥一直不通、JS 永远等不到数据，3 秒后也让窗口出现
        // 显示"控制面不可达"，而不是永远黑屏让用户以为没启动。
        let show_proxy = border_proxy.clone();
        std::thread::spawn(move || {
            std::thread::sleep(std::time::Duration::from_millis(3000));
            let _ = show_proxy.send_event(UserEvent::Show);
        });

        // 「关闭卡一会」顽疾的确定性兜底：
        // tao + WebView2 下 WM_CLOSE 可能被嵌套 COM 消息泵吞掉，CloseRequested 不派发，
        // 或 controller.Close() 在 UI 线程卡住 —— 表现为窗口没了但进程还在几秒~十几秒。
        // 看门狗从启动就跑：每 150ms 检查主窗口是否还存在；窗口一消失，说明用户已关闭，
        // 给 300ms 优雅清理窗口，之后若进程仍在就 TerminateProcess 强杀（跳过 DLL-detach 等待）。
        // 不依赖任何消息泵，也不依赖点击路径，所有关闭方式（X/Alt+F4/任务栏/IPC）都覆盖。
        std::thread::spawn(move || {
            use windows::Win32::Foundation::HANDLE;
            use windows::Win32::System::Threading::TerminateProcess;
            use windows::Win32::UI::WindowsAndMessaging::IsWindow;
            let h = windows::Win32::Foundation::HWND(hwnd_raw as *mut core::ffi::c_void);
            let mut gone_since: Option<std::time::Instant> = None;
            loop {
                std::thread::sleep(std::time::Duration::from_millis(150));
                let alive = unsafe { IsWindow(Some(h)).as_bool() };
                if !alive {
                    let since = *gone_since.get_or_insert_with(std::time::Instant::now);
                    if since.elapsed() >= std::time::Duration::from_millis(300) {
                        unsafe {
                            let _ = TerminateProcess(HANDLE(-1isize as *mut core::ffi::c_void), 0);
                        }
                        break;
                    }
                } else {
                    gone_since = None;
                }
            }
        });
    }

    event_loop.run(move |event, _, control_flow| {
        *control_flow = ControlFlow::Wait;
        match event {
            // tao 在事件循环 Init 时会重建窗口样式，之前设的 DWM 边框色会被冲掉；
            // 必须在窗口真正就绪后再设一次（延迟一帧更稳）。
            Event::NewEvents(tao::event::StartCause::Init) => {
                use tao::platform::windows::WindowExtWindows;
                let hwnd = window.hwnd() as isize;
                strip_window_border(hwnd);
                // 下一帧再补一次，覆盖 tao/WebView2 的延迟样式重建。
                let _ = border_proxy.send_event(UserEvent::StripBorder);
            }
            Event::UserEvent(UserEvent::StripBorder) => {
                use tao::platform::windows::WindowExtWindows;
                strip_window_border(window.hwnd() as isize);
            }
            Event::UserEvent(UserEvent::Show) => {
                // WebView2 首帧后再显示，避免启动白闪
                window.set_visible(true);
            }
            Event::WindowEvent {
                event: WindowEvent::CloseRequested,
                ..
            }
            | Event::UserEvent(UserEvent::Close) => {
                // 关闭白闪根因：宿主窗口先于 WebView2 子窗口销毁，Chromium 来不及撤画面
                // 露出白底一帧。解法：先隐藏窗口（ShowWindow SW_HIDE），再 drop webview。
                window.set_visible(false);
                let _ = webview.take(); // wry drop -> controller.Close()
                *control_flow = ControlFlow::Exit;
            }
            Event::UserEvent(UserEvent::Minimize) => {
                window.set_minimized(true);
            }
            Event::UserEvent(UserEvent::OpenPath(target)) => {
                // 用系统默认程序打开路径；不弹控制台黑框。
                let mut cmd = std::process::Command::new("cmd");
                cmd.args(["/C", "start", "", &target])
                    .creation_flags(CREATE_NO_WINDOW);
                let _ = cmd.spawn();
            }
            _ => {}
        }
    });
}
