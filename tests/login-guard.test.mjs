import test from 'node:test'
import assert from 'node:assert/strict'
import { LoginGuard } from '../lib/login-guard.mjs'

test('登录限速：连续失败达阈值后锁定，成功清空', () => {
  let now = 1_000_000
  const guard = new LoginGuard({ maxFails: 3, lockMs: 60_000, now: () => now })
  assert.equal(guard.check('1.2.3.4'), null)
  guard.fail('1.2.3.4'); guard.fail('1.2.3.4')
  assert.equal(guard.check('1.2.3.4'), null)
  guard.fail('1.2.3.4')
  const locked = guard.check('1.2.3.4')
  assert.equal(locked.retryAfterSec, 60)
  // 其他 IP 不受影响
  assert.equal(guard.check('5.6.7.8'), null)

  now += 61_000
  assert.equal(guard.check('1.2.3.4'), null)

  guard.fail('5.6.7.8')
  guard.success('5.6.7.8')
  assert.equal(guard.check('5.6.7.8'), null)
})

test('登录限速：sweep 清理一小时前的空闲记录，锁定期内保留', () => {
  let now = 1_000_000
  const guard = new LoginGuard({ maxFails: 3, lockMs: 60_000, now: () => now })
  guard.fail('old-ip')
  guard.fail('recent-ip')
  now += 3_600_001
  guard.fail('recent-ip') // 刷新时间戳
  assert.equal(guard.sweep(), 1)
  assert.equal(guard.records.has('old-ip'), false)
  assert.equal(guard.records.has('recent-ip'), true)

  guard.fail('locked-ip'); guard.fail('locked-ip'); guard.fail('locked-ip')
  now += 10_000
  assert.equal(guard.sweep(), 0, '锁定期内的记录不能被清理')
  assert.equal(guard.check('locked-ip')?.retryAfterSec > 0, true)
})