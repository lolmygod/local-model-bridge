//! 绑定层：Harness / WorkBuddy 的状态读取与动作执行。
//!
//! 逻辑仍复用 Node `bin/control.mjs`（单一真相源），本模块保证：
//! - 所有控制台子进程带 CREATE_NO_WINDOW（桥本身无控制台，漏了就会弹黑框）；
//! - 绑定动作进程内互斥，避免并发写 cordis.patch.yml / models.json；
//! - 子进程 30 秒超时（防 Node 脚本卡死导致 HTTP 请求线程永久挂住）。

use crate::config::{home_dir, Config};
use crate::json::{self, Json};
use std::io::Read;
use std::path::PathBuf;
use std::process::{Command, Stdio};
use std::sync::{Mutex, MutexGuard};
use std::thread;
use std::time::{Duration, Instant};

#[cfg(windows)]
use std::os::windows::process::CommandExt;

const CREATE_NO_WINDOW: u32 = 0x0800_0000;
const BIND_TIMEOUT: Duration = Duration::from_secs(30);
static BIND_LOCK: Mutex<()> = Mutex::new(());

#[derive(Default)]
pub struct BindingState {
    pub harness_available: bool,
    pub harness_active: bool,
    pub harness_registered: bool,
    pub workbuddy_available: bool,
    pub workbuddy_ids: Vec<String>,
}

fn harness_patch() -> PathBuf { home_dir().join(".dsh/profiles/desktop/cordis.patch.yml") }

fn workbuddy_models() -> PathBuf {
    let dir = std::env::var_os("WORKBUDDY_CONFIG_DIR")
        .or_else(|| std::env::var_os("CODEBUDDY_CONFIG_DIR"))
        .map(PathBuf::from)
        .unwrap_or_else(|| home_dir().join(".workbuddy"));
    dir.join("models.json")
}

impl BindingState {
    pub fn read(cfg: &Config) -> Self {
        let mut out = Self::default();
        out.read_harness(cfg);
        out.read_workbuddy();
        out
    }

    fn read_harness(&mut self, cfg: &Config) {
        let route = &cfg.harness_route_id;
        if route.is_empty() { return; }
        let text = match std::fs::read_to_string(harness_patch()) { Ok(t) => t, Err(_) => return };
        self.harness_available = true;
        self.harness_registered = text.lines()
            .any(|l| l.trim_start().starts_with(&format!("{route}:")));
        let mut in_default = false;
        for line in text.lines() {
            let t = line.trim();
            if t.contains("id: agent-default-model") { in_default = true; continue; }
            if !in_default { continue; }
            if let Some(v) = t.strip_prefix("provider:") {
                self.harness_active = v.trim() == route;
                break;
            }
            if t.starts_with("- id:") { break; }
        }
    }

    fn read_workbuddy(&mut self) {
        let text = match std::fs::read_to_string(workbuddy_models()) { Ok(t) => t, Err(_) => return };
        let j = match json::parse(&text) { Ok(j) => j, Err(_) => return };
        let arr = match &j {
            Json::Arr(_) => j.as_array(),
            _ => j.arr("models").or_else(|| j.arr("availableModels")),
        };
        if let Some(items) = arr {
            self.workbuddy_available = true;
            self.workbuddy_ids = items.iter()
                .filter(|e| matches!(e.get("_bridge"), Some(Json::Bool(true))))
                .filter_map(|e| e.str("id").map(str::to_string))
                .collect();
        }
    }

    pub fn harness_json(&self, cfg: &Config) -> Json {
        let name = if cfg.harness_display_name.is_empty() {
            cfg.model_id.clone()
        } else {
            cfg.harness_display_name.clone()
        };
        json::obj(vec![
            ("available", Json::Bool(self.harness_available)),
            ("active", Json::Bool(self.harness_active)),
            ("registered", Json::Bool(self.harness_registered)),
            ("displayName", Json::Str(name)),
        ])
    }

    pub fn workbuddy_json(&self) -> Json {
        json::obj(vec![
            ("available", Json::Bool(self.workbuddy_available)),
            ("present", Json::Arr(self.workbuddy_ids.iter().map(|id| Json::Str(id.clone())).collect())),
            ("total", Json::Num(self.workbuddy_ids.len() as f64)),
        ])
    }
}

/// 按目录路径纯文件查找 node，避免为找一个路径而 spawn 控制台程序。
fn node_from_dirs() -> Option<PathBuf> {
    if let Ok(out) = Command::new("where.exe").arg("node")
        .stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::null())
        .creation_flags(CREATE_NO_WINDOW).output()
    {
        if out.status.success() {
            let text = String::from_utf8_lossy(&out.stdout);
            for line in text.lines() {
                let p = PathBuf::from(line.trim());
                if p.is_file() { return Some(p); }
            }
        }
    }
    None
}

fn find_node(project_root: &std::path::Path) -> Option<PathBuf> {
    if let Some(p) = std::env::var_os("BRIDGE_NODE").map(PathBuf::from) {
        if p.is_file() { return Some(p); }
    }
    // 项目自带运行时优先（README 契约）
    let bundled = project_root.join("runtime").join("node").join("node.exe");
    if bundled.is_file() { return Some(bundled); }
    // 直接扫 PATH 目录（纯 IO，不 spawn）
    if let Some(path) = std::env::var_os("PATH") {
        for dir in std::env::split_paths(&path) {
            let exe = dir.join("node.exe");
            if exe.is_file() { return Some(exe); }
        }
    }
    // WorkBuddy 托管 node：多版本时按目录名排序取最大版本，不靠 read_dir 随机顺序
    let versions_dir = home_dir().join(".workbuddy/binaries/node/versions");
    if let Ok(rd) = std::fs::read_dir(&versions_dir) {
        let mut dirs: Vec<PathBuf> = rd.flatten().map(|e| e.path()).collect();
        dirs.sort_by(|a, b| b.file_name().cmp(&a.file_name()));
        for d in dirs {
            let exe = d.join("node.exe");
            if exe.is_file() { return Some(exe); }
        }
    }
    node_from_dirs()
}

fn lock_mutex(m: &Mutex<()>) -> MutexGuard<'_, ()> {
    m.lock().unwrap_or_else(|e| e.into_inner())
}

pub fn run(cfg: &Config, cmd: &str) -> (bool, Vec<String>) {
    if !matches!(cmd, "bind" | "unbind" | "bind-workbuddy" | "unbind-workbuddy") {
        return (false, vec![format!("不支持的绑定子命令: {cmd}")]);
    }
    let _guard = lock_mutex(&BIND_LOCK);
    let script = cfg.project_root.join("bin").join("control.mjs");
    if !script.is_file() {
        return (false, vec![format!("找不到绑定脚本 {}", script.display())]);
    }
    let node = match find_node(&cfg.project_root) {
        Some(p) => p,
        None => return (false, vec!["找不到 node（绑定层复用 Node 实现）".into()]),
    };

    let mut child = match Command::new(&node)
        .arg(&script).arg(cmd)
        .current_dir(&cfg.project_root)
        .stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::piped())
        .creation_flags(CREATE_NO_WINDOW)
        .spawn()
    {
        Ok(c) => c,
        Err(e) => return (false, vec![format!("启动绑定命令失败：{e}")]),
    };

    // 两路管道各起线程读完，防止 stdout/stderr 管道缓冲写满死锁
    let mut out_pipe = child.stdout.take();
    let mut err_pipe = child.stderr.take();
    let t_out = thread::spawn(move || { let mut v = Vec::new(); if let Some(ref mut p) = out_pipe { let _ = p.read_to_end(&mut v); } v });
    let t_err = thread::spawn(move || { let mut v = Vec::new(); if let Some(ref mut p) = err_pipe { let _ = p.read_to_end(&mut v); } v });

    let deadline = Instant::now() + BIND_TIMEOUT;
    let mut timed_out = false;
    let status = loop {
        match child.try_wait() {
            Ok(Some(s)) => break Some(s),
            Ok(None) => {
                if Instant::now() >= deadline { timed_out = true; break None; }
                thread::sleep(Duration::from_millis(50));
            }
            Err(e) => { let _ = e; let _ = child.kill(); break None; }
        }
    };

    if timed_out || status.is_none() {
        if timed_out {
            let mut tk = Command::new("taskkill");
            tk.args(["/T", "/F", "/PID", &child.id().to_string()])
                .stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null())
                .creation_flags(CREATE_NO_WINDOW);
            let _ = tk.status();
            let _ = child.wait();
            let _ = t_out.join();
            let _ = t_err.join();
            return (false, vec![format!("{cmd} 超时（{} 秒），已终止子进程", BIND_TIMEOUT.as_secs())]);
        }
        let _ = t_out.join();
        let _ = t_err.join();
        return (false, vec![format!("{cmd} 执行状态查询失败")]);
    }

    let out = t_out.join().unwrap_or_default();
    let err = t_err.join().unwrap_or_default();
    let text = format!("{}{}", String::from_utf8_lossy(&out), String::from_utf8_lossy(&err));
    let lines: Vec<String> = text.lines().map(|l| l.trim().to_string()).filter(|l| !l.is_empty()).collect();
    let ok = status.map(|s| s.success()).unwrap_or(false);
    (ok, if lines.is_empty() { vec![format!("{cmd} {}", if ok { "完成" } else { "失败" })] } else { lines })
}
