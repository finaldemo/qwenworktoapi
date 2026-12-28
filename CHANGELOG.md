# 变更日志

格式参考 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)，版本号遵循 [语义化版本](https://semver.org/lang/zh-CN/)。

## [1.0.3] — 2026-12-28

### 修复

- **推理模型长上下文误报「千问办公 45s 未返回首字节」**：`QW_HEADER_TIMEOUT_MS` 默认值从 45s 提高到
  180s（3 分钟）。日志显示 deepseek-flash / deepseek-v4.1-flash 在长上下文下等待上游响应头经常超过
  45s，连续 3 次重试（约 136s）全部超时后请求失败；默认值仍可通过环境变量覆盖。
- **账号「管理 → 切换身份」弹窗不关闭**：完成切换后原本用 `document.querySelector('.qw-modal-mask')`
  移除弹窗，命中的却是页面里排在最前面的隐藏登录遮罩，当前身份弹窗一直留在页面上；
  现在从触发按钮 `closest('.qw-modal-mask')` 定位并移除当前弹窗，同时修复了「粘贴 Token 导入」
  弹窗同样的问题。新增面板静态回归断言防止回退。

## [1.0.2] — 2026-12-21

### 功能

- **两步验证（TOTP）支持扫码绑定**：`POST /admin/api/totp/setup` 额外返回 `qrSvg`（`otpauth://` 链接的二维码，
  内联 SVG）；「安全」页展示二维码，可直接用 Google Authenticator / 1Password / Microsoft Authenticator
  等 App 扫码，不必手动抄 32 位密钥；原来的手动密钥与 otpauth 链接仍保留作兜底。
- 新增 `lib/qr.mjs`：零依赖二维码编码器（字节模式、版本 1–40 自动选择、L/M/Q/H 纠错、自动选掩码、
  SVG 输出）。二维码在服务端生成，不调用外部服务，TOTP 密钥不会离开本机。
- 测试：新增 `tests/qr.test.mjs`（字节容量边界、定位/定时图形、与参考实现逐位一致的矩阵向量、
  SVG 静区与标题转义）；`tests/http.test.mjs` 的 TOTP 用例补 `qrSvg` 断言。

## [1.0.1] — 2026-12-20

### 修复

- **千问办公升级后网关报旧 wasm 路径 `ENOENT`**：运行时发现结果此前被永久缓存，客户端升级会删除旧版本
  目录（如 `QwenWorkCN/2.6.2-…`），缓存里的旧 `wasmPath` 失效后所有聊天与 `/ready` 都失败。
  现在缓存带 60 秒 TTL 并校验缓存文件是否存在，旧目录消失时立即重新发现；
  发现失败不缓存，客户端装回来即可自动恢复。新增 `tests/runtime.test.mjs`（TTL、路径失效、失败重试、多版本排序）。
- **对齐客户端 2.8.0**：内置聊天目录与媒体目录更新到 2.8.0（`step-5` 的思考强度改为 `high / max / low`）；
  媒体路由 `qwenwork-router-lib.cjs` 与 2.7.1 相同（22 个端点不变）；`FALLBACK_VERSION` 升到 `2.8.0`。
  `scripts/dump-media-catalog.mjs` 缺省自动找本机最高版本客户端，不再写死 2.6.1。

## [1.0.0] — 2026-12-16

个人自用首版：把千问办公（QwenWork）的办公积分变成标准 OpenAI 兼容 API，自带控制台。
单实例、单管理员、本地数据；多租户与集群能力不在范围内。

### 聊天协议

- `/v1/chat/completions`：流式 SSE / 非流式，`tools`、`reasoning_effort`、`include_usage`，响应模型名改写回请求值。
- `/v1/responses`：文本 + 工具调用，真流式事件；中断发 `response.failed` 并记 `chat_error`。
- `/v1/messages` + `count_tokens`：Claude Code 原生接入，真流式（`message_start` / `content_block_*` /
  `message_delta` / `message_stop`），`reasoning_content` 映射为 `thinking` 块。
- 三协议共用一套换号重试：429 冷却、5xx 换号、401 强刷、客户端断开取消上游、已写字节后不重试。

### 媒体

- `/v1/images/generations`、`/v1/images/edits`、`/v1/videos`、`/v1/videos/{id}/content`、`/v1/audio/music`。
- 旧版 OpenAPI 与 MaaS 双通道按目录元数据自动分流；提交与轮询分离，轮询失败不重复提交；
  支持 `Idempotency-Key` 24 小时复用；媒体任务 TTL 清理与画廊本地落盘。
- 面板模型测试的媒体产物与 `/v1` 一样自动收录画廊（按任务去重，重复轮询不重复记录）。
- 面板媒体测试的提交日志带 `taskId`，轮询到终态后补一条完成/失败日志（含耗时），不再只有 pending。

### 账号池与可靠性

- 多账号授权、剩余积分优先、失败换号、按「账号 × 模型」冷却（`QW_MODEL_COOLDOWN_MS`）。
- 每账号真并发上限与排队（`QW_ACCOUNT_MAX_CONCURRENCY` / `QW_ACCOUNT_QUEUE_TIMEOUT_MS`），
  全忙超时返回 429 `account_busy`。
- 账号级熔断（`QW_BREAKER_FAILURES`）与半开探测（`QW_BREAKER_PROBE_MS`）。
- 模型可用矩阵：上游回套餐/权限缺失时按「账号 × 模型」跳过，成功自动解禁（`QW_MODEL_MATRIX_TTL_MS`）。
- 可选延迟优先选号（`QW_ROUTE_STRATEGY=latency`）；模型降级链最多 5 个，去重防环并打 `X-Gateway-Fallback`。

### 面板与安全

- 单管理员：初始密码首次登录强制改密；可选 TOTP（RFC 6238）；会话 7 天 TTL、只存 sha256；登录失败限速。
- API Key 只存 SHA-256 哈希与前缀/后缀，明文仅在创建/轮换响应中出现一次；面板可停用、删除、轮换。
- 账号 access / refresh token 与 TOTP secret 落盘前 AES-256-GCM 加密（`QW_SECRET_KEY` / `data/.secret.key`），
  `npm run rotate:secret` 可重加密。
- 管理面只认面板会话令牌；`Authorization` 只认请求头；日志与错误统一 `redact()`。

### 控制台

- 总览 / 用量 / 接入 / 模型测试 / 账号 / 媒体 / 安全 / 系统 八个页面。
- 总览：账号池、余额、请求数、成功率、耗时、近 7 天柱状图与最近请求。
- 用量：今天 / 7 / 14 / 30 天，Token 与请求数、P95 / 首字、按模型 / Key / 账号 / 类型 / 日期明细。
- 接入：Base URL、Key 管理、可复制片段、模型目录；模型测试支持聊天与全部媒体类型，含逐模型自检。
- 系统：名称与外观、默认模型、刷新间隔、自动领取、告警 Webhook、模型降级链、面板密码、运行日志。

### 持久层与运维

- 默认 SQLite（`data/qwenwork.db`，WAL + 事务），state / 用量 / 降级链 / 会话 / 媒体任务 / 画廊索引为库内文档；
  首次启动自动导入旧 JSON 并留档 `*.pre-sqlite-*`；`QW_STORAGE=json` 可回退。
- 日志异步批量写 + 请求 `rid`，10MB × 5 轮转，SQLite 归档按 `QW_LOG_RETENTION_DAYS` 清理。
- `/health` 看进程存活；`/ready` 真流式自检（`?deep=1` 强制重测）；`/metrics` 可选 Bearer（`QW_METRICS_TOKEN`）。
- 优雅退出、单数据目录文件锁、`npm run backup` 快照。
- Docker / compose、PM2、Windows 起停脚本。

### 明确移除

- 组织多租户：Key 组织绑定、组织级限额、按组织用量聚合与相关接口。
- 按 Key 配额：模型白名单、RPM、月度 Token/请求上限、Key 有效期。
- 多用户与角色：admin/viewer、用户增删改；面板改为单管理员（保留密码、TOTP、会话、强制改密）。
- 管理审计 `admin_audit`、W3C `traceparent` / `traceId`。
- 多实例/高可用文档、夜间真机 workflow、负载测试脚本。

### 验证

- `npm run check`：107 个文件语法通过。
- `npm test`：306 例（305 通过 + 1 例 POSIX 专属跳过）。
- `npm run test:coverage`：全局行 91.23% / 分支 74.62% / 函数 89.13%，14 个关键文件门槛达标。
