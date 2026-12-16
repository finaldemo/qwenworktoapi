import test from 'node:test'
import assert from 'node:assert/strict'

import { createSseForwarder, renameModel } from '../lib/sse.mjs'

test('SSE 切帧：按 \\n\\n 切，保留分隔符，粘包也能拆开', () => {
  const f = createSseForwarder()
  assert.deepEqual(f.push('data: {"a":1}\n\ndata: {"b":2}\n\n'), ['data: {"a":1}\n\n', 'data: {"b":2}\n\n'])
  assert.deepEqual(f.push('data: {"c"'), [])
  assert.deepEqual(f.push(':3}\n\n'), ['data: {"c":3}\n\n'])
})

test('SSE 切帧：CRLF 分隔符', () => {
  const f = createSseForwarder()
  assert.deepEqual(f.push('data: 1\r\n\r\ndata: 2\r\n\r\n'), ['data: 1\r\n\r\n', 'data: 2\r\n\r\n'])
})

test('UTF-8 安全：多字节字符被切成两个 chunk 也不会出现 U+FFFD', () => {
  const text = 'data: {"delta":"中文测试"}\n\n'
  const bytes = Buffer.from(text, 'utf8')
  // 在「中」的第二个字节处切开，模拟 TCP 分段
  const cut = bytes.indexOf(Buffer.from('中', 'utf8')) + 1
  const f = createSseForwarder()
  const out = [...f.push(bytes.subarray(0, cut)), ...f.push(bytes.subarray(cut)), ...f.flush()]
  assert.equal(out.join(''), text)
  assert.ok(!out.join('').includes('\uFFFD'), '不应出现替换字符')
})

test('UTF-8 安全：逐字节喂入也等价于原文', () => {
  const text = 'data: {"delta":"千问办公"}\n\ndata: [DONE]\n\n'
  const bytes = Buffer.from(text, 'utf8')
  const f = createSseForwarder()
  const out = []
  for (const byte of bytes) out.push(...f.push(Buffer.from([byte])))
  out.push(...f.flush())
  assert.equal(out.join(''), text)
})

test('flush 会把没有结尾分隔符的残余也吐出来', () => {
  const f = createSseForwarder()
  assert.deepEqual(f.push('data: {"x":1}'), [])
  assert.deepEqual(f.flush(), ['data: {"x":1}'])
  assert.equal(f.pending, '')
})

test('单帧超过上限时抛错，避免内存被单条事件撑爆', () => {
  const f = createSseForwarder({ maxEventBytes: 64 })
  assert.throws(() => f.push('x'.repeat(65)), /超过限制/)
})

test('模型改名：紧凑与带空格两种写法都替换，其它字段不动', () => {
  const frame = 'data: {"model":"deepseek-flash","x":1}\n\ndata: {"model": "deepseek-flash"}\n\n'
  const out = renameModel(frame, 'deepseek-flash', 'deepseek-v4.1-flash')
  assert.equal(out, 'data: {"model":"deepseek-v4.1-flash","x":1}\n\ndata: {"model": "deepseek-v4.1-flash"}\n\n')
  assert.equal(renameModel('data: {}', 'a', 'b'), 'data: {}')
  assert.equal(renameModel('data: x', '', 'b'), 'data: x')
})