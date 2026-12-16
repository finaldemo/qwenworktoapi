import test from 'node:test'
import assert from 'node:assert/strict'
import { createProbe, applyChunk, chunkDelta, probeResult, readSseProbe } from '../lib/probe.mjs'

function sseResponse(frames) {
  const body = frames.map(frame => (typeof frame === 'string' ? frame : JSON.stringify(frame)))
    .map(frame => `data: ${frame}\n\n`).join('')
  return new Response(body, { headers: { 'Content-Type': 'text/event-stream' } })
}

test('chunkDelta：分开正文、思考、工具调用与 finish_reason', () => {
  const delta = chunkDelta({ choices: [{ index: 0, delta: { content: '你好', reasoning_content: '想一下', tool_calls: [{ index: 0, id: 'call_1', function: { name: 'f', arguments: '{}' } }] }, finish_reason: 'stop' }] })
  assert.equal(delta.content, '你好')
  assert.equal(delta.reasoning, '想一下')
  assert.equal(delta.toolCalls.length, 1)
  assert.equal(delta.finishReason, 'stop')
  assert.deepEqual(chunkDelta({}), { content: '', reasoning: '', toolCalls: [], finishReason: null })
  assert.deepEqual(chunkDelta(null), { content: '', reasoning: '', toolCalls: [], finishReason: null })
})

test('applyChunk：累计正文/思考、记录 usage 与首字延迟', () => {
  const state = createProbe(1000)
  applyChunk(state, { id: 'chatcmpl-1', created: 7, choices: [{ index: 0, delta: { role: 'assistant', content: '' } }] }, 1000)
  assert.equal(state.ttftMs, null, '只有 role 的空帧不算首字')
  applyChunk(state, { choices: [{ index: 0, delta: { reasoning_content: '思考' } }] }, 1200)
  assert.equal(state.ttftMs, 200)
  applyChunk(state, { choices: [{ index: 0, delta: { content: '答' } }, { index: 0, delta: { content: '案' } }] }, 1300)
  assert.equal(state.text, '答案')
  assert.equal(state.reasoning, '思考')
  assert.equal(state.ttftMs, 200, '首字延迟只记第一次')
  applyChunk(state, { choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 } }, 1500)
  assert.equal(state.finishReason, 'stop')
  assert.equal(state.usage.total_tokens, 5)
  assert.equal(state.id, 'chatcmpl-1')
  assert.equal(state.created, 7)
  const result = probeResult(state, { now: 1800, model: 'flash', upstream: 'flash' })
  assert.equal(result.ok, true)
  assert.equal(result.ms, 800)
  assert.equal(result.ttftMs, 200)
  assert.equal(result.text, '答案')
  assert.equal(result.usage.total_tokens, 5)
  assert.equal(result.model, 'flash')
  assert.equal(result.upstream, 'flash')
})

test('applyChunk：工具调用按 index 拼接，error 帧置为失败', () => {
  const state = createProbe(0)
  applyChunk(state, { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'c1', function: { name: 'do_', arguments: '{"a"' } }] } }] }, 5)
  applyChunk(state, { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { name: 'it', arguments: ':1}' } }] } }] }, 6)
  assert.equal(state.toolCalls.length, 1)
  assert.equal(state.toolCalls[0].function.name, 'do_it')
  assert.equal(state.toolCalls[0].function.arguments, '{"a":1}')
  assert.equal(state.ttftMs, 5)
  const failed = createProbe(0)
  applyChunk(failed, { error: { message: '积分不足' } }, 10)
  const result = probeResult(failed, { now: 20 })
  assert.equal(result.ok, false)
  assert.equal(result.error, '积分不足')
})

test('readSseProbe：读完整流，回调增量，[DONE] 结束', async () => {
  const events = []
  const response = sseResponse([
    { choices: [{ index: 0, delta: { role: 'assistant', content: '' } }] },
    { choices: [{ index: 0, delta: { content: '你' } }] },
    { choices: [{ index: 0, delta: { content: '好' } }] },
    { choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { total_tokens: 9 } },
    '[DONE]',
  ])
  const state = await readSseProbe(response, { onDelta: step => events.push(step) })
  assert.equal(state.text, '你好')
  assert.equal(state.finishReason, 'stop')
  assert.equal(state.usage.total_tokens, 9)
  assert.equal(state.done, true)
  assert.equal(state.error, null)
  assert.deepEqual(events, [{ content: '你', reasoning: '' }, { content: '好', reasoning: '' }])
})

test('readSseProbe：没有响应体、坏帧、半截帧都不炸', async () => {
  const empty = await readSseProbe(new Response(null))
  assert.match(empty.error, /流式响应体/)

  const broken = await readSseProbe(sseResponse(['{不是 JSON', { choices: [{ index: 0, delta: { content: 'ok' } }] }]))
  assert.equal(broken.text, 'ok')

  // 末尾没有空行分隔的半截帧也要处理
  const response = new Response('data: {"choices":[{"index":0,"delta":{"content":"尾巴"}}]}')
  const half = await readSseProbe(response)
  assert.equal(half.text, '尾巴')
})
