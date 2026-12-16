// API Key 的单向哈希与展示元数据。
// Key 本身是高熵随机串，直接用 SHA-256 即可（不需要 scrypt）；落库只保留 hash 与前缀/后缀，
// 明文只在创建/轮换的响应里出现一次，之后无法从库里恢复。
import { createHash, timingSafeEqual } from 'node:crypto'

export function hashApiKey(raw) {
  return createHash('sha256').update(String(raw)).digest('hex')
}

export function apiKeyMeta(raw) {
  const key = String(raw || '')
  return { keyHash: hashApiKey(key), keyPrefix: key.slice(0, 12), keySuffix: key.slice(-4) }
}

export function maskApiKey(key = {}) {
  if (key.keyPrefix || key.keySuffix) return `${key.keyPrefix || 'sk-qw-'}…${key.keySuffix || ''}`
  if (key.key) return String(key.key).slice(0, 8) + '…' + String(key.key).slice(-4)
  return 'sk-qw-…'
}

/** 支持 hash 记录与旧明文记录（迁移期）。 */
export function verifyApiKey(raw, key) {
  if (!raw || !key) return false
  const value = String(raw)
  if (key.keyHash) {
    const a = Buffer.from(hashApiKey(value), 'hex')
    const b = Buffer.from(String(key.keyHash), 'hex')
    return a.length === b.length && timingSafeEqual(a, b)
  }
  return typeof key.key === 'string' && key.key === value
}

/** 把旧明文 Key 记录迁移成 hash 记录；已迁移或没有 key 的原样返回。 */
export function migrateApiKey(key) {
  if (!key || typeof key !== 'object' || key.keyHash || typeof key.key !== 'string' || !key.key) return key
  const { key: raw, ...rest } = key
  return { ...rest, ...apiKeyMeta(raw) }
}