import test from 'node:test'
import assert from 'node:assert/strict'
import { createCounters } from '../lib/counters.mjs'
import { renderMetrics } from '../lib/metrics.mjs'

test('counters：聊天计数、错误分布与直方图累计桶', () => {
  const counters = createCounters()
  counters.observeChat({ status: 200, durationMs: 1500, ttftMs: 400 })
  counters.observeChat({ status: 503, durationMs: 61_000 })
  counters.incRetry()
  counters.incRetry()
  counters.incFallback()
  counters.incPersistError()
  counters.incLogDrop(3)

  const snapshot = counters.snapshot()
  assert.equal(snapshot.chatRequests, 2)
  assert.deepEqual(snapshot.errorsByStatus.sort((a, b) => a.status.localeCompare(b.status)), [
    { status: '200', count: 1 },
    { status: '503', count: 1 },
  ])
  assert.equal(snapshot.duration.count, 2)
  assert.equal(Math.round(snapshot.duration.sum), 63)
  // 1.5s 落在 le=2 桶，61s 落在 le=120 桶；累计桶必须单调不减
  assert.equal(snapshot.duration.counts.at(-1), 2)
  for (let i = 1; i < snapshot.duration.counts.length; i++) {
    assert.ok(snapshot.duration.counts[i] >= snapshot.duration.counts[i - 1])
  }
  assert.equal(snapshot.ttft.count, 1)
  assert.equal(snapshot.retries, 2)
  assert.equal(snapshot.fallbacks, 1)
  assert.equal(snapshot.persistErrors, 1)
  assert.equal(snapshot.logDrops, 3)
})

test('metrics：输出 ready、聊天直方图与计数器', () => {
  const counters = createCounters()
  counters.observeChat({ status: 200, durationMs: 1_500, ttftMs: 400 })
  const text = renderMetrics({
    now: 10_000, startedAt: 1_000,
    state: { accounts: [{ id: 'acc-1', access: 'a', status: 'ok', quota: { remaining: 5 } }], keys: [] },
    stats: { total: 3, errors: 1, successRate: 0.66, tokens: { input: 10, output: 20 } },
    inflight: { 'acc-1': 1 }, cooldowns: 2, runtime: { ok: true }, version: '9.9.9',
    shortId: id => String(id).slice(0, 4), counters: counters.snapshot(), ready: true,
  })
  assert.match(text, /qwenwork_ready 1/)
  assert.match(text, /qwenwork_chat_requests_total 1/)
  assert.match(text, /qwenwork_chat_errors_total\{status="200"\} 1/)
  assert.match(text, /qwenwork_chat_duration_seconds_bucket\{le="2"\} 1/)
  assert.match(text, /qwenwork_chat_duration_seconds_count 1/)
  assert.match(text, /qwenwork_chat_ttft_seconds_count 1/)
  assert.match(text, /qwenwork_chat_fallbacks_total 0/)
  assert.match(text, /qwenwork_persist_errors_total 0/)
  assert.match(text, /qwenwork_logs_dropped_total 0/)
})