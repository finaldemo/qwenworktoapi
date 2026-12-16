import test from 'node:test'
import assert from 'node:assert/strict'
import { ProviderError, upstreamError, errorResponse, redact } from '../lib/errors.mjs'

test('积分/限流：429 与额度文案都归到 insufficient_quota', () => {
  assert.equal(upstreamError({ code: 429, message: 'too many requests' }, 429).code, 'insufficient_quota')
  assert.equal(upstreamError({ error: { code: 'insufficient_quota', message: 'quota exceeded' } }).code, 'insufficient_quota')
  assert.equal(upstreamError({ message: '积分已用尽' }, 402).code, 'insufficient_quota')
  const e = upstreamError({ code: 429 }, 429)
  assert.equal(errorResponse(e).headers.get('Retry-After'), '60')
})

test('登录失效：401 / invalid_grant / unauthorized 都映射成 authentication_error', () => {
  assert.equal(upstreamError({ code: 401, message: 'unauthorized' }, 401).code, 'authentication_error')
  assert.equal(upstreamError({ error: 'invalid_grant', error_description: 'refresh token expired' }, 400).code, 'authentication_error')
  const response = errorResponse(upstreamError({ code: 401 }, 401))
  assert.equal(response.status, 401)
  assert.equal(response.headers.get('X-Magpie-Sign-In'), 'expired')
})

test('身份校验失败：上游 403 User identity could not be verified 要变成 401 authentication_error', () => {
  // 这是真实踩过的坑：DSH 会把 403 upstream_error 显示成「API 密钥无效」
  const identity = upstreamError({ code: '403', message: 'User identity could not be verified' }, 403)
  assert.equal(identity.status, 401)
  assert.equal(identity.code, 'authentication_error')
  assert.match(identity.message, /身份校验失败/)

  const notAuthed = upstreamError({ error: 'Unauthorized', detail: 'Authentication required', code: 'authentication_required' }, 401)
  assert.equal(notAuthed.code, 'authentication_error')

  const nested = upstreamError({ body: JSON.stringify({ code: 403, message: 'invalid token' }) }, 403)
  assert.equal(nested.code, 'authentication_error')
})

test('普通 4xx/5xx 保留状态码，不误判成鉴权问题', () => {
  const forbidden = upstreamError({ code: 403, message: 'Model is not available for this user' }, 403)
  assert.equal(forbidden.status, 403)
  assert.equal(forbidden.code, 'upstream_error')

  const notFound = upstreamError({ code: 404, message: 'no such model' }, 404)
  assert.equal(notFound.status, 404)

  const boom = upstreamError({ code: 500, message: 'internal' }, 500)
  assert.equal(boom.status, 500)

  const chat = upstreamError({ choices: [{ message: { content: 'hi' } }] }, 200)
  assert.equal(chat, null)
})

test('redact：隐去 Bearer / JWT / refresh token 并截断', () => {
  const raw = `failed with Bearer abc.def and eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.c2ln refresh ory_rt_12345`
  const cleaned = redact(raw)
  assert.equal(cleaned.includes('eyJhbGciOiJIUzI1NiJ9'), false)
  assert.equal(cleaned.includes('ory_rt_12345'), false)
  assert.match(cleaned, /Bearer \[redacted\]/)
  assert.equal(redact('x'.repeat(900)).length, 500)
})

test('ProviderError 默认值', () => {
  const e = new ProviderError('boom')
  assert.equal(e.status, 502)
  assert.equal(e.code, 'upstream_error')
  assert.equal(e.name, 'ProviderError')
})