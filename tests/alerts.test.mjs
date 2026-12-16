// Webhook 告警模块的回归测试（node --test tests/alerts.test.mjs）
// 关注点：不发多余请求、去重冷却、失败不抛错、请求体形状、告警文案包含关键信息。
import test from 'node:test'
import assert from 'node:assert/strict'

import { createAlerter, buildAlertText, formatAlertTime } from '../lib/alerts.mjs'

const HOOK = 'https://example.invalid/webhook/send?access_token=x'

// 假 fetch：记录 (url, init)，默认回 200
function recorder() {
  const calls = []
  const impl = async (url, init) => {
    calls.push({ url, init })
    return { ok: true, status: 200, statusText: 'OK' }
  }
  return { calls, impl }
}

// 可控时钟 + 假 fetch + 错误收集
function setup({ webhookUrl = HOOK, cooldownMs = 60_000, timeoutMs = 5000, fetchImpl, onError } = {}) {
  const clock = { now: 1_700_000_000_000 }
  const errors = []
  const rec = fetchImpl ? null : recorder()
  const alerter = createAlerter({
    webhookUrl,
    cooldownMs,
    timeoutMs,
    now: () => clock.now,
    fetchImpl: fetchImpl ?? rec.impl,
    onError: onError === undefined ? (error, payload) => errors.push({ error, payload }) : onError,
  })
  return { alerter, clock, errors, calls: rec ? rec.calls : [] }
}

test('没有 webhookUrl（含空白串）时返回 disabled，且完全不发请求', async () => {
  const { alerter, calls } = setup({ webhookUrl: '' })
  assert.deepEqual(await alerter.notify({ key: 'k', text: '余额不足' }), { sent: false, reason: 'disabled' })

  const blank = setup({ webhookUrl: '   ' })
  assert.deepEqual(await blank.alerter.notify({ key: 'k', text: '余额不足' }), { sent: false, reason: 'disabled' })

  // 默认参数下也必须安静地 disabled
  assert.deepEqual(await createAlerter().notify({ text: 'x' }), { sent: false, reason: 'disabled' })

  assert.equal(calls.length, 0)
  assert.equal(blank.calls.length, 0)
})

test('text 为空（含纯空白 / 缺省）时返回 empty，且完全不发请求', async () => {
  const { alerter, calls } = setup()
  assert.deepEqual(await alerter.notify({ key: 'k' }), { sent: false, reason: 'empty' })
  assert.deepEqual(await alerter.notify({ key: 'k', text: '' }), { sent: false, reason: 'empty' })
  assert.deepEqual(await alerter.notify({ key: 'k', text: ' \n\t ' }), { sent: false, reason: 'empty' })
  assert.deepEqual(await alerter.notify(), { sent: false, reason: 'empty' })
  assert.equal(calls.length, 0)
  // 空内容不该占用冷却
  assert.deepEqual(alerter.state(), [])
})

test('正常发送一次：sent:true、POST + JSON 头、请求体形状正确', async () => {
  const { alerter, calls } = setup()
  const result = await alerter.notify({
    key: 'account:low:alice',
    text: '余额不足',
    level: 'critical',
    data: { remaining: 12, threshold: 100 },
  })

  assert.deepEqual(result, { sent: true, reason: 'sent' })
  assert.equal(calls.length, 1)

  const { url, init } = calls[0]
  assert.equal(url, HOOK)
  assert.equal(init.method, 'POST')
  assert.equal(init.headers['Content-Type'], 'application/json')
  assert.ok(init.signal instanceof AbortSignal, '应带 AbortController 的 signal')

  const body = JSON.parse(init.body)
  assert.deepEqual(body, {
    msgtype: 'text',
    text: { content: '余额不足' },
    key: 'account:low:alice',
    level: 'critical',
    data: { remaining: 12, threshold: 100 },
    ts: 1_700_000_000_000,
  })
})

test('level / data 用默认值，key 与 ts 来自入参与注入时钟', async () => {
  const { alerter, clock, calls } = setup()
  clock.now = 1_700_000_123_456
  await alerter.notify({ key: 'k', text: '一条告警' })
  const body = JSON.parse(calls[0].init.body)
  assert.equal(body.level, 'warning')
  assert.equal(body.data, null)
  assert.equal(body.ts, 1_700_000_123_456)
})

test('同一 key 冷却内第二次被拦，冷却过后可再发', async () => {
  const { alerter, clock, calls } = setup({ cooldownMs: 1000 })

  assert.equal((await alerter.notify({ key: 'low', text: '余额不足' })).sent, true)
  clock.now += 999
  assert.deepEqual(await alerter.notify({ key: 'low', text: '余额不足' }), { sent: false, reason: 'cooldown' })
  assert.equal(calls.length, 1, '冷却内不得再发请求')

  clock.now += 2 // 越过 1000ms 冷却
  assert.equal((await alerter.notify({ key: 'low', text: '余额不足' })).sent, true)
  assert.equal(calls.length, 2)
})

test('不同 key 互不影响，只拦重复的那一个', async () => {
  const { alerter, calls } = setup()

  assert.equal((await alerter.notify({ key: 'a', text: 'A' })).sent, true)
  assert.equal((await alerter.notify({ key: 'b', text: 'B' })).sent, true)
  assert.deepEqual(await alerter.notify({ key: 'a', text: 'A' }), { sent: false, reason: 'cooldown' })
  assert.equal(calls.length, 2)
  assert.deepEqual(alerter.state().sort(), ['a', 'b'])
})

test('fetchImpl 抛错：不抛出、reason:error、onError 拿到错误与请求体、不占用冷却', async () => {
  const boom = new Error('ECONNREFUSED')
  const calls = []
  let attempt = 0
  const fetchImpl = async (url, init) => {
    calls.push({ url, init })
    attempt++
    if (attempt === 1) throw boom
    return { ok: true, status: 200 }
  }
  const { alerter, errors } = setup({ fetchImpl })

  const result = await alerter.notify({ key: 'chat', text: '连续失败', level: 'error' })
  assert.deepEqual(result, { sent: false, reason: 'error' })
  assert.equal(errors.length, 1)
  assert.equal(errors[0].error, boom)
  assert.equal(errors[0].payload.msgtype, 'text')
  assert.equal(errors[0].payload.text.content, '连续失败')
  assert.equal(errors[0].payload.level, 'error')
  assert.deepEqual(alerter.state(), [], '失败不该记冷却')

  // 失败后立即可重试（同一 key），第二次成功才记冷却
  assert.deepEqual(await alerter.notify({ key: 'chat', text: '连续失败', level: 'error' }), { sent: true, reason: 'sent' })
  assert.equal(calls.length, 2)
  assert.deepEqual(alerter.state(), ['chat'])
})

test('非 2xx（500）：不抛出、reason:error、onError 被调用、不占用冷却', async () => {
  let status = 500
  const fetchImpl = async () => ({ ok: status >= 200 && status < 300, status })
  const { alerter, errors } = setup({ fetchImpl })

  assert.deepEqual(await alerter.notify({ key: 'k', text: '签名组件缺失' }), { sent: false, reason: 'error' })
  assert.equal(errors.length, 1)
  assert.match(String(errors[0].error.message), /500/)
  assert.match(String(errors[0].error.message), /Webhook/)
  assert.deepEqual(alerter.state(), [])

  status = 204
  assert.deepEqual(await alerter.notify({ key: 'k', text: '签名组件缺失' }), { sent: true, reason: 'sent' })
})

test('只给 status 的响应也能判定成功（ok 缺失时看 2xx）', async () => {
  const { alerter } = setup({ fetchImpl: async () => ({ status: 200 }) })
  assert.equal((await alerter.notify({ key: 'k', text: 'x' })).sent, true)
})

test('reset() 清空冷却后同一 key 可以再发，state() 同步变空', async () => {
  const { alerter, calls } = setup()

  await alerter.notify({ key: 'k', text: 'x' })
  assert.deepEqual(alerter.state(), ['k'])
  assert.equal((await alerter.notify({ key: 'k', text: 'x' })).reason, 'cooldown')

  alerter.reset()
  assert.deepEqual(alerter.state(), [])
  assert.equal((await alerter.notify({ key: 'k', text: 'x' })).sent, true)
  assert.equal(calls.length, 2)
})

test('state() 只返回仍在冷却的 key（过期自动清掉）', async () => {
  const { alerter, clock } = setup({ cooldownMs: 1000 })

  await alerter.notify({ key: 'a', text: 'x' })
  await alerter.notify({ key: 'b', text: 'y' })
  assert.deepEqual(alerter.state().sort(), ['a', 'b'])

  clock.now += 1001
  assert.deepEqual(alerter.state(), [])
})

test('timeoutMs 到期用 AbortController 中断卡住的请求，按 error 收场', async () => {
  let seenSignal = null
  const fetchImpl = (url, init) => {
    seenSignal = init.signal
    return new Promise((resolve, reject) => {
      init.signal.addEventListener('abort', () => reject(new Error('aborted by timeout')))
    })
  }
  const { alerter, errors } = setup({ fetchImpl, timeoutMs: 20 })

  const result = await alerter.notify({ key: 'slow', text: 'x' })
  assert.deepEqual(result, { sent: false, reason: 'error' })
  assert.equal(seenSignal.aborted, true)
  assert.equal(errors.length, 1)
  assert.match(String(errors[0].error.message), /aborted/)
})

test('onError 自己抛错也不影响 notify 的返回值', async () => {
  const alerter = createAlerter({
    webhookUrl: HOOK,
    fetchImpl: async () => { throw new Error('网络炸了') },
    onError: () => { throw new Error('onError 也炸了') },
  })
  assert.deepEqual(await alerter.notify({ key: 'k', text: 'x' }), { sent: false, reason: 'error' })
})

test('未提供 key 且文案相同时仍会去重（按 级别 + 首行 兜底）', async () => {
  const { alerter, calls } = setup()
  assert.equal((await alerter.notify({ text: '同一句告警\n第二行' })).sent, true)
  assert.deepEqual(await alerter.notify({ text: '同一句告警\n换了第二行' }), { sent: false, reason: 'cooldown' })
  assert.equal((await alerter.notify({ text: '另一句告警' })).sent, true)
  assert.equal(calls.length, 2)
  assert.deepEqual(alerter.state().sort(), ['warning:另一句告警', 'warning:同一句告警'])
})

// ---- 文案生成 ----

const AT = new Date(2026, 0, 2, 3, 4, 5) // 本地时区构造函数，避开时区差异
const TIME = '2026-01-02 03:04:05'

test('formatAlertTime：补零、24 小时制、非法入参不抛错', () => {
  assert.equal(formatAlertTime(new Date(2026, 10, 9, 8, 7, 6)), '2026-11-09 08:07:06')
  assert.equal(formatAlertTime(new Date(2026, 11, 31, 23, 59, 59)), '2026-12-31 23:59:59')
  assert.match(formatAlertTime(new Date(NaN)), /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/)
  assert.match(formatAlertTime(), /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/)
})

test('buildAlertText：low_balance 包含账号、剩余额度、阈值与本地时间', () => {
  const text = buildAlertText('low_balance', { account: 'alice@example.com', remaining: 12, threshold: 100, time: AT })
  assert.match(text, /【QwenWork 网关告警】余额不足/)
  assert.match(text, /账号：alice@example\.com/)
  assert.match(text, /剩余额度：12（阈值 100）/)
  assert.ok(text.includes(`时间：${TIME}`))
})

test('buildAlertText：quota_exhausted 包含账号与耗尽说明', () => {
  const text = buildAlertText('quota_exhausted', { account: 'bob@example.com', model: 'qwen3.8', remaining: 0, time: AT })
  assert.match(text, /【QwenWork 网关告警】额度耗尽/)
  assert.match(text, /账号：bob@example\.com/)
  assert.match(text, /模型：qwen3\.8/)
  assert.match(text, /额度已耗尽/)
  assert.ok(text.includes(`时间：${TIME}`))
})

test('buildAlertText：chat_errors 包含失败次数与最近错误', () => {
  const text = buildAlertText('chat_errors', { failures: 5, error: '上游返回 HTTP 502', model: 'qwen3.8', time: AT })
  assert.match(text, /【QwenWork 网关告警】连续失败/)
  assert.match(text, /连续失败：5 次/)
  assert.match(text, /最近错误：上游返回 HTTP 502/)
  assert.match(text, /模型：qwen3\.8/)
  assert.ok(text.includes(`时间：${TIME}`))
})

test('buildAlertText：wasm_missing 说明缺哪个组件与期望路径', () => {
  const text = buildAlertText('wasm_missing', { path: 'C:/gw/qoder_auth_wasm_bg.wasm', time: AT })
  assert.match(text, /【QwenWork 网关告警】签名组件缺失/)
  assert.match(text, /qoder_auth_wasm_bg\.wasm/)
  assert.match(text, /期望路径：C:\/gw\/qoder_auth_wasm_bg\.wasm/)
  assert.ok(text.includes(`时间：${TIME}`))
})

test('buildAlertText：test 事件的固定文案', () => {
  const text = buildAlertText('test', { time: AT })
  assert.match(text, /【QwenWork 网关告警】测试告警/)
  assert.match(text, /收到即表示 Webhook 配置可用/)
  assert.ok(text.includes(`时间：${TIME}`))
})

test('buildAlertText：未知事件走通用格式，保留事件名与详情', () => {
  const text = buildAlertText('disk_full', { time: AT, message: '磁盘剩余 1%', host: 'gw-1' })
  assert.match(text, /【QwenWork 网关告警】/)
  assert.match(text, /事件：disk_full/)
  assert.match(text, /详情：磁盘剩余 1%/)
  assert.match(text, /附加信息：.*"host":"gw-1"/)
  assert.ok(text.includes(`时间：${TIME}`))
})

test('buildAlertText：details 缺省 / 非对象也不抛错，且始终带时间行', () => {
  for (const details of [undefined, null, 'x', 42]) {
    const text = buildAlertText('low_balance', details)
    assert.match(text, /【QwenWork 网关告警】余额不足/)
    assert.match(text, /时间：\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}/)
  }
  const noEvent = buildAlertText(undefined, {})
  assert.match(noEvent, /【QwenWork 网关告警】网关通知/)
  assert.match(noEvent, /时间：\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}/)
})

test('buildAlertText 是纯函数：不修改 details，同参数同结果', () => {
  const details = { account: 'a@x', remaining: 12, threshold: 100, time: AT }
  const snapshot = { ...details }
  const first = buildAlertText('low_balance', details)
  const second = buildAlertText('low_balance', details)
  assert.equal(first, second)
  assert.deepEqual(details, snapshot)
})