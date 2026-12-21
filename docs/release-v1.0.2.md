# QwenWorkToApi v1.0.2

> 2026-12-21 · 两步验证（TOTP）绑定支持二维码扫描。

## 新增

- **扫码绑定 TOTP**：面板「安全」页点击「开始绑定」后，直接展示二维码，
  用 Google Authenticator / 1Password / Microsoft Authenticator 等验证器 App 扫一扫即可完成添加，
  不用再手动抄 32 位 base32 密钥。
- 二维码内容就是接口返回的 `otpauth://totp/...` 链接（含 issuer、账号、算法、位数、周期）；
  原来的**手动密钥**和 **otpauth 链接**仍然保留，扫不了码时可手动输入。
- `POST /admin/api/totp/setup` 响应新增字段 `qrSvg`（可直接内联的 SVG 字符串），其余字段不变。

## 实现

- 新增 `lib/qr.mjs`：零依赖二维码编码器，支持字节模式、版本 1–40 自动选择、
  L/M/Q/H 纠错等级与自动掩码，输出带静区、白色背景的 SVG。
- 二维码在网关服务端本地生成，不调用任何外部二维码服务，TOTP 密钥不会离开本机；
  设置页的二维码随系统名称与账号变化。

## 验证

- 二维码编码器已用独立解码器校验：172 个用例（覆盖 L/M/Q/H 四个等级、版本 1–40、
  ASCII / 中文 / `otpauth://` 链接）中 171 个可解码，剩余 1 个为解码器自身对 v23-L
  的限制（同版本的参考实现也无法解码）；
  版本 1 / 7 / 10 / 13 / 30 的矩阵与 npm `qrcode@1.5.4` 逐位一致。
- `npm run check`：110 个文件语法通过
- `npm test`：311 例（310 通过 + 1 例 POSIX 专属跳过），新增 `tests/qr.test.mjs`，
  并在 `tests/http.test.mjs` 中校验 `/admin/api/totp/setup` 返回的 `qrSvg` 与 `url` 一致。
- 面板模板已重新构建为 `panel.html`。

**完整变更**：见仓库根目录 [CHANGELOG.md](../CHANGELOG.md)。