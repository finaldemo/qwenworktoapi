import test from 'node:test'
import assert from 'node:assert/strict'

import {
  aggregateUsage, entryTokens, entryKind, isUsageEntry, localDayKey, DEFAULT_TZ_OFFSET_MIN,
} from '../lib/usage.mjs'

// 2026-12-15 12:00 北京时间（UTC 04:00）
const NOON = Date.UTC(2026, 11, 15, 4, 0, 0)

test('日志类型：只统计 chat / media 及其错误，自检(test)不算', () => {
  assert.equal(isUsageEntry({ type: 'chat' }), true)
  assert.equal(isUsageEntry({ type: 'chat_error' }), true)
  assert.equal(isUsageEntry({ type: 'media' }), true)
  assert.equal(isUsageEntry({ type: 'media_error' }), true)
  assert.equal(isUsageEntry({ type: 'test' }), false)
  assert.equal(isUsageEntry({ type: 'retry' }), false)
  assert.equal(isUsageEntry(null), false)
})

test('Token 解析：兼容数字 tokens 与上游 usage 对象', () => {
  assert.deepEqual(entryTokens({ tokens: 120 }), { total: 120, input: 0, output: 0 })
  assert.deepEqual(
    entryTokens({ tokens: 120, usage: { total_tokens: 120, prompt_tokens: 100, completion_tokens: 20 } }),
    { total: 120, input: 100, output: 20 },
  )
  assert.deepEqual(entryTokens({ usage: { input_tokens: 7, output_tokens: 3 } }), { total: 0, input: 7, output: 3 })
  assert.deepEqual(entryTokens({}), { total: 0, input: 0, output: 0 })
  assert.deepEqual(entryTokens(undefined), { total: 0, input: 0, output: 0 })
})

test('按天分桶：本地时区切日、缺的天补零', () => {
  const entries = [
    // 12-15 12:00 北京
    { type: 'chat', ts: NOON, model: 'flash', tokens: 10, ms: 100, usage: { total_tokens: 10, prompt_tokens: 6, completion_tokens: 4 } },
    // 12-14 23:30 北京 = 12-14 15:30 UTC，应落在 12-14
    { type: 'chat', ts: Date.UTC(2026, 11, 14, 15, 30), model: 'flash', tokens: 5, ms: 50 },
    // 12-13 00:30 北京
    { type: 'chat_error', ts: Date.UTC(2026, 11, 12, 16, 30), model: 'pro', ms: 20, error: 'x' },
  ]
  const u = aggregateUsage(entries, { days: 7, now: NOON })
  assert.equal(u.days, 7)
  assert.equal(u.byDay.length, 7, '按天统计必须补齐空白天')
  assert.deepEqual(u.byDay.map(d => d.day), ['2026-12-09', '2026-12-10', '2026-12-11', '2026-12-12', '2026-12-13', '2026-12-14', '2026-12-15'])
  const day = Object.fromEntries(u.byDay.map(d => [d.day, d]))
  assert.equal(day['2026-12-15'].n, 1)
  assert.equal(day['2026-12-14'].n, 1)
  assert.equal(day['2026-12-13'].n, 1)
  assert.equal(day['2026-12-13'].err, 1)
  assert.equal(day['2026-12-12'].n, 0)
  assert.equal(day['2026-12-12'].avgMs, 0)
})

test('总量 / 成功率 / 分位数 / Token 拆分', () => {
  const entries = Array.from({ length: 20 }, (_, i) => ({
    type: i === 0 ? 'chat_error' : 'chat',
    ts: NOON - i * 1000,
    model: 'flash',
    tokens: 100 + i,
    ms: 1000,
    ttft: 200,
    usage: { total_tokens: 100 + i, prompt_tokens: 80, completion_tokens: 20 + i },
    key: 'key-a',
    account: 'acc-1',
  }))
  entries.push({ type: 'media', ts: NOON, model: 'qwen-image', mediaType: 'image', ms: 4000 })
  const u = aggregateUsage(entries, { days: 1, now: NOON })
  assert.equal(u.total, 21)
  assert.equal(u.errors, 1)
  assert.equal(u.successRate, Number(((21 - 1) / 21).toFixed(4)))
  assert.equal(u.avgMs, Math.round((20 * 1000 + 4000) / 21))
  // 21 个样本，P95 取第 20 个（升序），仍是 1000ms；慢的那个不影响 P95
  assert.equal(u.p95Ms, 1000)
  assert.equal(u.ttftAvg, 200)
  assert.equal(u.tokens.input, 20 * 80)
  assert.equal(u.tokens.output, entries.slice(0, 20).reduce((s, e) => s + e.usage.completion_tokens, 0))
  assert.equal(u.tokens.total, u.tokens.input + u.tokens.output)

  const chat = u.byKind.find(k => k.kind === 'chat')
  const image = u.byKind.find(k => k.kind === 'image')
  assert.equal(chat.n, 20)
  assert.equal(image.n, 1)
  assert.equal(chat.share, Number((20 / 21).toFixed(4)))
})

test('按模型/Key/账号排序与占比；小时桶只统计今天', () => {
  const entries = [
    { type: 'chat', ts: NOON, model: 'flash', tokens: 10, ms: 10, key: 'k1', account: 'a1' },
    { type: 'chat', ts: NOON - 3600_000, model: 'flash', tokens: 10, ms: 10, key: 'k1', account: 'a1' },
    { type: 'chat', ts: NOON, model: 'pro', tokens: 30, ms: 30, key: 'k2', account: 'a1' },
    { type: 'chat', ts: NOON - 26 * 3600_000, model: 'pro', tokens: 30, ms: 30, key: 'k2', account: 'a2' },
  ]
  const u = aggregateUsage(entries, { days: 2, now: NOON })
  assert.deepEqual(u.byModel.map(m => m.model), ['flash', 'pro'])
  assert.equal(u.byModel[0].n, 2)
  assert.equal(u.byModel[0].tokens, 20)
  assert.equal(u.byModel[0].share, 0.5)
  assert.deepEqual(u.byKey.map(k => k.key), ['k1', 'k2'])
  assert.deepEqual(u.byAccount.map(a => a.account), ['a1', 'a2'])
  assert.equal(u.byHour[12].n, 2, '今天 12 点两次')
  assert.equal(u.byHour[11].n, 1, '今天 11 点一次')
  assert.equal(u.byHour.reduce((s, h) => s + h.n, 0), 3, '昨天的记录不进入小时桶')
})

test('小时桶带输入/输出拆分（柱状图悬浮提示用）', () => {
  const entries = [
    { type: 'chat', ts: NOON, model: 'flash', tokens: 100, usage: { total_tokens: 100, prompt_tokens: 80, completion_tokens: 20 } },
    { type: 'chat', ts: NOON + 60_000, model: 'flash', tokens: 50, usage: { total_tokens: 50, prompt_tokens: 40, completion_tokens: 10 } },
    { type: 'chat_error', ts: NOON + 120_000, model: 'flash', error: 'boom' },
  ]
  const u = aggregateUsage(entries, { days: 1, now: NOON })
  const hour = u.byHour[12]
  assert.equal(hour.n, 3)
  assert.equal(hour.err, 1)
  assert.equal(hour.tokensIn, 120, '输入 token 不能恒为 0')
  assert.equal(hour.tokensOut, 30)
  assert.equal(hour.tokens, 150)
  assert.equal(hour.tokensIn + hour.tokensOut, hour.tokens)
  // 所有小时桶的入/出之和与全天一致
  const sumIn = u.byHour.reduce((s, h) => s + h.tokensIn, 0)
  const sumOut = u.byHour.reduce((s, h) => s + h.tokensOut, 0)
  assert.equal(sumIn, u.tokens.input)
  assert.equal(sumOut, u.tokens.output)
})

test('窗口外的记录与非法 ts 被忽略；days 夹在 1..30', () => {
  const old = { type: 'chat', ts: NOON - 40 * 86400_000, model: 'x', tokens: 1 }
  const future = { type: 'chat', ts: NOON + 5 * 86400_000, model: 'x', tokens: 1 }
  const broken = { type: 'chat', ts: 'nope', model: 'x', tokens: 1 }
  const u = aggregateUsage([old, future, broken], { days: 7, now: NOON })
  assert.equal(u.total, 0)
  assert.equal(u.successRate, 1)
  assert.equal(u.avgMs, 0)
  assert.equal(aggregateUsage([], { days: 0, now: NOON }).days, 1)
  assert.equal(aggregateUsage([], { days: 99, now: NOON }).days, 30)
  assert.equal(aggregateUsage([], { days: 'abc', now: NOON }).days, 7)
})

test('localDayKey 按给定时区偏移切日', () => {
  const ts = Date.UTC(2026, 11, 14, 16, 30) // 北京 12-15 00:30
  assert.equal(localDayKey(ts), '2026-12-15')
  assert.equal(localDayKey(ts, 0), '2026-12-14')
  assert.equal(DEFAULT_TZ_OFFSET_MIN, 480)
})
