import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { createLogWriter } from '../lib/log-writer.mjs'
import { currentRequestId, runWithRequestId } from '../lib/context.mjs'

const tempDir = () => mkdtempSync(path.join(tmpdir(), 'qw-log-'))

test('createLogWriter：批量写入并在 close 时刷完队列', async t => {
  const dir = tempDir()
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const file = path.join(dir, 'logs.jsonl')
  const writer = createLogWriter({ file, flushMs: 5 })
  writer.write({ type: 'a', n: 1 })
  writer.write({ type: 'b', n: 2 })
  await writer.close()
  const lines = readFileSync(file, 'utf8').trim().split('\n').map(line => JSON.parse(line))
  assert.equal(lines.length, 2)
  assert.equal(lines[0].type, 'a')
  assert.equal(lines[1].n, 2)
  // close 之后继续写会被丢弃并计数
  let dropped = 0
  const closedWriter = createLogWriter({ file, onDrop: n => { dropped += n } })
  await closedWriter.close()
  assert.equal(closedWriter.write({ type: 'late' }), false)
  assert.equal(dropped, 1)
})

test('createLogWriter：队列溢出丢最旧的并回调', async t => {
  const dir = tempDir()
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const file = path.join(dir, 'logs.jsonl')
  let dropped = 0
  const writer = createLogWriter({ file, maxQueueBytes: 200, flushMs: 60_000, onDrop: n => { dropped += n } })
  for (let i = 0; i < 20; i++) writer.write({ i, padding: 'x'.repeat(40) })
  assert.ok(dropped > 0)
  await writer.flush()
  await writer.close()
  const lines = readFileSync(file, 'utf8').trim().split('\n')
  assert.ok(lines.length < 20, '溢出的条目应被丢弃')
})

test('createLogWriter：达到大小阈值触发轮转', async t => {
  const dir = tempDir()
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const file = path.join(dir, 'logs.jsonl')
  let rotations = 0
  const writer = createLogWriter({
    file, maxBytes: 100, flushMs: 60_000,
    rotate: () => { rotations++; rmSync(file, { force: true }) },
  })
  writer.write({ msg: 'x'.repeat(200) })
  await writer.close()
  assert.equal(rotations, 1)
})

test('上下文：rid 只在请求作用域内可见', () => {
  assert.equal(currentRequestId(), '')
  runWithRequestId('rid-123', () => {
    assert.equal(currentRequestId(), 'rid-123')
  })
  assert.equal(currentRequestId(), '')
})
test('createLogWriter：onBatch 收到每批完整条目，flushSync 也不漏', async t => {
  const dir = tempDir()
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const file = path.join(dir, 'logs.jsonl')
  const batches = []
  const writer = createLogWriter({ file, flushMs: 60_000, onBatch: entries => { batches.push(entries) } })
  writer.write({ type: 'a', n: 1 })
  writer.write({ type: 'b', n: 2 })
  await writer.flush()
  assert.equal(batches.length, 1)
  assert.deepEqual(batches[0].map(entry => entry.n), [1, 2])
  writer.write({ type: 'c', n: 3 })
  writer.flushSync()
  assert.equal(batches.length, 2)
  assert.deepEqual(batches[1].map(entry => entry.type), ['c'])
})
