# Rust 兼容层（std-only）

目标：把 Node 桥的**核心路径**用 Rust 重写，读同一份 `../bridge.config.json`，不改动 Node 桥文件。

## 现在实现了什么

- 前门（默认 8780）：`GET /health`、`GET /v1/models`、`POST /v1/chat/completions`
  - SSE **原字节转发**：响应头原样（去掉冲突的 Connection）+ `io::copy` 逐块 copy，chunked 帧与 `data:` 行都不解析、不重编码
- 控制面（默认 8781）：`GET /api/status`、`GET /`、`GET /api/log`、`POST /api/start`、`POST /api/stop`
- 引擎启停：`spawn` 时 `CREATE_NO_WINDOW`，等 `/health.loaded == true` 才算就绪；
  停止按 pid 杀进程树 + 按 `workerImage` 补刀（与 Node 桥同一判据）
- 零外部依赖：`serde_json`/`tokio`/`hyper` 一个都不用，本机网络慢且无 MSVC

## 实测（2026-12-19）

- `cargo test --release`：3/3；release exe 993 KB
- `node verify-rs.mjs`：Node 桥与 Rust 桥同请求，两边 JSON/SSE 都 200、`finish=stop`、`[DONE]`、正文正确
- 独立启停：`POST /api/start` 后 basalt 2 进程、显存 7,059 MiB、`/health.loaded=true`；
  `POST /api/stop` 后 basalt 0、显存回 1,363 MiB
- Windows 启动注意：PATH 必须是 Windows 风格（`C:\Windows\system32;...;E:\local-models\_toolchain\cuda\13.3\bin\x64`），
  从 Git Bash 继承 Unix PATH 会让引擎缺 CUDA DLL 立即退出

## 尚未实现（实事求是）

- Harness / WorkBuddy 绑定层（写 `cordis.patch.yml` / `models.json`）
- 分段续写、`admission` 时间预算裁剪、额度镜像、题面校准
- 看门狗、工具表收窄（当前工具表原样透传）
- 非 `passthrough` 剖面

⇒ 当前定位是**可运行的转发/启停内核**，不是 Node 桥的完整逐行等价物。
切换前必须跑完 `verify-rs.mjs` 的字节对比与真机 smoke。

## 启动

PowerShell（**不要用 Git Bash 直接起**：它的 PATH 是 Unix 风格，引擎会缺 CUDA DLL 立即退出）：

```powershell
$env:CARGO_HOME  = 'E:\local-model-bridge\_rust\cargo'
$env:RUSTUP_HOME = 'E:\local-model-bridge\_rust\rustup'
$env:PATH = 'C:\Windows\system32;C:\Windows;E:\local-models\_toolchain\cuda\13.3\bin\x64;E:\local-model-bridge\_rust\cargo\bin'
Set-Location E:\local-model-bridge\rust-bridge
cargo build --release
# rust.config.json 用 8782/8783，与 Node 桥的 8780/8781 并存
.\target\release\local-model-bridge-rs.exe .\rust.config.json
```

要接管生产端口时把配置里的 `server.port` / `control.port` 改回 8780 / 8781。

工具链装在 `_rust/cargo` 与 `_rust/rustup`（E 盘），GNU target（本机没有 MSVC 的 cl.exe）。

## 验证判据

判据只取在下游：真发请求看回包字节、看 `/health` 自报值、看引擎进程与显存，
不看「编译通过」或「配置读出来对」。
