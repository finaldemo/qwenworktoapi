# QwenWork2API 现状与路线

> 代码基线：`1.0.2` · 上游客户端自动发现（本机实测 **2.8.0**）· 单机常驻。
> 定位：**个人自用的单实例网关**。本文只写「现在能做什么、明确不做什么、还剩哪些真风险」。

---

## 1. 结论先行

1. **核心链路可用**：`qoder_auth_wasm_bg.wasm` 的 `generate_runtime_auth_fields` +
   `qodercontext_prepareInferRequest` 是唯一入口，聊天端点为
   `/algo/api/v2/service/pro/sse/agent_chat_generation`（`lib/chat.mjs` 校验并拒绝其它地址）；
2. **客户端版本自动发现**：`lib/runtime.mjs` 扫 `Program Files/QwenWorkCN/<版本>/resources`，
   多版本共存取最高，签名组件与版本头随之切换；解析结果按 60 秒 TTL + 文件存在性校验缓存，
   客户端升级删掉旧目录后会自动切到新版本，不需要重启网关；
3. **模型目录数据化**：`lib/catalog.chat.json`（当前 15 个上游档位 / 11 个别名）+ 运行时覆盖
   `data/chat-overlay.json`；管理接口可改、可同步、可探测；
4. **媒体双通道**：旧版 OpenAPI（动作名形状）+ MaaS（`POST /api/desktop-sessions`
   换 JWT 后直连 `api9.qwenwork.cn/vendors/…`）；生图已端到端实测，视频 / 音乐有实现和单测，
   **真实账号的视频端到端尚未跑通验证**；
5. **持久层 SQLite**：`data/qwenwork.db`（WAL + 事务），旧 JSON 自动导入并留档，可 `QW_STORAGE=json` 回退；
   `logs.jsonl` 与 `.lock` 刻意留在文件系统。

---

## 2. 使用场景与边界

**适合**

- 一台个人电脑 / 小主机 / NAS 上常驻，接 Claude Code、Codex、Chatbox、OpenWebUI 等客户端；
- 一个或多个自己的千问办公账号做号池，按剩余积分挑号、失败换号；
- 聊天三协议 + 生图 / 图片编辑 / 视频 / 音乐共用一个 Base URL；
- 面板里看用量、管理账号与 Key、跑模型自检。

**明确不做**

- 多用户 / 多人共享面板：只有一个管理员账号（TOTP 可选），不提供用户增删与角色；
- 多租户、组织/团队计费、组织级限额：Key 不绑定组织，也没有按 Key 的 RPM / 月度配额；
- 多实例 / 高可用 / 集群：文件锁保证单数据目录只有一个进程，状态以本机内存 + SQLite 为准；
- 跨机器同步、外置数据库、对象存储；
- 企业级审计与全链路追踪：不做 `admin_audit`、W3C `traceparent`、OTel 导出；
- 代替上游的服务条款与额度约束：超出上游限制仍会返回 429 / 403。

> 需要上述能力时，正确做法是在本网关前面加一层自己的鉴权 / 配额 / 多实例方案，而不是把它做成平台。

---

## 3. 结构地图（按当前文件）

| 模块 | 职责 |
|---|---|
| `server.mjs` | HTTP 入口、路由分发、生命周期、共享 ctx 组装 |
| `lib/v1-routes.mjs` | `/v1/*`（OpenAI / Anthropic / Responses / 媒体）分发与鉴权 |
| `lib/chat-handlers.mjs` / `lib/media-handlers.mjs` | 聊天三协议 / 媒体提交与轮询的具体实现 |
| `lib/admin-api.mjs` | 管理面 API（ctx 注入，面板唯一后端） |
| `lib/chat.mjs` | 上游聊天请求、WASM 签名、SSE 解析 |
| `lib/media.mjs` | 旧版 + MaaS 媒体通道、凭据签发与任务查询 |
| `lib/account.mjs` / `lib/runtime.mjs` / `lib/wasm.mjs` | 授权与身份解析、客户端发现、签名组件加载 |
| `lib/store.mjs` | 持久层门面（SQLite / JSON 双后端、迁移、备份） |
| `lib/catalog.chat.json` / `chatcatalog.mjs` / `chatmodes.mjs` | 模型目录、别名、思考强度、运行时覆盖与同步 |
| `lib/modellist.mjs` | 对外模型清单（chat / image / video / music 的 `type`、`channel`、`supported`） |
| `lib/fallback.mjs` / `lib/cooldown.mjs` / `lib/breaker.mjs` / `lib/affinity.mjs` | 降级链、账号 × 模型冷却、账号熔断、模型可用矩阵 |
| `lib/panel-users.mjs` | 单管理员、密码 / TOTP、会话（绑定二维码由 `lib/qr.mjs` 生成） |
| `lib/media-gallery.mjs` + `media-handlers` 内的任务表 | 产物索引与本地落盘、媒体任务持久化 |
| `lib/metrics.mjs` / `lib/logindex.mjs` / `lib/log-writer.mjs` | 指标、日志增量索引、异步写入与轮转 |
| `lib/earn.mjs` / `lib/alerts.mjs` / `lib/probe.mjs` | 每日领取与兑换、告警 Webhook、模型健康探测 |
| `panel_template.html` → `panel.html` | 控制台（`node scripts/build-panel.mjs` 生成） |

---

## 4. 剩余风险（只列会影响个人自用的）

| # | 风险 | 当前状态 |
|---|---|---|
| 1 | 上游模型上下线、档位改名 | 目录数据化 + 面板同步 + 健康探测；新档位仍需人工确认后再放开 |
| 2 | 上游协议 / 签名变化 | `/ready?deep=1` 真流式自检能第一时间发现；修复仍需跟随客户端 |
| 3 | 日志与媒体增长 | 日志 10MB × 5 轮转 + SQLite 归档按 `QW_LOG_RETENTION_DAYS` 清理；媒体有总量上限并可手动删除 |
| 4 | 重启丢内存态 | 冷却、在飞计数、排队、登录限速在内存；单实例下可接受，重启后自然恢复 |
| 5 | 视频 / 音乐未真机验收 | 端点、轮询、画廊落盘有单测；没有真实账号跑完整视频链路的记录 |
| 6 | 账号风控与套餐限制 | 属上游行为；面板会显示 429 / 403 原因，但无法绕过 |

---

## 5. 可选的小改进（非承诺）

- 用真实账号补一次视频 / 音乐端到端记录（`npm run smoke:live`）；
- 媒体长任务的失败原因再细一点；
- 子进程（server / admin / v1）覆盖率采集（当前 HTTP 集成由端到端断言保护）；
- 浏览器级交互测试。

---

## 6. 决策记录

| 项 | 结论 | 影响 |
|---|---|---|
| 账号形态 | 个人自用，兼容个人 / 企业 token，但不做网关侧多租户 | 不做组织过滤、组织限额、按 Key 配额 |
| 面板账号 | 单管理员 + 可选 TOTP（扫码绑定） | 不做用户增删、角色与 viewer 只读 |
| 客户端基线 | 自动发现，取本机最高版本 | 客户端升级不必改代码，但协议变更需跟随 |
| 持久层 | SQLite 默认，JSON 可回退 | 单库 + WAL 便于备份；日志与锁仍留文件系统 |
| 部署形态 | 单机常驻（PM2 / 前台 / 容器均可） | 多实例不在支持范围 |
| 媒体通道 | 旧版 + MaaS 按目录元数据自动分流 | MaaS 支持新模型；旧版对未知模型的行为不保证 |
| 默认值 | 端口 `12345`、初始密码 `admin@123` | 首装即可用；公网部署必须改密码并走 HTTPS |
