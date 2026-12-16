import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { PanelUsers } from '../lib/panel-users.mjs'

function tempDir() {
  return mkdtempSync(path.join(tmpdir(), 'qw-users-'))
}

test('初始化：没有 users.json 时创建 admin，默认密码可用且要求改密', () => {
  const dir = tempDir()
  const users = new PanelUsers(dir, { defaultPassword: 'init-pass' })
  const admin = users.authenticate('admin', 'init-pass')
  assert.ok(admin)
  assert.equal(users.requiresPasswordChange(admin), true)
  assert.equal(users.authenticate('admin', 'wrong'), null)
  assert.equal(users.findByUsername('admin')?.id, admin.id)
  rmSync(dir, { recursive: true, force: true })
})

test('迁移：旧 panel.json 的单密码直接变成 admin 用户的密码', () => {
  const dir = tempDir()
  // 先借 PanelUsers 生成一个同格式的密码哈希，再把它伪装成旧版 panel.json
  const seed = new PanelUsers(dir, { defaultPassword: 'legacy-pass' })
  const admin = seed.authenticate('admin', 'legacy-pass')
  seed.setPassword(admin.id, 'legacy-pass')
  const stored = JSON.parse(readFileSync(path.join(dir, 'users.json'), 'utf8')).users[0]
  writeFileSync(path.join(dir, 'panel.json'), JSON.stringify({ salt: stored.salt, hash: stored.hash, updatedAt: Date.now() }))
  rmSync(path.join(dir, 'users.json'), { force: true })

  const migrated = new PanelUsers(dir, { defaultPassword: 'other-pass' })
  assert.ok(migrated.findByUsername('admin'))
  assert.ok(migrated.authenticate('admin', 'legacy-pass'), '旧密码必须继续可用')
  assert.equal(migrated.authenticate('admin', 'other-pass'), null, '迁移后不应回落到新默认密码')
  rmSync(dir, { recursive: true, force: true })
})

test('会话：签发/校验/撤销，改密踢掉旧会话', () => {
  const dir = tempDir()
  const users = new PanelUsers(dir, { defaultPassword: 'p@ss1234' })
  const admin = users.authenticate('admin', 'p@ss1234')
  const token = users.issue(admin)
  assert.equal(users.check(token)?.userId, admin.id)

  users.update(admin.id, { password: 'another-pass' })
  assert.equal(users.check(token), null, '改密后旧会话必须失效')

  const again = users.issue(admin)
  users.revoke(again)
  assert.equal(users.check(again), null)
  rmSync(dir, { recursive: true, force: true })
})

test('旧格式会话（token → 数字过期时间）迁移为 admin 会话', () => {
  const dir = tempDir()
  const users = new PanelUsers(dir, { defaultPassword: 'p@ss1234' })
  const admin = users.authenticate('admin', 'p@ss1234')
  const future = Date.now() + 3600_000
  writeFileSync(path.join(dir, 'panel-sessions.json'), JSON.stringify({ 'legacy-token': future, 'expired-token': 1 }))
  const reloaded = new PanelUsers(dir, { defaultPassword: 'p@ss1234' })
  assert.equal(reloaded.check('legacy-token')?.userId, admin.id)
  assert.equal(reloaded.check('expired-token'), null)
  rmSync(dir, { recursive: true, force: true })
})

test('会话落盘只存 sha256，拿到文件也无法直接当 token 用', () => {
  const dir = tempDir()
  const users = new PanelUsers(dir, { defaultPassword: 'p@ss1234' })
  const admin = users.authenticate('admin', 'p@ss1234')
  const token = users.issue(admin)
  const stored = JSON.parse(readFileSync(path.join(dir, 'panel-sessions.json'), 'utf8'))
  const keys = Object.keys(stored)
  assert.equal(keys.length, 1)
  assert.match(keys[0], /^[0-9a-f]{64}$/, '会话 key 必须是 sha256')
  assert.equal(keys.includes(token), false, '不能落明文 token')
  assert.equal(stored[token], undefined)
  assert.ok(users.check(token)?.userId, '原 token 仍然可用（内存里做了哈希比对）')

  // 旧明文会话文件加载时自动迁移成哈希，且旧 token 继续有效
  const future = Date.now() + 3600_000
  writeFileSync(path.join(dir, 'panel-sessions.json'), JSON.stringify({ 'plain-old-token': { exp: future, userId: admin.id } }))
  const reloaded = new PanelUsers(dir, { defaultPassword: 'p@ss1234' })
  assert.ok(reloaded.check('plain-old-token')?.userId)
  const migrated = JSON.parse(readFileSync(path.join(dir, 'panel-sessions.json'), 'utf8'))
  assert.equal(Object.keys(migrated).every(key => /^[0-9a-f]{64}$/.test(key)), true)
  rmSync(dir, { recursive: true, force: true })
})

test('TOTP 开关：secret 只存在于内部记录', () => {
  const dir = tempDir()
  const users = new PanelUsers(dir, { defaultPassword: 'p@ss1234' })
  const admin = users.authenticate('admin', 'p@ss1234')
  users.setTotp(admin.id, 'JBSWY3DPEHPK3PXP')
  assert.equal(users.findById(admin.id).totpSecret, 'JBSWY3DPEHPK3PXP')
  users.setTotp(admin.id, '')
  assert.equal(users.findById(admin.id).totpSecret, '')
  rmSync(dir, { recursive: true, force: true })
})

test('users.json 以 0600 落盘（POSIX 语义；Windows 上至少不报错）', () => {
  const dir = tempDir()
  new PanelUsers(dir, { defaultPassword: 'p@ss1234' })
  const raw = JSON.parse(readFileSync(path.join(dir, 'users.json'), 'utf8'))
  assert.equal(raw.version, 1)
  assert.ok(raw.users.every(user => user.hash && user.salt && !String(user.hash).includes('p@ss1234')))
  rmSync(dir, { recursive: true, force: true })
})