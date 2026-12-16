// 聊天编排（lib/chat-handlers.mjs）的假上游测试：不依赖 wasm / 外网，直接注入 ctx。
// 覆盖：流式/非流式转发、换号重试、429 冷却、401 强刷、降级链、Responses / Anthropic、
// 客户端断开取消、并发计数、指定账号校验、上游 JSON 大小上限。
import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { randomUUID } from 'node:crypto'

import { createChatHandlers } from '../lib/chat-handlers.mjs'
import { createInflight } from '../lib/inflight.mjs'
import { createModelCooldowns, pickAccount as pickAccountReal, finalError } from '../lib/cooldown.mjs'
import { isModelUnavailableError, isModelBlocked, recordModelResult } from '../lib/affinity.mjs'
import { noteAccountFailure, noteAccountSuccess } from '../lib/breaker.mjs'
import { createSseForwarder, renameModel } from '../lib/sse.mjs'
import { usageFromText } from '../lib/logutil.mjs'
import { json, fail, readBody } from '../lib/http.mjs'
import { ProviderError, redact, errorResponse, readJsonLimited } from '../lib/errors.mjs'
import { resolveModel, listPublicModels } from '../lib/chatcatalog.mjs'
import { resolveChain } from '../lib/fallback.mjs'
import { anthropicMessages, anthropicToChat, chatToAnthropic, anthropicSseEvents, formatSse } from '../lib/anthropic.mjs'

const KEY = { id: 'k1', name: 'test' }

function reqOf(body) {
  const buf = Buffer.from(typeof body === 'string' ? body : JSON.stringify(body))
  return { async *[Symbol.asyncIterator]() { yield buf } }
}

function fakeRes() {
  const res = new EventEmitter()
  res.statusCode = 200
  res.headersSent = false
  res.headers = {}
  res.chunks = []
  res.writableEnded = false
  res.destroyed = false
  res.writeHead = (status, headers = {}) => {
    res.statusCode = status
    res.headersSent = true
    for (const [name, value] of Object.entries(headers)) res.headers[name.toLowerCase()] = value
  }
  res.setHeader = (name, value) => { res.headers[name.toLowerCase()] = value }
  res.getHeader = name => res.headers[name.toLowerCase()]
  res.write = chunk => { res.chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)); return true }
  res.end = chunk => {
    if (chunk) res.chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
    res.writableEnded = true
    return res
  }
  res.text = () => Buffer.concat(res.chunks).toString('utf8')
  res.jsonBody = () => JSON.parse(res.text())
  return res
}

function sseUpstream(model, { content = 'hello', usage = { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 }, finish = 'stop' } = {}) {
  const chunks = [
    { id: 'chatcmpl-1', created: 1, model, choices: [{ index: 0, delta: { role: 'assistant', content }, finish_reason: null }] },
    { id: 'chatcmpl-1', created: 1, model, choices: [{ index: 0, delta: { content: '' }, finish_reason: finish }] },
    { id: 'chatcmpl-1', created: 1, model, choices: [], usage },
  ]
  return chunks.map(chunk => `data: ${JSON.stringify(chunk)}\n\n`).join('') + 'data: [DONE]\n\n'
}

function jsonUpstream(model, content, usage = { prompt_tokens: 1, completion_tokens: 2, total_tokens: 3 }) {
  return new Response(JSON.stringify({
    id: 'chatcmpl-json', created: 1, model,
    choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }],
    usage,
  }), { status: 200, headers: { 'content-type': 'application/json' } })
}

const fallbackEligible = error => !!error && error.code !== 'no_account' &&
  ([408, 429, 500, 502, 503, 504].includes(Number(error.status)) || ['stream_idle_timeout', 'upstream_timeout'].includes(error.code))

async function writeChunk(res, buf) {
  if (res.destroyed || res.writableEnded) return false
  if (res.write(buf)) return true
  await new Promise(resolve => setTimeout(resolve, 5))
  return !res.destroyed && !res.writableEnded
}

const retryAfterHeaders = error => {
  const seconds = Math.round(Number(error?.retryAfterSec) || 0)
  return seconds > 0 ? { 'Retry-After': String(Math.max(1, seconds)) } : null
}

function account(id, extra = {}) {
  return {
    id, access: `tok-${id}`, uid: `uid-${id}`, email: `${id}@x`, machineId: `m-${id}`,
    status: 'ok', quota: { remaining: 100 }, lastRefresh: Date.now(), ...extra,
  }
}

function makeHarness({ accounts = [account('a1')], chatResponse, fallbacks = {}, breakerThreshold = 5 } = {}) {
  const state = { accounts, keys: [KEY], modelMatrix: {} }
  const logs = []
  const refreshes = []
  const cooldowns = createModelCooldowns({ defaultMs: 60_000 })
  const inflight = createInflight({ limit: 4 })
  const fallbackMap = fallbacks
  const accountsForModel = model => model
    ? state.accounts.filter(a => !isModelBlocked(state.modelMatrix, a.id, model))
    : state.accounts
  const ctx = {
    ProviderError, redact, randomUUID,
    HOP_BY_HOP: new Set(['connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization', 'te', 'trailer', 'transfer-encoding', 'upgrade']),
    MAX_EVENT_BYTES: 8 * 1024 * 1024,
    MAX_RETRIES: 2,
    MODEL_COOLDOWN_MS: 60_000,
    STREAM_IDLE: 60_000,
    SSE_HEARTBEAT_MS: 0,
    state,
    pickAccount: (exclude, model) => pickAccountReal(accountsForModel(model), {
      exclude, model, cooldowns, busy: id => inflight.busy(id),
    }),
    acquireAccount: async ({ exclude = new Set(), model = '', signal } = {}) => {
      if (signal?.aborted) throw new ProviderError('客户端已断开连接', 499, 'client_closed')
      return pickAccountReal(accountsForModel(model), { exclude, model, cooldowns, busy: id => inflight.busy(id), requireFree: true })
    },
    isModelBlockedFor: (id, model) => isModelBlocked(state.modelMatrix, id, model),
    accountSuccess: acc => noteAccountSuccess(acc),
    accountFailure: (acc, error) => {
      const result = noteAccountFailure(acc, { threshold: breakerThreshold, error })
      if (result.opened) logs.push({ type: 'account_breaker', account: acc.id, failures: result.streak })
      return result
    },
    noteModelSuccess: (acc, upstream) => {
      if (state.modelMatrix?.[acc.id]?.[upstream]) recordModelResult(state.modelMatrix, acc.id, upstream, { ok: true })
    },
    noteModelFailure: (acc, upstream, error) => {
      if (!isModelUnavailableError(error)) return false
      recordModelResult(state.modelMatrix, acc.id, upstream, { ok: false, status: error.status, error: error.message })
      logs.push({ type: 'model_blocked', account: acc.id, upstream })
      return true
    },
    inflight,
    modelCooldowns: cooldowns,
    scheduleAccountRefresh: () => {},
    refreshAccount: async (acc, opts) => { refreshes.push({ id: acc.id, opts }) },
    sleep: async () => {},
    counters: { incRetry() {}, incFallback() {} },
    log: entry => logs.push(entry),
    finalError,
    noteChatFailure: () => {},
    fallbackEligible,
    runtimeInfo: () => ({ ok: true, wasmPath: 'x.wasm', version: '2.6.2', releaseVersion: '2.6.2-x' }),
    chatResponse,
    upstreamWithTimeout: async (body, acc, rt, signal) => chatResponse(body, acc, rt, { signal }),
    prepareQwenworkInfer: async () => ({ url: '', headers: {}, body: '' }),
    createSseForwarder, renameModel, writeChunk, usageFromText,
    shortAccountId: acc => `acct-${acc.id}`,
    json, fail, readBody, errorResponse, retryAfterHeaders,
    resolveModel, listPublicModels: () => listPublicModels(),
    modelChainFor: requested => resolveChain(requested, fallbackMap),
    anthropicMessages, anthropicToChat, chatToAnthropic, anthropicSseEvents, formatSse,
  }
  return { ctx, handlers: createChatHandlers(ctx), state, logs, refreshes, cooldowns, inflight }
}

test('chat 流式：429 换号后成功，模型改名、usage 记账、冷却与在飞计数收尾正确', async () => {
  const seen = []
  const harness = makeHarness({
    accounts: [account('a1', { quota: { remaining: 200 } }), account('a2', { quota: { remaining: 100 } })],
    chatResponse: async (body, acc) => {
      seen.push({ acc: acc.id, model: body.model, stream: body.stream })
      if (acc.id === 'a1') throw new ProviderError('rate limited', 429, 'insufficient_quota')
      assert.deepEqual(harness.inflight.snapshot(), { [acc.id]: 1 })
      // 模拟同模型上残留的旧冷却：成功返回后应被清掉
      harness.cooldowns.note(acc.id, body.model, 60_000)
      return new Response(sseUpstream(body.model, { content: '你好' }), { status: 200, headers: { 'content-type': 'text/event-stream' } })
    },
  })
  const res = fakeRes()
  await harness.handlers.handleChat(reqOf({
    model: 'qwenwork-advanced', stream: true, messages: [{ role: 'user', content: 'hi' }],
  }), res, KEY)

  assert.equal(res.statusCode, 200)
  assert.equal(res.headers['x-gateway-attempts'], '2')
  assert.match(res.text(), /"model":"qwenwork-advanced"/, '上游模型名应改回对外别名')
  assert.match(res.text(), /你好/)
  assert.deepEqual(seen, [
    { acc: 'a1', model: 'pro', stream: true },
    { acc: 'a2', model: 'pro', stream: true },
  ])
  assert.equal(harness.cooldowns.isCooling('a1', 'pro'), true, '429 的账号应进入冷却')
  assert.equal(harness.cooldowns.isCooling('a2', 'pro'), false, '成功账号的残留冷却应被清掉')
  assert.deepEqual(harness.inflight.snapshot(), {}, '请求结束后在飞计数必须归零')
  assert.ok(harness.logs.some(entry => entry.type === 'model_cooldown'))
  assert.ok(harness.logs.some(entry => entry.type === 'retry'))
  assert.ok(harness.logs.some(entry => entry.type === 'chat' && entry.tokens === 5 && entry.ttft >= 0))
})

test('chat 非流式：JSON 原样转发并改名，usage 从响应里提取', async () => {
  const harness = makeHarness({
    chatResponse: async body => jsonUpstream(body.model, 'pong'),
  })
  const res = fakeRes()
  await harness.handlers.handleChat(reqOf({
    model: 'qwenwork-advanced', messages: [{ role: 'user', content: 'hi' }],
  }), res, KEY)
  assert.equal(res.statusCode, 200)
  const payload = res.jsonBody()
  assert.equal(payload.model, 'qwenwork-advanced')
  assert.equal(payload.choices[0].message.content, 'pong')
  assert.ok(harness.logs.some(entry => entry.type === 'chat' && entry.stream === false && entry.tokens === 3))
})

test('chat 429：全部账号都冷却时返回 429 + Retry-After，并说明恢复时间', async () => {
  const harness = makeHarness({
    accounts: [account('a1'), account('a2')],
    chatResponse: async () => { throw new ProviderError('rate limited', 429, 'insufficient_quota') },
  })
  const res = fakeRes()
  await harness.handlers.handleChat(reqOf({
    model: 'flash', stream: true, messages: [{ role: 'user', content: 'hi' }],
  }), res, KEY)
  assert.equal(res.statusCode, 429)
  const body = res.jsonBody()
  assert.match(body.error.message, /正在限流冷却/)
  assert.ok(Number(res.headers['retry-after']) >= 1)
  assert.equal(harness.cooldowns.size(), 2)
  assert.deepEqual(harness.inflight.snapshot(), {})
})

test('chat 401：强制刷新账号后重试成功', async () => {
  let calls = 0
  const harness = makeHarness({
    chatResponse: async body => {
      calls++
      if (calls === 1) throw new ProviderError('unauthorized', 401, 'authentication_error')
      return new Response(sseUpstream(body.model), { status: 200, headers: { 'content-type': 'text/event-stream' } })
    },
  })
  const res = fakeRes()
  await harness.handlers.handleChat(reqOf({
    model: 'flash', stream: true, messages: [{ role: 'user', content: 'hi' }],
  }), res, KEY)
  assert.equal(res.statusCode, 200)
  assert.equal(calls, 2)
  assert.deepEqual(harness.refreshes, [{ id: 'a1', opts: { force: true } }])
  assert.ok(harness.logs.some(entry => entry.type === 'retry' && entry.attempt === 1))
})

test('降级链：主模型 5xx 自动切到备选模型并带 X-Gateway-Fallback', async () => {
  const calls = []
  const harness = makeHarness({
    fallbacks: { 'qwen4-max': ['flash'] },
    chatResponse: async body => {
      calls.push(body.model)
      if (body.model === 'qwen4-max') throw new ProviderError('upstream boom', 502, 'upstream_error')
      return new Response(sseUpstream(body.model, { content: 'fallback ok' }), { status: 200, headers: { 'content-type': 'text/event-stream' } })
    },
  })
  const res = fakeRes()
  await harness.handlers.handleChat(reqOf({
    model: 'qwen4-max', stream: true, messages: [{ role: 'user', content: 'hi' }],
  }), res, KEY)
  assert.equal(res.statusCode, 200)
  assert.equal(res.headers['x-gateway-fallback'], 'qwen4-max')
  assert.match(res.text(), /"model":"flash"/)
  // 主模型按 MAX_RETRIES 重试 3 次，再切到备选模型
  assert.deepEqual(calls, ['qwen4-max', 'qwen4-max', 'qwen4-max', 'flash'])
  assert.ok(harness.logs.some(entry => entry.type === 'chat_fallback' && entry.fallback === 'flash'))
})

test('指定账号：不存在/额度耗尽/claimOnly/冷却中一律 400，不再静默换号', async () => {
  const never = async () => { throw new Error('不应调用上游') }
  const harness = makeHarness({
    accounts: [
      account('a1'),
      account('a2', { status: 'quota_exhausted' }),
      account('a3', { claimOnly: true }),
      account('a4'),
      account('a5', { access: '' }),
    ],
    chatResponse: never,
  })
  harness.cooldowns.note('a4', 'flash')
  for (const accountId of ['nope', 'a2', 'a3', 'a4', 'a5']) {
    const res = fakeRes()
    await harness.handlers.handleChat(reqOf({
      model: 'flash', stream: true, accountId, messages: [{ role: 'user', content: 'hi' }],
    }), res, KEY)
    assert.equal(res.statusCode, 400, `accountId=${accountId} 应被拒绝`)
    assert.equal(res.jsonBody().error.code, 'invalid_request_error')
  }
  const ok = fakeRes()
  await harness.handlers.handleChat(reqOf({
    model: 'flash', stream: true, accountId: 'a1', messages: [{ role: 'user', content: 'hi' }],
  }), ok, KEY)
  // 合法账号会真发上游（这里上游抛错），因此不是 400
  assert.notEqual(ok.statusCode, 400)
})

test('chat 流式：中途断流时已收到的 usage 仍要记账并记 chat_error', async () => {
  const harness = makeHarness({
    chatResponse: async body => {
      const frames = [
        `data: ${JSON.stringify({ id: 'c1', created: 1, model: body.model, choices: [{ index: 0, delta: { content: 'part' }, finish_reason: null }] })}\n\n`,
        `data: ${JSON.stringify({ id: 'c1', created: 1, choices: [], usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 } })}\n\n`,
      ]
      const encoder = new TextEncoder()
      let step = 0
      const stream = new ReadableStream({
        pull(controller) {
          if (step < frames.length) controller.enqueue(encoder.encode(frames[step++]))
          else controller.error(new Error('connection reset'))
        },
      })
      return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } })
    },
  })
  const res = fakeRes()
  await harness.handlers.handleChat(reqOf({ model: 'flash', stream: true, messages: [{ role: 'user', content: 'hi' }] }), res, KEY)
  assert.ok(harness.logs.some(entry => entry.type === 'chat_error'))
  assert.equal(harness.logs.some(entry => entry.type === 'chat'), false, '断流不应记成功日志')
})

test('客户端断开：中断上游请求，不重试、不继续降级', async () => {
  let calls = 0
  let abortedAt = 0
  const harness = makeHarness({
    chatResponse: (body, acc, rt, opts) => new Promise((_, reject) => {
      calls++
      opts.signal.addEventListener('abort', () => {
        abortedAt = Date.now()
        reject(new ProviderError('客户端已断开连接', 499, 'client_closed'))
      }, { once: true })
    }),
  })
  const res = fakeRes()
  const pending = harness.handlers.handleChat(reqOf({
    model: 'flash', stream: true, messages: [{ role: 'user', content: 'hi' }],
  }), res, KEY)
  await new Promise(resolve => setTimeout(resolve, 10))
  res.emit('close')
  await pending
  assert.equal(calls, 1, '客户端断开后不能再换号重试')
  assert.ok(abortedAt > 0, '应向上游传播 abort')
  assert.ok(harness.logs.some(entry => entry.type === 'chat_error' && entry.code === 'client_closed'))
  assert.deepEqual(harness.inflight.snapshot(), {})
})

test('Responses：非流式与真流式都走统一编排，流式逐帧产出事件，token 记账', async () => {
  const upstreamRequests = []
  const harness = makeHarness({
    chatResponse: async body => {
      upstreamRequests.push(body)
      if (body.stream) {
        return new Response(sseUpstream(body.model, { content: 'responses-ok' }), { status: 200, headers: { 'content-type': 'text/event-stream' } })
      }
      return jsonUpstream(body.model, 'responses-ok')
    },
  })
  const plain = fakeRes()
  await harness.handlers.handleResponses(reqOf({ model: 'flash', input: 'hi' }), plain, KEY)
  assert.equal(plain.statusCode, 200)
  assert.equal(plain.jsonBody().output_text, 'responses-ok')
  assert.equal(plain.jsonBody().model, 'flash')

  const streamed = fakeRes()
  await harness.handlers.handleResponses(reqOf({ model: 'flash', input: 'hi', stream: true }), streamed, KEY)
  assert.equal(streamed.statusCode, 200)
  const text = streamed.text()
  assert.match(text, /event: response\.created/)
  assert.match(text, /event: response\.output_text\.delta[\s\S]*"delta":"responses-ok"/)
  assert.match(text, /event: response\.output_text\.done/)
  assert.match(text, /event: response\.completed[\s\S]*"output_text":"responses-ok"/)
  assert.equal(streamed.writableEnded, true)
  assert.equal(upstreamRequests[0].stream, false, '非流式请求不应向上游要流')
  assert.equal(upstreamRequests[1].stream, true, '流式请求必须向上游要流')
})

test('Responses 真流式：文本与工具调用增量逐帧转发，completed 汇总完整输出', async () => {
  const upstreamRequests = []
  const harness = makeHarness({
    chatResponse: async body => {
      upstreamRequests.push(body)
      assert.equal(body.stream, true)
      const chunks = [
        { id: 'c1', created: 1, choices: [{ index: 0, delta: { role: 'assistant', content: 'he' }, finish_reason: null }] },
        { id: 'c1', created: 1, choices: [{ index: 0, delta: { content: 'llo' }, finish_reason: null }] },
        { id: 'c1', created: 1, choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'call_1', type: 'function', function: { name: 'get_weather', arguments: '{"ci' } }] }, finish_reason: null }] },
        { id: 'c1', created: 1, choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: 'ty":"bj"}' } }] }, finish_reason: null }] },
        { id: 'c1', created: 1, choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] },
        { id: 'c1', created: 1, choices: [], usage: { prompt_tokens: 7, completion_tokens: 4, total_tokens: 11 } },
      ]
      return new Response(chunks.map(c => `data: ${JSON.stringify(c)}\n\n`).join('') + 'data: [DONE]\n\n', {
        status: 200, headers: { 'content-type': 'text/event-stream' },
      })
    },
  })
  const res = fakeRes()
  await harness.handlers.handleResponses(reqOf({
    model: 'flash', input: 'hi', stream: true,
    tools: [{ type: 'function', name: 'get_weather', parameters: { type: 'object', properties: {} } }],
  }), res, KEY)
  assert.equal(res.statusCode, 200)
  const text = res.text()
  const frames = [...text.matchAll(/event: (\S+)\ndata: (.*)\n\n/g)].map(m => ({ event: m[1], data: JSON.parse(m[2]) }))
  assert.deepEqual(frames.slice(0, 2).map(f => f.event), ['response.created', 'response.in_progress'])
  assert.deepEqual(frames.filter(f => f.event === 'response.output_text.delta').map(f => f.data.delta), ['he', 'llo'], '文本增量分两帧下发')
  assert.deepEqual(frames.filter(f => f.event === 'response.function_call_arguments.delta').map(f => f.data.delta), ['{"ci', 'ty":"bj"}'])
  assert.equal(frames.filter(f => f.event === 'response.output_text.delta').length, 2)
  assert.equal(frames.at(-1).event, 'response.completed')
  const completed = frames.at(-1).data
  assert.equal(completed.response.status, 'completed')
  assert.equal(completed.response.output_text, 'hello')
  assert.equal(completed.response.output.length, 2)
  assert.equal(completed.response.output[0].type, 'message')
  assert.equal(completed.response.output[1].type, 'function_call')
  assert.equal(completed.response.output[1].name, 'get_weather')
  assert.equal(completed.response.output[1].arguments, '{"city":"bj"}')
  assert.equal(completed.response.output[1].call_id, 'call_1')
  assert.equal(completed.response.usage.total_tokens, 11)
  assert.equal(upstreamRequests[0].tools[0].function.name, 'get_weather')
  assert.ok(harness.logs.some(entry => entry.type === 'chat' && entry.api === 'responses' && entry.tokens === 11 && entry.stream === true))
})

test('Responses 真流式：中途上游报错发 response.failed 并记 chat_error，不重试；已收到的 usage 仍记账', async () => {
  let calls = 0
  const harness = makeHarness({
    chatResponse: async () => {
      calls++
      const ok = { id: 'c1', created: 1, choices: [{ index: 0, delta: { content: 'partial' }, finish_reason: null }] }
      const usage = { id: 'c1', created: 1, choices: [], usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 } }
      const err = { error: { message: 'stream boom', code: 'upstream_error' } }
      return new Response(`data: ${JSON.stringify(ok)}\n\ndata: ${JSON.stringify(usage)}\n\ndata: ${JSON.stringify(err)}\n\n`, {
        status: 200, headers: { 'content-type': 'text/event-stream' },
      })
    },
  })
  const res = fakeRes()
  await harness.handlers.handleResponses(reqOf({ model: 'flash', input: 'hi', stream: true }), res, KEY)
  assert.equal(calls, 1, '已经写出内容后不能重试')
  const text = res.text()
  assert.match(text, /event: response\.failed/)
  assert.match(text, /"status":"failed"/)
  assert.match(text, /stream boom/)
  assert.ok(harness.logs.some(entry => entry.type === 'chat_error'))
})

test('Responses 429：写进冷却表并可换号，失败时错误体与 Retry-After 完整', async () => {
  const harness = makeHarness({
    accounts: [account('a1', { quota: { remaining: 200 } }), account('a2', { quota: { remaining: 100 } })],
    chatResponse: async (body, acc) => {
      if (acc.id === 'a1') throw new ProviderError('limit', 429, 'insufficient_quota')
      return jsonUpstream(body.model, 'ok')
    },
  })
  const res = fakeRes()
  await harness.handlers.handleResponses(reqOf({ model: 'flash', input: 'hi' }), res, KEY)
  assert.equal(res.statusCode, 200)
  assert.equal(harness.cooldowns.isCooling('a1', 'flash'), true)

  const failing = makeHarness({
    accounts: [account('a1')],
    chatResponse: async () => { throw new ProviderError('rate limited', 429, 'insufficient_quota') },
  })
  const bad = fakeRes()
  await failing.handlers.handleResponses(reqOf({ model: 'flash', input: 'hi' }), bad, KEY)
  assert.equal(bad.statusCode, 429)
  assert.ok(Number(bad.headers['retry-after']) >= 1)
})

test('Anthropic /v1/messages：非流式与真流式，429 入冷却并按协议返回错误', async () => {
  const upstreamRequests = []
  const usage = { prompt_tokens: 4, completion_tokens: 6, total_tokens: 10 }
  const harness = makeHarness({
    chatResponse: async body => {
      upstreamRequests.push(body)
      if (body.stream) {
        return new Response(sseUpstream(body.model, { content: 'anthropic-ok', usage }), { status: 200, headers: { 'content-type': 'text/event-stream' } })
      }
      return jsonUpstream(body.model, 'anthropic-ok', usage)
    },
  })
  const plain = fakeRes()
  await harness.handlers.handleMessages(reqOf({
    model: 'flash', max_tokens: 64, messages: [{ role: 'user', content: 'hi' }],
  }), plain, KEY)
  assert.equal(plain.statusCode, 200)
  assert.equal(plain.jsonBody().type, 'message')
  assert.equal(plain.jsonBody().content[0].text, 'anthropic-ok')
  assert.equal(plain.jsonBody().usage.output_tokens, 6)

  const streamed = fakeRes()
  await harness.handlers.handleMessages(reqOf({
    model: 'flash', max_tokens: 64, stream: true, messages: [{ role: 'user', content: 'hi' }],
  }), streamed, KEY)
  assert.equal(streamed.statusCode, 200)
  const text = streamed.text()
  assert.match(text, /event: message_start/)
  assert.match(text, /event: content_block_delta[\s\S]*"type":"text_delta","text":"anthropic-ok"/)
  assert.match(text, /event: message_delta/)
  assert.match(text, /event: message_stop/)
  assert.equal(streamed.writableEnded, true)
  assert.equal(upstreamRequests[0].stream, false, '非流式请求不应向上游要流')
  assert.equal(upstreamRequests[1].stream, true, '流式请求必须向上游要流')

  const failing = makeHarness({
    chatResponse: async () => { throw new ProviderError('rate limited', 429, 'insufficient_quota') },
  })
  const bad = fakeRes()
  await failing.handlers.handleMessages(reqOf({
    model: 'flash', max_tokens: 64, messages: [{ role: 'user', content: 'hi' }],
  }), bad, KEY)
  assert.equal(bad.statusCode, 429)
  assert.equal(bad.jsonBody().type, 'error')
  assert.equal(failing.cooldowns.isCooling('a1', 'flash'), true)
})

test('Anthropic 真流式：文本与 tool_use 增量、block_stop 次序、stop_reason 与 usage', async () => {
  const upstreamRequests = []
  const harness = makeHarness({
    chatResponse: async body => {
      upstreamRequests.push(body)
      assert.equal(body.stream, true)
      const chunks = [
        { id: 'c1', created: 1, choices: [{ index: 0, delta: { role: 'assistant', content: 'a' }, finish_reason: null }] },
        { id: 'c1', created: 1, choices: [{ index: 0, delta: { content: 'b' }, finish_reason: null }] },
        { id: 'c1', created: 1, choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'call_1', type: 'function', function: { name: 'get_weather', arguments: '{"c"' } }] }, finish_reason: null }] },
        { id: 'c1', created: 1, choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: '":"x"}' } }] }, finish_reason: null }] },
        { id: 'c1', created: 1, choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] },
        { id: 'c1', created: 1, choices: [], usage: { prompt_tokens: 7, completion_tokens: 4, total_tokens: 11 } },
      ]
      return new Response(chunks.map(c => `data: ${JSON.stringify(c)}\n\n`).join('') + 'data: [DONE]\n\n', {
        status: 200, headers: { 'content-type': 'text/event-stream' },
      })
    },
  })
  const res = fakeRes()
  await harness.handlers.handleMessages(reqOf({
    model: 'flash', max_tokens: 64, stream: true,
    tools: [{ name: 'get_weather', input_schema: { type: 'object', properties: {} } }],
    messages: [{ role: 'user', content: 'hi' }],
  }), res, KEY)
  assert.equal(res.statusCode, 200)
  const text = res.text()
  const events = [...text.matchAll(/event: (\S+)\n/g)].map(m => m[1])
  assert.equal(events[0], 'message_start')
  assert.equal(events.at(-1), 'message_stop')
  assert.equal(events.filter(e => e === 'content_block_delta').length, 4, '两段文本 + 两段工具参数增量')
  // 逐帧解析 data，核对 block 结构与次序
  const frames = [...text.matchAll(/event: (\S+)\ndata: (.*)\n\n/g)].map(m => ({ event: m[1], data: JSON.parse(m[2]) }))
  const start = frames.find(f => f.event === 'message_start')
  assert.equal(start.data.message.model, 'flash')
  assert.ok(start.data.message.usage.input_tokens > 0)
  const textStarts = frames.filter(f => f.event === 'content_block_start' && f.data.content_block.type === 'text')
  assert.equal(textStarts.length, 1)
  assert.equal(textStarts[0].data.index, 0)
  const textDeltas = frames.filter(f => f.event === 'content_block_delta' && f.data.delta.type === 'text_delta')
  assert.deepEqual(textDeltas.map(f => f.data.delta.text), ['a', 'b'])
  const toolStart = frames.find(f => f.event === 'content_block_start' && f.data.content_block.type === 'tool_use')
  assert.equal(toolStart.data.content_block.name, 'get_weather')
  assert.equal(toolStart.data.content_block.id, 'call_1')
  assert.equal(toolStart.data.index, 1)
  const toolDeltas = frames.filter(f => f.event === 'content_block_delta' && f.data.delta.type === 'input_json_delta')
  assert.deepEqual(toolDeltas.map(f => f.data.delta.partial_json), ['{"c"', '":"x"}'])
  const stops = frames.filter(f => f.event === 'content_block_stop').map(f => f.data.index)
  assert.deepEqual(stops, [0, 1])
  const delta = frames.find(f => f.event === 'message_delta')
  assert.equal(delta.data.delta.stop_reason, 'tool_use')
  assert.equal(delta.data.usage.output_tokens, 4)
  assert.equal(delta.data.usage.input_tokens, 7)
  assert.equal(upstreamRequests[0].tools[0].function.name, 'get_weather')
  assert.ok(harness.logs.some(entry => entry.type === 'chat' && entry.api === 'anthropic' && entry.tokens === 11 && entry.stream === true))
})

test('Anthropic 真流式：reasoning_content 产出 thinking 块并带空签名', async () => {
  const harness = makeHarness({
    chatResponse: async () => {
      const chunks = [
        { id: 'c1', created: 1, choices: [{ index: 0, delta: { role: 'assistant', reasoning_content: '想' }, finish_reason: null }] },
        { id: 'c1', created: 1, choices: [{ index: 0, delta: { reasoning_content: '一下' }, finish_reason: null }] },
        { id: 'c1', created: 1, choices: [{ index: 0, delta: { content: '答案' }, finish_reason: null }] },
        { id: 'c1', created: 1, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] },
        { id: 'c1', created: 1, choices: [], usage: { prompt_tokens: 2, completion_tokens: 3, total_tokens: 5 } },
      ]
      return new Response(chunks.map(c => `data: ${JSON.stringify(c)}\n\n`).join('') + 'data: [DONE]\n\n', {
        status: 200, headers: { 'content-type': 'text/event-stream' },
      })
    },
  })
  const res = fakeRes()
  await harness.handlers.handleMessages(reqOf({
    model: 'flash', max_tokens: 64, stream: true, messages: [{ role: 'user', content: 'hi' }],
  }), res, KEY)
  assert.equal(res.statusCode, 200)
  const frames = [...res.text().matchAll(/event: (\S+)\ndata: (.*)\n\n/g)].map(m => ({ event: m[1], data: JSON.parse(m[2]) }))
  const thinkingStart = frames.find(f => f.event === 'content_block_start' && f.data.content_block.type === 'thinking')
  assert.equal(thinkingStart.data.index, 0)
  const thinkingDeltas = frames.filter(f => f.event === 'content_block_delta' && f.data.delta.type === 'thinking_delta')
  assert.deepEqual(thinkingDeltas.map(f => f.data.delta.thinking), ['想', '一下'])
  const signature = frames.find(f => f.event === 'content_block_delta' && f.data.delta.type === 'signature_delta')
  assert.equal(signature.data.index, 0)
  assert.equal(signature.data.delta.signature, '')
  const textStart = frames.find(f => f.event === 'content_block_start' && f.data.content_block.type === 'text')
  assert.equal(textStart.data.index, 1)
  const stops = frames.filter(f => f.event === 'content_block_stop').map(f => f.data.index)
  assert.deepEqual(stops, [0, 1])
})

test('Anthropic 真流式：中途上游报错发 error 事件并记 chat_error，不重试；已收到的 usage 仍记账', async () => {
  let calls = 0
  const harness = makeHarness({
    chatResponse: async () => {
      calls++
      const ok = { id: 'c1', created: 1, choices: [{ index: 0, delta: { content: 'partial' }, finish_reason: null }] }
      const usage = { id: 'c1', created: 1, choices: [], usage: { prompt_tokens: 4, completion_tokens: 5, total_tokens: 9 } }
      const err = { error: { message: 'stream boom', code: 'upstream_error' } }
      return new Response(`data: ${JSON.stringify(ok)}\n\ndata: ${JSON.stringify(usage)}\n\ndata: ${JSON.stringify(err)}\n\n`, {
        status: 200, headers: { 'content-type': 'text/event-stream' },
      })
    },
  })
  const res = fakeRes()
  await harness.handlers.handleMessages(reqOf({
    model: 'flash', max_tokens: 64, stream: true, messages: [{ role: 'user', content: 'hi' }],
  }), res, KEY)
  assert.equal(calls, 1, '已经写出内容后不能重试')
  const text = res.text()
  assert.match(text, /event: error[\s\S]*"type":"api_error"[\s\S]*stream boom/)
  assert.ok(harness.logs.some(entry => entry.type === 'chat_error'))
})

test('Anthropic 客户端断开：中止上游且不重试', async () => {
  let calls = 0
  const harness = makeHarness({
    chatResponse: (body, acc, rt, opts) => new Promise((_, reject) => {
      calls++
      opts.signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
    }),
  })
  const res = fakeRes()
  const pending = harness.handlers.handleMessages(reqOf({
    model: 'flash', max_tokens: 64, messages: [{ role: 'user', content: 'hi' }],
  }), res, KEY)
  await new Promise(resolve => setTimeout(resolve, 10))
  res.emit('close')
  await pending
  assert.equal(calls, 1)
  assert.ok(harness.logs.some(entry => entry.type === 'chat_error' && entry.code === 'client_closed'))
})

test('账号级熔断：连续 401 达到阈值自动停用，随后不再参与选号', async () => {
  let calls = 0
  const harness = makeHarness({
    accounts: [account('a1')],
    breakerThreshold: 2,
    chatResponse: async () => { calls++; throw new ProviderError('unauthorized', 401, 'authentication_error') },
  })
  const res = fakeRes()
  await harness.handlers.handleChat(reqOf({ model: 'qwenwork-advanced', messages: [{ role: 'user', content: 'hi' }] }), res, KEY)
  assert.equal(res.statusCode, 401)
  // MAX_RETRIES=2：两次 401 触发熔断，第三次选号时该号已被剔除
  assert.equal(calls, 2)
  assert.equal(harness.state.accounts[0].status, 'circuit_open')
  assert.equal(harness.state.accounts[0].breaker.failures, 2)
  assert.ok(harness.logs.some(entry => entry.type === 'account_breaker'))
  assert.deepEqual(harness.inflight.snapshot(), {})
})

test('成功一次清零连续认证失败计数', async () => {
  const a1 = account('a1', { failStreak: 3 })
  const harness = makeHarness({ accounts: [a1], chatResponse: async body => jsonUpstream(body.model, 'ok') })
  const res = fakeRes()
  await harness.handlers.handleChat(reqOf({ model: 'qwenwork-advanced', messages: [{ role: 'user', content: 'hi' }] }), res, KEY)
  assert.equal(res.statusCode, 200)
  assert.equal(a1.failStreak, 0)
})

test('模型可用矩阵：套餐不含的档位换号重试并记住，后续请求直接跳过该账号', async () => {
  const seen = []
  const harness = makeHarness({
    accounts: [account('a1', { quota: { remaining: 200 } }), account('a2', { quota: { remaining: 100 } })],
    chatResponse: async (body, acc) => {
      seen.push(acc.id)
      if (acc.id === 'a1') throw new ProviderError('Model is not available for this user', 400, 'invalid_request_error')
      return jsonUpstream(body.model, 'from-a2')
    },
  })
  const body = { model: 'qwenwork-advanced', messages: [{ role: 'user', content: 'hi' }] }
  const first = fakeRes()
  await harness.handlers.handleChat(reqOf(body), first, KEY)
  assert.equal(first.statusCode, 200)
  assert.equal(first.headers['x-gateway-attempts'], '2')
  assert.deepEqual(seen, ['a1', 'a2'])
  assert.equal(isModelBlocked(harness.state.modelMatrix, 'a1', 'pro'), true)
  assert.ok(harness.logs.some(entry => entry.type === 'model_blocked'))

  const second = fakeRes()
  await harness.handlers.handleChat(reqOf(body), second, KEY)
  assert.equal(second.statusCode, 200)
  assert.equal(second.headers['x-gateway-attempts'], '1')
  assert.deepEqual(seen, ['a1', 'a2', 'a2'], '第二次请求应直接跳过被标记的 a1')

  // 指定一个被矩阵禁用的账号：明确拒绝，不静默换号
  const pinned = fakeRes()
  await harness.handlers.handleChat(reqOf({ ...body, accountId: 'a1' }), pinned, KEY)
  assert.equal(pinned.statusCode, 400)
  assert.match(pinned.jsonBody().error.message, /指定的账号/)
})

test('readJsonLimited：上限内解析、超限取消并抛 502，非法 JSON 抛 502', async () => {
  const ok = await readJsonLimited(new Response('{"a":1}'))
  assert.deepEqual(ok, { a: 1 })

  const big = new Response('x'.repeat(2048), { headers: { 'content-length': '2048' } })
  await assert.rejects(() => readJsonLimited(big, 1024), error => error instanceof ProviderError && error.code === 'upstream_too_large' && error.status === 502)

  // 没有 content-length 时也要按实际字节拦截
  const stream = new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode('y'.repeat(600)))
      controller.enqueue(new TextEncoder().encode('y'.repeat(600)))
      controller.close()
    },
  })
  await assert.rejects(() => readJsonLimited(new Response(stream), 1024), error => error.code === 'upstream_too_large')
  await assert.rejects(() => readJsonLimited(new Response('{oops')), error => error.status === 502)
})
