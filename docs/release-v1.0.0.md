# QwenWorkToApi v1.0.0

> 2026-12-16 · 个人自用首版。

把千问办公（QwenWork）的办公积分变成标准、OpenAI 兼容 API，自带控制台；零第三方依赖，
一条 `node server.mjs` 即可运行。定位是**个人自用的单实例网关**：一个管理员、一把或几把 Key、一台机器。

## 能做什么

- **OpenAI / Anthropic / Responses 兼容**：聊天（流式 / 非流式）、`/v1/models`、`/v1/responses`、
  `/v1/messages` + `count_tokens`；生图 / 图片编辑 / 视频 / 音乐走 OpenAI 形状。
- **账号池**：多账号授权、剩余积分优先、失败换号、按「账号 × 模型」冷却、401 自动续期；
  账号级熔断与模型可用矩阵，面板可查看与解除。
- **Key 管理**：单管理员面板新建 / 停用 / 删除 / 轮换 Key；只存 SHA-256 哈希与前缀后缀，明文只出现一次。
- **控制台**：总览、用量、接入、模型测试、账号、媒体、安全、系统；TOTP 可选，强制改密、登录限速、会话 7 天。
- **模型目录数据化**：`lib/catalog.chat.json` + 运行时覆盖，管理接口可改、可同步、可探测。
- **SQLite 持久层**：`data/qwenwork.db`（WAL + 事务），旧 JSON 自动导入并留档；`QW_STORAGE=json` 可回退。
- **真流式就绪探针**：`/ready` 会真的发一条流式聊天并读到结束帧，失败即 503；`?deep=1` 强制重测。

## 明确不做

- 多用户 / 角色 / 多人共享面板（只有一个管理员账号，TOTP 可选）；
- 多租户、组织/团队计费、组织级限额；
- 按 Key 的模型白名单、RPM、月度 Token/请求配额、Key 有效期；
- 多实例 / 高可用 / 集群、跨机器同步、外置数据库；
- 管理审计、W3C `traceparent`、OTel 导出。

需要这些能力时，请在本网关外层自行加鉴权 / 配额 / 多实例方案。

## 默认值

- 监听 `0.0.0.0:12345`（`PORT` 可覆盖）
- 面板地址 `http://127.0.0.1:12345/admin`，初始账号 `admin` / 密码 `admin@123`
  （`PANEL_PASSWORD` 可覆盖），**首次登录强制改密**

## 升级 / 迁移

- 从旧版 JSON 数据启动：首次自动导入 SQLite，原文件改名 `*.pre-sqlite-<时间戳>` 留档；
  确认无误后手动删除即可。
- 回滚到文件模式：停服务，设 `QW_STORAGE=json` 启动（已有 `qwenwork.db` 时会告警，两套数据不会自动同步）。
- 忘记面板密码：停服务后 `node scripts/reset-panel-users.mjs --yes`，重启按 `PANEL_PASSWORD` 重建管理员。

## 验证

- `npm run check`：107 个文件语法通过
- `npm test`：303 例（302 通过 + 1 例 POSIX 专属跳过）
- `npm run test:coverage`：全局行 91.23% / 分支 74.62% / 函数 89.13%，14 个关键文件门槛达标
- 真实链路：`/ready?deep=1` 200、流式聊天读到 `[DONE]`、面板登录与鉴权正常

**完整变更**：见仓库根目录 [CHANGELOG.md](../CHANGELOG.md)。