// 每账号在飞请求计数（内存态）。
// 存在两个用途：选号时优先避开已满账号；满员时 acquire 逻辑通过 waitForChange 排队等待释放。
export function createInflight({ limit = 4 } = {}) {
  const counts = new Map()
  const waiters = new Set()
  const max = Math.max(1, Number(limit) || 1)
  const notify = () => {
    for (const waiter of [...waiters]) waiter()
  }
  return {
    limit: max,
    count(id) {
      return counts.get(id) || 0
    },
    /** 该账号是否已达并发上限 */
    busy(id) {
      return (counts.get(id) || 0) >= max
    },
    enter(id) {
      counts.set(id, (counts.get(id) || 0) + 1)
      return counts.get(id)
    },
    leave(id) {
      const next = (counts.get(id) || 1) - 1
      if (next <= 0) counts.delete(id)
      else counts.set(id, next)
      if (next < max) notify()
      return next
    },
    /**
     * 等待任意账号释放一个名额、超时或 signal 中止，三者谁先发生就 resolve。
     * 调用方醒来后需要重新检查 busy()（可能有多个等待者被同时唤醒）。
     */
    waitForChange(timeoutMs, signal) {
      return new Promise(resolve => {
        let settled = false
        let timer = null
        const finish = () => {
          if (settled) return
          settled = true
          if (timer) clearTimeout(timer)
          waiters.delete(finish)
          signal?.removeEventListener('abort', finish)
          resolve()
        }
        waiters.add(finish)
        signal?.addEventListener('abort', finish, { once: true })
        const ms = Math.max(1, Number(timeoutMs) || 1)
        timer = setTimeout(finish, ms)
      })
    },
    waiting() {
      return waiters.size
    },
    size() {
      return counts.size
    },
    snapshot() {
      return Object.fromEntries(counts)
    },
  }
}