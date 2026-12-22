# 切换到 KVMem 0.19.1 / PolyStrata + Qwen3.5-35B-A3B（2026-11-01）

## 一句话结论

**能用，但没到宣传的那个数**：8 GB 显存档上 Qwen3.5-35B-A3B Q4_K_M 跑通，
200K 级上下文实测通过，decode 预热后 27–40 tok/s（宣传是 40+），
瓶颈不在显卡而在**这台机器只有 16 GB 内存**（22 GB 权重靠 mmap 按需读，专家缓存只能装 20%）。

## 换的是什么

| 层 | 之前 | 现在 |
|---|---|---|
| 引擎 | ninfer-serve 0.11.0（自编 sm_120a） | KVMem 0.19.1 里的 **PolyStrata 0.19.poly1**：前端 `runtime\python\python.exe tools\polystrata\server.py` + worker `workers\polystrata\strata-poly.exe` |
| 模型 | `bonsai2_27b_swift_ptq1_v3.ninfer`（27B 稠密三元） | `Qwen3.5-35B-A3B-Q4_K_M.gguf`（35B MoE，激活 3B，40 层 / 256 专家 / 8 激活） |
| 上下文 | 262,144（池 12K–29K，超池靠环检索） | 262,144（历史住 RAM，显存只放当前请求） |
| 兼容层 | 桥 :8780 → 引擎 :8084 | **不变**（Poly 剖面改用 :8095，避免与 ninfer 的日志/端点混在一起） |

包与模型都落在 `E:\local-models\`：
- `E:\local-models\kvmem-0.19.1\kvmem-v0.19.1-windows-x64-nvidia-50-unified\`（解压后约 1.3 GB）
- `E:\local-models\qwen35-35b-a3b\model\Qwen3.5-35B-A3B-Q4_K_M.gguf`（20.5 GiB，ModelScope 的 unsloth 镜像）

## 改了哪几处

| 文件 | 改了什么 | 为什么 |
|---|---|---|
| `bridge.config.json` | 新增剖面 `qwen35-35b-a3b` 并设为 `activeProfile`；`--thinking-mode on --thinking-budget 4096`；`workerImage`；`admission.*` 三个标定值 | 引擎换了，启动参数整套不同 |
| `src/upstream.mjs` | `serve.env` 支持 `%NAME%` 展开（新 `expandEnv`） | `runtime\cuda` 必须追加进 PATH，抄一份系统 PATH 进配置会在系统更新后静默失效 |
| `src/endpoints.mjs` / `src/upstream.mjs` | 补刀镜像名改用 `model.serve.workerImage` | 前端是 python.exe、真正占显存的是 strata-poly.exe；按 python 补刀会误伤本机其它 Python |
| `src/schema.mjs` | 新增 `model.serve.workerImage`、`admission.timeBudgetSec/prefillTps/decodeTps` | 上面两件事 + 时间预算按剖面标定 |
| `src/validate.mjs` | 认 `--context` / `--model-alias` 这两个 PolyStrata 的 flag 名 | 不认的话「上下文/模型名两处同进同退」这两条守门对它静默失效 |
| `src/admission.mjs` / `src/proxy.mjs` | 时间预算的速度常数可按剖面传入（`speedOf`） | PolyStrata 的 prefill 只有 ninfer 的一半左右，用 650/28 标定会把输出额度算错 |
| `scripts/selftest.mjs` | 断言从「两个剖面」改为按配置推导；新增两条 Poly 的守门用例 | 写死剖面名会让自检在换模型后集体变红，而真正该测的没测到 |

自检：**209 项全过**（`node scripts/selftest.mjs`）。

## 实测（RTX 5070 Laptop 8 GB / Ryzen 9 8945HX / 16 GB / NVMe）

| 项 | 数值 | 备注 |
|---|---|---|
| 加载 | 7.8–13.6 s | 首次要导出 tokenizer，之后走缓存 |
| 显存 | 7.5 GB / 8.15 GB | 常驻专家 3.25–3.7 GiB（≈2100/10240 个） |
| 内存 | worker 工作集 9.5–10 GB | 系统 free 常年 <0.5 GB；22 GB 权重靠 mmap |
| decode（400–700 token 回答） | 26.9 / 35.3 / 40.4 tok/s | 三个连续请求，越跑越快（专家缓存命中率上升） |
| decode（冷启动首轮） | 18.4–27.5 tok/s | |
| prefill @ 8.8K | 825 tok/s | |
| prefill @ 68.9K | 322 tok/s（217 s） | 答对「2000 段，编号从 0 开始」 |
| prefill @ 201.9K | 平均 229 tok/s，**883 s（14 分 43 秒）** | 起步 733、后段 ~255；答对「5800 段，从第 0 段开始」 |
| 思考（开，上限 4096） | 流式 459 帧｜思考 1571 字符 + 正文 74 字符｜非流式 26.9 s / 358 token | 与 ninfer 剖面同形态：`delta.reasoning_content` 逐帧外发 |
| 思考关掉时 | 96 token 正文、3.4 s | 只在 `maxTokens < 4K` 时才需要，否则别关 |

## 坑（按踩到的顺序）

1. **`0xC0000135` 就是缺 DLL**：worker 要 `runtime\cuda` 里的 cuBLAS。包里的启动脚本自己会设，
   我们直连 `server.py` 时必须自己加 PATH。`--dry-run` 也检查不出来（它不启动 worker）。
2. **前端与 worker 是两个进程**：`stop` 按端口杀的是 python，worker 要等它自己察觉 socket 断开才退，
   实测延迟十几秒、期间显存不释放。所以配置里要用 `workerImage` 指名补刀。
3. **`--gpu` 要 UUID**（`GPU-49a2…`），写 `0` 会被 `parser.error`。
4. **`--source` 必须指向 `backends\polystrata`**（里面要有 `serve/server.py` 与 `serve/kvmem.py`），
   不是包根。
5. **undici 的 `bodyTimeout` 默认 300 秒**：200K prefill 要 8 分钟，用 `fetch` 测会在半路被掐
   （引擎日志写成 `cancel, cancel=True`，看起来像引擎自己崩）。测长上下文必须用 `node:http` + `timeout 0`。
6. **它不自报池**：`/health` 里没有 pool，桥的准入层 `available == null` 时**直接放行**，
   连时间预算都不算。长题面的保护交给引擎自己的容量检查（实测超了会排队/拒绝，不会静默丢中段）。
7. **这份量化没有 MTP 权重**：`--mtp-drafts` 需要模型内置 nextn 层，unsloth 的 Q4_K_M 里
   `qwen35moe.nextn_predict_layers` 不存在。想用投机解码要换带 MTP 的量化（如 AesSedai 那份）。
8. **`strata-poly.exe` 是 CONSOLE 子系统**：Python 的 `subprocess.Popen` 拉起它时会给它新建一个
   控制台窗口 —— 就是「打开弹好几次黑框」。而**关掉那个黑框等于杀掉 worker**：服务从此静默失效，
   桥的 `/health` 还写着「上下文 262144」，`/v1/models` 返回空列表。
   修法：`server.py` 的 `popen()` 加 `creationflags=CREATE_NO_WINDOW`（`images.py` 同）。
   判据是 `MainWindowHandle` 为 0，不是「看不见黑框」——隐藏控制台仍会有一个 conhost 进程。
   补丁脚本 `scripts/patch-polystrata-nowindow.mjs`（幂等），**升级 kvmem 包后必须重跑**。

## 黑框这一条的实测

| 时刻 | `strata-poly` 的 MainWindowHandle | 现象 |
|---|---|---|
| 修之前 | 非 0（有窗口标题 `E:\local-models\kvmem…\strata-poly…`） | 双击→点启动，弹 1–2 个黑框；关掉窗口 worker 就没了 |
| 修之后 | **0** | 同一条链路（桌面 exe → 面板「启动」）不再出现可见窗口 |

**还有第二条黑框，来自 `nvidia-smi`，而它的解法与直觉相反：**

本机的默认终端是 **Windows Terminal**，所以**任何一次「新控制台分配」都会闪一个标签页**。
`spawn(..., { detached: true })` 是 `DETACHED_PROCESS`，语义是**「这个进程没有控制台」** ——
看起来更干净，实际让情况变糟：它拉起的子进程都是 CONSOLE 程序（`nvidia-smi`、python、worker），
没有控制台可继承，只能**自己申请一个** → Terminal 起来 → 闪。

**正解：`windowsHide: true` 且不要 `detached`。** `CREATE_NO_WINDOW` 是「给一个**隐藏**控制台」，
子进程继承它，全程不新建。判据不是「看不见黑框」，而是采样里**不出现 `OpenConsole` / `WindowsTerminal`**。

改了三处：`proc.mjs` 的 `run()` 与 `spawnDetached()`、`vram.mjs` 的 nvidia-smi。
界面侧再加一层保险：`inspect.mjs` 不再自己调 `nvidia-smi`，只读服务落盘的 `state/vram.json` ——
因为「打开桌面程序」时服务通常还没起，那条路径上每轮询一次就要 spawn 一次。

采样证据（修前 → 修后）：

```
修前 5.04s nvidia-smi 23520
     5.04s OpenConsole 7876      ← 控制台宿主被新建
     5.20s WindowsTerminal 20456 ← 屏幕上闪的那一下
修后 18.32s nvidia-smi 5832
     22.37s nvidia-smi 612       ← 只剩进程本身，没有 OpenConsole
```

顺带修掉的两个真问题：

- **空模型列表被当成「就绪」**：残留前端答 `{"data": []}` 时，旧判据只看 `id` 是否存在，
  于是界面显示「已就绪」，实际一个模型都没有。现在要求 `data[0].id` 非空。
- **stop 收不掉残留前端**：`netstat` 在这台机器偶发枚举不到监听行，只按端口杀会漏。
  现在 `state/engine.pid.json` 记下 spawn 的 pid，stop 先 `taskkill /T /F` 收进程树。

## 200K 上下文到底能不能用

能，但要接受三件事：

- **读得慢**：201,918 token 的 prefill **883 秒（14 分 43 秒）**，平均 229 tok/s（起步 733、后段掉到 255）。
  这是 8 GB 显存 + 16 GB 内存的固有代价，不是配置问题 —— 显存只能常驻 20% 的专家，
  阅读过程中 22 GB 权重一直在从 SSD/内存里换。
- **客户端要等得住**：Harness 自己的请求超时如果小于 15 分钟，长请求会失败。桥的心跳只管连接不断。
- **内存贴着上限**：host KV 4 GiB 约合 340K token，200K 只用了约 2.4 GB；再多就得靠
  `--disk-path` 的 SSD 分层（已配 16 GiB，本次实测没触发）。

## 工具调用

- 透传链路正常：给 `read` 工具，模型回 `finish=tool_calls` + `arguments={"path":…}`（直连与经桥都验过）。
- ⚠ **桥的 `tools.keep` 白名单会静默过滤未列名的工具**。实测 `get_weather` 经桥时模型直接说
  「我无法调用工具」（因为工具表里根本没有它），直连 8095 则正常返回 `tool_calls`。
  这是**既有设计**（收窄工具表省前缀），不是本次切换引入的；接 MCP 工具时要记得把名字加进白名单。

## 回滚

`_backup/polystrata-switch-2026-11-01/` 里有 `bridge.config.json`、`src/upstream.mjs`、`src/validate.mjs` 的原件。
切回 27B：

```bash
node bin/control.mjs switch bonsai2-27b
```

（`bonsai2-27b` 剖面原样保留，引擎与模型件都还在盘上，没有删。）
