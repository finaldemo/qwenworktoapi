# QwenWorkToApi v1.0.1

> 2026-12-20 · 修复千问办公客户端升级后网关报旧 wasm 路径 `ENOENT`，对齐客户端 2.8.0。

## 修复：客户端升级后无需重启网关

千问办公会在 `Program Files/QwenWorkCN/<版本>/resources` 下按版本号安装，升级后旧版本目录会被删除。
网关此前把运行时发现结果永久缓存在内存里，于是旧目录一删，所有聊天请求与 `/ready` 都报：

```
ENOENT: no such file or directory, stat 'C:\Program Files\QwenWorkCN\2.6.2-26121502\resources\qoder-auth-wasm\qoder_auth_wasm_bg.wasm'
```

现在运行时缓存带 60 秒 TTL，并在复用前校验缓存文件是否还存在：

- 旧版本目录被删 → 下一次请求立即重新发现（取本机最高版本，如 2.8.0），**无需重启网关**；
- 新版本目录装好但旧目录还在 → 最多 60 秒后自动切到新版本；
- 发现失败不缓存，客户端装回来后自动恢复；
- `/health` 的 `version` / `releaseVersion` 与请求头、`Cosy-Version` 会随之更新为 2.8.0。

## 对齐千问办公 2.8.0

- 内置聊天目录刷新到 2.8.0 在线 `chat-modes`：仍为 15 个上游档位 / 11 个别名 / 26 个对外模型；
  唯一字段变化是 `step-5` 的思考强度 `medium / high / low` → `high / max / low`；
- 媒体目录用 2.8.0 客户端重新导出：`qwenwork-router-lib.cjs` 与 2.7.1 完全相同，22 个端点内容不变，
  只更新 `clientVersion` / `generatedFrom`；
- `FALLBACK_VERSION` / `FALLBACK_RELEASE` 默认值升到 `2.8.0` / `2.8.0-26121801`；
- `scripts/dump-media-catalog.mjs` 不传参时自动寻找本机最高版本的已安装客户端。

## 验证

- `npm test`：全部通过（含新增 `tests/runtime.test.mjs`：TTL 复用、到期重查、缓存路径消失立即重查、
  refresh 强制重查、失败重试、多版本候选按版本号从高到低）
- 真实环境：2.8.0 客户端下 `/ready?deep=1` 200（流式自检 `flash` 通过），聊天流式正常
- 真实环境：重启前缓存的是 2.6.2 路径并稳定复现 `ENOENT`；重启后重新发现 2.8.0 即恢复

**完整变更**：见仓库根目录 [CHANGELOG.md](../CHANGELOG.md)。