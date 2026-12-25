//! 领域类型：用 newtype 让「端口」「字节」「token」不可互换，
//! 用一个 enum 让引擎状态不可非法。编译期消灭一整类传参错误。

use std::fmt;

// ---------------------------------------------------------------------------
// 错误：一个类型贯穿全项目，实现 std::error::Error，可被任何 ? 组合。
// ---------------------------------------------------------------------------

/// 桥的错误。分三类，携带上下文；实现 Error trait 后可被标准库 error 链接纳。
#[derive(Debug)]
pub enum BridgeError {
    /// 配置 / 协议 / 数据格式问题（不可通过重试解决）。
    Invalid(String),
    /// I/O 与网络问题（可能瞬时，调用方决定是否重试）。
    Io(std::io::Error),
    /// 上游（引擎 / 客户端配置）返回了不可接受的结果。
    Upstream(String),
    /// 附加上下文，但保留原错误与 source 链（不把 Io 降级成字符串）。
    Context { msg: String, inner: Box<BridgeError> },
}

impl fmt::Display for BridgeError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Invalid(m) => write!(f, "无效输入: {m}"),
            Self::Io(e) => write!(f, "I/O 错误: {e}"),
            Self::Upstream(m) => write!(f, "上游错误: {m}"),
            Self::Context { msg, inner } => write!(f, "{msg}: {inner}"),
        }
    }
}
impl std::error::Error for BridgeError {
    fn source(&self) -> Option<&(dyn std::error::Error + 'static)> {
        match self {
            Self::Io(e) => Some(e),
            Self::Context { inner, .. } => Some(inner.as_ref()),
            _ => None,
        }
    }
}
impl From<std::io::Error> for BridgeError {
    fn from(e: std::io::Error) -> Self { Self::Io(e) }
}
impl From<String> for BridgeError {
    fn from(s: String) -> Self { Self::Upstream(s) }
}
impl From<&str> for BridgeError {
    fn from(s: &str) -> Self { Self::Upstream(s.to_string()) }
}

/// 给错误加一层上下文：`f().context("读配置")` → "读配置: 原错误"。
pub trait Context<T> {
    fn context(self, msg: &str) -> Result<T, BridgeError>;
}
impl<T> Context<T> for Result<T, BridgeError> {
    fn context(self, msg: &str) -> Result<T, BridgeError> {
        self.map_err(|e| BridgeError::Context { msg: msg.to_string(), inner: Box::new(e) })
    }
}

// ---------------------------------------------------------------------------
// newtype：端口 / MiB / token 数互不 convertible，杜绝传错位置。
// ---------------------------------------------------------------------------

/// TCP 端口。与 MiB、token 数不可互换。
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub struct Port(u16);
impl Port {
    pub const fn new(v: u16) -> Self { Self(v) }
    pub const fn get(self) -> u16 { self.0 }
    /// 从 JSON number 读，越界视为无效（而不是静默截断成 0）。
    pub fn from_f64(v: f64) -> Option<Self> {
        if v.is_finite() && v >= 0.0 && v <= u16::MAX as f64 && v.fract() == 0.0 {
            Some(Self(v as u16))
        } else { None }
    }
}
impl fmt::Display for Port {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result { write!(f, "{}", self.0) }
}
impl From<Port> for u16 { fn from(p: Port) -> u16 { p.0 } }

/// MiB 数：显存 / 内存统一用这个单位，避免字节与 MiB 混用。
#[derive(Clone, Copy, Debug, PartialEq, PartialOrd, Default)]
pub struct Mib(f64);
impl Mib {
    #[allow(dead_code)]
    pub const fn from_f64(v: f64) -> Self { Self(v) }
    /// 引擎报的是字节，转 MiB 并四舍五入。
    pub fn from_bytes(bytes: f64) -> Self { Self((bytes / 1048576.0).round()) }
    pub fn get(self) -> f64 { self.0 }
    #[allow(dead_code)]
    pub fn is_low(self, threshold: f64) -> bool { self.0 < threshold }
}
impl fmt::Display for Mib {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result { write!(f, "{} MiB", self.0) }
}

/// token 数：上下文长度、输出额度、已生成数都用这个类型。
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Default)]
pub struct Tokens(usize);
impl Tokens {
    #[allow(dead_code)]
    pub const fn new(v: usize) -> Self { Self(v) }
    pub fn from_f64(v: f64) -> Self { Self(v.max(0.0) as usize) }
    pub const fn get(self) -> usize { self.0 }
}
impl fmt::Display for Tokens {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result { write!(f, "{}", self.0) }
}

// ---------------------------------------------------------------------------
// 引擎状态：enum 替代字符串比较，非法状态不可表示。
// ---------------------------------------------------------------------------

/// 引擎三态。判据来自 /health 是否可达 + loaded 字段。
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum EngineState {
    /// 端口不通：引擎没起。启动按钮必须可点。
    Stopped,
    /// 端口通但未 loaded：权重加载中。停止按钮必须可点（唯一取消手段）。
    Loading,
    /// loaded=true：可以服务。
    Running,
}

impl EngineState {
    /// 从 /health 结果判定：None=端口不通，Some(loaded)=加载态或运行态。
    #[allow(dead_code)]
    pub fn from_health(health: Option<bool>) -> Self {
        match health {
            None => Self::Stopped,
            Some(true) => Self::Running,
            Some(false) => Self::Loading,
        }
    }

    /// 从 /health.status 字符串反推状态（面板状态由 health_of 拼装后用）。
    pub fn from_health_json(status: Option<&str>) -> Self {
        match status {
            Some("ok") => Self::Running,
            Some("loading") => Self::Loading,
            _ => Self::Stopped,
        }
    }

    /// 推理客户端看的 /health.status。
    pub fn as_status(self) -> &'static str {
        match self { Self::Stopped => "stopped", Self::Loading => "loading", Self::Running => "ok" }
    }

    /// 桌面面板看的 /api/status.state。
    pub fn as_panel(self) -> &'static str {
        match self { Self::Stopped => "stopped", Self::Loading => "loading", Self::Running => "running" }
    }

    pub fn is_running(self) -> bool { matches!(self, Self::Running) }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::error::Error as _;

    #[test]
    fn engine_state_three_way() {
        assert_eq!(EngineState::from_health(None), EngineState::Stopped);
        assert_eq!(EngineState::from_health(Some(false)), EngineState::Loading);
        assert_eq!(EngineState::from_health(Some(true)), EngineState::Running);
        assert_eq!(EngineState::Stopped.as_status(), "stopped");
        assert_eq!(EngineState::Running.as_panel(), "running");
    }

    #[test]
    fn port_rejects_out_of_range() {
        assert_eq!(Port::from_f64(8780.0), Some(Port::new(8780)));
        assert_eq!(Port::from_f64(70000.0), None);
        assert_eq!(Port::from_f64(80.5), None);
        assert_eq!(Port::from_f64(-1.0), None);
    }

    #[test]
    fn mib_from_bytes() {
        assert_eq!(Mib::from_bytes(1048576.0 * 7.0).get(), 7.0);
        assert!(!Mib::from_f64(1024.0).is_low(1024.0));
        assert!(Mib::from_f64(1023.0).is_low(1024.0));
    }

    #[test]
    fn error_is_std_error() {
        fn assert_error<E: std::error::Error>() {}
        assert_error::<BridgeError>();
        let e = BridgeError::Io(std::io::Error::other("x"));
        assert!(e.source().is_some());
        assert!(BridgeError::Invalid("x".into()).source().is_none());
        let wrapped = Err::<(), _>(BridgeError::Io(std::io::Error::other("disk"))).context("读配置").unwrap_err();
        assert!(wrapped.source().is_some());
        assert!(wrapped.source().unwrap().source().is_some());
    }
}
