# local-model-bridge

本地大模型推理引擎 → OpenAI 兼容端点 → **DeepSeek Harness / WorkBuddy**。

```
DeepSeek Harness ─┐
                  ├─→ 本服务（:8780，OpenAI 兼容）─→ 引擎（外部进程，默认 :8095）
WorkBuddy ────────┘         ↑ 兼容层：准入 / 时间预算 / 分段续写 / 可见化
```

一个开关把 Harness 的默认模型切到本机模型，用完再切回去。**Harness 侧一个字节都不改** ——
只在它的 patch 层写两段 YAML。

一条路走到底：**只有一种引擎形态**（外部进程：现在的 Basalt）、**一个剖面在跑**
（显存只装得下一份）。2026-10-21 退役内置 llama.cpp 引擎与 proxy 工具模式，
2026-12-12 又退役了 PolyStrata（KVMem）与 ninfer 两套引擎 —— 现在只有 Basalt 一条路。

**一个剖面**（`bridge.config.json` 的 profiles，面板下拉 / `switch` 切换）：

| 剖面 | 模型 | 引擎 | 上下文 | 能力 |
|---|---|---|---|---|
| `qwen4-35b-a3b` **← 唯一** | Qwen4-35B-A3B STQ 2.500bpw（`.basalt` 单文件，qwen4exp） | Basalt 0.7.3（`basalt.exe serve`，C++ 引擎 + 包内 python 服务端） | 65536 | 全工具透传 + **识图**（包内含视觉塔） |

⚠ Basalt 的 `/health` 里**没有 pool**（它按 expert cache 分层，没有「设备池」这个概念），
所以 `pool` 恒为 `null`，准入层拿不到池就**不拦**（放行）—— 超长题面的保护交给引擎自己的容量检查。
速度/命中/首字这些读数在 **DeepSeek Harness 的「统计」视图**里看（`client-ui-stats` 已挂进 desktop 剖面），
桌面面板不另做表盘；桥只在 `/health.engine` 留一份给人排查的 JSON。
⚠ `sampling.maxTokens` 别超过 `context` 的一半：思考与正文共用同一块输出预算（实测 8K 起步是稳的）。


## 用法

```bash
node bin/control.mjs start      # 拉起（先解绑 → 起引擎 → 等就绪 → 按实测上下文绑定）
node bin/control.mjs stop       # 停止（先解绑 → graceful stop → 按端点表收干净）
node bin/control.mjs status     # 剖面 / 池 / 输出上限 / 准入线 / 绑定状态
node bin/control.mjs doctor     # 装机检查（只报告，不改任何东西）
node bin/control.mjs switch <剖面名>     # 换剖面（停当前 → 起目标）
node bin/control.mjs bind | unbind                  # Harness 绑定（切默认模型）
node bin/control.mjs bind-workbuddy                 # 写 WorkBuddy 的模型列表
```

桌面窗口：双击 `LocalModelBridge.exe`（三个动作：启停 / 看显存 / 控制接入）。
`bridge.config.json` 是**唯一配置来源**（代码里没有默认值副本；未知键会在校验期报错）。

## 当前档位（2026-12-12 实测，换代后）

### 唯一剖面：`qwen4-35b-a3b`（Basalt 0.7.3 + Qwen4-35B-A3B STQ 2.500bpw）

| 项 | 值 | 说明 |
|---|---|---|
| 引擎 | `basalt.exe` 0.7.3（预编译 windows-x64 包，未编译） | `E:\local-models\basalt-0.7.3\bin\basalt.exe`；三层进程：`basalt.exe serve` → `.venv` 的 python → `basalt.exe --serve`（真正占显存的引擎） |
| Python | 包内 `.venv`（3.13.14） | 9 个依赖按 `requirements.txt` 钉版离线装；`basalt.exe serve` 自动优先用它 |
| CUDA | `_toolchain\cuda\13.3\bin\x64` 进 PATH | 缺了 `basalt.exe` 立刻退出，`0xC0000135`（找不到 DLL）且**没有任何提示** |
| 模型件 | `Qwen4-35B-A3B-STQ-2.500bpw-8GB.basalt`（24.68 GiB） | 单文件内含权重 / tokenizer / 视觉塔 / MTP 草稿头；SHA-256 与官方公布值一致 |
| 架构 | qwen4exp `kA3b` | 40 层（30 层 gated delta-net + 10 层 QSA 稀疏注意力）/ 256 专家 top-8 / 原生上下文 1,048,576 |
| 上下文 | **65,536** | 8 GB 档配方 32K → 2026-12-12 实测放到 64K（KV nvfp4 约 560 MiB；`slots` 2392→2377，decode 反而 36 tok/s） |
| 专家分层 | 显存 4.7 GiB + 内存 0.5 GiB，**7.3 GiB 留在 SSD 按需读** | Basalt 只把专家放显存和内存，**不流式读盘**；本机 16 GB 内存钉不满，7863 个专家走 SSD |
| 输出额度 | `sampling.maxTokens` **32768** | 与旧 35B 档对齐；Harness 路由 / WorkBuddy 条目都按它写 |
| KV | `--kv nvfp4` | 0.55–0.6 GiB @64K；换 `int8` 要多吃一倍 |
| 草稿 | `--drafter mtp`（8 GB 配方指定） | 实测接受 232 / 343（67.6%） |
| n-gram 表 | `--ple-io direct` | 约 20 GiB 的 PLE 表从 SSD 按 4 KiB 读，不占内存；`--ple-io ram` 要多锁 11 GiB，本机用不了 |
| 识图 | `--vision dynamic` | 视觉塔借专家缓存槽，不常驻显存 |
| 思考 | `--reasoning-effort high` | 按请求的 `reasoning_effort` 走；流式思考帧与 ninfer 同形态 |

**实测速度**（RTX 5070 Laptop 8 GB / Ryzen 9 8945HX / 16 GB；启动前 VRAM 空闲 6,627 MiB）：

| 场景 | 数值 |
|---|---|
| 加载 | 10.8 s（直启）/ 20–23 s（经桥冷启，含探活确认 `loaded:true`） |
| decode | **36–40 tok/s**（64K 档，400 token / 长文实测）；桥面上报 40 |
| prefill | **716.7 tok/s @4,825 token**（6.7 s）；短题面 20–60 tok/s（首 token 前的那 86 token 不具代表性） |
| TTFT | 1.34–1.41 s（短题面）/ 6.7 s @4.8K |
| 专家缓存命中 | 53.6%（87,786 / 163,840 次查表） |
| 显存 | 7,147 MiB / 8,151 MiB（权重 5.2 GiB + KV 0.4 GiB + reserve 700 MiB） |

⚠ **这台机器的硬边界是内存，不是显存**：16 GB 物理内存减去桌面与 WorkBuddy，`ram-reserve-mib 2048`
之下只剩 3.4–3.7 GiB 可钉，引擎自己就会打
`the whole complement does not fit in RAM … the hottest 0.00 GiB are kept in RAM`，
之后靠 SSD 读专家。关掉吃内存的程序（或加内存）比调任何引擎参数都有效。

## 四条机制（都在兼容层，引擎不知道它们存在）

| 机制 | 模块 | 一句话 |
|---|---|---|
| **上下文准入** | `src/admission.mjs` | 普通引擎按设备池；27B ring 按 262K 逻辑上下文。超容量先夹输出、再成组裁历史、仍装不下才 503 |
| **时间预算** | `src/admission.mjs` | `题面/prefill + 输出/decode ≤ 预算`（默认 650/28/210 s，按剖面可配 `admission.*`）⇒ 单轮不许跑成 7 分钟 |
| **分段续写** | `src/continuation.mjs` | 首段截断就带着已写内容再跑一段（思考压到 25%）；prompt 写了「N 字」目标的，差得多还会主动补写 |
| **介入可见化** | `src/proxy.mjs` | 桥自己做的事以 `〔桥〕` 前缀进 **reasoning 面板**，正文零污染 |

四条合起来回答一个问题：**「为什么这篇回答短了 / 历史被裁了 / 模型不写了」**——
`status` 会把账算给人看（输出上限 / 公式估算 / 准入线 / 引擎上次收到）。

## 目录

```
bridge.config.json   唯一配置来源
bridge.cmd           纯 ASCII 双击入口
bin/serve.mjs        常驻服务入口（先占位监听 → 拉起引擎 → 换真服务）
bin/control.mjs      控制面命令行（薄壳，逻辑全在 src/control.mjs）

src/  ── 按层分，依赖单向向下，无环 ──────────────────────────────
  叶子（不依赖其它 src）
    root.mjs              项目根           log.mjs       分级日志
    argv.mjs              argv 读写        httpx.mjs     HTTP 小工具
    openai.mjs            线格式（SSE/错误体/usage）
    tools.mjs             工具表策略       roster.mjs    模型名册
    vram.mjs              显存读数         quota.mjs     额度算法（纯函数）
    admission.mjs         准入 + 时间预算（纯函数）
    continuation.mjs      分段续写算法（纯函数）
    prompt-calibration.mjs 题面估算校准    harness.mjs   Harness patch 绑定
    workbuddy.mjs         WorkBuddy 接入
  配置层
    schema.mjs            配置形状         validate.mjs  跨字段校验 + 未知键
    config.mjs            读盘 + 剖面叠加
  I/O 层
    proc.mjs              进程与端口       endpoints.mjs 端点表
    status.mjs            状态文件         engine-log.mjs 引擎日志（唯一读取处）
    kv-memory.mjs         池的记忆
  引擎层
    upstream.mjs          起停 / 等就绪 / 读回池 / 降档重试
    engine.mjs            引擎契约（只有一种实现）
    watchdog.mjs          看门狗（引擎死了自动重启，有界）
  协议层
    proxy.mjs             请求规划：预算 / 准入 / 续写计划（原 1,028 行已收敛到 147 行）
    relay.mjs             单段与续写共用的收发、字段合并、异常收尾与取消
    upstream-http.mjs     无默认超时的上游传输，AbortSignal 贯穿响应头与响应体
    http.mjs              HTTP 路由与装配；出队时读取当前引擎，避免重启后沿用旧池
  接入与控制
    inspect.mjs           只读事实（界面契约）
    doctor.mjs            装机检查（唯一无副作用的动作）
    control.mjs           控制动作（CLI/桌面/面板共用同一份实现）

control/panel.mjs    控制面 HTTP 服务（桌面窗口内嵌它）
desktop/             Electron 主进程 + preload + 单份 HTML
build/               SEA 启动器与 Electron 构建
scripts/             自检 / 冒烟 / 探针；fixtures/ 是**真实负载**（从会话记录提取）
state/ logs/         运行状态与日志
docs/                机制总览 + 当日历史记录
```

## 怎么确认请求**真的**落在本地

界面写着「本地」不等于请求走了本地 —— 2026-11-01 就翻过一次车：会话模型仍绑着云端，
界面上名字却是本地的，用户以为这台 8 GB 机器跑出了 172 tok/s（那个数只有云端给得出）。

| 判据 | 在哪看 |
|---|---|
| **本地请求计数** | 面板显存卡片下面那一行：`N 次 · 最近 X 秒前`（绿=真在用；黄=0 次） |
| 同上，命令行 | `curl -s http://127.0.0.1:8780/health \| jq .requests` → `{total, lastAt, lastModel, byModel}` |
| 最近一次模型 | `requests.lastModel` 必须是 `qwen4-35b-a3b` |
| 速度 sanity check | 本地 30–33 tok/s（8 GB 档）；**上百 tok/s 一定是云端** |

⚠ 计数只在**桥收到请求**时增长。它是 0 就说明客户端没往 8780 发 —— 此时要么服务没起、
要么聊天侧选的不是这个模型（WorkBuddy / Harness 都会**按会话记住**上次的模型，
切完要确认当前会话的模型标识，必要时新开一个会话）。

## 验证

```bash
node scripts/selftest.mjs             # 225 项，秒级、不占显存（含静态结构：死模块/断链/导入卫生）
node scripts/smoke.mjs                # 23 项端到端（流式/工具调用/多轮闭环/错误路径），要服务在跑
node scripts/verify-route.mjs         # Harness 自带的 pi-ai 1.3.0 打真网关（A 组无头必拒 / B 组必出正文）
node scripts/selftest-bind.mjs        # 38 项，Harness 绑定层（不碰用户真文件，tmp 里跑）
node scripts/selftest-workbuddy.mjs   # 25 项，WorkBuddy 条目写回/撤销
```

⚠ **改 `src/upstream.mjs` / `serve.mjs` / `control.mjs` 的启动段之后，必须真启动一次** ——
纯逻辑自检覆盖不到启动路径（2026-10-22 两次运行期错误都是这么漏过去的）。

⚠ **黑框的判据不是「看不见」而是 `MainWindowHandle` 为 0**：隐藏控制台仍会生成 conhost 进程，
所以「conhost 数没变」不能证明没弹框，反过来 conhost 加一也未必弹了框。查法：

```powershell
Get-Process basalt | Select-Object Id, MainWindowHandle   # 必须是 0
```

⚠ Basalt 的 `patch-polystrata-nowindow.mjs` 那套已经用不上了（PolyStrata 已退役，脚本留着做历史）。
Basalt 的窗口问题另有原因，见下面这条 —— 它是**引擎那一层**的 `detached`，不是 python 内部的事。

⚠⚠ **判定「没有窗口」的判据是 `Get-Process WindowsTerminal,OpenConsole` 为空**，
不是「进程的 `MainWindowHandle` 为 0」（控制台窗口属于终端宿主，不在进程自己名下，
四个进程全都报 0 —— 2026-12-12 差点被这个假信号骗过去）：

```powershell
Get-Process WindowsTerminal,OpenConsole -ErrorAction SilentlyContinue   # 启动前后都应为空
```

## 三条会致命的契约

删掉任何一条，这套东西立刻失效而且**不报错**。

**① 路由必须带 Authorization 头。** pi-ai 在既无 apiKey 又无该头时直接 throw
`No API key for provider`，请求还没发出去就失败。本地服务不校验，是客户端库的问题。

**② 路由条目与默认模型条目必须同进同退。** 只写路由：模型在列表里但默认不走它。
只改默认模型：指向一条不存在的路由，请求全部失败。

**③ 注册给客户端的 contextWindow 必须是实测值，不是配置值。** 引擎显存不足时会降级，
而 Harness 按声明值规划请求。错位 → 从第二轮起 context shift 失败、usage 全为 0，
看起来像「模型不干活」。所以 `start` 是**探活之后再取 `/health` 的实测值**写进路由。

## 一条会致命的操作顺序：悬空绑定

`start` 第一行清掉可能残留的旧绑定；`stop` 先解绑再杀进程。
顺序反了会留下一段「默认模型指向死端点」的窗口 —— 那期间 Harness 发的**每一个**请求都失败，
**连本该正常的云端对话也失败**，症状是「本地模型功能全废」。

`taskkill /F` 走 TerminateProcess，Node 的 JS 处理器一个都不会运行 ——
所以「进程一停就解绑」不能只写在服务里。两道补充：① 服务正常关停时自己解绑；
② **控制面看门狗**每 5 秒查一次，发现「绑定仍生效但服务已停」就自动还原。
⚠ 看门狗随桌面窗口一起收：只用命令行又从不打开面板时，强杀留下的悬空绑定不会自愈
（`start` 的第一行会清掉它，或手动 `unbind`）。

## 构建桌面产物

```bash
node build/build-app.mjs                       # Electron 应用（改界面不需要重建）
node build/build-launcher.mjs                  # SEA 启动器 → dist/LocalModelBridge.exe
node build/build-launcher.mjs --to-desktop     # 额外同步一份到桌面（会写 C 盘）
```

⚠ 改 `build/launcher.cjs` **必须重新构建启动器** —— SEA 的 blob 是构建期快照。
`desktop/`、`src/`、`control/` 都是磁盘文件，改完重启窗口即生效。
⚠ 启动器 `detached` 拉起 Electron 后立刻退出，所以窗口独立存活（任务管理器结束它不会带走窗口）；
退出回执由应用自己写进 `logs/launcher.log`。
