// 真机冒烟：打真实网关（默认本机）验证聊天三协议与可选媒体，输出 JSON 报告。
// 用法：
//   QW_LIVE_BASE=http://127.0.0.1:12345 QW_LIVE_KEY=sk-qw-... node scripts/live-smoke.mjs
//   QW_LIVE_MEDIA=1 QW_LIVE_IMAGE_MODEL=open-image-2 node scripts/live-smoke.mjs
// 说明：真机验收会真实消耗账号积分，必须由使用者显式提供 Key 与媒体开关；本脚本不在 CI 自动执行。
const BASE = String(process.env.QW_LIVE_BASE || 'http://127.0.0.1:12345').replace(/\/+$/, '')
const KEY = String(process.env.QW_LIVE_KEY || '').trim()
const MODEL = String(process.env.QW_LIVE_MODEL || 'qwenwork-lite')
const TIMEOUT_MS = Number(process.env.QW_LIVE_TIMEOUT_MS || 120_000)

if (!KEY) {
  console.error('[live-smoke] 缺少 QW_LIVE_KEY')
  process.exit(2)
}

const results = []
async function step(name, fn) {
  const t0 = Date.now()
  try {
    const detail = await fn()
    results.push({ name, ok: true, ms: Date.now() - t0, detail })
    console.error(`[live-smoke] ok   ${name} ${Date.now() - t0}ms`)
  } catch (error) {
    results.push({ name, ok: false, ms: Date.now() - t0, error: error.message || String(error) })
    console.error(`[live-smoke] FAIL ${name} ${Date.now() - t0}ms: ${error.message || error}`)
  }
}

const auth = { Authorization: `Bearer ${KEY}`, 'Content-Type': 'application/json' }
async function request(path, options = {}) {
  const response = await fetch(BASE + path, { ...options, signal: AbortSignal.timeout(TIMEOUT_MS) })
  const text = await response.text()
  return { response, text }
}

await step('health', async () => {
  const { response, text } = await request('/health')
  if (!response.ok) throw new Error(`HTTP ${response.status}: ${text.slice(0, 200)}`)
  return JSON.parse(text)
})

await step('ready?deep=1', async () => {
  const { response, text } = await request('/ready?deep=1', { headers: { Authorization: `Bearer ${KEY}` } })
  const body = JSON.parse(text)
  if (!response.ok || !body.ok) throw new Error(`not ready: ${text.slice(0, 300)}`)
  return body
})

await step('v1/models', async () => {
  const { response, text } = await request('/v1/models', { headers: auth })
  if (!response.ok) throw new Error(`HTTP ${response.status}`)
  return { count: (JSON.parse(text).data || []).length }
})

await step('chat stream', async () => {
  const { response, text } = await request('/v1/chat/completions', {
    method: 'POST', headers: auth,
    body: JSON.stringify({ model: MODEL, stream: true, messages: [{ role: 'user', content: '只回复 pong' }] }),
  })
  if (!response.ok) throw new Error(`HTTP ${response.status}: ${text.slice(0, 200)}`)
  if (!/data: \[DONE\]/.test(text)) throw new Error('缺少 [DONE]')
  return { chars: text.length }
})

await step('responses non-stream', async () => {
  const { response, text } = await request('/v1/responses', {
    method: 'POST', headers: auth,
    body: JSON.stringify({ model: MODEL, input: '只回复 pong', stream: false }),
  })
  if (!response.ok) throw new Error(`HTTP ${response.status}: ${text.slice(0, 200)}`)
  const body = JSON.parse(text)
  return { text: String(body.output_text || '').slice(0, 40) }
})

await step('anthropic messages', async () => {
  const { response, text } = await request('/v1/messages', {
    method: 'POST', headers: { 'x-api-key': KEY, 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: MODEL, max_tokens: 32, messages: [{ role: 'user', content: '只回复 pong' }] }),
  })
  if (!response.ok) throw new Error(`HTTP ${response.status}: ${text.slice(0, 200)}`)
  const body = JSON.parse(text)
  return { blocks: (body.content || []).length }
})

if (process.env.QW_LIVE_MEDIA === '1') {
  const imageModel = String(process.env.QW_LIVE_IMAGE_MODEL || 'open-image-2')
  await step('image generation', async () => {
    const { response, text } = await request('/v1/images/generations', {
      method: 'POST', headers: auth,
      body: JSON.stringify({ model: imageModel, prompt: 'a red apple on a white background' }),
    })
    if (!response.ok) throw new Error(`HTTP ${response.status}: ${text.slice(0, 200)}`)
    const body = JSON.parse(text)
    return { items: (body.data || []).length }
  })
  const videoModel = String(process.env.QW_LIVE_VIDEO_MODEL || '').trim()
  if (videoModel) {
    await step('video create', async () => {
      const { response, text } = await request('/v1/videos', {
        method: 'POST', headers: auth,
        body: JSON.stringify({ model: videoModel, prompt: 'waves on a beach' }),
      })
      if (!response.ok) throw new Error(`HTTP ${response.status}: ${text.slice(0, 200)}`)
      const body = JSON.parse(text)
      return { id: body.id || body.task_id || '' }
    })
  }
  const musicModel = String(process.env.QW_LIVE_MUSIC_MODEL || '').trim()
  if (musicModel) {
    await step('music create', async () => {
      const { response, text } = await request('/v1/audio/music', {
        method: 'POST', headers: auth,
        body: JSON.stringify({ model: musicModel, prompt: 'calm piano' }),
      })
      if (!response.ok) throw new Error(`HTTP ${response.status}: ${text.slice(0, 200)}`)
      return { chars: text.length }
    })
  }
}

const failed = results.filter(item => !item.ok)
const report = { base: BASE, model: MODEL, at: new Date().toISOString(), ok: failed.length === 0, results }
console.log(JSON.stringify(report, null, 2))
process.exit(failed.length ? 1 : 0)
