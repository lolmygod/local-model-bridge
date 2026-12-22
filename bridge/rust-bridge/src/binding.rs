//! 绑定层：Harness / WorkBuddy 的状态读取与动作执行。
//!
//! 单一真相源：install/uninstall 逻辑复用 Node 桥的 `src/{harness,workbuddy}.mjs`
//! （行操作、备份、存档还原、原子写都在那里），本模块只负责：
//!   1. 读两个客户端的配置文件，报当前状态给面板；
//!   2. 找到 node 并执行 CLI，把结果回给面板。
//! 不在这里复制任何绑定逻辑，避免两边行为漂移。

use crate::config::{home_dir, Config};
use crate::json::{self, Json};
use std::path::{Path, PathBuf};
use std::process::Command;

/// 面板要的绑定状态。读不到配置就 available=false，界面据此禁用按钮并说明原因。
#[derive(Default)]
pub struct BindingState {
    pub harness_available: bool,
    pub harness_active: bool,
    pub harness_registered: bool,
    pub workbuddy_ids: Vec<String>,
}

/// Harness patch 的路径。profile 固定 desktop（本机唯一在用的）。
fn harness_patch() -> PathBuf {
    home_dir().join(".dsh/profiles/desktop/cordis.patch.yml")
}

/// WorkBuddy 的模型列表。照抄 WorkBuddy 自己的路径解析前两层。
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
        let text = match std::fs::read_to_string(harness_patch()) {
            Ok(t) => t,
            Err(_) => return,
        };
        self.harness_available = true;
        // 注册 = providers 块里有这个 routeId（缩进的 YAML key）
        self.harness_registered = text.lines()
            .any(|l| l.trim_start().starts_with(&format!("{route}:")));
        // 生效 = agent-default-model 块的 provider 指向它
        let mut in_default = false;
        for line in text.lines() {
            let t = line.trim();
            if t.contains("id: agent-default-model") { in_default = true; continue; }
            if !in_default { continue; }
            if let Some(v) = t.strip_prefix("provider:") {
                self.harness_active = v.trim() == route;
                break;
            }
            if t.starts_with("- id:") { break; } // 进入下一个块，没找到 provider
        }
    }

    fn read_workbuddy(&mut self) {
        let text = match std::fs::read_to_string(workbuddy_models()) {
            Ok(t) => t,
            Err(_) => return,
        };
        let j = match json::parse(&text) { Ok(j) => j, Err(_) => return };
        // 顶层数组，或 {models:[...]} / {availableModels:[...]}
        let arr = match &j {
            Json::Arr(_) => j.as_array(),
            _ => j.arr("models").or_else(|| j.arr("availableModels")),
        };
        if let Some(items) = arr {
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
            ("available", Json::Bool(true)),
            ("present", Json::Arr(self.workbuddy_ids.iter().map(|id| Json::Str(id.clone())).collect())),
            ("total", Json::Num(self.workbuddy_ids.len() as f64)),
        ])
    }
}

/// 找 node：先查 PATH（where.exe），再 fallback 到 WorkBuddy 托管 node。
/// 桥进程的 PATH 常被引擎配方覆盖，不含 node，所以 fallback 是必需的。
fn find_node() -> Option<PathBuf> {
    if let Ok(out) = Command::new("where.exe").arg("node").output() {
        if out.status.success() {
            let text = String::from_utf8_lossy(&out.stdout);
            if let Some(p) = text.lines().next() {
                let p = PathBuf::from(p.trim());
                if p.is_file() { return Some(p); }
            }
        }
    }
    let versions = home_dir().join(".workbuddy/binaries/node/versions");
    if let Ok(dirs) = std::fs::read_dir(versions) {
        for d in dirs.flatten() {
            let exe = d.path().join("node.exe");
            if exe.is_file() { return Some(exe); }
        }
    }
    None
}

/// 执行一个绑定动作。cmd 是 CLI 子命令（bind/unbind/bind-workbuddy/unbind-workbuddy）。
/// 返回 (成功?, 输出行)：stdout + stderr 都收 —— CLI 的提示可能在任一流。
pub fn run(cfg: &Config, cmd: &str) -> (bool, Vec<String>) {
    let script = cfg.project_root.join("bin").join("control.mjs");
    let node = match find_node() {
        Some(p) => p,
        None => return (false, vec!["找不到 node（绑定层复用 Node 实现）".into()]),
    };
    let output = Command::new(node)
        .arg(&script).arg(cmd)
        .current_dir(&cfg.project_root)
        .output();
    match output {
        Ok(o) => {
            let text = format!("{}{}", String::from_utf8_lossy(&o.stdout),
                String::from_utf8_lossy(&o.stderr));
            let lines: Vec<String> = text.lines()
                .map(|l| l.trim().to_string()).filter(|l| !l.is_empty()).collect();
            (o.status.success(), if lines.is_empty() { vec![format!("{cmd} 完成")] } else { lines })
        }
        Err(e) => (false, vec![format!("执行失败：{e}")]),
    }
}

/// 供其它模块判断某路径是否项目根下的文件（统一路径基准）。
pub fn in_project(cfg: &Config, rel: &str) -> PathBuf {
    cfg.project_root.join(rel)
}

/// 供其它模块判断配置目录下的文件（日志、state）。
#[allow(dead_code)]
pub fn in_root(cfg: &Config, rel: &str) -> PathBuf {
    cfg.root.join(rel)
}

/// 判断路径是否是文件（给路径解析自检用）。
#[allow(dead_code)]
pub fn is_file(p: &Path) -> bool { p.is_file() }
