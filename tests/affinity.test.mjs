// 账号 × 上游模型可用矩阵（affinity）的纯函数测试：记录、TTL 过期、成功后解禁、清理。
import test from 'node:test'
import assert from 'node:assert/strict'

import {
  isModelUnavailableError, isModelBlocked, pruneModelMatrix, recordModelResult,
} from '../lib/affinity.mjs'

test('识别「套餐/权限不含该模型」的上游错误文案', () => {
  assert.equal(isModelUnavailableError({ message: 'Model is not available for this user' }), true)
  assert.equal(isModelUnavailableError({ message: 'model qwen3.8 not enabled for your plan' }), true)
  assert.equal(isModelUnavailableError({ message: 'not available for this account' }), true)
  assert.equal(isModelUnavailableError({ message: 'rate limit exceeded' }), false)
  assert.equal(isModelUnavailableError(null), false)
})

test('失败写入矩阵，成功清除该格；空的账号格一并删除', () => {
  const matrix = {}
  recordModelResult(matrix, 'a1', 'up-1', { ok: false, status: 403, error: 'Model is not available for this user', now: 1000 })
  assert.equal(isModelBlocked(matrix, 'a1', 'up-1', { now: 1000 }), true)
  assert.equal(isModelBlocked(matrix, 'a1', 'up-2', { now: 1000 }), false)
  assert.deepEqual(matrix.a1['up-1'], { ok: false, status: 403, error: 'Model is not available for this user', at: 1000 })

  recordModelResult(matrix, 'a1', 'up-1', { ok: true })
  assert.equal(isModelBlocked(matrix, 'a1', 'up-1'), false)
  assert.equal(matrix.a1, undefined)
})

test('TTL 到期后自动视为可用（不删除条目，只靠读时判断）', () => {
  const matrix = {}
  recordModelResult(matrix, 'a1', 'up-1', { ok: false, now: 1000 })
  assert.equal(isModelBlocked(matrix, 'a1', 'up-1', { now: 1000 + 59_999, ttlMs: 60_000 }), true)
  assert.equal(isModelBlocked(matrix, 'a1', 'up-1', { now: 1000 + 60_001, ttlMs: 60_000 }), false)
  // ttl<=0 表示永不过期
  assert.equal(isModelBlocked(matrix, 'a1', 'up-1', { now: 9_999_999, ttlMs: 0 }), true)
})

test('pruneModelMatrix 清理过期条目与空账号格，ttl<=0 时只清结构', () => {
  const matrix = {
    a1: { old: { ok: false, at: 1000 }, fresh: { ok: false, at: 90_000 } },
    a2: {},
    a3: { fresh: { ok: false, at: 95_000 } },
  }
  assert.equal(pruneModelMatrix(matrix, { now: 100_000, ttlMs: 60_000 }), 2)
  assert.deepEqual(Object.keys(matrix).sort(), ['a1', 'a3'])
  assert.deepEqual(Object.keys(matrix.a1), ['fresh'])

  const keep = { a1: { old: { ok: false, at: 0 } } }
  assert.equal(pruneModelMatrix(keep, { now: 9_999_999, ttlMs: 0 }), 0)
  assert.equal(isModelBlocked(keep, 'a1', 'old', { now: 9_999_999, ttlMs: 0 }), true)
})

test('异常入参不抛错', () => {
  assert.equal(recordModelResult(null, 'a', 'm'), null)
  assert.equal(isModelBlocked(null, 'a', 'm'), false)
  assert.equal(pruneModelMatrix(null), 0)
})