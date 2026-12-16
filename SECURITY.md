# 安全说明

## 报告问题

请**不要**用公开 issue 报告安全问题。用 GitHub 的 [Private vulnerability reporting](https://github.com/finaldemo/qwenworktoapi/security/advisories/new)
或发邮件给仓库维护者（见 GitHub 个人主页），并在标题里写明 `SECURITY`。

请附上：受影响版本（`/health` 的 `appVersion`）、操作系统与 Node 版本、复现步骤、影响判断。
我会在 7 天内回复；确认后修复并发布，再视情况公开致谢。

## 部署前请自查

这个网关的定位是**自用**，默认配置面向本机，直接暴露到公网会有风险：

| 项 | 建议 |
|---|---|
| 监听地址 | 只在内网用就设 `HOST=127.0.0.1`；要让局域网访问再放开，公网必须走反代 |
| 面板密码 | 首次登录会强制改密；公网部署请先设 `PANEL_PASSWORD` 再用反代 + HTTPS |
| 传输 | 反向代理（Caddy / Nginx）加 TLS，别用明文 HTTP 传 `Authorization` |
| API Key | 面板「接入」里为每个客户端单独发 Key；不再提供按 Key 的限额，需配额请在外层反代实现 |
| 日志 | `logs.jsonl` 含调用元数据（不含正文与 token），但会记录模型、Key 名、账号邮箱（或 uid），注意备份权限 |
| 数据目录 | `data/` 存账号 token 与面板密码哈希，权限应仅限运行用户（`chmod 700`） |

## 项目里做了哪些防护

- 面板：单管理员、密码哈希（`lib/panel-users.mjs`，scrypt + salt）、会话 7 天 TTL、首次登录强制改密、登录失败限流（`lib/login-guard.mjs`）；TOTP 可选。
- 令牌：`Authorization` 只认请求头（不支持 `?token=`），Key 可单独禁用与轮换。
- 日志与错误：统一 `redact()` 隐去 `Bearer …`、JWT、refresh token；错误体不返回上游原始堆栈。
- 上游请求：只允许签名组件返回的固定推理地址（防 SSRF 改跳）；上游响应会整体读入内存，没有独立的字节上限（依赖上游自己的大小约束）。
- 请求体：按路由限制——登录/改密 64KB、普通管理接口 2MB、聊天与 Responses 16MB、图片编辑 32MB；超限返回 413。
- 流式转发：按完整 SSE 帧解码，不再出现「中文被 TCP 切开 → U+FFFD」的乱码；客户端断开即中断上游，避免继续消耗额度。
- 访问控制：管理面只认面板密码登录拿到的会话令牌；落盘的 `ADMIN_TOKEN` 后门已移除。
- 反向代理：设 `QW_TRUST_PROXY=1` 时登录限速按 `X-Forwarded-For` 首个地址统计（否则所有用户共享代理 IP，5 次失败会集体锁定）。
- 存储：默认 SQLite（WAL + 事务，库文件权限 0600；首次启动自动导入旧 JSON 并留档 `*.pre-sqlite-*`），`QW_STORAGE=json` 时可回退原子写 JSON；`data/` 不进版本库。
- 凭据静态加密：账号 access/refresh token、面板 TOTP secret 落盘前用 AES-256-GCM 加密
  （密文前缀 `enc:v1:`，兼容读取旧明文）。密钥取 `QW_SECRET_KEY`，未设置时自动生成 `data/.secret.key`（0600）；
  备份目录会包含该密钥文件，请与数据库同等保护；更换密钥用 `npm run rotate:secret`（先备份），
  脚本会重加密 `state.json` / `users.json` 并写回新密钥文件。
- API Key 只存 SHA-256 哈希与前缀/后缀，明文仅在创建/轮换响应中出现一次；管理接口不能再读明文。

## 不属于安全问题的

- 上游（千问办公）风控、限流、403 `User identity could not be verified` —— 属账号/协议层，按 README「常见问题」处理。
- 需要把自己账号给你才能复现的问题 —— 请不要提供真实 token，用脱敏日志即可。
