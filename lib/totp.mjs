// TOTP / HOTP：面板两步验证用的最小实现（零依赖，只用 node:crypto）
//
// 覆盖 RFC 4226（HOTP）与 RFC 6238（TOTP）：
//   · base32 编解码：RFC 4648，大写、无填充；解码容忍空格、连字符与大小写
//   · hotp：HMAC 动态截断，返回补零字符串；totp：按时间步取 counter
//   · verifyTotp：接受 ±window 个时间步的时钟漂移，比较用 timingSafeEqual
//   · otpauthUrl：生成可被 Google Authenticator / 1Password 识别的 Key URI
//
// 约定：所有 time 参数都是**毫秒**时间戳（与 Date.now() 一致）。
// RFC 6238 文档里用的是秒级时间（如 59），调用时需自行 ×1000。
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto'

const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'
const DEFAULT_STEP = 30
const DEFAULT_DIGITS = 6
const DEFAULT_ALGORITHM = 'sha1'
// verifyTotp 的窗口上限：防止调用方传 Infinity/超大数字时把一次校验拖成死循环
const MAX_WINDOW = 1000

/** 把各种二进制输入统一成 Buffer；字符串是 base32 的入口在 toKey 里。 */
function toBuffer(input) {
  if (Buffer.isBuffer(input)) return input
  if (input instanceof Uint8Array) return Buffer.from(input)
  if (Array.isArray(input)) return Buffer.from(input)
  throw new TypeError('需要 Buffer / Uint8Array')
}

/** 把 secret 统一成 HMAC 密钥；base32 字符串按 RFC 4648 解码。 */
function toKey(secret) {
  const key = typeof secret === 'string' ? base32Decode(secret) : toBuffer(secret)
  if (!key.length) throw new TypeError('secret 不能为空')
  return key
}

/** 时间步：非正数/非法值回落 30 秒。 */
function normalizeStep(step) {
  const value = Number(step)
  return Number.isFinite(value) && value >= 1 ? Math.floor(value) : DEFAULT_STEP
}

/** 位数：RFC 4226 允许 6..10，这里放宽到 1..10（便于单测小位数）。 */
function normalizeDigits(digits) {
  const value = Number(digits)
  if (!Number.isInteger(value) || value < 1 || value > 10) {
    throw new RangeError('digits 必须是 1..10 的整数')
  }
  return value
}

/** 毫秒时间戳；也接受 Date 对象。 */
function toMillis(time) {
  const ms = time instanceof Date ? time.getTime() : Number(time)
  if (!Number.isFinite(ms)) throw new TypeError('time 必须是毫秒时间戳')
  return ms
}

/**
 * RFC 4648 base32 编码：大写字母表、不带 '=' 填充。
 * @param {Buffer|Uint8Array} buffer 任意字节
 * @returns {string} 形如 GEZDGNBVGY3TQOJQ
 */
export function base32Encode(buffer) {
  const bytes = toBuffer(buffer)
  let out = ''
  let bits = 0
  let value = 0
  for (const byte of bytes) {
    // 每次补充 8 位、吐出 5 位，循环结束时 value 里最多残留 4 位
    value = (value << 8) | byte
    bits += 8
    while (bits >= 5) {
      out += ALPHABET[(value >>> (bits - 5)) & 31]
      bits -= 5
    }
  }
  if (bits > 0) out += ALPHABET[(value << (5 - bits)) & 31]
  return out
}

/**
 * RFC 4648 base32 解码：忽略空格、连字符、换行与末尾 '='，大小写不敏感。
 * 遇到字母表以外的字符（如 0/1/8/9 或标点）抛 Error —— 与 encode 的严格输出对称，
 * 让配置写错时能立刻暴露；需要「静默失败」的调用方（verifyTotp）自行 try/catch。
 * @param {string} text base32 文本
 * @returns {Buffer}
 */
export function base32Decode(text) {
  if (typeof text !== 'string') throw new TypeError('base32 需要字符串')
  const clean = text.replace(/[\s-]/g, '').replace(/=+$/, '').toUpperCase()
  if (!clean) return Buffer.alloc(0)
  const out = []
  let bits = 0
  let value = 0
  for (const char of clean) {
    const index = ALPHABET.indexOf(char)
    if (index < 0) throw new Error(`非法的 base32 字符：${char}`)
    value = (value << 5) | index
    bits += 5
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 0xff)
      bits -= 8
    }
  }
  // 末尾不足 8 位的零散位直接丢弃，容忍长度未补齐的输入
  return Buffer.from(out)
}

/**
 * 生成随机密钥，默认 20 字节（160 位，RFC 4226 推荐）。
 * @param {number} bytes 字节数
 * @returns {string} base32 字符串
 */
export function generateSecret(bytes = 20) {
  const count = Number(bytes)
  if (!Number.isInteger(count) || count < 1) throw new RangeError('bytes 必须为正整数')
  return base32Encode(randomBytes(count))
}

/**
 * RFC 4226 HOTP。
 * @param {string|Buffer} secret base32 字符串或原始密钥字节
 * @param {number} counter 计数器（非负整数）
 * @param {{digits?: number, algorithm?: string}} [options]
 * @returns {string} 补零后的数字验证码
 */
export function hotp(secret, counter, { digits = DEFAULT_DIGITS, algorithm = DEFAULT_ALGORITHM } = {}) {
  const key = toKey(secret)
  if (!Number.isSafeInteger(counter) || counter < 0) {
    throw new TypeError('counter 必须为非负整数')
  }
  const codeDigits = normalizeDigits(digits)
  const message = Buffer.alloc(8)
  message.writeBigUInt64BE(BigInt(counter))
  const mac = createHmac(algorithm || DEFAULT_ALGORITHM, key).update(message).digest()
  // 动态截断：取 MAC 最后一字节低 4 位作偏移，读 4 字节并清掉最高位
  const offset = mac[mac.length - 1] & 0x0f
  const binary =
    ((mac[offset] & 0x7f) << 24) |
    (mac[offset + 1] << 16) |
    (mac[offset + 2] << 8) |
    mac[offset + 3]
  return String(binary % 10 ** codeDigits).padStart(codeDigits, '0')
}

/**
 * RFC 6238 TOTP：取「当前时间步」的 HOTP。
 * @param {string|Buffer} secret base32 字符串或原始密钥字节
 * @param {{time?: number|Date, step?: number, digits?: number, algorithm?: string}} [options]
 * @returns {string}
 */
export function totp(secret, { time = Date.now(), step = DEFAULT_STEP, digits = DEFAULT_DIGITS, algorithm = DEFAULT_ALGORITHM } = {}) {
  const counter = Math.floor(toMillis(time) / 1000 / normalizeStep(step))
  return hotp(secret, counter, { digits, algorithm })
}

/**
 * 校验 TOTP，允许 ±window 个时间步的时钟漂移。
 * 任何异常（code 格式不对、secret 非法、参数类型错误）都返回 false，不抛异常。
 * @param {string|Buffer} secret base32 字符串或原始密钥字节
 * @param {string} code 用户输入的验证码（必须恰好 digits 位十进制数字）
 * @param {{time?: number|Date, step?: number, digits?: number, window?: number}} [options]
 * @returns {boolean}
 */
export function verifyTotp(secret, code, { time = Date.now(), step = DEFAULT_STEP, digits = DEFAULT_DIGITS, window = 1 } = {}) {
  try {
    const codeDigits = normalizeDigits(digits)
    // 长度不等时 timingSafeEqual 会抛错，所以先做格式与长度检查
    if (typeof code !== 'string' || code.length !== codeDigits || !/^\d+$/.test(code)) return false
    const key = toKey(secret)
    const stepSeconds = normalizeStep(step)
    const counter = Math.floor(toMillis(time) / 1000 / stepSeconds)
    const rawWindow = Number(window)
    const spread = Number.isInteger(rawWindow) && rawWindow > 0
      ? Math.min(rawWindow, MAX_WINDOW)
      : 0
    const given = Buffer.from(code, 'utf8')
    let matched = false
    // 全部候选都算一遍再汇总，不因命中提前返回，避免从耗时上泄露命中的时间步
    for (let offset = -spread; offset <= spread; offset++) {
      const candidate = counter + offset
      if (candidate < 0) continue
      const expected = Buffer.from(hotp(key, candidate, { digits: codeDigits }), 'utf8')
      if (expected.length === given.length && timingSafeEqual(expected, given)) matched = true
    }
    return matched
  } catch {
    return false
  }
}

/**
 * 生成 otpauth:// 的 Key URI（Google Authenticator 可直接扫码）。
 * label 与所有查询参数都做 URI 编码；label 内 Issuer 与 account 之间的冒号保持字面量。
 * @param {{issuer?: string, account?: string, secret: string|Buffer, digits?: number, step?: number}} options
 * @returns {string}
 */
export function otpauthUrl({ issuer = 'QwenWorkToApi', account = 'admin', secret, digits = DEFAULT_DIGITS, step = DEFAULT_STEP } = {}) {
  const key = toKey(secret)
  const codeDigits = normalizeDigits(digits)
  const period = normalizeStep(step)
  const issuerText = String(issuer)
  const accountText = String(account)
  const label = `${encodeURIComponent(issuerText)}:${encodeURIComponent(accountText)}`
  const query = [
    `secret=${encodeURIComponent(base32Encode(key))}`,
    `issuer=${encodeURIComponent(issuerText)}`,
    'algorithm=SHA1',
    `digits=${codeDigits}`,
    `period=${period}`,
  ].join('&')
  return `otpauth://totp/${label}?${query}`
}

/**
 * 当前时间步还剩多少秒（取值 0..step，正好卡在步边界时返回 step）。
 * @param {{time?: number|Date, step?: number}} [options]
 * @returns {number}
 */
export function totpRemainingSeconds({ time = Date.now(), step = DEFAULT_STEP } = {}) {
  const period = normalizeStep(step)
  const seconds = Math.floor(toMillis(time) / 1000)
  // 负数时间戳也能得到 0..period-1 的余数
  const elapsed = ((seconds % period) + period) % period
  return period - elapsed
}