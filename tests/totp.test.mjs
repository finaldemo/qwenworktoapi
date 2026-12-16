// TOTP / HOTP 的回归测试（node --test）
// 覆盖：RFC 6238 官方 SHA1 向量、base32 往返与容错、verifyTotp 时间窗、
//       otpauthUrl 的 label/参数编码、totpRemainingSeconds 的取值范围
import test from 'node:test'
import assert from 'node:assert/strict'

import {
  base32Encode, base32Decode, generateSecret, hotp, totp, verifyTotp, otpauthUrl, totpRemainingSeconds,
} from '../lib/totp.mjs'

// RFC 6238 附录 B：SHA1 种子是 ASCII "12345678901234567890"（20 字节）
const RFC_SECRET = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ'
const rfcCounter = seconds => Math.floor(seconds / 30)

// RFC 6238 官方测试向量（T 为秒；这里换算成 counter 与毫秒时间戳）
const RFC_VECTORS = [
  [59, '94287082'],
  [1111111109, '07081804'],
  [1111111111, '14050471'],
  [1234567890, '89005924'],
  [2000000000, '69279037'],
  [20000000000, '65353130'],
]

test('base32：RFC 6238 的 ASCII 种子编码与官方 base32 一致', () => {
  assert.equal(base32Encode(Buffer.from('12345678901234567890', 'ascii')), RFC_SECRET)
  assert.equal(base32Decode(RFC_SECRET).toString('ascii'), '12345678901234567890')
})

test('RFC 6238 SHA1 官方测试向量：hotp 与 totp 均得到 8 位验证码', () => {
  for (const [seconds, expected] of RFC_VECTORS) {
    assert.equal(hotp(RFC_SECRET, rfcCounter(seconds), { digits: 8 }), expected, `HOTP time=${seconds}`)
    // time 单位是毫秒；RFC 文档里的 T 是秒，所以要 ×1000
    assert.equal(totp(RFC_SECRET, { time: seconds * 1000, digits: 8 }), expected, `TOTP time=${seconds}`)
  }
})

test('base32：编解码往返（空、全 0、全 0xff、UTF-8 与多种长度）', () => {
  const cases = [
    Buffer.alloc(0),
    Buffer.from([0]),
    Buffer.from([0, 0, 0, 0, 0]),
    Buffer.from([0xff, 0xfe, 0xfd, 0xfc]),
    Buffer.from('Hello, 千问办公!', 'utf8'),
  ]
  for (let length = 1; length <= 20; length++) {
    cases.push(Buffer.from(Array.from({ length }, (_, i) => (i * 37 + 11) & 0xff)))
  }
  for (const bytes of cases) {
    const encoded = base32Encode(bytes)
    assert.match(encoded, /^[A-Z2-7]*$/)
    assert.equal(encoded.includes('='), false, 'encode 不应带填充')
    assert.deepEqual(base32Decode(encoded), bytes)
  }
})

test('base32：解码忽略大小写、空格、连字符与末尾填充', () => {
  const messy = 'gezd gnbv-gy3t qojq gezd gnbv gy3t qojq'
  assert.deepEqual(base32Decode(messy), base32Decode(RFC_SECRET))
  assert.equal(base32Decode(messy).toString('ascii'), '12345678901234567890')
  assert.deepEqual(base32Decode(`${RFC_SECRET}====`), base32Decode(RFC_SECRET))
  // 空输入解码为空 Buffer（不抛错）
  assert.equal(base32Decode('').length, 0)
})

test('base32：非法字符抛错（verifyTotp 内部会吞掉这类异常）', () => {
  // 字母表是 A-Z2-7：数字 0/1/8/9、标点、下划线都不合法
  for (const bad of ['ABC1', 'MZXW6!', 'GEZD_GNBV', 'ABC=DEF']) {
    assert.throws(() => base32Decode(bad), /base32|字符/, bad)
  }
  assert.throws(() => base32Decode(123), TypeError)
})

test('generateSecret：默认 20 字节 base32，可指定长度且两次不同', () => {
  const secret = generateSecret()
  assert.equal(secret.length, 32)
  assert.match(secret, /^[A-Z2-7]{32}$/)
  assert.equal(base32Decode(secret).length, 20)
  assert.equal(base32Decode(generateSecret(10)).length, 10)
  assert.notEqual(generateSecret(), generateSecret())
  assert.throws(() => generateSecret(0), RangeError)
})

test('hotp：补零到 digits 位，secret 支持 base32 与 Buffer，counter 非法抛错', () => {
  const seen = new Set()
  for (let counter = 0; counter < 50; counter++) {
    const code = hotp(RFC_SECRET, counter)
    assert.match(code, /^\d{6}$/)
    seen.add(code)
  }
  assert.ok(seen.size > 45, `50 个 counter 应产生足够多的不同验证码，实际 ${seen.size}`)

  // 8 位向量带前导零，不能被去掉
  assert.equal(hotp(RFC_SECRET, rfcCounter(1111111109), { digits: 8 }), '07081804')
  // Buffer 密钥等价于 base32 解码后的密钥
  assert.equal(hotp(Buffer.from('12345678901234567890', 'ascii'), 1, { digits: 8 }), '94287082')
  assert.throws(() => hotp(RFC_SECRET, -1), TypeError)
})

test('totp：时间步换算与 hotp 一致，支持自定义 step', () => {
  for (const seconds of [0, 29, 30, 31, 59, 1111111111, 2000000000]) {
    assert.equal(totp(RFC_SECRET, { time: seconds * 1000 }), hotp(RFC_SECRET, rfcCounter(seconds)))
  }
  assert.equal(totp(RFC_SECRET, { time: 90_000, step: 60 }), hotp(RFC_SECRET, 1))
})

test('verifyTotp：当前步与前后一步通过，超出窗口/错误 code/空 code 拒绝', () => {
  const now = 1_700_000_000_000
  const codeAt = offset => totp(RFC_SECRET, { time: now + offset * 30_000 })

  assert.equal(verifyTotp(RFC_SECRET, codeAt(0), { time: now }), true)
  assert.equal(verifyTotp(RFC_SECRET, codeAt(-1), { time: now }), true, '上一步应在 window=1 内')
  assert.equal(verifyTotp(RFC_SECRET, codeAt(1), { time: now }), true, '下一步应在 window=1 内')
  assert.equal(verifyTotp(RFC_SECRET, codeAt(2), { time: now }), false, '下下一步超出 window=1')
  assert.equal(verifyTotp(RFC_SECRET, codeAt(-2), { time: now }), false, '上上一步超出 window=1')

  // window=2 时 ±2 步放行，±3 步仍拒绝
  assert.equal(verifyTotp(RFC_SECRET, codeAt(2), { time: now, window: 2 }), true)
  assert.equal(verifyTotp(RFC_SECRET, codeAt(-2), { time: now, window: 2 }), true)
  assert.equal(verifyTotp(RFC_SECRET, codeAt(3), { time: now, window: 2 }), false)
  // window=0 只认当前步
  assert.equal(verifyTotp(RFC_SECRET, codeAt(1), { time: now, window: 0 }), false)

  // 取一个窗口内不可能命中的错误 code（避开 3 个候选）
  const valid = codeAt(0)
  const candidates = new Set([codeAt(-1), codeAt(0), codeAt(1)])
  const wrong = Array.from({ length: 10 }, (_, d) => valid.slice(0, -1) + d).find(code => !candidates.has(code))
  assert.ok(wrong, '应能构造出错误验证码')
  assert.equal(verifyTotp(RFC_SECRET, wrong, { time: now }), false)

  assert.equal(verifyTotp(RFC_SECRET, '', { time: now }), false)
  assert.equal(verifyTotp(RFC_SECRET, '12345', { time: now }), false, '位数不足')
  assert.equal(verifyTotp(RFC_SECRET, '1234567', { time: now }), false, '位数过多')
  assert.equal(verifyTotp(RFC_SECRET, 'abcdef', { time: now }), false, '非数字')
  assert.equal(verifyTotp(RFC_SECRET, ' 123456', { time: now }), false, '带空格不算合法 code')
})

test('verifyTotp：非法 secret / 非法参数一律返回 false，不抛异常', () => {
  const now = 1_700_000_000_000
  const valid = totp(RFC_SECRET, { time: now })

  assert.equal(verifyTotp('', valid, { time: now }), false)
  assert.equal(verifyTotp('not base32 !!', valid, { time: now }), false)
  assert.equal(verifyTotp(null, valid, { time: now }), false)
  assert.equal(verifyTotp(undefined, valid, { time: now }), false)
  assert.equal(verifyTotp(RFC_SECRET, null, { time: now }), false)
  assert.equal(verifyTotp(RFC_SECRET, 123456, { time: now }), false, '仅接受字符串')
  assert.doesNotThrow(() => verifyTotp('!!!', '000000'))
})

test('otpauthUrl：label 与查询参数正确且做了 URL 编码', () => {
  const secret = generateSecret()
  // 默认 issuer=QwenWorkToApi、account=admin
  assert.equal(
    otpauthUrl({ secret }),
    `otpauth://totp/QwenWorkToApi:admin?secret=${secret}&issuer=QwenWorkToApi&algorithm=SHA1&digits=6&period=30`,
  )

  const issuer = 'Qwen Work:ToApi'
  const account = 'admin@example.com?x=1&y=2'
  const url = otpauthUrl({ issuer, account, secret, digits: 8, step: 60 })
  const label = `${encodeURIComponent(issuer)}:${encodeURIComponent(account)}`
  assert.equal(
    url,
    `otpauth://totp/${label}?secret=${secret}&issuer=${encodeURIComponent(issuer)}&algorithm=SHA1&digits=8&period=60`,
  )

  // 再用 WHATWG URL 解析一遍，确认 label 与查询串没被拼坏
  const parsed = new URL(url)
  assert.equal(parsed.protocol, 'otpauth:')
  assert.equal(parsed.hostname, 'totp')
  assert.equal(parsed.pathname, `/${label}`)
  assert.equal(parsed.searchParams.get('secret'), secret)
  assert.equal(parsed.searchParams.get('issuer'), issuer)
  assert.equal(parsed.searchParams.get('algorithm'), 'SHA1')
  assert.equal(parsed.searchParams.get('digits'), '8')
  assert.equal(parsed.searchParams.get('period'), '60')
})

test('totpRemainingSeconds：始终落在 0..step，正好在步边界时返回 step', () => {
  assert.equal(totpRemainingSeconds({ time: 0, step: 30 }), 30)
  assert.equal(totpRemainingSeconds({ time: 30_000, step: 30 }), 30)
  assert.equal(totpRemainingSeconds({ time: 1_000, step: 30 }), 29)
  assert.equal(totpRemainingSeconds({ time: 29_999, step: 30 }), 1)
  assert.equal(totpRemainingSeconds({ time: 60_000, step: 60 }), 60)

  for (const time of [0, 1, 999, 12_345, 1_700_000_123_456]) {
    for (const step of [1, 15, 30, 60]) {
      const remaining = totpRemainingSeconds({ time, step })
      assert.ok(remaining >= 0 && remaining <= step, `time=${time} step=${step} → ${remaining}`)
    }
  }
})