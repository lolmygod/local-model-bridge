//! 配置：只读项目根的 bridge.config.json，字段与 Node 桥同名同义。
//! 剖面叠加规则与 Node 一致：根配置 + profiles[activeProfile]（剖面覆盖根）。

use crate::json::{self, Json};
use crate::types::{BridgeError, Context, Port, Tokens};
use std::path::{Path, PathBuf};

#[derive(Clone, Debug)]
pub struct ServeConfig {
    pub exe: String,
    pub cwd: String,
    pub port: Port,
    pub ready_ms: u64,
    pub worker_image: String,
    pub path_env: String,
    pub python_utf8: String,
    pub python_path: String,
    pub argv: Vec<String>,
}

/// 用户主目录：Windows 用 USERPROFILE，POSIX 用 HOME。全项目只此一处。
pub fn home_dir() -> PathBuf {
    std::env::var_os("USERPROFILE").or_else(|| std::env::var_os("HOME"))
        .map(PathBuf::from).unwrap_or_else(|| PathBuf::from("."))
}

#[derive(Clone, Debug)]
pub struct Config {
    /// 配置文件所在目录（日志、state 写这里）。
    pub root: PathBuf,
    /// 项目根 = root 的父目录（bin/、desktop/、bridge.config.json 在这里）。
    /// 配置可能被放在 rust-bridge/ 子目录，所以 root≠项目根，必须显式区分。
    pub project_root: PathBuf,
    pub profile: String,
    pub model_id: String,
    pub model_path: String,
    pub context: Tokens,
    pub serve: ServeConfig,
    pub max_tokens: Tokens,
    #[allow(dead_code)]
    pub segment_tokens: Tokens,
    #[allow(dead_code)]
    pub max_segments: usize,
    pub keep: Vec<String>,
    pub deny: Vec<String>,
    pub server_host: String,
    pub server_port: Port,
    pub control_port: Port,
    pub max_concurrent: usize,
    pub request_body_limit: usize,
    pub tools_mode: String,
    #[allow(dead_code)]
    pub auth_token: String,
    /// 绑定层：Harness patch 里的路由 id / 显示名，WorkBuddy 条目字段。
    pub harness_route_id: String,
    pub harness_display_name: String,
    #[allow(dead_code)]
    pub workbuddy_images: bool,
}

fn deep_merge(base: &mut Json, overlay: &Json) {
    match (base, overlay) {
        (Json::Obj(a), Json::Obj(b)) => {
            for (k, v) in b {
                if let Some((_, old)) = a.iter_mut().find(|(key, _)| key == k) {
                    deep_merge(old, v);
                } else {
                    a.push((k.clone(), v.clone()));
                }
            }
        }
        (slot, v) => *slot = v.clone(),
    }
}

/// 入参是 model.serve 对象本身，不是整个配置：取 "argv"，
/// 写成 "model.serve.argv" 会静默拿到空数组，引擎无参数启动后只打印 help。
fn argv_of(v: &Json) -> Vec<String> {
    v.arr("argv")
        .map(|a| a.iter().filter_map(|x| x.as_str().map(str::to_string)).collect())
        .unwrap_or_default()
}

impl Config {
    pub fn load(path: &Path) -> Result<Self, BridgeError> {
        // 相对路径先钉到当前目录：否则 root 为空，日志会写到启动器的 cwd（rust-bridge/）
        let full = if path.is_absolute() { path.to_path_buf() }
            else { std::env::current_dir().map_err(BridgeError::Io)?.join(path) };
        let text = std::fs::read_to_string(&full)
            .map_err(BridgeError::Io).context(&format!("读配置失败 {}", full.display()))?;
        let mut raw = json::parse(&text).map_err(BridgeError::Upstream).context("配置 JSON 无效")?;
        let profile = raw.str("activeProfile").unwrap_or("").to_string();
        let overlay = raw.get("profiles").and_then(|p| p.get(&profile)).cloned()
            .ok_or_else(|| BridgeError::Invalid(format!("未知剖面: {profile}")))?;
        deep_merge(&mut raw, &overlay);
        let serve = raw.get("model").and_then(|m| m.get("serve")).ok_or_else(|| BridgeError::Invalid("缺 model.serve".into()))?;
        let env = serve.get("env");
        let port = serve.num("port").and_then(Port::from_f64)
            .filter(|p| p.get() != 0).unwrap_or(Port::new(8095));
        let server_port = raw.get("server").and_then(|s| s.num("port")).and_then(Port::from_f64)
            .filter(|p| p.get() != 0).unwrap_or(Port::new(8780));
        let control_port = raw.get("control").and_then(|c| c.num("port")).and_then(Port::from_f64)
            .filter(|p| p.get() != 0).unwrap_or(Port::new(8781));
        let max_concurrent = raw.get("server").and_then(|s| s.num("maxConcurrent"))
            .unwrap_or(1.0).clamp(1.0, 8.0) as usize;
        let body_limit_mb = raw.get("server").and_then(|s| s.num("requestBodyLimitMb"))
            .unwrap_or(32.0).clamp(1.0, 512.0) as usize;
        let path_env = env.and_then(|e| e.str("PATH")).unwrap_or("").to_string();
        let python_utf8 = env.and_then(|e| e.str("PYTHONUTF8")).unwrap_or("").to_string();
        let python_path = env.and_then(|e| e.str("PYTHONPATH")).unwrap_or("").to_string();
        // 传 serve 对象本身（argv_of 内部取 "argv"），不要传 serve.get("argv")——
        // 那会把数组再当对象取一次键，又静默得到空 argv。
        let argv = argv_of(serve);

        let root = full.parent().unwrap_or(Path::new(".")).to_path_buf();
        // 配置在 rust-bridge/ 子目录时，项目根是它的父目录；配置在项目根时就是 root 自己。
        let project_root = if root.join("bin").join("control.mjs").is_file() {
            root.clone()
        } else {
            root.parent().unwrap_or(&root).to_path_buf()
        };
        Ok(Config {
            root,
            project_root,
            profile,
            model_id: raw.get("model").and_then(|m| m.str("id")).unwrap_or("").to_string(),
            model_path: raw.get("model").and_then(|m| m.str("path")).unwrap_or("").to_string(),
            context: Tokens::from_f64(raw.get("model").and_then(|m| m.num("context")).unwrap_or(65536.0)),
            serve: ServeConfig {
                exe: serve.str("exe").unwrap_or("").to_string(),
                cwd: serve.str("cwd").unwrap_or("").to_string(),
                port,
                ready_ms: serve.num("readyMs").unwrap_or(900000.0) as u64,
                worker_image: serve.str("workerImage").unwrap_or("").to_string(),
                path_env,
                python_utf8,
                python_path,
                argv,
            },
            max_tokens: Tokens::from_f64(raw.get("sampling").and_then(|s| s.num("maxTokens")).unwrap_or(32768.0)),
            segment_tokens: Tokens::from_f64(raw.get("sampling").and_then(|s| s.num("segmentTokens")).unwrap_or(0.0)),
            max_segments: raw.get("sampling").and_then(|s| s.num("maxSegments")).unwrap_or(1.0) as usize,
            keep: split_names(raw.get("tools").and_then(|t| t.str("keep")).unwrap_or("")),
            deny: split_names(raw.get("tools").and_then(|t| t.str("deny")).unwrap_or("")),
            server_host: raw.get("server").and_then(|s| s.str("host")).unwrap_or("127.0.0.1").to_string(),
            server_port,
            control_port,
            max_concurrent,
            request_body_limit: body_limit_mb * 1024 * 1024,
            tools_mode: raw.get("tools").and_then(|t| t.str("mode")).unwrap_or("passthrough").to_string(),
            auth_token: raw.str("authToken").unwrap_or("").to_string(),
            harness_route_id: raw.get("harness").and_then(|h| h.str("routeId")).unwrap_or("").to_string(),
            harness_display_name: raw.get("harness").and_then(|h| h.str("displayName"))
                .unwrap_or("").to_string(),
            workbuddy_images: raw.get("workbuddy").and_then(|w| w.bool("images")).unwrap_or(false),
        })
    }

    /// argv 渲染：{model} → 模型路径，{port} → 引擎端口。与 Node 的 renderArgv 一致。
    pub fn rendered_argv(&self, model_override: Option<&str>) -> Vec<String> {
        let model = model_override.unwrap_or(&self.model_path);
        let port = self.serve.port.to_string();
        self.serve.argv.iter().map(|a| a.replace("{model}", model).replace("{port}", &port)).collect()
    }

    #[allow(dead_code)]
    pub fn state_dir(&self) -> PathBuf { self.root.join("state") }
}

fn split_names(raw: &str) -> Vec<String> {
    raw.split(',').map(str::trim).filter(|s| !s.is_empty()).map(str::to_string).collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn split_handles_spaces() {
        assert_eq!(split_names(" a, b ,,c "), vec!["a", "b", "c"]);
    }
}
