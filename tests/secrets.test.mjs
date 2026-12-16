import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { createSecretBox, rewrapEncrypted } from '../lib/secrets.mjs'
import { PanelUsers } from '../lib/panel-users.mjs'

const tempDir = () => mkdtempSync(path.join(tmpdir(), 'qw-secrets-'))

test('SecretBox：加密往返、幂等、兼容旧明文、密钥可重载、错误密钥显式失败', t => {
  const dir = tempDir()
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const box = createSecretBox({ dataDir: dir })
  assert.equal(box.source, 'generated')
  assert.equal(box.enabled, true)

  const enc = box.encrypt('token-abc-123')
  assert.ok(enc.startsWith('enc:v1:'))
  assert.equal(enc.includes('token-abc-123'), false, '密文不能包含明文')
  assert.equal(box.isEncrypted(enc), true)
  assert.equal(box.encrypt(enc), enc, '已加密的值不应二次包装')
  assert.equal(box.encrypt(''), '')
  assert.equal(box.decrypt(enc), 'token-abc-123')
  assert.equal(box.decrypt('legacy-plain'), 'legacy-plain', '旧明文原样返回')
  assert.equal(box.decrypt(''), '')

  // 同一个密钥文件重新加载后可解密
  const reloaded = createSecretBox({ dataDir: dir })
  assert.equal(reloaded.source, 'file')
  assert.equal(reloaded.decrypt(enc), 'token-abc-123')

  // 换了密钥：解密必须显式失败而不是静默返回空
  const other = createSecretBox({ envKey: 'another-secret-key' })
  assert.equal(other.source, 'env')
  assert.throws(() => other.decrypt(enc), /凭据解密失败/)
  assert.throws(() => other.decrypt('enc:v1:bad'), /凭据解密失败/)
})

test('SecretBox：QW_SECRET_KEY 环境变量优先于密钥文件', t => {
  const dir = tempDir()
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const envBox = createSecretBox({ dataDir: dir, envKey: 'my-env-key' })
  assert.equal(envBox.source, 'env')
  const enc = envBox.encrypt('secret')
  const same = createSecretBox({ dataDir: path.join(dir, 'other'), envKey: 'my-env-key' })
  assert.equal(same.decrypt(enc), 'secret')
  assert.throws(() => createSecretBox({ envKey: 'different' }).decrypt(enc), /凭据解密失败/)
})

test('rewrapEncrypted：只重加密 enc:v1: 值，普通字段与结构保持不变', () => {
  const oldBox = createSecretBox({ envKey: 'old-key' })
  const newBox = createSecretBox({ envKey: 'new-key' })
  const token = oldBox.encrypt('access-token')
  const input = {
    name: 'x',
    accounts: [{ access: token, enabled: true }],
    keys: [],
    note: null,
  }
  const out = rewrapEncrypted(input, oldBox, newBox)
  assert.equal(out.name, 'x')
  assert.equal(out.accounts[0].enabled, true)
  assert.equal(out.keys.length, 0)
  assert.notEqual(out.accounts[0].access, token)
  assert.equal(newBox.decrypt(out.accounts[0].access), 'access-token')
  assert.throws(() => oldBox.decrypt(out.accounts[0].access), /凭据解密失败/)
})

test('PanelUsers + SecretBox：TOTP secret 落盘加密，重载后可解密', t => {
  const dir = tempDir()
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const box = createSecretBox({ dataDir: dir })
  const users = new PanelUsers(dir, { defaultPassword: 'init-password', secretBox: box })
  const admin = users.findByUsername('admin')
  users.setTotp(admin.id, 'JBSWY3DPEHPK3PXP')

  const raw = readFileSync(path.join(dir, 'users.json'), 'utf8')
  assert.match(raw, /enc:v1:/, 'TOTP secret 应加密存储')
  assert.equal(raw.includes('JBSWY3DPEHPK3PXP'), false, '明文 TOTP secret 不应落盘')

  const reloaded = new PanelUsers(dir, { defaultPassword: 'init-password', secretBox: createSecretBox({ dataDir: dir }) })
  const again = reloaded.findById(admin.id)
  assert.equal(again.totpSecret, 'JBSWY3DPEHPK3PXP')
})
