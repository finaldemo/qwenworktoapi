// 日志增量索引：把「每次请求都全量读 + parse 日志」换成「只读新增字节」。
//
// 背景：面板概览每 30 秒拉一次 /admin/api/stats 与 /admin/api/usage，旧实现每次都
// readFileSync 全部轮转文件再逐行 JSON.parse。日志涨到 50MB 时单次约 400ms 同步阻塞，
// 面板开着就等于每小时阻塞事件循环近一分钟（实测）。
//
// 这里维护按天 / 按小时的聚合桶 + 最近日志环形缓冲：
//   · refresh() 只读每个文件「上次 offset 之后」的新字节（按完整行切分）
//   · 文件变小 / inode 变化（轮转）时整体重建一次（轮转本身很罕见）
//   · 内存只保留聚合结果 + 最近 maxRecent 条 + 最近 maxSamples 个延迟采样
import { closeSync, existsSync, openSync, readSync, statSync } from 'node:fs'
import { StringDecoder } from 'node:string_decoder'

import {
  DEFAULT_TZ_OFFSET_MIN, entryKind, entryTokens, isUsageEntry, localDayKey,
} from './usage.mjs'

const HOUR = 3_600_000
const DAY = 86_400_000

function newBucket() {
  return { n: 0, err: 0, tokens: 0, tokensIn: 0, tokensOut: 0, msSum: 0, msN: 0, ttftSum: 0, ttftN: 0 }
}

function addPoint(bucket, { tokens, ms, ttft, isErr }) {
  bucket.n++
  if (isErr) bucket.err++
  bucket.tokens += tokens.total
  bucket.tokensIn += tokens.input
  bucket.tokensOut += tokens.output
  if (ms > 0) { bucket.msSum += ms; bucket.msN++ }
  if (ttft > 0) { bucket.ttftSum += ttft; bucket.ttftN++ }
}

function withAvg(bucket) {
  return {
    ...bucket,
    avgMs: bucket.msN ? Math.round(bucket.msSum / bucket.msN) : 0,
    ttftAvg: bucket.ttftN ? Math.round(bucket.ttftSum / bucket.ttftN) : 0,
  }
}

function bump(map, name, point) {
  let bucket = map.get(name)
  if (!bucket) { bucket = newBucket(); map.set(name, bucket) }
  addPoint(bucket, point)
}

function newDay() {
  return { total: newBucket(), byModel: new Map(), byKey: new Map(), byAccount: new Map(), byKind: new Map() }
}

function newHour() {
  return { n: 0, err: 0, msSum: 0, msN: 0, tokens: 0, tokensIn: 0, tokensOut: 0, byModel: new Map(), byAccount: new Map() }
}

function p95(list) {
  if (!list.length) return 0
  const sorted = [...list].sort((a, b) => a - b)
  return sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.95))]
}

/**
 * @param {{files?: string[], maxRecent?: number, maxSamples?: number}} options
 *   files 按「旧 → 新」顺序给出（logs.jsonl.5 … logs.jsonl.1, logs.jsonl）
 */
export class LogIndex {
  constructor({ files = [], maxRecent = 2000, maxSamples = 10_000 } = {}) {
    this.files = files
    this.maxRecent = maxRecent
    this.maxSamples = maxSamples
    this._reset()
  }

  _reset() {
    this.states = new Map()
    this.days = new Map()
    this.hours = new Map()
    this.recent = []
    this.samples = []
  }

  /** 读增量；返回是否发生了重建（便于测试断言） */
  refresh() {
    let rebuilt = false
    for (let round = 0; round < 3; round++) {
      let needRebuild = false
      for (const file of this.files) {
        if (!existsSync(file)) continue
        try {
          if (this._readDelta(file)) needRebuild = true
        } catch {
          // 读失败（被删除 / 权限）就当没有这个文件，别让统计接口 500
        }
      }
      if (!needRebuild) return rebuilt
      this._reset()
      rebuilt = true
    }
    return rebuilt
  }

  /** @returns {boolean} 是否需要整体重建（文件被轮转/截断） */
  _readDelta(file) {
    let stat
    try { stat = statSync(file) } catch { return false }
    const state = this.states.get(file)
    if (state && (state.ino !== stat.ino || stat.size < state.offset)) return true
    const next = state || { ino: stat.ino, offset: 0, carry: '', decoder: new StringDecoder('utf8') }
    next.ino = stat.ino
    if (stat.size <= next.offset) { this.states.set(file, next); return false }
    const fd = openSync(file, 'r')
    try {
      while (next.offset < stat.size) {
        const length = Math.min(1 << 20, stat.size - next.offset)
        const buf = Buffer.allocUnsafe(length)
        const read = readSync(fd, buf, 0, length, next.offset)
        if (read <= 0) break
        next.offset += read
        this._consume(next, next.decoder.write(buf.subarray(0, read)))
      }
    } finally {
      closeSync(fd)
    }
    this.states.set(file, next)
    return false
  }

  _consume(state, text) {
    const parts = (state.carry + text).split('\n')
    state.carry = parts.pop()
    for (const line of parts) {
      if (!line.trim()) continue
      let entry
      try { entry = JSON.parse(line) } catch { continue }
      this.ingest(entry)
    }
  }

  /** 实时入账（也给单测用）：等价于把一条日志灌进索引 */
  ingest(entry) {
    if (!entry || typeof entry !== 'object') return
    this.recent.push(entry)
    if (this.recent.length > this.maxRecent) this.recent.splice(0, this.recent.length - this.maxRecent)
    if (!isUsageEntry(entry)) return
    const ts = Number(entry.ts)
    if (!Number.isFinite(ts)) return
    const point = {
      tokens: entryTokens(entry),
      ms: Number(entry.ms) || 0,
      ttft: Number(entry.ttft) || 0,
      isErr: String(entry.type).endsWith('_error'),
    }
    const dayKey = localDayKey(ts)
    let day = this.days.get(dayKey)
    if (!day) { day = newDay(); this.days.set(dayKey, day) }
    addPoint(day.total, point)
    bump(day.byModel, entry.model || 'unknown', point)
    bump(day.byKey, entry.key || '—', point)
    bump(day.byAccount, entry.account || '—', point)
    bump(day.byKind, entryKind(entry), point)

    const hourIndex = Math.floor(ts / HOUR)
    let hour = this.hours.get(hourIndex)
    if (!hour) { hour = newHour(); this.hours.set(hourIndex, hour) }
    hour.n++
    if (point.isErr) hour.err++
    if (point.ms > 0) { hour.msSum += point.ms; hour.msN++ }
    hour.tokens += point.tokens.total
    hour.tokensIn += point.tokens.input
    hour.tokensOut += point.tokens.output
    bump(hour.byModel, entry.model || 'unknown', point)
    bump(hour.byAccount, entry.account || '—', point)

    if (point.ms > 0 || point.ttft > 0) {
      this.samples.push({ ts, ms: point.ms, ttft: point.ttft })
      if (this.samples.length > this.maxSamples) this.samples.splice(0, this.samples.length - this.maxSamples)
    }
    this._prune(ts)
  }

  _prune(now) {
    if (this.days.size > 45) {
      for (const key of this.days.keys()) if (key < localDayKey(now - 45 * DAY)) this.days.delete(key)
    }
    const oldestHour = Math.floor((now - 72 * HOUR) / HOUR)
    for (const key of this.hours.keys()) if (key < oldestHour) this.hours.delete(key)
  }

  recentLogs(n = 100) {
    const count = Math.max(1, Math.min(Number(n) || 100, this.maxRecent))
    return this.recent.slice(-count).reverse()
  }

  /** 与 lib/usage.mjs 的 aggregateUsage 输出保持一致（面板直接消费） */
  usage({ days = 7, now = Date.now(), tzOffsetMin = DEFAULT_TZ_OFFSET_MIN } = {}) {
    const rawDays = Math.trunc(Number(days))
    const span = Number.isFinite(rawDays) ? Math.min(Math.max(rawDays, 1), 30) : 7
    const off = tzOffsetMin * 60_000
    const todayIndex = Math.floor((now + off) / DAY)
    const dayKeys = Array.from({ length: span }, (_, i) =>
      new Date((todayIndex - (span - 1 - i)) * DAY).toISOString().slice(0, 10))
    const todayKey = dayKeys[dayKeys.length - 1]
    const since = (todayIndex - (span - 1)) * DAY - off

    const totals = newBucket()
    const byDay = []
    const byModel = new Map()
    const byKey = new Map()
    const byAccount = new Map()
    const byKind = new Map()

    for (const dayKey of dayKeys) {
      const day = this.days.get(dayKey) || newDay()
      const bucket = withAvg(day.total)
      byDay.push({ day: dayKey, ...bucket })
      // 只有窗口内、且存在于索引里的天才累加，避免把窗口外的数据算进来
      for (const key of ['n', 'err', 'tokens', 'tokensIn', 'tokensOut', 'msSum', 'msN', 'ttftSum', 'ttftN']) {
        totals[key] += day.total[key]
      }
      for (const [name, source] of [[byModel, day.byModel], [byKey, day.byKey], [byAccount, day.byAccount], [byKind, day.byKind]]) {
        for (const [label, bucketValue] of source) {
          let target = name.get(label)
          if (!target) { target = newBucket(); name.set(label, target) }
          for (const key of ['n', 'err', 'tokens', 'tokensIn', 'tokensOut', 'msSum', 'msN', 'ttftSum', 'ttftN']) target[key] += bucketValue[key]
        }
      }
    }

    const byHour = Array.from({ length: 24 }, (_, hour) => {
      const start = (todayIndex * DAY - off) + hour * HOUR
      const bucket = this.hours.get(Math.floor(start / HOUR))
      return {
        hour,
        n: bucket?.n || 0,
        err: bucket?.err || 0,
        tokens: bucket?.tokens || 0,
        tokensIn: bucket?.tokensIn || 0,
        tokensOut: bucket?.tokensOut || 0,
      }
    })

    const windowSamples = this.samples.filter(sample => sample.ts >= since)
    const share = n => (totals.n ? Number((n / totals.n).toFixed(4)) : 0)
    const rows = map => [...map.entries()]
      .map(([name, bucket]) => ({ name, ...withAvg(bucket), share: share(bucket.n) }))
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
      p95Ms: p95(windowSamples.filter(sample => sample.ms > 0).map(sample => sample.ms)),
      ttftP95: p95(windowSamples.filter(sample => sample.ttft > 0).map(sample => sample.ttft)),
      tokens: { total: totals.tokens, input: totals.tokensIn, output: totals.tokensOut },
      byDay,
      byHour,
      byModel: rows(byModel).map(({ name, ...rest }) => ({ model: name, ...rest })),
      byKey: rows(byKey).map(({ name, ...rest }) => ({ key: name, ...rest })),
      byAccount: rows(byAccount).map(({ name, ...rest }) => ({ account: name, ...rest })),
      byKind: rows(byKind).map(({ name, ...rest }) => ({ kind: name, ...rest })),
    }
  }

  /** 概览页：近 24h 按小时 / 按模型 / 按账号 + 今日汇总（与用量页同一口径，含媒体） */
  stats({ now = Date.now(), tzOffsetMin = DEFAULT_TZ_OFFSET_MIN } = {}) {
    const hourStart = now - (now % HOUR)
    const hourly = []
    const byModel = new Map()
    const byAccount = new Map()
    let total = 0, errors = 0, msSum = 0, msN = 0
    let tokens = 0, tokensIn = 0, tokensOut = 0
    for (let i = 23; i >= 0; i--) {
      const start = hourStart - i * HOUR
      const hour = this.hours.get(Math.floor(start / HOUR))
      hourly.push({
        t: start,
        n: hour?.n || 0,
        err: hour?.err || 0,
        ms: hour?.msSum || 0,
        avgMs: hour?.msN ? Math.round(hour.msSum / hour.msN) : 0,
      })
      if (!hour) continue
      total += hour.n
      errors += hour.err
      msSum += hour.msSum
      msN += hour.msN
      tokens += hour.tokens
      tokensIn += hour.tokensIn
      tokensOut += hour.tokensOut
      for (const [name, bucket] of hour.byModel) {
        let item = byModel.get(name)
        if (!item) { item = { model: name, n: 0, err: 0, msSum: 0, msN: 0 }; byModel.set(name, item) }
        item.n += bucket.n; item.err += bucket.err; item.msSum += bucket.msSum; item.msN += bucket.msN
      }
      for (const [name, bucket] of hour.byAccount) {
        let item = byAccount.get(name)
        if (!item) { item = { account: name, n: 0, err: 0 }; byAccount.set(name, item) }
        item.n += bucket.n; item.err += bucket.err
      }
    }

    const off = tzOffsetMin * 60_000
    const todayKey = new Date(now + off).toISOString().slice(0, 10)
    const today = this.days.get(todayKey) || newDay()
    const windowSamples = this.samples.filter(sample => sample.ts >= hourStart - 23 * HOUR)

    return {
      hourly,
      byModel: [...byModel.values()].sort((a, b) => b.n - a.n)
        .map(item => ({ model: item.model, n: item.n, err: item.err, avgMs: item.msN ? Math.round(item.msSum / item.msN) : 0 })),
      byModelToday: [...today.byModel.entries()].map(([model, bucket]) => ({ model, n: bucket.n, err: bucket.err })).sort((a, b) => b.n - a.n),
      byAccount: [...byAccount.values()].sort((a, b) => b.n - a.n),
      today: today.total.n,
      todayErr: today.total.err,
      total,
      errors,
      avgMs: msN ? Math.round(msSum / msN) : 0,
      p95Ms: p95(windowSamples.filter(sample => sample.ms > 0).map(sample => sample.ms)),
      successRate: total ? Number(((total - errors) / total).toFixed(4)) : 1,
      tokens: { total: tokens, input: tokensIn, output: tokensOut },
    }
  }
}
