# local-model-bridge

[![CI](https://github.com/lolmygod/local-model-bridge/actions/workflows/ci.yml/badge.svg)](https://github.com/lolmygod/local-model-bridge/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)
[![Platform](https://img.shields.io/badge/Platform-Windows%20x64-blue.svg)](docs/GITHUB-SETUP.md)

**60 tok/s 输出 · 1,100 tok/s 预填充**，本机 RTX 5070 Laptop 8 GB 跑 Qwen4-35B-A3B，上下文 196,608。

<p>
  <img src="docs/assets/panel.png" width="49%" alt="DeepSeek Harness 里的本地模型面板：预填充 1,144 tok/s">
  <img src="docs/assets/harness-stats.png" width="49%" alt="DeepSeek Harness 会话统计：输出速度（TPS）63 tok/s">
</p>

把本机推理引擎接到 OpenAI 兼容端点，供 DeepSeek Harness、WorkBuddy 等客户端切到本地模型。一个 Node 兼容层（`:8780`）负责协议转换、准入和接入绑定；一个 Rust + WebView2 小窗口负责启停和看显存。

## 为什么是两层

客户端都认 OpenAI 线格式，引擎不直接给。中间这层负责三件客户端看不到的事：估算题面与输出时间、超长输出分段续写、把当前状态写进客户端配置。引擎是上游二进制，改不了，所有逻辑都在兼容层做。

```
DeepSeek Harness ─┐
                  ├─→ 兼容层 :8780 ─→ 引擎 :8095 ─→ 本地权重（不入库）
WorkBuddy ────────┘      ↑
              Rust 控制台（启停 / 显存 / 绑定）
```

## 本机实测

| 项 | 值 |
|---|---|
| 引擎 | Basalt 0.7.3（windows-x64 预编译包，内含 Python 3.13 `.venv`） |
| 模型 | Qwen4-35B-A3B STQ 2.500bpw（单文件 `.basalt`，24.68 GiB，含视觉塔与 MTP 草稿头） |
| 硬件 | RTX 5070 Laptop 8 GB / Ryzen 9 8945HX / 16 GB RAM |
| 上下文 | 196,608（约 190K） |
| 输出额度 | 49,152（约 49K） |
| 输出速度 | 60 tok/s |
| 预填充 | 1,100 tok/s |

## 目录

| 路径 | 内容 |
|---|---|
| `bridge/` | 兼容层与控制面，Node.js ESM，零第三方依赖 |
| `panel/` | 桌面控制台，Rust + WebView2，单 exe 909 KB |
| `models/` | 资产登记表 `registry.json` 与说明，不含权重 |
| `scripts/` | 维护脚本：`sync-from-local.mjs`（从本机三处同步，2 MiB 闸门）、`ci-setup.mjs` |
| `docs/` | GitHub 设置清单、截图 |

模型权重、引擎、CUDA 工具链、构建产物和日志都不在仓库里。`.gitignore` 排除 `.basalt`、`*.gguf`、`node_modules`、`target/`、`logs/`、`state/`，同步脚本另有 2 MiB 单文件闸门。怎么准备权重见 [models/README.md](models/README.md)。

## 快速开始

需要 Windows 10/11 x64、Node.js 20+、8 GB 显存、16 GB 内存。

```bash
# 1. 放好引擎与权重（见 models/README.md）

# 2. 复制配置，把 <LOCAL_MODELS_DIR> 和 <CHANGE_ME_LOCAL_TOKEN> 换成实际值
cp bridge/bridge.config.example.json bridge/bridge.config.json

# 3. 启动兼容层（拉起引擎 → 等就绪 → 按实测上下文写绑定）
cd bridge
node bin/control.mjs start
node bin/control.mjs status
node bin/control.mjs doctor

# 4. 桌面控制台（可选）
cd ../panel
cargo build --release
# 把 LocalModelBridge-RS.exe 和 WebView2Loader.dll 放同一目录后双击
```

## 接入时容易踩的坑

有几处配置错了不会报错，功能只是悄悄失效：

- 路由里必须带 `Authorization` 头。客户端库在既无 apiKey 又无此头时直接抛 `No API key for provider`，连请求都发不出去。
- 路由条目和默认模型条目要一起改。只改路由，默认不走它；只改默认，指向不存在的路由，整条链路失败。
- 写给客户端的 `contextWindow` 要用启动后从 `/health` 读回的实测值，不要用配置文件里的目标值。引擎显存不够时会降级，声明值偏大时从第二轮开始 context shift 失败，usage 全是 0。
- `start` 第一行清旧绑定，`stop` 先解绑再停进程。顺序反了会留一段默认模型指向死端点的窗口，那期间连云端对话也会失败。
- 服务只监听 `127.0.0.1`，没有真正的鉴权，不要改成 `0.0.0.0`。

## 测试

```bash
node bridge/scripts/selftest.mjs            # 225 项纯逻辑自检，不占显存
node bridge/scripts/smoke.mjs               # 23 项端到端，需要服务在跑
node bridge/scripts/selftest-bind.mjs       # 38 项 Harness 绑定
node bridge/scripts/selftest-workbuddy.mjs  # 25 项 WorkBuddy 条目写回
```

GitHub Actions 每次 push 跑 Node 自检和 Rust `cargo check`，配置见 [.github/workflows/ci.yml](.github/workflows/ci.yml)。

## 文档

| 文档 | 内容 |
|---|---|
| [GitHub 设置清单](docs/GITHUB-SETUP.md) | 大文件、换行符、凭据、分支保护、Release、常见报错 |
| [兼容层说明](bridge/README.md) | 剖面、机制、验证命令 |
| [机制总览](bridge/docs/机制总览.md) | 准入、时间预算、分段续写、可见化 |
| [踩坑实录](bridge/PITFALLS.md) | 逐条问题与判据 |
| [交接记录](bridge/HANDOFF.md) | 项目状态与运行细节 |
| [桌面控制台](panel/README.md) | Rust/WebView2 实现与窗口坑 |
| [贡献指南](CONTRIBUTING.md) · [安全策略](SECURITY.md) | 提交规范与漏洞报告 |

## 许可

源码采用 [MIT](LICENSE)。模型权重、推理引擎、CUDA / WebView2 运行库与客户端软件遵循各自许可，不在本仓库分发。
