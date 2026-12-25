# Changelog

所有重要变更按时间倒序记录，版本遵循 [Semantic Versioning](https://semver.org/lang/zh-CN/)。

## Unreleased — 2026-12-26

### Added
- 桥与桌面面板优化源码同步（含 `rust-bridge/src/syswin.rs` 原生 Win32 内核 TCP 表/进程快照查询、`rust-bridge/tests/` 隔离测试套件与 `scripts/verify-panel-html.mjs`）。
- CI 增加 Rust 桥 `cargo test`、22 项隔离集成测试与 8 项面板 HTML VM 测试。
- 桌面面板新增桥看门狗自愈（HTTP `/health` 200 判活，连续失败自动拉桥、60s 限频，绝不主动拉模型）与秒开窗口（异步拉桥）。

### Changed
- 桥 `stopped` 状态探测改走内核监听表短路（规避加速器/WFP 对死端口 connect 丢 SYN 造成的 600–868ms 假超时，降到 1–2ms）。
- 修复启动超时清理释放 `op_lock` 后 taskkill 的误杀竞态；慢连接洪峰下 `/api/stop` 走降级通道不被 503 饿死；`/metrics` 拉取改 single-flight；`/api/status` 补真实 `enginePid`。

### Notes
- 生产真机验收时，若本机同时运行抖音等高内存软件导致可用 RAM 不足，Basalt 自身 RAM guard（`--ram-reserve-mib`）会保护性拒绝加载 196K 全量配置；释放内存后即可正常启动，非桥故障。

## Unreleased — 2026-12-22

### Added
- 将本机三处安装（`E:\local-model-bridge`、`E:\WorkBuddy-Files\local-model-bridge-panel`、`E:\local-models`）整理为单仓库结构，附同步脚本与 2 MiB 闸门。
- 补齐 `README.md`、[GitHub 设置与避坑清单](docs/GITHUB-SETUP.md)、`LICENSE`、`CONTRIBUTING.md`、`SECURITY.md`、`CODE_OF_CONDUCT.md`。
- 接入 GitHub Actions：Node 语法检查 + 225 项纯逻辑自检 + Rust `cargo check`。
- 提供脱敏配置模板 `bridge/bridge.config.example.json`。

### Notes
- 模型权重、引擎、CUDA 工具链、编译产物与运行日志不进入仓库，详见 [models/README.md](models/README.md)。
