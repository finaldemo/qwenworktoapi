import test from 'node:test'
import assert from 'node:assert/strict'
import { apiKeyMeta, hashApiKey, maskApiKey, migrateApiKey, verifyApiKey } from '../lib/keyhash.mjs'

test('Key 只存哈希与前后缀，校验用 timing-safe 比较', () => {
  const raw = 'sk-qw-0123456789abcdef0123456789abcdef'
  const meta = apiKeyMeta(raw)
  assert.equal(meta.keyHash, hashApiKey(raw))
  assert.equal(meta.keyHash.length, 64)
  assert.equal(meta.keyPrefix, raw.slice(0, 12))
  assert.equal(meta.keySuffix, raw.slice(-4))
  assert.equal(verifyApiKey(raw, meta), true)
  assert.equal(verifyApiKey(raw + 'x', meta), false)
  assert.equal(verifyApiKey('', meta), false)
  assert.equal(maskApiKey(meta), `${meta.keyPrefix}…${meta.keySuffix}`)
})

test('迁移旧明文 Key：删除 key，写入哈希；重复迁移幂等', () => {
  const old = { id: 'k1', name: '旧 Key', key: 'sk-qw-legacy' }
  const migrated = migrateApiKey(old)
  assert.equal(migrated.key, undefined)
  assert.ok(migrated.keyHash)
  assert.equal(verifyApiKey('sk-qw-legacy', migrated), true)
  assert.equal(migrated.limits, old.limits)
  assert.equal(migrateApiKey(migrated), migrated)
  // 旧记录在迁移前仍可校验（滚动升级/内存里刚解密时）
  assert.equal(verifyApiKey('sk-qw-legacy', old), true)
})

test('异常入参安全返回', () => {
  assert.equal(verifyApiKey('x', null), false)
  assert.equal(verifyApiKey(null, { key: 'x' }), false)
  assert.equal(migrateApiKey(null), null)
  assert.equal(maskApiKey({}), 'sk-qw-…')
})