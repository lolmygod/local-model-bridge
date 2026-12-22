# 踩坑存档（按主题归并）

> 2026-10-22 收尾时把 27 轮逐轮记录**按主题重组**：同一条教训在十多轮里反复出现时，
> 按轮次读是学不会的。逐轮原文在 `docs/历史记录-2026-10-22.md`（有取证价值）。
> **每条都给判据** —— 没有判据的坑下次还会踩。

## 一、本机环境事实（照抄，不要重新推断）

| 项 | 值 |
|---|---|
| 机器 | Windows，RTX 5070 Laptop（Blackwell，**sm_120**） |
| 显存 | **8151 MiB**；空载 0.6–2.2 GB（Wallpaper Engine 波动大），跑 27B 约 6.7 GB |
| 引擎 | `ninfer-serve` 0.11.0（sm_120a），**外部进程**；exe 与 12 个运行库 DLL 必须同目录 |
| 模型 | Ternary-Bonsai-2-27B（PTQ1 三元量化），权重 5.5–5.9 GiB，原生上下文 262,144 |
| KV 池 | `--kv-capacity auto`：引擎按 `NINFER_KV_WINDOW` 与本机可用显存自定，实测 14K–40K token |
| Harness | `E:/deepseek/resources/app.asar`；pi-ai `@earendil-works/pi-ai`；注入点 `~/.dsh/profiles/desktop/cordis.patch.yml` |
| node / Electron | `runtime/node/node.exe` v22.22.2；Electron 33.4.11（内置 Node 20.18.3） |

⚠ `NINFER_KV_WINDOW` **不是滑动窗口，是 KV 池的容量声明**（上限 ≈ window/64 + prefill 页）。
2026-10-22 为「让窗口不大于池」把它从 65,536 降到 12,288，池从 28,928 掉到 13,184 —— 自断一半。

## 二、「改了却没生效」类 —— 本项目最高频的事故族

**① 输出预算写进了引擎不读的字段。** 引擎 `openai_chat_request.cpp` 先读 `max_completion_tokens`，
没有才退回 `max_tokens`。Harness 发的正是前者，而桥一直只改后者 ⇒ 准入、池保护、分段续写、
思考推导**全部作废**，而日志显示「已压到 11,669」、引擎收到 32,768。
判据：`status` 的「引擎上次收到 N」必须与桥算的数一致（那一行读引擎日志的 `max output`）。

**② `restart` 不保证换实例。** `start` 的成功判定只是「前门有人应答」，不管跑的是不是新代码。
实测改了 3 个文件全部没上线，用户的真实请求跑的是旧代码。
可靠流程：`stop` → `curl` 确认两个端口都探不通 → `start` → **用新代码独有的痕迹验证**。

**③ `log.info` 这个方法曾经不存在。** `src/log.mjs` 只有主函数（info 级）+ `warn` + `error`；
把告警改成 `log.info(...)` 会抛在启动路径上 ⇒ `start` 挂 4 分 7 秒且一句「已就绪」都不打，
看着像「引擎起不来」。已给 logger 补上 `log.info`。
⚠ 另一面更阴：`log.info?.()` 的**可选链让它永远不执行** ⇒ 该打的日志一条没打，比报错更难查。

**④ 给多行拼接常量后面插代码，锚点要取到分号。** 把 helper 插进 `MALFORMED_RETRY` 两行中间，
把它劈成语法错误。`node --check` 立刻抓到，但根因是补丁锚点只取了第一行。

**⑤ 删 import 删错一行，语法检查发现不了。** 拆 `doctor.mjs` 时误删 `import { vram }`
（stop 还在用）与整行 `import { readPoolMemory, rememberPool }`（后者还在用）。
`node --check` 只查语法、不管标识符，两次都能过，直到运行到那一行才 ReferenceError。
⇒ 自检里固化了「导入卫生」：每条 import 的符号都要在本文件用到、且确实被对方导出。

## 三、「静默出错」类 —— 不报错，但结论全错

**① `JSON.stringify` 把 `undefined` 静默省略。** `wireUsage` 读驼峰 `promptTokens`、
流式传的是下划线 `prompt_tokens` ⇒ usage 帧除 `total_tokens: null` 外**全丢**。
症状只是「usage 看起来是空的」，客户端的上下文表盘一直空着。
⇒ **跨层的数据先核对键名，再核对值。**

**② `bridge.log` 是覆盖模式写的 ⇒ `tail` 看到的是旧日志。** 新内容短于旧内容时旧尾部残留，
`grep` 与 `tail` 结论打架即此错位。曾被它误导 20 分钟。

**③ 判活别用 netstat，用 curl。** 服务 `curl /health` 返回 200 而 netstat 查不到 LISTENING
（TIME_WAIT 残留连接）。据此判「服务已死」差点误杀别人的进程。

**④ 测试会把生产数据污染。** 校准系数被 smoke 的小请求带飞：固定开销占比高 ⇒ 比值 4.69 被当真值
⇒ 系数飙到 2.98 ⇒ 正常请求的题面被高估三倍。修：只采信 ≥2,048 token 的样本 + 几何平均。

**⑤ 「测试污染」会掩盖真问题。** 混看 60 条请求得到「题面 p50 3,105、0/60 超池」；
把真实会话（带工具表或题面 ≥5.3K）分离出来后是「p50 15,645、p90 39,193」。
**前七轮一直在优化一个不存在的瓶颈。**

**⑥ 删功能时要同时删测试，而不是让测试静默变成 no-op。** `requireEmbedded` 的语义是
「不是 embedded 就 exit 2」，内置引擎删掉后 6 个脚本全以「不适用」结束 ——
编排脚本若只判 `!== 1`，看到的就是「通过」。

## 四、超时与断连类

**① Node 的 HTTP 服务端默认 `requestTimeout = 300000`（5 分钟）。** 长回答会被它掐死：
引擎记 `cancelled`、客户端拿到 **502「上游引擎不可达」**，而引擎那边照跑完。
判据：失败时刻是不是**恰好 5 分 07 秒**。修：`server.requestTimeout = 0`。

**② `fetch`（undici）的 `headersTimeout` 也是 300000。** 非流式请求在引擎算完之前
**一个响应头都不发** ⇒ 长 prefill 时 undici 自己 abort。修：非流式改走 `node:http`（默认无超时）。

**③ 客户端断开时 Node 发的是 `aborted`，不是 `end`/`error`。** 只等这两个的 Promise
**永不 settle** ⇒ `finally` 不执行 ⇒ 连接挂着、队列槽位被占。修：同时听 `end`/`error`/`aborted`/`close`。

**④ 客户端断开后必须主动 `upstream.destroy()`。** 不断 ⇒ 引擎不知道没人要了，**继续算完**
（实测 105 秒），而 `--max-concurrency 1` 让后面所有请求全排队 ⇒ 用户按「停止」却看到整条链卡住。
修后第二个请求 **105.8 s → 1.5 s**；引擎侧记 `cancelled during transport | HTTP 499`。

## 五、引擎边界类（8 GB 卡的硬约束）

**① 题面超池时引擎只有两种结局，没有第三种。** 引擎自己会打：
`prompt exceeds the resident Device KV pool … the MIDDLE of such a prompt has been measured
to go missing with no error line, HTTP 200 and a plausible wrong answer`。
也就是**静默丢中段给出错答案**，或者 `demote-other short` ⇒ `context cache exhausted`
⇒ **整进程退出、无 FATAL、无栈**。⇒ 兼容层的准入层是唯一能防住它的地方。

**② `--recover-invariant-failures` 不覆盖 `context cache exhausted`**（它只管 `invariant` 文案）。
指望它兜底会失望。

**③ `--kv-headroom-mib` 要按本机桌面占用定。** 抄上游的 1024 会让引擎在 `finalizing target`
阶段直接拒启（报文带两个精确字节数：`requires 1073741824, only 684486656 available`）。本机用 320。

**④ 8 GB 卡上别同时要 MTP 和大池。** MTP 多吃 0.42 GiB 权重 ⇒ 池从 26,432 掉到 3,328，
而池 < 题面时引擎直接 HTTP 500。**0.42 GiB 权重 ≈ 25K token 的池。**

**⑤ 命令行参数不能带非 ASCII。** `--thinking-budget-message "中文…"` 让引擎以
`failed to normalize UTF-8 text as NFC: Invalid UTF-8 string` **起不来** ——
报错指向编码规范化，实际是 Windows 的 argv 编码。要传文字就用 ASCII。

**⑥ 单次输出租约超过池 = 打挂引擎。** 实测 prompt 5,309 + 输出 18,115 ≈ 23.4K 对 24.9K 池 ⇒
`active KV snapshot full page is not stable`。修法不是「少要点」，是**按池把单次预算夹紧**。

**⑦ `thinking_budget` 有硬下限 1,024**（小于它直接 400）。所以「把思考压到 256 抢救」走不通，
最小段长要 ≥ 2,048。

**⑧ 上游已知未修**：`forced-token sequence frontier is invalid`（issue #8，补丁未合并）、
畸形工具调用被包装成 `malformed_tool_call`（客户端不认识 ⇒ 行动凭空消失）。

## 六、机制设计类（这四条是 2026-10-22 的核心结论）

**① 三个预算都要算，唯独「时间」最容易被忘。** 单轮 7 分 15 秒 ⇒ 客户端超时回滚 ⇒
同一会话 `msgs 11→23` 重试 3 次。**「思考太短」与「顽固跑不完」是同一根因的两面**：
思考预算加到 16,384 ⇒ 单轮跑到 7 分钟。修：`题面/650 + 输出/28 ≤ 210s`，先定时长再倒推 token。

**② 截止点要按**动态额度**的百分比，不要用固定值。** 「思考 75% + 正文保底固定 1,024」
在段预算动态时必然失衡（5,833 时思考 4,375/正文 1,458；2,048 时正文保底比段预算还大）。
改为首段 40% / 续写段 25% / 正文硬底 30%。

**③ 「被截断才续写」只覆盖一半场景。** 提示写「要求写满 3000 字」，模型写到 1,824 字就自己
`finish=stop` ⇒ 链路提前结束。⇒ 桥读这个目标，差得多就明确告诉它还差多少字。

**④ 桥的介入必须让用户看见。** 夹紧/裁剪/续段/补写/抢救此前只进 `bridge.log`，
用户眼中全是「模型自己变短了 / 不写了 / 答非所问」。⇒ 以 `〔桥〕` 前缀进 reasoning 面板
（载体选 reasoning 而非正文：Harness 把它显示在独立面板，正文零污染）。

**⑤ 分段续写的停机条件缺一不可**（`finish!=length` / `tool_calls` / 无正文 / 段数）：
少第一条会把「写完了」也续一段；少第二条会把给客户端执行的工具调用吞进第二段；
少第三条会在「思考吃光预算」时空转。

**⑥ 续写提示必须引用断点原文。** 只写「请接着写」不够：实测数字任务第 2 段还连续，
第 3 段却从 1 重新开始 —— 模型看不到「停在哪」，只看到最初的「从 1 开始」。

## 七、测试与验证纪律

**① 纯逻辑自检覆盖不到启动路径。** 两次运行期错误（`config is not defined`、`log.info is not a function`）
都是自检全绿之后才在真机暴露。⇒ 改 `upstream.mjs`/`serve.mjs`/`control.mjs` 启动段后**必须真启动一次**。

**② 「是否在跑」看端点表，不看前门。** 前门死了但引擎还活着时，`probe()` 报 `stopped`，
于是照常 spawn，而新引擎撞端口起不来、旧引擎被探活当成自己的接管下来
⇒ `/health.model.pool` 变 `null`，看起来像「引擎不自报池」。

**③ 项数一律以脚本自己打印的那一行为准**，不要照抄别处的历史数字。退出码 0 才算通过，
而退出码由 `scripts/lib/assert.mjs` 统一给（别再在脚本里手写 `process.exit`）。

**④ 凡是「服务在跑」的检查，一律走 `scripts/e2e-stack.mjs`。** 手搓 shell 时任何一步失败
都会把服务留在后台占着 6.7 GB，下一次验证以「显存不足」开始。

**⑤ 量显存上限之前先把显存放干净**：`nvidia-smi` 空闲要回到桌面基线。
第一轮最大的错就是没做这件事 —— 假上限 34816 就是这么来的。

**⑥ 审计「透传是否完整」要用探针抓字段，不要读代码下结论。** 读代码会漏掉「其实已经通了」
这件事，从而去改不该改的地方（2026-10-22 因此差点重写本来就没问题的透传层）。

## 八、Windows / 进程细节（仍然有效）

**① `windowsHide: true` 会连 GUI 子进程的第一个窗口一起藏掉（最隐蔽）。** 双击 exe 无反应，
日志每行都成功、`tasklist /v` 标题「暂缺」。因：该状态被继承到子进程第一个窗口。
修：只有 `electron.exe` 那处去掉；`nvidia-smi`/`netstat`/`taskkill` 等控制台子系统必须保留。

**② 启动器不是父进程。** 挂 `child.on('exit')` 等 electron ⇒ 谁杀启动器谁带走窗口。
修 `{ detached: true }` + `child.unref()`；代价是看不到退出码，回执由 `desktop/main.cjs` 写进
`logs/launcher.log`（`[OK] electron spawned` = electron 没起来；`窗口首次绘制完成` = 真画出来）。

**③ `taskkill /F` 走 TerminateProcess，Node 的 JS 处理器一个都不会运行** ——
所以「进程一停就解绑」不能只写在服务里，需要看门狗补（见 README「悬空绑定」）。

**④ 单独拷一个 exe 起不来、报 `api-ms-win-crt-*-l1-1-0.dll` 缺失 ≈ 同目录缺它 import 的运行库**，
不是系统缺 UCRT。判据：解析 PE 导入表看它要什么，再看那些 DLL 在哪。

**⑤ Git Bash 的 heredoc 会把 `\` 折成 `\`**，手写 JSON 请求体会得到非法转义。
生成请求体用 python `json.dump`，别手写 heredoc。

## 九、Basalt 栈的坑（2026-12-12 换代当天踩到并修掉的）

**① 引擎会「先报模型、后装权重」。** `/v1/models` 在权重还没装完时就把 id 列出来
（`status: "loading"`），`/health` 也在、但 `loaded: false`；**更早的那一段 `/health` 直接回 503
`{"status":"starting"}`，连 `loaded` 字段都没有**。
只按「/v1/models 有 id」判就绪 ⇒ 桥在加载第 2.1 秒就报「已就绪」，那段时间的请求全排在加载后面。
判据要两段都覆盖：`503` 与 `loaded:false` 都算未就绪（`src/upstream.mjs` 的 `loadStateOf`）。

**② Electron 的 asar 头部按 4 字节对齐，内容起点不是 `16 + headerSize`。**
Harness 11-18 升级后头部字符串长度 5,671,389（不是 4 的倍数），旧写法把起点算早 3 字节，
抽出来的每个文件都带着上一份文件尾巴的残渣（`package.json` 以 `}\n}{` 开头）。
症状极具误导性：`verify-route.mjs` 报 `Unexpected token '}'`，看起来像「路由不通 / 引擎不对」，
**实际是解包错位**。修法：`base = 16 + Math.ceil(headerSize / 4) * 4`。

**③ Basalt 是三层进程：`basalt.exe serve` → `.venv\Scripts\python.exe` → `basalt.exe --serve`。**
**端口在 python 上，显存在最后那层引擎上**。只按端口杀 ⇒ 引擎存活、显存不放（与 PolyStrata 的
worker 同一个坑，只是进程名不同）。剖面必须写 `model.serve.workerImage: "basalt.exe"`，
停止判据是 `tasklist | grep -c basalt` 为 0 且显存回到 1.3–1.6 GB。

**④ 它把专家分成「显存 / 内存 / SSD 三档」，其中只有内存是自己要够了才钉得住。**
16 GB 内存机器上引擎会自己打 `the whole complement does not fit in RAM … the hottest 0.00 GiB
are kept in RAM`，然后把 7.3 GiB 专家留在 SSD 边生成边读 —— 能跑（实测 32 tok/s），
但**专家缓存命中率只有 53.6%**，这是内存的账，不是参数的账。
另外 Windows 会把**页锁内存与显存分配一起记进 commit charge**，加载失败时先看提交量，
必要时加大页面文件（`--ram-reserve-mib` 是「留给系统多少」，不是「给模型多少」）。

**⑤ 本机 pip 装不上依赖，但索引其实是通的。** 症状：`pip install` 报
`Could not find a version that satisfies the requirement numpy==2.5.3 (from versions: none)`，
而同一个 URL `curl` 与 `python urllib` 都 200、页面里也确实有 cp313 轮子。
`--proxy ""`、清 `PYTHONPATH`、换源都无效。**可靠解法：curl 直接下轮子再 `pip install --no-index --find-links`**
（踩到两个细节：`psutil` 只有 `cp3x-abi3` 轮子；`tqdm` 在 Windows 还要 `colorama`）。

**⑥ 下载路径的三个事实**：`huggingface.co` 本机直连不通（超时），`hf-mirror.com` 通且要 `-L`
（不带就只有 1 KB 的重定向页）；GitHub Releases 直连与 `gh-proxy.com` 都是 ~70 KB/s，
**`ghfast.top` 实测 0.86–1.0 MB/s**。

**⑦ 两个 curl 写同一个输出文件 = 静默损坏。** 第二次下载没等第一次结束就 `-o` 同一个路径，
得到 39.9 MB 的坏 zip（`BadZipFile`）。**下载一律先 `TaskStop` 掉旧的、换文件名，最后用官方
`content-length` 与 SHA-256 对账**（`hf-mirror` 的 `.sha256` 旁边就有官方值）。

**⑧ 删除仍然被 safe-delete shim 劫持。** `rm -f` 会失败并打印
`genie-trash … Error during a 'trash' operation`；删目录用 `.NET` 的
`[IO.Directory]::Delete($p,$true)`，遇到只读文件（git 对象）要先清 `IsReadOnly` 再删。


**⑨ `detached` 与 `windowsHide` 同时给时，`DETACHED_PROCESS` 赢 —— 于是窗口回来了。**
`spawn(..., { detached: true, windowsHide: true })` 的语义是「这个进程没有控制台」，
而 Basalt 的 `basalt.exe serve` 会拉起 `.venv\Scripts\python.exe`（**CONSOLE 子系统**）；
它没有可继承的控制台，就**自己申请一个**，Windows 11 交给 Windows Terminal ⇒
用户启动时看到「冒出一个刷 `[server]` 日志的黑窗口」，标题是那个 python 路径。
判据很有迷惑性：**`Get-Process basalt,python | Select MainWindowHandle` 全是 0** ——
控制台窗口属于终端宿主，不挂在进程名下。真正的判据是
`Get-Process WindowsTerminal,OpenConsole` 里有 `StartTime` 与引擎启动**同秒**、标题是那个路径的窗口。
修法：**只有「必须活过调用方」的那次 spawn 用 detached**（`serve.mjs` 自己）；
引擎那一层传 `detached: false`，让 `windowsHide` 真正变成 `CREATE_NO_WINDOW`（隐藏控制台，
python 与引擎都继承它，一个窗口都不出现）。实测：加载 20 秒全程 0 个终端进程，服务正常。

**⑩ 「它一直在读我的 SSD，会不会读坏？」—— 读不磨损，但要看清读的量。**
2026-12-12 实测（生成 6000 token 期间采样 12 秒，`\LogicalDisk(E:)\Disk Read/Write Bytes/sec`）：

| 指标 | 实测 |
|---|---|
| 读带宽 | 平均 **292 MB/s**，峰值 435 MB/s |
| 读 IOPS | **2,656 次/秒** |
| 写带宽 | 平均 **10 KB/s**（峰值 51 KB/s，就是 bridge.log / engine.log 的追加写） |

结论要说清两件事：
① **SSD 磨损只记写入**，读不消耗 P/E 周期 —— 写出量 10 KB/s 换算成一年 ≈ **300 GB**，
一块 1 TB 的消费级盘 TBW 通常 600 TBW 级，这个量可以忽略；旧栈 PolyStrata 才有真正的写
（`kvmem-cache` 的 SSD 分层），那套已随换代删除。
② 但 **292 MB/s 的持续读不是没事**：它占的是 SSD 带宽与随机读延迟，也解释了
`ssd_share` 与 33 tok/s 的关系。想「零盘读」只有把 PLE 表（`--ple-io ram`，**+10.73 GiB RAM**）
与 7.3 GiB 专家都钉进内存 —— 本机 16 GB（且只有一条 16 GB，两个插槽上限 32 GB）不够，
加到 32 GB 才能做到。中间档：`--ple-row-cache`（默认 1,048,576 行 ≈ 90 MiB，可加大）、
`--ple-inflight`、`--vram-reserve-mib` 700→300，只能减少不能消除。
