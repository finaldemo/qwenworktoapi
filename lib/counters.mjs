// 进程内指标计数器（配合 lib/metrics.mjs 渲染成 Prometheus 文本）。
// 只保留聚合数字，不存请求明细；重启即清零（和历史行为一致）。
const DURATION_BUCKETS = [1, 2, 5, 10, 20, 30, 60, 120, 300, 600]
const TTFT_BUCKETS = [0.25, 0.5, 1, 2, 3, 5, 8, 13, 21, 34, 55]

function histogram(bounds) {
  const counts = new Array(bounds.length).fill(0)
  let count = 0
  let sum = 0
  return {
    observe(seconds) {
      if (!Number.isFinite(seconds) || seconds < 0) return
      count++
      sum += seconds
      for (let i = 0; i < bounds.length; i++) if (seconds <= bounds[i]) { counts[i]++; break }
    },
    snapshot() {
      // 转成累计桶（Prometheus 的 le 是累计语义）
      const cumulative = []
      let running = 0
      for (const value of counts) { running += value; cumulative.push(running) }
      return { bounds: bounds.slice(), counts: cumulative, count, sum }
    },
  }
}

export function createCounters() {
  const duration = histogram(DURATION_BUCKETS)
  const ttft = histogram(TTFT_BUCKETS)
  const errorsByStatus = new Map()
  let chatRequests = 0
  let retries = 0
  let fallbacks = 0
  let persistErrors = 0
  let logDrops = 0
  let queueTimeouts = 0
  return {
    observeChat({ status = 200, durationMs = 0, ttftMs = 0 } = {}) {
      chatRequests++
      const code = String(Number(status) || 0)
      errorsByStatus.set(code, (errorsByStatus.get(code) || 0) + 1)
      duration.observe(Number(durationMs) / 1000)
      if (Number(ttftMs) > 0) ttft.observe(Number(ttftMs) / 1000)
    },
    incRetry() { retries++ },
    incFallback() { fallbacks++ },
    incPersistError() { persistErrors++ },
    incLogDrop(n = 1) { logDrops += Math.max(1, Number(n) || 1) },
    incQueueTimeout() { queueTimeouts++ },
    snapshot() {
      return {
        chatRequests,
        errorsByStatus: [...errorsByStatus.entries()].map(([status, count]) => ({ status, count })),
        duration: duration.snapshot(),
        ttft: ttft.snapshot(),
        retries,
        fallbacks,
        persistErrors,
        logDrops,
        queueTimeouts,
      }
    },
  }
}