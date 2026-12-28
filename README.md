# QwenWorkToApi

[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![Node](https://img.shields.io/badge/node-%3E%3D22-brightgreen.svg)](package.json)
[![tests](https://img.shields.io/badge/tests-48%20files%20%2F%20312%20cases-brightgreen.svg)](tests/)
[![CI](https://github.com/finaldemo/qwenworktoapi/actions/workflows/test.yml/badge.svg)](https://github.com/finaldemo/qwenworktoapi/actions/workflows/test.yml)

把**千问办公**（QwenWork）的办公积分变成标准、**OpenAI 兼容 API**，自带实时控制台。
零第三方依赖，一条 `node server.mjs` 就能跑；数据默认落 SQLite（`node:sqlite`，无额外依赖）。

**定位与边界**：这是给**个人自用**的单实例网关 —— 一个管理员、一把或几把 API Key、一台机器。
不提供多租户、组织计费、按 Key 限额、集群/高可用；账号数据、日志与媒体产物都在本地 `data/`，
换机器或扩容不在支持范围内。要多人共用或公网商业化，请在此之上自行加反代鉴权与配额层。

> Turn QwenWork office credits into an OpenAI-compatible API with a built-in console. Zero dependencies — just `node server.mjs`.

> 基于 [jianhx189/qwenwork2api](https://github.com/jianhx189/qwenwork2api) 升级改造，当前仓库：
> [finaldemo/qwenworktoapi](https://github.com/finaldemo/qwenworktoapi)。

## 30 秒上手

```bash
git clone https://github.com/finaldemo/qwenworktoapi.git && cd qwenworktoapi
node scripts/fetch-wasm.mjs     # 装了官方客户端就会自动复制签名组件（wasm 不入库）
node server.mjs                 # 打开 http://127.0.0.1:12345/admin
```

初始密码 `admin@123`（首次登录强制改密）；「账号」里授权、「接入」里新建 Key，然后把客户端指向：

```
Base URL : http://<你的地址>:12345/v1
API Key  : sk-qw-...        # 控制台新建的那个
Model    : qwenwork-advanced
```

![总览](docs/assets/panel-overview.png)

| 用量页 | 账号池 |
|---|---|
| ![用量](docs/assets/panel-usage.png) | ![账号](docs/assets/panel-accounts.png) |

| 接入与自检 | 系统设置 |
|---|---|
| ![接入](docs/assets/panel-gateway.png) | ![设置](docs/assets/panel-settings.png) |

![媒体画廊](docs/assets/panel-media.png)

![告警 Webhook 与模型降级链](docs/assets/panel-settings-alerts.png)

## 为什么用它

- **一条 Base URL 打通全部档位**：`/v1/chat/completions` 直接用，Claude Code、Codex、Chatbox、DSH、OpenWebUI 都能接。
- **生图 / 视频 / 音乐也走同一个 Key**：`/v1/images/generations`、`/v1/images/edits`、`/v1/videos`、`/v1/audio/music`，
底层是官方客户端 2.x 的 media 接口（22 个端点：图片 10 / 视频 11 / 音乐 1）。
- **零依赖**：不需要 Docker、没有第三方 npm 依赖；账号与用量默认存本地 SQLite（`node:sqlite`），也可切回 JSON 文件。
- **密码登录的控制台**：不用再复制长令牌；系统名称、仓库/文档链接、默认模型、刷新间隔都能在面板里改。
- **一体化控制台**：总览 / 用量 / 接入 / 模型测试 / 账号 / 媒体 / 安全 / 系统 八个页面，分「概览 · 接入与测试 · 管理」三组。
- **用量看得见**：今天 / 近 7 / 14 / 30 天；请求数、Token 输入输出、平均耗时 / P95 / 首字延迟、成功率；
  按日柱状图（Token 与请求数可切，今天按小时）+ 按模型 / Key / 账号 / 类型 / 日期的明细表。
- **积分与钱包实时读取**：账号卡直接显示 `balance` 与各钱包余额（含有效期）。
- **模型可用性自检**：设置页一键逐个真实打一条，记录每个模型在当前套餐下是否放行
  （`Model is not available for this user` 一眼分清是套餐问题还是链路问题）。
- **导入已有登录态**：`POST /admin/api/import {access, refresh?, uid?}` 可直接把客户端解出来的 token 灌进来。
- **每日免费积分**：接口存在时每账号每天自动领一次；prod 主栈没有该路由时面板明确写「该环境无此接口」，不会误报账号失效。
  兑换码可在「账号」页直接提交到该账号所在的上游。
- **指纹可切换**：一号一盐一 `machineId`，平台与架构稳定派生，客户端版本永远跟运行时一致。
- **多账号轮询**：号池按剩余积分优先挑，401 自动续期、5xx 换号重试，已向客户端写字节后绝不重试（不会重复输出）。
  上游 429 只冷却「该账号 × 该模型」（`QW_MODEL_COOLDOWN_MS`，默认 60s），不影响同账号其它档位。
- **熔断与档位亲和**：认证类失败（401 / `authentication_error`）按账号累计，达到 `QW_BREAKER_FAILURES`
  （默认 5）自动熔断停用并告警，之后只能在控制台「账号」页人工「启用」；
  上游回「Model is not available for this user」这类套餐/权限缺失时，按「账号 × 上游模型」记入可用矩阵
  （`QW_MODEL_MATRIX_TTL_MS`，默认 6h），本轮直接换号、后续请求跳过该号，成功一次自动解禁。
- **响应模型名改写**：上游返回内部档位名，转发时改回你请求的模型名，客户端只看到自己选的那个。
- **Key 单向哈希与轮换**：库里只存 SHA-256 哈希与前后缀，明文只在创建/轮换的一次响应里出现；
  「接入」页可一键轮换，旧 Key 立即失效。
- **错误语义清楚**：额度、登录失效、身份校验失败分别映射成 429 / 401，客户端提示准确。

## 支持的档位

当前基线是官方客户端 **2.8.0**（模型目录随在线 `chat-modes` 自动同步，内置目录作为兜底）。目录来自客户端实时下发的列表
（`GET /api/desktop/chat-modes`），截到 2026-12-15 共 **15 个启用档位 / 11 个别名**：

| 上游档位 | 显示名 | 上下文 | 思考强度 | 推理 | 视觉 | 工具 |
|---|---|---|---|---|---|---|
| `flash` | 标准 | 1000000 | — | ✓ | ✓ | ✓ |
| `pro` | 高级 | 1000000 | high | ✓ | — | ✓ |
| `qwen4-max` | Qwen4-Max | 1000000 | high/max/low | ✓ | ✓ | ✓ |
| `qwen3.8-max-preview` | Qwen3.8-Max | 1000000 | medium/xhigh/low | ✓ | ✓ | ✓ |
| `qwen3.8-flash` | Qwen3.8-Flash | 1000000 | medium/xhigh/low | ✓ | ✓ | ✓ |
| `minimax-m4` | MiniMax-M4 | 500000 | low/high | ✓ | — | ✓ |
| `step-5` | Step-5 | 1000000 | medium/high/low | ✓ | ✓ | ✓ |
| `glm-5.4` | GLM-5.4 | 1000000 | high/max/low | ✓ | — | ✓ |
| `ling-3.1-flash` | Ling-3.1-Flash | 1000000 | — | ✓ | — | ✓ |
| `deepseek-flash` | DeepSeek-V4.1-Flash | 1000000 | high/max/low | ✓ | ✓ | ✓ |
| `deepseek-v4-pro` | Deepseek-V4-Pro | 1000000 | high/max/low | ✓ | — | ✓ |
| `glm-5.3` | GLM-5.3 | 1000000 | high/max/low | ✓ | — | ✓ |
| `glm-5.3-flash` | GLM-5.3-Flash | 1000000 | high/max/low | ✓ | — | ✓ |
| `kimi-k3.1-pro` | Kimi-K3.1-Pro | 1000000 | high/max/low | ✓ | ✓ | ✓ |
| `minimax-m3.1-flash` | MiniMax-M3.1-Flash | 1000000 | medium/high/low | ✓ | ✓ | ✓ |

别名（请求里写别名也能用，响应里的 `model` 保持你写的那一个）：

| 对外别名 | 映射到 |
|---|---|
| `qwen3.8max` | `qwen3.8-max-preview` |
| `qwen3.8` | `qwen3.8-max-preview` |
| `qwen3.8-max` | `qwen3.8-max-preview` |
| `deepseek-v4.1-flash` | `deepseek-flash` |
| `deepseek-v4-flash` | `deepseek-flash` |
| `qwen4-max-preview` | `qwen4-max` |
| `step-5-preview` | `step-5` |
| `qwenwork-lite` | `flash` |
| `qwenwork-standard` | `flash` |
| `qwenwork-advanced` | `pro` |
| `qwenwork-ultimate` | `qwen4-max` |

`reasoning_effort` 会收敛到该档位声明的 `efforts`（`minimal/low/medium/high/xhigh` 之外的值按最近邻处理），
上游不支持的档位直接 400 并列出可选值。

媒体目录见 `lib/catalog.media.json`，可用 `node scripts/dump-media-catalog.mjs <客户端 resources 目录>` 重新拉取。

## 接口

| 方法 | 路径 | 说明 |
|---|---|---|
| POST | `/v1/chat/completions` | 聊天补全，支持流式（SSE）、`tools`、`reasoning_effort`、`include_usage` |
| POST | `/v1/responses` | OpenAI Responses API（Codex 兼容）：文本 + `tools` 函数调用，支持真流式事件 |
| POST | `/v1/messages` | Anthropic Messages API（Claude Code 原生接入），支持真流式（`message_start` / `content_block_*` / `message_delta`）与 `tools` |
| POST | `/v1/messages/count_tokens` | Claude Code 的 token 预估（按字符数粗估） |
| GET | `/v1/models` | 模型列表（含别名与上下文长度） |
| GET | `/v1/models/{id}` | 单个模型详情 |
| POST | `/v1/images/generations` | 文生图（`b64_json` / `url` 都支持） |
| POST | `/v1/images/edits` | 图片编辑（multipart，参考图 + prompt） |
| POST | `/v1/videos` | 视频生成（异步任务，可轮询） |
| POST | `/v1/audio/music` | 音乐生成 |
| GET | `/health` | 存活探针：版本、wasm 状态、账号数、模型数（无需鉴权） |
| GET | `/ready` | 就绪探针：签名组件不可用、没有可用账号，或**真流式自检**失败时返回 503（`?deep=1` 强制重测） |
| GET | `/metrics` | Prometheus 指标（请求数/TTFT/耗时直方图/错误码/重试/降级/账号/冷却/按模型/按 Key/排队超时；设 `QW_METRICS_TOKEN` 后可要求 Bearer） |

管理接口都在 `/admin/api/*`，除 `login` / `session` / `branding` 外都需要 `Authorization: Bearer <面板令牌>`。

> 访问根路径 `/` 会 302 到 `/admin`。

## 快速开始

### 1) 取签名组件（唯一的外部二进制）

`.gitignore` 里忽略 `*.wasm`：官方签名组件不随仓库分发，需要你从自己的客户端里取。

```bash
node scripts/fetch-wasm.mjs          # 自动找本机客户端；--check 只列候选，--from 指定目录
```

- **装了官方千问办公客户端**（Windows / macOS / Linux 都行）：网关启动时会自动发现
  `resources/qoder-auth-wasm/qoder_auth_wasm_bg.wasm`，其实连复制都不用；
  **客户端升级后不用重启网关**：签名组件与版本号每 60 秒重新发现一次，旧版本目录被删时立即重找
  （否则下一次请求会报旧路径的 `ENOENT`）。
- **纯服务器（没有桌面环境）**：从官方安装包里取。

  ```bash
  curl -LO https://assets.qwenwork.cn/release/latest/qwenworkcn-linux-amd64.deb
  mkdir -p unpack && cd unpack && ar x ../qwenworkcn-linux-amd64.deb && tar -xf data.tar.*
  cp opt/apps/QwenWorkCN/resources/qoder-auth-wasm/qoder_auth_wasm_bg.wasm ../qwenworktoapi/
  ```

- 也可以用 `QWENWORK_WASM_PATH` 指向任意位置的 wasm。

### 2) 起服务

```bash
node server.mjs
# 或常驻
npm i -g pm2 && pm2 start ecosystem.config.cjs && pm2 save
```

默认监听 `0.0.0.0:12345`。启动横幅会打印面板地址、初始密码，以及 wasm 是否就绪。

### Docker（可选）

签名组件受上游许可限制不进镜像，先在宿主机准备好 `qoder_auth_wasm_bg.wasm`（见上一步），再：

```bash
docker compose up -d --build
# 数据在 ./data（挂载进容器的 /data），面板 http://127.0.0.1:12345/admin
```

也可以直接 `docker build -t qwenworktoapi .` 后用上面的 `docker run` 命令（见 `Dockerfile` 头注）。
镜像内置 `HEALTHCHECK` 走 `/health`（无 wasm 的镜像也能判活），`compose.yaml` 的服务健康检查走 `/ready`（含真流式自检），`restart: unless-stopped` 已配好。

### 起停脚本（Windows，可选）

仓库根目录带了 4 个双击即用的批处理，用来代替手敲 `pm2` 命令（Linux / macOS 直接看下面的等价命令）：

| 文件 | 作用 |
|---|---|
| `启动网关.cmd` | 前台启动器：检查 Node 与签名组件 → 服务已在跑就直接复用，否则 `pm2 start ecosystem.config.cjs` 并 `pm2 save` → 等 `/health` 就绪后打印状态、自动打开 `/admin`，窗口 9 秒后自动关闭 |
| `启动网关-静默.cmd` | 静默版：同样检查并拉起服务，但**不弹窗**，全过程写进 `launcher.log`，适合开机自启 / 计划任务 |
| `启动网关-静默.vbs` | 双击入口：用 `wscript` 以隐藏窗口调用上面的静默 cmd，没有黑框闪现 |
| `停止网关.cmd` | `pm2 stop qwenwork2api` + `pm2 save`，停完按任意键关闭 |

使用要点：

- 仅适用于 Windows，依赖 Node ≥ 22；脚本优先找 `pm2`，找不到时前台版会自动 `npm i -g pm2`（静默版只记日志、不自动装）。
- 应用名固定是 `qwenwork2api`，与 `ecosystem.config.cjs` 的 `name` 一致；改了应用名要同步改脚本。
- 开机自启建议用「任务计划程序」触发 `启动网关-静默.vbs`（或把 `启动网关-静默.cmd` 放进启动文件夹），日志在 `launcher.log`；
  别把前台版放进启动项，否则每次开机都会弹一个窗口。
- 不想用脚本时，等价命令是：

  ```bash
  pm2 start ecosystem.config.cjs && pm2 save   # 启动
  pm2 stop qwenwork2api && pm2 save            # 停止
  pm2 logs qwenwork2api                        # 看日志
  ```

### 运维：备份、日志轮转、探针

```bash
npm run backup              # 快照到 backups/<时间戳>/（SQLite 用 VACUUM INTO，跳过 media/，保留最近 10 份）
npm run backup -- --media   # 连媒体产物一起备份
pm2 install pm2-logrotate   # PM2 自己的 out/error 日志也要轮转，否则会无限增长
curl -fsS http://127.0.0.1:12345/ready           # 浅检查 + 真流式自检（结果缓存 60s）
curl -fsS 'http://127.0.0.1:12345/ready?deep=1'  # 重启后验收：强制重跑一次真流式自检
```

- `/health` 只代表进程活着，容器和负载均衡请用 `/ready`；
- `/ready` 除了签名组件与可用账号，还会**真的发一条流式聊天**（`ping`）并读到结束帧：
  「进程活着、组件在、账号在」都证明不了流式链路通，只查这些的探针会给出假绿。
  自检结果按 `QW_READY_PROBE_MS` 缓存（默认 60s，`0` 关闭），失败同样缓存；单次探测超过
  `QW_READY_PROBE_TIMEOUT_MS`（默认 6s）判失败并中断上游；探测档位用 `QW_READY_PROBE_MODEL` 指定，
  留空自动挑一个没在冷却的档；
- 优雅退出依赖 PM2 的 `kill_timeout`（`ecosystem.config.cjs` 已配 20s）；Windows 下 PM2 是强杀，
  靠原子写与 1s 防抖兜底，Linux/macOS 才会等在途请求收尾；
- 数据目录只允许一个进程：第二个实例会读 `data/.lock` 后退出，避免 JSON 互相覆盖。

### 3) 接一个账号

打开 `http://<你的地址>:12345/admin` → 输密码 → 「账号 → 授权登录」→ 浏览器里完成一次设备授权。
面板会自动检测并入库，随后刷新出套餐、积分与余额。

### 4) 建 Key 并接入客户端

「接入」页可以直接复制现成的接入片段（curl / Python / Node / 各客户端填写 / Responses / 生图视频）。

```bash
curl http://127.0.0.1:12345/v1/chat/completions \
  -H "Authorization: Bearer sk-qw-..." -H "Content-Type: application/json" \
  -d '{"model":"qwenwork-advanced","messages":[{"role":"user","content":"hi"}],"stream":true}'
```

## 控制台

菜单按「概览 / 接入与测试 / 管理」分三组，共 8 个页面（积分并入账号、日志并入系统）：

| 组 | 页面 | 内容 |
|---|---|---|
| 概览 | 总览 | 账号池、剩余积分、请求数、成功率、平均耗时；近 7 天请求柱状图、账号健康、最近请求、按模型调用 |
| 概览 | 用量 | 今天 / 近 7 / 14 / 30 天；KPI（请求数、Token 输入输出、平均耗时 / P95 / 首字、成功率）+ 按日柱状图（可切 Token / 请求数，今天按小时）+ 按模型 / Key / 账号 / 类型 / 日期明细 |
| 接入与测试 | 接入 | Base URL + Key、连通性自检、6 种客户端接入片段、Key 管理与轮换、模型目录 |
| 接入与测试 | 模型测试 | 聊天 / 图片 / 图片编辑 / 视频 / 音乐 同页试跑：流式正文、耗时、首字延迟、Token、思考过程、产物预览、全模型自检 |
| 管理 | 账号 | 两个页签：「账号列表」（授权、粘贴 Token、刷新余额、领取积分、身份切换、换指纹、删除）与「积分与流水」 |
| 管理 | 媒体 | 生图 / 图片编辑 / 音乐 / 视频的产物画廊：缩略图、类型筛选、打开 / 下载 / 删除 |
| 管理 | 安全 | 两步验证（TOTP）：扫码或手动密钥绑定、开启与关闭 |
| 管理 | 系统 | 两个页签：「设置」（系统名称 / 副标题 / 仓库与文档链接、默认模型、用量默认范围、刷新间隔、自动领取、告警 Webhook、模型降级链、面板密码、运行信息）与「运行日志」 |

### 系统设置（外观与默认值）

系统名称、副标题、项目仓库、文档地址都存在 `state` 的 `settings` 里（SQLite 的 `state.json` 文档），改完立即生效：
侧边栏品牌、浏览器标题、登录页、favicon 一起变（仓库 / 文档留空则隐藏侧边栏入口）。

面板不提供「恢复默认」按钮：`lib/settings.mjs` 的 `DEFAULT_SETTINGS` 就是当前部署基线
（系统名称 `QwenWorkToApi`、仓库 `https://github.com/finaldemo/qwenworktoapi`），字段留空时回落到这份默认值。

```bash
# 读取（同时给出默认值、字段限制、运行信息）
curl http://127.0.0.1:12345/admin/api/settings -H "Authorization: Bearer <token>"

# 修改（只传要改的字段；越界值夹到范围内，非 http(s) 链接会被清空）
curl -X POST http://127.0.0.1:12345/admin/api/settings \
  -H "Authorization: Bearer <token>" -H "Content-Type: application/json" \
  -d '{"systemName":"公司自建 AI 网关","systemSubtitle":"internal gateway","usageDays":14,"refreshSec":60}'

# 品牌信息（无需登录，登录页用；只有名字和链接，无凭据）
curl http://127.0.0.1:12345/admin/api/branding
```

### 用量统计

`GET /admin/api/usage?days=1|7|14|30` 返回聚合后的用量（纯函数 `lib/usage.mjs`，可单测）：

- `total / errors / successRate / avgMs / p95Ms / ttftAvg`，`tokens{total,input,output}`；
- `byDay`（窗口内每天一条，缺数据补零，图表不断档）、`byHour`（今天 0-23 点）、`byModel`、`byKey`、`byAccount`、`byKind`（chat / image / video / audio）；
- 数据来自 `logs.jsonl` 与轮转文件 `logs.jsonl.1…5`，坏行跳过；只统计真实调用（`chat` / `chat_error` / `media` / `media_error`），控制台里的「测试」不算。

### Key 与访问控制

- 一把 Key 对应一个客户端；「接入」页可新建、停用、删除与轮换。轮换后旧 Key 立即失效，明文只返回一次。
- 服务端只存 `keyHash` / `keyPrefix` / `keySuffix`，管理接口无法再读明文；自检时需粘贴你保存的 Key。
- 个人自用不提供按 Key 的 RPM / 月度限额与模型白名单；需要配额请在反向代理层自行实现。
- `/v1/*` 与 `/health` 的 CORS 来源由 `QW_CORS_ORIGIN` 控制（默认 `*`）。

### 面板安全

- 单管理员账号：密码用 scrypt（N=16384, r=8, p=1）+ 随机盐，会话 7 天 TTL；
  旧版单密码（`data/panel.json`）首次启动自动迁移，老密码继续可用；
- 两步验证（TOTP，RFC 6238，30 秒 / 6 位，±1 时间步容错）：登录时密码 + 验证码，
  「安全」页自助绑定与关闭；绑定时展示 **二维码**，用 Google Authenticator / 1Password /
  Microsoft Authenticator 等 App 直接扫码即可（也保留手动密钥与 `otpauth://` 链接兜底）。
  二维码由内置的零依赖编码器 `lib/qr.mjs` 在服务端生成，不调用外部服务、密钥不出本机；
- 初始密码登录后**强制改密**，且新密码不能与初始密码相同；
- 同一 IP 连续失败 5 次锁 60s（`QW_LOGIN_MAX_FAILS` / `QW_LOGIN_LOCK_MS`）；
- 只认 `Authorization` 请求头，不支持 `?token=`（避免令牌进日志 / 浏览器历史）。
- 忘记密码：停服务后执行 `node scripts/reset-panel-users.mjs --yes`，重启按 `PANEL_PASSWORD` 重建账号。

### 告警 Webhook

四类事件会 POST 一条文本消息（兼容钉钉 / 企业微信机器人）：

| 事件 | 触发条件 | 可调项 |
|---|---|---|
| `low_balance` | 账号剩余积分 ≤ 阈值 | `alertMinBalance`（0 = 关闭） |
| `quota_exhausted` | 账号额度耗尽 | 自动 |
| `chat_errors` | 5 分钟内失败次数 ≥ 阈值 | `alertErrorThreshold`（0 = 关闭） |
| `wasm_missing` | 启动时找不到签名组件 | 自动 |

同一事件按 key 冷却（`alertCooldownSec`，默认 300 秒），避免刷屏。设置页可一键发送测试消息：

```bash
curl -X POST http://127.0.0.1:12345/admin/api/alerts/test -H "Authorization: Bearer <token>"
```

### 模型降级链

主模型返回 429 / 5xx（或流超时）时，按链自动切到下一个模型；请求本身错误（400/401 等）不会降级。
配置在 `model-fallbacks.json` 文档里：

```bash
curl -X POST http://127.0.0.1:12345/admin/api/fallbacks \
  -H "Authorization: Bearer <token>" -H "Content-Type: application/json" \
  -d '{"fallbacks":{"qwen4-max":["qwen3.8-max","deepseek-v4.1-flash"]}}'
```

自动去重防环、最多 5 个；发生过降级的响应带 `X-Gateway-Fallback: <原始模型>`，日志记 `chat_fallback`。

### 媒体产物画廊

生图 / 图片编辑 / 音乐 / 视频成功后自动收录（含「模型测试」里产生的产物）：索引 `media-gallery.json` 文档，产物下载到 `data/media/`
（`QW_GALLERY_SAVE_FILES=false` 只存链接，`QW_GALLERY_MAX_BYTES` 控制单文件上限）。
上游链接会过期，本地落盘保证面板过几天还能打开。

### 稳定性

- **持久层**：默认 SQLite（`data/qwenwork.db`，WAL + 事务），state / 用量 / 降级链 / 会话 / 媒体任务 /
  画廊索引都是库里的文档；首次启动自动把旧 JSON 导入，并把原文件改名成 `*.pre-sqlite-<时间戳>` 留档，
  确认无误后再手动删除即可回滚（`QW_STORAGE=json` 会回到旧文件模式）；
  没有 `node:sqlite` 的老 Node（< 22.5）自动退回原子 JSON，但已存在 `qwenwork.db` 时拒绝启动，避免两套数据分叉；
- **写盘**：`lib/store.mjs` 统一门面，SQLite 模式一条 `UPSERT` 就是一个事务，JSON 模式仍是
  tmp + rename + 重试；失败计数进 `/metrics`；日志 `logs.jsonl` 与 `.lock` 刻意留在文件系统
  （追加写 / 跨进程锁不适合放进数据库）；
- **退出**：`SIGTERM` / `SIGINT` 会停止接新请求、关空闲连接、等在途请求（默认 15s，可配
  `QW_SHUTDOWN_TIMEOUT_MS`），然后刷日志/状态/用量/媒体任务并释放实例锁；
- **异常**：`uncaughtException` / `unhandledRejection` / 端口监听失败按 Node 默认语义处理——
  记日志、尽量刷盘、退出 1 让 PM2 拉起，不再“半损坏状态继续跑”；
- **单实例**：启动时抢 `data/.lock`，同一数据目录起第二个进程会直接退出并说明占用者；
- **日志**：异步批量写（100ms/4MB），带请求 `rid`（与响应头 `X-Request-Id` 一致）；
  按 `QW_LOG_MAX_BYTES` 轮转保留 5 份，队列溢出丢弃会计入指标；
- **探针**：`/health` 只看进程存活；`/ready` 判断“签名组件 + 可用账号 + 一次真流式自检”
  （结果按 `QW_READY_PROBE_MS` 缓存，`?deep=1` 强制重测），容器/负载均衡用后者；
- **流式**：按完整 SSE 帧转发、写背压、客户端断开取消上游；上游静默时每
  `QW_SSE_HEARTBEAT_MS`（默认 15s）发 `: ping` 注释帧，防止反代 60s 空闲断连；
- **超时**：首字节 `QW_HEADER_TIMEOUT_MS`（默认 180s，推理模型长上下文可能几十秒才回响应头）、
  流式空闲 `QW_STREAM_IDLE_MS`，避免半死连接占着账号。

## 环境变量

| 变量 | 默认 | 说明 |
|---|---|---|
| `PORT` | `12345` | 监听端口 |
| `HOST` | `0.0.0.0` | 监听地址；只给本机用就设 `127.0.0.1` |
| `PANEL_PASSWORD` | `admin@123` | 面板初始密码（首次登录强制改密；公网部署务必改掉） |
| `QW_SECRET_KEY` | 空（自动生成 `data/.secret.key`） | 凭据静态加密密钥（AES-256-GCM）：账号 access/refresh token、面板 TOTP secret 落盘前加密（API Key 另走 SHA-256 单向哈希）；留空则首次启动生成 `data/.secret.key`（0600） |
| `QW_TRUST_PROXY` | `0` | 反向代理后部署时设为 `1`：登录限速按 `X-Forwarded-For` 首个地址计算 |
| `QW_DATA_DIR` | 仓库下 `data/` | 数据目录（容器里用 `/data`） |
| `QW_STORAGE` | `sqlite` | 持久层：`sqlite`（单文件 + WAL + 事务）或 `json`（旧版原子 JSON 文件；已存在数据库时不要切换） |
| `QW_ACCOUNT_MAX_CONCURRENCY` | `4` | 每账号同时在飞的上游请求上限（聊天三协议与媒体均计入；全忙时排队等待） |
| `QW_ACCOUNT_QUEUE_TIMEOUT_MS` | `30000` | 所有可用账号并发已满时的排队等待上限（毫秒；`0` = 不排队直接返回 429 `account_busy`） |
| `QW_BREAKER_FAILURES` | `5` | 账号连续认证失败（401 / `authentication_error`）多少次后自动熔断停用 |
| `QW_BREAKER_PROBE_MS` | `300000` | 熔断后多久进入半开探测（成功恢复、失败重新熔断；`0` = 只能人工启用） |
| `QW_MODEL_MATRIX_TTL_MS` | `21600000` | 「账号 × 上游模型」不可用标记的保留时长（毫秒；`0` = 永不过期） |
| `QW_ROUTE_STRATEGY` | `quota` | 选号策略：`quota`（剩余额度优先）或 `latency`（请求耗时 EMA 优先） |
| `QW_METRICS_TOKEN` | 空 | 设置后 `/metrics` 需要 `Authorization: Bearer <它>`；不设则公开 |
| `QW_GALLERY_SAVE_FILES` | `true` | 媒体产物是否下载到 `data/media/`（`false` 只存原始链接） |
| `QW_GALLERY_MAX_BYTES` | `20971520` | 单个媒体产物落盘上限（字节），超过只留链接 |
| `QWENWORK_WASM_PATH` | 项目根 `qoder_auth_wasm_bg.wasm` | 签名组件路径 |
| `QWENWORK_APP_PATH` | 自动探测 | 客户端安装目录（装在非标准位置时指定） |
| `QWENWORK_CLIENT_VERSION` | 自动发现 | 覆盖上报给上游的客户端版本（一般不用设） |
| `QWENWORK_RELEASE_VERSION` | 自动发现 | 覆盖 release 版本 |
| `QWENWORK_API_BASE` / `QWENWORK_GATEWAY` | 官方 prod 网关 | 上游网关地址（两者互为别名，`QWENWORK_GATEWAY` 优先）；换上游栈或指向本地假上游做端到端测试 |
| `QWENWORK_DAILY_ORIGIN` | `daily.gateway.qwenwork.cn` | 每日领取所走的环境 |
| `REFRESH_MS` | `600000` | 账号余额 / 积分自动刷新间隔 |
| `QW_CHATMODES_SYNC_MS` | `21600000` | 模型目录同步间隔（6 小时） |
| `QW_MAX_RETRIES` | `2` | 失败换号重试次数 |
| `QW_MODEL_COOLDOWN_MS` | `60000` | 上游 429 后「账号 × 模型」冷却时长 |
| `QW_HEADER_TIMEOUT_MS` | `180000` | 首字节超时（等待上游响应头；长上下文/推理模型可能需要 1–2 分钟，过短会误报「未返回首字节」） |
| `QW_STREAM_IDLE_MS` | `60000` | 流式空闲超时 |
| `QW_SSE_HEARTBEAT_MS` | `15000` | 上游静默时向客户端发 `: ping` 的间隔（0 关闭） |
| `QW_READY_PROBE_MS` | `60000` | `/ready` 真流式自检结果的缓存时长（`0` 关闭自检） |
| `QW_READY_PROBE_TIMEOUT_MS` | `6000` | 单次真流式自检的硬超时（超时即中断上游并判未就绪） |
| `QW_READY_PROBE_MODEL` | 空（自动挑） | 自检用哪个档位；留空则选一个至少还有一个号没在冷却的档 |
| `QW_SHUTDOWN_TIMEOUT_MS` | `15000` | 优雅退出的在途请求等待上限 |
| `QW_MEDIA_IMAGE_TIMEOUT_MS` | `300000` | 图片 / 编辑任务超时 |
| `QW_MEDIA_AUDIO_TIMEOUT_MS` | `300000` | 音乐任务超时 |
| `QW_MEDIA_TASKS_MAX` | `2000` | 内存/落盘的媒体任务上限（超出丢最旧） |
| `QW_MEDIA_TASKS_TTL_MS` | `604800000` | 媒体任务索引保留时长（默认 7 天；`0` = 不按时间清理） |
| `QW_CORS_ORIGIN` | `*` | `/v1/*` 与 `/health` 的 CORS 来源 |
| `QW_LOG_MAX_BYTES` | `10485760` | 单个日志文件上限 |
| `QW_LOG_RETENTION_DAYS` | `30` | SQLite 日志归档与轮转日志的保留天数（启动时与每 6 小时清理） |
| `QW_LOGIN_MAX_FAILS` / `QW_LOGIN_LOCK_MS` | `5` / `60000` | 面板登录锁定策略 |
| `QW_GALLERY_TOTAL_BYTES` | `2147483648` | 媒体产物落盘总容量上限（超出只留链接） |
| `QW_MAAS_BASE_URL` / `ENGINE_MAAS_BASE_URL` | 官方 media 网关 | 媒体任务提交地址 |

> 已移除 `ADMIN_TOKEN`（落盘在 `data/admin_token.txt` 的固定管理令牌）。它不过期、
> 不能从面板吊销，能读到该文件就等于永久管理员。管理面现在只认面板密码登录拿到的会话令牌。

## 文件边界

```
server.mjs              HTTP 服务：入口、路由、账号池、刷新（协议/聊天/媒体/管理均已抽到 lib/）
lib/                    纯逻辑（可单测）：account / chat / media / wasm / usage / logindex / anthropic / metrics / totp / qr / alerts / fallback / panel-users；chat-handlers / media-handlers / v1-routes / admin-api 为 HTTP 层
tests/                  node:test 单测（npm test 跑全部）；npm run test:coverage 带 lib/ 覆盖率门槛
tests/http.test.mjs     HTTP 层集成测试（真进程 + 独立 data 目录）
Dockerfile / compose.yaml  容器部署（wasm 由宿主机挂载）
lib/catalog.*.json      模型目录（聊天档位、媒体端点）
panel_template.html     控制台源码（改它 + panel_theme.css，然后 npm run build:panel）
panel.html              构建产物（勿手改）
data/                   运行时数据（不进版本库）：qwenwork.db（SQLite：state/用量/会话/媒体任务/画廊索引）、
                        logs.jsonl、.lock、media/；从旧版升级时 JSON 会留档成 *.pre-sqlite-*
scripts/                开发工具：fetch-wasm / build-panel / asar / dump-media-catalog / backup / rotate-secret
```

## 常见问题

**一直报 `User identity could not be verified`（客户端显示「API 密钥无效」）**：不是 Key 的问题，而是账号存的 `uid`
和 access token 的身份（JWT 的 `user_id`/`sub`）不一致，签名校验不过就会被上游 403。
现在登录、刷新、签名都以 token 身份为准（`lib/account.mjs` 的 `identityFromAccess`），刷新时若身份变了会写一条 `identity` 日志。
遇到就「账号 → 刷新」一次；仍然不行就重新授权。

**授权时选了企业，面板还是「个人免费版」**：套餐由 token 身份（`is_biz`）决定，浏览器里选企业只是选登录账号；需要在「账号」页切到对应企业团队（状态要 `active` 且有企业套餐）。个人自用一般用不到这一项。

**上游回 403 / 没有权限**：账号套餐不含该档位，换档位或换号。

**每日领取报「该环境无此接口」**：这个账号所在 prod 主栈没有 `/api/v1/adapter/user/daily-credit-notice/claim`
（实测只存在于 daily 栈，而那是另一套账号体系，prod 的 token 在那边是 `INVALID_TOKEN`）。
余额与钱包仍正常，只是拿不到每日赠送。

**每日领取报「登录已失效」**：access / refresh token 真的坏了，重新授权一次。

**`max_tokens` 报错**：上游硬上限 32000；网关会**自动夹到 32000**（0 / 负数 / 非数字按 8192），不用自己算。

**报「模型 X 的全部 N 个账号正在限流冷却，约 M 秒后自动恢复」**：上游对该档位回了 429（典型是 DeepSeek 档位）。
冷却按「账号 × 模型」记账，同账号其它档位照常可用；等 M 秒或换档位，嫌长可调 `QW_MODEL_COOLDOWN_MS`。

**首帧慢**：这个网关没有前缀缓存，长上下文由 prefill 决定；想要快就把上下文压小。

**忘记控制台密码**：先停服务，再执行 `node scripts/reset-panel-users.mjs --yes`（会删掉管理员与会话记录，
SQLite / JSON 两种模式都支持），重启后按 `PANEL_PASSWORD` 重建管理员（不设则为 `admin@123`）。

**多个账号一起跑会怎样**：按剩余积分优先挑号，失败换号，不会同时压同一个号。

## 参与

- 想改代码：看 [CONTRIBUTING.md](CONTRIBUTING.md)（**改控制台必须先 `npm run build:panel`**）。
- 变更记录：[CHANGELOG.md](CHANGELOG.md)。
- 安全问题：[SECURITY.md](SECURITY.md)（请不要用公开 issue 报漏洞）。
- 路线与边界：[ROADMAP.md](ROADMAP.md)。

```bash
npm test             # 303 例单测 + HTTP 集成测试（node:test；Windows 上 1 例 POSIX 专属跳过）
npm run test:coverage # 覆盖率门禁：全局行 80 / 分支 65 / 函数 80，另有 14 个关键文件的单文件门槛（scripts/coverage-gate.mjs）
npm run smoke:live   # 真机冒烟（需 QW_LIVE_KEY；打真实上游，可选）
npm run check        # 全量语法检查（scripts/check-syntax.mjs）
npm run build:panel  # 重建 panel.html
```

## 适用场景与不支持的事

**适合**：自己一台电脑 / 小主机 / NAS 上常驻，把一个或多个千问办公账号接到 Claude Code、Codex、Chatbox、OpenWebUI 等客户端；同时用图片 / 视频 / 音乐接口；需要面板看用量、管理账号与 Key。

**不适合 / 不提供**：
- 多用户或多人共享面板（只有一个管理员账号；请勿把面板直接暴露给不受信任的人）；
- 多租户、组织/团队计费、按 Key 限额或模型白名单（如有需要请在外层网关实现）；
- 多实例 / 高可用 / 集群（文件锁保证单数据目录只有一个进程）；
- 跨机器同步状态、对象存储、外置数据库；
- 代替上游的服务条款与额度约束（超出上游限制时仍会返回 429/403）。

## License

MIT。协议层来自 [tianyn1990/qwenwork-magpie](https://github.com/tianyn1990/qwenwork-magpie)（MIT）；
服务层与控制台基于 [jianhx189/qwenwork2api](https://github.com/jianhx189/qwenwork2api) 升级改造，本仓库由 finaldemo 维护。

本项目只做账号自助接入，请遵守上游服务条款；签名组件与账号数据不入库，需自行准备。
