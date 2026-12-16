import test from 'node:test'
import assert from 'node:assert/strict'

import { renderMetrics } from '../lib/metrics.mjs'

const stats = {
  total: 10, errors: 2, successRate: 0.8, avgMs: 120, p95Ms: 900, today: 4, todayErr: 1,
  tokens: { input: 1000, output: 200 },
}

test('Prometheus 文本：指标名/类型/标签/数值齐全', () => {
  const text = renderMetrics({
    now: 10_000, startedAt: 4_000, stats,
    state: {
      accounts: [
        { id: 'a1', access: 't', status: 'ok', quota: { remaining: 1567 } },
        { id: 'a2', status: 'quota_exhausted' },
      ],
      keys: [{ id: 'k1' }, { id: 'k2', disabled: true }],
    },
    inflight: { a1: 2 },
    cooldowns: 3,
    runtime: { ok: true },
    version: '1.0.0',
    shortId: id => 'acct-' + id,
  })
  assert.match(text, /# TYPE qwenwork_gateway_up gauge/)
  assert.match(text, /qwenwork_gateway_up 1/)
  assert.match(text, /qwenwork_gateway_info\{version="1\.0\.0",wasm="1"\} 1/)
  assert.match(text, /qwenwork_uptime_seconds 6/)
  assert.match(text, /qwenwork_accounts_total 2/)
  assert.match(text, /qwenwork_accounts_ready 1/)
  assert.match(text, /qwenwork_accounts_quota_exhausted 1/)
  assert.match(text, /qwenwork_account_quota_remaining\{account="acct-a1"\} 1567/)
  assert.match(text, /qwenwork_keys_total 2/)
  assert.match(text, /qwenwork_keys_disabled 1/)
  assert.match(text, /qwenwork_inflight_requests 2/)
  assert.match(text, /qwenwork_inflight_per_account\{account="acct-a1"\} 2/)
  assert.match(text, /qwenwork_model_cooldowns 3/)
  assert.match(text, /qwenwork_requests_24h 10/)
  assert.match(text, /qwenwork_errors_24h 2/)
  assert.match(text, /qwenwork_latency_p95_ms 900/)
  assert.match(text, /qwenwork_tokens_24h\{kind="input"\} 1000/)
  assert.match(text, /qwenwork_tokens_24h\{kind="output"\} 200/)
  assert.ok(text.endsWith('\n'))
})

test('Prometheus 文本：按模型/Key 的当日明细与排队等待者', () => {
  const text = renderMetrics({
    now: 1, startedAt: 1, stats: {}, state: { accounts: [], keys: [] },
    inflight: {}, cooldowns: 0, runtime: { ok: true }, version: 'x', queueWaiters: 3,
    breakdown: {
      byModel: [{ model: 'flash', n: 10, err: 1, avgMs: 120, tokens: 999 }, { model: 'pro', n: 2, err: 0, avgMs: 50, tokens: 10 }],
      byKey: [{ key: 'team "a"', n: 12, err: 1, avgMs: 100, tokens: 1009 }],
    },
  })
  assert.match(text, /qwenwork_account_queue_waiters 3/)
  assert.match(text, /qwenwork_model_requests_today\{model="flash"\} 10/)
  assert.match(text, /qwenwork_model_errors_today\{model="flash"\} 1/)
  assert.match(text, /qwenwork_model_avg_ms_today\{model="pro"\} 50/)
  assert.match(text, /qwenwork_model_tokens_today\{model="flash"\} 999/)
  assert.match(text, /qwenwork_key_requests_today\{key="team \\"a\\""\} 12/)
})

test('Prometheus 文本：label 里的引号/反斜杠会被转义，避免破坏格式', () => {
  const text = renderMetrics({
    now: 1, startedAt: 1, stats,
    state: { accounts: [{ id: 'a"b\\c', status: 'ok', quota: { remaining: 1 } }], keys: [] },
    inflight: {}, cooldowns: 0, runtime: { ok: false }, version: 'x', shortId: id => id,
  })
  assert.match(text, /account="a\\"b\\\\c"/)
  assert.match(text, /wasm="0"/)
})
