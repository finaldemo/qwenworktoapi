import test from 'node:test'
import assert from 'node:assert/strict'
import { fail, json, readBody, readRawBody, setAdminSecurityHeaders, text, unauthorized } from '../lib/http.mjs'
import { ProviderError } from '../lib/errors.mjs'

function fakeRes() {
  return {
    status: 0,
    headers: {},
    body: null,
    ended: false,
    writeHead(code, headers = {}) { this.status = code; Object.assign(this.headers, headers) },
    setHeader(name, value) { this.headers[name] = value },
    end(chunk) { this.body = chunk === undefined ? null : Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk); this.ended = true },
  }
}

function reqOf(...chunks) {
  return { async *[Symbol.asyncIterator]() { for (const chunk of chunks) yield Buffer.from(chunk) } }
}

test('json：写状态码、内容类型、长度与 no-store', () => {
  const res = fakeRes()
  json(res, 201, { ok: true }, { 'X-Extra': '1' })
  assert.equal(res.status, 201)
  assert.equal(res.headers['Content-Type'], 'application/json; charset=utf-8')
  assert.equal(res.headers['Cache-Control'], 'no-store')
  assert.equal(res.headers['X-Extra'], '1')
  assert.deepEqual(JSON.parse(res.body.toString()), { ok: true })
})

test('fail / unauthorized：OpenAI 错误形状', () => {
  const res = fakeRes()
  fail(res, 429, '慢一点', 'rate_limit_error', 'rate_limited')
  assert.equal(res.status, 429)
  assert.deepEqual(JSON.parse(res.body.toString()), {
    error: { message: '慢一点', type: 'rate_limit_error', code: 'rate_limited' },
  })
  const auth = fakeRes()
  unauthorized(auth)
  assert.equal(auth.status, 401)
  assert.equal(JSON.parse(auth.body.toString()).error.type, 'authentication_error')
})

test('text：纯文本响应', () => {
  const res = fakeRes()
  text(res, 200, 'hello')
  assert.equal(res.headers['Content-Type'], 'text/plain; charset=utf-8')
  assert.equal(res.body.toString(), 'hello')
})

test('readBody：空体、非法 JSON、超限', async () => {
  assert.deepEqual(await readBody(reqOf()), {})
  assert.deepEqual(await readBody(reqOf('{"a":1}')), { a: 1 })
  await assert.rejects(() => readBody(reqOf('{oops')), error => error instanceof ProviderError && error.status === 400)
  await assert.rejects(
    () => readBody(reqOf('x'.repeat(64)), 32),
    error => error instanceof ProviderError && error.status === 413,
  )
})

test('readRawBody：返回 Buffer 并限制大小', async () => {
  const buffer = await readRawBody(reqOf('abc', 'def'))
  assert.equal(buffer.toString(), 'abcdef')
  await assert.rejects(() => readRawBody(reqOf('x'.repeat(64)), 32), /过大/)
})

test('setAdminSecurityHeaders：禁止内嵌与嗅探', () => {
  const res = fakeRes()
  setAdminSecurityHeaders(res)
  assert.equal(res.headers['X-Content-Type-Options'], 'nosniff')
  assert.equal(res.headers['X-Frame-Options'], 'DENY')
  assert.match(res.headers['Content-Security-Policy'], /frame-ancestors 'none'/)
  assert.equal(res.headers['Cache-Control'], 'no-store')
})