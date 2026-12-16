// 模型测试用的流式收集器：把 chatResponse(stream:true) 吐出的 OpenAI SSE 帧汇总成
// 「正文 / 思考过程 / 工具调用 / usage / 首字延迟(TTFT) / finish_reason」，给后台「模型测试」页用。
// 单独放这里是为了能单测：不依赖服务端状态，也不发起任何网络请求（响应对象由调用方传入）。
import { randomUUID } from 'node:crypto'

export function createProbe(startedAt = Date.now()) {
  return {
    startedAt,
    ttftMs: null,
    text: '',
    reasoning: '',
    finishReason: null,
    usage: null,
    toolCalls: [],
    chunks: 0,
    id: null,
    created: null,
    done: false,
    error: null,
  }
}

/** 取出一帧里可读的增量（正文、思考、工具调用、finish_reason） */
export function chunkDelta(chunk) {
  const delta = { content: '', reasoning: '', toolCalls: [], finishReason: null }
  for (const choice of Array.isArray(chunk?.choices) ? chunk.choices : []) {
    if (!choice || typeof choice !== 'object') continue
    const part = choice.delta ?? choice.message ?? {}
    for (const key of ['content', 'refusal']) if (typeof part[key] === 'string') delta.content += part[key]
    for (const key of ['reasoning_content', 'reasoning_text']) if (typeof part[key] === 'string') delta.reasoning += part[key]
    if (Array.isArray(part.tool_calls)) delta.toolCalls.push(...part.tool_calls)
    if (choice.finish_reason !== undefined && choice.finish_reason !== null) delta.finishReason = choice.finish_reason
  }
  return delta
}

/** 把一帧并入状态（原地修改并返回 state） */
export function applyChunk(state, chunk, now = Date.now()) {
  if (!chunk || typeof chunk !== 'object') return state
  if (chunk.error) { state.error = chunk.error; return state }
  if (chunk.usage && typeof chunk.usage === 'object') state.usage = chunk.usage
  if (!state.id && chunk.id) state.id = chunk.id
  if (!state.created && chunk.created) state.created = chunk.created
  state.chunks++

  const delta = chunkDelta(chunk)
  if (delta.content) state.text += delta.content
  if (delta.reasoning) state.reasoning += delta.reasoning
  for (const call of delta.toolCalls) {
    const index = call.index ?? 0
    state.toolCalls[index] ??= { id: '', type: 'function', function: { name: '', arguments: '' } }
    const target = state.toolCalls[index]
    if (call.id) target.id = call.id
    if (call.function?.name) target.function.name += call.function.name
    if (call.function?.arguments) target.function.arguments += call.function.arguments
  }
  if (delta.finishReason !== null) state.finishReason = delta.finishReason
  // 首字延迟：第一段正文/思考/工具调用到达的时刻（只有 role 的空帧不算）
  if (state.ttftMs === null && (delta.content || delta.reasoning || delta.toolCalls.length)) {
    state.ttftMs = Math.max(0, now - state.startedAt)
  }
  return state
}

/** 生成对外的测试结果（精简，不带原始帧） */
export function probeResult(state, { now = Date.now(), model = '', upstream = '', status = 200 } = {}) {
  let errorText = ''
  if (state.error) {
    if (typeof state.error === 'string') errorText = state.error
    else errorText = state.error.message || state.error.errorMessage || (() => {
      try { return JSON.stringify(state.error) } catch { return '上游返回了错误帧' }
    })()
  }
  return {
    ok: !state.error,
    status,
    model,
    upstream,
    ms: Math.max(0, now - state.startedAt),
    ttftMs: state.ttftMs,
    text: state.text,
    reasoning: state.reasoning,
    finishReason: state.finishReason,
    usage: state.usage,
    toolCalls: state.toolCalls.filter(Boolean),
    chunks: state.chunks,
    id: state.id || `probe-${randomUUID()}`,
    error: String(errorText).slice(0, 600),
  }
}

/**
 * 读取一个 text/event-stream 响应，返回收集器状态。
 * onDelta({content, reasoning}) 每帧回调，用于把增量实时推给面板。
 */
export async function readSseProbe(response, { onDelta, now = Date.now, startedAt = now() } = {}) {
  const state = createProbe(startedAt)
  if (!response?.body) { state.error = '上游没有返回流式响应体'; return state }
  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  const handleFrame = frame => {
    const data = frame
      .split(/\r?\n/)
      .filter(line => line.startsWith('data:'))
      .map(line => line.slice(5).trimStart())
      .join('\n')
      .trim()
    if (!data) return
    if (data === '[DONE]') { state.done = true; return }
    let chunk
    try { chunk = JSON.parse(data) } catch { return }
    const before = { text: state.text.length, reasoning: state.reasoning.length }
    applyChunk(state, chunk, now())
    const step = {
      content: state.text.slice(before.text),
      reasoning: state.reasoning.slice(before.reasoning),
    }
    if (onDelta && (step.content || step.reasoning)) onDelta(step)
  }
  try {
    while (true) {
      const { value, done } = await reader.read()
      buffer += done ? decoder.decode() : decoder.decode(value, { stream: true })
      let match
      while ((match = /\r?\n\r?\n/.exec(buffer))) {
        const frame = buffer.slice(0, match.index)
        buffer = buffer.slice(match.index + match[0].length)
        handleFrame(frame)
      }
      if (done) {
        if (buffer.trim()) handleFrame(buffer)
        buffer = ''
        break
      }
    }
  } catch (error) {
    state.error = error?.message || String(error)
  } finally {
    reader.releaseLock?.()
  }
  return state
}
