// 环境变量集中解析：类型、范围、默认值都在这里，非法值回退默认并只 warn 一次。
// 目的：不让 `Number(process.env.X)` 的 NaN 悄悄改变行为（例如重试次数变成 0）。
const warned = new Set()

function warnOnce(name, value, fallback, reason) {
  if (warned.has(name)) return
  warned.add(name)
  console.warn(`[qwenwork2api] 环境变量 ${name}=${JSON.stringify(value)} 非法（${reason}），回退 ${JSON.stringify(fallback)}`)
}

export function intEnv(name, value, { fallback, min = Number.MIN_SAFE_INTEGER, max = Number.MAX_SAFE_INTEGER } = {}) {
  if (value === undefined || value === '') return fallback
  const number = Number(value)
  if (!Number.isFinite(number) || number < min || number > max) {
    warnOnce(name, value, fallback, `需要 ${min}~${max} 的整数`)
    return fallback
  }
  return Math.trunc(number)
}

export function boolEnv(value) {
  return /^(1|true|yes|on)$/i.test(String(value ?? '').trim())
}

/**
 * 一次性读出所有可调参数。非法值只影响那一项，不会让启动失败。
 * @param {Record<string, string|undefined>} source
 */
export function readConfig(source = process.env) {
  const port = intEnv('PORT', source.PORT, { fallback: 12345, min: 1, max: 65535 })
  const maxRetries = intEnv('QW_MAX_RETRIES', source.QW_MAX_RETRIES, { fallback: 2, min: 0, max: 10 })
  // 推理模型 + 长上下文时上游可能几十秒才回响应头；45s 会误杀需要 1–3 分钟的真实请求
  const headerTimeoutMs = intEnv('QW_HEADER_TIMEOUT_MS', source.QW_HEADER_TIMEOUT_MS, { fallback: 180_000, min: 1_000, max: 600_000 })
  const streamIdleMs = intEnv('QW_STREAM_IDLE_MS', source.QW_STREAM_IDLE_MS, { fallback: 60_000, min: 1_000, max: 600_000 })
  const modelCooldownMs = intEnv('QW_MODEL_COOLDOWN_MS', source.QW_MODEL_COOLDOWN_MS, { fallback: 60_000, min: 1_000, max: 3_600_000 })
  const maxAccountConcurrency = intEnv('QW_ACCOUNT_MAX_CONCURRENCY', source.QW_ACCOUNT_MAX_CONCURRENCY, { fallback: 4, min: 1, max: 64 })
  const accountQueueTimeoutMs = intEnv('QW_ACCOUNT_QUEUE_TIMEOUT_MS', source.QW_ACCOUNT_QUEUE_TIMEOUT_MS, { fallback: 30_000, min: 0, max: 600_000 })
  const breakerFailures = intEnv('QW_BREAKER_FAILURES', source.QW_BREAKER_FAILURES, { fallback: 5, min: 1, max: 1000 })
  const breakerProbeMs = intEnv('QW_BREAKER_PROBE_MS', source.QW_BREAKER_PROBE_MS, { fallback: 5 * 60_000, min: 0, max: 30 * 24 * 3_600_000 })
  const matrixTtlMs = intEnv('QW_MODEL_MATRIX_TTL_MS', source.QW_MODEL_MATRIX_TTL_MS, { fallback: 6 * 3600_000, min: 0, max: 30 * 24 * 3600_000 })
  const refreshMs = intEnv('REFRESH_MS', source.REFRESH_MS, { fallback: 10 * 60_000, min: 0, max: 24 * 3_600_000 })
  const chatModesSyncMs = intEnv('QW_CHATMODES_SYNC_MS', source.QW_CHATMODES_SYNC_MS, { fallback: 6 * 3_600_000, min: 0, max: 30 * 24 * 3_600_000 })
  const logMaxBytes = intEnv('QW_LOG_MAX_BYTES', source.QW_LOG_MAX_BYTES, { fallback: 10 * 1024 * 1024, min: 64 * 1024, max: 1024 * 1024 * 1024 })
  const logRetentionDays = intEnv('QW_LOG_RETENTION_DAYS', source.QW_LOG_RETENTION_DAYS, { fallback: 30, min: 1, max: 3650 })
  const loginMaxFails = intEnv('QW_LOGIN_MAX_FAILS', source.QW_LOGIN_MAX_FAILS, { fallback: 5, min: 1, max: 1_000 })
  const loginLockMs = intEnv('QW_LOGIN_LOCK_MS', source.QW_LOGIN_LOCK_MS, { fallback: 60_000, min: 1_000, max: 24 * 3_600_000 })
  const shutdownTimeoutMs = intEnv('QW_SHUTDOWN_TIMEOUT_MS', source.QW_SHUTDOWN_TIMEOUT_MS, { fallback: 15_000, min: 1_000, max: 120_000 })
  const sseHeartbeatMs = intEnv('QW_SSE_HEARTBEAT_MS', source.QW_SSE_HEARTBEAT_MS, { fallback: 15_000, min: 0, max: 120_000 })
  // /ready 的真流式自检：TTL 缓存（0 关闭）与单次硬超时
  const readyProbeMs = intEnv('QW_READY_PROBE_MS', source.QW_READY_PROBE_MS, { fallback: 60_000, min: 0, max: 3_600_000 })
  const readyProbeTimeoutMs = intEnv('QW_READY_PROBE_TIMEOUT_MS', source.QW_READY_PROBE_TIMEOUT_MS, { fallback: 6_000, min: 500, max: 60_000 })
  return {
    port,
    host: source.HOST || '0.0.0.0',
    maxRetries,
    headerTimeoutMs,
    streamIdleMs,
    modelCooldownMs,
    maxAccountConcurrency,
    accountQueueTimeoutMs,
    breakerFailures,
    breakerProbeMs,
    matrixTtlMs,
    refreshMs,
    chatModesSyncMs,
    logMaxBytes,
    logRetentionDays,
    loginMaxFails,
    loginLockMs,
    shutdownTimeoutMs,
    sseHeartbeatMs,
    readyProbeMs,
    readyProbeTimeoutMs,
    // 留空则用模型目录里的第一个（多半是 flash 档），避免把探针钉死在某个可能下线的档位
    readyProbeModel: String(source.QW_READY_PROBE_MODEL || '').trim(),
    trustProxy: boolEnv(source.QW_TRUST_PROXY),
    routeStrategy: ['quota', 'latency'].includes(String(source.QW_ROUTE_STRATEGY || '').toLowerCase())
      ? String(source.QW_ROUTE_STRATEGY).toLowerCase()
      : 'quota',
    corsOrigin: source.QW_CORS_ORIGIN || '*',
    metricsToken: source.QW_METRICS_TOKEN || '',
  }
}

/** 测试用：清掉 warn 去重记忆 */
export function resetConfigWarnings() {
  warned.clear()
}
