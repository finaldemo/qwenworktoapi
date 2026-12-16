// 面板管理员账号与会话（单账号版）
//
// 存储：
//   data/users.json    { version: 1, users: [{ id, username, role, salt, hash, totpSecret, createdAt, updatedAt }] }
//   data/panel-sessions.json  { sha256(token): { exp, userId } }（兼容旧格式 token → 数字 exp）
//
// 迁移：2.4.x 之前只有单密码（data/panel.json = { salt, hash }）。首次加载时把它的
// salt/hash 直接搬成 admin 用户，老密码继续可用，不需要用户重设。
import { createHash, scryptSync, timingSafeEqual, randomBytes } from 'node:crypto'
import { readJson, writeJsonAtomic } from './store.mjs'
import path from 'node:path'

const N = 16384, R = 8, P = 1, KEYLEN = 32

function derive(password, salt) {
  return scryptSync(String(password), Buffer.from(salt, 'hex'), KEYLEN, { N, r: R, p: P })
}

function hashPassword(password) {
  const salt = randomBytes(16).toString('hex')
  return { salt, hash: derive(password, salt).toString('hex') }
}

/** 会话 token 只以哈希形式落盘：文件泄露 ≠ 管理员会话泄露 */
function hashToken(token) {
  return createHash('sha256').update(String(token)).digest('hex')
}

export class PanelUsers {
  constructor(dataDir, { defaultPassword = 'admin@123', legacyDefaultPassword = '', defaultUsername = 'admin', ttlMs = 7 * 24 * 3600 * 1000, secretBox = null } = {}) {
    this.file = path.join(dataDir, 'users.json')
    this.sessionFile = path.join(dataDir, 'panel-sessions.json')
    this.legacyFile = path.join(dataDir, 'panel.json')
    this.ttlMs = ttlMs
    this.secretBox = secretBox
    this.defaultPassword = String(defaultPassword)
    this.legacyDefaultPassword = String(legacyDefaultPassword || '')
    this.defaultUsername = String(defaultUsername)
    this.users = []
    this.sessions = new Map()
    // requiresPasswordChange 每次调用都要跑 scrypt（~100ms），管理 API 每个请求都会问一次；
    // 用 id+updatedAt 做键缓存结果，改密/改角色时间戳变化后自然失效。
    this.passwordChangeCache = new Map()
    this.load()
    this.loadSessions()
  }

  load() {
    let loaded = null
    try {
      const record = readJson(this.file, null)
      if (Array.isArray(record?.users)) loaded = record.users
    } catch {}
    if (!loaded) loaded = this.migrateLegacy()
    this.users = loaded
      .filter(user => user && user.username && user.salt && user.hash)
      .map(user => ({
        id: String(user.id || randomBytes(8).toString('hex')),
        username: String(user.username),
        salt: String(user.salt),
        hash: String(user.hash),
        totpSecret: typeof user.totpSecret === 'string' && user.totpSecret
          ? (this.secretBox ? this.secretBox.decrypt(user.totpSecret) : user.totpSecret)
          : '',
        createdAt: Number(user.createdAt) || Date.now(),
        updatedAt: Number(user.updatedAt) || Number(user.createdAt) || Date.now(),
      }))
    // 至少留一个用户，否则面板会被锁死
    if (!this.users.length) {
      this.users.push(this.buildUser({ username: this.defaultUsername, password: this.defaultPassword }))
    }
    this.save()
  }

  /** 旧版单密码迁移：把 panel.json 的哈希直接当 admin 用户的哈希 */
  migrateLegacy() {
    try {
      const record = readJson(this.legacyFile, null)
      if (record?.salt && record?.hash) {
        return [{
          id: randomBytes(8).toString('hex'),
          username: this.defaultUsername,
          salt: String(record.salt),
          hash: String(record.hash),
          totpSecret: '',
          createdAt: Number(record.updatedAt) || Date.now(),
          updatedAt: Number(record.updatedAt) || Date.now(),
        }]
      }
    } catch {}
    return [this.buildUser({ username: this.defaultUsername, password: this.defaultPassword })]
  }

  loadSessions() {
    try {
      const data = readJson(this.sessionFile, null)
      if (!data) return
      const now = Date.now()
      const user = this.users[0]
      let migrated = false
      for (const [token, value] of Object.entries(data || {})) {
        if (typeof token !== 'string') continue
        // 旧文件里 key 是明文 token；新格式是 64 位 hex 哈希。旧 key 迁移成哈希。
        const hashed = /^[0-9a-f]{64}$/.test(token) ? token : hashToken(token)
        if (hashed !== token) migrated = true
        // 旧格式：token → 过期时间戳；迁移成唯一账号的会话
        if (Number.isFinite(value)) {
          if (value > now && user) this.sessions.set(hashed, { exp: value, userId: user.id })
          continue
        }
        if (!value || typeof value !== 'object' || !Number.isFinite(value.exp) || value.exp <= now) continue
        const owner = this.users.find(item => item.id === value.userId)
        if (!owner) continue
        this.sessions.set(hashed, { exp: value.exp, userId: owner.id })
      }
      if (migrated) this.saveSessions()
    } catch {}
  }

  save() {
    const users = this.secretBox
      ? this.users.map(user => ({ ...user, totpSecret: user.totpSecret ? this.secretBox.encrypt(user.totpSecret) : '' }))
      : this.users
    return writeJsonAtomic(this.file, { version: 1, users }, {
      mode: 0o600,
      onError: error => console.error('[panel-users] 保存 users.json 失败：' + error.message),
    })
  }

  saveSessions() {
    writeJsonAtomic(this.sessionFile, Object.fromEntries(this.sessions), {
      mode: 0o600,
      onError: error => console.error('[panel-users] 保存 panel-sessions.json 失败：' + error.message),
    })
  }

  buildUser({ username, password }) {
    const { salt, hash } = hashPassword(password)
    const now = Date.now()
    return {
      id: randomBytes(8).toString('hex'),
      username: String(username),
      role: 'admin',
      salt, hash, totpSecret: '',
      createdAt: now, updatedAt: now,
    }
  }

  normalizeUsername(value) {
    return String(value ?? '').trim().toLowerCase()
  }

  findById(id) {
    return this.users.find(user => user.id === id) || null
  }

  findByUsername(username) {
    const name = this.normalizeUsername(username)
    if (!name) return null
    return this.users.find(user => this.normalizeUsername(user.username) === name) || null
  }

  verifyPassword(user, password) {
    if (!user || !password) return false
    try {
      const want = Buffer.from(user.hash, 'hex')
      const got = derive(password, user.salt)
      return want.length === got.length && timingSafeEqual(want, got)
    } catch { return false }
  }

  /** 登录：用户名缺省时回落到默认管理员 */
  authenticate(username, password) {
    const user = this.findByUsername(username || this.defaultUsername)
    if (!user) return null
    return this.verifyPassword(user, password) ? user : null
  }

  issue(user) {
    const token = randomBytes(24).toString('base64url')
    this.sessions.set(hashToken(token), { exp: Date.now() + this.ttlMs, userId: user.id })
    this.saveSessions()
    return token
  }

  /** @returns {{ userId: string, user: object } | null} */
  check(token) {
    if (!token) return null
    const key = hashToken(token)
    const entry = this.sessions.get(key)
    if (!entry) return null
    if (entry.exp < Date.now()) {
      this.sessions.delete(key)
      this.saveSessions()
      return null
    }
    const user = this.findById(entry.userId)
    if (!user) {
      this.sessions.delete(key)
      this.saveSessions()
      return null
    }
    return { userId: user.id, user }
  }

  revoke(token) {
    if (!token) return
    this.sessions.delete(hashToken(token))
    this.saveSessions()
  }

  /** 改密后清掉该账号的所有会话（token 白名单式失效） */
  revokeUser(userId) {
    let changed = false
    for (const [token, entry] of this.sessions) {
      if (entry.userId === userId) { this.sessions.delete(token); changed = true }
    }
    if (changed) this.saveSessions()
  }

  update(id, patch = {}) {
    const user = this.findById(id)
    if (!user) throw new Error('用户不存在')
    if (patch.password !== undefined) {
      if (!patch.password || String(patch.password).length < 6) throw new Error('密码至少 6 位')
      const { salt, hash } = hashPassword(String(patch.password))
      user.salt = salt
      user.hash = hash
      user.updatedAt = Date.now()
      this.save()
      this.revokeUser(user.id)
      return user
    }
    user.updatedAt = Date.now()
    this.save()
    return user
  }

  setTotp(id, secret) {
    const user = this.findById(id)
    if (!user) throw new Error('用户不存在')
    user.totpSecret = String(secret || '')
    user.updatedAt = Date.now()
    this.save()
    return user
  }

  setPassword(id, password) {
    return this.update(id, { password })
  }

  /** 仍在用初始密码（首登强制改密） */
  requiresPasswordChange(user) {
    if (!user) return false
    const key = `${user.id}:${user.updatedAt}:${this.defaultPassword}:${this.legacyDefaultPassword}`
    if (this.passwordChangeCache.has(key)) return this.passwordChangeCache.get(key)
    let result = false
    if (this.defaultPassword && this.verifyPassword(user, this.defaultPassword)) result = true
    // 兼容老版本全宇宙统一的默认密码：升级后仍然要求改密
    else if (this.legacyDefaultPassword && this.verifyPassword(user, this.legacyDefaultPassword)) result = true
    if (this.passwordChangeCache.size > 500) this.passwordChangeCache.clear()
    this.passwordChangeCache.set(key, result)
    return result
  }

  anyDefaultPassword() {
    return this.users.some(user => this.requiresPasswordChange(user))
  }

  sweep() {
    const now = Date.now()
    let changed = false
    for (const [token, entry] of this.sessions) {
      if (entry.exp < now) { this.sessions.delete(token); changed = true }
    }
    if (changed) this.saveSessions()
  }
}
