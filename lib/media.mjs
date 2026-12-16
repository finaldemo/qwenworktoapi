// 千问办公「生图 / 视频 / 音乐」—— 逆向自官方客户端 2.6.1（resources/media-router）
//
// 两条通道（实测 2.6.1 客户端 app.asar）：
//   A. 旧版 OpenAPI（OpenApiMediaGenerationGateway，10 个端点）
//      POST {origin}/api/v2/service/pro/media/generations?Encode=0
//        { payload: JSON.stringify({ mediaType, operation:"generate"|"edit"|"text_to_video"…, model, parameters }),
//          encodeVersion:"0", requestId, sessionId }
//      GET  {origin}/api/v2/service/pro/media/tasks/{taskId}
//   B. MaaS（MaasMediaGenerationGateway，22 个端点）
//      POST /api/desktop-sessions  → { access_token, expires_at_ms }        （凭据签发，Bearer 账号 token）
//      POST {maasBase}{/vendors/…} → { task_info: { id, status } }           （X-Agent-Skills: qwenwork-router）
//      GET  {maasBase}{/vendors/…}/{taskId}
//
// 与聊天不同：媒体请求**不需要 WASM 签名**，只用账号 access token + 客户端头。
// 端点目录由 scripts/dump-media-catalog.mjs 从本机客户端导出到 lib/catalog.media.json，
// 里面同时带对外 id、真实 id、上游 vendor 路径和参数 schema —— 客户端升级后重跑脚本即可。
import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { GATEWAY, clientHeaders } from './constants.mjs'
import { ProviderError, redact } from './errors.mjs'

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)))
const CATALOG_FILE = path.join(ROOT, 'lib', 'catalog.media.json')

export const MEDIA_GENERATION_PATH = '/api/v2/service/pro/media/generations?Encode=0'
export const MEDIA_TASK_PATH = '/api/v2/service/pro/media/tasks'
// 客户端用的是这几个业务码：112 = 需要套餐/额度，118 = 需要升级客户端
const UPGRADE_REQUIRED_CODE = '112'
const TERMINAL_FAILED = new Set(['failed', 'rejected', 'cancelled', 'canceled', 'error', 'timeout'])

// 旧版（OpenAPI）媒体接口只认这张路由表：mediaType + operation + 短模型名。
// 实测 2026-12-15（账号：企业基础版）：
//   {mediaType:'image', operation:'generate', model:'open-image-2'} → 200 + task_id
//   {mediaType:'image', operation:'router',   model:'qwenwork/open-image-2/generation'} → 400 Unsupported image operation
// 表里没有的模型（happywan/seedance-2.5/qwen-image-3.0…）在这个通道上会被上游**静默降级成 open-image-2**，
// 所以这里显式拒绝，不要假装支持。
const LEGACY_ROUTES = new Map(Object.entries({
  'qwenwork/open-image-2/generation': { mediaType: 'image', operation: 'generate', model: 'open-image-2' },
  'qwenwork/open-image-2/edit': { mediaType: 'image', operation: 'edit', model: 'open-image-2' },
  'qwenwork/banana-image-2/generation': { mediaType: 'image', operation: 'generate', model: 'banana-image-2' },
  'qwenwork/banana-image-2/edit': { mediaType: 'image', operation: 'edit', model: 'banana-image-2' },
  'qwenwork/seedance-2.0/text-to-video': { mediaType: 'video', operation: 'text_to_video', model: 'seedance-2.0' },
  'qwenwork/seedance-2.0/image-to-video': { mediaType: 'video', operation: 'image_to_video', model: 'seedance-2.0' },
  'qwenwork/seedance-2.0/reference-to-video': { mediaType: 'video', operation: 'reference_images_to_video', model: 'seedance-2.0' },
  'alibaba/happy-horse-1.0/text-to-video': { mediaType: 'video', operation: 'text_to_video', model: 'happy-horse-1.0' },
  'alibaba/happy-horse-1.0/image-to-video': { mediaType: 'video', operation: 'image_to_video', model: 'happy-horse-1.0' },
  'minimax/minimax-music-2.5/generation': { mediaType: 'music', operation: 'text_to_music', model: 'minimax-music-2.5' },
}))

// ---- MaaS 通道（新模型：happywan / seedance-2.5 / wan3.0 / qwen-image-3.0 …） ----
export const MAAS_MINT_PATH = '/api/desktop-sessions'
export const MAAS_AGENT_SKILLS = 'qwenwork-router'
const MAAS_DEFAULT_BASE = 'https://api9.qwenwork.cn'
const MAAS_MINT_LEAD_MS = 120_000
const maasCredentials = new Map() // 账号 key → { token, expiresAt, sessionId }

export function maasBase() {
  return String(process.env.ENGINE_MAAS_BASE_URL || process.env.QW_MAAS_BASE_URL || MAAS_DEFAULT_BASE).replace(/\/+$/, '')
}
export function resetMaasCredentials() {
  maasCredentials.clear()
}

/**
 * 用账号 token 换 MaaS 媒体凭据（客户端同款：POST {gateway}/api/desktop-sessions）。
 * 凭据是 JWT，默认 2 小时；按账号缓存，过期前 2 分钟自动重签。
 */
export async function mintMaasCredential(auth, runtime, { fetchImpl = fetch, sessionId = randomUUID(), force = false, signal } = {}) {
  if (!auth?.access) throw new ProviderError('缺少账号令牌，无法签发 MaaS 凭据', 401, 'authentication_error')
  const cacheKey = String(auth.id ?? auth.uid ?? auth.email ?? auth.access.slice(-12))
  const cached = maasCredentials.get(cacheKey)
  if (!force && cached && cached.expiresAt - Date.now() > MAAS_MINT_LEAD_MS) return cached

  const response = await fetchImpl(`${mediaBase(auth)}${MAAS_MINT_PATH}`, {
    method: 'POST',
    headers: {
      ...clientHeaders(runtime || auth?.device || {}),
      Accept: 'application/json',
      'Content-Type': 'application/json',
      Authorization: `Bearer ${auth.access}`,
    },
    body: JSON.stringify({ session_id: sessionId }),
    signal: signal ?? AbortSignal.timeout(20000),
    redirect: 'error',
  })
  const text = await response.text()
  let value = null
  try { value = text ? JSON.parse(text) : null } catch { value = null }
  if (!response.ok) {
    const detail = redact(String(value?.message ?? value?.error ?? text.slice(0, 200) ?? ''))
    if (response.status === 401 || response.status === 403) {
      throw new ProviderError('MaaS 凭据签发失败（登录态无效或环境不匹配）', 401, 'authentication_error')
    }
    throw new ProviderError(`MaaS 凭据签发失败（HTTP ${response.status}）${detail ? `：${detail}` : ''}`, 502, 'maas_mint_failed')
  }
  const token = typeof value?.access_token === 'string' ? value.access_token : ''
  if (!token) throw new ProviderError('MaaS 凭据签发返回了空 token', 502, 'maas_mint_failed')
  const expiresAt = Number(value.expires_at_ms) || (Date.now() + (Number(value.ttl_ms) || 7_200_000))
  const credential = { token, expiresAt, sessionId: value.session_id || sessionId }
  maasCredentials.set(cacheKey, credential)
  return credential
}

function maasHeaders(credential) {
  return {
    Accept: 'application/json',
    'Content-Type': 'application/json',
    Authorization: `Bearer ${credential.token}`,
    'X-Agent-Skills': MAAS_AGENT_SKILLS,
    'x-session-id': credential.sessionId,
    'User-Agent': 'QwenWork/media-generation',
  }
}

async function parseMaasResponse(response) {
  const text = await response.text()
  let value = null
  try { value = text ? JSON.parse(text) : null } catch { value = null }
  if (!response.ok) {
    const err = value?.task_info?.error ?? value?.error ?? value
    const message = redact(String(err?.message ?? err?.detail ?? err?.title ?? text.slice(0, 300) ?? `MaaS 媒体接口 HTTP ${response.status}`))
    if (response.status === 401) throw new ProviderError('MaaS 媒体凭据失效', 401, 'authentication_error')
    if (response.status === 402 || response.status === 429) throw new ProviderError(message, response.status, 'insufficient_quota')
    if (response.status === 403) throw new ProviderError(message || '该账号没有使用此媒体模型的权限', 403, 'permission_error')
    throw new ProviderError(message, response.status >= 500 ? 502 : response.status, 'upstream_error')
  }
  if (!value || typeof value !== 'object') throw new ProviderError('MaaS 媒体接口返回了无效 JSON', 502)
  return value
}

let cached = null
export function loadCatalog(file = CATALOG_FILE) {
  if (cached && cached.file === file) return cached
  const raw = JSON.parse(readFileSync(file, 'utf8'))
  const byId = new Map()
  for (const endpoint of raw.endpoints ?? []) byId.set(endpoint.id, endpoint)
  cached = { file, clientVersion: raw.clientVersion ?? '', endpoints: raw.endpoints ?? [], byId }
  return cached
}

export function listMediaModels(outputType) {
  const list = loadCatalog().endpoints
  return outputType ? list.filter(endpoint => endpoint.outputType === outputType) : list
}

/** 该端点能不能走当前的 OpenAPI 媒体通道（旧版路由表里有才算） */
export function legacyRouteFor(endpointId) {
  return LEGACY_ROUTES.get(endpointId) ?? null
}
/** 'legacy' = 旧版 OpenAPI 通道；'maas' = 新 MaaS 通道（其余新模型都走这条） */
export function mediaChannelFor(endpointId) {
  return LEGACY_ROUTES.has(endpointId) ? 'legacy' : 'maas'
}
export function isMediaSupported(endpointId) {
  return loadCatalog().byId.has(endpointId)
}
/** 对外可用的媒体端点（两条通道合起来就是全部 22 个） */
export function listSupportedMediaModels(outputType) {
  return listMediaModels(outputType)
}

/** 对外简短名 → 端点 id 的别名表（只列当前通道真正支持的模型） */
const ALIASES = new Map(Object.entries({
  'open-image-2': 'qwenwork/open-image-2/generation',
  'qwenwork/open-image-2': 'qwenwork/open-image-2/generation',
  'gpt-image-2': 'qwenwork/open-image-2/generation',
  'open-image-2-edit': 'qwenwork/open-image-2/edit',
  'banana-image-2': 'qwenwork/banana-image-2/generation',
  'nano-banana-2': 'qwenwork/banana-image-2/generation',
  'banana-image-2-edit': 'qwenwork/banana-image-2/edit',
  'seedance-2.0': 'qwenwork/seedance-2.0/text-to-video',
  'seedance-2.0-image': 'qwenwork/seedance-2.0/image-to-video',
  'seedance-2.0-reference': 'qwenwork/seedance-2.0/reference-to-video',
  'happy-horse-1.0': 'alibaba/happy-horse-1.0/text-to-video',
  'happy-horse-1.0-image': 'alibaba/happy-horse-1.0/image-to-video',
  'happywan': 'alibaba/happywan/generation',
  'happy-wan': 'alibaba/happywan/generation',
  'banana-image-2-lite': 'qwenwork/banana-image-2-lite/generation',
  'qwen-image-3.0': 'alibaba/qwen-image-3.0/generation',
  'qwen-image-3.0-pro': 'alibaba/qwen-image-3.0-pro/generation',
  'wan3.0-video': 'alibaba/wan3.0-video/generation',
  'wan3.0-video-prime': 'alibaba/wan3.0-video-prime/generation',
  'seedance-2.5': 'qwenwork/seedance-2.5/text-to-video',
  'seedance-2.5-image': 'qwenwork/seedance-2.5/image-to-video',
  'minimax-music-2.5': 'minimax/minimax-music-2.5/generation',
  'music-2.5': 'minimax/minimax-music-2.5/generation',
}))

const DEFAULT_ENDPOINT = {
  image: 'qwenwork/open-image-2/generation',
  video: 'qwenwork/seedance-2.0/text-to-video',
  audio: 'minimax/minimax-music-2.5/generation',
}

/**
 * 解析模型名。接受完整端点 id、不带动作的端点 id、别名；空值用该类型默认端点。
 * 只返回当前通道支持的端点：`.id` 在不支持时返回 null，交给调用方提示可用列表。
 */
export function resolveMediaModel(outputType, name) {
  const catalog = loadCatalog()
  const want = String(name ?? '').trim()
  const defaultId = DEFAULT_ENDPOINT[outputType]
  if (!want) return defaultId ? catalog.byId.get(defaultId) ?? null : null

  const candidates = []
  if (catalog.byId.has(want)) candidates.push(catalog.byId.get(want))
  const lower = want.toLowerCase()
  if (ALIASES.has(lower)) candidates.push(catalog.byId.get(ALIASES.get(lower)))
  // 不带动作的端点 id：优先 generation，其次该模型下第一个动作
  const byModel = catalog.endpoints.filter(endpoint => endpoint.id.replace(/\/[^/]+$/, '').toLowerCase() === lower)
  candidates.push(byModel.find(endpoint => endpoint.action === 'generation'), ...byModel)
  // 短名兜底：qwen-image-3.0 → alibaba/qwen-image-3.0/generation
  const byShort = catalog.endpoints.filter(endpoint => endpoint.id.replace(/\/[^/]+$/, '').split('/').pop().toLowerCase() === lower)
  candidates.push(byShort.find(endpoint => endpoint.action === 'generation'), ...byShort)
  for (const endpoint of candidates) {
    if (!endpoint) continue
    if (outputType && endpoint.outputType !== outputType) continue
    return endpoint
  }
  return null
}

/**
 * 视频端点按输入形态自动挑动作：有参考素材 → reference-to-video；有首帧 → image-to-video；
 * 都没有 → text-to-video。模型不支持对应动作时退回原端点，由上游给明确报错。
 */
export function resolveVideoModel(name, { hasImage = false, hasReference = false } = {}) {
  const endpoint = resolveMediaModel('video', name)
  if (!endpoint) return null
  const modelBase = endpoint.id.replace(/\/[^/]+$/, '')
  const wanted = hasReference ? ['reference-to-video', 'image-to-video'] : hasImage ? ['image-to-video'] : []
  for (const action of wanted) {
    const candidate = loadCatalog().byId.get(`${modelBase}/${action}`)
    if (candidate && isMediaSupported(candidate.id)) return candidate
  }
  return endpoint
}
function parameterNames(endpoint) {
  return new Set((endpoint.parameters ?? []).map(parameter => parameter.name))
}

function pick(endpoint, source, mapping) {
  const allowed = parameterNames(endpoint)
  const out = {}
  for (const [from, to] of Object.entries(mapping)) {
    if (source[from] === undefined || source[from] === null) continue
    if (!allowed.has(to)) continue
    out[to] = source[from]
  }
  return out
}

/** "1024x1024" / "1024*1024" → {width,height}；非法返回 null */
export function parseSize(size) {
  const match = String(size ?? '').trim().match(/^(\d{2,5})\s*[x*×]\s*(\d{2,5})$/i)
  if (!match) return null
  const width = Number(match[1]), height = Number(match[2])
  return width > 0 && height > 0 ? { width, height } : null
}

const RATIOS = [[21, 9], [16, 9], [4, 3], [1, 1], [3, 4], [9, 16]]
export function aspectRatioOf(size) {
  const parsed = parseSize(size)
  if (!parsed) return null
  const target = parsed.width / parsed.height
  let best = null, bestDiff = Infinity
  for (const [w, h] of RATIOS) {
    const diff = Math.abs(Math.log(target) - Math.log(w / h))
    if (diff < bestDiff) { bestDiff = diff; best = `${w}:${h}` }
  }
  return best
}

export function resolutionOf(size) {
  const parsed = parseSize(size)
  if (!parsed) return null
  const max = Math.max(parsed.width, parsed.height)
  if (max >= 3000) return '1080P'
  if (max >= 1200) return '720P'
  return '480P'
}

/** 图片端点的分辨率档是 1K/2K/4K，和视频的 480P/720P/1080P 不是一套 */
export function imageResolutionOf(size) {
  const parsed = parseSize(size)
  if (!parsed) return null
  const max = Math.max(parsed.width, parsed.height)
  if (max >= 3000) return '4K'
  if (max >= 1500) return '2K'
  return '1K'
}

/**
 * OpenAI images 请求 → 上游 parameters。
 * 不同端点参数名不一样（size 用 1024x1024 / 1024*1024 / aspect_ratio），按端点 schema 适配。
 */
export function buildImageParameters(endpoint, input) {
  const allowed = parameterNames(endpoint)
  const parameters = {}
  if (typeof input.prompt === 'string') parameters.prompt = input.prompt
  if (input.negative_prompt !== undefined && allowed.has('negative_prompt')) parameters.negative_prompt = String(input.negative_prompt)

  const n = Number(input.n)
  if (allowed.has('n') && Number.isFinite(n) && n >= 1) parameters.n = Math.min(Math.floor(n), 4)
  if (allowed.has('quality') && typeof input.quality === 'string') parameters.quality = input.quality

  const size = parseSize(input.size)
  if (size && allowed.has('size')) {
    const usesStar = /qwen-image/.test(endpoint.id)
    parameters.size = usesStar ? `${size.width}*${size.height}` : `${size.width}x${size.height}`
  }
  if (size && allowed.has('aspect_ratio') && !allowed.has('size')) {
    const ratio = aspectRatioOf(input.size)
    if (ratio) parameters.aspect_ratio = ratio
  }
  if (size && allowed.has('resolution') && !allowed.has('size')) {
    const resolution = imageResolutionOf(input.size)
    if (resolution) parameters.resolution = resolution
  }
  if (allowed.has('seed') && Number.isInteger(Number(input.seed))) parameters.seed = Number(input.seed)
  if (allowed.has('prompt_extend') && typeof input.prompt_extend === 'boolean') parameters.prompt_extend = input.prompt_extend
  // 图生图 / 编辑：images 数组 + mask（上游只收 URL 或 data URL）
  if (allowed.has('images')) {
    const list = []
    if (Array.isArray(input.images)) list.push(...input.images)
    if (typeof input.image === 'string') list.push(input.image)
    if (typeof input.image_url === 'string') list.push(input.image_url)
    if (list.length) parameters.images = list.map(String)
  }
  if (allowed.has('mask') && typeof input.mask === 'string' && input.mask) parameters.mask = input.mask
  return parameters
}

/** 图像编辑入口：模型没指明 edit 时自动切到同模型的 /edit 端点 */
export function resolveImageEditEndpoint(name) {
  const base = resolveMediaModel('image', name)
  if (!base) return null
  if (base.action === 'edit') return base
  const editId = base.id.replace(/\/[^/]+$/, '/edit')
  return loadCatalog().byId.get(editId) ?? null
}

/** 音乐（minimax-music-2.5）参数：把 OpenAI 风格字段映射成上游参数名 */
export function buildMusicParameters(endpoint, input) {
  const allowed = parameterNames(endpoint)
  const parameters = {}
  const put = (key, value) => { if (value !== undefined && value !== null && allowed.has(key)) parameters[key] = value }
  if (typeof input.prompt === 'string' && input.prompt.trim()) parameters.prompt = input.prompt.trim()
  const lyrics = input.lyrics_prompt ?? input.lyrics
  if (typeof lyrics === 'string' && lyrics.trim()) put('lyrics_prompt', lyrics)
  if (typeof input.lyrics_optimizer === 'boolean') put('lyrics_optimizer', input.lyrics_optimizer)
  // 上游实测：不给歌词时必须显式 lyrics_optimizer=true，否则报
  // field "lyrics" provide lyrics (or legacy lyrics_prompt), or prompt with lyrics_optimizer=true
  else if (!lyrics && parameters.prompt) put('lyrics_optimizer', true)
  if (typeof input.is_instrumental === 'boolean') put('is_instrumental', input.is_instrumental)
  const format = input.audio_format ?? input.format
  if (typeof format === 'string') put('audio_format', format)
  if (input.sample_rate !== undefined && Number.isFinite(Number(input.sample_rate))) put('sample_rate', Number(input.sample_rate))
  if (input.bitrate !== undefined && Number.isFinite(Number(input.bitrate))) put('bitrate', Number(input.bitrate))
  if (typeof input.output_format === 'string') put('output_format', input.output_format)
  return parameters
}

/** OpenAI videos 请求 → 上游 parameters（时长/分辨率/画幅/首帧） */
export function buildVideoParameters(endpoint, input) {
  const allowed = parameterNames(endpoint)
  const parameters = {}
  if (typeof input.prompt === 'string' && input.prompt.trim()) parameters.prompt = input.prompt

  const seconds = Number(input.seconds ?? input.duration)
  if (allowed.has('duration') && Number.isFinite(seconds) && seconds > 0) parameters.duration = Math.round(seconds)
  const size = parseSize(input.size)
  if (size) {
    if (allowed.has('resolution')) {
      const resolution = resolutionOf(input.size)
      if (resolution) parameters.resolution = resolution
    }
    const ratio = aspectRatioOf(input.size)
    if (ratio) {
      if (allowed.has('ratio')) parameters.ratio = ratio
      else if (allowed.has('aspect_ratio')) parameters.aspect_ratio = ratio
    }
  }
  const images = Array.isArray(input.images) ? input.images.map(String) : []
  const referenceImages = Array.isArray(input.reference_images) ? input.reference_images.map(String) : []
  // 首帧的三种写法：first_frame / input_reference / images[0]（面板与非 OpenAI 客户端常用 images 数组）
  let firstFrame = input.first_frame ?? input.input_reference
  if (!firstFrame && images.length && (allowed.has('first_frame') || allowed.has('image'))) firstFrame = images[0]
  if (firstFrame && allowed.has('first_frame')) parameters.first_frame = String(firstFrame)
  if (firstFrame && !allowed.has('first_frame') && allowed.has('image')) parameters.image = String(firstFrame)
  if (images.length && allowed.has('images')) parameters.images = images
  if (referenceImages.length && allowed.has('reference_images')) parameters.reference_images = referenceImages
  if (typeof input.watermark === 'boolean' && allowed.has('watermark')) parameters.watermark = input.watermark
  if (typeof input.audio === 'boolean' && allowed.has('audio')) parameters.audio = input.audio
  return parameters
}

/** 上游任务响应 → 归一化结构（客户端 parseTask 的同一套字段） */
export function parseMediaTask(value, fallbackType = '') {
  const record = value && typeof value === 'object' ? value : {}
  const info = record.task_info && typeof record.task_info === 'object' ? record.task_info : {}
  const id = record.task_id ?? record.id ?? info.id ?? ''
  const status = String(record.status ?? info.status ?? 'pending').toLowerCase()
  const mediaType = ['image', 'video', 'music'].includes(record.media_type) ? record.media_type : fallbackType
  const raw = record.artifacts ?? record.results
    ?? record.images ?? record.videos ?? record.audios
    ?? record.image ?? record.video ?? record.audio ?? []
  const list = Array.isArray(raw) ? raw : [raw]
  const artifacts = list.flatMap(item => {
    if (typeof item === 'string' && item) return [{ url: item }]
    if (!item || typeof item !== 'object') return []
    const url = item.url ?? item.download_url ?? item.video_url ?? item.audio_url
    return typeof url === 'string' && url ? [{ url, mimeType: item.content_type }] : []
  })
  const error = record.error ?? info.error ?? null
  const message = typeof error === 'string' ? error
    : error && typeof error === 'object' ? (error.message ?? error.detail ?? error.title ?? '') : ''
  return {
    id: String(id), status, mediaType,
    progress: typeof record.progress === 'number' ? record.progress : (typeof info.progress === 'number' ? info.progress : null),
    artifacts,
    error: message ? redact(String(message)) : '',
    model: typeof record.model === 'string' ? record.model : '',
  }
}

export const isTerminalStatus = status => status === 'succeeded' || status === 'completed' || TERMINAL_FAILED.has(status)

function mediaBase(auth) {
  return String(auth?.origin || GATEWAY).replace(/\/+$/, '')
}

function mediaHeaders(auth, runtime) {
  return {
    ...clientHeaders(runtime || auth?.device || {}),
    Accept: 'application/json',
    'Content-Type': 'application/json',
    Authorization: `Bearer ${auth.access}`,
  }
}

async function parseJsonResponse(response) {
  const text = await response.text()
  let value = null
  try { value = text ? JSON.parse(text) : null } catch { value = null }
  if (!response.ok) {
    const code = String(value?.code ?? value?.task_info?.error?.code ?? '')
    const detail = value?.task_info?.error?.message ?? value?.error?.message ?? value?.message ?? value?.error
    const message = redact(String(detail || text.slice(0, 300) || `媒体接口 HTTP ${response.status}`))
    if (response.status === 401) throw new ProviderError('千问办公登录已失效，请重新授权账号', 401, 'authentication_error')
    if (code === UPGRADE_REQUIRED_CODE) throw new ProviderError('该账号当前套餐没有生图/视频额度，或需要升级客户端版本', 402, 'insufficient_quota')
    if (response.status === 402 || response.status === 429) throw new ProviderError(message, response.status, 'insufficient_quota')
    if (response.status === 403) throw new ProviderError(message || '该账号没有使用此媒体模型的权限', 403, 'permission_error')
    throw new ProviderError(message, response.status >= 500 ? 502 : response.status, 'upstream_error')
  }
  if (!value || typeof value !== 'object') throw new ProviderError('媒体接口返回了无效 JSON', 502)
  return value
}

/**
 * 提交媒体任务；返回归一化任务（含 id / channel / route）。
 * 旧版路由表里的模型走 OpenAPI 通道，其余走 MaaS（先签发凭据再直连 vendor 路径）。
 */
export async function submitMediaTask(endpoint, parameters, auth, runtime, { fetchImpl = fetch, signal, requestId = randomUUID(), sessionId } = {}) {
  if (!auth?.access) throw new ProviderError('缺少账号令牌，无法调用媒体接口', 401, 'authentication_error')
  if (!endpoint?.submitPath) throw new ProviderError('媒体端点缺少上游路径，请重新生成 lib/catalog.media.json', 500, 'configuration_error')
  const channel = mediaChannelFor(endpoint.id)

  if (channel === 'maas') {
    const credential = await mintMaasCredential(auth, runtime, { fetchImpl, sessionId: sessionId ?? requestId, signal })
    const response = await fetchImpl(`${maasBase()}${endpoint.submitPath}`, {
      method: 'POST',
      headers: maasHeaders(credential),
      body: JSON.stringify(parameters),
      signal: signal ?? AbortSignal.timeout(60000),
      redirect: 'error',
    })
    const task = parseMediaTask(await parseMaasResponse(response), endpoint.outputType)
    if (!task.id) throw new ProviderError('MaaS 媒体接口没有返回任务 ID', 502)
    return { ...task, channel, route: endpoint.submitPath }
  }

  const route = legacyRouteFor(endpoint.id)
  const payload = { mediaType: route.mediaType, operation: route.operation, model: route.model, parameters }
  const body = {
    payload: JSON.stringify(payload),
    encodeVersion: '0',
    requestId,
    sessionId: requestId,
  }
  const response = await fetchImpl(`${mediaBase(auth)}${MEDIA_GENERATION_PATH}`, {
    method: 'POST',
    headers: mediaHeaders(auth, runtime),
    body: JSON.stringify(body),
    signal: signal ?? AbortSignal.timeout(60000),
    redirect: 'error',
  })
  const value = await parseJsonResponse(response)
  const task = parseMediaTask(value, endpoint.outputType)
  if (!task.id) throw new ProviderError('媒体接口没有返回任务 ID', 502)
  return { ...task, channel, route: endpoint.submitPath }
}

/** 查询任务；MaaS 要走 vendor 路径 + 任务 ID，旧版通道走统一 /media/tasks/{id} */
export async function fetchMediaTask(taskId, auth, runtime, { fetchImpl = fetch, signal, channel = 'legacy', route } = {}) {
  if (!auth?.access) throw new ProviderError('缺少账号令牌，无法查询媒体任务', 401, 'authentication_error')
  if (channel === 'maas') {
    if (!route) throw new ProviderError('MaaS 任务缺少上游路径，无法查询', 500, 'configuration_error')
    const credential = await mintMaasCredential(auth, runtime, { fetchImpl, signal })
    const response = await fetchImpl(`${maasBase()}${route}/${encodeURIComponent(taskId)}`, {
      method: 'GET',
      headers: maasHeaders(credential),
      signal: signal ?? AbortSignal.timeout(30000),
      redirect: 'error',
    })
    return parseMediaTask(await parseMaasResponse(response))
  }
  const response = await fetchImpl(`${mediaBase(auth)}${MEDIA_TASK_PATH}/${encodeURIComponent(taskId)}`, {
    method: 'GET',
    headers: mediaHeaders(auth, runtime),
    signal: signal ?? AbortSignal.timeout(30000),
    redirect: 'error',
  })
  return parseMediaTask(await parseJsonResponse(response))
}

// 客户端同款节奏：立刻查一次，首分钟 5s，5 分钟内 10s，之后 20s
export function nextPollDelay(elapsedMs) {
  if (elapsedMs < 60_000) return 5_000
  if (elapsedMs < 300_000) return 10_000
  return 20_000
}

const sleep = (ms, signal) => new Promise((resolve, reject) => {
  if (signal?.aborted) return reject(signal.reason)
  const timer = setTimeout(() => { cleanup(); resolve() }, ms)
  const stop = () => { clearTimeout(timer); cleanup(); reject(signal.reason) }
  const cleanup = () => signal?.removeEventListener('abort', stop)
  signal?.addEventListener('abort', stop, { once: true })
})

/** 轮询到终态；超时抛 504，任务仍在跑（调用方可以拿 id 再查） */
export async function waitForMediaTask(task, auth, runtime, { timeoutMs = 300_000, signal, fetchImpl = fetch, now = Date.now } = {}) {
  const descriptor = typeof task === 'string' ? { id: task } : task
  const started = now()
  let last = null
  while (now() - started < timeoutMs) {
    const current = await fetchMediaTask(descriptor.id, auth, runtime, {
      fetchImpl, signal, channel: descriptor.channel, route: descriptor.route,
    })
    last = current
    if (isTerminalStatus(current.status)) {
      if (TERMINAL_FAILED.has(current.status)) throw new ProviderError(current.error || `媒体任务失败（${current.status}）`, 502, 'upstream_error')
      return { ...current, channel: descriptor.channel, route: descriptor.route }
    }
    await sleep(nextPollDelay(now() - started), signal)
  }
  throw Object.assign(new ProviderError('媒体任务仍在生成，请稍后用任务 ID 再查', 504, 'media_timeout'), { task: last })
}

/** OpenAI /v1/images/generations 响应 */
export function toImageResponse(task, model) {
  return {
    created: Math.floor(Date.now() / 1000),
    data: task.artifacts.map(artifact => ({ url: artifact.url, revised_prompt: undefined })),
    model,
    task_id: task.id,
    status: task.status,
    progress: task.progress ?? (isTerminalStatus(task.status) && !TERMINAL_FAILED.has(task.status) ? 100 : 0),
  }
}

/** OpenAI /v1/videos 响应（异步任务对象）。createdAt 用任务入池时间，避免每次轮询都变成「刚刚创建」 */
export function toVideoObject(task, { model = '', prompt = '', seconds = null, createdAt = null } = {}) {
  const status = task.status === 'succeeded' || task.status === 'completed' ? 'completed'
    : TERMINAL_FAILED.has(task.status) ? 'failed'
      : task.status === 'pending' || task.status === 'queued' ? 'queued' : 'in_progress'
  return {
    id: task.id,
    object: 'video',
    model,
    status,
    progress: task.progress ?? (status === 'completed' ? 100 : 0),
    created_at: Math.floor((createdAt ?? Date.now()) / 1000),
    seconds: seconds ?? undefined,
    prompt: prompt || undefined,
    ...(status === 'failed' ? { error: { code: 'generation_failed', message: task.error || '视频生成失败' } } : {}),
  }
}
