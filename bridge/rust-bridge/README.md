# Rust 兼容层（std-only）

目标：把 Node 桥的**核心路径**用 Rust 重写，读同一份 `../bridge.config.json`，不改动 Node 桥文件。

## 现在实现了什么（2026-12-23 审计修复后）

- 前门（生产 8780）：`GET /health`、`GET /v1/models`、`POST /v1/chat/completions`
  - SSE **原字节转发**：最终响应头原样（跳过上游 1xx、去掉冲突的 Connection）+ `io::copy` 逐块 copy，chunked 帧与 `data:` 行都不解析、不重编码
  - 流中途上游 RST/断开：若已写过响应头只关流，**绝不向 SSE 流里追加第二份 502 头**；只有尚未写响应头才回 502 JSON
  - `tools.mode/keep/deny` **在分派点真实过滤请求体工具表**（未改动时原始 body 字节原样透传；改动重序列化时已正确处理 UTF-16 代理对 emoji）
  - `server.maxConcurrent` 并发闸生效（超额排队，120s 超时回 503）；`server.requestBodyLimitMb` 请求体上限生效（超限直接回 413）
- 控制面（`prod.config.json` 与前门同端口 8780）：`GET /api/status`（含 `starting`、`lastError`、`endpoints.engine`）、`GET /`、`GET /api/log`、`POST /api/start`、`POST /api/stop`，以及四个 `/api/*bind*` 绑定端点（复用 Node CLI，带互斥锁 + 30s 超时 + `CREATE_NO_WINDOW`）
- 引擎启停（2026-12-23 重构）：
  - `/api/start` **毫秒级纯内存异步受理**（隔离实测均值 1.4ms），请求线程不做网络探测；已在运行的引擎重复 start **零重复 spawn**
  - `op_lock` 串行化 spawn 与 stop 临界区 + `gen` 代际取消：后台 spawn 前在 `op_lock` 内复查代际，根除「stop 清理完旧 start 又 spawn 出孤儿」的竞态
  - stop 按 子进程树 PID + **netstat 端点监听表 PID** + `workerImage` 三层清理，并以「无 LISTENING 记录 + 端口不通 + worker 进程为 0」外部事实回包；未清干净回 `ok:false` 而非谎报「已停止」
  - 桥重启后 `engine_pid` 不再丢失语义：start/stop 直接以端口与 `/health` 为准；503 `starting` 映射 `loading` 而非 `stopped`；上下文取 Basalt 顶层 `max_context`（实测值）
- 协议与防线：请求/响应两端 `Transfer-Encoding: chunked` 解码（内部 JSON GET 支持 CL 与 chunked）、`Expect: 100-continue` 先回 100 且转发上游剥 Expect；入站 socket 读/写超时、请求头 32KB 上限、并发 HTTP 线程上限 96；所有 `taskkill`/`netstat`/`where.exe`/`node.exe` 子进程均 `CREATE_NO_WINDOW`
- 跨站守门：校验 `Origin`（放行无 Origin 的本机客户端、`null` 本地 file:// 面板、`127.0.0.1`/`localhost` 来源，外部网页 Origin 回 403），CORS 按白名单回显而非 `*`
- 零外部依赖：`serde_json`/`tokio`/`hyper` 一个都不用，本机网络慢且无 MSVC

## 实测（2026-12-19）

- `cargo test --release`：3/3；release exe 993 KB
- `node verify-rs.mjs`：Node 桥与 Rust 桥同请求，两边 JSON/SSE 都 200、`finish=stop`、`[DONE]`、正文正确
- 独立启停：`POST /api/start` 后 basalt 2 进程、显存 7,059 MiB、`/health.loaded=true`；
  `POST /api/stop` 后 basalt 0、显存回 1,363 MiB
- Windows 启动注意：PATH 必须是 Windows 风格（`C:\Windows\system32;...;E:\local-models\_toolchain\cuda\13.3\bin\x64`），
  从 Git Bash 继承 Unix PATH 会让引擎缺 CUDA DLL 立即退出

## 2026-12-26 深度优化补充

- `src/syswin.rs`：原生 `GetExtendedTcpTable`（iphlpapi）与 ToolHelp32 进程快照替代高频 `netstat`/`tasklist` 子进程，失败自动回落命令行。
- **stopped 短路探测**：内核监听表无人监听引擎端口即直接判 Stopped，不发 TCP connect（根治加速器/WFP 丢 SYN 导致 600–868ms 假超时，stopped 探测降到 1–2ms）；`tcp_connectable` 同走内核监听表。
- **超时清理竞态修复**：超时 taskkill 全程持 `op_lock` 执行，杜绝释放锁后误杀新一轮重试拉起的引擎。
- **急停降级通道**：软上限 96 外连接不拒绝（走 3s 短读头超时照常分发），硬上限 192 才 503，慢连接洪峰下 `/api/stop` 仍可用。
- **`/metrics` single-flight**：并发状态查询同一时刻最多一个上游 metrics 请求在飞。
- **`/api/status` 新增 `enginePid` / `enginePort`**，以及 ≥300ms 非推理慢请求日志。

## 尚未实现（实事求是）

- 分段续写、`admission` 时间预算裁剪、额度镜像、题面校准
- 看门狗自动拉起与异常重启自愈（面板只展示状态；桥被回收靠面板 `ensure_bridge` 拉起）
- 非 `passthrough` 生成剖面（`tools.mode: off` 仅做工具表剥离）

## 回归测试（2026-12-23 固化进仓库）

```bash
cargo test --release --bin local-model-bridge-rs   # 22 项单元测试（含 syswin 内核表实测）
node tests/verify-api.mjs                          # 22 项隔离集成测试（含慢连接洪峰急停 A12、超时竞态 B5）（用 18095/18780 + 假引擎进程树，不碰 8780/8095）
node ../scripts/verify-panel-html.mjs              # 8 项面板 HTML 状态机 VM 测试
# 真引擎在跑时另可跑（项目根）：node scripts/smoke.mjs（实测 23/23）
```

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

生产运行配置是 **`prod.config.json`**（`server.port` 与 `control.port` 均为 **8780**）；桌面面板启动桥与读端口都只用这份文件（2026-12-23 起单一来源）。

工具链装在 `_rust/cargo` 与 `_rust/rustup`（E 盘），GNU target（本机没有 MSVC 的 cl.exe）。

## 验证判据

判据只取在下游：真发请求看回包字节、看 `/health` 自报值、看引擎进程与显存，
不看「编译通过」或「配置读出来对」。
