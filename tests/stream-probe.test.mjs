// /ready 的真流式自检：缓存、超时、并发去重、失败也缓存。
// 事故背景见 lib/stream-probe.mjs 头注：浅检查全绿但流式链路挂掉时，就绪探针必须能变红。
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createStreamProbe } from '../lib/stream-probe.mjs'

function clock(start = 1_000) {
  let current = start
  return {
    now: () => current,
    advance(ms) { current += ms },
  }
}

const okRun = () => ({ model: 'flash', ms: 12, ttftMs: 8 })

test('自检通过：返回耗时与模型，且不是缓存', async () => {
  const time = clock()
  const probe = createStreamProbe({ run: async () => okRun(), ttlMs: 60_000, timeoutMs: 1_000, now: time.now })
  const result = await probe.check()
  assert.equal(result.ok, true)
  assert.equal(result.model, 'flash')
  assert.equal(result.ms, 12)
  assert.equal(result.ttftMs, 8)
  assert.equal(result.cached, false)
  assert.equal(result.error, '')
})

test('TTL 内复用缓存，过期后重新探测', async () => {
  const time = clock()
  let calls = 0
  const probe = createStreamProbe({
    run: async () => { calls++; return okRun() }, ttlMs: 1_000, timeoutMs: 1_000, now: time.now,
  })
  await probe.check()
  time.advance(500)
  const cached = await probe.check()
  assert.equal(calls, 1, 'TTL 内不能再打上游')
  assert.equal(cached.cached, true)
  assert.equal(cached.ageMs, 500, 'ageMs 要反映结果已放了多久')
  time.advance(600)
  await probe.check()
  assert.equal(calls, 2, '超过 TTL 必须重测')
})

test('force 绕过缓存（/ready?deep=1）', async () => {
  const time = clock()
  let calls = 0
  const probe = createStreamProbe({
    run: async () => { calls++; return okRun() }, ttlMs: 60_000, timeoutMs: 1_000, now: time.now,
  })
  await probe.check()
  const forced = await probe.check({ force: true })
  assert.equal(calls, 2)
  assert.equal(forced.cached, false)
})

test('失败也要缓存：不能每次轮询都去撞上游', async () => {
  const time = clock()
  let calls = 0
  const probe = createStreamProbe({
    run: async () => { calls++; throw new Error('SSE_HEARTBEAT_MS is not defined') },
    ttlMs: 60_000, timeoutMs: 1_000, now: time.now,
  })
  const first = await probe.check()
  assert.equal(first.ok, false)
  assert.equal(first.error, 'SSE_HEARTBEAT_MS is not defined')
  const second = await probe.check()
  assert.equal(calls, 1)
  assert.equal(second.cached, true)
  assert.equal(second.ok, false)
})

test('超时：判失败、错误里带超时、并且 abort 上游请求', async () => {
  let seen = null
  const probe = createStreamProbe({
    // 上游一直不说话，只有被 abort 才会结束（真实场景：一条挂住的 socket）
    run: signal => {
      seen = signal
      return new Promise((_, reject) => {
        signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
      })
    },
    ttlMs: 60_000, timeoutMs: 20,
  })
  // 探测内部的超时计时器是 unref 的；这里留一个 ref 句柄，否则计时器还没响事件循环就空了
  const keepAlive = setTimeout(() => {}, 200)
  try {
    const result = await probe.check()
    assert.equal(result.ok, false)
    assert.match(result.error, /超时/)
    assert.equal(seen.aborted, true, '超时后必须中断上游请求，不能只是不再等')
  } finally {
    clearTimeout(keepAlive)
  }
})

test('QW_READY_PROBE_MS=0：关闭自检后退化成浅检查（返回 null）', async () => {
  let calls = 0
  const probe = createStreamProbe({ run: async () => { calls++; return okRun() }, ttlMs: 0 })
  assert.equal(probe.enabled, false)
  assert.equal(await probe.check(), null)
  assert.equal(calls, 0)
})

test('cacheOnly：/metrics 抓取不能触发探测', async () => {
  const time = clock()
  let calls = 0
  const probe = createStreamProbe({
    run: async () => { calls++; return okRun() }, ttlMs: 1_000, timeoutMs: 1_000, now: time.now,
  })
  assert.equal(await probe.check({ cacheOnly: true }), null, '还没测过就只能返回 null')
  assert.equal(calls, 0)
  await probe.check()
  // 过了 TTL 且只允许读缓存：仍然返回旧结果，不重新探测
  time.advance(5_000)
  const stale = await probe.check({ cacheOnly: true })
  assert.equal(calls, 1)
  assert.equal(stale.ok, true)
  assert.equal(stale.ageMs, 5_000)
})

test('并发轮询共享同一次探测，不叠加请求', async () => {
  let calls = 0
  let release = null
  const probe = createStreamProbe({
    run: () => { calls++; return new Promise(resolve => { release = () => resolve(okRun()) }) },
    ttlMs: 60_000, timeoutMs: 1_000,
  })
  const first = probe.check()
  const second = probe.check()
  await new Promise(resolve => setTimeout(resolve, 5))
  release()
  const [a, b] = await Promise.all([first, second])
  assert.equal(calls, 1, '同一时刻只能有一次探测')
  assert.equal(a.ok, true)
  assert.equal(b.ok, true)
})

// 接线回归：/ready 必须真的跑自检，/metrics 必须只用缓存。
// 谁把这两行改回 readinessCheck()，就绪探针会重新变成“假绿”。
test('接线：/ready 真测、/metrics 只读缓存', () => {
  const server = readFileSync(new URL('../server.mjs', import.meta.url), 'utf8')
  assert.match(server, /readinessCheck\(\{\s*deep: url\.searchParams\.get\('deep'\) === '1'\s*\}\)/, '/ready 必须支持 deep 强制重测')
  assert.match(server, /readinessCheck\(\{\s*cacheOnly: true\s*\}\)/, '/metrics 不能触发上游探测')
  assert.match(server, /createStreamProbe\(/, 'server 必须实例化真流式自检')
})
