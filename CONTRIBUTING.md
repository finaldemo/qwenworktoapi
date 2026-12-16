# 参与贡献

感谢你愿意一起改进。这是一个个人维护的自托管项目，节奏偏慢，但对 issue 和 PR 都欢迎。

## 环境

- Node.js **22.5+**（见 `.nvmrc` 与 `package.json` 的 `engines`；默认持久层用内置 `node:sqlite`），零第三方依赖，不需要外部数据库。
- 跑起来：`node server.mjs`，控制台在 `http://127.0.0.1:12345/admin`。
- 签名组件 `qoder_auth_wasm_bg.wasm` 不入库（`.gitignore` 里忽略 `*.wasm`，避免分发官方二进制）：
  装了官方千问办公客户端时会自动发现；纯服务端环境见 README「快速开始」。

## 改代码前

```bash
npm test            # 全部单测（node:test，等价于 node tests/run.mjs）
npm run test:node   # 用官方 test runner 自动发现（Node ≥ 20）
npm run check       # 全部 .mjs 语法检查
```

提交前请确保 `npm test` 全绿。修 bug 的 PR 最好带一个会失败的用例，再让它变绿。

## 改控制台（重要）

`panel.html` 是**构建产物**，不要直接改它：

```bash
# 只改 panel_template.html / panel_theme.css，然后
npm run build:panel
```

CI 会检查 `panel.html` 与源码是否一致，不一致会直接报错。

## 代码风格

- ESM（`.mjs`），无构建步骤，`server.mjs` 保持单进程零依赖。
- 纯逻辑放 `lib/`，用纯函数 + 参数注入（`fetchImpl` / `now` / `signal`）方便单测。
- 错误统一用 `ProviderError(message, status, code)`；对外错误体走 `lib/errors.mjs`，
  日志与错误信息一律经过 `redact()`（会隐去 Bearer、JWT、refresh token）。
- 注释写「为什么」而不是「做了什么」。
- 面向用户的文案用中文，标识符与 commit 类型用英文。

## 提交信息

参考 Conventional Commits：

```
feat(panel): 用量页支持按小时
fix(chat): 401 重试不再复用已写出的流
docs(readme): 补 macOS 的 wasm 获取方式
test(media): 覆盖首帧映射
```

## PR

- 一个 PR 做一件事，说明动机、影响面、如何验证（命令或截图）。
- 涉及上行协议（请求头、签名、模型目录）的改动，请在 PR 里贴出真实抓包或 `curl` 结果。
- 不要提交 `data/`（账号、Key、日志）、`.wasm`、`node_modules/`、`launcher.log`。

## 不要做的事

- 不要把账号 / token / cookie 贴进 issue（脱敏后仍可能被滥用）。
- 不要提交「绕过上游风控」的改动；本项目定位是自用的协议转换。
- 不要为了新功能引入第三方运行时依赖（零依赖是刻意设计）。