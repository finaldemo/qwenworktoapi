// 面板登录限速：同一 IP 连续失败 maxFails 次后锁定 lockMs，成功即清零。
export class LoginGuard {
  constructor({ maxFails = 5, lockMs = 60_000, now = Date.now } = {}) {
    this.maxFails = maxFails
    this.lockMs = lockMs
    this.now = now
    this.records = new Map()
  }

  check(ip) {
    const item = this.records.get(ip)
    if (!item) return null
    const remaining = item.lockedUntil - this.now()
    if (remaining > 0) return { retryAfterSec: Math.ceil(remaining / 1000) }
    if (item.lockedUntil && remaining <= 0) {
      // 锁定期满：重新计数
      this.records.delete(ip)
    }
    return null
  }

  fail(ip) {
    const item = this.records.get(ip) ?? { fails: 0, lockedUntil: 0, updatedAt: 0 }
    item.fails += 1
    item.updatedAt = this.now()
    if (item.fails >= this.maxFails) {
      item.lockedUntil = this.now() + this.lockMs
      item.fails = 0
    }
    this.records.set(ip, item)
    return item
  }

  /** 定期清理已过锁定期且没有失败记录的 IP，避免公网部署下 Map 无限增长 */
  sweep() {
    const now = this.now()
    let removed = 0
    for (const [ip, item] of this.records) {
      const idle = !item.lockedUntil || item.lockedUntil <= now
      // 锁定期已过、且最后一次失败在 1 小时前：这条记录没有继续保留的价值
      if (idle && (!item.updatedAt || now - item.updatedAt > 3_600_000)) {
        this.records.delete(ip)
        removed++
      }
    }
    return removed
  }

  success(ip) {
    this.records.delete(ip)
  }
}
