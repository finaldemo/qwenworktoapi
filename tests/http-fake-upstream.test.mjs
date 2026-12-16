// HTTP 级假上游端到端测试：真实起 server.mjs 子进程，QWENWORK_GATEWAY 指向本地假上游，
// 通过 `--import tests/fake-signer.mjs` 预加载签名器桩（绕开 wasm），覆盖聊天三协议真流式、
// 429 换号重试、降级链、媒体生图提交与轮询、就绪探针。
import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import net from 'node:net'
import { spawn } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const KEY = 'sk-e2e-key'
const PASSWORD = 'e2e-pass-123'
const NEW_PASSWORD = 'e2e-pass-456'

const rawFetch = globalThis.fetch
globalThis.fetch = (url, options = {}) => rawFetch(url, {
  ...options,
  headers: { connection: 'close', ...(options.headers || {}) },
})

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer()
    server.on('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address()
      server.close(() => resolve(port))
    })
  })
}

async function waitReady(base, timeoutMs = 20_000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    try {
      const response = await fetch(base + '/health')
      if (response.ok) return true
    } catch {}
    await new Promise(resolve => setTimeout(resolve, 150))
  }
  return false
}

function startFakeUpstream() {
  const behavior = { delayMs: 0, rejectAccount: '', rejectAccountStatus: 429, rejectModel: '', content: 'pong', mediaSeq: 0, calls: [] }
  const server = http.createServer(async (req, res) => {
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    const url = new URL(req.url, 'http://x')
    behavior.calls.push({ method: req.method, path: url.pathname, headers: req.headers })
    if (behavior.delayMs > 0) await new Promise(resolve => setTimeout(resolve, behavior.delayMs))
    const sendJson = (status, value) => {
      res.writeHead(status, { 'content-type': 'application/json' })
      res.end(JSON.stringify(value))
    }
    if (req.method === 'POST' && url.pathname === '/algo/api/v2/service/pro/sse/agent_chat_generation') {
      const account = String(req.headers['x-fake-account'] || '')
      const model = String(req.headers['x-fake-model'] || '')
      if (behavior.rejectAccount && account === behavior.rejectAccount) {
        const status = behavior.rejectAccountStatus || 429
        return sendJson(status, { message: status === 401 ? 'unauthorized' : 'rate limit' })
      }
      if (behavior.rejectModel && model === behavior.rejectModel) return sendJson(503, { message: 'model unavailable' })
      const id = 'chatcmpl-e2e'
      const frames = [
        { id, created: 1, choices: [{ index: 0, delta: { role: 'assistant', content: behavior.content }, finish_reason: null }] },
        { id, created: 1, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] },
        { id, created: 1, choices: [], usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 } },
      ]
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      for (const frame of frames) res.write(`data: ${JSON.stringify(frame)}\n\n`)
      res.write('data: [DONE]\n\n')
      return res.end()
    }
    if (req.method === 'POST' && url.pathname === '/api/v2/service/pro/media/generations') {
      const taskId = 'media-' + (++behavior.mediaSeq)
      return sendJson(200, { task_id: taskId, status: 'pending' })
    }
    if (req.method === 'GET' && url.pathname.startsWith('/api/v2/service/pro/media/tasks/')) {
      const taskId = url.pathname.split('/').pop()
      return sendJson(200, {
        id: taskId, status: 'succeeded',
        artifacts: [{ url: `http://127.0.0.1:${server.address().port}/files/x.png` }],
      })
    }
    if (req.method === 'GET' && url.pathname === '/files/x.png') {
      res.writeHead(200, { 'content-type': 'image/png' })
      return res.end(Buffer.from([0x89, 0x50, 0x4e, 0x47]))
    }
    if (url.pathname === '/api/v1/adapter/user/account-context') {
      return sendJson(200, { user: { id: 'u', email: 'a@x' }, plan: { name: 'Free' }, quota: { remaining: 100, total: 100, used: 0 } })
    }
    if (url.pathname === '/api/v1/adapter/user/balance') return sendJson(200, { code: 'ok', data: { balance: 100 } })
    if (url.pathname === '/api/v1/adapter/user/redeem') return sendJson(200, { credits: 5, message: 'redeemed' })
    if (url.pathname === '/api/v1/adapter/user/wallets') return sendJson(200, { code: 'ok', data: { active_wallets: { wallets: [] } } })
    if (url.pathname === '/api/v1/adapter/auth/identities') return sendJson(200, { identities: [] })
    return sendJson(404, { message: 'not found' })
  })
  return new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve({
    server, behavior, base: `http://127.0.0.1:${server.address().port}`,
  })))
}

test('HTTP 端到端（假上游）：三协议真流式、重试、降级、媒体与就绪探针', async t => {
  const fake = await startFakeUpstream()
  t.after(() => new Promise(resolve => fake.server.close(resolve)))

  const dataDir = mkdtempSync(path.join(tmpdir(), 'qw-e2e-'))
  const dummyWasm = path.join(dataDir, 'dummy.wasm')
  writeFileSync(dummyWasm, Buffer.from('0061736d01000000', 'hex'))
  writeFileSync(path.join(dataDir, 'state.json'), JSON.stringify({
    keys: [{ id: 'k-e2e', key: KEY, name: 'e2e', disabled: false }],
    accounts: [
      { id: 'acc-1', uid: 'u1', organizationId: 'org-a', access: 'token-u1', refresh: '', email: 'u1@x', name: 'u1', status: 'ok', quota: { remaining: 200, total: 200, used: 0 }, lastRefresh: Date.now(), createdAt: Date.now() },
      { id: 'acc-2', uid: 'u2', organizationId: 'org-b', access: 'token-u2', refresh: '', email: 'u2@x', name: 'u2', status: 'ok', quota: { remaining: 100, total: 100, used: 0 }, lastRefresh: Date.now(), createdAt: Date.now() },
    ],
    settings: {},
  }))
  const port = await freePort()
  const base = `http://127.0.0.1:${port}`
  const child = spawn(process.execPath, ['--import', pathToFileURL(path.join(ROOT, 'tests', 'fake-signer.mjs')).href, 'server.mjs'], {
    cwd: ROOT,
    env: {
      ...process.env,
      QW_DATA_DIR: dataDir,
      PORT: String(port),
      HOST: '127.0.0.1',
      PANEL_PASSWORD: PASSWORD,
      QWENWORK_GATEWAY: fake.base,
      QWENWORK_WASM_PATH: dummyWasm,
      QW_CHATMODES_SYNC_MS: '0',
      REFRESH_MS: '0',
      QW_GALLERY_SAVE_FILES: 'false',
      QW_MODEL_COOLDOWN_MS: '5000',
      QW_MAX_RETRIES: '1',
      QW_ACCOUNT_MAX_CONCURRENCY: '1',
      QW_ACCOUNT_QUEUE_TIMEOUT_MS: '150',
      QW_LOGIN_MAX_FAILS: '50',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  const stderr = []
  child.stderr.on('data', chunk => stderr.push(String(chunk)))
  child.on('exit', (code, signal) => {
    if (code && code !== 0) process.stderr.write(`[e2e.test] server exited code=${code} signal=${signal}\n${stderr.join('')}\n`)
  })
  t.after(async () => {
    child.kill()
    if (child.exitCode === null) await new Promise(resolve => child.once('exit', resolve))
    rmSync(dataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  })
  assert.ok(await waitReady(base), `服务未能启动：${stderr.join('')}`)

  const chat = (body, headers = {}) => fetch(base + '/v1/chat/completions', {
    method: 'POST',
    headers: { Authorization: `Bearer ${KEY}`, 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify(body),
  })

  await t.test('/health 显示假 wasm 就绪，/ready?deep=1 真流式自检通过', async () => {
    const health = await (await fetch(base + '/health')).json()
    assert.equal(health.wasm, true)
    assert.equal(health.storage.mode, 'sqlite')
    const ready = await fetch(base + '/ready?deep=1')
    assert.equal(ready.status, 200)
    const body = await ready.json()
    assert.equal(body.ok, true)
    assert.equal(body.stream.ok, true)
    assert.ok(fake.behavior.calls.some(call => call.path === '/algo/api/v2/service/pro/sse/agent_chat_generation'))
  })

  await t.test('/v1/chat/completions：流式成功、模型名改回对外别名', async () => {
    const response = await chat({ model: 'qwenwork-advanced', stream: true, messages: [{ role: 'user', content: 'hi' }] })
    assert.equal(response.status, 200)
    const text = await response.text()
    assert.match(text, /"content":"pong"/)
    assert.match(text, /"model":"qwenwork-advanced"/)
    assert.match(text, /data: \[DONE\]/)
    assert.equal(response.headers.get('x-gateway-attempts'), '1')
  })

  await t.test('429 换号重试：第一个账号被限流后自动换到第二个账号', async () => {
    fake.behavior.rejectAccount = 'u1'
    try {
      const response = await chat({ model: 'flash', messages: [{ role: 'user', content: 'hi' }] })
      assert.equal(response.status, 200)
      const body = await response.json()
      assert.equal(body.choices[0].message.content, 'pong')
      assert.equal(response.headers.get('x-gateway-attempts'), '2')
    } finally {
      fake.behavior.rejectAccount = ''
    }
  })

  await t.test('降级链：主模型 503 自动切到备选模型并带 X-Gateway-Fallback', async () => {
    const login = await fetch(base + '/admin/api/login', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ password: PASSWORD }),
    })
    const initial = await login.json()
    const changed = await fetch(base + '/admin/api/password', {
      method: 'POST',
      headers: { Authorization: `Bearer ${initial.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ current: PASSWORD, next: NEW_PASSWORD }),
    })
    const { token } = await changed.json()
    const saved = await fetch(base + '/admin/api/fallbacks', {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ fallbacks: { 'qwen4-max': ['flash'] } }),
    })
    assert.equal(saved.status, 200)
    fake.behavior.rejectModel = 'qwen4-max'
    try {
      const response = await chat({ model: 'qwen4-max', stream: true, messages: [{ role: 'user', content: 'hi' }] })
      assert.equal(response.status, 200)
      assert.equal(response.headers.get('x-gateway-fallback'), 'qwen4-max')
      const text = await response.text()
      assert.match(text, /"content":"pong"/)
    } finally {
      fake.behavior.rejectModel = ''
    }
  })

  await t.test('兑换码：管理面提交到上游，空码返回 400', async () => {
    const login = await fetch(base + '/admin/api/login', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ password: NEW_PASSWORD }),
    })
    const { token } = await login.json()
    const auth = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }
    const ok = await fetch(base + '/admin/api/account/redeem', {
      method: 'POST', headers: auth, body: JSON.stringify({ id: 'acc-2', code: 'GIFT-1' }),
    })
    assert.equal(ok.status, 200)
    const body = await ok.json()
    assert.equal(body.ok, true)
    assert.equal(body.data.credits, 5)
    assert.ok(fake.behavior.calls.some(call => call.path === '/api/v1/adapter/user/redeem'))

    const empty = await fetch(base + '/admin/api/account/redeem', {
      method: 'POST', headers: auth, body: JSON.stringify({ id: 'acc-2', code: '  ' }),
    })
    assert.equal(empty.status, 400)
  })

  await t.test('/v1/responses 真流式：response.completed 带完整文本与 usage', async () => {
    const response = await fetch(base + '/v1/responses', {
      method: 'POST',
      headers: { Authorization: `Bearer ${KEY}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'flash', input: 'hi', stream: true }),
    })
    assert.equal(response.status, 200)
    const text = await response.text()
    assert.match(text, /event: response\.created/)
    assert.match(text, /event: response\.output_text\.delta[\s\S]*pong/)
    assert.match(text, /event: response\.completed[\s\S]*"output_text":"pong"/)
  })

  await t.test('/v1/messages 真流式与 count_tokens：Anthropic 事件序列完整', async () => {
    const response = await fetch(base + '/v1/messages', {
      method: 'POST',
      headers: { 'x-api-key': KEY, 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'flash', max_tokens: 32, stream: true, messages: [{ role: 'user', content: 'hi' }] }),
    })
    assert.equal(response.status, 200)
    const text = await response.text()
    assert.match(text, /event: message_start/)
    assert.match(text, /"type":"text_delta","text":"pong"/)
    assert.match(text, /event: message_delta[\s\S]*"stop_reason":"end_turn"/)
    assert.match(text, /event: message_stop/)
  })

  await t.test('媒体生图：走本地假上游提交 + 轮询，产物地址返回并收录画廊', async () => {
    const before = fake.behavior.calls.filter(call => call.path === '/api/v2/service/pro/media/generations').length
    const response = await fetch(base + '/v1/images/generations', {
      method: 'POST',
      headers: { Authorization: `Bearer ${KEY}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'open-image-2', prompt: 'cat' }),
    })
    assert.equal(response.status, 200)
    const body = await response.json()
    assert.match(body.data[0].url, /\/files\/x\.png$/)
    assert.equal(fake.behavior.calls.filter(call => call.path === '/api/v2/service/pro/media/generations').length, before + 1)
    assert.ok(fake.behavior.calls.some(call => call.path.startsWith('/api/v2/service/pro/media/tasks/')))

    const login = await fetch(base + '/admin/api/login', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ password: NEW_PASSWORD }),
    })
    const { token } = await login.json()
    const gallery = await (await fetch(base + '/admin/api/media/gallery', { headers: { Authorization: `Bearer ${token}` } })).json()
    assert.ok(gallery.items.some(item => item.model === 'qwenwork/open-image-2/generation'))
  })

  await t.test('模型测试的媒体产物轮询完成后自动收录画廊，重复轮询不产生重复记录', async () => {
    const login = await fetch(base + '/admin/api/login', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ password: NEW_PASSWORD }),
    })
    const { token } = await login.json()
    const auth = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }
    const submitted = await fetch(base + '/admin/api/media/submit', {
      method: 'POST', headers: auth,
      body: JSON.stringify({ type: 'image', model: 'open-image-2', prompt: 'panel cat' }),
    })
    assert.equal(submitted.status, 200)
    const { id } = await submitted.json()
    for (let i = 0; i < 2; i++) {
      const task = await (await fetch(base + '/admin/api/media/task?id=' + encodeURIComponent(id), { headers: auth })).json()
      assert.ok(task.artifacts?.[0]?.url, '轮询应返回产物地址')
    }
    const gallery = await (await fetch(base + '/admin/api/media/gallery', { headers: { Authorization: `Bearer ${token}` } })).json()
    const hits = gallery.items.filter(item => item.taskId === id)
    assert.equal(hits.length, 1, '同一任务只应收录一条')
    assert.equal(hits[0].prompt, 'panel cat')

    const logs = await (await fetch(base + '/admin/api/logs?n=100', { headers: { Authorization: `Bearer ${token}` } })).json()
    const mine = logs.logs.filter(item => item.taskId === id)
    const done = mine.filter(item => item.status === 'succeeded')
    assert.equal(done.length, 1, '终态只补写一条完成日志')
    assert.equal(mine.filter(item => item.status === 'pending').length, 1, '提交时有一条 pending 日志')
    assert.equal(done[0].type, 'media')
    assert.ok(done[0].ms >= 0)
  })

  await t.test('每账号并发上限真实生效：账号全忙时排队超时返回 429 account_busy', async () => {
    fake.behavior.delayMs = 450
    try {
      const body = { model: 'qwenwork-advanced', stream: false, messages: [{ role: 'user', content: 'slow' }] }
      const first = chat(body)
      const second = chat(body)
      await new Promise(resolve => setTimeout(resolve, 120))
      const third = await chat(body)
      assert.equal(third.status, 429)
      const payload = await third.json()
      assert.equal(payload.error.code, 'account_busy')
      assert.ok(Number(third.headers.get('retry-after')) >= 1)
      const [r1, r2] = await Promise.all([first, second])
      assert.equal(r1.status, 200)
      assert.equal(r2.status, 200)
      assert.equal((await r1.json()).choices[0].message.content, 'pong')
    } finally {
      fake.behavior.delayMs = 0
    }
  })

  await t.test('账号级熔断：连续 401 自动停用，人工启用后恢复；模型矩阵可查可清', async () => {
    fake.behavior.rejectAccount = 'u1'
    fake.behavior.rejectAccountStatus = 401
    try {
      const body = { model: 'qwenwork-advanced', stream: false, messages: [{ role: 'user', content: 'auth' }] }
      // 每轮先撞 u1（401）再换 u2；QW_MAX_RETRIES=1、阈值默认 5 ⇒ 第 5 轮累计到阈值自动熔断
      for (let i = 0; i < 5; i++) {
        const response = await chat(body)
        assert.equal(response.status, 200, `第 ${i + 1} 次请求应最终由 u2 服务`)
        await response.text()
      }
      const login = await fetch(base + '/admin/api/login', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ password: NEW_PASSWORD }),
      })
      const { token } = await login.json()
      const auth = { Authorization: `Bearer ${token}` }
      const state = await (await fetch(base + '/admin/api/state', { headers: auth })).json()
      const acc1 = state.accounts.find(item => item.id === 'acc-1')
      assert.equal(acc1.status, 'circuit_open')
      assert.ok(acc1.breaker && acc1.breaker.failures >= 5, '熔断信息应记录失败次数')
      const metrics = await (await fetch(base + '/metrics')).text()
      assert.match(metrics, /qwenwork_accounts_circuit_open 1/)

      const matrix = await (await fetch(base + '/admin/api/models/matrix', { headers: auth })).json()
      assert.equal(typeof matrix.matrix, 'object')
      const reset = await fetch(base + '/admin/api/models/matrix/reset', {
        method: 'POST', headers: { ...auth, 'Content-Type': 'application/json' }, body: JSON.stringify({ accountId: 'acc-1' }),
      })
      assert.equal(reset.status, 200)
      assert.equal((await reset.json()).matrix['acc-1'], undefined)

      const enabled = await fetch(base + '/admin/api/account/enable', {
        method: 'POST', headers: { ...auth, 'Content-Type': 'application/json' }, body: JSON.stringify({ id: 'acc-1' }),
      })
      assert.equal(enabled.status, 200)
      assert.equal((await enabled.json()).account.status, 'ok')
      const after = await (await fetch(base + '/admin/api/state', { headers: auth })).json()
      const acc1After = after.accounts.find(item => item.id === 'acc-1')
      assert.equal(acc1After.status, 'ok')
      assert.equal(acc1After.failStreak, 0)
      assert.equal(acc1After.breaker, null)
    } finally {
      fake.behavior.rejectAccount = ''
      fake.behavior.rejectAccountStatus = 429
    }
  })

  await t.test('/metrics：聊天请求计数与按模型/Key 明细已增长', async () => {
    const text = await (await fetch(base + '/metrics')).text()
    const match = text.match(/qwenwork_chat_requests_total (\d+)/)
    assert.ok(match && Number(match[1]) >= 5, `聊天计数应 >=5，实际 ${match?.[1]}`)
    assert.match(text, /qwenwork_model_requests_today\{model="flash"\} [1-9]/, '应有按模型的当日请求数')
    assert.match(text, /qwenwork_key_requests_today\{key="e2e"\} [1-9]/, '应有按 Key 的当日请求数')
    assert.match(text, /qwenwork_account_queue_waiters 0/)
    assert.match(text, /qwenwork_account_queue_timeouts_total [1-9]/, '并发排队超时应记入计数器')
  })
})
