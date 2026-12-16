// 凭据静态加密：AES-256-GCM。
// 密钥优先取环境变量 QW_SECRET_KEY（sha256 派生），否则读取/首次生成 data/.secret.key（0600）。
// 密文格式：enc:v1:<iv base64url>:<tag base64url>:<cipher base64url>；无前缀的值按旧明文兼容。
import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'

const PREFIX = 'enc:v1:'
const KEY_FILE = '.secret.key'

export function createSecretBox({ dataDir = '', envKey = '' } = {}) {
  let key = null
  let source = 'none'
  if (envKey) {
    key = createHash('sha256').update(String(envKey)).digest()
    source = 'env'
  } else if (dataDir) {
    const file = path.join(dataDir, KEY_FILE)
    if (existsSync(file)) {
      const raw = readFileSync(file, 'utf8').trim()
      if (!/^[0-9a-f]{64}$/i.test(raw)) throw new Error(`密钥文件格式无效：${file}`)
      key = Buffer.from(raw, 'hex')
      source = 'file'
    } else {
      mkdirSync(dataDir, { recursive: true })
      key = randomBytes(32)
      writeFileSync(file, key.toString('hex') + '\n', { mode: 0o600 })
      try { chmodSync(file, 0o600) } catch {}
      source = 'generated'
    }
  }
  return {
    source,
    get enabled() { return Boolean(key) },
    isEncrypted(value) { return typeof value === 'string' && value.startsWith(PREFIX) },
    encrypt(value) {
      if (value === undefined || value === null || value === '') return value
      const text = String(value)
      if (!key) return text
      if (text.startsWith(PREFIX)) return text
      const iv = randomBytes(12)
      const cipher = createCipheriv('aes-256-gcm', key, iv)
      const body = Buffer.concat([cipher.update(text, 'utf8'), cipher.final()])
      return `${PREFIX}${iv.toString('base64url')}:${cipher.getAuthTag().toString('base64url')}:${body.toString('base64url')}`
    },
    decrypt(value) {
      if (typeof value !== 'string' || !value.startsWith(PREFIX)) return value
      if (!key) throw new Error('凭据已加密但未配置解密密钥（QW_SECRET_KEY / data/.secret.key）')
      const parts = value.slice(PREFIX.length).split(':')
      if (parts.length !== 3) throw new Error('凭据解密失败：密文格式无效')
      try {
        const [ivPart, tagPart, bodyPart] = parts
        const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(ivPart, 'base64url'))
        decipher.setAuthTag(Buffer.from(tagPart, 'base64url'))
        return Buffer.concat([decipher.update(Buffer.from(bodyPart, 'base64url')), decipher.final()]).toString('utf8')
      } catch {
        throw new Error('凭据解密失败：QW_SECRET_KEY / data/.secret.key 与加密时不一致，或密文已损坏')
      }
    },
  }
}

/** 把任意 JSON 结构里的 enc:v1: 值用旧密钥解开、新密钥重新加密（用于密钥轮换）。 */
export function rewrapEncrypted(value, oldBox, newBox) {
  if (typeof value === 'string') {
    if (!value.startsWith(PREFIX)) return value
    return newBox.encrypt(oldBox.decrypt(value))
  }
  if (Array.isArray(value)) return value.map(item => rewrapEncrypted(item, oldBox, newBox))
  if (value && typeof value === 'object') {
    const out = {}
    for (const [key, item] of Object.entries(value)) out[key] = rewrapEncrypted(item, oldBox, newBox)
    return out
  }
  return value
}
