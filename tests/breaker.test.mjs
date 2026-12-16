// 账号级熔断：认证错误累计到阈值才停用，成功一次清零；人工启用恢复为 ok。
import test from 'node:test'
import assert from 'node:assert/strict'

import { isAccountLevelError, markHalfOpen, noteAccountFailure, noteAccountSuccess, resetAccountCircuit, shouldProbeAccount } from '../lib/breaker.mjs'
import { ProviderError } from '../lib/errors.mjs'

const account = (over = {}) => ({ id: 'a1', access: 'tok', status: 'ok', quota: { remaining: 100, exceeded: false }, ...over })

test('认证类错误判定：401 与 authentication_error，其它错误不计入', () => {
  assert.equal(isAccountLevelError(new ProviderError('unauthorized', 401)), true)
  assert.equal(isAccountLevelError(new ProviderError('bad token', 403, 'authentication_error')), true)
  assert.equal(isAccountLevelError(new ProviderError('rate limited', 429, 'insufficient_quota')), false)
  assert.equal(isAccountLevelError(null), false)
})

test('连续认证失败达到阈值才熔断，失败中不清零、成功清零', () => {
  const acc = account()
  assert.deepEqual(noteAccountFailure(acc, { threshold: 3, error: new ProviderError('bad', 401) }), { opened: false, streak: 1 })
  assert.equal(acc.status, 'ok')
  noteAccountFailure(acc, { threshold: 3, error: new ProviderError('bad', 401) })
  const opened = noteAccountFailure(acc, { threshold: 3, now: 1234, error: new ProviderError('bad token', 401) })
  assert.deepEqual(opened, { opened: true, streak: 3 })
  assert.equal(acc.status, 'circuit_open')
  assert.equal(acc.breaker.openedAt, 1234)
  assert.equal(acc.breaker.failures, 3)
  assert.match(acc.breaker.reason, /bad token/)

  noteAccountSuccess(acc)
  assert.equal(acc.failStreak, 0)
  // 成功只清计数，不会自动解除人工停用
  assert.equal(acc.status, 'circuit_open')
})

test('非认证错误不累计；阈值最低按 1 处理', () => {
  const acc = account()
  noteAccountFailure(acc, { error: new ProviderError('rate', 429) })
  assert.equal(acc.failStreak, undefined)
  noteAccountFailure(acc, { threshold: -1, error: new ProviderError('bad', 401) })
  assert.equal(acc.status, 'circuit_open')
})

test('半开探测：到点才放行，成功恢复 ok，失败立即重新熔断', () => {
  const acc = account({ status: 'circuit_open', failStreak: 5, breaker: { openedAt: 1000, failures: 5 } })
  assert.equal(shouldProbeAccount(acc, { now: 1499, probeMs: 500 }), false)
  assert.equal(shouldProbeAccount(acc, { now: 1500, probeMs: 500 }), true)
  assert.equal(shouldProbeAccount(acc, { now: 9999, probeMs: 0 }), false, 'probeMs=0 只能人工启用')
  assert.equal(markHalfOpen(acc, 1500), true)
  assert.equal(acc.status, 'circuit_half_open')
  noteAccountSuccess(acc, 1600)
  assert.equal(acc.status, 'ok')
  assert.equal(acc.breaker, null)
  assert.equal(acc.failStreak, 0)

  const failed = account({ status: 'circuit_half_open', failStreak: 5, breaker: { openedAt: 1000 } })
  const result = noteAccountFailure(failed, { threshold: 5, now: 2000, error: new ProviderError('bad', 401) })
  assert.equal(result.opened, true)
  assert.equal(failed.status, 'circuit_open')
  assert.equal(failed.breaker.openedAt, 2000)
})

test('人工启用：恢复 ok，但额度已耗尽时仍保持 quota_exhausted；清空熔断信息', () => {
  const acc = account({ status: 'circuit_open', failStreak: 5, breaker: { failures: 5 }, quota: { remaining: 0, exceeded: true } })
  resetAccountCircuit(acc, 999)
  assert.equal(acc.status, 'quota_exhausted')
  assert.equal(acc.failStreak, 0)
  assert.equal(acc.breaker, null)
  assert.equal(acc.circuitResetAt, 999)

  const ok = account({ status: 'circuit_open', failStreak: 2, breaker: {} })
  resetAccountCircuit(ok)
  assert.equal(ok.status, 'ok')
})