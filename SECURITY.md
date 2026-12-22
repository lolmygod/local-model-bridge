# 安全策略

## 支持范围

当前仅维护最新 `main` 分支。

## 报告漏洞

**不要开公开 issue。** 通过 GitHub 的 `Security → Report a vulnerability`（私有 advisory）提交，包含：

- 影响组件（`bridge/` / `panel/` / 配置示例）
- 复现步骤与最小载荷
- 实际影响（是否可越过 `127.0.0.1` 边界、是否泄露日志或凭据）

## 本项目的安全边界

- 服务默认只监听 `127.0.0.1`，**不要改成 `0.0.0.0` 暴露到局域网**——兼容层不提供真正的鉴权，本地 `authToken` 只是占位符。
- `bridge.config.json` 与 `logs/`、`state/` 含本机路径和请求记录，已由 `.gitignore` 排除；分享配置请用 `bridge/bridge.config.example.json`。
- 仓库不分发任何第三方模型权重与引擎二进制，其安全更新请跟随各自上游。

回复时限：尽力 7 天内给出确认，修复后公开致谢（如无特别要求）。
