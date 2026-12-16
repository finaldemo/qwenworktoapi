import test from 'node:test'
import assert from 'node:assert/strict'
import { createChatHandlers } from '../lib/chat-handlers.mjs'
import { ProviderError } from '../lib/errors.mjs'
import { readFileSync } from 'node:fs'

// 只需要 ProviderError 就能构造；其他依赖在 readWithHeartbeat 里用不到
const { readWithHeartbeat } = createChatHandlers({ ProviderError })

function fakeRes() {
  return {
    destroyed: false,
    writableEnded: false,
    pings: 0,
    write(chunk) { this.pings++; this.last = chunk; return true },
  }
}

test('readWithHeartbeat：等待上游时按间隔写 : ping，读到数据后停止', async () => {
  const res = fakeRes()
  const reader = {
    read: () => new Promise(resolve => setTimeout(() => resolve({ value: Buffer.from('data: x\n\n'), done: false }), 90)),
  }
  const result = await readWithHeartbeat(reader, res, 1_000, 20)
  assert.equal(result.value.toString(), 'data: x\n\n')
  assert.ok(res.pings >= 2, `应至少发出 2 个心跳，实际 ${res.pings}`)
  assert.equal(res.last, ': ping\n\n')
  const pingsAfter = res.pings
  await new Promise(resolve => setTimeout(resolve, 50))
  assert.equal(res.pings, pingsAfter, '读取完成后不能再发心跳')
})

test('readWithHeartbeat：空闲超时抛 stream_idle_timeout', async () => {
  const res = fakeRes()
  const reader = { read: () => new Promise(() => {}) }
  await assert.rejects(
    () => readWithHeartbeat(reader, res, 60, 0),
    error => error instanceof ProviderError && error.code === 'stream_idle_timeout' && error.status === 504,
  )
})

test('readWithHeartbeat：pingMs=0 关闭心跳', async () => {
  const res = fakeRes()
  const reader = { read: () => new Promise(resolve => setTimeout(() => resolve({ value: 'x', done: false }), 40)) }
  await readWithHeartbeat(reader, res, 1_000, 0)
  assert.equal(res.pings, 0)
})

// 真实事故回归：server 注入了 SSE_HEARTBEAT_MS，但 chat-handlers 忘了从 ctx 解构，
// 结果每个流式请求都抛 ReferenceError（HTTP 200 + 空 body）。两侧必须同时存在。
test('上下文接线：server 注入与 chat-handlers 解构都不能漏掉 SSE_HEARTBEAT_MS', () => {
  const server = readFileSync(new URL('../server.mjs', import.meta.url), 'utf8')
  const handlers = readFileSync(new URL('../lib/chat-handlers.mjs', import.meta.url), 'utf8')
  assert.match(server, /^\s*SSE_HEARTBEAT_MS,\s*$/m, 'server 的 sharedCtx 必须注入 SSE_HEARTBEAT_MS')
  assert.match(handlers, /^\s*SSE_HEARTBEAT_MS,\s*$/m, 'chat-handlers 必须从 ctx 解构 SSE_HEARTBEAT_MS')
})
