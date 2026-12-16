// Prometheus 文本格式（无依赖）。纯函数，便于单测与面板外复用。
// 只暴露聚合值 + 账号短哈希，不暴露邮箱、Key、token。

const escapeLabel = value => String(value).replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n')

function label(name, value) {
  return value === undefined || value === null || value === '' ? '' : `{${name}="${escapeLabel(value)}"}`
}

/**
 * @param {object} input
 * @param {number} input.now 当前时间戳
 * @param {number} input.startedAt 进程启动时间戳
 * @param {object} input.state 网关状态（accounts / keys）
 * @param {object} input.stats logIndex.stats() 的结果
 * @param {object} input.inflight inflight.snapshot()
 * @param {number} input.cooldowns 冷却条目数
 * @param {object} input.runtime runtimeInfo()
 * @param {string} input.version 应用版本
 * @param {object} input.accounts 账号数组（用 shortId 做标签）
 * @param {(id: string) => string} input.shortId 账号短标识
 * @param {object|null} input.stream 真流式自检结果（/ready 的 stream 字段），null 表示没做过/已关闭
 * @param {object|null} input.storage 持久层信息 storeInfo()（mode / documents / bytes）
 */
export function renderMetrics(input) {
  const {
    now = Date.now(), startedAt = now, state = {}, stats = {}, inflight = {},
    cooldowns = 0, runtime = {}, version = '', shortId = id => String(id),
    counters = null, ready: readyState = true, stream = null, storage = null,
    queueWaiters = 0, breakdown = null,
  } = input
  const accounts = Array.isArray(state.accounts) ? state.accounts : []
  const keys = Array.isArray(state.keys) ? state.keys : []
  const lines = []
  const metric = (name, type, help) => lines.push(`# HELP ${name} ${help}`, `# TYPE ${name} ${type}`)
  const sample = (name, value, labels = '') => lines.push(`${name}${labels} ${Number.isFinite(value) ? value : 0}`)

  metric('qwenwork_gateway_up', 'gauge', '网关进程是否存活（恒为 1）')
  sample('qwenwork_gateway_up', 1)

  metric('qwenwork_gateway_info', 'gauge', '版本与签名组件状态')
  lines.push(`qwenwork_gateway_info{version="${escapeLabel(version)}",wasm="${runtime.ok ? 1 : 0}"} 1`)

  metric('qwenwork_uptime_seconds', 'gauge', '进程运行秒数')
  sample('qwenwork_uptime_seconds', Math.max(0, Math.round((now - startedAt) / 1000)))

  if (storage) {
    metric('qwenwork_storage_mode', 'gauge', '持久层模式（sqlite / json）')
    lines.push(`qwenwork_storage_mode{mode="${escapeLabel(storage.mode || 'json')}"} 1`)
    metric('qwenwork_storage_documents', 'gauge', 'SQLite 中的文档数（JSON 模式为 0）')
    sample('qwenwork_storage_documents', storage.documents ?? 0)
    metric('qwenwork_storage_bytes', 'gauge', 'SQLite 数据库大小（字节）')
    sample('qwenwork_storage_bytes', storage.bytes ?? 0)
    metric('qwenwork_log_archive_rows', 'gauge', 'SQLite 日志归档表中的行数')
    sample('qwenwork_log_archive_rows', storage.logRows ?? 0)
  }

  metric('qwenwork_accounts_total', 'gauge', '账号总数')
  sample('qwenwork_accounts_total', accounts.length)

  const ready = accounts.filter(a => a && a.access && !a.claimOnly && a.status !== 'quota_exhausted' && a.status !== 'circuit_open').length
  metric('qwenwork_accounts_ready', 'gauge', '当前可用于聊天的账号数')
  sample('qwenwork_accounts_ready', ready)

  metric('qwenwork_accounts_quota_exhausted', 'gauge', '额度被判定耗尽的账号数')
  sample('qwenwork_accounts_quota_exhausted', accounts.filter(a => a?.status === 'quota_exhausted').length)

  metric('qwenwork_accounts_circuit_open', 'gauge', '熔断停用中的账号数')
  sample('qwenwork_accounts_circuit_open', accounts.filter(a => a?.status === 'circuit_open').length)

  metric('qwenwork_account_quota_remaining', 'gauge', '各账号剩余额度（按短标识）')
  for (const account of accounts) {
    const remaining = Number(account?.quota?.remaining)
    if (Number.isFinite(remaining)) sample('qwenwork_account_quota_remaining', remaining, label('account', shortId(account.id || account.uid || '')))
  }

  metric('qwenwork_keys_total', 'gauge', 'API Key 总数')
  sample('qwenwork_keys_total', keys.length)

  metric('qwenwork_keys_disabled', 'gauge', '已禁用的 API Key 数')
  sample('qwenwork_keys_disabled', keys.filter(key => key?.disabled).length)

  const inFlight = Object.values(inflight).reduce((sum, n) => sum + Number(n || 0), 0)
  metric('qwenwork_inflight_requests', 'gauge', '在飞的上游请求数')
  sample('qwenwork_inflight_requests', inFlight)
  metric('qwenwork_inflight_per_account', 'gauge', '每账号在飞请求数')
  for (const [id, count] of Object.entries(inflight)) sample('qwenwork_inflight_per_account', count, label('account', shortId(id)))

  metric('qwenwork_model_cooldowns', 'gauge', '处于冷却的「账号 × 模型」条目数')
  sample('qwenwork_model_cooldowns', cooldowns)

  metric('qwenwork_account_queue_waiters', 'gauge', '正在排队等待账号并发名额的请求数')
  sample('qwenwork_account_queue_waiters', queueWaiters || 0)

  // 按模型 / 按 Key 的当日明细（来自日志索引聚合，标签为模型 id / Key 名称）
  if (breakdown) {
    const dims = [
      ['model', 'qwenwork_model', '模型', breakdown.byModel || []],
      ['key', 'qwenwork_key', 'Key', breakdown.byKey || []],
    ]
    for (const [field, prefix, labelName, rows] of dims) {
      metric(`${prefix}_requests_today`, 'gauge', `今日按${labelName}的调用数`)
      metric(`${prefix}_errors_today`, 'gauge', `今日按${labelName}的失败数`)
      metric(`${prefix}_avg_ms_today`, 'gauge', `今日按${labelName}的平均耗时（毫秒）`)
      metric(`${prefix}_tokens_today`, 'gauge', `今日按${labelName}的 token 用量`)
      for (const row of rows) {
        const name = row[field] === undefined || row[field] === null ? '' : String(row[field])
        const labels = label(field, name || 'unknown')
        sample(`${prefix}_requests_today`, row.n ?? 0, labels)
        sample(`${prefix}_errors_today`, row.err ?? 0, labels)
        sample(`${prefix}_avg_ms_today`, row.avgMs ?? 0, labels)
        sample(`${prefix}_tokens_today`, row.tokens ?? 0, labels)
      }
    }
  }

  metric('qwenwork_requests_24h', 'gauge', '近 24 小时调用数（含媒体）')
  sample('qwenwork_requests_24h', stats.total ?? 0)

  metric('qwenwork_errors_24h', 'gauge', '近 24 小时失败调用数')
  sample('qwenwork_errors_24h', stats.errors ?? 0)

  metric('qwenwork_success_rate_24h', 'gauge', '近 24 小时成功率（0..1）')
  sample('qwenwork_success_rate_24h', stats.successRate ?? 1)

  metric('qwenwork_latency_p95_ms', 'gauge', '近 24 小时 P95 延迟（毫秒）')
  sample('qwenwork_latency_p95_ms', stats.p95Ms ?? 0)

  metric('qwenwork_latency_avg_ms', 'gauge', '近 24 小时平均延迟（毫秒）')
  sample('qwenwork_latency_avg_ms', stats.avgMs ?? 0)

  metric('qwenwork_tokens_24h', 'gauge', '近 24 小时 token 用量')
  sample('qwenwork_tokens_24h', stats.tokens?.input ?? 0, label('kind', 'input'))
  sample('qwenwork_tokens_24h', stats.tokens?.output ?? 0, label('kind', 'output'))

  metric('qwenwork_today_requests', 'gauge', '今日调用数')
  sample('qwenwork_today_requests', stats.today ?? 0)
  metric('qwenwork_today_errors', 'gauge', '今日失败调用数')
  sample('qwenwork_today_errors', stats.todayErr ?? 0)

  metric('qwenwork_ready', 'gauge', '是否就绪（签名组件可用且有可用账号）')
  sample('qwenwork_ready', readyState ? 1 : 0)

  if (stream) {
    metric('qwenwork_stream_probe_ok', 'gauge', '最近一次真流式自检是否通过（1/0）')
    sample('qwenwork_stream_probe_ok', stream.ok ? 1 : 0)
    metric('qwenwork_stream_probe_age_seconds', 'gauge', '距最近一次真流式自检的秒数')
    sample('qwenwork_stream_probe_age_seconds', Math.max(0, Math.round(Number(stream.ageMs ?? 0) / 1000)))
    metric('qwenwork_stream_probe_duration_ms', 'gauge', '最近一次真流式自检耗时（毫秒）')
    sample('qwenwork_stream_probe_duration_ms', Number(stream.ms ?? 0))
  }

  if (counters) {
    const renderHistogram = (name, help, histogram) => {
      if (!histogram) return
      metric(name, 'histogram', help)
      for (let i = 0; i < histogram.bounds.length; i++) {
        lines.push(`${name}_bucket{le="${histogram.bounds[i]}"} ${histogram.counts[i] || 0}`)
      }
      lines.push(`${name}_bucket{le="+Inf"} ${histogram.count}`)
      sample(`${name}_sum`, histogram.sum)
      sample(`${name}_count`, histogram.count)
    }
    metric('qwenwork_chat_requests_total', 'counter', '经网关的聊天类请求数')
    sample('qwenwork_chat_requests_total', counters.chatRequests ?? 0)
    metric('qwenwork_chat_errors_total', 'counter', '按最终状态码统计的聊天类请求数')
    for (const item of counters.errorsByStatus || []) sample('qwenwork_chat_errors_total', item.count, label('status', item.status))
    renderHistogram('qwenwork_chat_duration_seconds', '聊天请求总耗时（秒）', counters.duration)
    renderHistogram('qwenwork_chat_ttft_seconds', '首字延迟（秒）', counters.ttft)
    metric('qwenwork_chat_retries_total', 'counter', '上游换号重试次数')
    sample('qwenwork_chat_retries_total', counters.retries ?? 0)
    metric('qwenwork_chat_fallbacks_total', 'counter', '模型降级次数')
    sample('qwenwork_chat_fallbacks_total', counters.fallbacks ?? 0)
    metric('qwenwork_persist_errors_total', 'counter', 'JSON 落盘失败次数')
    sample('qwenwork_persist_errors_total', counters.persistErrors ?? 0)
    metric('qwenwork_logs_dropped_total', 'counter', '日志队列溢出丢弃条数')
    sample('qwenwork_logs_dropped_total', counters.logDrops ?? 0)
    metric('qwenwork_account_queue_timeouts_total', 'counter', '账号并发排队超时次数')
    sample('qwenwork_account_queue_timeouts_total', counters.queueTimeouts ?? 0)
  }

  return lines.join('\n') + '\n'
}
