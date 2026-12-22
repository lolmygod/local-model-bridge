# Changelog

所有重要变更按时间倒序记录，版本遵循 [Semantic Versioning](https://semver.org/lang/zh-CN/)。

## Unreleased — 2026-12-22

### Added
- 将本机三处安装（`E:\local-model-bridge`、`E:\WorkBuddy-Files\local-model-bridge-panel`、`E:\local-models`）整理为单仓库结构，附同步脚本与 2 MiB 闸门。
- 补齐 `README.md`、[GitHub 设置与避坑清单](docs/GITHUB-SETUP.md)、`LICENSE`、`CONTRIBUTING.md`、`SECURITY.md`、`CODE_OF_CONDUCT.md`。
- 接入 GitHub Actions：Node 语法检查 + 225 项纯逻辑自检 + Rust `cargo check`。
- 提供脱敏配置模板 `bridge/bridge.config.example.json`。

### Notes
- 模型权重、引擎、CUDA 工具链、编译产物与运行日志不进入仓库，详见 [models/README.md](models/README.md)。
