// 聊天编排：单次转发、换号重试、OpenAI chat、Responses 与 Anthropic Messages 适配。
// 从 server.mjs 抽出，依赖通过 ctx 注入；纯函数式的错误映射仍在 lib/errors.mjs / lib/anthropic.mjs。
import { readJsonLimited } from './errors.mjs'

export function createChatHandlers(ctx) {
  const {
    HOP_BY_HOP,
    MAX_EVENT_BYTES,
    MAX_RETRIES,
    MODEL_COOLDOWN_MS,
    ProviderError,
    STREAM_IDLE,
    SSE_HEARTBEAT_MS,
    acquireAccount,
    accountFailure,
    accountSuccess,
    anthropicMessages,
    anthropicToChat,
    counters,
    chatResponse,
    chatToAnthropic,
    createSseForwarder,
    errorResponse,
    fail,
    fallbackEligible,
    finalError,
    inflight,
    isModelBlockedFor,
    json,
    listPublicModels,
    log,
    modelChainFor,
    modelCooldowns,
    noteChatFailure,
    noteModelFailure,
    noteModelSuccess,
    noteAccountLatency,
    prepareQwenworkInfer,
    randomUUID,
    readBody,
    redact,
    refreshAccount,
    renameModel,
    resolveModel,
    retryAfterHeaders,
    runtimeInfo,
    scheduleAccountRefresh,
    shortAccountId,
    sleep,
    state,
    upstreamWithTimeout,
    usageFromText,
    writeChunk,
  } = ctx

// 心跳间隔来自 QW_SSE_HEARTBEAT_MS（server 注入）；缺省/非法时退回 0（关闭），
// 绝不能因为配置没接上就把正常聊天变成 500。
const heartbeatMs = Number(SSE_HEARTBEAT_MS) > 0 ? Number(SSE_HEARTBEAT_MS) : 0

// 单次尝试：拿到响应就转发；开始写字节后置标，供上层判断能否重试
/**
 * 读下一段上游数据；等待期间按 pingMs 写 SSE 注释帧（`: ping`），
 * 避免反代/LB 把「长时间没有字节」的连接判空闲而切断。0 表示关闭。
 */
function readWithHeartbeat(reader, res, idleMs, pingMs) {
  let idleTimer = null
  let pingTimer = null
  const idle = new Promise((_, reject) => {
    idleTimer = setTimeout(
      () => reject(new ProviderError(`千问办公流式 ${Math.round(idleMs / 1000)}s 无数据`, 504, 'stream_idle_timeout')),
      idleMs,
    )
  })
  if (pingMs > 0) {
    pingTimer = setInterval(() => {
      if (res.destroyed || res.writableEnded) return
      try { res.write(': ping\n\n') } catch {}
    }, pingMs)
    pingTimer.unref?.()
  }
  return Promise.race([reader.read(), idle]).finally(() => {
    clearTimeout(idleTimer)
    if (pingTimer) clearInterval(pingTimer)
  })
}

async function serveOnce(res, key, body, rt, acc, publicModel, upstreamModel, started, clientSignal) {
  const upstream = await upstreamWithTimeout(body, acc, rt, clientSignal)
  const headers = {}
  for (const [name, value] of upstream.headers.entries()) {
    const lower = name.toLowerCase()
    if (lower === 'content-length' || HOP_BY_HOP.has(lower)) continue
    headers[name] = value
  }
  headers['X-Gateway-Account'] = shortAccountId(acc)
  headers['X-Gateway-Attempts'] = String(res._qwAttempts || 1)
  const renameFrame = text => renameModel(text, upstreamModel, publicModel)
  res.writeHead(upstream.status, headers)
  res._qwStarted = true
  let usage = null
  try {
    if (upstream.body) {
      const reader = upstream.body.getReader()
      // 按「完整 SSE 帧」转发：帧边界一定是 ASCII 换行，所以解码不会把中文拆成 U+FFFD；
      // 同时 model 改名也只作用在完整帧上，不会漏改。
      const forwarder = createSseForwarder({ maxEventBytes: MAX_EVENT_BYTES })
      const forward = async frames => {
        for (const frame of frames) {
          const found = usageFromText(frame)
          if (found) usage = found
          if (!(await writeChunk(res, Buffer.from(renameFrame(frame))))) return false
        }
        return true
      }
      try {
        while (true) {
          const { value, done } = await readWithHeartbeat(reader, res, STREAM_IDLE, heartbeatMs)
          if (done) break
          // 首字延迟：第一个上游 chunk 到手的时间（用量页展示）
          if (!res._qwFirstChunkAt) res._qwFirstChunkAt = Date.now()
          if (!(await forward(forwarder.push(value)))) break
        }
        await forward(forwarder.flush())
      } finally {
        // 超时 / 客户端断开 / 写失败时把上游 reader 关掉，否则底层连接要等 chat.mjs 的 10 分钟总超时才释放
        await reader.cancel().catch(() => {})
        if (!res.writableEnded) res.end()
      }
    } else res.end()
  } finally {
    // 流中途被打断时也已把 usage 写进日志（token 统计仍完整）
  }
  log({
    type: 'chat', key: key.name, account: acc.email || acc.uid, model: publicModel, stream: !!body.stream,
    ms: Date.now() - started, status: upstream.status, attempts: res._qwAttempts || 1,
    ...(res._qwFirstChunkAt ? { ttft: Math.max(0, res._qwFirstChunkAt - started) } : {}),
    // tokens 保持数字（面板聚合用），usage 留完整明细（含 reasoning/cached）
    ...(usage ? { tokens: Number(usage.total_tokens ?? usage.prompt_tokens ?? 0) || 0, usage } : {}),
  })
}

/** 客户端固定的账号：必须可用（有令牌、可聊天、额度未耗尽、未熔断、该模型未冷却/未被矩阵标记），否则拒绝而不是静默换号。 */
function pinnedAccount(id, upstreamModel) {
  const acc = state.accounts.find(a => a.id === id)
  if (!acc || !acc.access || acc.claimOnly) return null
  if (acc.status === 'quota_exhausted' || acc.status === 'circuit_open') return null
  if (modelCooldowns.isCooling(acc.id, upstreamModel)) return null
  if (isModelBlockedFor?.(acc.id, upstreamModel)) return null
  return acc
}

/**
 * 三条聊天协议（Chat / Responses / Anthropic）共用的单模型换号重试循环：
 * 选号、并发计数、客户端断开取消、401 强刷、429 冷却、成功清冷却、余额后台刷新都在这里，
 * 各协议只需要提供 `invoke(acc)` 真正发上游并返回结果。
 * 返回 { ok:true, acc, result, attempts } 或 { ok:false, error, fatal?, acc? }；fatal 表示已向客户端写出字节或客户端已断开。
 */
async function runAttempts(res, key, { rt, publicModel, upstreamModel, started, clientSignal, accountId = '', invoke }) {
  const tried = new Set()
  let lastErr = null
  let pinned = null
  if (accountId) {
    pinned = pinnedAccount(accountId, upstreamModel)
    if (!pinned) {
      return { ok: false, error: new ProviderError('指定的账号不存在、已停用、额度已用尽、正在冷却或该模型不可用', 400, 'invalid_request_error') }
    }
  }
  for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
    let acc = pinned
    if (!acc) {
      try {
        acc = await acquireAccount({ exclude: tried, model: upstreamModel, signal: clientSignal })
      } catch (error) {
        const e = error instanceof ProviderError ? error : new ProviderError(redact(error.message || '获取账号失败'), 503)
        if (e.code === 'client_closed' || e.status === 499) return { ok: false, fatal: true, error: e, attempts: res._qwAttempts || 0 }
        return { ok: false, error: e, attempts: res._qwAttempts || 0 }
      }
    }
    if (!acc) break
    tried.add(acc.id)
    res._qwAttempts = attempt + 1
    res._qwStarted = false
    res._qwFirstChunkAt = 0
    try {
      inflight.enter(acc.id)
      try {
        if (!acc.quota || Date.now() - (acc.lastRefresh ?? 0) > 10 * 60 * 1000) scheduleAccountRefresh(acc)
        const result = await invoke(acc, { attempt })
        // 出字即证明这个「账号 × 模型」可用：清掉可能残留的冷却与矩阵禁用记录
        modelCooldowns.clear(acc.id, upstreamModel)
        noteModelSuccess?.(acc, upstreamModel)
        accountSuccess?.(acc)
        noteAccountLatency?.(acc.id, Date.now() - started)
        return { ok: true, acc, result, attempts: attempt + 1 }
      } finally {
        inflight.leave(acc.id)
      }
    } catch (error) {
      const e = error instanceof ProviderError ? error : new ProviderError(redact(error.message || '千问办公连接失败'), 503)
      lastErr = e
      // 认证类失败按账号累计（达阈值自动熔断）；「套餐不含此模型」记入可用矩阵，下一轮直接换号
      accountFailure?.(acc, e)
      const modelBlocked = noteModelFailure?.(acc, upstreamModel, e) === true
      // 已经向客户端吐过内容，再重试会重复输出，直接收尾
      if (res._qwStarted || res.headersSent) {
        // 客户端主动断开也要留一条记录，否则面板会「少算」这类请求
        log({ type: 'chat_error', key: key.name, account: acc.email || acc.uid, model: publicModel, ms: Date.now() - started, error: e.message, code: e.code, clientClosed: clientSignal?.aborted || undefined })
        if (!res.writableEnded) res.end()
        return { ok: false, fatal: true, error: e, acc, attempts: attempt + 1 }
      }
      if (clientSignal?.aborted) {
        const closed = new ProviderError('客户端已断开连接', 499, 'client_closed')
        log({ type: 'chat_error', key: key.name, account: acc.email || acc.uid, model: publicModel, ms: Date.now() - started, error: closed.message, code: closed.code })
        return { ok: false, fatal: true, error: closed, acc, attempts: attempt + 1 }
      }
      const retryable = e.status >= 500 || e.status === 429 || e.status === 401 || modelBlocked
      if (!retryable || attempt >= MAX_RETRIES) break
      counters.incRetry?.()
      log({ type: 'retry', key: key.name, account: acc.email || acc.uid, model: publicModel, attempt: attempt + 1, error: e.message })
      // 401：先续期再试
      if (e.status === 401) await refreshAccount(acc, { force: true }).catch(() => {})
      // 429：只冷却「这个账号 × 这个上游模型」，不再把整号标成 quota_exhausted。
      // 旧行为（acc.status='quota_exhausted'）会让 pickAccount 永久排除该号，
      // 单档位限流即演变成整站 503，且状态要等下次余额刷新才复位。
      if (e.status === 429) {
        modelCooldowns.note(acc.id, upstreamModel)
        // 让最终的 429 带上可执行的退避时间（Retry-After）
        if (!e.retryAfterSec) e.retryAfterSec = Math.ceil(MODEL_COOLDOWN_MS / 1000)
        log({ type: 'model_cooldown', key: key.name, account: acc.email || acc.uid, model: publicModel, upstream: upstreamModel, ms: MODEL_COOLDOWN_MS, error: e.message })
      }
      await sleep(Math.min(2000, 500 * (attempt + 1)))
    }
  }

  const e = finalError(lastErr, state.accounts,
    { model: upstreamModel, modelLabel: publicModel, cooldowns: modelCooldowns })
  return { ok: false, error: e, attempts: res._qwAttempts || 0 }
}

/** 单模型的换号重试。返回 { ok:true } 或 { ok:false, error, fatal }（fatal = 已开始响应，不能再降级）。 */
async function attemptChatModel(res, key, body, rt, publicModel, upstreamModel, started, clientSignal) {
  const result = await runAttempts(res, key, {
    rt, publicModel, upstreamModel, started, clientSignal,
    accountId: typeof body?.accountId === 'string' ? body.accountId : '',
    invoke: acc => serveOnce(res, key, body, rt, acc, publicModel, upstreamModel, started, clientSignal),
  })
  if (result.ok) return { ok: true }
  if (result.fatal) return result
  const e = result.error
  log({ type: 'chat_error', key: key.name, model: publicModel, ms: Date.now() - started, error: e.message })
  noteChatFailure(publicModel, e.message)
  return { ok: false, error: e }
}

async function handleChat(req, res, key) {
  let body = await readBody(req, 16 * 1024 * 1024)
  const hit = resolveModel(body?.model)
  if (!hit) {
    return fail(res, 400, `模型 ${body?.model} 不存在，可用模型：${listPublicModels().map(m => m.id).join(', ')}`)
  }
  const { publicModel } = hit
  const chain = modelChainFor(publicModel)
  const rt = runtimeInfo()
  if (!rt.ok) return fail(res, 503, rt.error, 'provider_unavailable')

  const started = Date.now()
  // 客户端断开就中断上游：否则它会把整段回答生成完，额度白烧
  const clientAbort = new AbortController()
  const onClose = () => clientAbort.abort(new Error('client closed'))
  res.on('close', onClose)

  let lastError = null
  for (let index = 0; index < chain.length; index++) {
    const modelHit = resolveModel(chain[index])
    if (!modelHit) continue
    if (index > 0) {
      counters.incFallback?.()
      res.setHeader('X-Gateway-Fallback', publicModel)
      log({ type: 'chat_fallback', key: key.name, model: publicModel, fallback: modelHit.publicModel, reason: redact(lastError?.message || '') })
    }
    const result = await attemptChatModel(
      res, key, { ...body, model: modelHit.upstream }, rt,
      modelHit.publicModel, modelHit.upstream, started, clientAbort.signal,
    )
    if (result.ok || result.fatal) return
    lastError = result.error
    if (clientAbort.signal.aborted) return
    if (!fallbackEligible(lastError)) break
  }

  const e = lastError || new ProviderError('调用失败', 502)
  if (!res.headersSent) {
    const r = errorResponse(e)
    json(res, e.status || 502, await r.json(), retryAfterHeaders(e))
  } else res.end()
}

function responsesMessages(body) {
  const messages = []
  if (typeof body.instructions === 'string' && body.instructions.trim()) {
    messages.push({ role: 'system', content: body.instructions.trim() })
  }
  const pushItem = item => {
    if (typeof item === 'string') { messages.push({ role: 'user', content: item }); return }
    if (!item || typeof item !== 'object') return
    // 多轮工具调用：上一轮的函数调用与其结果要还原成 chat 的 assistant/tool 消息
    if (item.type === 'function_call') {
      messages.push({
        role: 'assistant',
        content: '',
        tool_calls: [{
          id: item.call_id || item.id || 'call_' + randomUUID().slice(0, 8),
          type: 'function',
          function: { name: item.name || '', arguments: typeof item.arguments === 'string' ? item.arguments : JSON.stringify(item.arguments ?? {}) },
        }],
      })
      return
    }
    if (item.type === 'function_call_output') {
      messages.push({
        role: 'tool',
        tool_call_id: item.call_id || item.id || '',
        content: typeof item.output === 'string' ? item.output : JSON.stringify(item.output ?? ''),
      })
      return
    }
    const role = item.role === 'developer' ? 'system' : (item.role || 'user')
    const texts = []
    const images = []
    if (typeof item.content === 'string') texts.push(item.content)
    else if (Array.isArray(item.content)) {
      for (const part of item.content) {
        if (!part || typeof part !== 'object') continue
        if (part.type === 'input_text' || part.type === 'text' || part.type === 'output_text') texts.push(String(part.text ?? ''))
        else if (part.type === 'input_image') {
          const url = typeof part.image_url === 'string' ? part.image_url : part.image_url?.url
          if (url) images.push(url)
        }
      }
    }
    const content = images.length
      ? [{ type: 'text', text: texts.join('\n') }, ...images.map(url => ({ type: 'image_url', image_url: { url } }))]
      : texts.join('\n')
    messages.push({ role: ['system', 'assistant', 'user'].includes(role) ? role : 'user', content })
  }
  if (typeof body.input === 'string') messages.push({ role: 'user', content: body.input })
  else if (Array.isArray(body.input)) for (const item of body.input) pushItem(item)
  return messages
}

// Responses API 的 tools 形状是扁平的 {type:'function', name, parameters}，
// Chat Completions 要 {type:'function', function:{...}}。不转换的话 Codex 的工具调用会静默失效。
function responsesToolDefs(tools) {
  if (!Array.isArray(tools)) return []
  return tools
    .filter(tool => tool && tool.type === 'function' && tool.name)
    .map(tool => ({
      type: 'function',
      function: {
        name: String(tool.name),
        description: typeof tool.description === 'string' ? tool.description : '',
        parameters: tool.parameters && typeof tool.parameters === 'object' ? tool.parameters : { type: 'object', properties: {} },
      },
    }))
}

function responsesToolChoice(choice) {
  if (!choice) return null
  if (typeof choice === 'string') return ['auto', 'none', 'required'].includes(choice) ? choice : null
  if (choice.type === 'function' && choice.name) return { type: 'function', function: { name: String(choice.name) } }
  return null
}

function responsesChatBody(body, upstream, { stream = false } = {}) {
  return {
    model: upstream, messages: responsesMessages(body), stream: stream === true,
    max_tokens: body.max_output_tokens ?? body.max_tokens ?? 8192,
    ...(body.reasoning?.effort ? { reasoning_effort: body.reasoning.effort } : {}),
    ...(body.temperature !== undefined ? { temperature: body.temperature } : {}),
    ...(responsesToolDefs(body.tools).length ? { tools: responsesToolDefs(body.tools) } : {}),
    ...(responsesToolChoice(body.tool_choice) ? { tool_choice: responsesToolChoice(body.tool_choice) } : {}),
  }
}

function responsesUsage(usage = {}) {
  return {
    input_tokens: usage.prompt_tokens ?? 0,
    input_tokens_details: { cached_tokens: usage.prompt_tokens_details?.cached_tokens ?? 0 },
    output_tokens: usage.completion_tokens ?? 0,
    output_tokens_details: { reasoning_tokens: usage.completion_tokens_details?.reasoning_tokens ?? 0 },
    total_tokens: usage.total_tokens ?? 0,
  }
}

function buildResponsesPayload(data, body, publicModel) {
  const message = data?.choices?.[0]?.message ?? {}
  const text = typeof message.content === 'string' ? message.content : ''
  const reasoning = typeof message.reasoning_content === 'string' ? message.reasoning_content : ''
  const toolCalls = Array.isArray(message.tool_calls) ? message.tool_calls : []
  const usage = data?.usage ?? {}
  const id = 'resp_' + randomUUID().replace(/-/g, '').slice(0, 24)
  const msgId = 'msg_' + randomUUID().replace(/-/g, '').slice(0, 24)
  // 文本回答与函数调用可以同时出现：output 里按顺序给出两个 item
  const outputItems = []
  if (text) {
    outputItems.push({
      type: 'message', id: msgId, status: 'completed', role: 'assistant',
      content: [{ type: 'output_text', text, annotations: [] }],
    })
  }
  for (const call of toolCalls) {
    outputItems.push({
      type: 'function_call',
      id: 'fc_' + randomUUID().replace(/-/g, '').slice(0, 24),
      call_id: call?.id || 'call_' + randomUUID().replace(/-/g, '').slice(0, 20),
      name: call?.function?.name || '',
      arguments: typeof call?.function?.arguments === 'string' ? call.function.arguments : JSON.stringify(call?.function?.arguments ?? {}),
      status: 'completed',
    })
  }
  const responseObject = {
    id, object: 'response', created_at: Math.floor(Date.now() / 1000), status: 'completed', error: null,
    incomplete_details: null, model: publicModel,
    instructions: typeof body.instructions === 'string' ? body.instructions : null,
    output: outputItems,
    output_text: text,
    ...(reasoning ? { reasoning_text: reasoning } : {}),
    usage: responsesUsage(usage),
  }
  return { responseObject, text, msgId, outputItems, usage }
}

// ---------- 真流式：把上游 chat 增量转成 Anthropic / Responses 事件 ----------

/** 读取 chatResponse(stream:true) 返回的 SSE 流，逐个产出 chunk；带空闲超时与 `: ping` 心跳。 */
async function* readChatChunks(response, res) {
  if (!response.body) throw new ProviderError('千问办公返回了空响应', 502)
  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  const parseChunk = raw => {
    const value = raw.trim()
    if (!value || value === '[DONE]') return null
    let chunk
    try { chunk = JSON.parse(value) } catch { throw new ProviderError('千问办公返回了无效的流式 JSON', 502) }
    if (!chunk || typeof chunk !== 'object') return null
    if (chunk.error) {
      const error = chunk.error
      const message = typeof error === 'string' ? error : (error.message || '千问办公流式响应失败')
      const code = typeof error === 'object' && error.code ? String(error.code) : 'upstream_error'
      const status = code === 'insufficient_quota' ? 429 : (code === 'authentication_error' ? 401 : 502)
      throw new ProviderError(redact(message), status, code)
    }
    return chunk
  }
  const dataOf = frame => frame.split(/\r?\n/)
    .filter(line => line.startsWith('data:'))
    .map(line => line.slice(5).trimStart())
    .join('\n')
  try {
    while (true) {
      const { value, done } = res
        ? await readWithHeartbeat(reader, res, STREAM_IDLE, heartbeatMs)
        : await reader.read()
      buffer += done ? decoder.decode() : decoder.decode(value, { stream: true })
      let match
      while ((match = /\r?\n\r?\n/.exec(buffer))) {
        const frame = buffer.slice(0, match.index)
        buffer = buffer.slice(match.index + match[0].length)
        const raw = dataOf(frame)
        if (!raw) continue
        if (raw.trim() === '[DONE]') return
        const chunk = parseChunk(raw)
        if (chunk) yield chunk
      }
      if (done) {
        if (buffer.trim()) {
          const raw = dataOf(buffer)
          if (raw && raw.trim() !== '[DONE]') {
            const chunk = parseChunk(raw)
            if (chunk) yield chunk
          }
        }
        return
      }
    }
  } finally {
    try { await reader.cancel() } catch {}
    try { reader.releaseLock?.() } catch {}
  }
}

/** 汇总 chat 增量（正文 / 推理 / 工具调用 / usage / finish_reason），供两种协议转换与落日志复用。 */
function createStreamAccumulator() {
  const toolCalls = new Map()
  const state = { id: '', created: 0, content: '', reasoning: '', finishReason: null, usage: null }
  return {
    state,
    toolCalls,
    push(chunk) {
      if (!chunk || typeof chunk !== 'object') return
      if (!state.id && chunk.id) state.id = chunk.id
      if (!state.created && chunk.created) state.created = chunk.created
      if (chunk.usage && typeof chunk.usage === 'object') state.usage = chunk.usage
      for (const choice of chunk.choices ?? []) {
        if (choice.finish_reason != null) state.finishReason = choice.finish_reason
        const delta = choice.delta ?? choice.message ?? {}
        if (typeof delta.content === 'string') state.content += delta.content
        if (typeof delta.reasoning_content === 'string') state.reasoning += delta.reasoning_content
        for (const call of delta.tool_calls ?? []) {
          const index = call.index ?? 0
          let target = toolCalls.get(index)
          if (!target) { target = { index, id: '', name: '', arguments: '' }; toolCalls.set(index, target) }
          if (call.id) target.id = call.id
          if (call.function?.name) target.name += call.function.name
          if (call.function?.arguments) target.arguments += call.function.arguments
        }
      }
    },
  }
}

/** Responses 真流式：response.created → 增量 delta → item/content done → response.completed。 */
async function streamResponsesResponse(res, upstream, { body, publicModel }) {
  const acc = createStreamAccumulator()
  const { state } = acc
  const createdAt = Math.floor(Date.now() / 1000)
  const respId = 'resp_' + randomUUID().replace(/-/g, '').slice(0, 24)
  const msgId = 'msg_' + randomUUID().replace(/-/g, '').slice(0, 24)
  const send = event => {
    if (res.destroyed || res.writableEnded) return
    res.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`)
  }
  const skeleton = (status, extra = {}) => ({
    id: respId, object: 'response', created_at: createdAt, status, error: null, incomplete_details: null,
    model: publicModel, instructions: typeof body.instructions === 'string' ? body.instructions : null,
    output: [], output_text: '', usage: responsesUsage({}), ...extra,
  })
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  })
  res._qwStarted = true
  send({ type: 'response.created', response: skeleton('in_progress') })
  send({ type: 'response.in_progress', response: skeleton('in_progress') })

  let nextOutputIndex = 0
  let textIndex = -1
  const ensureText = () => {
    if (textIndex >= 0) return
    textIndex = nextOutputIndex++
    send({ type: 'response.output_item.added', output_index: textIndex, item: { type: 'message', id: msgId, status: 'in_progress', role: 'assistant', content: [] } })
    send({ type: 'response.content_part.added', item_id: msgId, output_index: textIndex, content_index: 0, part: { type: 'output_text', text: '', annotations: [] } })
  }
  const calls = new Map()
  const syncCalls = () => {
    for (const call of [...acc.toolCalls.values()].sort((a, b) => a.index - b.index)) {
      let info = calls.get(call.index)
      if (!info) { info = { started: false, outputIndex: -1, itemId: '', callId: '', argsSent: 0 }; calls.set(call.index, info) }
      info.callId = info.callId || call.id || 'call_' + randomUUID().replace(/-/g, '').slice(0, 20)
      if (!info.started && call.name) {
        info.started = true
        info.outputIndex = nextOutputIndex++
        info.itemId = 'fc_' + randomUUID().replace(/-/g, '').slice(0, 24)
        send({ type: 'response.output_item.added', output_index: info.outputIndex, item: { type: 'function_call', id: info.itemId, call_id: info.callId, name: call.name, arguments: '', status: 'in_progress' } })
      }
      if (info.started && call.arguments.length > info.argsSent) {
        const delta = call.arguments.slice(info.argsSent)
        info.argsSent = call.arguments.length
        send({ type: 'response.function_call_arguments.delta', item_id: info.itemId, output_index: info.outputIndex, delta })
      }
    }
  }
  try {
    for await (const chunk of readChatChunks(upstream, res)) {
      const before = state.content.length
      acc.push(chunk)
      if (state.content.length > before) {
        ensureText()
        send({ type: 'response.output_text.delta', item_id: msgId, output_index: textIndex, content_index: 0, delta: state.content.slice(before) })
      }
      syncCalls()
    }
    const outputItems = []
    if (textIndex >= 0) {
      const text = state.content
      send({ type: 'response.output_text.done', item_id: msgId, output_index: textIndex, content_index: 0, text })
      send({ type: 'response.content_part.done', item_id: msgId, output_index: textIndex, content_index: 0, part: { type: 'output_text', text, annotations: [] } })
      const item = { type: 'message', id: msgId, status: 'completed', role: 'assistant', content: [{ type: 'output_text', text, annotations: [] }] }
      send({ type: 'response.output_item.done', output_index: textIndex, item })
      outputItems[textIndex] = item
    }
    for (const call of [...acc.toolCalls.values()].sort((a, b) => a.index - b.index)) {
      const info = calls.get(call.index)
      if (!info) continue
      if (!info.started) {
        info.started = true
        info.outputIndex = nextOutputIndex++
        info.itemId = 'fc_' + randomUUID().replace(/-/g, '').slice(0, 24)
        send({ type: 'response.output_item.added', output_index: info.outputIndex, item: { type: 'function_call', id: info.itemId, call_id: info.callId, name: call.name || '', arguments: '', status: 'in_progress' } })
      }
      if (call.arguments.length > info.argsSent) {
        send({ type: 'response.function_call_arguments.delta', item_id: info.itemId, output_index: info.outputIndex, delta: call.arguments.slice(info.argsSent) })
        info.argsSent = call.arguments.length
      }
      send({ type: 'response.function_call_arguments.done', item_id: info.itemId, output_index: info.outputIndex, arguments: call.arguments })
      const item = { type: 'function_call', id: info.itemId, call_id: info.callId, name: call.name || '', arguments: call.arguments, status: 'completed' }
      send({ type: 'response.output_item.done', output_index: info.outputIndex, item })
      outputItems[info.outputIndex] = item
    }
    const responseObject = {
      ...skeleton('completed'),
      output: outputItems.filter(Boolean),
      output_text: state.content,
      ...(state.reasoning ? { reasoning_text: state.reasoning } : {}),
      usage: responsesUsage(state.usage ?? {}),
    }
    send({ type: 'response.completed', response: responseObject })
    res.end()
    return { usage: state.usage ?? {}, streamed: true }
  } catch (error) {
    const e = error instanceof ProviderError ? error : new ProviderError(redact(error.message || '上游流式响应中断'), 502)
    if (!res.destroyed && !res.writableEnded) {
      send({ type: 'response.failed', response: { ...skeleton('failed', { error: { code: e.code || 'server_error', message: e.message } }) } })
      res.end()
    }
    if (state.usage) e.usage = state.usage
    throw e
  }
}

function anthropicErrorType(status) {
  if (status === 429) return 'rate_limit_error'
  if (status === 401) return 'authentication_error'
  if (status === 403) return 'permission_error'
  return 'api_error'
}

/** Anthropic 真流式：message_start → content_block_* 增量 → message_delta → message_stop。 */
async function streamAnthropicResponse(res, upstream, { body, publicModel }) {
  const acc = createStreamAccumulator()
  const { state } = acc
  const estimatedInput = estimateInputTokens(body)
  const msgId = 'msg_' + randomUUID().replace(/-/g, '').slice(0, 24)
  const emit = (type, payload) => {
    if (res.destroyed || res.writableEnded) return
    res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...payload })}\n\n`)
  }
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  })
  res._qwStarted = true
  emit('message_start', {
    message: {
      id: msgId, type: 'message', role: 'assistant', model: publicModel, content: [],
      stop_reason: null, stop_sequence: null,
      usage: { input_tokens: estimatedInput, output_tokens: 0 },
    },
  })
  let nextBlock = 0
  let thinkingBlock = -1
  let textBlock = -1
  const tools = new Map()
  const syncTools = () => {
    for (const call of [...acc.toolCalls.values()].sort((a, b) => a.index - b.index)) {
      let info = tools.get(call.index)
      if (!info) { info = { block: -1, id: '', name: '', started: false, argsSent: 0 }; tools.set(call.index, info) }
      info.id = info.id || call.id
      if (!info.started && call.name) {
        info.started = true
        info.name = call.name
        info.block = nextBlock++
        emit('content_block_start', {
          index: info.block,
          content_block: { type: 'tool_use', id: info.id || ('toolu_' + randomUUID().replace(/-/g, '').slice(0, 20)), name: info.name, input: {} },
        })
      }
      if (info.started && call.arguments.length > info.argsSent) {
        const partial = call.arguments.slice(info.argsSent)
        info.argsSent = call.arguments.length
        emit('content_block_delta', { index: info.block, delta: { type: 'input_json_delta', partial_json: partial } })
      }
    }
  }
  try {
    for await (const chunk of readChatChunks(upstream, res)) {
      const before = state.content.length
      const beforeReasoning = state.reasoning.length
      acc.push(chunk)
      if (state.reasoning.length > beforeReasoning) {
        if (thinkingBlock < 0) {
          thinkingBlock = nextBlock++
          emit('content_block_start', { index: thinkingBlock, content_block: { type: 'thinking', thinking: '' } })
        }
        emit('content_block_delta', { index: thinkingBlock, delta: { type: 'thinking_delta', thinking: state.reasoning.slice(beforeReasoning) } })
      }
      if (state.content.length > before) {
        if (textBlock < 0) {
          textBlock = nextBlock++
          emit('content_block_start', { index: textBlock, content_block: { type: 'text', text: '' } })
        }
        emit('content_block_delta', { index: textBlock, delta: { type: 'text_delta', text: state.content.slice(before) } })
      }
      syncTools()
    }
    const opened = []
    if (thinkingBlock >= 0) {
      emit('content_block_delta', { index: thinkingBlock, delta: { type: 'signature_delta', signature: '' } })
      opened.push(thinkingBlock)
    }
    if (textBlock >= 0) opened.push(textBlock)
    for (const call of acc.toolCalls.values()) {
      const info = tools.get(call.index)
      if (info?.started) opened.push(info.block)
    }
    for (const index of [...new Set(opened)].sort((a, b) => a - b)) emit('content_block_stop', { index })
    const hasTools = acc.toolCalls.size > 0
    const stopReason = hasTools ? 'tool_use' : (state.finishReason === 'length' ? 'max_tokens' : 'end_turn')
    const promptTokens = state.usage?.prompt_tokens
    emit('message_delta', {
      delta: { stop_reason: stopReason, stop_sequence: null },
      usage: {
        output_tokens: state.usage?.completion_tokens ?? 0,
        ...(promptTokens !== undefined ? { input_tokens: promptTokens } : {}),
      },
    })
    emit('message_stop', {})
    res.end()
    return { usage: state.usage ?? {}, streamed: true }
  } catch (error) {
    const e = error instanceof ProviderError ? error : new ProviderError(redact(error.message || '上游流式响应中断'), 502)
    if (!res.destroyed && !res.writableEnded) {
      emit('error', { error: { type: anthropicErrorType(e.status), message: e.message } })
      res.end()
    }
    if (state.usage) e.usage = state.usage
    throw e
  }
}

async function attemptResponsesModel(res, key, body, rt, publicModel, upstream, started, clientSignal) {
  const wantsStream = body.stream === true
  const chatBody = responsesChatBody(body, upstream, { stream: wantsStream })
  const result = await runAttempts(res, key, {
    rt, publicModel, upstreamModel: upstream, started, clientSignal,
    accountId: typeof body?.accountId === 'string' ? body.accountId : '',
    invoke: async acc => {
      const up = await chatResponse(chatBody, acc, rt, { signer: prepareQwenworkInfer, signal: clientSignal })
      if (!wantsStream) {
        const data = await readJsonLimited(up)
        return { data, usage: data?.usage ?? {} }
      }
      return streamResponsesResponse(res, up, { body, publicModel })
    },
  })
  if (!result.ok) return result
  const usage = result.result.usage ?? {}
  return { ok: true, acc: result.acc, data: result.result.data, usage, attempts: result.attempts, streamed: result.result.streamed === true }
}

async function handleResponses(req, res, key) {
  const body = await readBody(req, 16 * 1024 * 1024)
  const hit = resolveModel(body?.model)
  if (!hit) {
    return fail(res, 400, `模型 ${body?.model} 不存在，可用：${listPublicModels().map(m => m.id).join(', ')}`)
  }
  const { publicModel } = hit
  const chain = modelChainFor(publicModel)
  if (!responsesMessages(body).length) return fail(res, 400, 'input 不能为空')
  const rt = runtimeInfo()
  if (!rt.ok) return fail(res, 503, rt.error, 'provider_unavailable')

  const started = Date.now()
  const clientAbort = new AbortController()
  const onClose = () => clientAbort.abort(new Error('client closed'))
  res.on('close', onClose)
  let lastError = null
  for (let index = 0; index < chain.length; index++) {
    const modelHit = resolveModel(chain[index])
    if (!modelHit) continue
    if (index > 0) {
      counters.incFallback?.()
      res.setHeader('X-Gateway-Fallback', publicModel)
      log({ type: 'chat_fallback', key: key.name, model: publicModel, fallback: modelHit.publicModel, api: 'responses', reason: redact(lastError?.message || '') })
    }
    const result = await attemptResponsesModel(res, key, body, rt, modelHit.publicModel, modelHit.upstream, started, clientAbort.signal)
    if (result.ok) {
      log({ type: 'chat', key: key.name, account: result.acc.email || result.acc.uid, model: modelHit.publicModel, stream: !!body.stream, ms: Date.now() - started, status: 200, attempts: result.attempts, api: 'responses', ...(result.usage.total_tokens ? { tokens: result.usage.total_tokens, usage: result.usage } : {}) })
      if (result.streamed) return
      const payload = buildResponsesPayload(result.data, body, modelHit.publicModel)
      return json(res, 200, payload.responseObject)
    }
    if (result.fatal) return
    lastError = result.error
    if (!fallbackEligible(lastError)) break
  }
  res.off?.('close', onClose)
  const e = lastError || new ProviderError('调用失败', 502)
  log({ type: 'chat_error', key: key.name, model: publicModel, ms: Date.now() - started, error: e.message })
  noteChatFailure(publicModel, e.message)
  return json(res, e.status || 502, { error: { message: e.message, type: e.code || 'upstream_error' } }, retryAfterHeaders(e))
}

// Anthropic Messages 兼容层：Claude Code 直接把 Base URL 指过来即可。
// stream:true 时把上游 chat 增量实时转成 Anthropic SSE 事件（message_start → content_block_* → message_delta → message_stop）。
function anthropicError(res, status, message, headers = null) {
  const type = anthropicErrorType(status)
  return json(res, status, { type: 'error', error: { type, message: redact(message) } }, headers)
}

/** 单模型的换号调用；成功时返回解析好的 Anthropic 响应，失败返回错误。 */
async function attemptMessagesModel(res, key, body, rt, publicModel, upstream, started, clientSignal) {
  const wantsStream = body.stream === true
  const chatBody = anthropicToChat(body, { model: upstream, stream: wantsStream })
  const result = await runAttempts(res, key, {
    rt, publicModel, upstreamModel: upstream, started, clientSignal,
    accountId: typeof body?.accountId === 'string' ? body.accountId : '',
    invoke: async acc => {
      const up = await chatResponse(chatBody, acc, rt, { signer: prepareQwenworkInfer, signal: clientSignal })
      if (!wantsStream) {
        const data = await readJsonLimited(up)
        return { data, usage: data?.usage ?? {} }
      }
      return streamAnthropicResponse(res, up, { body, publicModel })
    },
  })
  if (!result.ok) return result
  const usage = result.result.usage ?? {}
  const data = result.result.data
  return {
    ok: true, acc: result.acc, data, usage, attempts: result.attempts,
    streamed: result.result.streamed === true,
    response: data ? chatToAnthropic(data, { model: publicModel }) : null,
  }
}

async function handleMessages(req, res, key) {
  const body = await readBody(req, 16 * 1024 * 1024)
  const hit = resolveModel(body?.model)
  if (!hit) {
    return anthropicError(res, 400, `模型 ${body?.model} 不存在，可用：${listPublicModels().map(item => item.id).join(', ')}`)
  }
  const { publicModel } = hit
  const chain = modelChainFor(publicModel)
  const messages = anthropicMessages(body)
  if (!messages.length) return anthropicError(res, 400, 'messages 不能为空')
  const rt = runtimeInfo()
  if (!rt.ok) return anthropicError(res, 503, rt.error)

  const started = Date.now()
  const clientAbort = new AbortController()
  const onClose = () => clientAbort.abort(new Error('client closed'))
  res.on('close', onClose)
  let lastError = null
  for (let index = 0; index < chain.length; index++) {
    const modelHit = resolveModel(chain[index])
    if (!modelHit) continue
    if (index > 0) {
      counters.incFallback?.()
      res.setHeader('X-Gateway-Fallback', publicModel)
      log({ type: 'chat_fallback', key: key.name, model: publicModel, fallback: modelHit.publicModel, api: 'anthropic', reason: redact(lastError?.message || '') })
    }
    const result = await attemptMessagesModel(res, key, body, rt, modelHit.publicModel, modelHit.upstream, started, clientAbort.signal)
    if (result.ok) {
      log({
        type: 'chat', key: key.name, account: result.acc.email || result.acc.uid, model: modelHit.publicModel, stream: !!body.stream,
        ms: Date.now() - started, status: 200, attempts: result.attempts, api: 'anthropic',
        ...(result.usage.total_tokens ? { tokens: result.usage.total_tokens, usage: result.usage } : {}),
      })
      if (result.streamed) return
      return json(res, 200, result.response)
    }
    if (result.fatal) return
    lastError = result.error
    if (!fallbackEligible(lastError)) break
  }
  res.off?.('close', onClose)
  const e = lastError || new ProviderError('调用失败', 502)
  log({ type: 'chat_error', key: key.name, model: publicModel, ms: Date.now() - started, error: e.message })
  noteChatFailure(publicModel, e.message)
  return anthropicError(res, e.status || 502, e.message, retryAfterHeaders(e))
}

/** Claude Code 的 count_tokens：按字符数粗估（上游没有 tokenizer 接口） */
function estimateInputTokens(body) {
  const text = JSON.stringify(body ?? {})
  return Math.max(1, Math.ceil([...text].length / 3.5))
}

  return { handleChat, handleResponses, handleMessages, attemptChatModel, serveOnce, estimateInputTokens, readWithHeartbeat }
}
