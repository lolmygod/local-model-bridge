# 贡献指南

## 提交前

1. 阅读 [机制总览](bridge/docs/机制总览.md) 与 [踩坑实录](bridge/PITFALLS.md)，很多「看起来像 bug」的现象已经有判据。
2. 不要提交权重、引擎、构建产物、日志、state、`.env`、密钥。同步脚本有 2 MiB 闸门，`.gitignore` 是第二道防线。
3. 改动本机安装目录后，先跑 `node scripts/sync-from-local.mjs` 同步到仓库，再提交。

## 验证

```bash
node bridge/scripts/selftest.mjs        # 225 项纯逻辑自检，不占显存，必过
node bridge/scripts/smoke.mjs           # 端到端，需真实服务在跑
```

改过 `src/upstream.mjs`、`bin/serve.mjs`、`control.mjs` 的启动段之后**必须真启动一次**——纯逻辑自检覆盖不到启动路径。

判据取在下游：配置读出来对、日志对、健康检查对，都不等于功能生效，要看客户端实际收到什么。

## 提交信息

Conventional Commits：`feat(scope): ...` / `fix(scope): ...` / `docs(scope): ...` / `chore: ...`。
每条写清「改了什么」，PR 描述写清「怎么验证的 + 实测数值」。

## 不要做的事

- 不要把真实会话日志、请求内容或个人路径贴进 issue / PR。
- 不要为模型权重启用 Git LFS（见 [GitHub 设置与避坑清单](docs/GITHUB-SETUP.md)）。
- 不要用 `git push --force` 覆盖 `main`。
