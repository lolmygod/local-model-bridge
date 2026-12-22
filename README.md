# local-model-bridge

[![CI](https://github.com/lolmygod/local-model-bridge/actions/workflows/ci.yml/badge.svg)](https://github.com/lolmygod/local-model-bridge/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)
[![Platform](https://img.shields.io/badge/Platform-Windows%20x64-blue.svg)](docs/GITHUB-SETUP.md)

把本机 GGUF / Basalt 推理引擎包成 **OpenAI 兼容端点**，让 DeepSeek Harness、WorkBuddy 等客户端以一行配置切到本地模型；配套 Rust/WebView2 桌面控制台负责启停、显存观察与接入切换。

```
DeepSeek Harness ─┐
                  ├─→ 兼容层 :8780 ─→ 推理引擎 :8095 ─→ 本地权重（不随仓库分发）
WorkBuddy ────────┘      ↑ 准入 / 时间预算 / 分段续写 / 可见化
                         ↑
               Rust 桌面控制台（启停 / 状态 / 绑定）
```

> **仓库边界**：这里只放源码、文档和资产清单。模型权重（24.68 GiB）、推理引擎（292 MiB）、CUDA 工具链（2.4 GiB）、编译产物与运行日志全部由 `.gitignore` 排除，不在 Git 历史中。

## 三个组件

| 组件 | 本机安装位置 | 仓库位置 | 技术栈 |
|---|---|---|---|
| 兼容层服务与控制面 | `E:\local-model-bridge` | [`bridge/`](bridge/) | Node.js ESM + 可选 Rust 零依赖桥 |
| 桌面启停控制台 | `E:\WorkBuddy-Files\local-model-bridge-panel` | [`panel/`](panel/) | Rust + WebView2（909 KB 单 exe） |
| 模型资产清单 | `E:\local-models` | [`models/`](models/) | `registry.json` + 说明文档 |

本机三处目录与仓库的同步由 [`scripts/sync-from-local.mjs`](scripts/sync-from-local.mjs) 完成，带 2 MiB 单文件闸门，防止误把权重提交进 Git。

## 现行档位（实测）

| 项 | 值 |
|---|---|
| 引擎 | Basalt 0.7.3（windows-x64 预编译包，含 Python 3.13 `.venv`） |
| 模型 | Qwen4-35B-A3B STQ 2.500bpw（单文件 `.basalt`，24.68 GiB，含视觉塔与 MTP 草稿头） |
| 硬件 | RTX 5070 Laptop 8 GB / Ryzen 9 8945HX / 16 GB RAM |
| 上下文 | 196,608（配置为实测值，非声明值） |
| 速度 | decode 36–40 tok/s · prefill 716.7 tok/s @4.8K · TTFT 1.34–1.41 s |
| 显存 | 7,147 / 8,151 MiB |
| 硬边界 | **16 GB 物理内存**，不是显存：约 7.3 GiB 专家常驻 SSD 按需读 |

## 快速开始

1. 按 [`models/README.md`](models/README.md) 准备引擎与权重（从各自上游下载，本仓库不提供）。
2. 复制 [`bridge/bridge.config.example.json`](bridge/bridge.config.example.json) 为 `bridge/bridge.config.json`，把 `<LOCAL_MODELS_DIR>` 与 `<CHANGE_ME_LOCAL_TOKEN>` 换成实际值。
3. 启动兼容层：

```bash
cd bridge
node bin/control.mjs start      # 解绑 → 起引擎 → 等 /health.loaded → 按实测上下文绑定
node bin/control.mjs status     # 剖面 / 上下文 / 输出上限 / 绑定状态
node bin/control.mjs stop       # 解绑 → 按端点表收干净
node bin/control.mjs doctor     # 装机检查（只报告，不改任何文件）
```

4. 桌面控制台：用 `cargo build --release` 编译 `panel/`，把 `LocalModelBridge-RS.exe` 与 `WebView2Loader.dll` 放同一目录（**必须同目录**），双击即可。

## 三条会静默失效的契约

1. **路由必须带 `Authorization` 头**：客户端库在既无 apiKey 又无该头时直接抛错，请求尚未发出。
2. **路由条目与默认模型条目同进同退**：只写一边会导致默认指向死端点，连云端对话一起失败。
3. **注册给客户端的 `contextWindow` 必须是实测值**：引擎会按显存/内存降级，声明值错位会让第二轮起 context shift 失败。

## 验证

```bash
node bridge/scripts/selftest.mjs         # 225 项纯逻辑自检，不占显存（CI 已接入）
node bridge/scripts/smoke.mjs            # 23 项端到端，需服务在跑
node bridge/scripts/selftest-bind.mjs    # 38 项 Harness 绑定层
node bridge/scripts/selftest-workbuddy.mjs  # 25 项 WorkBuddy 条目写回
```

## 文档

| 文档 | 内容 |
|---|---|
| [GitHub 设置与避坑清单](docs/GITHUB-SETUP.md) | 大文件、LFS、换行符、凭据、分支保护、Release、常见报错 |
| [机制总览](bridge/docs/机制总览.md) | 准入 / 时间预算 / 分段续写 / 可见化四条机制 |
| [踩坑实录](bridge/PITFALLS.md) | 逐条记录真问题与判据 |
| [交接指南](bridge/HANDOFF.md) | 项目完整状态与运行细节 |
| [桌面控制台说明](panel/README.md) | Rust/WebView2 实现、窗口与 IPC 坑 |
| [速度探索报告](panel/SPEED-EXPLORATION.md) | 掉速真因与实测判据 |
| [贡献指南](CONTRIBUTING.md) · [安全策略](SECURITY.md) | 提交规范与漏洞报告 |

## 许可

源码采用 [MIT](LICENSE)。第三方模型权重、推理引擎、CUDA / WebView2 运行库与客户端软件遵循各自许可，不在本仓库分发。
