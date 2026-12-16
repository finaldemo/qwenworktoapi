import test from 'node:test'
import assert from 'node:assert/strict'

import {
  anthropicTools, anthropicToolChoice, anthropicMessages, anthropicToChat,
  chatToAnthropic, anthropicSseEvents, formatSse,
} from '../lib/anthropic.mjs'

test('Anthropic → Chat：system 字符串/分块都归一成 system 消息', () => {
  const byString = anthropicToChat({ system: '你是助手', messages: [{ role: 'user', content: 'hi' }] }, { model: 'm' })
  assert.deepEqual(byString.messages, [
    { role: 'system', content: '你是助手' },
    { role: 'user', content: 'hi' },
  ])
  const byBlocks = anthropicMessages({ system: [{ type: 'text', text: '一' }, { type: 'text', text: '二' }], messages: [] })
  assert.deepEqual(byBlocks, [{ role: 'system', content: '一\n二' }])
})

test('Anthropic → Chat：图片转 data URL，max_tokens/stop_sequences 映射', () => {
  const chat = anthropicToChat({
    model: 'x',
    max_tokens: 512,
    temperature: 0.3,
    stop_sequences: ['END'],
    messages: [{
      role: 'user',
      content: [
        { type: 'text', text: '看图' },
        { type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: 'QUJD' } },
      ],
    }],
  }, { model: 'upstream' })
  assert.equal(chat.model, 'upstream')
  assert.equal(chat.max_tokens, 512)
  assert.equal(chat.temperature, 0.3)
  assert.deepEqual(chat.stop, ['END'])
  assert.deepEqual(chat.messages[0].content, [
    { type: 'text', text: '看图' },
    { type: 'image_url', image_url: { url: 'data:image/jpeg;base64,QUJD' } },
  ])
})

test('Anthropic → Chat：tool_use / tool_result 变成 tool_calls 与 tool 消息', () => {
  const messages = anthropicMessages({
    messages: [
      { role: 'user', content: '查天气' },
      {
        role: 'assistant',
        content: [
          { type: 'text', text: '我来查' },
          { type: 'tool_use', id: 'toolu_1', name: 'get_weather', input: { city: '杭州' } },
        ],
      },
      {
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: [{ type: 'text', text: '晴 20℃' }] }],
      },
    ],
  })
  assert.deepEqual(messages[0], { role: 'user', content: '查天气' })
  assert.equal(messages[1].role, 'assistant')
  assert.equal(messages[1].tool_calls[0].id, 'toolu_1')
  assert.equal(messages[1].tool_calls[0].function.name, 'get_weather')
  assert.deepEqual(JSON.parse(messages[1].tool_calls[0].function.arguments), { city: '杭州' })
  assert.deepEqual(messages[2], { role: 'tool', tool_call_id: 'toolu_1', content: '晴 20℃' })
})

test('Anthropic tools / tool_choice 映射到 Chat 形状', () => {
  assert.deepEqual(anthropicTools([{ name: 'f', description: 'd', input_schema: { type: 'object', properties: {} } }]), [
    { type: 'function', function: { name: 'f', description: 'd', parameters: { type: 'object', properties: {} } } },
  ])
  assert.equal(anthropicToolChoice({ type: 'auto' }), 'auto')
  assert.equal(anthropicToolChoice({ type: 'any' }), 'required')
  assert.deepEqual(anthropicToolChoice({ type: 'tool', name: 'f' }), { type: 'function', function: { name: 'f' } })
  const chat = anthropicToChat({ tools: [{ name: 'f' }], tool_choice: { type: 'any' }, messages: [] }, { model: 'm' })
  assert.equal(chat.tools.length, 1)
  assert.equal(chat.tool_choice, 'required')
})

test('Chat → Anthropic：文本与 tool_calls 生成 content 块，stop_reason 正确', () => {
  const text = chatToAnthropic({
    choices: [{ message: { content: '你好', tool_calls: [] }, finish_reason: 'stop' }],
    usage: { prompt_tokens: 12, completion_tokens: 3 },
  }, { model: 'flash' })
  assert.equal(text.role, 'assistant')
  assert.deepEqual(text.content, [{ type: 'text', text: '你好' }])
  assert.equal(text.stop_reason, 'end_turn')
  assert.deepEqual(text.usage, { input_tokens: 12, output_tokens: 3 })

  const tool = chatToAnthropic({
    choices: [{
      message: {
        content: null,
        tool_calls: [{ id: 'call_1', function: { name: 'f', arguments: '{"a":1}' } }],
      },
      finish_reason: 'tool_calls',
    }],
    usage: {},
  }, { model: 'flash' })
  assert.equal(tool.stop_reason, 'tool_use')
  assert.deepEqual(tool.content, [{ type: 'tool_use', id: 'call_1', name: 'f', input: { a: 1 } }])

  const long = chatToAnthropic({ choices: [{ message: { content: 'x' }, finish_reason: 'length' }], usage: {} }, { model: 'm' })
  assert.equal(long.stop_reason, 'max_tokens')
})

test('Chat → Anthropic：reasoning_content 生成 thinking 块并排在文本前', () => {
  const message = chatToAnthropic({
    choices: [{ message: { content: '答案', reasoning_content: '先想一下' }, finish_reason: 'stop' }],
    usage: { prompt_tokens: 2, completion_tokens: 3 },
  }, { model: 'flash' })
  assert.deepEqual(message.content, [
    { type: 'thinking', thinking: '先想一下', signature: '' },
    { type: 'text', text: '答案' },
  ])
})

test('Anthropic SSE：message_start → content_block → message_delta → message_stop', () => {
  const events = anthropicSseEvents({
    id: 'msg_1', model: 'm', role: 'assistant',
    content: [{ type: 'text', text: 'hi' }, { type: 'tool_use', id: 't1', name: 'f', input: { a: 1 } }],
    stop_reason: 'tool_use',
    usage: { input_tokens: 5, output_tokens: 2 },
  })
  assert.deepEqual(events.map(item => item.event), [
    'message_start',
    'content_block_start', 'content_block_delta', 'content_block_stop',
    'content_block_start', 'content_block_delta', 'content_block_stop',
    'message_delta', 'message_stop',
  ])
  assert.equal(events[1].data.index, 0)
  assert.equal(events[4].data.index, 1)
  assert.equal(events[4].data.content_block.type, 'tool_use')
  assert.equal(events[5].data.delta.partial_json, '{"a":1}')
  assert.equal(events[7].data.delta.stop_reason, 'tool_use')
  assert.match(formatSse(events), /^event: message_start\ndata: \{/)
  assert.ok(formatSse(events).endsWith('\n\n'))
})