// 账号级熔断：认证类错误（401 / authentication_error）按账号累计，达到阈值后自动熔断停用，
// 需要管理员在控制台人工确认后重新启用；成功一次清零连续失败计数。
// 纯函数、直接修改传入的账号对象，方便单测与调用方持久化。

export function isAccountLevelError(error) {
  if (!error) return false
  if (Number(error.status) === 401) return true
  return String(error.code || '') === 'authentication_error'
}

export function noteAccountFailure(account, { threshold = 5, now = Date.now(), error = null } = {}) {
  if (!account) return { opened: false, streak: 0 }
  if (!isAccountLevelError(error)) return { opened: false, streak: Number(account.failStreak) || 0 }
  const streak = (Number(account.failStreak) || 0) + 1
  account.failStreak = streak
  const limit = Math.max(1, Number(threshold) || 5)
  if (streak >= limit && account.status !== 'circuit_open') {
    account.status = 'circuit_open'
    account.breaker = {
      openedAt: now,
      failures: streak,
      reason: String(error?.message || '认证失败').slice(0, 200),
    }
    return { opened: true, streak }
  }
  return { opened: false, streak }
}

/** 熔断后是否已到半开探测时间（probeMs<=0 表示只能人工启用）。 */
export function shouldProbeAccount(account, { now = Date.now(), probeMs = 0 } = {}) {
  if (!account || account.status !== 'circuit_open') return false
  if (!(Number(probeMs) > 0)) return false
  const openedAt = Number(account.breaker?.openedAt || 0)
  return now - openedAt >= Number(probeMs)
}

/** 进入半开：允许后续请求尝试一次，成功则恢复 ok，失败则重新熔断。 */
export function markHalfOpen(account, now = Date.now()) {
  if (!account || account.status !== 'circuit_open') return false
  account.status = 'circuit_half_open'
  account.halfOpenAt = now
  return true
}

export function noteAccountSuccess(account, now = Date.now()) {
  if (!account) return
  if (account.failStreak) account.failStreak = 0
  if (account.status === 'circuit_half_open') {
    account.status = account.quota?.exceeded ? 'quota_exhausted' : 'ok'
    account.breaker = null
    account.circuitResetAt = now
  }
}

/** 人工确认后重新启用：恢复为 ok（除非额度本来就已耗尽），清空连续失败计数与熔断信息 */
export function resetAccountCircuit(account, now = Date.now()) {
  if (!account) return
  account.status = account.quota?.exceeded ? 'quota_exhausted' : 'ok'
  account.failStreak = 0
  account.breaker = null
  account.circuitResetAt = now
}
