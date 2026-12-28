# QwenWorkToApi v1.0.3

> 2026-12-28 · 修复推理模型长上下文首字节超时误报，以及「切换身份」弹窗不关闭。

## 修复

### 1. 「千问办公 45s 未返回首字节」

- **现象**：其它 Agent 通过网关调用 `deepseek-flash` 时，等待约 136s 后返回
  `千问办公 45s 未返回首字节`（504 `upstream_timeout`）。
- **根因**：`QW_HEADER_TIMEOUT_MS` 默认只有 45s，而推理模型在长上下文下，上游可能几十秒甚至
  1–2 分钟才返回响应头；失败请求连续 3 次重试（2 次重试 + 首次，约 136s）全部撞上 45s 超时。
  日志中 deepseek-flash / deepseek-v4.1-flash 存在大量同样超时被重试的记录。
- **修复**：默认首字节超时提高到 **180s**（`lib/config.mjs`、`.env.example`、README 同步），
  仍可用 `QW_HEADER_TIMEOUT_MS` 覆盖，最大 600s。流式开始后的空闲超时 `QW_STREAM_IDLE_MS` 仍为 60s。

### 2. 账号「管理 → 切换身份」弹窗不会关闭

- **现象**：在「账号」页点「管理 → 切换身份（个人 / 企业）」，切换成功（账号已生效）后弹窗
  一直留在页面上，必须刷新整个页面。
- **根因**：`doIdentity()` 用 `document.querySelector('.qw-modal-mask')?.remove()` 关闭弹窗，
  但页面 DOM 中先有隐藏的登录遮罩 `#loginMask` 和强制改密遮罩 `#forcePwdMask`，`querySelector`
  命中的是它们，当前追加到 body 末尾的身份弹窗根本没被移除。
- **修复**：身份切换按钮改为传入 `this`，`doIdentity` 通过 `btn.closest('.qw-modal-mask')`
  只禁用/移除当前弹窗；同类的「粘贴 Token 导入」弹窗也一并改为按当前弹窗关闭，避免同样问题。
  `panel_template.html` 已更新并重新构建 `panel.html`。

## 验证

- `npm run check`：110 个文件语法通过
- `npm test`：312 例（311 通过 + 1 例 POSIX 专属跳过），新增面板静态回归断言：
  不允许再出现 `document.querySelector('.qw-modal-mask')?.remove()` 这类误删写法
- 线上重启后：`/health` → `1.0.3`，`/ready?deep=1` 200，`/admin` 已返回新版 `panel.html`

**完整变更**：见仓库根目录 [CHANGELOG.md](../CHANGELOG.md)。