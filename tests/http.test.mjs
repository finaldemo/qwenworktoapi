// HTTP 层集成测试：真正起一个 server.mjs 子进程（独立 data 目录 + 随机端口），
// 覆盖路由、鉴权、错误形状、体积上限、Retry-After、面板登录改密流程。
// 单测只测纯函数，这里补的是「HTTP 语义」这一层以前完全没有的覆盖。
import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import net from 'node:net'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { totp } from '../lib/totp.mjs'
import { qrSvg } from '../lib/qr.mjs'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const KEY = 'sk-integration-test'
const PASSWORD = 'it-password-123'
const NEW_PASSWORD = 'it-password-456'

// Windows 上 undici 偶发把请求复用到「服务端已关闭但客户端还没察觉」的空闲连接：
// 请求字节根本没到服务端，客户端等到 headersTimeout 才 ECONNRESET（POST 不会自动重试）。
// 集成测试强制短连接，避免用传输层噪声干扰对业务状态的断言。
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

test('HTTP 接口集成（真进程 + 独立 data 目录）', async t => {
  const dataDir = mkdtempSync(path.join(tmpdir(), 'qw-http-'))
  writeFileSync(path.join(dataDir, 'state.json'), JSON.stringify({
    keys: [
      { id: 'k-it', key: KEY, name: 'integration', disabled: false },
    ],
    accounts: [],
    settings: {},
  }))
  const port = await freePort()
  const base = `http://127.0.0.1:${port}`
  const child = spawn(process.execPath, ['server.mjs'], {
    cwd: ROOT,
    env: {
      ...process.env,
      QW_DATA_DIR: dataDir,
      PORT: String(port),
      HOST: '127.0.0.1',
      PANEL_PASSWORD: PASSWORD,
      // 指向不存在的签名组件：让 /v1/chat/completions 快速返回 503，测试不依赖外网
      QWENWORK_WASM_PATH: path.join(dataDir, 'missing.wasm'),
      QW_CHATMODES_SYNC_MS: '0',
      REFRESH_MS: '0',
      QW_LOGIN_MAX_FAILS: '50',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  const stderr = []
  child.stderr.on('data', chunk => stderr.push(String(chunk)))
  child.on('exit', (code, signal) => {
    if (code && code !== 0) process.stderr.write(`[http.test] server exited code=${code} signal=${signal}\n${stderr.join('')}\n`)
  })
  t.after(async () => {
    child.kill()
    // Windows 上进程退出后 SQLite 句柄可能还占着几百毫秒：先等 exit，再带重试删目录
    if (child.exitCode === null) await new Promise(resolve => child.once('exit', resolve))
    rmSync(dataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  })

  const ready = await waitReady(base)
  assert.ok(ready, `服务未能启动：${stderr.join('')}`)

  await t.test('/health 返回运行时信息', async () => {
    const response = await fetch(base + '/health')
    assert.equal(response.status, 200)
    const body = await response.json()
    assert.equal(body.ok, true)
    assert.ok(Array.isArray(body.models) && body.models.length > 0)
    assert.ok(response.headers.get('x-request-id'), '每个响应都带 X-Request-Id')
  })

  await t.test('/ready 在缺少签名组件时返回 503（与存活探针分离）', async () => {
    const response = await fetch(base + '/ready')
    assert.equal(response.status, 503)
    const body = await response.json()
    assert.equal(body.ok, false)
    assert.equal(body.wasm, false)
    assert.ok(body.reason)
    // 浅检查就没过时不该去打上游：自检字段为空，且不会被误判成「流式链路有问题」
    assert.equal(body.stream, null)
  })

  await t.test('/metrics 暴露就绪状态与聊天指标', async () => {
    const text = await (await fetch(base + '/metrics')).text()
    assert.match(text, /qwenwork_ready 0/, '没有签名组件/账号时 ready=0')
    assert.match(text, /qwenwork_chat_requests_total 0/)
    assert.match(text, /qwenwork_chat_duration_seconds_count 0/)
    assert.match(text, /qwenwork_persist_errors_total 0/)
  })

  await t.test('/ 跳转到 /admin，/admin 返回面板 HTML', async () => {
    const root = await fetch(base + '/', { redirect: 'manual' })
    assert.equal(root.status, 302)
    assert.equal(root.headers.get('location'), '/admin')
    const panel = await fetch(base + '/admin')
    assert.equal(panel.status, 200)
    assert.match(panel.headers.get('content-type') || '', /text\/html/)
  })

  await t.test('未鉴权 /v1 返回 OpenAI 形状的 401', async () => {
    const response = await fetch(base + '/v1/models')
    assert.equal(response.status, 401)
    const body = await response.json()
    assert.equal(body.error.type, 'authentication_error')
    assert.equal(body.error.code, 'invalid_api_key')
  })

  await t.test('/v1/models 与 /v1/models/{id}', async () => {
    const auth = { headers: { Authorization: `Bearer ${KEY}` } }
    const list = await fetch(base + '/v1/models', auth)
    assert.equal(list.status, 200)
    const body = await list.json()
    assert.equal(body.object, 'list')
    const first = body.data[0]
    const single = await fetch(base + '/v1/models/' + encodeURIComponent(first.id), auth)
    assert.equal(single.status, 200)
    assert.equal((await single.json()).id, first.id)
    const missing = await fetch(base + '/v1/models/not-a-model', auth)
    assert.equal(missing.status, 404)
    assert.equal((await missing.json()).error.code, 'model_not_found')
  })

  await t.test('未知 /v1 路径是 OpenAI 形状的 404', async () => {
    const response = await fetch(base + '/v1/nope', { headers: { Authorization: `Bearer ${KEY}` } })
    assert.equal(response.status, 404)
    assert.equal((await response.json()).error.code, 'not_found')
  })

  await t.test('CORS 预检 204 且带允许头', async () => {
    const response = await fetch(base + '/v1/models', { method: 'OPTIONS' })
    assert.equal(response.status, 204)
    assert.ok(response.headers.get('access-control-allow-origin'))
    assert.match(response.headers.get('access-control-allow-headers') || '', /Authorization/)
  })

  await t.test('/metrics 输出 Prometheus 文本', async () => {
    const response = await fetch(base + '/metrics')
    assert.equal(response.status, 200)
    assert.match(response.headers.get('content-type') || '', /text\/plain/)
    const text = await response.text()
    assert.match(text, /qwenwork_gateway_up 1/)
    assert.match(text, /qwenwork_accounts_total \d+/)
    assert.match(text, /# TYPE qwenwork_requests_24h gauge/)
  })

  await t.test('聊天：未知模型 400', async () => {
    const auth = { Authorization: `Bearer ${KEY}`, 'Content-Type': 'application/json' }
    const unknown = await fetch(base + '/v1/chat/completions', {
      method: 'POST', headers: auth,
      body: JSON.stringify({ model: 'not-a-model', messages: [{ role: 'user', content: 'hi' }] }),
    })
    assert.equal(unknown.status, 400)
  })

  await t.test('Anthropic /v1/messages：x-api-key 鉴权、count_tokens、错误形状', async () => {
    const headers = { 'x-api-key': KEY, 'anthropic-version': '2023-06-01', 'Content-Type': 'application/json' }
    const noAuth = await fetch(base + '/v1/messages', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'flash', max_tokens: 16, messages: [{ role: 'user', content: 'hi' }] }),
    })
    assert.equal(noAuth.status, 401)

    const counts = await fetch(base + '/v1/messages/count_tokens', {
      method: 'POST', headers,
      body: JSON.stringify({ model: 'flash', messages: [{ role: 'user', content: '你好世界' }] }),
    })
    assert.equal(counts.status, 200)
    assert.ok((await counts.json()).input_tokens > 0)

    // 缺签名组件 → 503（但已是 Anthropic 的 error 形状，不是 OpenAI 的）
    const message = await fetch(base + '/v1/messages', {
      method: 'POST', headers,
      body: JSON.stringify({ model: 'flash', max_tokens: 16, messages: [{ role: 'user', content: 'hi' }] }),
    })
    assert.equal(message.status, 503)
    const body = await message.json()
    assert.equal(body.type, 'error')
    assert.ok(body.error?.message)
  })

  await t.test('登录：错误密码 401、初始密码强制改密、改密后可用', async () => {
    const login = body => fetch(base + '/admin/api/login', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    })
    assert.equal((await login({ password: 'wrong' })).status, 401)
    const ok = await login({ password: PASSWORD })
    assert.equal(ok.status, 200)
    const session = await ok.json()
    assert.equal(session.mustChangePassword, true)

    const before = await fetch(base + '/admin/api/state', { headers: { Authorization: `Bearer ${session.token}` } })
    assert.equal(before.status, 403)
    assert.equal((await before.json()).code, 'must_change_password')

    const changed = await fetch(base + '/admin/api/password', {
      method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${session.token}` },
      body: JSON.stringify({ current: PASSWORD, next: NEW_PASSWORD }),
    })
    assert.equal(changed.status, 200)
    const fresh = await changed.json()
    const state = await fetch(base + '/admin/api/state', { headers: { Authorization: `Bearer ${fresh.token}` } })
    assert.equal(state.status, 200)
    assert.ok(Array.isArray((await state.json()).keys))
  })

  await t.test('管理接口：日志/用量/统计可用且形状稳定', async () => {
    const login = await fetch(base + '/admin/api/login', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ password: NEW_PASSWORD }),
    })
    const { token } = await login.json()
    const auth = { headers: { Authorization: `Bearer ${token}` } }

    // 造一条可审计的日志，顺便验证日志里带 request id（可和 X-Request-Id 对上）
    const created = await fetch(base + '/admin/api/keys', {
      method: 'POST', headers: { ...auth.headers, 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'rid-check' }),
    })
    assert.equal(created.status, 200)
    const rid = created.headers.get('x-request-id')
    const logs = await (await fetch(base + '/admin/api/logs?n=50', auth)).json()
    assert.ok(Array.isArray(logs.logs))
    assert.ok(logs.logs.some(item => item.rid === rid && item.type === 'key_created'), '日志应带 rid 且能对上响应头')

    const usage = await (await fetch(base + '/admin/api/usage?days=7', auth)).json()
    assert.equal(usage.days, 7)
    assert.equal(usage.byDay.length, 7)
    assert.equal(usage.byHour.length, 24)

    const stats = await (await fetch(base + '/admin/api/stats', auth)).json()
    assert.equal(stats.hourly.length, 24)
    assert.ok(typeof stats.total === 'number')

    const archive = await (await fetch(base + '/admin/api/logs/archive?limit=50', auth)).json()
    assert.ok(Array.isArray(archive.logs) && archive.logs.length > 0, 'SQLite 日志归档应能查到刚写入的日志')
    assert.ok(archive.logs.some(row => row.type === 'key_created' || row.entry?.type === 'key_created'))
    assert.ok(archive.total >= archive.logs.length)
  })

  await t.test('请求体上限：登录接口不吃超大 body', async () => {
    const big = 'x'.repeat(200 * 1024)
    const response = await fetch(base + '/admin/api/login', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password: big }),
    })
    assert.equal(response.status, 413)
  })

  await t.test('降级链、告警配置与媒体画廊接口', async () => {
    const login = await fetch(base + '/admin/api/login', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ password: NEW_PASSWORD }),
    })
    const { token } = await login.json()
    const auth = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }

    const save = await fetch(base + '/admin/api/fallbacks', {
      method: 'POST', headers: auth,
      body: JSON.stringify({ fallbacks: { flash: ['qwen3.8-max', '  ', 42], 'qwen3.8-max': 'deepseek-v4.1-flash' } }),
    })
    assert.equal(save.status, 200)
    const saved = await save.json()
    assert.deepEqual(saved.fallbacks.flash, ['qwen3.8-max'])
    const listed = await (await fetch(base + '/admin/api/fallbacks', { headers: auth })).json()
    assert.deepEqual(listed.chains.flash, ['flash', 'qwen3.8-max', 'deepseek-v4.1-flash'])

    const alerts = await (await fetch(base + '/admin/api/alerts', { headers: auth })).json()
    assert.equal(alerts.config.webhookConfigured, false)
    assert.equal(alerts.config.errorThreshold, 0)

    const gallery = await (await fetch(base + '/admin/api/media/gallery', { headers: auth })).json()
    assert.ok(Array.isArray(gallery.items))
    const missing = await fetch(base + '/admin/api/media/gallery/nope/file', { headers: auth })
    assert.equal(missing.status, 404)
  })

  await t.test('管理面路由表：鉴权/门禁/各分组路由与 404 语义保持不变', async () => {
    const login = await fetch(base + '/admin/api/login', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ password: NEW_PASSWORD }),
    })
    const { token } = await login.json()
    const auth = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }
    const call = (path, init = {}) => fetch(base + path, { ...init, headers: { ...auth, ...(init.headers || {}) } })

    // 公开路由
    assert.equal((await fetch(base + '/admin/api/branding')).status, 200)
    const session = await (await call('/admin/api/session')).json()
    assert.equal(session.ok, true)
    assert.ok(session.username)

    // 未登录 / 未知路由 / 方法不匹配
    assert.equal((await fetch(base + '/admin/api/state')).status, 401)
    assert.equal((await call('/admin/api/unknown-action')).status, 404)
    assert.equal((await call('/admin/api/state', { method: 'POST', body: '{}' })).status, 404)

    // 设置读写
    const settings = await (await call('/admin/api/settings')).json()
    assert.ok(settings.settings && settings.defaults && settings.limits)
    const savedSettings = await call('/admin/api/settings', {
      method: 'POST', body: JSON.stringify({ systemName: '路由表回归网关' }),
    })
    assert.equal(savedSettings.status, 200)
    assert.equal((await savedSettings.json()).branding.systemName, '路由表回归网关')
    await call('/admin/api/settings', { method: 'POST', body: JSON.stringify({ systemName: 'QwenWorkToApi' }) })

    // Key 全生命周期：创建 → 明文只在创建时返回 → 禁用 → 轮换 → 删除
    const created = await (await call('/admin/api/keys', { method: 'POST', body: JSON.stringify({ name: 'route-table-key' }) })).json()
    assert.match(created.key, /^sk-qw-/)
    assert.equal((await call('/admin/api/keys/full?id=' + created.item.id)).status, 404, '库中只存哈希，不能再读明文')

    // 轮换后旧 Key 失效、新 Key 可用
    const rotated = await call('/admin/api/keys/rotate', { method: 'POST', body: JSON.stringify({ id: created.item.id }) })
    assert.equal(rotated.status, 200)
    const rotatedBody = await rotated.json()
    assert.notEqual(rotatedBody.key, created.key)
    assert.equal((await fetch(base + '/v1/models', { headers: { Authorization: `Bearer ${created.key}` } })).status, 401, '轮换后旧 Key 失效')
    assert.equal((await fetch(base + '/v1/models', { headers: { Authorization: `Bearer ${rotatedBody.key}` } })).status, 200, '轮换后新 Key 可用')
    assert.equal((await call('/admin/api/keys/full?id=' + created.item.id)).status, 404, '轮换后仍不可读明文')

    assert.equal((await call('/admin/api/keys', { method: 'POST', body: JSON.stringify({ id: created.item.id, disabled: true }) })).status, 200)
    const state = await (await call('/admin/api/state')).json()
    assert.ok(state.keys.some(item => item.id === created.item.id && item.disabled === true))
    assert.ok(state.keys.some(item => item.key.includes('…')), 'state 里的 Key 必须脱敏')
    assert.ok(state.keys.every(item => item.keyHash === undefined), 'state 不应把哈希回传给前端')
    assert.equal((await call('/admin/api/keys/delete', { method: 'POST', body: JSON.stringify({ id: created.item.id }) })).status, 200)

    // 目录/体检/测试类
    const mediaModels = await (await call('/admin/api/media/models')).json()
    assert.ok(mediaModels.models.length > 0)
    const testModels = await (await call('/admin/api/test/models')).json()
    assert.ok(Array.isArray(testModels.chat) && Array.isArray(testModels.media))
    assert.equal((await call('/admin/api/models/health')).status, 200)
    const healthPost = await (await call('/admin/api/models/health', { method: 'POST', body: '{}' })).json()
    assert.equal(healthPost.error !== undefined || healthPost.ok === true, true)
    const badMedia = await call('/admin/api/media/submit', { method: 'POST', body: JSON.stringify({ type: 'image', model: 'nope-model', prompt: 'x' }) })
    assert.equal(badMedia.status, 400)

    // 账号类：未知 id 的 404 语义与删除幂等
    for (const action of ['account/refresh', 'account/claim', 'account/fingerprint', 'account/organization', 'account/identity']) {
      const response = await call('/admin/api/' + action, { method: 'POST', body: JSON.stringify({ id: 'nope' }) })
      assert.equal(response.status, 404, `${action} 未知账号应 404`)
    }
    assert.equal((await call('/admin/api/account/delete', { method: 'POST', body: JSON.stringify({ id: 'nope' }) })).status, 200)
    assert.equal((await call('/admin/api/bulk', { method: 'POST', body: JSON.stringify({ op: 'bogus' }) })).status, 400)
    assert.equal((await call('/admin/api/login/start', { method: 'POST', body: '{}' })).status, 400, '缺少签名组件时不能开始授权')
    assert.equal((await call('/admin/api/login/poll?flowId=nope')).status, 404)
    assert.equal((await call('/admin/api/import', { method: 'POST', body: '{}' })).status, 400)
    const legacyTest = await call('/admin/api/test', { method: 'POST', body: JSON.stringify({ model: 'flash' }) })
    assert.equal(legacyTest.status, 200)
    assert.equal((await legacyTest.json()).ok, false)
    const chatTest = await call('/admin/api/test/chat', { method: 'POST', body: JSON.stringify({ model: 'flash', stream: false }) })
    assert.equal(chatTest.status, 503, '缺少签名组件时测试接口给出 503 错误体')
  })

  await t.test('SQLite 模式：聊天目录覆盖接口能读到库内文档（不再被 existsSync 判空）', async () => {
    const health = await (await fetch(base + '/health')).json()
    assert.equal(health.storage.mode, 'sqlite')
    const login = await fetch(base + '/admin/api/login', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ password: NEW_PASSWORD }),
    })
    const { token } = await login.json()
    const auth = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }
    const saved = await fetch(base + '/admin/api/chat/models', {
      method: 'POST', headers: auth,
      body: JSON.stringify({ id: 'sqlite-overlay-model', name: 'SQLite Overlay' }),
    })
    assert.equal(saved.status, 200)
    const listed = await (await fetch(base + '/admin/api/chat/models', { headers: auth })).json()
    assert.ok(listed.overlay && listed.overlay.upstreams, 'overlay 文档必须从库里读出来')
    assert.equal(listed.overlay.upstreams['sqlite-overlay-model'].name, 'SQLite Overlay')

    // 凭据静态加密：state 文档里不能出现明文 API Key / 账号 token，服务内存里仍可正常使用
    const { DatabaseSync } = await import('node:sqlite')
    const db = new DatabaseSync(path.join(dataDir, 'qwenwork.db'))
    try {
      const row = db.prepare('SELECT body FROM documents WHERE name = ?').get('state.json')
      assert.ok(row, 'state.json 应存于 SQLite 文档表')
      assert.doesNotMatch(row.body, /"key"\s*:/, '明文 API Key 字段不应落盘')
      assert.match(row.body, /"keyHash":\s*"[0-9a-f]{64}"/, 'Key 应以 SHA-256 哈希落盘')
      assert.equal(row.body.includes(KEY), false, '明文 API Key 不应出现在持久化文档里')
    } finally {
      db.close()
    }
  })

  await t.test('TOTP：绑定后登录必须带验证码，关闭后恢复', async () => {
    const login = body => fetch(base + '/admin/api/login', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    })
    const admin = await (await login({ password: NEW_PASSWORD })).json()
    const auth = { Authorization: `Bearer ${admin.token}`, 'Content-Type': 'application/json' }
    const setup = await (await fetch(base + '/admin/api/totp/setup', { method: 'POST', headers: auth, body: '{}' })).json()
    assert.ok(setup.secret)
    assert.match(setup.url, /^otpauth:\/\/totp\//)
    assert.match(setup.qrSvg, /^<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg"/, '绑定接口应返回二维码 SVG')
    assert.match(setup.qrSvg, /shape-rendering="crispEdges"/)
    assert.equal(setup.qrSvg, qrSvg(setup.url, { ecLevel: 'M', title: '两步验证绑定二维码' }), '二维码内容应与 otpauth 链接一致')
    const code = totp(setup.secret)
    const enabled = await fetch(base + '/admin/api/totp/enable', {
      method: 'POST', headers: auth, body: JSON.stringify({ code }),
    })
    assert.equal(enabled.status, 200)

    const noCode = await login({ password: NEW_PASSWORD })
    assert.equal(noCode.status, 401)
    assert.equal((await noCode.json()).code, 'totp_required')
    const wrong = await login({ password: NEW_PASSWORD, totp: '000000' })
    assert.equal(wrong.status, 401)
    const good = await login({ password: NEW_PASSWORD, totp: totp(setup.secret) })
    assert.equal(good.status, 200)
    assert.equal((await good.json()).totpEnabled, true)

    const disabled = await fetch(base + '/admin/api/totp/disable', {
      method: 'POST', headers: auth,
      body: JSON.stringify({ password: NEW_PASSWORD, code: totp(setup.secret) }),
    })
    assert.equal(disabled.status, 200)
    assert.equal((await login({ password: NEW_PASSWORD })).status, 200)
  })
})
