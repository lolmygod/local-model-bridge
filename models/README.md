# E:\local-models —— 本地模型仓（约定与索引）

> 这个目录**只放模型与模型的伴生物**（权重、引擎、依赖）。
> 常驻程序不在这里 —— `E:\local-model-bridge` 是服务，`E:\WorkBuddy-Files` 是作品。
> 分开的理由：模型是「几十 GB 的静态资产」，服务是「占显存的长驻进程」，
> 混在一起会让备份、迁移、显存排查互相干扰。
> **资产清单以 `registry.json` 为准**（切换器/控制面只认它里面的 id，不认目录名）。

## 现行（2026-12-12 换代后）

```
E:\local-models\
├── README.md                    本文件
├── registry.json                资产登记表（version 3，只有一条）
├── qwen4-35b-a3b\               Qwen4-35B-A3B STQ 2.500bpw
│   └── Qwen4-35B-A3B-STQ-2.500bpw-8GB.basalt   24.68 GiB 单文件（权重+分词器+视觉塔+MTP 草稿头）
├── basalt-0.7.3\                引擎（官方 windows-x64 预编译包，未编译）
│   ├── bin\basalt.exe           serve / generate / bench / probe / vision
│   ├── .venv\                   服务端 Python 3.13 + 9 个钉版依赖（离线装，见下）
│   └── serve\ tools\ data\ docs\  服务端代码、转换工具、专家档位、文档
├── _toolchain\cuda\13.3\        ⚠ 不要删：Basalt 的 CUDA 13 运行库（cudart / cublas）在这里
├── _tools\                      仓内共用工具（下划线开头，不参与登记）
└── _downloads\
    ├── basalt073.zip            引擎原始包（重装用）
    └── whl\                     依赖轮子缓存（重建 .venv 用）
```

- **启动只有一条路**：双击桌面 `LocalModelBridge.exe` → 点「启动本地模型」。
  **全程没有控制台窗口**（2026-12-12 修掉了 Basalt 的 python 自己申请控制台那个窗口）。
- 它做的事：拉 `bin/serve.mjs`（前门 **8780**）→ 拉 `basalt.exe serve`（引擎 **8095**）
  → 等引擎自报 `/health.loaded = true` → 按实测上下文改 Harness 路由 + WorkBuddy 条目。
- 本地当前设定（2026-12-22）：上下文 **196,608（约 190K）**、输出额度 **49,152（约 49K）**；引擎参数 `--kv nvfp4 --max-context 196608 --drafter mtp --ple-io direct --vision dynamic --reasoning-effort high --fit-max-tokens`。
- 实测速度（2026-12-22）：输出 **60 tok/s**｜预填充 **约 1000 tok/s**。
- ⚠ **瓶颈是 16 GB 内存**：桌面同开 Steam++ / 抖音时可用 RAM 不足会触发 `RAM ran out loading`，启动前需留出足够空闲内存。关掉吃内存的程序比调参数有效。

## 重装引擎依赖（本机 pip 装不上时的唯一可靠路）

```powershell
cd E:\local-models\basalt-0.7.3
py -3 -m venv .venv
.\.venv\Scripts\python.exe -m pip install --no-index --find-links E:\local-models\_downloads\whl `
  numpy==2.5.3 jinja2==3.1.6 markupsafe==3.0.3 regex==2026.9.10 pyyaml==6.0.3 `
  tqdm==4.70.1 pillow==12.3.0 pypdf==7.0.1 psutil==7.2.2 colorama
```

> 为什么不直接 `pip install -r requirements.txt`：本机 pip 对索引页报
> `from versions: none`（页面里明明有轮子，`curl` 与 `urllib` 都是 200）。
> 详见 `E:\local-model-bridge\PITFALLS.md` §九⑤。

## 已退役（2026-12-12 删除，别再找）

| 曾在这里 | 体积 | 为什么退役 |
|---|---|---|
| `qwen35-35b-a3b`（Qwen3.5 35B-A3B Q4_K_M GGUF，PolyStrata 用） | 22 GB | 被 Qwen4 取代 |
| `bonsai2-27b-swift-ptq1`（三元 27B + 识图 GGUF + 自编 ninfer） | 23 GB | 识图已并入 Qwen4 包 |
| `kvmem-0.19.1`、`ninfer-0.11.0-20261019` | 2.8 GB | 引擎换代 |
| `upstream-ninfer-fusion`、`llama-pr-ptq1-mmv`、`qwen35-9b`、`kvmem-cache` | 少量 | 同上 |

旧栈的日志与验证产物归档在 `E:\local-model-bridge\logs\archive-old-stack-2026-11\`；
换代前的配置与状态备份在 `E:\local-model-bridge\_backup\retire-qwen35-2026-12-12\`。
