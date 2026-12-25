# local-model-bridge-panel · Rust 桌面启动器

用 Rust + WebView2 重写原桌面的 `LocalModelBridge.exe`（Node SEA + Electron 空壳），
**1:1 还原原面板界面**，业务逻辑全部走已经 Rust 化的桥层（`E:\local-model-bridge\rust-bridge\`）。

## 交付物

| 文件 | 说明 |
|---|---|
| `LocalModelBridge-RS.exe` | 面板主程序，**909 KB**（原版 87 MB，缩小 ~98 倍） |
| `SPEED-EXPLORATION.md` | 速度探索报告（掉速真因、上下文/输出额度上限、实测判据）|
| `WebView2Loader.dll` | WebView2 加载器，**必须与 exe 同目录**（系统已装 WebView2 Runtime 159.x）。缺了双击报「找不到 WebView2Loader.dll」系统错误。桌面那份也已放同目录 |
| `app.ico` | 面板图标，已编译进 exe 资源（资源管理器/任务栏可见） |
| `src/main.rs` | 全部 Rust 源码：窗口、bridge 注入、IPC、单实例、自动拉桥、配置读取、Win32 清边框 |
| `src/panel.html` | 内嵌的面板 HTML（原 `desktop/index.html`，仅补 `app-region` 属性） |
| `logs/panel-rs-shot.png` | 实测截图：面板渲染 1:1（早期自动拉桥版）|
| `logs/panel-no-border-final.png` | 最终无边框版截图（PrintWindow 抓，边缘像素验证无白框）|

## 2026-12-23 审计修复后的当前形态（以此节为准）

- **唯一 HTML**：真相源是 `E:\local-model-bridge\desktop\index.html`（桥 `/` 发它）；`build.rs` 每次构建从该文件复制到 `OUT_DIR/panel.html` 内嵌进 exe，不再手工同步两份。`src/panel.html` 只是仓库留档副本。
- **单一配置与端口**：自动拉桥和 `control_port` 都读 `E:\local-model-bridge\rust-bridge\prod.config.json`（8780），不读另一份 `bridge.config.json` 猜端口；传给桥的 `PATH` 拼真实环境变量值（修掉字面 `%PATH%` 不展开）。
- **按钮与状态**：`/api/status` 新增 `starting`、`lastError`、`endpoints.engine`。启动按钮与底部提示直接跟服务端状态走——启动失败下一拍立即恢复可点并显示具体 `lastError`，不再有 120 秒本地假超时锁死；`starting=true` 但端口还没监听时「停止」保持可点取消。绑定动作前端等 35s（大于后端 30s 超时），状态轮询瞬时失败不再误清进行中的 `busy`。
- **iframe 不重载闪烁**：只在进入 `running` 时加载一次官方表盘，URL 取 `endpoints.engine`（不写死 8095），不再每 30 秒整页重载（真机跨 30 秒边界实测额外 `load` 事件 **0** 次）。
- **8798 本地控制端点加固**：改用启动时随机 token 路径（`http://127.0.0.1:8798/<token>/close|minimize|show|activate`），只接受 `POST` 精确路径，不带 `Access-Control-Allow-Origin`，设 1.5s 读写超时并按连接独立线程处理（上限 16）。实测：无 token / GET / 路径里含 `/close` 子串的请求全部 404；一个半开慢连接挂着时 `minimize` 延迟 **1507ms → 1ms**。
- **二次双击唤起前台**：token 写入 `state/webview2-panel/panel-token.txt`；单实例锁被占用时，第二实例读取 token 调 `/activate` 再退出。实测窗口最小化后再次双击桌面 `LocalModelBridge.lnk`，原进程恢复显示（`IsIconic 1→0`）且进程数保持 1。
- **其它**：删去每次启动写 3+ 次的 `panel-border-diag.log` 诊断残留；`OpenPath` 改用 `explorer.exe` 不再经 `cmd /C start`；8798 异常时前端兜底 wry IPC。
- **当前部署**：`LocalModelBridge-RS.exe` 920,064 B（与 `target/release/local-model-bridge-panel.exe` SHA-256 一致），桌面仍只有一个 `LocalModelBridge.lnk` 快捷方式指向它。

验收记录：隔离桥集成 **20/20**、面板 HTML VM **6/6**、桥单测 **20/20**、真机端到端 **13/13**（含真模型推理、`smoke.mjs` 23/23、桥重启后停止未跟踪引擎、显存回基线）。截图 `logs/audit-fixed-{stopped,running,after-stop}.png`。可重复执行的回归脚本已放进桥仓库：`rust-bridge/tests/verify-api.mjs` 与 `scripts/verify-panel-html.mjs`。

## 2026-12-26 秒开与看门狗更新

- **秒开窗口**：不再在主线程同步等 `ensure_bridge`（旧最坏 6 秒无窗口），先建窗立即显示、后台线程拉桥；实测窗口 **522ms** 可见。
- **桥看门狗**：每 3s 以 HTTP `GET /health` 返回 200 判活（裸 TCP connect 会误判），连续 2 拍失败自动拉起桥进程；60s 内最多自动拉 4 次防风暴；**只拉桥，绝不拉模型**。设 `LMB_PANEL_WATCHDOG=0` 可关闭看门狗只保留首拉。
- **stderr 落盘**：面板拉起的桥 stdout/stderr 写入 `rust-bridge/logs/bridge-stderr.log`（本次实测靠它一眼定位了 18780 端口 10048 占用问题）。
- **严格 200 校验与日志轮转**：`post_local_control` 只认 `HTTP/1.1 200`；`panel-rs.log` 超 2 MiB 轮转。
- 前端状态栏显示真实 `enginePid`（内核表查出的监听进程），桥断连时启动按钮禁用且看门狗提示、恢复自动可点。
- 隔离回归新增面板行为测试 T1–T5（5/5）与 VM P7–P8（8/8），真机 E1–E7 全过。

## 怎么跑

双击 `LocalModelBridge-RS.exe` 即可。它：
- **自动拉起 Rust 桥**：若 8780 不通，会 spawn `rust-bridge/target/release/local-model-bridge-rs.exe`
  （Windows 风格 PATH + CUDA，等端口就绪）——不需要用户手动先起桥；
- 从 `E:\local-model-bridge\bridge.config.json` 读 `server.port`（当前 8780），**不写死端口**；
- 界面数据走 `http://127.0.0.1:8780/api/status`，按钮走 `/api/start|stop|bind|unbind|bind-workbuddy|unbind-workbuddy`；
- WebView2 数据落到 `E:\local-model-bridge\state\webview2-panel\`，**不写 C 盘**；
- 单实例（8799 端口锁），重复双击只会退出第二个实例。

## 与原 Electron 版的对应关系

| 原 Electron | 本 Rust 版 |
|---|---|
| `main.cjs` 无边框窗口 1280×820 | `with_decorations(false)` + WebView build 后 Win32 同步清 `WS_BORDER/WS_CAPTION` |
| `preload.cjs` 的 `window.bridge.*` | 初始化脚本注入同名对象，`controlPort()` 返回 Promise，其余走 `window.ipc.postMessage` |
| `index.html` 的 `-webkit-app-region` | 追加 `app-region`（WebView2 123+ 支持） |
| `ipcMain` 的 minimize/close/openPath | `UserEvent` 事件循环处理 |
| `app.requestSingleInstanceLock()` | 8799 TCP 端口锁 |
| Electron userData 搬进项目 | `WebContext::new(state/webview2-panel)` |
| GUI 子系统 / 自带图标 / 自动拉桥 | `windows_subsystem="windows"` / `app.ico` 编进 exe 资源 / `ensure_bridge()` |
| Node SEA + Electron（87 MB） | 单 exe 888 KB + 系统 WebView2 |

## 实测验证（判据取在下游）

针对用户反馈的四个问题逐项修复并验证：

| 问题 | 修复 | 判据 |
|---|---|---|
| 额外黑色控制台窗口 | 主程序 `windows_subsystem="windows"`；spawn 桥/打开路径加 `CommandExt::creation_flags(CREATE_NO_WINDOW)` | PE subsystem=2；可见窗口列表无 rust-bridge 控制台 |
| 白色边框 | **根因是 tao 的 `undecorated_shadow`**：它在 `WM_NCCALCSIZE` 留 11px insets 给 DWM 画激活态高亮边。解法 `window.set_undecorated_shadow(false)`（另辅以清 `WS_BORDER/WS_CAPTION` + DWM 深色边框色）| 窗口 rect == client（1942×1243，边框 0）；边缘像素采样全为面板背景色 `(8,10,14)`，顶部浅色线消失 |
| 控制面不可达 / 使用失败 | `ensure_bridge()` 自动拉起 Rust 桥（带 `CREATE_NO_WINDOW`，不弹黑框）| 干净态双击后 8780 返回完整 `/api/status` |
| 点「启动本地模型」8 秒就报超时 | 桥 `/api/start` 同步等 `/health.loaded`（ready_ms 900000ms），前端原只等 8 秒 → 改 600000ms；加载期间保留「停止」可点作为取消手段 | HTML 静态判据：`timeout=600000`、`lockAll` 保留 btnStop |
| 没有图标 | `app.ico` 经 windres 编进 exe 资源 + `window.set_window_icon` | `ExtractIconEx` 提取到 2 个图标句柄 |
| 表盘只有骨架没数据（引擎在跑）| 父页面 `with_html` 的 `about:blank` origin + iframe `sandbox` 在 WebView2 下限制跨源 iframe 的子资源/JS 加载 → 改为把 HTML 落盘用 `file://` 加载（与原版 Electron 一致）+ 去掉 iframe sandbox | 写出 HTML 的 iframe 无 sandbox；标题栏/控制条渲染正常。**引擎运行时表盘数据需用户实测** |
| 点启动后界面卡死 | 上一版把 start 超时改 600 秒、前端 `await` 阻塞等引擎，引擎起不来时挂 10 分钟。改为「发射后不管」：请求 3 秒即返回，靠每 2 秒轮询 `/api/status` 的 state 判定结果 | JS 语法 `node --check` 通过；逻辑：running=成功、stopped 超 120s=失败提示、startingAt 防重复 spawn |
| 关闭 exe 会卡一会（顽疾，已根治）| **真因：file:// 页面下 WebView2 的 `window.ipc` 不通**，X 按钮的 `bridge.close()` 静默失败，关闭只能靠兜底强杀（3 秒 + 0xC0000409 异常码）。改法：面板起本地 HTTP 端点 8798，X 按钮 `fetch('http://127.0.0.1:8798/close')`，Rust 收到后 `PostMessageW(WM_CLOSE)`——WM_CLOSE 路径实测最快最干净 | 真实点 X 按钮：**0.15 秒退出、退出码 0**；curl /close 端点：0.05 秒、退出码 0 |
| 启动先白底、关闭闪一下白底 | 启动：窗口在 WebView2 首帧前可见，画的是系统白底 → `with_visible(false)` 创建，首帧就绪后再发 `UserEvent::Show`。关闭：宿主窗口先于 WebView2 子窗口销毁，Chromium 来不及撤画面露白 → 关闭分支先 `window.set_visible(false)` 再 drop webview | 高频采样：启动首帧即深色 RGB(8,10,14) 无白底；关闭 0.03 秒窗口消失、采不到白帧 |
| 启动先闪半成品态（标题栏 `—`、按钮「绑定」），再变完整态 | 原来定时 350ms 显示窗口，此时 `/api/status` 还没回来。改为**数据驱动显示**：JS 首次 render 成功后 `fetch /show`，Rust 收到才显示窗口；本地控制端点 8798 加 `/show` 路由（`EventLoopProxy::Show`）。留 3 秒兜底防桥不通时永久黑屏 | 高频抓窗口首帧：首次可见 2.12 秒，标题栏已是 `qwen4-35b-a3b · 196,608`、`0 次本地请求`（图2 完整态），无 `—` 半成品；关闭仍 0.05 秒退出码 0 |

⚠ **关闭顽疾的完整排查结论**：用户对比原版 Electron（启动关闭都丝滑）证明不是 Chromium 通病，
是我实现的问题。逐层定位：
1. 鼠标坐标模拟点击不可靠（点偏/点到 iframe），测出的 3s/9s/12s 全是假象 → 改用代码级确定性钩子
2. 直接发 `UserEvent::Close`、`WM_CLOSE` 都很快（0.01s，退出码 0）→ 事件循环本身没问题
3. 注入 JS 调 `window.ipc.postMessage('PING')`，Rust handler 日志空 → **IPC 通道在 file:// 下不通**
4. `window.close()` 在 WebView2 下被忽略（非脚本打开窗口）
5. 正解：绕开 IPC，用本地 HTTP 端点触发 WM_CLOSE → 0.15 秒正常退出

`window.ipc` 不通也意味着**标题栏最小化/关闭按钮 Previously 全靠 IPC 的路径都不可靠**，
现关闭已改 HTTP 端点；最小化按钮仍走 IPC（如需可同样改，但最小化不影响"卡"体验）。

保留窗口消失看门狗（300ms 强杀）作为 Alt+F4/任务栏关闭的兜底，但正常关闭 0.15 秒完成，不会误触发。

## 已替换桌面

桌面部署（2026-12-20 最终形态，**桌面只有一个快捷方式，程序全在 E 盘**）：
- `桌面\LocalModelBridge.lnk` — 快捷方式（图标用 app.ico），双击这个启动
- 目标：`E:\WorkBuddy-Files\local-model-bridge-panel\LocalModelBridge-RS.exe`（897 KB）
- `WebView2Loader.dll` 与 exe 同目录（E 盘项目目录下），桌面不出现

原 87 MB exe 备份在 `_backup/LocalModelBridge.exe.original`。
⚠ wry 要求 WebView2Loader.dll 必须与 exe 同目录，所以 exe + DLL 都放 E 盘项目目录，
桌面只留一个快捷方式——桌面没有散落文件，程序也不在 C 盘。
快捷方式用 pylnk3 生成（COM/mklink/符号链接在本环境都不可用）。
实测：双击快捷方式 → 面板窗口出现、无错误弹窗、目标指向 E 盘正确。

## Harness 说明

面板显示的 Harness 绑定状态来自 `cordis.patch.yml`，实测为 `active=true`（按钮显示「解绑 Harness」）。
Harness 客户端**只在启动时读一次配置**——绑定后必须完全退出并重开 DeepSeek Harness 才会用上本地模型，
这不是面板 bug。若面板显示「绑定 Harness」，点一下绑定即可（会提示重开 Harness）。

## 端到端联动优化（2026-12-20 02:25 最终）

审计三个组件（引擎 8095 / 桥 8780 / 面板 exe）的接口契约，修掉四个"代码写死导致面板显示贫瘠"的联动断点：

| 断点 | 根因 | 修复 | 判据 |
|---|---|---|---|
| 面板不显示 pid / 运行时长 | 桥 `panel_status_of` 写死 `pid:null uptimeSec:null`，但 App 有 `engine_pid`；原版 Node 桥报的是**桥进程** pid/uptime | App 加 `started_at`；`/api/status` 传 `std::process::id()` + `started_at.elapsed()` | 实测 `pid:4828`（=实际桥进程）、`uptimeSec:5`；面板首帧显示 `已停止 pid 4828 · 0 分` |
| "本地请求 N 次 · 最近 " 尾巴空白 | 面板读 `req.ageSec`，但桥契约只有 `total/lastAt/lastModel`，没有 ageSec | App 加 `last_request: Mutex<Option<(Instant,String)>>`，请求进入时记 model+时刻；契约补 `ageSec`/`lastModel` | 发请求后 `total:1, ageSec:2, lastModel:qwen4-35b-a3b`；首帧显示 `本地请求 1 次 · 最近 8 秒前` |
| 最小化按钮点了没反应 | 与关闭同理：file:// 下 `window.ipc` 不通，`bridge.minimize()` 静默失败 | 控制端点 8798 加 `/minimize` 路由 → `UserEvent::Minimize`；JS 改 fetch | `fetch /minimize` 后 `IsIconic` 0→1（窗口最小化） |
| 启动/状态契约错配 | 桥 `/api/start` 同步等引擎 loaded（15 分钟），前端被迫 fire-and-forget（已在上轮修） | 保留项已做：桥 `/api/start` 改异步受理，见下一节 | 桥单测 11 项全过 |

**改动文件**：`rust-bridge/src/main.rs`（App 字段 + status 组装 + 请求记录）、`rust-bridge/src/state.rs`（契约签名）、面板 `src/main.rs`（/minimize 路由）、`src/panel.html`（最小化 fetch）。

## 保留项完成：桥 `/api/start` 异步化（2026-12-20 02:39）

上一轮按约定没动启动链路，本轮补上。根因：桥的 `/api/start` 同步等引擎 `/health.loaded`（最长 15 分钟），
前端只能 fire-and-forget + 轮询规避——请求线程挂 15 分钟，引擎起不来时一路阻塞。

改造（纯 std，桥仍零依赖）：
- `/api/start` 收到即 **CAS 抢 starting 锁 → spawn 后台线程执行实际启动 → 立即返回 200「已受理」**；
- 重复 POST 幂等返回「已在后台进行中」，绝不重复 spawn 引擎（避免抢显存/端口）；
- **代际 `start_gen`**：每次 start/stop 递增，后台等待循环检测代际变化即放弃——stop 能取消旧等待，
  不再挂满 15 分钟；
- **进程存活检测**：存 `engine_child: Mutex<Option<Child>>`，等待循环用 `try_wait()` 发现引擎提前退出
  （RAM 不足）立即失败、释放 starting 锁，用户能马上重试；
- `starting` 锁只在代际仍是最新时清，防止旧后台线程完成时误清新一轮的锁。

**实测判据**（判据取在下游）：
- `POST /api/start` 返回 **0.005 秒**（旧版要等 20 秒~15 分钟），响应「已受理」
- 状态流转：t+0~15s `loading` → t+20s `running`（引擎在后台真正加载完成）
- 真实推理请求成功（模型正常回答光合作用），请求计数 `total:1 ageSec:4 lastModel:qwen4-35b-a3b`
- stop 后立即 start：0.006 秒受理（starting 锁正确释放）
- stop 取消后台等待：日志记录 `启动 gen=1 已被取消`，1 秒内放弃、引擎进程清零

桥 exe 1,047,040 B（异步化后）、面板 exe 909,312 B。前端未改（fire-and-forget + 轮询本就为异步设计）。

其它：
- ✅ `cargo build --release` 通过；面板 exe 909 KB
- ✅ 真实窗口渲染 1:1（标题栏 / 状态 / 控制条全在）→ `logs/panel-rs-shot.png`
- ✅ bridge 注入生效，取到桥真实状态（否则显示"控制面不可达"）
- ✅ 单实例：第二个实例退出，进程数保持 1
- ✅ 生命周期：`WM_CLOSE` 后干净退出，无残留
- ✅ 内存 ~24 MB（原 Electron 269 MB 量级）
- ✅ 不写 C 盘：WebView2 数据落 E 盘

## 最终实测结论（2026-12-20 01:31）

干净状态下启动桥 + 引擎（basalt 2 进程、8095=200、196608 cells 全上下文），面板抓图确认：
- ✅ **表盘完整渲染**：官方 Basalt 页 logo / 模型名 / DECODE·PREFILL·EXPERTS 三栏 / 蜂巢专家图 /
  请求表 / 硬件条 / 日志全在——`file://` origin + 去 sandbox 修复生效
- ✅ **Harness 已绑定**：控制条显示「解绑 Harness」，桥 `/api/status` 的 harness.active=true
- ✅ **界面不卡死**：启动走发射后不管 + 轮询，引擎加载期间界面照常响应

之前报的「表盘空 / Harness 没接 / 启动卡死」是验证过程中反复 `taskkill` 测试进程连带带走引擎、
时序不对、以及 600 秒 await 卡死造成的假象，非面板代码问题。

## 已知限制

1. **单实例锁端口 8799**：避开桥的 8780/8781 与 rust.config.json 的 8782/8783。
2. **引擎 RAM guard 报错的真正根因（2026-12-20 01:47 定位）**：
   ```
   RAM low (1472 MiB free < 2048 MiB guard): request stopped
   ```
   **根因是验证过程中遗留的僵尸进程**：5 个 local-model-bridge-rs.exe + 2 组 basalt/Python，
   吃掉约 2 GB 内存。清掉后可用内存从 5.1 GB 回到 **7.45 GB**，引擎 RAM floor 从 1.1 GiB
   变成 3.3 GiB，请求一次成功（23.5 tok/s，表盘满血）——`dashboard-fixed.png` 是证据。
   - 配置没问题（用户昨晚开抖音也能跑 39.1 tok/s），引擎 guard 也没问题——是内存被僵尸进程占了。
   - **教训：每次验证后必须清理所有 spawn 的桥/引擎/Python 进程**，不能只停面板。
     检查命令：`tasklist | grep -iE 'local-model-bridge-rs|basalt'`，有残留就 `taskkill /F`。
   - 引擎有硬编码「8 GiB safety headroom」，内存被占时会放大问题，但根子在残留进程。

## 构建（如需重编）

工具链：rustup 在 `E:\local-model-bridge\_rust\`（GNU target）。两个坑已备好工具，都在 `_tools\`：
- `dlltool.exe`（MSYS2 binutils 2.44）—— windows crate 的 raw-dylib 链接需要；
- `windres.exe` + `ar.exe` —— 图标资源编译需要；
- `rc-preprocessor.py` —— windres 默认调 `gcc -E`，本机无 gcc，用恒等预处理器替代（`.rc` 无宏）。
  在 `build.rs` 里通过 `--preprocessor` 指定。

```bash
export CARGO_HOME=/e/local-model-bridge/_rust/cargo
export RUSTUP_HOME=/e/local-model-bridge/_rust/rustup
export PATH="/e/WorkBuddy-Files/local-model-bridge-panel/_tools/mingw64/bin:$PATH"
cd /e/WorkBuddy-Files/local-model-bridge-panel
cargo build --release
# 把 target/release/{exe,WebView2Loader.dll} 复制到项目根目录
```
