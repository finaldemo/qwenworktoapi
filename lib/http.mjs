// HTTP 响应工具：JSON / 错误体 / 文本 / 请求体读取。
// 从 server.mjs 抽出，路由模块可以按需引用，不必全部走 ctx 注入。
import { ProviderError, redact } from './errors.mjs'

export const json = (res, code, body, headers = null) => {
  const buf = Buffer.from(JSON.stringify(body))
  res.writeHead(code, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': buf.length,
    'Cache-Control': 'no-store',
    ...(headers || {}),
  })
  res.end(buf)
}

/**
 * OpenAI 形状的错误体：{ error: { message, type, code } }。
 * 官方 SDK 读 error.code、429/503 还看 Retry-After，所以 /v1 路由统一走这里。
 */
export const fail = (res, status, message, type = 'invalid_request_error', code = type, headers = null) =>
  json(res, status, { error: { message: redact(message), type, code } }, headers)

export const unauthorized = res => fail(res, 401, 'invalid api key', 'authentication_error', 'invalid_api_key')

export const text = (res, code, body, type = 'text/plain; charset=utf-8') => {
  const buf = Buffer.from(body)
  res.writeHead(code, { 'Content-Type': type, 'Content-Length': buf.length, 'Cache-Control': 'no-store' })
  res.end(buf)
}

// 默认 2MB：管理接口与登录不该吃下几十 MB。聊天/图片编辑等确实需要大体积的路由显式放宽。
export async function readBody(req, limit = 2 * 1024 * 1024) {
  const chunks = []
  let size = 0
  for await (const c of req) {
    size += c.length
    if (size > limit) throw new ProviderError('请求体过大', 413)
    chunks.push(c)
  }
  const raw = Buffer.concat(chunks).toString('utf8')
  if (!raw) return {}
  try { return JSON.parse(raw) } catch { throw new ProviderError('请求体不是有效 JSON', 400) }
}

export async function readRawBody(req, limit = 16 * 1024 * 1024) {
  const chunks = []
  let size = 0
  for await (const c of req) {
    size += c.length
    if (size > limit) throw new ProviderError('请求体过大', 413)
    chunks.push(c)
  }
  return Buffer.concat(chunks)
}

/** 管理面板的安全响应头：不内嵌、不嗅探、不带 Referer。CSP 只限制 frame，避免打断内联脚本。 */
export function setAdminSecurityHeaders(res) {
  res.setHeader('X-Content-Type-Options', 'nosniff')
  res.setHeader('X-Frame-Options', 'DENY')
  res.setHeader('Referrer-Policy', 'no-referrer')
  res.setHeader('Content-Security-Policy', "frame-ancestors 'none'; base-uri 'self'")
  res.setHeader('Cache-Control', 'no-store')
}