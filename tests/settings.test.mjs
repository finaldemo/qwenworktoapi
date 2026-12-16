import test from 'node:test'
import assert from 'node:assert/strict'

import {
  DEFAULT_SETTINGS, SETTINGS_LIMITS, normalizeSettings, publicBranding, mergeSettings,
} from '../lib/settings.mjs'

test('默认值：未配置时给出完整的可渲染设置（默认名/仓库即当前部署基线）', () => {
  const s = normalizeSettings({})
  assert.deepEqual(s, DEFAULT_SETTINGS)
  assert.equal(s.systemName, 'QwenWorkToApi')
  assert.equal(s.repoUrl, 'https://github.com/finaldemo/qwenworktoapi')
  assert.equal(s.usageDays, 7)
  assert.equal(s.refreshSec, 30)
  assert.equal(s.claimEnabled, true)
})

test('系统名称：去空白/控制字符、限长，空值回落默认', () => {
  assert.equal(normalizeSettings({ systemName: '  我的网关  ' }).systemName, '我的网关')
  assert.equal(normalizeSettings({ systemName: 'a\nb\tc' }).systemName, 'a b c')
  assert.equal(normalizeSettings({ systemName: '' }).systemName, 'QwenWorkToApi')
  assert.equal(normalizeSettings({ systemName: '   ' }).systemName, 'QwenWorkToApi')
  assert.equal(normalizeSettings({ systemName: 'x'.repeat(80) }).systemName.length, SETTINGS_LIMITS.systemName.max)
  assert.equal(normalizeSettings({ systemName: 42 }).systemName, '42')
})

test('副标题可留空；仓库/文档只接受 http(s) 链接，非法值清空', () => {
  assert.equal(normalizeSettings({ systemSubtitle: '' }).systemSubtitle, '')
  assert.equal(normalizeSettings({ systemSubtitle: ' 内部网关 ' }).systemSubtitle, '内部网关')
  assert.equal(normalizeSettings({ repoUrl: 'https://github.com/me/repo' }).repoUrl, 'https://github.com/me/repo')
  assert.equal(normalizeSettings({ repoUrl: 'http://example.com/x' }).repoUrl, 'http://example.com/x')
  assert.equal(normalizeSettings({ repoUrl: 'javascript:alert(1)' }).repoUrl, '')
  assert.equal(normalizeSettings({ repoUrl: 'github.com/me/repo' }).repoUrl, '')
  assert.equal(normalizeSettings({ docsUrl: '' }).docsUrl, '')
})

test('数值项夹到范围内，非法值回落默认', () => {
  assert.equal(normalizeSettings({ usageDays: 14 }).usageDays, 14)
  assert.equal(normalizeSettings({ usageDays: 0 }).usageDays, 1)
  assert.equal(normalizeSettings({ usageDays: 999 }).usageDays, 30)
  assert.equal(normalizeSettings({ usageDays: 'abc' }).usageDays, 7)
  assert.equal(normalizeSettings({ refreshSec: 0 }).refreshSec, 0, '0 表示关闭自动刷新，是合法值')
  assert.equal(normalizeSettings({ refreshSec: -5 }).refreshSec, 0)
  assert.equal(normalizeSettings({ refreshSec: 99999 }).refreshSec, 3600)
  assert.equal(normalizeSettings({ refreshSec: 'abc' }).refreshSec, 30)
})

test('未知字段被忽略；base 的当前值会保留，patch 只改给到的字段', () => {
  const s = normalizeSettings({ hacker: 'xss' })
  assert.equal('hacker' in s, false)

  const base = normalizeSettings({ systemName: '老名字', usageDays: 30, refreshSec: 0 })
  const patched = mergeSettings(base, { systemName: '新名字' })
  assert.equal(patched.systemName, '新名字')
  assert.equal(patched.usageDays, 30)
  assert.equal(patched.refreshSec, 0)
  assert.equal(patched.repoUrl, base.repoUrl)
})

test('claimEnabled 只认显式 false；公开品牌字段不含敏感项', () => {
  assert.equal(normalizeSettings({ claimEnabled: false }).claimEnabled, false)
  assert.equal(normalizeSettings({ claimEnabled: true }).claimEnabled, true)
  assert.equal(normalizeSettings({ claimEnabled: 'yes' }).claimEnabled, true)
  assert.equal(normalizeSettings({ claimEnabled: null }).claimEnabled, true)
  const branding = publicBranding({ systemName: '我的网关', repoUrl: 'https://x.test/r' })
  assert.deepEqual(Object.keys(branding).sort(), ['defaultModel', 'docsUrl', 'refreshSec', 'repoUrl', 'systemName', 'systemSubtitle', 'usageDays'])
  assert.equal(branding.systemName, '我的网关')
})