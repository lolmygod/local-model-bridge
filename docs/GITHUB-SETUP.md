# GitHub 设置与避坑清单

面向第一次完整托管项目的实操清单。本仓库已经把配置定好，下面说明**每一条为什么这么设、什么时候会翻车、翻车了怎么救**。

## 0. 仓库结构与本机映射

本机三处目录（分散安装）→ 一个仓库（便于版本联动）：

| 本机 | 仓库 | 是否含敏感/大文件 |
|---|---|---|
| `E:\local-model-bridge` | `bridge/` | 源码在，日志 / state / 构建产物 / `_rust` 工具链排除 |
| `E:\WorkBuddy-Files\local-model-bridge-panel` | `panel/` | 源码在，`target/` / exe / dll / `_tools` 排除 |
| `E:\local-models` | `models/` | **只放 `README.md`、`registry.json` 和小工具**，权重与引擎排除 |

改完本机代码后同步：

```bash
cd E:\WorkBuddy-Files\local-model-bridge-repo
node scripts/sync-from-local.mjs
git status --short
```

同步脚本内置 **2 MiB 单文件闸门**：任何超过 2 MiB 的文件直接拒绝并报错退出，不靠 `.gitignore` 兜底。

## 1. 建仓库时的选项（最容易错的第一步）

| 选项 | 怎么选 | 原因 |
|---|---|---|
| Owner / 名称 | `lolmygod/local-model-bridge` | 与 README badge、CI 链接一致 |
| Public / Private | 按需；公开需先确认无隐私 | 本仓库已脱敏，但 `bridge/bridge.config.json` 含本机绝对路径，分享给他人前应换成 `bridge.config.example.json` |
| **Initialize this repository with a README** | **不要勾选** | 勾了会先生成一个 README commit，本地 `git push` 直接被 `non-fast-forward` 拒绝 |
| Add `.gitignore` / license | **不要勾选** | 仓库里已有更完整的版本；GitHub 模板会制造冲突 |
| Default branch | `main` | 与 `.github/workflows/ci.yml` 的触发分支一致 |
| Description | 一句话说明用途 | 例：`Local GGUF/Basalt inference → OpenAI-compatible bridge with Rust/WebView2 panel` |
| Topics | `openai-compatible`, `local-llm`, `rust`, `nodejs`, `windows`, `webview2` | 便于被检索；别堆无关词 |

## 2. 推送前必做的 6 项检查

```bash
# 1) 看清楚到底会提交哪些文件（这一步比任何设置都重要）
git status --short
git ls-files | wc -l

# 2) 确认没有超大文件（GitHub 单文件硬上限 100 MB）
git ls-files -z | xargs -0 -I{} stat -c '%s {}' 2>/dev/null | sort -nr | head -10

# 3) 确认没有忽略规则漏网的大目录
git check-ignore -v bridge/logs bridge/node_modules panel/target models/qwen4-35b-a3b

# 4) 扫一遍密钥/邮箱/手机号
git grep -nE 'ghp_|github_pat_|sk-[A-Za-z0-9]{16,}|@qq\.com|1[3-9][0-9]{9}' || echo "clean"

# 5) 确认提交身份使用 noreply 邮箱（防真实邮箱公开）
git config user.name
git config user.email

# 6) 先本地跑一遍 CI 等价检查
node bridge/scripts/selftest.mjs
```

## 3. 逐条易踩坑设置

### 3.1 大文件与 Git LFS

- **硬限制**：单文件 > 100 MB 直接被 `git push` 拒绝；仓库 > 1 GB 收警告，> 5 GB 拒绝。
- **本项目的量级**：模型权重 24.68 GiB、引擎 292 MiB、CUDA 工具链 2.4 GiB、Rust 工具链 1.37 GiB。
- **不要给权重启用 LFS**：LFS 免费配额只有 1 GB 存储 + 1 GB/月带宽，24.68 GiB 一次 clone 就会配额爆掉；而且模型权重多为第三方许可，通常不允许再分发。
- **正确做法**：权重与引擎留在独立目录，仓库只提交 `models/registry.json`（含来源、文件名、SHA-256、实测参数）和下载说明。
- **如果已经误提交**：光删文件再 commit 没用，文件仍在历史里，push 照样拒。用 `git filter-repo --path <file> --invert-paths` 或 BFG 重写历史，再 `git push --force-with-lease`；若已有人 clone，必须通知对方重新克隆。

### 3.2 换行符（Windows 项目头号坑）

- 本机全局 `core.autocrlf=true`，会把 LF 转成 CRLF 提交/检出。
- 本仓库用 `.gitattributes` 显式覆盖：`* text=auto eol=lf`，源码一律 LF；**唯独 `*.cmd` / `*.bat` / `*.ps1` 强制 `eol=crlf`**。
- 原因：`bridge.cmd` 由 `cmd.exe` 逐字节读取，LF 结尾或 UTF-8 中文在 `chcp 65001` 之前都可能被解析成乱码命令。项目里所有 `.cmd` 必须纯 ASCII。
- 若改完配置后感觉文件换行乱了：`git add --renormalize .` 再提交。

### 3.3 凭据与身份

- **本机 SSH 已配好 443 端口转发**（`~/.ssh/config` 中 `Hostname ssh.github.com`、`Port 443`），可绕过企业/网络对 22 端口的封锁。`ssh -T git@github.com` 已验证认证为 `lolmygod`。
- **提交邮箱用 GitHub noreply**：在 GitHub `Settings → Emails → Keep my email addresses private` 查看形如 `<ID>+lolmygod@users.noreply.github.com` 的地址，用它代替真实邮箱。设置命令：

```bash
git config user.name "lolmygod"
git config user.email "<ID>+lolmygod@users.noreply.github.com"
```

- **HTTPS 推送才需要 PAT**，且最小权限：Fine-grained token 只给该仓库 `Contents: Read and write`、`Metadata: Read`（建仓库还需 `Administration: Write` 或 Account 级仓库创建权限），有效期设 90 天。**不要把 PAT 写进仓库或 `.gitconfig`**。
- 本机 `credential.helper=manager` 已启用；若某次认证卡住，用 `git credential reject` 清掉旧缓存。

### 3.4 分支、保护与 CI

- `main` 为唯一长期分支，改东西开 feature 分支 → PR → CI 绿 → 合并。
- `Settings → Branches → Add branch ruleset`：目标 `main`，勾「Require a pull request before merging」「Require status checks to pass」（选中 `Bridge / Node pure-logic selftest` 与 `Rust bridge / cargo check`）、「Do not allow force pushes」。
- CI 已设 `permissions: contents: read`，不给 GITHUB_TOKEN 写权限；不要把 Secrets 暴露给 fork 的 PR。
- `.github/workflows/ci.yml` 跑的是真检查：Node 语法检查 + 225 项纯逻辑自检 + Rust `cargo check`，约 1 分钟。占位日志 `bridge/logs/upstream-8095.log` 只为满足自检里「服务在跑」那条环境断言，不进入仓库。

### 3.5 Release 与二进制

- **可执行程序不进仓库源码树**：`LocalModelBridge.exe`、`LocalModelBridge-RS.exe`、`WebView2Loader.dll` 都由 `.gitignore` 排除。
- 要发版时走 `Releases → Draft a new release`：
  1. 打 tag `v0.1.0`（语义化版本：破坏性变更升主版本、新增功能升次版本、修复升补丁）。
  2. 上传打包好的 zip（**exe 与 `WebView2Loader.dll` 必须同目录**，解压即用）。
  3. 附 `SHA256SUMS.txt`（`certutil -hashfile <file> SHA256` 生成）。
  4. Release Notes 写「实测数值 + 修掉了哪几个真问题」，不写空话。
- GitHub Release 单附件上限 2 GB（推荐），仍**不要**把 24.68 GiB 权重传上去。

### 3.6 提交规范

采用 Conventional Commits：

```
feat(bridge): 支持 196608 上下文实测绑定
fix(panel): 修复 file:// 下关闭按钮 IPC 不通
docs(github): 补齐大文件与换行符避坑清单
chore: 同步本机源码
```

一次提交只做一件事；`git add -A` 前一定先看 `git status`，`.gitignore` 只是安全带，不是免责声明。

## 4. 日常更新流程

```bash
cd E:\WorkBuddy-Files\local-model-bridge-repo
node scripts/sync-from-local.mjs     # 从本机三处同步
git status --short                   # 核对改动
node bridge/scripts/selftest.mjs     # 本地先验
git add -A && git commit -m "chore: sync local changes"
git push origin main
```

## 5. 常见报错速查

| 报错 | 真因 | 处理 |
|---|---|---|
| `large file ... is 26437460146 bytes; GitHub limits files to 100 MB` | 权重/引擎进了暂存区 | `git reset HEAD <file>`；若已 push，见 3.1 历史重写 |
| `! [rejected] main -> main (fetch first)` | 建仓时勾了 README 或他人先推 | `git pull --rebase origin main` 后再 push |
| `LF will be replaced by CRLF` | 全局 `autocrlf=true` | 本仓库 `.gitattributes` 已覆盖；要全仓重算用 `git add --renormalize .` |
| `Permission denied (publickey)` | SSH key 未加载或端口被拦 | `ssh -T git@github.com`；确认 `~/.ssh/config` 走 443 |
| `fatal: could not read Username for 'https://github.com'` | HTTPS 无凭据 | 改用 SSH remote：`git remote set-url origin git@github.com:lolmygod/local-model-bridge.git` |
| `.cmd` 双击一闪而过、命令乱码 | 文件被转成 LF 或含中文 | 恢复 CRLF + 纯 ASCII，中文说明搬进 `.mjs` |
| `error: failed to push some refs` + `Updates were rejected` | 远端有本地没有的提交 | 先看 `git log --oneline --graph --all`，别盲目 `--force` |
| CI 红：`引擎日志存在且非空` | 占位日志缺失 | 确认 CI 步骤创建了 `bridge/logs/upstream-8095.log`（仅 CI 运行期，不入仓库） |

## 6. 本机事实备忘

- Git 2.55.0，全局 `init.defaultbranch=main`、`core.autocrlf=true`、`credential.helper=manager`。
- SSH key 注释 `workbuddy-git-e-drive`，认证账号 `lolmygod`。
- 仓库工作副本：`E:\WorkBuddy-Files\local-model-bridge-repo`（不在 `E:\local-model-bridge` 内 git init，避免噪声目录被卷入）。
