# HANDOFF.md — 接手先读这一页

> 三份文档的分工：**README 讲设计与目录，PITFALLS 讲踩过的坑（按主题归并），
> 本文件讲「现在什么状态、改哪里、下一步干什么」。**
> 当日的逐轮排查史在 `docs/历史记录-2026-10-22.md`（有取证价值，但结论以本文件与 README 为准）。
>
> 项目根 `E:\local-model-bridge\`｜用户入口：双击桌面 `LocalModelBridge.lnk`（指向 `E:\WorkBuddy-Files\local-model-bridge-panel\LocalModelBridge-RS.exe`）→ 点「启动本地模型」
> → **完全退出并重开 DeepSeek Harness**（它只在启动时读一次配置）。

## 0.18 2026-12-26 兼容层与桌面启停 Rust 深度优化（两轮全量检查 + 真机验收）

**生产已部署**：桥 `rust-bridge/target/release/local-model-bridge-rs.exe`、桌面 `E:\WorkBuddy-Files\local-model-bridge-panel\LocalModelBridge-RS.exe`（均纯 Rust，零新第三方 crate）。
**改前备份**：`_backup/20261226-pre-rust-opt/`（含 exe/源码与 SHA-256 清单）与面板同名 `_backup` 目录。

**修了哪些真问题（全部有实测证据）**：
1. **新增 `rust-bridge/src/syswin.rs`（原生 Win32 内核查询，零 crate 依赖）**：
   - `iphlpapi.dll GetExtendedTcpTable` 直读内核 TCP 监听表替代高频 `netstat -ano` 子进程；
   - ToolHelp32 快照替代 `tasklist` 统计 worker 进程数；
   - API 失败自动回落原 netstat/tasklist 命令行。启停清理循环不再反复创建外部命令进程。
2. **根治病灶级性能问题：stopped 状态探测从 868ms → 1–2ms**：
   - 真机实测发现：本机开加速器（WFP 网络过滤层）时，对**未监听端口**发 TCP connect（含 `connect_timeout`）会被静默丢 SYN，卡满超时（实测阻塞 connect 2.04s、connect_timeout 600ms）。
   - 引擎未运行时 `/health` 每次卡 600ms、`/api/status` 叠加端口检查卡 868ms，导致面板轮询迟钝、看门狗 600ms 超时抖动误判。
   - 修法：`probe_health` 与 `tcp_connectable` 先查内核监听表，无人监听即 100% Stopped 直接短路返回，**不发 TCP connect**；有监听才走 HTTP `/health`。端口释放判断不再受 TIME_WAIT / SYN 丢弃影响。
3. **启动超时清理竞态根除**：原 `watch_start_loop` 超时清理在 `drop(op_lock)` **之后**才 taskkill，用户紧接重点「启动」时旧清理会误杀新拉起的引擎。改为**全程持 `op_lock` 清理完再放锁**。
4. **急停防饿死**：原超 96 连接直接 503（包括 `/api/stop`）。改为软上限 96 外走 3s 短读头超时降级通道照常处理、硬上限 192 才拒连；110 个半开慢连接洪峰下 status/stop 实测仍 200 正常。
5. **`/metrics` single-flight**：`MetricsCache` 加 `refreshing` 标记，并发轮询同时最多只有 1 个上游 metrics 请求在飞，其余直接吃缓存；引擎 stopped 时不读旧 metrics。
6. **`/api/status` 新增 `enginePid`（真实监听引擎端口的进程 PID，内核表直读）与 `enginePort`**：不再让前端拿桥 PID 冒充引擎 PID；新增慢请求（≥300ms 非推理）日志便于诊断。
7. **桌面面板秒开 + 看门狗自愈**：
   - 原 `ensure_bridge` 在主线程同步阻塞最多 3s 才建窗、再固定 3s 后 Show（最坏 6s 无窗口）。改为先建窗立即显示（WebView 深色背景不闪白），后台线程异步拉桥；8798 控制端点与 token 建窗后即就绪。
   - 新增**桥看门狗**（`LMB_PANEL_WATCHDOG=0` 可关）：每 3s 用 **HTTP GET /health 200**（不再是裸 TCP connect）判活，连续 2 拍失败自动拉起桥进程；60s 窗口内最多自动拉起 4 次限频。**只拉桥进程，绝不主动拉起模型引擎**。
   - 面板 spawn 桥时把 stdout/stderr 落盘到 `rust-bridge/logs/bridge-stderr.log`（修 GUI 拉子进程报错无影无踪的问题）；`post_local_control` 严格校验 HTTP 200（不再只看收到字节）；面板日志加 2 MiB 轮转。
   - 前端 `desktop/index.html`：状态栏显示真实引擎 PID / 端口号；桥不可达时禁用必失败的「启动」按钮并提示看门狗自愈中，桥恢复后下一拍自动恢复可点。

**验收结果**：
- 第 1 轮（隔离，不占显存）：桥单测 **22/22**、隔离集成 **22/22**（新增 A12 慢连接洪峰急停、B5 超时清理+立即重试 5 轮零误杀）、面板 Rust 单测 **3/3**、面板窗口与看门狗隔离实测 **5/5**（窗口 522ms 可见、杀桥后自动拉起新桥、二次双击单实例保持 1、token close 164ms 退出）、面板 HTML VM **8/8**（新增 P7/P8）、Node 纯逻辑自检 **225/225**。
- 第 2 轮（真机端到端）：双击桌面 lnk 自动拉面板与桥；模型加载 running 且 contextSize 取实测值；非流式返回「1 + 1 = 2。」、SSE 87 帧正文「1 2 3」+[DONE]；杀桥后看门狗自动拉起新桥（19116）且**原引擎 PID 15368 不变继续 running**、`/api/status` 均值 **3ms**；停止 1.96s 后端口释放、basalt=0、显存回基线（最终 1586 MiB）；关面板 69ms 退出；Harness / WorkBuddy 配置文件 SHA-256 与基线一致。
- ⚠ 环境如实说明：当前机器开着抖音（~1.4 GB）与加速器后台，可用物理内存约 6 GB，生产原 196,608 全量配置触发 Basalt 自身 `--ram-reserve-mib 2048` RAM guard（`RAM ran out loading, ~1000 MiB free`）保护性退出；真机推理验收在未改生产配置文件的临时降配参数（context 32768、ram-reserve 1024）下 23.5s 加载通过。关掉抖音等大内存软件后，生产原配置即可正常加载。

## 0.17 2026-12-23 23:xx 启停/面板/桥审计系统修复（隔离 20/20 + 面板 6/6 + 真机 13/13）

**原文件与二进制回滚备份**（各含 SHA-256 清单）：
- `E:\local-model-bridge\_backup\pre-audit-fix-20261223-2245\`
- `E:\WorkBuddy-Files\local-model-bridge-panel\_backup\pre-audit-fix-20261223-2245\`

**修了哪些真问题（全部实测复现→修复→复测通过）**：
- 生命周期（`rust-bridge/src/main.rs`）：不再把 `engine_pid` 只存内存导致桥重启后 start 重拉、stop 谎报已停；`op_lock` 串行化 spawn/stop + `gen` 代际在锁内复查根除孤儿竞态；stop 按 PID 树 + netstat 监听表 PID + `workerImage` 清理并用端点表/进程数外部验证；`/api/start` 纯内存毫秒受理（隔离均值 1.4ms）；`/api/status` 新增 `starting`/`lastError`/`endpoints.engine`。
- 工具与配置契约：`tools.mode/keep/deny` 在分派点真过滤（未命中策略仍原字节转发 body；`json.rs` 补 UTF-16 代理对合并不丢 emoji）；`maxConcurrent`/`requestBodyLimitMb` 生效；实测上下文改读 Basalt `/health` 顶层 `max_context`，`contextDowngraded` 不再写死 false；503 `starting` 与 chunked `/health` 不再误判 `stopped`；`MetricsCache` 失败保留上次值且不跨锁发请求；日志启动轮转 + `/api/log` 尾部 seek 读取。
- HTTP 与跨站安全（`http.rs`）：入站读写超时、header 32KB / body 上限 / 并发连接上限 96；请求/响应 chunked、Expect 先回 100 且上游剥 Expect、上游 1xx 跳过、流中途错误只关流不拼 502；白名单 Origin 校验（外部 Origin 一律 403，CORS 回显不返 `*`）；`types::Context` 保留 Io source 链。
- 绑定与黑框：`binding.rs` 的 `where.exe`/`node` 与 `main.rs` 全部 `taskkill` 补 `CREATE_NO_WINDOW`；绑定动作互斥 + 30s 超时；优先找项目自带 `runtime/node/node.exe`。
- 面板与唯一 HTML（桌面面板工程 + `desktop/index.html`）：
  - **唯一 HTML** 是 `desktop/index.html`（桥 `/` 直接发它）；面板 `build.rs` 构建时复制进 `OUT_DIR` 内嵌，不再维护第二份 `panel.html`（仓库里 `src/panel.html` 只是构建源副本）。
  - iframe 只在进入 running 时加载一次（不再每 30s 重载闪烁），URL 取 `endpoints.engine`；按钮态完全跟服务端 `starting/lastError`（启动失败下一拍立刻恢复可点，删掉 120s 假锁死）；绑定超时改 35s 匹配后端 30s；轮询断连不再误清进行中动作的 `busy`。
  - 8798 端点改随机 token 路径 + `POST` 精确匹配 + 1.5s 读超时 + 按连接独立线程（上限 16）：网页 `<img>/close` 无效（404），半开慢连接下 minimize 实测从 **1507ms → 1ms**；token 落 `state/webview2-panel/panel-token.txt` 供第二实例 `/activate` 使用——最小化后再双击桌面快捷方式恢复原窗口（实测 IsIconic 1→0、进程数仍 1）。
  - `ensure_bridge` PATH 拼真实当前 PATH（修掉字面 `%PATH%` 传给子进程环境块不展开的坑）；读端口改读 `prod.config.json`；去掉每次启动写 3+ 次的 `panel-border-diag.log`；`OpenPath` 改 `explorer.exe` 不经 `cmd /C start`。

**验收数值（真机）**：
- 隔离回归 `rust-bridge/tests/verify-api.mjs` **20/20**（含 8 轮 start 后立即 stop 连击零孤儿、桥重启后 start/stop 未跟踪进程树、Expect/chunked/流中途 RST/CSRF/工具与 emoji）；面板 VM `scripts/verify-panel-html.mjs` **6/6**；`cargo test` 桥 **20/20**、面板 **1/1**。
- 真机：UI 启动到 running **24.7s**；`/health.contextSize` = 引擎 `max_context` = 196608；JSON/SSE 推理正文非空 + `[DONE]`；原 `scripts/smoke.mjs` **23/23**；运行跨 30s `iframe` 额外重载 **0 次**；只杀桥引擎存活 → 新桥上原窗口自动重连 → 外部 Origin stop 403 无效 → 点真实停止按钮 **0.36s** 后 basalt 0、8095 关闭、显存回基线（~1.58GB）；点真实 X 按钮 **139ms** 退出且关窗不停桥。验收完已恢复原状（桥与模型均未运行，Harness/WorkBuddy 绑定保持原值）。
- 截图：`E:\WorkBuddy-Files\local-model-bridge-panel\logs\audit-fixed-{stopped,running,after-stop}.png`。

**仍保留的边界**：`workerImage: basalt.exe` 补刀按镜像名清理（同机只跑一个 Basalt 实例假设不变）；`authToken` 依 `schema.mjs` 约定服务侧不校验 Bearer（只挡浏览器跨站 Origin）；分段续写/admission 裁剪/看门狗自动重启仍属 Node 桥未迁移功能。

## 0.16 2026-12-20 10:58 生产引擎参数 `--vram-reserve-mib` 700→448（提速 52-77%）

**改了 `rust-bridge/prod.config.json`**：`--vram-reserve-mib` 从 700 降为 448（Windows 下限 256）。
原配置备份 `rust-bridge/_backup-prod-before-vram.json`（回滚拷回即可）。

依据：联网查 Basalt 0.7.3 文档 + 社区实测，因果链 = 降 reserve → 显存腾给专家缓存 →
热专家从 SSD 进 VRAM → 命中率上升 → 速度翻倍。本机原值 700，8GB 卡有空间。

**实测**（reasoning=high 全程保留、抖音开着、warmup 稳态）：专家槽位 2052→2449(+19%)、
VRAM 专家 1.9→2.3 GiB、SSD 7.6→7.2 GiB；1024 输出 47.2→71.9 tok/s(+52%)、
2048 输出 50.9→90.3 tok/s(+77%)；命中率 84%→91-93%；连续 3 次 73/77.7/70.6 稳定；
显存余 562 MiB 未触发分页。上下文 115→44,845 tokens 无稳定拐点（40-57 tok/s）。

⚠ 这是 8GB 卡的特定优化；换卡（如 32GB）要反向加大 reserve。
完整报告：`E:\WorkBuddy-Files\local-model-bridge-panel\SPEED-EXPLORATION.md`。

## 0.15 2026-12-20 02:39 生产桥 `/api/start` 改异步受理（已编译转生产）

**改了生产桥 `rust-bridge/src/main.rs`**（影响所有调用 `/api/start` 的客户端，纯 std、仍零依赖）：
- 旧行为：`/api/start` 同步等 `/health.loaded`（最长 ready_ms=15 分钟），请求线程挂住；
  前端面板只能 fire-and-forget + 轮询规避。
- 新行为：收到即 CAS 抢 `starting` 锁 → spawn 后台线程执行实际启动 → **立即返回 200「已受理」**；
  重复 POST 幂等返回「已在后台进行中」，不重复 spawn 引擎。
- `start_gen: AtomicU64` 代际：start/stop 递增，后台等待循环检测变化即放弃 → stop 能取消旧等待；
  `starting` 锁只在代际最新时清，防旧线程误清新一轮。
- `engine_child: Mutex<Option<Child>>` + `try_wait()`：引擎进程提前退出（RAM 不足）快速失败、释放锁，用户能重试。
- 配套（同会话早些时候）：`panel_status_of` 补真实 pid/uptime/ageSec/lastModel（原来写死 null），
  对齐 Node 桥 inspect.payloadOf 契约。

**实测**：POST /api/start 返回 0.005s（旧 20s~15min）；状态 loading→running 正常；真实推理请求成功；
stop 后立即 start 0.006s 受理；stop 取消后台等待 1s 内放弃。桥单测 11 项全过。
生产 exe 已重编译：`rust-bridge/target/release/local-model-bridge-rs.exe`（1,047,040 B）。
⚠ 前端（推理客户端）无需改：/api/start 的成功语义仍是 200 + ok:true，只是不再等待引擎就绪——
判定引擎是否可用请轮询 `/api/status.state`（running=可用）。

## 0.14 2026-12-20 00:xx 桌面面板用 Rust 重写（独立交付，不替换桌面 exe）

用户要求「把桌面的 LocalModelBridge 用 Rust 重写」并澄清「尽可能在 Rust 上还原原面板」。
查清：桥层（本目录 `rust-bridge/`）已 Rust 化并转生产，唯独 §0.3 列的「桌面启停 GUI 重写」
（可选二期）未做——桌面的 87 MB exe 是 Node SEA + Electron 空壳。本次把它做了。

**交付在独立目录**：`E:\WorkBuddy-Files\local-model-bridge-panel\`（跨会话共用根目录只碰自己建的）。
- `LocalModelBridge-RS.exe` 820 KB（原 87,207,936 B，**缩小 103×**）+ `WebView2Loader.dll`（同目录必需）。
- 方案：Rust + wry 0.53 + tao 0.34，系统 WebView2 Runtime 159.x；内嵌原 `desktop/index.html`，
  初始化脚本注入同名 `window.bridge`（controlPort 返回 Promise，minimize/close/openPath 走 IPC），
  HTML 只补 `app-region` 属性。业务逻辑不复制，全走桥 8780 的 `/api/*`。
- 从 `bridge.config.json` 读 server.port（不写死）；WebView2 数据落 `state/webview2-panel/`（不写 C 盘）；
  单实例锁 8799。
- 实测：渲染 1:1（`logs/panel-rs-shot.png`）、bridge 取到真实桥状态、无边框 1280×820、
  单实例、WM_CLOSE 干净退出、内存 ~24 MB。**未替换桌面原 exe**（按约定并存，用户确认后再换）。
- 未完全验证：引擎运行时 iframe 官方表盘（验证时 basalt 加载后退出、8095 未起，属桥层/引擎问题非面板）；
  按钮真实点击（无 UIA 库）。细节见该目录 README。

**工具链坑**（换项目复用）：GNU target + wry 缺 `dlltool.exe` → 从 MSYS2 binutils 2.44 解出放 PATH；
MSVC target 缺 Windows SDK import lib 走不通。详见用户级 PITFALLS.md §A。

## 0.13 2026-12-19 20:52+ 桥被回收后启动失败的自愈改进（最新）

用户截图「启动本地模型失败」：`控制面不可达` + `start 失败: Failed to fetch`。
现场：桥/引擎/窗口进程全 0，端口 8780/8095 全 down；业务日志最后是 19:55:40
一次代理失败（客户端断连，正常），**没有崩溃堆栈** —— 是会话结束时宿主回收
后台任务把长驻进程全清了（与历次 exit 127 通知同源），不是代码缺陷。

恢复：重启桥 pid 4552 → `/api/start` 拉起引擎 pid 22420、192K、200/200；
重开窗口，state=running、Harness 已绑、WorkBuddy 1 条、显存剩 968 MiB。

**顺带修掉真正的可维护性缺陷**：桥被回收后窗口一直卡「控制面不可达」，
用户点启动只拿到英文 `Failed to fetch`，只能靠重开窗口。
- `desktop/index.html` 的 `tick()` catch 改为「等待重连 / 控制面不可达 /
  桥未运行·每 2 秒自动重试或双击桌面 LocalModelBridge.exe」。tick 本就每 2 秒轮询，
  桥一回来就自愈，不必手动重开窗口。
- `action()` catch 把 `Failed to fetch` 翻译成中文引导，其它错误保留原文。
- 验证：JS 语法 OK；真实 DOM（桥在）state=running、按钮态正确；死端口探针
  （桥不在）显示「等待重连 / 控制面不可达 / 每 2 秒自动重试」、
  start.disabled=false（不锁死）；`smoke 23/23`。

## 0.12 2026-12-19 19:29+ 穷极代码优化：类型安全与错误链

用户要求「穷极知识的最优雅代码优化」。这次不是修 bug，是类型系统层面的重构。
标尺：**让非法状态无法表示、让错误可组合、让单位不可混用**。

**新增 `src/types.rs`（领域类型地基）**：
- `BridgeError` enum（`Invalid` / `Io` / `Upstream`）实现 `std::error::Error` + `source()`，
  IO 错误保留 source 链（旧代码 `map_err(|e| e.to_string())` 把链降级成字符串）；
  `Context<T>` trait 支持 `.context("读配置")` 加上下文。
- newtype `Port` / `Mib` / `Tokens`：`Port::from_f64` 校验 0–65535 且整数，杜绝
  「引擎端口当配置端口」和截断；`Mib::from_bytes` 统一字节→MiB 换算；
  `Tokens` 统一上下文/输出/已生成数。三者互不 convertible。
- `EngineState` enum（`Stopped`/`Loading`/`Running`）替代三处字符串比较，
  `from_health` / `from_health_json` / `as_status` / `as_panel` 集中映射。
  「端口不通误报 loading 导致启动按钮灰死」这类 bug 在类型层面不可能再发生。

**迁移**：
- `config.rs`：端口字段 `Port`、token 字段 `Tokens`、`load()` 返回 `BridgeError`，
  越界端口被拒绝而非静默截断。
- `state.rs`：`engine_state()` 一次探测返回 enum；`engine_ready` / `health_of` /
  `panel_status_of` 全用 enum 映射；显存/内存用 `Mib::from_bytes`。
- `http.rs`：全部 `Result<_,String>` → `Result<_,BridgeError>`，`map_err(|e| e.to_string())`
  全部去掉，IO 错误经 `?` 自动转 BridgeError 保留 source。
- `main.rs`：删掉本地旧 `BridgeError`（与新类型冲突），统一用 `types::BridgeError`。

**取舍**：`json.rs` 保留 `String` 错误——它是通用 parser，格式错误带位置信息用 String
最直接，在 http.rs 边界 `map_err(BridgeError::Invalid)` 转成领域错误。过度类型化反而降低可读性。

**验证**：`cargo test 11/11`（新增 4 个类型测试：三态判定、端口越界、MiB 换算、Error trait）、
`smoke 23/23`、微基准无退化（parse 84.2µs / serialize 52µs / status 4.9µs，
与重构前同口径）、health/status 契约全对、绑定端点通、真实窗口重开正常。
exe 1014 KB（+7 KB 来自类型与错误代码）。服务保持运行。

## 0.11 2026-12-19 19:20+ 修桌面窗口「隔几秒闪一下」

用户报「exe 每隔几秒闪一下，正在用」。根因定位（只读观察，未打断用户窗口）：
- 4 个 electron 进程从 19:12 起没重启 → 不是进程崩溃。
- 状态轮询 10 次全 `running` → 不是我的桥抖动导致 iframe 隐藏/显示。
- **真因**：桌面嵌的 Basalt 官方 stats 页通过 `api/state/stream` 收状态，
  每条 payload **23 KB**（含 slots 的 accept_pos/accept_hist 等），每 ~700ms 一条；
  `app.js` 的回调 `M=data; draw()` 每条都整页重绘（drawHero+drawExperts+drawTabs+
  drawReq+drawHw）。长输出时渲染进程 CPU 从 406→485→750 秒（~44% 单核），
  掉帧表现为「闪」。**是 Basalt 官方 UI 的性能问题，不是桥**。

修法（用户明确选「改官方 UI 源码」）：
- 备份 `web/app.js.before-flicker`（同目录 `_backup/optimize-2026-12-19/`）。
- `app.js` 的 `connectState` 回调加 `schedDraw()` 节流：数据照收（M 实时更新），
  整页 `draw()` 最多每 2 秒一次；offline/locked 时清 timer 并立即响应。
- 引擎静态文件实时读，无需重启；iframe 最多 30 秒自动重设 src 加载新版，
  重开窗口可立即生效。

**验证**：`app.js` 语法 OK、`/web/app.js` 已含 schedDraw；新版页面正常渲染
（`logs/panel-no-flicker.png`：34.1 tok/s、专家图例、请求表全在）；
长输出期间渲染进程 CPU 8 秒仅涨 0.25 秒（~3%），对比旧版同期 44% 单核。
⚠ 坑：引擎静态资源路径是 `/web/app.js` 不是 `/app.js`（后者返回 not found）。

## 0.10 2026-12-19 19:06+ 剩余显存/内存显示 + 绑定层重构 + 速度假象定位

用户三项反馈：① 表盘加剩余显存/内存；② 输出/表盘 tok/s 个位数（「测试不周」）；
③ 系统性重构这几轮的补丁代码。

**① 剩余量显示**：
- `state.rs::panel_status_of` 新增顶层 `ram` 字段（used/total/freeMb，free 现算，读不到 null）。
- `desktop/index.html` 标题栏加两个徽标「显存 1.0G / 内存 3.9G」，数据取 `vram.freeMb`
  / `ram.freeMb`，<1G 显存 / <2G 内存变琥珀色。真机 DOM 验证数值正确。

**② 速度个位数——定位为测试副作用，非产品 bug**：
- 用户选「表盘 tok/s + 实际输出 tok/s 都是个位数」。实测直连引擎 47.3 tok/s、
  requests 里 40.1/47.3/87.9 全正常，官方表盘 `dec-v` 显示 35.5 tok/s。
- 根因：我反复 stop/start 引擎做按钮验证时，**被取消的请求产生极低 decode_tok_s**
  写进引擎 `requests[0]`，官方表盘直连 8095 照单全收（`drawHero` 取
  `reqs.find(x=>num(x.decode_tok_s))`），于是显示个位数。引擎 `history.tok_s` 尾部
  也有 0 采样，曲线掉到 0。桥的 `/health.engine` 已过滤 0 采样，但官方 iframe 不走桥。
- 结论：不改引擎上游源码；正常使用时不会出现。文档记档，避免下次误判。

**③ 系统性重构（消除补丁痕迹）**：
- 新增 `src/binding.rs`：把散在 state.rs/main.rs 的绑定逻辑收敛成一个模块
  （BindingState 读状态、find_node、run 执行 CLI、路径解析）。
- `config.rs` 加 `home_dir()`（原 state/main 各写一份）与 `project_root` 字段
  （原 `cfg.root.parent()` 到处调）。明确 root=配置目录、project_root=项目根。
- `main.rs` 删 `find_ui`/`find_node`/`run_binding` 三个补丁函数（65 行），
  改用 `binding::run` + `cfg.project_root`。
- `state.rs` 删重复的 home_dir/binding_state，改用 `BindingState::read/harness_json/workbuddy_json`。
- 验证：`cargo test 7/7`、`smoke 23/23`、绑定端点往返 PASS、基准无退化
  （JSON 解析 94→81.6 µs）。服务保持运行。

## 0.9 2026-12-19 18:53+ 恢复 Harness / WorkBuddy 绑定功能

用户报「接到 DeepSeek Harness 和 WorkBuddy 的功能怎么没了」。根因：Rust 桥转生产时
`panel_status_of` 把 harness/workbuddy 硬编码成 `available:false`，界面据此把按钮灰掉；
`/api/bind` 等端点也没实现。**逻辑本身没丢**（Node 的 harness.mjs / workbuddy.mjs 完好，
WorkBuddy 的 models.json 条目一直在），只是桥没暴露。

修法（单一真相源，不在 Rust 里复制绑定逻辑）：
- `config.rs` 加 `harness_route_id` / `harness_display_name` / `workbuddy_images`。
- `state.rs` 加 `binding_state()`：读 `~/.dsh/profiles/desktop/cordis.patch.yml`
  判 registered（providers 有 routeId）/ active（agent-default-model.provider==routeId）；
  读 `~/.workbuddy/models.json` 数 `_bridge` 条目。替换硬编码的 false。
- `main.rs` 加 4 个端点 `/api/bind|unbind|bind-workbuddy|unbind-workbuddy`，
  内部 spawn `node bin/control.mjs <cmd>` 复用现成实现。`find_node()` 先 `where.exe node`
  再 fallback 到 `~/.workbuddy/binaries/node/versions/*/node.exe`（桥进程 PATH 被引擎配方覆盖）。
- `desktop/index.html` 放开 WorkBuddy 按钮（原写死 disabled）、按钮文案随状态切
  （绑定/解绑、接入/移除）、成功提示显示 CLI 的 lines（含「请重开 Harness」）。

**踩坑**（三个，都是路径/环境问题，逐个实测定位）：
1. `Command::new("node")` 在桥进程里 program not found —— 桥的 PATH 是引擎配方，不含 node。
2. `current_dir(cfg.root)` = `rust-bridge/`，CLI 在错误 cwd 下读到另一份默认配置，
   行为不一致（说「未处于绑定状态」但 patch 里是绑着的）—— 必须用项目根（cfg.root 的父目录）。
3. 脚本路径同样错：`cfg.root/bin/control.mjs` 不存在，要用 project_root/bin。

**验证**（真实端点 + 真实文件）：bind → `ok:true`、patch 写入 `provider: local-35b`、
状态 active/registered 都 true；unbind → 状态 false；WorkBuddy unbind/bind 往返
total 1→0→1；真实 DOM 按钮「解绑 Harness」「移除 WorkBuddy」均 disabled=false；
`smoke 23/23`、`cargo test 7/7`。服务保持运行。

## 0.8 2026-12-19 18:47+ 修启动按钮灰色死锁（两轮，最新）

用户报「启动模型按钮灰色的，启动不了」，截图显示「正在加载 + 引擎未运行 + 全部按钮灰」。
**两个独立根因**，第一轮只修了一个，被用户截图打回后补修第二个：

1. **状态契约 bug（后端）**：`state.rs::health_of` 把「引擎完全没起（8095 端口不通）」
   也报成 `status:"loading"` → `panel_status_of` 映射 `state:"loading"` → 界面
   `btnStart.disabled = ... || s==='loading'` → 引擎没跑时启动按钮永远灰。
   修法：三态对齐 Node `src/status.mjs`：端口不通→`stopped`、端口通未 loaded→`loading`、
   loaded→`ok`（改 `health_of` 的 status 计算）。
2. **fetch 悬挂锁死（前端，真正让按钮全灰的元凶）**：`desktop/index.html` 的 `action()`
   里 `fetch` 没有超时——桥进程被 kill / 请求悬挂时，Promise 永不 resolve，`busy`
   集合不清空，`lockAll()` 把所有按钮永久锁灰。用户截图正是这个状态。
   修法：加 `fetchJSON(path, init, timeoutMs)` 用 `AbortController` 超时（启停 8 s、
   状态 5 s）；`tick()` 的 catch 里 `busy.clear()` + 显式放开按钮；加载态
   文案区分（`offlineTitle/offlineSub`），且 loading 时停止按钮可点（唯一取消手段）。

**验证**（真实 Edge DOM，不是配置回读）：
- running：启动 disabled=true / 停止 disabled=false
- stopped：启动 disabled=**false** / 停止 disabled=true / offline=引擎未运行
- 桥失联（file:// 探针落 catch）：启动 disabled=**false** / 停止 disabled=true → busy.clear 生效
- `/api/start` → 引擎 pid 6724、192K、显存 7,041 MiB、state=running；`cargo test 7/7`

**根因教训**：① 状态机「不存在」与「初始化中」必须分开报；② 任何持有「锁」（busy/
loading 标志）的异步操作都必须有超时兜底，否则一次悬挂就永久锁死 UI。

⚠ 排障踩坑：`--dump-dom` 用 `/data-s="..."/` 正则会先命中 CSS 选择器文本
（`[data-s="running"]`），误报状态。必须匹配 `<header id="stateBox" ... data-s="...">`。

## 0.7 2026-12-19 18:40+ Rust 桥代码级重构

用户澄清「集大成者」= **代码级最优解**，不是物理上合并 exe。撤销单 exe 合并，
把 `rust-bridge/` 1036 行重写为地道、零依赖、可验证的 Rust。exe 997 KB（原 1005 KB）。

**改了什么**（五个模块全重写）：
- `json.rs`：序列化从「每层 collect+join」改成递归单次写入一个 String（无中间 Vec）；
  解析加无转义零分配快路径 + 深度保护（MAX_DEPTH=64）；加 `get_path` / `num_opt`；
  `Display` 实现；补 5 个单测（含控制字符转义、深嵌套攻击）。
- `http.rs`：`read_line` 逐字节读替掉 `BufReader::new(&mut TcpStream)`（消除预读吞掉 body
  的隐患）；vectored write（头/body 一次系统调用）；响应头按字节过滤不转 String；
  `reason_of` 补全状态码；`Request::route()` 统一去 query。
- `state.rs`：全局 `static Mutex` 缓存改成 `MetricsCache` 归属 App；`health_of` 里
  metrics 只取一次显式复用；`engine_shape` 提为纯函数可单测；空 metrics 全给 null 不 panic。
- `main.rs`：`handle_front`/`handle_control` 两套逐行重复合并为单一 `dispatch` 路由表；
  引入 `BridgeError` 带上下文、替代裸 String；日志句柄缓存（不再每行 open/close）；
  UI 静态资源向上找三级目录（修掉配置在 `rust-bridge/` 子目录时 `/` 报「界面文件缺失」）。
- 新增 `src/bin/bench.rs` 微基准（样本 `_rust/metrics-sample.json`，14.6 KB 真实引擎数据）。

**实测判据**（同口径前后对比，取下游）：
| 项 | 重构前 | 重构后 | 提升 |
|---|---|---|---|
| JSON 序列化 | 217.3 µs | 49.8 µs | 4.4× |
| engine_shape 序列化 | 11.4 µs | 2.4 µs | 4.8× |
| status 拼装+序列化 | 13.9 µs | 4.8 µs | 2.9× |
| JSON 解析 | 122.5 µs | 94.2 µs | 1.3× |

`cargo test` 7/7、`smoke 23/23`（SSE 逐字节流 / 工具调用 / 多轮闭环 / 空消息 400 /
`/v1/models` 报实测 196608 全过）；真机 Edge 截 `logs/panel-refactored.png`
显示官方表盘 47.0 tok/s、蜂巢、请求表全通。「拿来用」——桥保持运行（pid 见 tasklist），
192K 引擎 + 桌面窗口都在，服务不停。

**回退**：停 Rust 桥后 `node bin/control.mjs start` 回 Node 桥。生产配置
`rust-bridge/prod.config.json`（server=control=8780）。

## 0.6 2026-12-19 18:35+ 桌面面板改用 Basalt 官方 stats 页

用户反复否掉自绘表盘（「你还是理解不了」），要求从 GitHub 拿现成炫酷表盘总览。
关键发现：**参考图就是 Basalt 引擎自带 stats 页**，源码已在本机
`E:\local-models\basalt-0.7.3\serve\web\`（`index.html` 的 `section.hero` + `app.css` 67 KB +
`app.js` 87 KB），引擎日志一直写着 `stats http://127.0.0.1:8095/`。无需下载。

- 桌面 `desktop/index.html` 整个换成：上方 38px 自绘标题栏（状态/模型/本地请求/窗口按钮）+
  中间 `<iframe src="http://127.0.0.1:8095/">` 嵌官方表盘 + 下方启停控制条。
  引擎没跑时 iframe 隐藏，显示「引擎未运行」提示；`s==='running'` 才加载，30 s 内不重复刷。
- 官方页无 `X-Frame-Options`，可嵌；iframe `sandbox="allow-scripts allow-same-origin"`。
- 窗口 1120×620 → 1280×820（`desktop/main.cjs`），容纳官方三栏 hero + 详情面板。
- 备份 `index.html.before-official-embed`；JS 语法校验通过；真机截图
  `logs/panel-official-live.png`（DECODE 23.8 tok/s、四色专家图例、请求表全是引擎原生数据）。
- 启停/接入按钮仍走 Rust 桥 8780 `/api/*`；绑定端点 Rust 桥未实现，按钮灰掉并带说明。

## 0.5 2026-12-19 18:20+ 呼吸灯状态机 + Rust 桥转生产（最新）

### 蜂巢：逐格独立、严格原路折返（用户连报三次，以此为准）

用户要的节律：`off(全黑等待) → up(渐亮) → hold(维持高亮) → down(原路渐暗) → off`；
**变暗途中被抽中 → 从当前亮度沿原路折返变亮**（不是归零重亮），没抽中才一路暗到全黑。
三个来回纠错对应三个真问题：① 全局同步正弦 ≠ 逐格独立；② 重亮脉冲瞬间跳到 1（帧间 0.43）；
③ 去程 0.012 / 回程 0.014 不对称，半亮处折返走得不是原路。现统一为 **±0.018 同速**，
hold 2–3.5 s，抽样间隔 1.6 s，抽中概率热点 .95 / 驻留 .55 / SSD .15。
`honeyLoop` rAF 每帧写 opacity（0 = 全黑，底网独立一层保持可见）。
判据 `check-shuffle.mjs`：渐亮 .94 s → 维持 1.2 s → 半亮 .640 折返到 .658 → 未抽中暗到 0，
帧间最大 .018、无跳变、去程回程同速。真机截图 `logs/panel-roundtrip.png`。

### Rust 桥已转生产默认

- 桌面 `desktop/main.cjs` 不再内嵌 Node 控制面，`controlPort` 直指前门 8780；
  所有 `/api/*` 与 `/` 已合并进 Rust 桥的 8780，并加 CORS 头供 file:// 界面取数。
  生产配置 `rust-bridge/prod.config.json`（8780/8781 同端口，不再单起控制面）。
- 补上两条 smoke 缺口：`POST /v1/chat/completions` 空 messages 返回 400；
  `GET /v1/models` 同时给 `max_model_len` / `context_window` / `meta.n_ctx` 三种读法。
- **smoke 23/23 全绿**（Rust 桥驱动），`check-shuffle` PASS。
- `bridge.config.json` 与 `models.json` 已同步 196608 上下文 / 49152 输出。

### 上下文高速上限（实测，不是配置值）

| 档位 | 藏针 | prefill | 判定 |
|---|---|---|---|
| 131,072 | 73,490 tok PASS | 1,627 tok/s | 高速 |
| **196,608** | **173,248 tok PASS** | **1,606 tok/s** | **高速上限，定为生产档** |
| 262,144 | 239,136 tok PASS | **424 tok/s**（掉速 74%） | 能跑但不再是高速，不采用 |

256K 掉速伴随专家命中从 48% 跌到 20.9%、TTFT 564 s。用户要「高速最大值而非数额最大值」，
故取 192K。输出额度保持 49,152（短题面 42–50 tok/s、长题面 18–20 tok/s 是物理边界，
数字再拉大只会撞客户端超时，不会更高速）。

## 0.4 2026-12-19 17:16+ 蜂巢同步修复 + Rust 兼容层内核（最新）

### 蜂巢：固定位置 → 随机位置 + **全体同步**呼吸

用户报「边缘和内部不是同步亮起来的，就不能老老实实搞随机呼吸灯吗」。
先前每个格子各自随机取亮度，transition 起点不同 ⇒ 边缘与内部错相。现改为
**每轮只生成一个全局目标亮度**（`.55–.88`），一轮内 162 个格子共用同一个值，
边缘与内部同时亮起、同时暗下；每 1.4 s 重新取一个随机目标值，位置仍随机重排。
删掉单格 glow（那会让某几格先亮）。判据 `check-shuffle.mjs` 5 轮：
同轮亮度种类 = 1（全格同步）、相邻轮亮度不同、亮格重合 8–10/39、比例恒定 24.1%。
顺带把空值占位从 `—`（58px 下渲染成抢眼长横杠）改为 `··`。
真机截图 `logs/panel-sync-breath.png`。

### Rust 兼容层内核（不替换 Node 桥，作为并行可验证内核）

用户要求「把兼容层程序用 rust 重构」。工具链：本机无 cargo/rustc/MSVC，
下载 rustup-init 到 `_rust/`，`CARGO_HOME/RUSTUP_HOME` 都设在 `_rust/`（E 盘），
`--default-host x86_64-pc-windows-gnu`，装到 rustc 1.100.1。**零外部依赖**（不引 serde_json/tokio）。

项目 `rust-bridge/`（993 KB release exe，对比 Node SEA 84 MB + Electron 269 MB）：
- `json.rs` 手写 JSON 解析/序列化；`config.rs` 剖面叠加与 argv 渲染；
  `http.rs` std HTTP/1.1 + 原字节代理（响应头原样 + `io::copy`，chunked/SSE 不解析）；
  `state.rs` `/health.engine` 字段搬运（速度不重算）；`main.rs` 前门 8780 + 控制面 8781 + 启停。
- 已实现并实测：JSON/SSE 转发、请求计数、`/health`、`/api/status`、
  `POST /api/start`（等 `/health.loaded` + `CREATE_NO_WINDOW`）、`POST /api/stop`（进程树 + 镜像补刀）。
- **未实现**：Harness/WorkBuddy 绑定、分段续写、时间预算准入与裁剪、看门狗、工具表收窄。
  ⇒ **不切换默认路径**，Node 桥仍是生产路径；Rust 桥用独立配置 `rust.config.json`（8782/8783）并存。

验证（判据只取在下游）：`cargo test` 3/3；双桥同请求对比
`node rust-bridge/verify-rs.mjs` PASS（两边 JSON/SSE 都 200 + finish=stop + [DONE] + 正文）；
Rust 桥独立启停：start 后 basalt 2 进程、显存 7,059 MiB、`/health.loaded=true`，
stop 后 basalt 0、显存回 1,363 MiB。Node 桥 `selftest 225/225` 未受影响。

踩坑记档：① `argv_of` 两次写错取值层级（先把 `serve` 当完整配置取 `model.serve.argv`，
再改成对 `serve.get("argv")` 数组取 `argv`），两次都静默返回空 argv，引擎只打 help；
正确写法是 `argv_of(serve)` 内部取 `v.arr("argv")`。② 从 Git Bash 启动 Rust 桥时 PATH 是
Unix 风格，引擎缺 CUDA DLL 直接退；必须用 Windows 风格 PATH 启动。
③ 代理响应头过滤时若保留上游结束空行又补 `Connection: close`，会出现两个 `\r\n\r\n`，
客户端报 `Data after Connection: close`。

## 0.3 2026-12-19 上下文与输出额度优化（最新）

**用户抱怨**：上下文和单次输出额度不够用；顺带问能否用 Rust 重写优化。

### 查出并修掉的三个真问题

1. **`tools.keep` 用旧 Harness 小写名单，把 WorkBuddy 24 个工具全删光（保留 0/24）。**
   日志里 `⚠ tools.keep 把工具表清空了` 连续出现。现改为 `tools.keep: ""`（不收窄），只在根级
   `tools.deny: "web_search,WebSearch"` 切断计费/本地必败的联网搜索。
   判据：`check-tools.mjs`（备份目录内）WorkBuddy 23/24、Harness 12/13，只少 deny 那一个。
2. **`admission.decodeTps=30 / prefillTps=700` 严重低估本机实测，白砍近一半输出。**
   实测长输出 38–41 tok/s、长题面 prefill 1,420–1,627 tok/s；旧常数在题面 54K 时只给 24,658 token。
   现标定 `decodeTps=40 / prefillTps=1200`，并同步放宽 `timeBudgetSec 900→1260`、`sampling.maxTokens 32768→49152`。
   判据：同题面 54K 从 24,658 → **49,152**（73K 题面仍满额 49,152，100K 给 48,746）。
3. **客户端声明没跟上**：`~/.workbuddy/models.json` 的 `maxInputTokens 65536→131072`、
   `maxOutputTokens 32768→49152`（doctor 报 1/1 一致）。

### 上下文实测（不是配置值）

`--max-context 131072` 与 `model.context 131072` 同改，`/health` 自报 `contextSize 131072`、
`contextDowngraded:false`、`kv.cells 131072`。**73,490 token 藏针通过**（正式配置复测：48.5 s、
prefill 1,627 tok/s、TTFT 45.3 s、`found:true`）；显存 7,029 MiB / 8,151 MiB，余 863 MiB。
比原先 65,536 上限多出约 8K 可用 token，且未触发降级。

### Rust 重写的结论（明确反对重写桥）

- 推理桥是 HTTP/SSE 原字节转发，桥自身开销远小于 38–41 tok/s 的解码与 45 s 的预填；
  **上下文与输出额度由显存 / 专家驻留 / 引擎 / 客户端预算决定，与桥的实现语言无关**。
- 本机无 `cargo`/`rustc`；重写 3,945 行 JS 要引入工具链且不解决用户痛点。
- 唯一有真实收益的是**桌面启停 GUI**：现在是 84 MB Node SEA 启动器 + 269 MB Electron 目录，
  只为一个 560×660 的启停面板（实测启动 0.35–1.37 s）。Rust 单 exe 可降到 1–3 MB、常驻十几 MB、
  启动 <100 ms，且可去掉 `ELECTRON_RUN_AS_NODE` / GPU 进程崩溃那一整类坑。属可选二期，非本次范围。

### 桌面启停表盘改造（同日，用户两次改主意，以此为准）

⚠ 2026-12-12 曾明确要求「不要单独写表盘」（见 §2）；2026-12-19 先要「表盘更多、更高级好看」，
随后给参考图（Basalt/Heretic 三栏大数字 + 橙色面积曲线 + 蜂巢专家图 + 底部硬件条），
并补一条：**「右边的白色太亮了（开了 HDR），改成绿色淡入淡出，同时别调那么亮」**。

- 窗口 `560×660 → 1120×620`（`desktop/main.cjs`），横屏三栏 + 硬件条 + 4 按钮 + 详情折叠 + 日志抽屉，
  默认一屏装下、无右侧常驻滚动条。配置明细 `<details>`（10 项）与看日志默认收起。
- 三栏：`DECODE`（橙色大数字 + 峰值 + 60 点面积曲线）、`PREFILL`（大数字 + 内嵌
  `ELASTIC KV (nvfp4) 131,072` 暗卡）、`EXPERTS`（`10,240 · Top-8` + 蜂巢六边形 +
  驻留/命中/SSD 底行）；硬件条给 GPU/显存/内存/dtype 与看日志。
- 数据全部透传 `/health.engine`（`src/inspect.mjs` 新增 `engine` 字段；`src/engine-metrics.mjs`
  新增 `prefillSource` 标来源），**不重算速度**。三条口径纪律：
  · 峰值取引擎自报各口径最大值（避免「当前 85.5 > 最佳 20.0」的矛盾）；
  · 单点采样画水平橙带，不伪造波动；空闲 0 采样剔除，不把「没在解码」画成 0 tok/s；
  · 预填标「最近一次 / 最佳记录 / 实时采样」，短题面除法不被误读成峰值能力。
- **HDR 柔化（量化定色，不靠感觉）**：白色 `#eef2f8`（对卡底对比 15.68）→ 驻留绿 `#4f9e73`
  （对比 5.43），热点绿 `#86d4a0`（L 68%），辅 lime `#d8f35a → #a0c95e`（对比 14.17→9.24），
  橙色发光降约一半。
- **2026-12-19 16:44 再改：固定位置 → 全体随机呼吸灯**。每 1.4 s 全格随机重排，
  162/162 格每轮都换亮度（驻留 `.52–.88` / 热点 `.78–.98` / SSD `.38–.58`），
  1.15 s `transition` 淡入淡出。驻留格数严格 `round(162 × slots/total)`、热点严格 8 个 ——
  **位置随机但比例不造假**。蜂巢底网拆成独立一层（`#1b2432` 填充 + `#2b3a4c` 描边），
  呼吸只作用在上层彩色格，框框轮廓恒定清晰。判据：`check-shuffle.mjs` 5 轮断言
  （亮格重合 8–10/39、明暗变化 162/162、比例恒定）PASS。
- 修掉的三个真问题：① `render()` 在 `const e` 声明前用了 `e`，TDZ 异常让整个面板停在「连接中」；
  ② 单点曲线文案用 `textContent` 写出字面 `<b>` 标签；③ 启动首帧超时就报「控制面不可达」，
  改为连续 3 次失败才报并带错误原因。
- 启停/接入按钮 ID 与 action 逻辑零改动，**无需重建 SEA**：`desktop/` 与 `src/` 由磁盘实时加载，
  `dist/LocalModelBridge.exe` 与桌面副本 SHA-256 一致（`56d5f857…2222e`）。
- 验证：`selftest 225/225`、`smoke 23/23`、真机截图 `logs/panel-random-breath.png`；
  实测：85.5 tok/s、峰值 85.5、命中 86.8%、显存 6,923/8,151 MiB、内存 10,799/16,177 MiB、
  专家 2,494/10,240 (24.4% 驻留 · 75.6% SSD)、KV 849 MiB 空闲 · 131,072 cells。
  旧版对比图留在 `logs/panel-final-dials.png`、`logs/panel-heretic-style.png`。
- 记档未定位：`node bin/control.mjs restart` 本轮偶发一次 `code=1`（随后看门狗恢复并正常就绪），
  与本轮界面改动无关，下次接手若复现需单独查 `serve.mjs` 退出前的 stderr。

### 验证

`selftest 225/225`（修了用例里写死的 `44000` 超限常数，改为随 `sampling.maxTokens` 推导）、
`smoke 23/23`（含工具调用 / SSE / 多轮闭环）、73,490 token 藏针 PASS、双客户端工具表断言 PASS。
备份在 `_backup/optimize-2026-12-19/`（含原配置、两个客户端配置、试验配置与探针）。

## 0.2 2026-12-12 换代：Basalt + Qwen4-35B-A3B（本轮）

用户要求：**本地模型更新换代** —— 旧的全部删掉，接 Basalt 的 Qwen4-35B-A3B。
旧栈（PolyStrata + Qwen3.5-35B-A3B、ninfer + Bonsai2 27B、独立识图路）已整体下线。

### 换成了什么

| 项 | 旧（已删） | 新 |
|---|---|---|
| 引擎 | KVMem 0.19.1 / PolyStrata（前端 python + `strata-poly.exe`）、ninfer-serve 0.11.0 | **Basalt 0.7.3**（预编译 windows-x64 包，未编译）；三层进程 `basalt.exe serve` → `.venv` python → `basalt.exe --serve` |
| 模型 | Qwen3.5-35B-A3B Q4_K_M（22 GB GGUF）/ Bonsai2 27B 三元（7 GB）/ 27B GGUF 识图 | **Qwen4-35B-A3B STQ 2.500bpw**（24.68 GiB 单文件 `.basalt`，SHA-256 与官方公布值一致） |
| 上下文 | 262,144 | **65,536**（8 GB 档配方 32K，2026-12-12 实测放到 64K） |
| 识图 | 独立 llama-server 剖面 + mmproj | 同一个包里的视觉塔（`--vision dynamic`），不再有第二份权重 |
| 剖面数 | 3 | 1（`qwen4-35b-a3b`） |

删除量约 49 GB（qwen35 22 G、bonsai2 23 G、kvmem 1.4 G、ninfer 1.4 G、kvmem-cache、pr-ptq1-mmv、上游源码）。
`_toolchain/` 保留 —— Basalt 虽然预编译，但 **CUDA 13 运行库就在里面**（`cuda\13.3\bin\x64`）。

### 实测（判据全部取自下游）

| 项 | 数值 | 出处 |
|---|---|---|
| 加载 | 10.8 s 直启 / **23.1 s 经桥**（含等 `loaded:true`） | 引擎日志 `loaded 5.2GiB` |
| decode | **36–40 tok/s**（64K 档） | 桥 `/health.engine.tokS`（引擎自报） |
| prefill | **716.7 tok/s @4,825 token**（6.7 s） | 引擎请求行 `prompt 4825 tokens … 716.7 tok/s` |
| TTFT | 1.34–1.41 s 短题面 / 6.7 s @4.8K | 流式首帧 |
| 草稿 | MTP 接受 232 / 343（67.6%） | 引擎请求行 `drafts accepted` |
| 专家缓存 | 命中 53.6%（87,786 / 163,840） | 引擎请求行 `decode expert cache hit rate` |
| 显存 | 7,147 MiB / 8,151 MiB | `nvidia-smi` + 桥 `/health` |
| 端到端 | `smoke.mjs` 23/23、`selftest` 225/225、绑定层 38/38、WorkBuddy 25/25 | 各脚本自己的汇总行 |
| Harness 真协议栈 | pi-ai 1.3.0：A 组无头必拒、B 组出「就绪」+ 完整帧（start/thinking_delta/text_delta/done） | `verify-route.mjs` PASS |

### 修掉的三个真问题（都不是「换模型顺手改的」）

1. **桥把「引擎列出了模型」当成「就绪」。** Basalt 先注册 `/v1/models`（`status: "loading"`）
   再装权重 —— 实测 `start` 只用 **2.1 s** 就报「已就绪」，而权重还要 20 s，
   那段时间的请求全排在加载后面。判据现在加在**引擎 `/health` 的 `loaded`** 上，
   并把早期那一段 **503 `{"status":"starting"}`** 也算「未就绪」（少了这一段照样提前判过）。
   修完 `start` 实测 **23.1 s** 才报就绪（`src/upstream.mjs` 的 `loadStateOf`）。
2. **`scripts/lib/asar.mjs` 的内容起点算早了 3 字节。** Harness 11-18 升级后，asar 头部字符串长度
   5,671,389 **不是 4 的倍数**，而 Electron 写入侧会补齐到 4 字节边界。后果：抽出来的
   `package.json` 开头是 `}\n}{`，`verify-route.mjs` 抛 `Unexpected token '}'` ——
   看起来像「路由不通」，实际是**解包错位**。改成 `16 + align4(headerSize)` 后 pi-ai 1.3.0 直接 PASS。
3. **停止时按镜像名补刀打不到真正占显存的进程。** 端口在 `.venv` 的 python 上，真正吃显存的是它
   拉起的 `basalt.exe --serve`。剖面加了 `workerImage: "basalt.exe"` 之后：`stop` 完
   `tasklist | grep -c basalt` = **0**，显存从 7,147 回到 **1,365 MiB**。

### 这台机器的硬边界（如实写在前面）

- **内存才是瓶颈，不是显存。** 16 GB 物理内存减去桌面与 WorkBuddy，`ram-reserve-mib 2048` 之下
  只剩 3.4–3.7 GiB 可钉，引擎自己就打 `the whole complement does not fit in RAM … the hottest 0.00 GiB
  are kept in RAM`，然后 **7,863 个专家（7.3 GiB）留在 SSD 按需读**（这就是 31.9 tok/s 的来源，
  也是它还能跑起来的原因）。显存已到 7,147/8,151，没有余量了。
- **32,768 是配方值，不是模型能力**（原生 1M）。想加长：先量 `--max-context 65536` 的显存与速度再改，
  别照抄上游的 262144 —— KV 每格 `nvfp4` 约 7 KB，但专家驻留会先被挤掉。
- **Basalt 不流式读盘放专家**（只有 20 GiB 的 n-gram 表能 `--ple-io direct` 从 SSD 读）。
  这是它与退役的 PolyStrata 最大差别：后者 22 GB 权重走 mmap，16 GB 内存也能跑；
  Basalt 的专家只能在显存与内存之间分。

### 回滚

配置与状态备份在 `_backup/retire-qwen35-2026-12-12/`（`bridge.config.json`、`registry.json`、HANDOFF、README、`state/`）。
**权重没有备份**（已按要求删除，需要时按 `E:\local-models\registry.json` 里的 repo/文件名重下，26.5 GB）。

## 0.1 2026-11-01 截断与 ring 收尾（上一轮，已随换代退役）

### 已修复的真问题

1. **27B 的 262K 被设备池误杀**：准入原先要求“题面 + 输出 ≤ 设备池 − 512”。
   27B 现行引擎支持 ring + Host 检索，设备池只是工作集。现由剖面配置
   `admission.ring: true` 切到 **按 `model.context` 的逻辑上下文准入**；其它引擎仍按设备池。
2. **单段/续写是两套实现**：原 `src/proxy.mjs` 1,028 行。现为 `proxy.mjs`（规划，147 行）
   + `relay.mjs`（统一收发，383 行）+ `upstream-http.mjs`（传输，72 行），共 602 行。
   非流式不再丢 `reasoning_content` / `tool_calls`；坏 JSON 返回 502，不返回空 200。
3. **流式静默截断**：上游中途断开现在发错误帧 + `[DONE]`；缺 `finish_reason` 按失败处理。
   中文 UTF-8 跨 TCP 分片不再变乱码。
4. **PolyStrata 流尾格式**：它的 `finish_reason` 与 `usage` 在**同一帧**（ninfer 分两帧）。
   旧解析看到 usage 就提前返回，于是 35B 的流式回答被误判成“没有 finish”。两帧形现都兼容。
5. **重启后沿用旧池**：HTTP 改为出队时读当前 engine；看门狗换实例后 `/health` 与准入立即用新池。
6. **小预算被反向放大**：客户端要 64 token，准入曾按 `floorTokens` 放大到 2,048。现在
   `max_tokens` 与 `max_completion_tokens` 都不超过客户端请求。
7. **取消与启停**：客户端在预填阶段断开时，AbortSignal 会销毁上游请求；切换/重启在停止
   不干净时不再硬启；控制面每个动作现读配置文件；启动超时跟随各剖面 `readyMs`。
8. **PolyStrata 前端残留**：worker 死后 Python 前端仍会监听并答空模型列表，而 `engine.pid.json`
   会被别的剖面覆盖。停止兜底现按「`--port N` + 完整 exe 路径」双重匹配结束该进程，
   不会误杀其它 Python。实测清掉后 8095 释放、显存回 943 MB。

### 实测证据（不要再只报“自检通过”）

| 项 | 数据 | 证据文件 |
|---|---|---|
| 27B 64K 藏针 | 设备池 **6,784**，实际题面 **71,260**，119 s，两根针 + 反面控制全对 | `logs/longctx-64000.json` |
| 27B 250K 级藏针 | 实际题面 **252,232**（96.2% × 262,144），设备池 27,136，748 s，三项判据全对 | `logs/longctx-225000.json` |
| 27B 长输出 | 连续 **2000/2000** 行，末行 2000，9,274 token，283 s，`finish=stop` | `logs/long-output-2000.json` |
| 35B 回归 | 流式 finish/usage、工具调用、多轮闭环 23/23；新增“finish 与 usage 同帧”回归 | `e2e-stack qwen35-35b-a3b smoke` |
| Harness 真实协议栈 | pi-ai 1.1.0：无鉴权拒绝、带鉴权通过（思考/正文/done 帧齐全） | `verify-route` 输出 |
| 离线回归 | `selftest` 227 项、绑定 38 项、WorkBuddy 25 项 | 各脚本自己的汇总行 |
| 桌面启动器 | GUI 子系统、标记齐全、SHA-256 与桌面副本一致；实开有“窗口首次绘制完成” | `logs/launcher.log`、`logs/desktop-rebuilt.png` |

### 回滚

完整代码与旧启动器在 `_backup/truncation-refactor-2026-11-01/`。
只回滚 ring：删除 27B 剖面的 `admission.ring`；只回滚转发层：把备份里的 `src/proxy.mjs` 覆盖回来。

## 1. 接手第一步：把状态查出来，别猜

```bash
cd E:\local-model-bridge
node bin/control.mjs status    # 跑的是哪个剖面、绑定是否生效、准入线、引擎上次收到多少
node bin/control.mjs doctor    # 装机检查（模型/引擎 argv/显存/额度/思考上限）
nvidia-smi --query-gpu=memory.used,memory.free --format=csv,noheader
timeout 5 curl -s --noproxy "*" http://127.0.0.1:8780/health     # 判活用 curl，别用 netstat
```

⚠ 三条判据（都是 2026-10-22 用教训换来的）：

1. **身份一律取在跑的那个进程自报的**（`/health` 的 `profile` 与 `model.id`），配置只作兜底 ——
   引擎端口的 `/health` 还会告诉你 `loaded`：**加载中它也答 200**，别把「端口通了」当成「能服务」。
2. **判活别用 netstat，用 curl。** 服务 `curl /health` 返回 200 时 netstat 可能查不到 LISTENING
   （TIME_WAIT 残留连接会误导），据此判「服务已死」差点误杀别人的进程。
3. **`bridge.log` 是覆盖模式写的**，`tail` 看到的有可能是旧内容（新内容短时旧尾部残留）。
   `grep` 与 `tail` 结论打架即此错位。

## 2. 状态留档（2026-12-12 换到 Basalt 后；上下文/额度/工具表已被 §0.3 覆盖）

| 项 | 值 |
|---|---|
| 引擎 | **Basalt 0.7.3**：`E:\local-models\basalt-0.7.3\bin\basalt.exe serve`；服务端在包内 `.venv`（Python 3.13.14），引擎本体是它拉起的 `basalt.exe --serve` |
| 模型件 | `E:\local-models\qwen4-35b-a3b\Qwen4-35B-A3B-STQ-2.500bpw-8GB.basalt`（24.68 GiB，单文件含权重/分词器/视觉塔/MTP 草稿头） |
| 档位 | `--kv nvfp4`｜`--max-context 65536`｜`--drafter mtp`｜`--ple-io direct`｜`--vision dynamic`｜`--reasoning-effort high`｜`--vram-reserve-mib 700`｜`--ram-reserve-mib 2048`｜`--stall-seconds 300`｜`--fit-max-tokens`；输出额度 `sampling.maxTokens 32768` |
| 专家分层 | 显存 4.7 GiB + 内存 0.5 GiB；**7,863 个专家 7.3 GiB 在 SSD**（内存钉不满，引擎自己会打警告） |
| 实测 | decode 36–40 tok/s、prefill 716.7 tok/s @4.8K、TTFT 1.3–2.2 s、显存 7,116/8,151 MiB（64K 档） |
| 接入 | Harness `cordis.patch.yml` 的 `local-35b`（contextWindow 65536 / maxTokens 32768 / 带 Authorization 头）；WorkBuddy `models.json` **1 条**；并挂了 Harness 自带的 **`client-ui-stats`**（会话里多一个「统计」视图：每轮/每步的上下文、首字延迟、缓存命中、输出速度、模型 vs 工具用时） |
| 验证 | `selftest` 225、`smoke` 23、`selftest-bind` 38、`selftest-workbuddy` 25、`verify-route` PASS |

⚠ **启动需要两样东西，少一样引擎直接退出且没有提示**：
1. `PATH` 里要有 CUDA 13 运行库（`E:\local-models\_toolchain\cuda\13.3\bin\x64`）—— 缺了是 `0xC0000135`；
2. 包内 `.venv` 要装好 `requirements.txt` 的 9 个依赖 —— 缺了 python 侧起不来。

⚠ **`basalt.exe serve` 会自己找 `.venv\Scripts\python.exe`**（没有才退回 PATH 上的 python）。
所以**不要**在 `serve.env` 里指 `PYTHONPATH` 之类的东西，但**必须**把 `PYTHONPATH` 清空 ——
从桌面双击启动时宿主会注入 WorkBuddy 的 python shim，子进程会去 require 不属于本项目的代码。

⚠ **`/health` 的 `loaded` 是唯一可信的就绪位**，`/v1/models` 会提前把模型列出来（`status: loading`）。
桥已经按 `loaded` 判（见 §0.2 的问题 1），人肉排查时也别只看端口通不通。

⚠ **停止后要按 `basalt.exe` 补刀**（`model.serve.workerImage`）：端口在 python 上，
真正吃显存的是它拉起的引擎。`stop` 的判据是 `tasklist | grep -c basalt` 为 0、显存回到 1.3–1.6 GB。

⚠ **速度/命中这些读数只看 Harness 的「统计」视图**（`@deepseek-ai/dsh-experimental-client-ui-stats`，
挂在 `~/.dsh/profiles/desktop/cordis.patch.yml` 的 insert 里；插件本来就在 app.asar 内，只是 desktop 剖面没挂）。
**桌面面板不另做表盘** —— 用户 2026-12-12 明确要求「不要单独写表盘」。桥只在 `/health.engine` 留一份
给人排查用的 JSON（`src/engine-metrics.mjs`，1 s 缓存，读数全取引擎 `/metrics` 自报值）。

⚠⚠ **启动必须是纯后台，判据是终端宿主进程为空**（2026-12-12 修）：
引擎那一层的 spawn **不能 `detached`** —— `DETACHED_PROCESS` 与 `CREATE_NO_WINDOW` 同时给时 DETACHED 赢，
等于「没有控制台」，于是 Basalt 的 `.venv\Scripts\python.exe`（CONSOLE 子系统）**自己申请一个**，
屏幕上报出一个 Windows Terminal，里面刷 `[server] …`。
`src/upstream.mjs` 现在传 `detached: false`（它的父进程 serve.mjs 是长驻的，不需要脱离），
`windowsHide` 这才真正生效：给一个隐藏控制台，python 与引擎都继承它。
判据不是 `MainWindowHandle`（控制台窗口不在进程名下，四个进程都报 0），而是
`Get-Process WindowsTerminal,OpenConsole` 在启动前后都为空（实测：加载 20 秒里 0 个终端进程）。

## 3. 架构：一张图 + 「改 X 动哪个文件」

```
bin/serve.mjs ──→ src/http.mjs ──→ src/proxy.mjs ──→ src/relay.mjs ──→ 引擎（默认 :8095）
                       │                │               └─ src/upstream-http.mjs 无默认超时 + 取消
                       │                ├─ src/admission.mjs    准入 + 时间预算（池 / ring 两种）
                       │                ├─ src/continuation.mjs 分段续写 + 目标续写
                       │                └─ src/prompt-calibration.mjs 题面估算校准
                       └─ src/tools.mjs / src/roster.mjs / src/openai.mjs
bin/control.mjs ──→ src/control.mjs ──→ src/upstream.mjs（起停/探活/读池）
                                    ├─ src/doctor.mjs（装机检查）
                                    └─ src/inspect.mjs（界面契约）
```

| 想改什么 | 动哪个文件 | 注意 |
|---|---|---|
| **引擎性能参数** | `bridge.config.json` 的 `serve.argv` | 先跑 `node scripts/tune-lab.mjs run <臂>` 量出来再改；噪声底 ±11%，单次不算数 |
| 配置项（增/删/改校验） | `src/schema.mjs` + `src/validate.mjs` | 删字段后旧配置会**报错**（未知键检测），这是有意的 |
| 输出/思考额度 | `bridge.config.json` 的 `sampling.*` + argv `--default-*` | **三处同改**：`sampling.maxTokens`、`--default-max-tokens`、`--default-thinking-budget`，少改一处 validate 会拦 |
| 池保护 / 裁剪历史 | `src/admission.mjs` | 纯函数；速度常数 `PREFILL_TPS`/`DECODE_TPS` 换卡要重标定 |
| 续写行为 | `src/continuation.mjs` + `src/proxy.mjs` 的 `segmentedChat` | 停机条件四条缺一不可（finish!=length / tool_calls / 无正文 / 段数） |
| 桥的说明文案 | `src/proxy.mjs` 的 `bridgeNoteFrame` 与各 `pending.push` | 只进 reasoning 面板，别改正文 |
| 启停流程 | `src/upstream.mjs` + `src/control.mjs` | 改完**必须真启动一次**（自检覆盖不到） |
| 界面 | `desktop/index.html` + `src/inspect.mjs`（数据契约） | 界面不写死模型名，一律取接口给的 |
| 工具表收窄 | `bridge.config.json` 的 `tools.keep` / `tools.deny` | 每省 ≈1K 前缀 ⇒ 输出 ≈+1K |

## 4. 改代码之后必须跑什么

```bash
node scripts/selftest.mjs                 # 225 项，秒级，含静态结构（死模块/断链/导入卫生）
node bin/control.mjs stop                 # 干净停
node bin/control.mjs start                # 真启动一次（改了启动段就必须做）
node scripts/smoke.mjs                    # 23 项端到端，要服务在跑
node bin/control.mjs status               # 看「引擎上次收到 N」是否与桥算的一致
```

⚠ **凡是「服务在跑」的检查，一律走 `scripts/e2e-stack.mjs`**，不要手搓一串 shell：
手搓时任何一步失败都会把服务留在后台占着 5.2 GiB 显存，下一次验证以「显存不足」开始。
⚠ `e2e-stack` 里的 `longctx` / `long-output` 两档是**旧引擎（262K / ring）**的用例，
   在新栈上跑之前要先把上下文与时间预算重标定，别拿旧结论套。

⚠ **改了 `upstream.mjs` / `serve.mjs` / `control.mjs` 的启动段之后，纯逻辑自检全绿不算数** ——
2026-10-22 两次运行期错误（`config is not defined`、`log.info is not a function`）都是这么漏过去的，
`node --check` 只查语法、不管标识符。

⚠ **项数一律以脚本自己打印的那一行为准**，不要照抄别处的历史数字。

## 5. 交接时必须留下的干净态

- 没有 `basalt.exe` 残留（`tasklist | grep -i basalt` 为空）。
- 停服后显存 ≈ 1.3–1.6 GB（空载基线 0.6–2.2 GB，Wallpaper Engine / 桌面会浮动）。
- `cordis.patch.yml` 里没有 `llm-pi-ai` 条目（或按需保留 `local-35b`），`agent-default-model` 指回
  `deepseek-account / deepseek-flash`（未绑定态）。有残留就先 `node bin/control.mjs unbind`。
- 8780 / 8095 两个端口都不在监听（`curl` 探不到，不是 netstat）。
- **`state/` 里不要留旧引擎的记忆**：`kv-capacity.json`（ninfer 的池）与 `prompt-bias.json`（旧分词器的题面偏差）
  已随换代删除 —— Basalt 不自报池、分词器也换了，这两份读数在新栈里是**错的**，不是"过期但无害"。

## 6. 还没解决的（如实）

1. **内存不够把专家钉住**：16 GB 物理内存下 7,863 个专家走 SSD，专家缓存命中 53.6%。
   这不是参数问题（`--expert-cache` 已 `auto`），加内存或关掉吃内存的程序才有用。
2. **上下文 65,536**（已从配方 32K 提到 64K，实测几乎不掉速）。再上 128K 必须先量显存：
   别只改 `--max-context` 就当成了。
3. **`--ple-io direct` 依赖 SSD 随机读**：4 KiB 粒度读 20 GiB 的 PLE 表，机械盘会慢到不可用（本机是 SSD）。
4. **长文总时长**：没有分段续写的长跑实测（旧栈 7 段 × 2.5 分钟那套结论**不适用于**新引擎，
   新引擎的 `answer-room` / `--fit-max-tokens` 是另一套机制）。要长文结论就重新量。

## 7. 回滚

`_backup/retire-qwen35-2026-12-12/` 是换代前的配置与状态（`bridge.config.json`、`registry.json`、HANDOFF、README、`state/`）。
更早的一次重构备份在 `_backup/final-refactor-2026-10-22/`（旧 src 全量）。

⚠ **权重没有备份**：Qwen3.5 与 Bonsai2 的权重已按要求删除。真要回滚旧引擎，得先重下权重，
而且旧引擎与旧模型件必须**两个一起换**（v2/v3 件不通用那条坑仍然成立）。
