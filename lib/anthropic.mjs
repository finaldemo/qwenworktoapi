// Anthropic Messages API ↔ OpenAI Chat Completions 的纯转换逻辑。
//
// 目标：Claude Code 等客户端可以直接把 Base URL 指到本网关（Anthropic 协议），
// 不用再退化成 OpenAI 兼容模式。这里只做形状转换（可单测），编排在 server.mjs。
import { randomUUID } from 'node:crypto'

function textOf(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .filter(part => part && (part.type === 'text' || part.type === 'input_text' || part.type === 'output_text'))
    .map(part => String(part.text ?? ''))
    .join('\n')
}

function imagePart(source) {
  if (!source || typeof source !== 'object') return null
  if (source.type === 'base64' && source.data) {
    return { type: 'image_url', image_url: { url: `data:${source.media_type || 'image/png'};base64,${source.data}` } }
  }
  if (source.type === 'url' && source.url) return { type: 'image_url', image_url: { url: source.url } }
  return null
}

/** Anthropic tools → Chat Completions tools */
export function anthropicTools(tools) {
  if (!Array.isArray(tools)) return []
  return tools
    .filter(tool => tool && tool.name)
    .map(tool => ({
      type: 'function',
      function: {
        name: String(tool.name),
        description: typeof tool.description === 'string' ? tool.description : '',
        parameters: tool.input_schema && typeof tool.input_schema === 'object'
          ? tool.input_schema
          : { type: 'object', properties: {} },
      },
    }))
}

export function anthropicToolChoice(choice) {
  if (!choice || typeof choice !== 'object') return null
  if (choice.type === 'auto') return 'auto'
  if (choice.type === 'any') return 'required'
  if (choice.type === 'none') return 'none'
  if (choice.type === 'tool' && choice.name) return { type: 'function', function: { name: String(choice.name) } }
  return null
}

/**
 * Anthropic 请求体 → Chat Completions 请求体（模型名由调用方替换）
 * @returns {{messages: object[], system?: string}}
 */
export function anthropicMessages(body = {}) {
  const messages = []
  const system = textOf(body.system)
  if (system.trim()) messages.push({ role: 'system', content: system.trim() })

  for (const message of Array.isArray(body.messages) ? body.messages : []) {
    if (!message || typeof message !== 'object') continue
    const role = message.role === 'assistant' ? 'assistant' : 'user'
    const blocks = typeof message.content === 'string'
      ? [{ type: 'text', text: message.content }]
      : (Array.isArray(message.content) ? message.content : [])

    const texts = []
    const images = []
    const toolCalls = []
    const toolResults = []
    for (const block of blocks) {
      if (!block || typeof block !== 'object') continue
      if (block.type === 'text') texts.push(String(block.text ?? ''))
      else if (block.type === 'image') {
        const part = imagePart(block.source)
        if (part) images.push(part)
      } else if (block.type === 'tool_use' && role === 'assistant') {
        toolCalls.push({
          id: block.id || 'call_' + randomUUID().slice(0, 12),
          type: 'function',
          function: {
            name: String(block.name ?? ''),
            arguments: JSON.stringify(block.input ?? {}),
          },
        })
      } else if (block.type === 'tool_result') {
        toolResults.push({
          role: 'tool',
          tool_call_id: block.tool_use_id || '',
          content: textOf(block.content) || (typeof block.content === 'string' ? block.content : JSON.stringify(block.content ?? '')),
        })
      }
    }

    if (images.length) {
      messages.push({
        role,
        content: [{ type: 'text', text: texts.join('\n') }, ...images],
      })
    } else if (role === 'assistant') {
      // 文本 + 工具调用合并成同一条 assistant 消息，避免多出一条空回复
      if (toolCalls.length) messages.push({ role: 'assistant', content: texts.join('\n'), tool_calls: toolCalls })
      else if (texts.length) messages.push({ role: 'assistant', content: texts.join('\n') })
    } else if (texts.length) {
      messages.push({ role: 'user', content: texts.join('\n') })
    }
    for (const result of toolResults) messages.push(result)
  }
  return messages
}

/** Anthropic 请求体 → Chat Completions 请求体 */
export function anthropicToChat(body = {}, { model, stream = false } = {}) {
  const messages = anthropicMessages(body)
  const tools = anthropicTools(body.tools)
  const toolChoice = anthropicToolChoice(body.tool_choice)
  return {
    model,
    messages,
    stream: stream === true,
    max_tokens: Number(body.max_tokens) > 0 ? Number(body.max_tokens) : 4096,
    ...(body.temperature !== undefined ? { temperature: body.temperature } : {}),
    ...(body.top_p !== undefined ? { top_p: body.top_p } : {}),
    ...(Array.isArray(body.stop_sequences) && body.stop_sequences.length ? { stop: body.stop_sequences } : {}),
    ...(tools.length ? { tools } : {}),
    ...(toolChoice ? { tool_choice: toolChoice } : {}),
  }
}

function parseArguments(raw) {
  if (raw && typeof raw === 'object') return raw
  try { return JSON.parse(String(raw || '{}')) } catch { return {} }
}

/** Chat Completions 响应 → Anthropic Messages 响应 */
export function chatToAnthropic(data, { model = '', id } = {}) {
  const choice = data?.choices?.[0] ?? {}
  const message = choice.message ?? {}
  const text = typeof message.content === 'string' ? message.content : textOf(message.content)
  const reasoning = typeof message.reasoning_content === 'string' ? message.reasoning_content : ''
  const toolCalls = Array.isArray(message.tool_calls) ? message.tool_calls : []
  const content = []
  // Anthropic 用 thinking 内容块承载推理过程；上游给的是 reasoning_content。
  // 非官方网关无法给出 Anthropic 的签名，先填空串，客户端仍能展示思考过程。
  if (reasoning) content.push({ type: 'thinking', thinking: reasoning, signature: '' })
  if (text) content.push({ type: 'text', text })
  for (const call of toolCalls) {
    content.push({
      type: 'tool_use',
      id: call?.id || 'toolu_' + randomUUID().replace(/-/g, '').slice(0, 20),
      name: call?.function?.name || '',
      input: parseArguments(call?.function?.arguments),
    })
  }
  const stopReason = toolCalls.length
    ? 'tool_use'
    : (choice.finish_reason === 'length' ? 'max_tokens' : 'end_turn')
  return {
    id: id || 'msg_' + randomUUID().replace(/-/g, '').slice(0, 24),
    type: 'message',
    role: 'assistant',
    model,
    content,
    stop_reason: stopReason,
    stop_sequence: null,
    usage: {
      input_tokens: Number(data?.usage?.prompt_tokens) || 0,
      output_tokens: Number(data?.usage?.completion_tokens) || 0,
    },
  }
}

/**
 * 把完整响应拆成 Anthropic SSE 事件序列（网关先拿到完整结果再回放）。
 * @returns {Array<{event: string, data: object}>}
 */
export function anthropicSseEvents(response) {
  const events = [
    { event: 'message_start', data: { type: 'message_start', message: { ...response, content: [], stop_reason: null, usage: { input_tokens: response.usage?.input_tokens ?? 0, output_tokens: 0 } } } },
  ]
  let index = 0
  for (const block of response.content || []) {
    if (block.type === 'thinking') {
      events.push({ event: 'content_block_start', data: { type: 'content_block_start', index, content_block: { type: 'thinking', thinking: '' } } })
      if (block.thinking) events.push({ event: 'content_block_delta', data: { type: 'content_block_delta', index, delta: { type: 'thinking_delta', thinking: block.thinking } } })
      events.push({ event: 'content_block_delta', data: { type: 'content_block_delta', index, delta: { type: 'signature_delta', signature: block.signature ?? '' } } })
      events.push({ event: 'content_block_stop', data: { type: 'content_block_stop', index } })
    } else if (block.type === 'text') {
      events.push({ event: 'content_block_start', data: { type: 'content_block_start', index, content_block: { type: 'text', text: '' } } })
      if (block.text) events.push({ event: 'content_block_delta', data: { type: 'content_block_delta', index, delta: { type: 'text_delta', text: block.text } } })
      events.push({ event: 'content_block_stop', data: { type: 'content_block_stop', index } })
    } else if (block.type === 'tool_use') {
      events.push({ event: 'content_block_start', data: { type: 'content_block_start', index, content_block: { type: 'tool_use', id: block.id, name: block.name, input: {} } } })
      events.push({ event: 'content_block_delta', data: { type: 'content_block_delta', index, delta: { type: 'input_json_delta', partial_json: JSON.stringify(block.input ?? {}) } } })
      events.push({ event: 'content_block_stop', data: { type: 'content_block_stop', index } })
    }
    index++
  }
  events.push({
    event: 'message_delta',
    data: { type: 'message_delta', delta: { stop_reason: response.stop_reason, stop_sequence: null }, usage: { output_tokens: response.usage?.output_tokens ?? 0 } },
  })
  events.push({ event: 'message_stop', data: { type: 'message_stop' } })
  return events
}

export function formatSse(events) {
  return events.map(({ event, data }) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`).join('')
}
