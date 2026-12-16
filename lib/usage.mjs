// 用量聚合：输入是 logs.jsonl（含轮转文件）里解析后的对象数组，纯函数、可单测。
// 与面板「用量」页一一对应：按日、按小时、按模型、按 Key、按账号、按类型。
const DAY_MS = 86_400_000

/** 面板按北京时间展示；日志 ts 是 UTC 毫秒 */
export const DEFAULT_TZ_OFFSET_MIN = 480
/** 计入用量的日志类型：后台自检（test）不算真实调用 */
export const USAGE_TYPES = Object.freeze(['chat', 'chat_error', 'media', 'media_error'])

export function isUsageEntry(entry) {
  return !!entry && USAGE_TYPES.includes(entry.type)
}

/** 兼容两种日志格式：tokens 是数字（旧）/ usage 是上游原始对象（含 prompt/completion） */
export function entryTokens(entry) {
  const usage = entry?.usage && typeof entry.usage === 'object' ? entry.usage : null
  const total = Number(entry?.tokens ?? usage?.total_tokens ?? 0) || 0
  const input = Number(usage?.prompt_tokens ?? usage?.input_tokens ?? 0) || 0
  const output = Number(usage?.completion_tokens ?? usage?.output_tokens ?? 0) || 0
  return { total, input, output }
}

/** 聊天 / 图片 / 视频 / 音乐 —— 媒体日志带 mediaType，没有的按 media 归类 */
export function entryKind(entry) {
  if (entry?.type === 'chat' || entry?.type === 'chat_error') return 'chat'
  return entry?.mediaType || 'media'
}

export function localDayKey(ts, tzOffsetMin = DEFAULT_TZ_OFFSET_MIN) {
  return new Date(Number(ts) + tzOffsetMin * 60_000).toISOString().slice(0, 10)
}

function newBucket() {
  return { n: 0, err: 0, tokens: 0, tokensIn: 0, tokensOut: 0, msSum: 0, msN: 0, ttftSum: 0, ttftN: 0 }
}
function addTo(bucket, { tokens, ms, ttft, isErr }) {
  bucket.n++
  if (isErr) bucket.err++
  bucket.tokens += tokens.total
  bucket.tokensIn += tokens.input
  bucket.tokensOut += tokens.output
  if (ms > 0) { bucket.msSum += ms; bucket.msN++ }
  if (ttft > 0) { bucket.ttftSum += ttft; bucket.ttftN++ }
}
function avg(bucket) {
  return {
    ...bucket,
    avgMs: bucket.msN ? Math.round(bucket.msSum / bucket.msN) : 0,
    ttftAvg: bucket.ttftN ? Math.round(bucket.ttftSum / bucket.ttftN) : 0,
  }
}

/**
 * @param {Array<object>} entries 日志条目
 * @param {{days?: number, now?: number, tzOffsetMin?: number}} options
 */
export function aggregateUsage(entries, { days = 7, now = Date.now(), tzOffsetMin = DEFAULT_TZ_OFFSET_MIN } = {}) {
  const rawDays = Math.trunc(Number(days))
  const span = Number.isFinite(rawDays) ? Math.min(Math.max(rawDays, 1), 30) : 7
  const off = tzOffsetMin * 60_000
  const todayIndex = Math.floor((now + off) / DAY_MS)
  const dayKeys = Array.from({ length: span }, (_, i) =>
    new Date((todayIndex - (span - 1 - i)) * DAY_MS).toISOString().slice(0, 10))
  const todayKey = dayKeys[dayKeys.length - 1]
  // 第一天本地 00:00 对应的 UTC 毫秒
  const since = (todayIndex - (span - 1)) * DAY_MS - off

  const byDay = new Map(dayKeys.map(day => [day, newBucket()]))
  const byHour = Array.from({ length: 24 }, (_, hour) => ({ hour, n: 0, err: 0, tokens: 0, tokensIn: 0, tokensOut: 0 }))
  const byModel = new Map()
  const byKey = new Map()
  const byAccount = new Map()
  const byKind = new Map()
  const totals = newBucket()
  const latencies = []
  const ttfts = []

  for (const entry of Array.isArray(entries) ? entries : []) {
    if (!isUsageEntry(entry)) continue
    const ts = Number(entry.ts)
    if (!Number.isFinite(ts) || ts < since) continue
    const day = byDay.get(localDayKey(ts, tzOffsetMin))
    if (!day) continue // 时钟偏差导致落在窗口外：丢掉，别污染统计
    const tokens = entryTokens(entry)
    const ms = Number(entry.ms) || 0
    const ttft = Number(entry.ttft) || 0
    const isErr = String(entry.type).endsWith('_error')
    const point = { tokens, ms, ttft, isErr }

    addTo(day, point)
    addTo(totals, point)
    if (ms > 0) latencies.push(ms)
    if (ttft > 0) ttfts.push(ttft)

    const dayKey = localDayKey(ts, tzOffsetMin)
    if (dayKey === todayKey) {
      const hour = new Date(ts + off).getUTCHours()
      byHour[hour].n++
      byHour[hour].tokens += tokens.total
      byHour[hour].tokensIn += tokens.input
      byHour[hour].tokensOut += tokens.output
      if (isErr) byHour[hour].err++
    }

    const modelName = entry.model || 'unknown'
    if (!byModel.has(modelName)) byModel.set(modelName, newBucket())
    addTo(byModel.get(modelName), point)

    const keyName = entry.key || '—'
    if (!byKey.has(keyName)) byKey.set(keyName, newBucket())
    addTo(byKey.get(keyName), point)

    const accountName = entry.account || '—'
    if (!byAccount.has(accountName)) byAccount.set(accountName, newBucket())
    addTo(byAccount.get(accountName), point)

    const kind = entryKind(entry)
    if (!byKind.has(kind)) byKind.set(kind, newBucket())
    addTo(byKind.get(kind), point)
  }

  latencies.sort((a, b) => a - b)
  ttfts.sort((a, b) => a - b)
  const p95 = latencies.length ? latencies[Math.min(latencies.length - 1, Math.floor(latencies.length * 0.95))] : 0
  const ttftP95 = ttfts.length ? ttfts[Math.min(ttfts.length - 1, Math.floor(ttfts.length * 0.95))] : 0
  const share = n => (totals.n ? Number((n / totals.n).toFixed(4)) : 0)
  const rows = map => [...map.entries()]
    .map(([name, bucket]) => ({ name, ...avg(bucket), share: share(bucket.n) }))
    .sort((a, b) => b.n - a.n)

  return {
    days: span,
    since,
    generatedAt: now,
    tzOffsetMin,
    total: totals.n,
    errors: totals.err,
    successRate: totals.n ? Number(((totals.n - totals.err) / totals.n).toFixed(4)) : 1,
    avgMs: totals.msN ? Math.round(totals.msSum / totals.msN) : 0,
    ttftAvg: totals.ttftN ? Math.round(totals.ttftSum / totals.ttftN) : 0,
    p95Ms: p95,
    ttftP95,
    tokens: { total: totals.tokens, input: totals.tokensIn, output: totals.tokensOut },
    byDay: dayKeys.map(day => ({ day, ...avg(byDay.get(day)) })),
    byHour,
    byModel: rows(byModel).map(({ name, ...rest }) => ({ model: name, ...rest })),
    byKey: rows(byKey).map(({ name, ...rest }) => ({ key: name, ...rest })),
    byAccount: rows(byAccount).map(({ name, ...rest }) => ({ account: name, ...rest })),
    byKind: rows(byKind).map(({ name, ...rest }) => ({ kind: name, ...rest })),
  }
}
