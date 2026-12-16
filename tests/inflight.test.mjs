import test from 'node:test'
import assert from 'node:assert/strict'

import { createInflight } from '../lib/inflight.mjs'

test('在飞计数：enter/leave 对称，归零后不留键', () => {
  const f = createInflight({ limit: 2 })
  assert.equal(f.count('a'), 0)
  f.enter('a')
  f.enter('a')
  assert.equal(f.count('a'), 2)
  assert.equal(f.busy('a'), true, '达到上限即忙')
  f.leave('a')
  assert.equal(f.busy('a'), false)
  f.leave('a')
  assert.equal(f.size(), 0, '计数归零后要删除，避免 Map 无限增长')
})

test('在飞计数：未 enter 就 leave 不会变成负数', () => {
  const f = createInflight({ limit: 1 })
  f.leave('ghost')
  assert.equal(f.count('ghost'), 0)
  assert.equal(f.busy('ghost'), false)
})

test('limit 非法时至少为 1', () => {
  const f = createInflight({ limit: 0 })
  assert.equal(f.limit, 1)
  f.enter('x')
  assert.equal(f.busy('x'), true)
})

test('snapshot 便于把并发数暴露到 /metrics', () => {
  const f = createInflight({ limit: 4 })
  f.enter('a')
  f.enter('b')
  f.enter('b')
  assert.deepEqual(f.snapshot(), { a: 1, b: 2 })
})
test('waitForChange：leave 释放名额时唤醒与 waiting 计数', async () => {
  const f = createInflight({ limit: 1 })
  f.enter('a')
  assert.equal(f.waiting(), 0)
  const first = f.waitForChange(5000)
  const second = f.waitForChange(5000)
  assert.equal(f.waiting(), 2)
  f.leave('a')
  await Promise.all([first, second])
  assert.equal(f.waiting(), 0)
})

test('waitForChange：超时与 signal 中止都会唤醒且不泄漏等待者', async () => {
  const f = createInflight({ limit: 1 })
  f.enter('a')
  const started = Date.now()
  await f.waitForChange(20)
  assert.ok(Date.now() - started >= 10, '超时应等待到截止时间')
  const controller = new AbortController()
  const waiting = f.waitForChange(5000, controller.signal)
  setTimeout(() => controller.abort(), 10)
  await waiting
  assert.equal(f.waiting(), 0, '中止后等待者要清理')
})
