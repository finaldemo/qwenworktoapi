import test from 'node:test'
import assert from 'node:assert/strict'
import { boolEnv, intEnv, readConfig, resetConfigWarnings } from '../lib/config.mjs'

test('intEnv：合法值取整，非法值回退默认且只警告一次', () => {
  resetConfigWarnings()
  const warnings = []
  const original = console.warn
  console.warn = message => warnings.push(message)
  try {
    assert.equal(intEnv('X', '5', { fallback: 1 }), 5)
    assert.equal(intEnv('X', '5.9', { fallback: 1 }), 5)
    assert.equal(intEnv('X', 'abc', { fallback: 7 }), 7)
    assert.equal(intEnv('X', '-1', { fallback: 7, min: 0 }), 7)
    assert.equal(intEnv('X', '101', { fallback: 7, max: 100 }), 7)
    assert.equal(intEnv('X', '', { fallback: 7 }), 7)
    assert.equal(intEnv('X', undefined, { fallback: 7 }), 7)
  } finally {
    console.warn = original
  }
  assert.equal(warnings.length, 1, '同一变量只警告一次（后续非法值只回退，不再刷屏）')
})

test('boolEnv：常见真值', () => {
  for (const value of ['1', 'true', 'TRUE', 'yes', 'on']) assert.equal(boolEnv(value), true)
  for (const value of ['0', 'false', '', undefined, 'nope']) assert.equal(boolEnv(value), false)
})

test('readConfig：默认值与非法值回退', () => {
  resetConfigWarnings()
  const config = readConfig({})
  assert.equal(config.port, 12345)
  assert.equal(config.maxRetries, 2)
  assert.equal(config.headerTimeoutMs, 180000)
  assert.equal(config.streamIdleMs, 60000)
  assert.equal(config.maxAccountConcurrency, 4)
  assert.equal(config.refreshMs, 600000)
  assert.equal(config.sseHeartbeatMs, 15000)
  assert.equal(config.trustProxy, false)
  assert.equal(config.corsOrigin, '*')
  assert.equal(config.breakerFailures, 5)
  assert.equal(config.breakerProbeMs, 300000)
  assert.equal(config.matrixTtlMs, 21600000)
  assert.equal(config.routeStrategy, 'quota')

  const custom = readConfig({
    PORT: '5000', QW_MAX_RETRIES: '0', QW_HEADER_TIMEOUT_MS: '9000', QW_STREAM_IDLE_MS: '9000',
    QW_ACCOUNT_MAX_CONCURRENCY: '8', REFRESH_MS: '0', QW_SSE_HEARTBEAT_MS: '0', QW_TRUST_PROXY: 'true',
    QW_CORS_ORIGIN: 'https://example.com', QW_METRICS_TOKEN: 'secret',
    QW_BREAKER_FAILURES: '9', QW_BREAKER_PROBE_MS: '0', QW_ROUTE_STRATEGY: 'LATENCY',
  })
  assert.equal(custom.port, 5000)
  assert.equal(custom.maxRetries, 0)
  assert.equal(custom.refreshMs, 0)
  assert.equal(custom.sseHeartbeatMs, 0)
  assert.equal(custom.trustProxy, true)
  assert.equal(custom.corsOrigin, 'https://example.com')
  assert.equal(custom.metricsToken, 'secret')
  assert.equal(custom.breakerFailures, 9)
  assert.equal(custom.breakerProbeMs, 0)
  assert.equal(custom.routeStrategy, 'latency')
  assert.equal(readConfig({ QW_ROUTE_STRATEGY: 'bogus' }).routeStrategy, 'quota')
})
