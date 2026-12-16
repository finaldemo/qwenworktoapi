// 账号 × 上游模型的可用矩阵（affinity）：
// 某些档位在部分账号上会返回「Model is not available for this user」（套餐/权限不包含），
// 这类失败不是账号坏了，也不该每次请求都重试同一个号——记录到矩阵里，按 TTL 过期，
// 之后该模型的选号直接跳过被标记的账号；任何一次成功会清除该格的禁用记录。
// 纯函数、直接修改传入的 matrix 对象（结构：{ [accountId]: { [upstreamModel]: { ok:false, status, error, at } } }）。

const MODEL_UNAVAILABLE_PATTERNS = [
  /model is not available for (this|your) (user|plan|account)/i,
  /not available for (this|your) (user|plan|account)/i,
  /model .* not (available|enabled) for/i,
]

export function isModelUnavailableError(error) {
  if (!error) return false
  const message = String(error.message || error)
  return MODEL_UNAVAILABLE_PATTERNS.some(pattern => pattern.test(message))
}

export function recordModelResult(matrix, accountId, model, { ok = false, status = 0, error = '', now = Date.now() } = {}) {
  if (!matrix || typeof matrix !== 'object' || !accountId || !model) return matrix
  if (ok) {
    const table = matrix[accountId]
    if (table && table[model]) {
      delete table[model]
      if (!Object.keys(table).length) delete matrix[accountId]
    }
    return matrix
  }
  if (!matrix[accountId] || typeof matrix[accountId] !== 'object') matrix[accountId] = {}
  matrix[accountId][model] = {
    ok: false,
    status: Number(status) || 0,
    error: String(error || '').slice(0, 120),
    at: Number(now) || Date.now(),
  }
  return matrix
}

export function isModelBlocked(matrix, accountId, model, { now = Date.now(), ttlMs = 6 * 3600 * 1000 } = {}) {
  const entry = matrix?.[accountId]?.[model]
  if (!entry || entry.ok !== false) return false
  if (Number(ttlMs) > 0 && now - Number(entry.at || 0) > Number(ttlMs)) return false
  return true
}

/** 清理过期条目；ttlMs<=0 表示永不过期（只清理结构为空的账号格） */
export function pruneModelMatrix(matrix, { now = Date.now(), ttlMs = 6 * 3600 * 1000 } = {}) {
  if (!matrix || typeof matrix !== 'object') return 0
  let removed = 0
  for (const accountId of Object.keys(matrix)) {
    const table = matrix[accountId]
    if (!table || typeof table !== 'object') { delete matrix[accountId]; removed++; continue }
    for (const model of Object.keys(table)) {
      if (Number(ttlMs) > 0 && now - Number(table[model]?.at || 0) > Number(ttlMs)) {
        delete table[model]
        removed++
      }
    }
    if (!Object.keys(table).length) { delete matrix[accountId]; removed++ }
  }
  return removed
}
