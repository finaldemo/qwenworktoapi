// 媒体编排：生图 / 图片编辑 / 音乐 / 视频，以及产物画廊收录。
// 从 server.mjs 抽出，依赖通过 ctx 注入；端点目录与参数构造在 lib/media.mjs（纯函数）。
import { readJson, writeJsonAtomic } from './store.mjs'
import { withSchema } from './schema.mjs'
import { pruneMediaTaskMap } from './media-tasks.mjs'

export function createMediaHandlers(ctx) {
  const {
    DATA,
    MAX_RETRIES,
    MediaGallery,
    ProviderError,
    acquireAccount,
    accountFailure,
    accountSuccess,
    buildImageParameters,
    buildMusicParameters,
    buildVideoParameters,
    fail,
    fetchMediaTask,
    fileToDataUrl,
    inflight,
    json,
    listSupportedMediaModels,
    log,
    noteAccountLatency,
    parseMultipart,
    path,
    readBody,
    readRawBody,
    redact,
    refreshAccount,
    resolveImageEditEndpoint,
    resolveMediaModel,
    resolveVideoModel,
    runtimeInfo,
    sleep,
    state,
    submitMediaTask,
    toImageResponse,
    toVideoObject,
    waitForMediaTask,
  } = ctx

// ---------- 媒体：生图 / 视频 / 音乐 ----------
// 官方 2.6.x 的媒体接口不需要 WASM 签名，只用账号 token；端点目录来自 lib/catalog.media.json。
const MEDIA_IMAGE_TIMEOUT = Number(process.env.QW_MEDIA_IMAGE_TIMEOUT_MS || 300000)
const MEDIA_AUDIO_TIMEOUT = Number(process.env.QW_MEDIA_AUDIO_TIMEOUT_MS || 300000)
const MEDIA_TASKS_FILE = path.join(DATA, 'media-tasks.json')
const MEDIA_TASKS_MAX = Math.max(100, Number(process.env.QW_MEDIA_TASKS_MAX || 2000))
// 任务索引保留时长：0 = 不按时间清理（仍受 MEDIA_TASKS_MAX 上限约束）
const MEDIA_TASKS_TTL_MS = Math.max(0, Number(process.env.QW_MEDIA_TASKS_TTL_MS ?? 7 * 24 * 3600 * 1000))
// 媒体产物画廊：索引 + 可选本地落盘（QW_GALLERY_SAVE_FILES=false 可只存链接）
const mediaGallery = new MediaGallery(DATA, {
  maxBytes: Number(process.env.QW_GALLERY_MAX_BYTES || 20 * 1024 * 1024),
  totalBytes: Number(process.env.QW_GALLERY_TOTAL_BYTES || 2 * 1024 * 1024 * 1024),
  saveFiles: process.env.QW_GALLERY_SAVE_FILES !== 'false',
})
// taskId → { accountId, endpointId, mediaType, channel, route, model, prompt, seconds, createdAt }
// 落盘是必须的：重启后异步任务（尤其 MaaS 通道的 12 个端点）要能找回账号与通道，否则只会 404 或查错号。
const mediaTasks = new Map()
try {
  const saved = readJson(MEDIA_TASKS_FILE, null)
  if (saved && typeof saved === 'object') {
    const cutoff = MEDIA_TASKS_TTL_MS > 0 ? Date.now() - MEDIA_TASKS_TTL_MS : 0
    for (const [id, item] of Object.entries(saved)) {
      // schemaVersion 之类的元数据键不是任务，跳过
      if (!item || typeof item !== 'object') continue
      if (item.createdAt > cutoff) mediaTasks.set(id, item)
    }
  }
} catch (error) {
  console.error(`[qwenwork2api] media-tasks.json 读取失败（忽略）：${error.message}`)
}
let mediaTasksTimer = null
function persistMediaTasks() {
  const out = {}
  for (const [id, item] of mediaTasks) out[id] = item
  writeJsonAtomic(MEDIA_TASKS_FILE, withSchema(out), {
    onError: error => {
      ctx.counters?.incPersistError?.()
      console.error(`[qwenwork2api] media-tasks.json 保存失败：${error.message}`)
    },
  })
}
function flushMediaTasks() {
  if (mediaTasksTimer) { clearTimeout(mediaTasksTimer); mediaTasksTimer = null }
  persistMediaTasks()
}
function saveMediaTasks() {
  if (mediaTasksTimer) return
  mediaTasksTimer = setTimeout(() => {
    mediaTasksTimer = null
    persistMediaTasks()
  }, 1000)
  mediaTasksTimer.unref?.()
}
/** 按 TTL 清理媒体任务索引（长任务查询/画廊仍保留产物）；返回删除条数。 */
function pruneMediaTasks(now = Date.now()) {
  const removed = pruneMediaTaskMap(mediaTasks, { now, ttlMs: MEDIA_TASKS_TTL_MS })
  if (removed) saveMediaTasks()
  return removed
}

// ---------- 幂等与重试语义 ----------
// 提交（会产生扣费）与轮询分开：轮询失败/超时绝不重新提交，只把 task_id 带回给调用方。
// 可选的 Idempotency-Key（请求头或 body.idempotency_key）在 24 小时内复用已提交的任务。
const MEDIA_IDEMPOTENCY_FILE = path.join(DATA, 'media-idempotency.json')
const MEDIA_IDEMPOTENCY_TTL = 24 * 3600 * 1000
const MEDIA_IDEMPOTENCY_MAX = 1000
const mediaIdempotency = new Map()
const pendingMediaSubmits = new Map()
try {
  const saved = readJson(MEDIA_IDEMPOTENCY_FILE, null)
  if (saved && typeof saved === 'object') {
    const cutoff = Date.now() - MEDIA_IDEMPOTENCY_TTL
    for (const [key, item] of Object.entries(saved)) {
      if (item && typeof item === 'object' && item.taskId && item.createdAt > cutoff) mediaIdempotency.set(key, item)
    }
  }
} catch (error) {
  console.error(`[qwenwork2api] media-idempotency.json 读取失败（忽略）：${error.message}`)
}
function saveIdempotency() {
  const cutoff = Date.now() - MEDIA_IDEMPOTENCY_TTL
  for (const [key, item] of mediaIdempotency) if (!item || item.createdAt <= cutoff) mediaIdempotency.delete(key)
  while (mediaIdempotency.size > MEDIA_IDEMPOTENCY_MAX) mediaIdempotency.delete(mediaIdempotency.keys().next().value)
  writeJsonAtomic(MEDIA_IDEMPOTENCY_FILE, withSchema(Object.fromEntries(mediaIdempotency)), {
    onError: error => {
      ctx.counters?.incPersistError?.()
      console.error(`[qwenwork2api] media-idempotency.json 保存失败：${error.message}`)
    },
  })
}
function idempotencyKeyOf(req, body) {
  const header = req?.headers?.['idempotency-key']
  const raw = (Array.isArray(header) ? header[0] : header) || body?.idempotency_key || body?.idempotencyKey || ''
  return String(raw || '').trim().slice(0, 200)
}
function reusedTask(idempotencyKey, endpointId) {
  if (!idempotencyKey) return null
  const entry = mediaIdempotency.get(idempotencyKey)
  if (!entry) return null
  if (Date.now() - entry.createdAt > MEDIA_IDEMPOTENCY_TTL) { mediaIdempotency.delete(idempotencyKey); saveIdempotency(); return null }
  if (entry.endpointId !== endpointId) throw new ProviderError('Idempotency-Key 已用于其它模型/端点', 400, 'idempotency_conflict')
  const record = mediaTasks.get(entry.taskId)
  const account = state.accounts.find(a => a.id === entry.accountId)
  if (!record || !account) return null
  return {
    task: { id: entry.taskId, status: 'pending', channel: record.channel ?? 'legacy', route: record.route },
    account,
    reused: true,
  }
}
async function submitIdempotent({ key, endpoint, parameters, rt, idempotencyKey, extra = {}, signal }) {
  const reused = reusedTask(idempotencyKey, endpoint.id)
  if (reused) {
    // 复用时尽量查一次当前状态（查不到就按 pending 返回，由调用方决定是否轮询）
    try {
      const current = await fetchMediaTask(reused.task.id, reused.account, rt, { channel: reused.task.channel, route: reused.task.route, signal })
      return { ...reused, task: { ...reused.task, ...current, id: reused.task.id } }
    } catch {
      return reused
    }
  }
  if (idempotencyKey) {
    const pending = pendingMediaSubmits.get(idempotencyKey)
    if (pending) {
      if (pending.endpointId !== endpoint.id) throw new ProviderError('Idempotency-Key 已用于其它模型/端点', 400, 'idempotency_conflict')
      return pending.promise
    }
  }
  const work = withMediaAccount(key, endpoint.id, async (acc, options = {}) => {
    const submitted = await submitMediaTask(endpoint, parameters, acc, rt, { signal: options.signal })
    rememberMediaTask(submitted, acc, endpoint, { ...extra, idempotencyKey })
    return { task: submitted, account: acc, reused: false }
  }, { signal })
  if (!idempotencyKey) return work
  pendingMediaSubmits.set(idempotencyKey, { endpointId: endpoint.id, promise: work })
  try { return await work } finally { pendingMediaSubmits.delete(idempotencyKey) }
}
async function pollMediaTask(submitted, account, rt, timeoutMs, signal) {
  try {
    return await waitForMediaTask(submitted, account, rt, { timeoutMs, signal })
  } catch (error) {
    if (error && typeof error === 'object' && !error.task) error.task = { id: submitted.id, status: submitted.status }
    throw error
  }
}

/** 客户端断开时取消媒体提交/轮询（不重新提交任务；已提交的 task 仍留在任务表里可再查）。 */
function clientAbortScope(res) {
  const controller = new AbortController()
  const onClose = () => controller.abort(new Error('客户端已断开连接'))
  res.on('close', onClose)
  return { signal: controller.signal, dispose: () => res.off?.('close', onClose) }
}

function rememberMediaTask(task, acc, endpoint, extra = {}) {
  mediaTasks.set(task.id, {
    accountId: acc.id,
    endpointId: endpoint.id,
    mediaType: endpoint.outputType,
    channel: task.channel ?? 'legacy',
    route: task.route ?? endpoint.submitPath,
    ...(extra.model ? { model: String(extra.model) } : {}),
    ...(extra.prompt ? { prompt: String(extra.prompt).slice(0, 2000) } : {}),
    ...(extra.seconds ? { seconds: Number(extra.seconds) } : {}),
    createdAt: Date.now(),
  })
  if (extra.idempotencyKey) {
    mediaIdempotency.set(String(extra.idempotencyKey), {
      taskId: task.id, accountId: acc.id, endpointId: endpoint.id, createdAt: Date.now(),
    })
    saveIdempotency()
  }
  saveMediaTasks()
  if (mediaTasks.size > MEDIA_TASKS_MAX) {
    const cutoff = Date.now() - 24 * 3600 * 1000
    for (const [id, item] of mediaTasks) if (item.createdAt < cutoff) mediaTasks.delete(id)
  }
  // 24 小时内的任务也可能超过上限：按插入顺序（≈创建时间）丢最旧的，硬上限兜底
  while (mediaTasks.size > MEDIA_TASKS_MAX) {
    const oldest = mediaTasks.keys().next().value
    mediaTasks.delete(oldest)
  }
}
async function accountForMediaTask(taskId) {
  const item = mediaTasks.get(taskId)
  if (item) {
    const acc = state.accounts.find(a => a.id === item.accountId)
    if (acc) return { account: acc, meta: item }
  }
  const acc = await acquireAccount({})
  return acc ? { account: acc, meta: null } : null
}

/**
 * 媒体调用也走号池：401/402/429/5xx 换号重试；与聊天共用每账号并发上限（排队/超时拒绝）。
 * 402 也重试，是因为「这个号没有生图额度」不等于「所有号都没有」。
 */
async function withMediaAccount(key, label, fn, { signal } = {}) {
  const tried = new Set()
  let lastErr = null
  for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
    let acc
    try {
      acc = await acquireAccount({ exclude: tried, signal })
    } catch (error) {
      throw error instanceof ProviderError ? error : new ProviderError(redact(error.message || '获取账号失败'), 503)
    }
    if (!acc) break
    tried.add(acc.id)
    try {
      inflight.enter(acc.id)
      try {
        const t0 = Date.now()
        const result = await fn(acc, { signal })
        noteAccountLatency?.(acc.id, Date.now() - t0)
        accountSuccess?.(acc)
        return result
      } finally {
        inflight.leave(acc.id)
      }
    } catch (error) {
      const e = error instanceof ProviderError ? error : new ProviderError(redact(error.message || '媒体接口调用失败'), 502)
      lastErr = e
      accountFailure?.(acc, e)
      if (e.status === 401) await refreshAccount(acc, { force: true }).catch(() => {})
      if (![401, 402, 429, 500, 502, 503, 504].includes(e.status) || attempt >= MAX_RETRIES) break
      log({ type: 'media_retry', key: key.name, account: acc.email || acc.uid, media: label, attempt: attempt + 1, error: e.message })
      await sleep(Math.min(2000, 500 * (attempt + 1)))
    }
  }
  throw lastErr ?? new ProviderError('没有可用的千问办公账号，请先在后台授权', 503, 'no_account')
}

function mediaErrorBody(error) {
  const e = error instanceof ProviderError ? error : new ProviderError(redact(error.message || '媒体接口调用失败'), 502)
  return { status: e.status, body: { error: { message: e.message, type: e.code, code: e.code } } }
}

/** 图像响应：默认 URL；response_format=b64_json 时下载产物转 base64（OpenAI 兼容） */
async function imageResponseBody(task, model, responseFormat) {
  if (responseFormat !== 'b64_json') return toImageResponse(task, model)
  const data = []
  for (const artifact of task.artifacts ?? []) {
    if (!artifact?.url) continue
    try {
      const r = await fetch(artifact.url, { signal: AbortSignal.timeout(60_000) })
      if (!r.ok) continue
      data.push({ b64_json: Buffer.from(await r.arrayBuffer()).toString('base64') })
    } catch {}
  }
  return { created: Math.floor(Date.now() / 1000), data, model, task_id: task.id }
}

/** 把已完成的媒体产物收进画廊（异步，失败不影响响应） */
function rememberGallery(task, { type, model, prompt, account }) {
  const artifacts = Array.isArray(task?.artifacts) ? task.artifacts.filter(item => item?.url) : []
  if (!artifacts.length) return
  mediaGallery.record({ taskId: task.id, type, model, prompt, artifacts, account }).catch(() => {})
}

async function handleImageGeneration(req, res, key) {
  const body = await readBody(req)
  const prompt = typeof body.prompt === 'string' ? body.prompt.trim() : ''
  if (!prompt) return fail(res, 400, 'prompt 不能为空')
  const endpoint = resolveMediaModel('image', body.model)
  if (!endpoint) {
    return json(res, 400, {
      error: {
        message: `未知或不支持的图像模型 ${body.model ?? '(默认)'}，可用：${listSupportedMediaModels('image').map(item => item.id).join(', ')}`,
        type: 'invalid_request_error',
      },
    })
  }
  const rt = runtimeInfo()
  if (!rt.ok) return fail(res, 503, rt.error, 'provider_unavailable')
  const parameters = buildImageParameters(endpoint, body)
  const idempotencyKey = idempotencyKeyOf(req, body)
  const started = Date.now()
  const abort = clientAbortScope(res)
  try {
    const { task: submitted, account } = await submitIdempotent({
      key, endpoint, parameters, rt, idempotencyKey, extra: { model: body.model, prompt }, signal: abort.signal,
    })
    const task = body.async === true ? submitted : await pollMediaTask(submitted, account, rt, MEDIA_IMAGE_TIMEOUT, abort.signal)
    log({ type: 'media', key: key.name, account: account.email || account.uid, model: endpoint.id, mediaType: 'image', ms: Date.now() - started, status: task.status })
    rememberGallery(task, { type: 'image', model: endpoint.id, prompt, account: account.email || account.uid })
    if (body.async === true) {
      return json(res, 200, { id: task.id, object: 'image.generation', status: task.status, progress: task.progress ?? 0, model: endpoint.id, task_id: task.id })
    }
    return json(res, 200, await imageResponseBody(task, body.model || endpoint.id, body.response_format))
  } catch (error) {
    if (abort.signal.aborted) {
      log({ type: 'media_error', key: key.name, model: endpoint.id, mediaType: 'image', ms: Date.now() - started, error: '客户端已断开连接', clientClosed: true })
      return
    }
    const { status, body: payload } = mediaErrorBody(error)
    const extra = error?.task?.id ? { task_id: error.task.id } : {}
    log({ type: 'media_error', key: key.name, model: endpoint.id, mediaType: 'image', ms: Date.now() - started, error: payload.error.message })
    return json(res, status, { ...payload, ...extra })
  } finally {
    abort.dispose()
  }
}

async function handleImageEdit(req, res, key) {
  const contentType = String(req.headers['content-type'] || '')
  let input = {}
  if (contentType.includes('multipart/form-data')) {
    const parsed = parseMultipart(await readRawBody(req, 32 * 1024 * 1024), contentType)
    if (!parsed) return fail(res, 400, 'multipart 请求缺少 boundary')
    input = { ...parsed.fields }
    const images = []
    for (const [name, list] of Object.entries(parsed.files)) {
      if (name === 'mask') { if (list[0]) input.mask = fileToDataUrl(list[0]); continue }
      if (name === 'image' || name === 'images' || name === 'image[]') for (const file of list) images.push(fileToDataUrl(file))
    }
    if (typeof input.image === 'string' && input.image.trim()) images.unshift(input.image.trim())
    if (typeof input.images === 'string' && input.images.trim()) {
      try { const parsedList = JSON.parse(input.images); if (Array.isArray(parsedList)) images.push(...parsedList.map(String)) } catch { images.push(...input.images.split(',').map(s => s.trim()).filter(Boolean)) }
    }
    if (images.length) input.images = images
  } else {
    input = await readBody(req, 32 * 1024 * 1024)
  }
  const prompt = typeof input.prompt === 'string' ? input.prompt.trim() : ''
  if (!prompt) return fail(res, 400, 'prompt 不能为空')
  const endpoint = resolveImageEditEndpoint(input.model)
  if (!endpoint) {
    return json(res, 400, {
      error: {
        message: `没有可用的图像编辑模型 ${input.model ?? '(默认)'}，可用：${listSupportedMediaModels('image').filter(item => item.action === 'edit').map(item => item.id).join(', ')}`,
        type: 'invalid_request_error',
      },
    })
  }
  const images = Array.isArray(input.images) ? input.images.filter(Boolean) : []
  if (!images.length) return fail(res, 400, '图像编辑需要至少一张图片（multipart 的 image 文件或 JSON 的 images 数组）')
  const rt = runtimeInfo()
  if (!rt.ok) return fail(res, 503, rt.error, 'provider_unavailable')
  const parameters = buildImageParameters(endpoint, { ...input, images })
  const idempotencyKey = idempotencyKeyOf(req, input)
  const isAsync = input.async === true || input.async === 'true'
  const started = Date.now()
  const abort = clientAbortScope(res)
  try {
    const { task: submitted, account } = await submitIdempotent({
      key, endpoint, parameters, rt, idempotencyKey, extra: { model: input.model, prompt }, signal: abort.signal,
    })
    const task = isAsync ? submitted : await pollMediaTask(submitted, account, rt, MEDIA_IMAGE_TIMEOUT, abort.signal)
    log({ type: 'media', key: key.name, account: account.email || account.uid, model: endpoint.id, mediaType: 'image', mode: 'edit', ms: Date.now() - started, status: task.status })
    rememberGallery(task, { type: 'image', model: endpoint.id, prompt, account: account.email || account.uid })
    if (isAsync) {
      return json(res, 200, { id: task.id, object: 'image.edit', status: task.status, progress: task.progress ?? 0, model: endpoint.id, task_id: task.id })
    }
    return json(res, 200, await imageResponseBody(task, input.model || endpoint.id, input.response_format))
  } catch (error) {
    if (abort.signal.aborted) {
      log({ type: 'media_error', key: key.name, model: endpoint.id, mediaType: 'image', mode: 'edit', ms: Date.now() - started, error: '客户端已断开连接', clientClosed: true })
      return
    }
    const { status, body: payload } = mediaErrorBody(error)
    const extra = error?.task?.id ? { task_id: error.task.id } : {}
    log({ type: 'media_error', key: key.name, model: endpoint.id, mediaType: 'image', mode: 'edit', ms: Date.now() - started, error: payload.error.message })
    return json(res, status, { ...payload, ...extra })
  } finally {
    abort.dispose()
  }
}

async function handleMusic(req, res, key) {
  const body = await readBody(req)
  const prompt = typeof body.prompt === 'string' ? body.prompt.trim() : ''
  if (!prompt) return fail(res, 400, 'prompt 不能为空')
  const endpoint = resolveMediaModel('audio', body.model)
  if (!endpoint) {
    return json(res, 400, {
      error: {
        message: `未知或不支持的音乐模型 ${body.model ?? '(默认)'}，可用：${listSupportedMediaModels('audio').map(item => item.id).join(', ')}`,
        type: 'invalid_request_error',
      },
    })
  }
  const rt = runtimeInfo()
  if (!rt.ok) return fail(res, 503, rt.error, 'provider_unavailable')
  const parameters = buildMusicParameters(endpoint, body)
  const idempotencyKey = idempotencyKeyOf(req, body)
  const started = Date.now()
  const abort = clientAbortScope(res)
  try {
    const { task: submitted, account } = await submitIdempotent({
      key, endpoint, parameters, rt, idempotencyKey, extra: { model: body.model, prompt }, signal: abort.signal,
    })
    const task = body.async === true ? submitted : await pollMediaTask(submitted, account, rt, MEDIA_AUDIO_TIMEOUT, abort.signal)
    log({ type: 'media', key: key.name, account: account.email || account.uid, model: endpoint.id, mediaType: 'audio', ms: Date.now() - started, status: task.status })
    rememberGallery(task, { type: 'audio', model: endpoint.id, prompt, account: account.email || account.uid })
    if (body.async === true) {
      return json(res, 200, { id: task.id, object: 'audio.generation', status: task.status, progress: task.progress ?? 0, model: endpoint.id, task_id: task.id })
    }
    return json(res, 200, {
      id: task.id, object: 'audio.generation', model: endpoint.id, status: task.status,
      data: task.artifacts.map(item => ({ url: item.url })),
    })
  } catch (error) {
    if (abort.signal.aborted) {
      log({ type: 'media_error', key: key.name, model: endpoint.id, mediaType: 'audio', ms: Date.now() - started, error: '客户端已断开连接', clientClosed: true })
      return
    }
    const { status, body: payload } = mediaErrorBody(error)
    const extra = error?.task?.id ? { task_id: error.task.id } : {}
    log({ type: 'media_error', key: key.name, model: endpoint.id, mediaType: 'audio', ms: Date.now() - started, error: payload.error.message })
    return json(res, status, { ...payload, ...extra })
  } finally {
    abort.dispose()
  }
}

async function handleVideoCreate(req, res, key) {
  const body = await readBody(req)
  const hasImage = typeof body.input_reference === 'string' || typeof body.first_frame === 'string'
  const hasReference = Array.isArray(body.images) || Array.isArray(body.reference_images)
  const endpoint = resolveVideoModel(body.model, { hasImage, hasReference })
  if (!endpoint) {
    return fail(res, 400, `未知或不支持的视频模型 ${body.model ?? '(默认)'}，可用：${listSupportedMediaModels('video').map(item => item.id).join(', ')}`)
  }
  const rt = runtimeInfo()
  if (!rt.ok) return fail(res, 503, rt.error, 'provider_unavailable')
  const parameters = buildVideoParameters(endpoint, body)
  if (!parameters.prompt && !parameters.first_frame && !parameters.image && !parameters.images && !parameters.reference_images) {
    return fail(res, 400, 'prompt 或首帧/参考图至少给一个')
  }
  // 传了参考图但该端点 schema 里没有对应字段时，buildVideoParameters 会静默丢掉 —— 这里明确报错，
  // 免得用户以为「图生视频」生效了，实际按文生视频出片。
  const wantedReference = Array.isArray(body.images) || Array.isArray(body.reference_images)
    || typeof body.first_frame === 'string' || typeof body.input_reference === 'string'
  const gotReference = Boolean(parameters.first_frame || parameters.image || parameters.images || parameters.reference_images)
  if (wantedReference && !gotReference) {
    return json(res, 400, {
      error: {
        message: `模型 ${endpoint.id} 不接受参考图/首帧，只能纯文生视频；换一个支持图生视频的模型或去掉图片`,
        type: 'invalid_request_error',
      },
    })
  }
  const started = Date.now()
  const idempotencyKey = idempotencyKeyOf(req, body)
  const abort = clientAbortScope(res)
  try {
    const { task, account } = await submitIdempotent({
      key, endpoint, parameters, rt, idempotencyKey, signal: abort.signal,
      extra: { model: endpoint.id, prompt: parameters.prompt, seconds: parameters.duration },
    })
    log({ type: 'media', key: key.name, account: account.email || account.uid, model: endpoint.id, mediaType: 'video', ms: Date.now() - started, status: task.status })
    return json(res, 200, toVideoObject(task, { model: endpoint.id, prompt: parameters.prompt, seconds: parameters.duration }))
  } catch (error) {
    if (abort.signal.aborted) {
      log({ type: 'media_error', key: key.name, model: endpoint.id, mediaType: 'video', ms: Date.now() - started, error: '客户端已断开连接', clientClosed: true })
      return
    }
    const { status, body: payload } = mediaErrorBody(error)
    log({ type: 'media_error', key: key.name, model: endpoint.id, mediaType: 'video', ms: Date.now() - started, error: payload.error.message })
    return json(res, status, payload)
  } finally {
    abort.dispose()
  }
}

async function handleVideoTask(req, res, key, taskId, { content = false } = {}) {
  const rt = runtimeInfo()
  if (!rt.ok) return fail(res, 503, rt.error, 'provider_unavailable')
  const found = await accountForMediaTask(taskId)
  if (!found) return fail(res, 503, '没有可用账号查询该任务', 'no_account')
  const { account: acc, meta } = found
  try {
    let task
    try {
      task = await fetchMediaTask(taskId, acc, rt, { channel: meta?.channel, route: meta?.route })
    } catch (error) {
      // 401 时先续期再查一次；查询失败不换号、不重新提交任务
      if (error?.status !== 401) throw error
      await refreshAccount(acc, { force: true }).catch(() => {})
      task = await fetchMediaTask(taskId, acc, rt, { channel: meta?.channel, route: meta?.route })
    }
    const object = toVideoObject(task, {
      model: task.model || meta?.model || meta?.endpointId || '',
      prompt: meta?.prompt || '',
      seconds: meta?.seconds ?? null,
      createdAt: meta?.createdAt ?? null,
    })
    if (!content) return json(res, 200, object)
    const artifact = task.artifacts.find(item => item.url)
    if (!artifact) return fail(res, 404, '任务还没有产出视频', 'not_found')
    rememberGallery({ id: taskId, artifacts: task.artifacts }, { type: 'video', model: meta?.model || meta?.endpointId || '', prompt: meta?.prompt || '', account: acc.email || acc.uid })
    res.writeHead(302, { Location: artifact.url, 'Cache-Control': 'no-store' })
    return res.end()
  } catch (error) {
    const { status, body: payload } = mediaErrorBody(error)
    return json(res, status, payload)
  }
}

  return {
    handleImageGeneration, handleImageEdit, handleMusic, handleVideoCreate, handleVideoTask,
    mediaGallery, withMediaAccount, rememberMediaTask, accountForMediaTask, mediaErrorBody, rememberGallery,
    pruneMediaTasks,
    flushMediaTasks, persistMediaTasks,
  }
}
