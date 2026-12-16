// 面板可配置项：默认值 + 归一化（纯函数，便于单测）。
// 服务器只负责持久化到 state.json，不在路由里各写一套校验。
// 注意：这里的默认值就是面板「系统外观」的初始值（已按当前部署基线设定，面板不再提供“恢复默认”按钮）。
export const DEFAULT_SETTINGS = Object.freeze({
  systemName: 'QwenWorkToApi',
  systemSubtitle: 'gateway console',
  repoUrl: 'https://github.com/finaldemo/qwenworktoapi',
  docsUrl: '',
  defaultModel: '',
  usageDays: 7,
  refreshSec: 30,
  claimEnabled: true,
  // 告警 Webhook（钉钉/企业微信机器人这类接受 {msgtype:'text',text:{content}} 的服务）
  alertWebhookUrl: '',
  alertMinBalance: 0,
  alertErrorThreshold: 0,
  alertCooldownSec: 300,
})

export const SETTINGS_LIMITS = Object.freeze({
  systemName: { min: 1, max: 40 },
  systemSubtitle: { min: 0, max: 60 },
  repoUrl: { max: 300 },
  docsUrl: { max: 300 },
  defaultModel: { max: 80 },
  usageDays: { min: 1, max: 30 },
  refreshSec: { min: 0, max: 3600 },
  alertWebhookUrl: { max: 500 },
  alertMinBalance: { min: 0, max: 1_000_000_000 },
  alertErrorThreshold: { min: 0, max: 1000 },
  alertCooldownSec: { min: 0, max: 86_400 },
})

const CONTROL_CHARS = /[\u0000-\u001f\u007f]/g
function text(value, max) {
  return String(value ?? '').replace(CONTROL_CHARS, ' ').replace(/\s+/g, ' ').trim().slice(0, max)
}
function httpUrl(value, max) {
  const s = text(value, max)
  return /^https?:\/\/[^\s]+$/i.test(s) ? s : ''
}
function intIn(value, min, max, fallback) {
  const n = Math.trunc(Number(value))
  return Number.isFinite(n) ? Math.min(Math.max(n, min), max) : fallback
}

/**
 * 把任意输入（state.json / POST body）归一化成完整设置对象。
 * base 是当前值：未提供的字段沿用当前值，再整体做一次范围校验。
 */
export function normalizeSettings(input, base = DEFAULT_SETTINGS) {
  const src = input && typeof input === 'object' ? input : {}
  const start = base && typeof base === 'object' ? base : DEFAULT_SETTINGS
  const raw = { ...DEFAULT_SETTINGS, ...start, ...src }
  return {
    systemName: text(raw.systemName, SETTINGS_LIMITS.systemName.max) || DEFAULT_SETTINGS.systemName,
    systemSubtitle: text(raw.systemSubtitle, SETTINGS_LIMITS.systemSubtitle.max),
    repoUrl: httpUrl(raw.repoUrl, SETTINGS_LIMITS.repoUrl.max),
    docsUrl: httpUrl(raw.docsUrl, SETTINGS_LIMITS.docsUrl.max),
    defaultModel: text(raw.defaultModel, SETTINGS_LIMITS.defaultModel.max),
    usageDays: intIn(raw.usageDays, SETTINGS_LIMITS.usageDays.min, SETTINGS_LIMITS.usageDays.max, DEFAULT_SETTINGS.usageDays),
    refreshSec: intIn(raw.refreshSec, SETTINGS_LIMITS.refreshSec.min, SETTINGS_LIMITS.refreshSec.max, DEFAULT_SETTINGS.refreshSec),
    claimEnabled: raw.claimEnabled !== false,
    alertWebhookUrl: httpUrl(raw.alertWebhookUrl, SETTINGS_LIMITS.alertWebhookUrl.max),
    alertMinBalance: intIn(raw.alertMinBalance, SETTINGS_LIMITS.alertMinBalance.min, SETTINGS_LIMITS.alertMinBalance.max, DEFAULT_SETTINGS.alertMinBalance),
    alertErrorThreshold: intIn(raw.alertErrorThreshold, SETTINGS_LIMITS.alertErrorThreshold.min, SETTINGS_LIMITS.alertErrorThreshold.max, DEFAULT_SETTINGS.alertErrorThreshold),
    alertCooldownSec: intIn(raw.alertCooldownSec, SETTINGS_LIMITS.alertCooldownSec.min, SETTINGS_LIMITS.alertCooldownSec.max, DEFAULT_SETTINGS.alertCooldownSec),
  }
}

/** 未登录页面也要用到的品牌字段（不含任何敏感信息） */
export function publicBranding(settings) {
  const s = normalizeSettings(settings)
  return {
    systemName: s.systemName,
    systemSubtitle: s.systemSubtitle,
    repoUrl: s.repoUrl,
    docsUrl: s.docsUrl,
    defaultModel: s.defaultModel,
    usageDays: s.usageDays,
    refreshSec: s.refreshSec,
  }
}

/** 面板 POST 用：在当前值之上打补丁 */
export function mergeSettings(current, patch) {
  return normalizeSettings(patch, current)
}
