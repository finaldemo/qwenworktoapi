// QwenWork Gateway — 千问办公 → OpenAI 兼容网关
// 基于 tianyn1990/qwenwork-magpie (MIT) 的 lib/ 实现，去掉 Magpie 宿主依赖，改为独立服务 + 管理后台。
import http from 'node:http'
import { once } from 'node:events'
import { readFileSync, writeFileSync, existsSync, mkdirSync, statSync, renameSync } from 'node:fs'
import { randomUUID, randomBytes, createHash } from 'node:crypto'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { GATEWAY, FALLBACK_VERSION, FALLBACK_RELEASE, clientHeaders } from './lib/constants.mjs'
import {
  resolveModel, catalogInfo, catalogSnapshot, listPublicModels,
  applyChatOverlay, loadChatOverlay, saveChatOverlay, buildChatOverlayEntry,
} from './lib/chatcatalog.mjs'
import { CHAT_MODES_PATH, parseChatModes, summarizeChatModes } from './lib/chatmodes.mjs'
import { buildModelEntries, filterModelEntries, chatModelEntries, mediaModelEntries } from './lib/modellist.mjs'
import { readSseProbe, probeResult } from './lib/probe.mjs'
import { startLogin, pollLogin, finishLogin, getAccount, renewAuth, organizationIdFromAccess, fetchIdentities, switchIdentity, identityFromAccess } from './lib/account.mjs'
import { chatResponse } from './lib/chat.mjs'
import { prepareQwenworkInfer } from './lib/wasm.mjs'
import { deriveMachineId, deviceProfile, newSalt } from './lib/fingerprint.mjs'
import { createRuntimeResolver, discoverRuntime } from './lib/runtime.mjs'
import { claimDaily, fetchBalance, fetchWallets, redeem, today } from './lib/earn.mjs'
import { ProviderError, errorResponse, redact } from './lib/errors.mjs'
import { rotateLogFile, usageFromText } from './lib/logutil.mjs'
import { LogIndex } from './lib/logindex.mjs'
import { createSseForwarder, renameModel } from './lib/sse.mjs'
import { DEFAULT_SETTINGS, SETTINGS_LIMITS, normalizeSettings, publicBranding } from './lib/settings.mjs'
import { PanelUsers } from './lib/panel-users.mjs'
import { generateSecret, otpauthUrl, verifyTotp } from './lib/totp.mjs'

import { LoginGuard } from './lib/login-guard.mjs'
import { createInflight } from './lib/inflight.mjs'
import { renderMetrics } from './lib/metrics.mjs'
import { createStreamProbe } from './lib/stream-probe.mjs'
import {
  anthropicMessages, anthropicToChat, chatToAnthropic,
} from './lib/anthropic.mjs'
import { parseMultipart, fileToDataUrl } from './lib/multipart.mjs'
import {
  listMediaModels, listSupportedMediaModels, resolveMediaModel, resolveVideoModel, mediaChannelFor,
  buildImageParameters, buildVideoParameters, buildMusicParameters, submitMediaTask, fetchMediaTask,
  resolveImageEditEndpoint,
  waitForMediaTask, toImageResponse, toVideoObject, loadCatalog, isMediaSupported,
} from './lib/media.mjs'
import {
  createModelCooldowns, pickAccount as pickAccountFor, hasWarmAccount, finalError,
} from './lib/cooldown.mjs'
import { noteAccountFailure, noteAccountSuccess, resetAccountCircuit, shouldProbeAccount, markHalfOpen } from './lib/breaker.mjs'
import { isModelBlocked, isModelUnavailableError, pruneModelMatrix, recordModelResult } from './lib/affinity.mjs'
import { normalizeFallbacks, resolveChain } from './lib/fallback.mjs'
import { createAlerter, buildAlertText } from './lib/alerts.mjs'
import { MediaGallery } from './lib/media-gallery.mjs'
import { createAdminApi } from './lib/admin-api.mjs'
import { createChatHandlers } from './lib/chat-handlers.mjs'
import { createMediaHandlers } from './lib/media-handlers.mjs'
import { createV1Routes } from './lib/v1-routes.mjs'
import { json, fail, unauthorized, text, readBody, readRawBody, setAdminSecurityHeaders } from './lib/http.mjs'
import { readConfig } from './lib/config.mjs'
import { appendLogs, closeStore, deleteJson, hasJson, openStore, pruneLogs, readJson, readJsonResult, storeInfo, writeJsonAtomic } from './lib/store.mjs'
import { createLogWriter } from './lib/log-writer.mjs'
import { createCounters } from './lib/counters.mjs'
import { currentRequestId, runWithRequestId } from './lib/context.mjs'
import { acquireLock } from './lib/lock.mjs'
import { CURRENT_SCHEMA, migrateRecord, withSchema } from './lib/schema.mjs'
import { createSecretBox } from './lib/secrets.mjs'
import { apiKeyMeta, maskApiKey, migrateApiKey, verifyApiKey } from './lib/keyhash.mjs'

const ROOT = path.dirname(fileURLToPath(import.meta.url))
// 数据目录可外置：容器 / 集成测试用，默认仍是仓库下的 data/
const DATA = process.env.QW_DATA_DIR ? path.resolve(process.env.QW_DATA_DIR) : path.join(ROOT, 'data')
const CFG = readConfig()
const counters = createCounters()
// 持久层：默认 SQLite（单文件 + WAL + 事务），首次启动自动导入旧 JSON 并留档；
// 老 Node 没有 node:sqlite 时回退 JSON（已存在数据库则直接报错，避免两套数据分叉）。
const STORAGE_MODE = process.env.QW_STORAGE === 'json' ? 'json' : 'sqlite'
try {
  openStore({ dataDir: DATA, mode: STORAGE_MODE, onWarn: message => console.warn(`[qwenwork2api] ${message}`) })
} catch (error) {
  console.error(`[qwenwork2api] 持久层启动失败：${error.message}`)
  process.exit(1)
}
// 凭据静态加密（账号 access/refresh token、API Key、TOTP secret）
const secretBox = createSecretBox({ dataDir: DATA, envKey: process.env.QW_SECRET_KEY || '' })
// 落盘失败统一走这里：记指标 + 写一条日志（log 是函数声明，调用时已就绪）
const onPersistError = file => error => {
  counters.incPersistError()
  try { log({ type: 'persist_error', file: path.basename(file), error: redact(error?.message || String(error)) }) } catch {}
}
const STATE_FILE = path.join(DATA, 'state.json')
const LOG_FILE = path.join(DATA, 'logs.jsonl')
const CHAT_OVERLAY_FILE = path.join(DATA, 'chat-overlay.json')
const CHAT_LIVE_FILE = path.join(DATA, 'chat-live.json')
const loginGuard = new LoginGuard({ maxFails: CFG.loginMaxFails, lockMs: CFG.loginLockMs })

// 运行时目录分两层：data/chat-live.json（在线同步，replaceUpstreams 全量）叠在
// data/chat-overlay.json（面板手工新增）下面，最后一起盖在内置目录上。分层的意义是
// 定时同步不会把手工加的档位/别名冲掉。
function combinedChatOverlay() {
  const live = loadChatOverlay(CHAT_LIVE_FILE)
  const manual = loadChatOverlay(CHAT_OVERLAY_FILE)
  if (!live) return manual
  if (!manual) return live
  return {
    ...live,
    replaceUpstreams: live.replaceUpstreams === true,
    upstreams: { ...(live.upstreams || {}), ...(manual.upstreams || {}) },
    aliases: { ...(live.aliases || {}), ...(manual.aliases || {}) },
    source: live.source || manual.source || '',
    fetchedAt: live.fetchedAt || manual.fetchedAt || 0,
  }
}
function reloadChatCatalog() {
  const overlay = combinedChatOverlay()
  try {
    if (overlay) applyChatOverlay(overlay)
  } catch (error) {
    console.error(`[qwenwork2api] 聊天目录覆盖加载失败：${error.message}`)
  }
  return overlay
}
// 一次性迁移：旧版本把「在线同步结果」直接写在 chat-overlay.json 里，分层后它该待在 chat-live.json，
// 否则手工层会永久保留已经下线的模型（在线同步删不掉它）。
if (!hasJson(CHAT_LIVE_FILE)) {
  try {
    const legacy = loadChatOverlay(CHAT_OVERLAY_FILE)
    if (legacy?.source === 'desktop-chat-modes' && legacy.replaceUpstreams === true && legacy.upstreams) {
      saveChatOverlay({ ...legacy, aliases: {} }, CHAT_LIVE_FILE)
      saveChatOverlay({ upstreams: {}, aliases: {} }, CHAT_OVERLAY_FILE)
      console.log('[qwenwork2api] 已把旧的在线模型目录从 chat-overlay.json 迁移到 chat-live.json')
    }
  } catch {}
}
reloadChatCatalog()
const WASM_FILE = process.env.QWENWORK_WASM_PATH || path.join(ROOT, 'qoder_auth_wasm_bg.wasm')
const PORT = CFG.port
const APP_VERSION = (() => {
  try { return String(JSON.parse(readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version || '') } catch { return '' }
})()
const STARTED_AT = Date.now()

// 对外模型名 → 千问办公档位。档位键与别名维护在 lib/catalog.chat.json（由客户端模型目录同步生成），
// 运行时覆盖走 data/chat-overlay.json；这里只负责按目录解析与组装上下文。
mkdirSync(DATA, { recursive: true })
// 同一 data 目录只允许一个进程：两个实例共用状态会互相覆盖
const instanceLock = acquireLock(DATA, { port: PORT })
if (!instanceLock.ok) {
  console.error(`[qwenwork2api] 启动失败：${instanceLock.reason}`)
  process.exit(1)
}

// ---------- 存储 ----------
const STATE_TMP = `${STATE_FILE}.tmp`
// 迁移表：以后改 state 结构时在这里追加 { from, to, migrate }，启动时自动升级
const STATE_MIGRATIONS = []
function normalizeState(raw) {
  const s = raw && typeof raw === 'object' ? raw : {}
  const keys = (Array.isArray(s.keys) ? s.keys : []).map(k => migrateApiKey(k))
  return {
    accounts: Array.isArray(s.accounts) ? s.accounts : [],
    keys,
    settings: normalizeSettings(s.settings),
    // 账号 × 上游模型的可用矩阵（affinity）：套餐不含的档位按 TTL 跳过，避免每次都撞同一个号
    modelMatrix: s.modelMatrix && typeof s.modelMatrix === 'object' ? s.modelMatrix : {},
  }
}
/**
 * 读 state.json。坏文件绝不静默覆盖：改名留档（state.json.bad-<时间戳>）后再用空状态启动，
 * 避免「一次写坏 → 下次启动全部账号清零且没有任何痕迹」。上次写到一半留下的 .tmp 也能救回来。
 */
function decryptSecretField(value) {
  try { return secretBox.decrypt(value) } catch (error) {
    console.error(`[qwenwork2api] ${error.message}`)
    process.exit(1)
  }
}
function decryptStateSecrets(loaded) {
  return {
    ...loaded,
    accounts: loaded.accounts.map(acc => ({
      ...acc,
      ...(acc.access ? { access: decryptSecretField(acc.access) } : {}),
      ...(acc.refresh ? { refresh: decryptSecretField(acc.refresh) } : {}),
    })),
    keys: loaded.keys.map(k => ({ ...k, ...(k.key ? { key: decryptSecretField(k.key) } : {}) })),
  }
}
function encryptStateSecrets(current) {
  return {
    ...current,
    accounts: current.accounts.map(acc => ({
      ...acc,
      ...(acc.access ? { access: secretBox.encrypt(acc.access) } : {}),
      ...(acc.refresh ? { refresh: secretBox.encrypt(acc.refresh) } : {}),
    })),
    keys: current.keys.map(k => ({ ...k, ...(k.key ? { key: secretBox.encrypt(k.key) } : {}) })),
  }
}
function loadState() {
  const parse = raw => {
    const { data } = migrateRecord(raw, {
      current: CURRENT_SCHEMA,
      migrations: STATE_MIGRATIONS,
      onWarn: message => console.warn(`[qwenwork2api] state.json：${message}`),
    })
    return decryptStateSecrets(normalizeState(data))
  }
  const empty = () => ({ accounts: [], keys: [], settings: normalizeSettings({}), modelMatrix: {} })
  const result = readJsonResult(STATE_FILE)
  if (result.found && !result.error) {
    try { return parse(result.value) } catch (error) {
      console.error(`[qwenwork2api] state 迁移失败（${error.message}）`)
      return empty()
    }
  }
  if (result.found && result.error) {
    // 坏数据绝不静默覆盖：导出原始内容留档（SQLite 模式是库里的 body，JSON 模式是文件）
    const backup = `${STATE_FILE}.bad-${Date.now()}`
    try { writeFileSync(backup, result.raw ?? '', { mode: 0o600 }) } catch {}
    deleteJson(STATE_FILE)
    console.error(`[qwenwork2api] state 解析失败（${result.error.message}），已留档到 ${backup}`)
  }
  // JSON 模式：上次在 rename 之前中断，.tmp 可能比什么都没有更完整
  if (storeInfo().mode === 'json' && existsSync(STATE_TMP)) {
    try {
      const tmp = JSON.parse(readFileSync(STATE_TMP, 'utf8'))
      return parse(tmp)
    } catch {}
  }
  return empty()
}
let state = loadState()
/** 原子落盘：先写 .tmp 再 rename，避免磁盘满/断电把 state.json 写成半截 */
function saveState() {
  // 0600：state.json 里有账号 access/refresh token，别让同机其他用户读到；落盘前对凭据字段做静态加密
  writeJsonAtomic(STATE_FILE, withSchema(encryptStateSecrets(state)), { mode: 0o600, onError: onPersistError(STATE_FILE) })
}
// 日志按大小轮转：logs.jsonl → logs.jsonl.1 … .5，默认 10MB 一份，可用 QW_LOG_MAX_BYTES 覆盖。
const LOG_MAX_BYTES = CFG.logMaxBytes
// 热路径异步写：100ms 或 4MB 一批，避免每次请求都同步阻塞事件循环
const logWriter = createLogWriter({
  file: LOG_FILE,
  maxBytes: LOG_MAX_BYTES,
  keep: 5,
  rotate: rotateLogFile,
  onBatch: entries => { if (storeInfo().mode === 'sqlite') appendLogs(entries) },
  onDrop: count => counters.incLogDrop(count),
  onError: error => {
    counters.incPersistError()
    console.error(`[qwenwork2api] 日志写入失败：${error.message}`)
  },
})
// 日志归档保留期（仅 SQLite 模式）：过期行定时清理，jsonl 轮转文件仍按 QW_LOG_MAX_BYTES 管理
const LOG_RETENTION_TIME = CFG.logRetentionDays * 24 * 3600 * 1000
function pruneLogArchive() {
  if (storeInfo().mode !== 'sqlite') return 0
  try { return pruneLogs(Date.now() - LOG_RETENTION_TIME) } catch { return 0 }
}
pruneLogArchive()
setInterval(() => { pruneLogArchive() }, 6 * 3600 * 1000).unref()
function log(entry) {
  const rid = currentRequestId()
  logWriter.write({ ts: Date.now(), ...(rid ? { rid } : {}), ...entry })
}
// 日志增量索引（旧 → 新）：只读新增字节，避免每次打开面板都全量 parse 几十 MB
const logIndex = new LogIndex({
  files: [5, 4, 3, 2, 1].map(i => `${LOG_FILE}.${i}`).concat(LOG_FILE),
})
// 启动时预热一次：把已有日志灌进索引（此后只读增量）
try { logIndex.refresh() } catch {}

// ---------- 模型降级链（data/model-fallbacks.json） ----------
const FALLBACK_FILE = path.join(DATA, 'model-fallbacks.json')
let modelFallbacks = loadModelFallbacks()
function loadModelFallbacks() {
  try { return normalizeFallbacks(readJson(FALLBACK_FILE, {})) } catch { return {} }
}
function saveModelFallbacks(next) {
  modelFallbacks = normalizeFallbacks(next)
  writeJsonAtomic(FALLBACK_FILE, withSchema(modelFallbacks), { onError: onPersistError(FALLBACK_FILE) })
  return modelFallbacks
}

/** 请求模型 → 降级链。 */
function modelChainFor(requested) {
  return resolveChain(requested, modelFallbacks)
}

/** 只有「这个模型暂时不可用」才值得换下一个模型；请求本身错误、账号并发全满、客户端断开不该降级 */
function fallbackEligible(error) {
  if (!error) return false
  if (['no_account', 'account_busy', 'client_closed'].includes(error.code)) return false
  return [408, 429, 500, 502, 503, 504].includes(Number(error.status)) ||
    ['stream_idle_timeout', 'upstream_timeout'].includes(error.code)
}

// ---------- 告警 Webhook ----------
// 配置存在 state.settings（面板可改），这里按 URL+冷却时间缓存 alerter，冷却状态才不会每次重置。
const alerters = new Map()
const alertLatest = new Map()
let chatErrorWindow = []

function alerterFor(settings) {
  const url = settings.alertWebhookUrl
  if (!url) return null
  const cacheKey = `${url}|${settings.alertCooldownSec}`
  let alerter = alerters.get(cacheKey)
  if (!alerter) {
    alerter = createAlerter({
      webhookUrl: url,
      cooldownMs: Math.max(0, settings.alertCooldownSec) * 1000,
      onError: error => log({ type: 'alert_error', error: redact(error?.message || String(error)) }),
    })
    alerters.set(cacheKey, alerter)
  }
  return alerter
}

/** 发一条告警；同一 key 在冷却期内只发一次。永不抛错（失败只记日志）。 */
async function notifyAlert(event, details = {}, { key = '', level = 'warning' } = {}) {
  try {
    const settings = normalizeSettings(state.settings)
    const alerter = alerterFor(settings)
    if (!alerter) return { sent: false, reason: 'disabled' }
    const text = buildAlertText(event, { ...details, time: Date.now() })
    const dedupeKey = key || event
    const result = await alerter.notify({ key: dedupeKey, text, level, data: details })
    alertLatest.set(dedupeKey, { event, ts: Date.now(), sent: result.sent, reason: result.reason, text })
    if (result.sent) log({ type: 'alert_sent', event, key: dedupeKey })
    return result
  } catch (error) {
    log({ type: 'alert_error', event, error: redact(error?.message || String(error)) })
    return { sent: false, reason: 'error' }
  }
}

/** 连续失败计数：窗口 5 分钟，达到阈值就告警一次并清空窗口（避免刷屏） */
function noteChatFailure(model, message) {
  const settings = normalizeSettings(state.settings)
  if (!settings.alertErrorThreshold) return
  const now = Date.now()
  chatErrorWindow = chatErrorWindow.filter(item => now - item.ts < 5 * 60 * 1000)
  chatErrorWindow.push({ ts: now, model, message })
  if (chatErrorWindow.length < settings.alertErrorThreshold) return
  const failures = chatErrorWindow.length
  chatErrorWindow = []
  notifyAlert('chat_errors', { failures, model, error: message }, { key: 'chat_errors' }).catch(() => {})
}

// ---------- 面板鉴权（多用户 + 角色） ----------
// 曾经有一个「落盘的管理令牌」（data/admin_token.txt）作为无过期后门：能读到该文件的进程
// 就能绕过面板密码做任何管理操作，且无法吊销。已移除，管理面只认面板会话。
// 支持多用户（admin / viewer）与 TOTP；旧 data/panel.json 会自动迁移成 admin 用户。
// 首次安装用默认密码 admin@123（可用 PANEL_PASSWORD 覆盖）；老实例仍认旧默认密码 147369qAz 并强制改密
const DEFAULT_PANEL_PASSWORD = 'admin@123'
const initialPassword = process.env.PANEL_PASSWORD || DEFAULT_PANEL_PASSWORD
const panelUsers = new PanelUsers(DATA, { defaultPassword: initialPassword, legacyDefaultPassword: '147369qAz', secretBox })
setInterval(() => { panelUsers.sweep(); loginGuard.sweep() }, 3600 * 1000).unref()
// TOTP 绑定中的临时密钥（userId → secret）；启用成功才落盘
const pendingTotp = new Map()

// ---------- 签名组件 ----------
// 版本基线优先「本机装着的客户端」：客户端一升级，版本头自动跟着走，不用改代码。
// 顺序：QWENWORK_WASM_PATH / 项目内 wasm → 已安装客户端（discoverRuntime）→ 报错。
function resolveRuntime() {
  const envVersion = process.env.QWENWORK_CLIENT_VERSION
  const envRelease = process.env.QWENWORK_RELEASE_VERSION

  let discovered = null
  try { discovered = discoverRuntime() } catch {}

  const wasmPath = (discovered?.wasmPath && existsSync(discovered.wasmPath)) ? discovered.wasmPath
    : (existsSync(WASM_FILE) ? WASM_FILE : null)
  if (!wasmPath) {
    return { ok: false, error: `未找到签名组件：${WASM_FILE}（也可安装官方客户端让它自动发现）` }
  }
  const st = statSync(wasmPath)
  const bytes = readFileSync(wasmPath)
  return {
    ok: true,
    wasmPath,
    versionSource: envVersion ? 'env' : discovered?.version ? 'app' : 'builtin',
    version: envVersion || discovered?.version || FALLBACK_VERSION,
    releaseVersion: envRelease || discovered?.releaseVersion || FALLBACK_RELEASE,
    sha256: createHash('sha256').update(bytes).digest('hex'),
    bytes: st.size,
  }
}
// 客户端升级后旧版本目录会被删除：缓存默认 60s 后重查，缓存路径消失时立即重查（见 lib/runtime.mjs）
const runtimeCached = createRuntimeResolver({ resolve: resolveRuntime })
function runtimeInfo(options = {}) { return runtimeCached(options) }

// ---------- 工具 ----------
// 反代后的真实客户端 IP：只有显式开启 QW_TRUST_PROXY 才信任 X-Forwarded-For。
// 不开启时按 socket 地址限速（直连部署安全）；开启后按首个 XFF 条目（可配合可信代理使用）。
const TRUST_PROXY = CFG.trustProxy
function clientIp(req) {
  const socketIp = req.socket?.remoteAddress || 'unknown'
  if (!TRUST_PROXY) return socketIp
  const forwarded = String(req.headers['x-forwarded-for'] || '').split(',').map(part => part.trim()).filter(Boolean)
  return forwarded[0] || req.headers['x-real-ip'] || socketIp
}

// 每账号并发上限：并发全压到同一个号最容易被上游判限流
const MAX_ACCOUNT_CONCURRENCY = CFG.maxAccountConcurrency
const inflight = createInflight({ limit: MAX_ACCOUNT_CONCURRENCY })

/** 429/503 带上 Retry-After，客户端才会按节奏退避（OpenAI SDK 会读这个头）。 */
function retryAfterHeaders(error) {
  const seconds = Math.round(Number(error?.retryAfterSec) || 0)
  return seconds > 0 ? { 'Retry-After': String(Math.max(1, seconds)) } : null
}
const publicAccount = a => ({
  id: a.id, email: a.email, name: a.name, uid: a.uid, plan: a.plan,
  organizationId: a.organizationId, status: a.status, quota: a.quota ?? null,
  createdAt: a.createdAt, lastRefresh: a.lastRefresh, accessExpires: a.accessExpires,
  refreshExpires: a.refreshExpires, hasRefresh: !!a.refresh,
  failStreak: Number(a.failStreak) || 0, breaker: a.breaker ?? null,
  claim: a.claim ?? null, balance: a.balance ?? null, wallets: a.wallets ?? null,
  // 企业身份（只读）：解释「授权时选了企业、套餐却还是个人版」
  identities: Array.isArray(a.identities) ? a.identities : [],
  enterprise: a.enterprise ?? null,
  identity: a.identity ?? { target: a.biz ? 'biz' : 'c' },
  biz: a.biz ?? null,
  fingerprint: {
    machineId: a.machineId ? `${a.machineId.slice(0, 8)}…${a.machineId.slice(-4)}` : '',
    platform: a.device?.platform ?? '', arch: a.device?.arch ?? '',
    version: a.device?.version ?? '', release: a.device?.releaseVersion ?? '',
    saltRot: a.fpRotated ?? 0,
  },
})

// ---------- 设备指纹（参考 WB 反代：一账号一台固定设备，可换指纹） ----------
function ensureDevice(acc) {
  const rt = runtimeInfo()
  if (!acc.fpSalt) acc.fpSalt = newSalt()
  const base = acc.device && acc.device.platform ? acc.device : deviceProfile(acc.uid)
  // 平台/架构一期固定（等于「这台机器没变」），客户端版本永远跟运行时一致
  acc.device = { ...base, version: rt.version, releaseVersion: rt.releaseVersion }
  const derived = deriveMachineId(acc.uid, acc.fpSalt)
  // 登录时拿到的 machineId 不动（可能已绑在 refresh token 上），只补缺失的
  if (!acc.machineId) acc.machineId = derived
  return acc
}
function rotateFingerprint(acc) {
  acc.fpSalt = newSalt()
  acc.fpRotated = (acc.fpRotated ?? 0) + 1
  acc.device = null
  ensureDevice(acc)
  acc.machineId = deriveMachineId(acc.uid, acc.fpSalt)
  return acc
}

// ---------- 每日免费积分（千问办公的「签到」） ----------
async function claimAccount(acc, { force = false } = {}) {
  const day = today()
  if (!force && acc.claim?.date === day && acc.claim?.ok) return acc.claim
  // 已知这个环境没有领取接口：别每小时白打一次上游，只在手动点（force）时再试
  if (!force && acc.claim?.unsupported) return acc.claim

  const r = await claimDaily(acc)
  acc.claim = {
    date: day, ok: r.ok, credits: r.credits ?? null,
    message: r.message, unsupported: r.unsupported === true || (force ? false : acc.claim?.unsupported === true && r.unsupported === true),
    at: Date.now(),
  }
  if (r.unsupported) acc.claim.unsupported = true
  if (r.ok) {
    const bal = await fetchBalance(acc).catch(() => null)
    if (bal) acc.balance = bal
  }
  log({ type: 'claim', account: acc.email || acc.uid, ok: r.ok, credits: r.credits ?? null, message: r.message })
  return acc.claim
}

// ---------- 账号刷新 ----------
/**
 * 把一个新的 access token 落到账号上：
 * uid/email 一律从 token 的 JWT 里取（上游按 token 身份校验签名），身份变了记一条日志。
 */
function applyAccess(acc, access, { expiresAt = 0 } = {}) {
  const claim = identityFromAccess(access)
  const previousUid = acc.uid
  acc.access = access
  acc.accessExpires = expiresAt || (() => {
    try { return (JSON.parse(Buffer.from(String(access).split('.')[1], 'base64url').toString('utf8')).exp || 0) * 1000 } catch { return 0 }
  })()
  if (claim.uid) acc.uid = claim.uid
  if (claim.email) acc.email = claim.email
  if (claim.name && !acc.name) acc.name = claim.name
  acc.biz = claim.isBiz ? { orgId: claim.orgId, teamId: claim.teamId } : null
  if (previousUid && claim.uid && previousUid !== claim.uid) {
    log({ type: 'identity', account: shortAccountId(acc), from: previousUid, to: claim.uid })
  }
  return claim
}

async function refreshAccount(acc, { force = false } = {}) {
  const rt = runtimeInfo()
  if (!rt.ok) throw new ProviderError(rt.error, 503)
  // 客户端升级后（如 2.6.1 → 2.6.2），账号上缓存的 device 版本还是旧的；请求头/Cosy-Version 会跟着旧版本走。
  // 每次刷新顺手对齐一次运行时版本（machineId 不动，只更新 platform/arch 之外的 version/release）。
  ensureDevice(acc)
  const now = Date.now()
  // force：上游提前吊销 / 换了组织时，即使 token 还没到期也要续一次（401 重试路径依赖它）
  // accessExpires 缺失（导入的 token 没解出 exp）时，force 也能兜住
  const nearExpiry = !acc.accessExpires || acc.accessExpires - now < 5 * 60 * 1000
  if (acc.refresh && (force || nearExpiry)) {
    const next = await renewAuth(acc, rt, { identity: acc.identity })
    const { access, ...rest } = next
    Object.assign(acc, rest)
    applyAccess(acc, access, { expiresAt: next.accessExpires })
  }
  // 老 token（导入的 / 升级前存的）可能没有 biz 标记，这里按 JWT 补一次
  if (acc.access) applyAccess(acc, acc.access, { expiresAt: acc.accessExpires })
  const ctx = await getAccount(acc, rt)
  const q = ctx.quota ?? {}
  acc.quota = {
    remaining: typeof q.remaining === 'number' ? q.remaining : null,
    total: typeof q.total === 'number' ? q.total : null,
    used: typeof q.used === 'number' ? q.used : null,
    exceeded: q.exceeded === true || (typeof q.remaining === 'number' && q.remaining <= 0),
  }
  acc.plan = ctx.plan?.name ?? acc.plan ?? ''
  // 熔断停用是管理员的决定：余额刷新不能把它悄悄改回 ok（否则人工停用会被 10 分钟后的定时刷新解除）
  acc.status = acc.quota.exceeded ? 'quota_exhausted' : (acc.status === 'circuit_open' ? 'circuit_open' : 'ok')
  // 额度告警：耗尽一次提醒；低于阈值提醒（同一账号走 alerter 冷却，不会刷屏）
  const alertSettings = normalizeSettings(state.settings)
  if (acc.quota.exceeded) {
    notifyAlert('quota_exhausted', { account: acc.email || acc.uid, remaining: acc.quota.remaining ?? 0 }, { key: `quota:${acc.id}` }).catch(() => {})
  } else if (alertSettings.alertMinBalance > 0 && typeof acc.quota.remaining === 'number' && acc.quota.remaining <= alertSettings.alertMinBalance) {
    notifyAlert('low_balance', {
      account: acc.email || acc.uid,
      remaining: acc.quota.remaining,
      threshold: alertSettings.alertMinBalance,
    }, { key: `balance:${acc.id}` }).catch(() => {})
  }
  // 企业身份（只读展示用）：授权时选了企业、但套餐仍显示个人版时，靠这份列表解释原因
  const ids = await fetchIdentities(acc, rt).catch(() => null)
  if (ids?.ok) {
    acc.identities = ids.identities
    const active = ids.identities.find(i => i.orgType === 'enterprise' && i.status === 'active' && i.hasActivePlan)
    acc.enterprise = active ? { orgName: active.orgName, teamName: active.teamName, orgId: active.orgId, active: true } : null
  }
  // 余额与钱包：prod adapter 可用（/user/balance、/user/wallets），失败不影响刷新结果
  const bal = await fetchBalance(acc).catch(() => null)
  if (bal) acc.balance = bal
  const ws = await fetchWallets(acc).catch(() => null)
  if (ws) acc.wallets = ws
  acc.lastRefresh = now
  saveState()
  return acc
}

// ---------- 授权流程（内存态） ----------
const flows = new Map()
// 没人来轮询的授权流会一直躺在内存里：定期扫掉超时的（与轮询时的 10 分钟判定一致）
setInterval(() => {
  const cutoff = Date.now() - 10 * 60 * 1000
  for (const [id, item] of flows) if (!item || item.createdAt < cutoff) flows.delete(id)
}, 60 * 1000).unref()

// ---------- 令牌 ----------
function checkKey(authHeader) {
  const raw = (authHeader || '').replace(/^Bearer\s+/i, '').trim()
  if (!raw) return null
  const k = state.keys.find(x => verifyApiKey(raw, x))
  if (!k) return null
  if (k.disabled) return null
  k.lastUsed = Date.now()
  k.requests = (k.requests ?? 0) + 1
  return k
}

/** Anthropic 客户端用 x-api-key，OpenAI 用 Authorization；两个都认。 */
function requestApiKey(req) {
  const bearer = (req.headers['authorization'] || '').replace(/^Bearer\s+/i, '').trim()
  if (bearer) return bearer
  return String(req.headers['x-api-key'] || '').trim()
}



/** 上游账号的短标识（不暴露邮箱/uid） */
function shortAccountId(acc) {
  return 'acct-' + createHash('sha256').update(String(acc.id || acc.uid || acc.email || '')).digest('hex').slice(0, 8)
}

/** /v1/models 与 /v1/models/{id} 共用的模型清单（聊天目录 + 媒体端点） */
function allModelEntries() {
  return buildModelEntries({
    chat: listPublicModels(),
    media: listMediaModels().map(endpoint => ({
      ...endpoint,
      channel: mediaChannelFor(endpoint.id),
      supported: isMediaSupported(endpoint.id),
    })),
  })
}

/**
 * 后台「模型测试」：跑一条真实聊天请求并汇总（正文/思考/usage/首字延迟）。
 * 与 /v1/chat/completions 的差别：走账号池、不校验 Key 限额、不写 Key 用量，
 * 且允许 `upstream` 直传 —— 用来试还没收录进目录的上游档位名（排障/挖新模型）。
 * `signal` / `skipCooldown` / `logResult` 供 /ready 的真流式自检复用：它要能被超时中断、
 * 不能因为探测失败而把「账号 × 模型」打进冷却、也不能每分钟往日志里灌一条成功记录。
 */
async function runChatProbe(input, { onDelta, signal, skipCooldown = false, logResult = true } = {}) {
  const model = String(input?.model ?? '').trim()
  const upstreamInput = String(input?.upstream ?? '').trim()
  const hit = upstreamInput
    ? { publicModel: upstreamInput, upstream: upstreamInput, allowUnknown: true }
    : resolveModel(model)
  if (!hit) throw new ProviderError(`模型 ${model || '(空)'} 不在目录里`, 400, 'invalid_request_error')
  const rt = runtimeInfo()
  if (!rt.ok) throw new ProviderError(rt.error, 503, 'provider_unavailable')
  const acc = await acquireAccount({ model: hit.upstream, signal })
  if (!acc) throw new ProviderError('没有可用的上游账号，请先到「账号」页授权', 503, 'no_account')

  const system = typeof input?.system === 'string' ? input.system.trim() : ''
  const prompt = String(input?.prompt ?? '').trim() || '用一句话介绍你自己'
  const messages = []
  if (system) messages.push({ role: 'system', content: system.slice(0, 8000) })
  messages.push({ role: 'user', content: prompt.slice(0, 32000) })

  const maxTokens = Math.min(Math.max(Math.floor(Number(input?.max_tokens) || 256), 1), 8192)
  const temperature = Number(input?.temperature)
  const request = {
    model: hit.upstream,
    allowUnknown: !!upstreamInput,
    messages,
    max_tokens: maxTokens,
    stream: true,
    ...(Number.isFinite(temperature) && temperature >= 0 && temperature <= 2 ? { temperature } : {}),
    ...(typeof input?.reasoning_effort === 'string' && input.reasoning_effort ? { reasoning_effort: input.reasoning_effort } : {}),
  }

  const started = Date.now()
  let upstream
  let probeState
  inflight.enter(acc.id)
  try {
    try {
      upstream = await chatResponse(request, acc, rt, { signer: prepareQwenworkInfer, signal })
    } catch (error) {
      // 429 只冷却「这个账号 × 这个上游模型」，让下次测试自动换号
      if (!skipCooldown && error?.status === 429) modelCooldowns.note(acc.id, hit.upstream)
      throw error
    }
    probeState = await readSseProbe(upstream, { startedAt: started, onDelta })
  } finally {
    inflight.leave(acc.id)
  }
  const result = probeResult(probeState, { model: hit.publicModel, upstream: hit.upstream, status: 200 })
  result.account = shortAccountId(acc)
  result.requestMaxTokens = maxTokens
  if (logResult) {
    log({
      type: 'test', model: hit.publicModel, upstream: hit.upstream, account: shortAccountId(acc),
      ms: result.ms, ttft: result.ttftMs, tokens: result.usage?.total_tokens ?? 0,
      ok: result.ok, ...(result.error ? { error: result.error } : {}),
    })
  }
  return result
}

// ---------- 就绪探针里的「真流式自检」 ----------
// 复用上面的后台测试通道（账号池 + 真实 SSE），把「现在真的能流式聊」纳入 /ready：
// 进程活着、wasm 在、账号在，都证明不了流式链路通 —— 只查这些会得到假绿。
// 只发一句 "ping"（max_tokens 16，够拿到首字和结束帧），成本可忽略；TTL 与超时见 QW_READY_PROBE_*。
const streamProbe = createStreamProbe({
  ttlMs: CFG.readyProbeMs,
  timeoutMs: CFG.readyProbeTimeoutMs,
  run: async signal => {
    const model = probeModel()
    const started = Date.now()
    try {
      if (!model) throw new ProviderError('没有可用模型，无法做真流式自检', 503, 'model_not_found')
      const result = await runChatProbe(
        { model, prompt: 'ping', max_tokens: 16 },
        { signal, skipCooldown: true, logResult: false },
      )
      if (!result.ok) throw new Error(result.error || '上游流式自检未通过')
      return { model: result.model || model, ms: result.ms, ttftMs: result.ttftMs }
    } catch (error) {
      // 只记失败：成功的一次一分钟，全记会把日志刷满，也不该进用量统计（USAGE_TYPES 不含 ready_probe）
      log({ type: 'ready_probe', ok: false, model, ms: Date.now() - started, error: redact(error?.message || '真流式自检失败') })
      throw error
    }
  },
})

/**
 * 自检用哪个档位：配置优先；否则挑一个「至少还有一个号没在冷却」的档 ——
 * 某个档刚好被限流不该把整台机器判成未就绪（自检要证明的是流式链路，不是这一档的额度）。
 */
function probeModel() {
  if (CFG.readyProbeModel) return CFG.readyProbeModel
  const models = listPublicModels().map(item => item.id)
  if (!models.length) return ''
  const usable = state.accounts.filter(acc => acc && acc.access && !acc.claimOnly && acc.status !== 'quota_exhausted' && acc.status !== 'circuit_open')
  const warm = models.find(id => {
    const upstream = resolveModel(id)?.upstream
    return upstream && accountsForModel(upstream).some(acc => !modelCooldowns.isCooling(acc.id, upstream))
  })
  return warm || models[0]
}

// ---------- 业务：OpenAI 端点 ----------
// ---------- 重试策略（类比 WB：换号重试 + 首字节超时 + 流式空闲超时） ----------
const MAX_RETRIES = CFG.maxRetries           // 首次之外的额外尝试次数
const HEADER_TIMEOUT = CFG.headerTimeoutMs   // 首字节超时
const STREAM_IDLE = CFG.streamIdleMs         // 流式空闲超时
const SSE_HEARTBEAT_MS = CFG.sseHeartbeatMs  // 流式静默时给客户端发注释帧的间隔（0 关闭）
// 429 的冷却时长：只冷却「该账号 × 该上游模型」，不把整个账号标成额度耗尽。
// 上游对单档位的限流与「账号积分用尽」是两件事，后者由 refreshAccount 的 quota 判定。
const MODEL_COOLDOWN_MS = CFG.modelCooldownMs
const modelCooldowns = createModelCooldowns({ defaultMs: MODEL_COOLDOWN_MS })
// 认证失败累计到阈值即熔断停用；模型可用矩阵的条目按 TTL 过期（0 = 不过期）
const BREAKER_FAILURES = CFG.breakerFailures
const BREAKER_PROBE_MS = CFG.breakerProbeMs
const MODEL_MATRIX_TTL_MS = CFG.matrixTtlMs
// 路由策略：quota（默认，按剩余额度）或 latency（按请求耗时的指数移动平均，未知账号给中性值）
const ROUTE_STRATEGY = CFG.routeStrategy
const accountLatency = new Map()
function noteAccountLatency(accountId, ms) {
  if (!accountId) return
  const value = Number(ms)
  if (!Number.isFinite(value) || value < 0) return
  const prev = accountLatency.get(accountId)
  accountLatency.set(accountId, prev === undefined ? value : prev * 0.7 + value * 0.3)
}
function latencyRank(a, b) {
  const la = accountLatency.get(a.id) ?? 1000
  const lb = accountLatency.get(b.id) ?? 1000
  if (la !== lb) return la - lb
  return (b.quota?.remaining ?? 0) - (a.quota?.remaining ?? 0)
}

function accountSuccess(acc) {
  const changed = acc && (acc.failStreak || acc.status === 'circuit_half_open')
  if (!changed) return
  noteAccountSuccess(acc)
  saveState()
}

/** 认证类失败按账号累计；达到阈值自动熔断并告警，需管理员在控制台人工启用 */
function accountFailure(acc, error) {
  if (!acc) return { opened: false, streak: 0 }
  const before = Number(acc.failStreak) || 0
  const result = noteAccountFailure(acc, { threshold: BREAKER_FAILURES, error })
  if (result.streak !== before) saveState()
  if (result.opened) {
    log({ type: 'account_breaker', account: shortAccountId(acc), failures: result.streak, error: redact(error?.message || '') })
    notifyAlert('account_breaker', {
      account: acc.email || acc.uid,
      failures: result.streak,
      error: error?.message || '',
    }, { key: `breaker:${acc.id}` }).catch(() => {})
  }
  return result
}

/** 该「账号 × 上游模型」是否被可用矩阵标记为不可用（含 TTL 判断） */
function isModelBlockedFor(accountId, upstream) {
  return isModelBlocked(state.modelMatrix, accountId, upstream, { now: Date.now(), ttlMs: MODEL_MATRIX_TTL_MS })
}

/** 成功一次即清除该格的禁用记录（套餐/权限可能已被上游放开） */
function noteModelSuccess(acc, upstream) {
  if (!acc?.id || !upstream) return
  if (!state.modelMatrix?.[acc.id]?.[upstream]) return
  recordModelResult(state.modelMatrix, acc.id, upstream, { ok: true })
  saveState()
  log({ type: 'model_unblocked', account: shortAccountId(acc), upstream })
}

/** 「Model is not available for this user」这类账号级档位缺失：记入矩阵并在本轮换号重试 */
function noteModelFailure(acc, upstream, error) {
  if (!acc?.id || !upstream || !isModelUnavailableError(error)) return false
  if (!state.modelMatrix) state.modelMatrix = {}
  recordModelResult(state.modelMatrix, acc.id, upstream, {
    ok: false,
    status: error?.status ?? 0,
    error: error?.message || String(error || ''),
    now: Date.now(),
  })
  saveState()
  log({ type: 'model_blocked', account: shortAccountId(acc), upstream, error: redact(error?.message || '') })
  return true
}
const sleep = ms => new Promise(r => setTimeout(r, ms))

const ACCOUNT_QUEUE_TIMEOUT_MS = CFG.accountQueueTimeoutMs

function pickAccount(exclude = new Set(), model = '', { requireFree = false } = {}) {
  // claimOnly：daily 环境授权的号只能拿来领取，不能进聊天轮转（它的 token 在 prod 上无效）
  // 冷却中的号按「账号 × 模型」粒度跳过，别的档位照常可用（见 lib/cooldown.mjs 头注）
  return pickAccountFor(accountsForModel(model), {
    exclude, model, cooldowns: modelCooldowns,
    busy: id => inflight.busy(id), requireFree,
    rank: ROUTE_STRATEGY === 'latency' ? latencyRank : null,
  })
}

/** 该模型可参与调度的账号集合：先排除可用矩阵中对该档位不可用的账号（TTL 内） */
function accountsForModel(model = '') {
  const pool = state.accounts
  // 熔断到点后进入半开：放回号池试一次，成功恢复、失败立刻重新熔断
  for (const acc of pool) {
    if (shouldProbeAccount(acc, { now: Date.now(), probeMs: BREAKER_PROBE_MS }) && markHalfOpen(acc)) {
      log({ type: 'account_half_open', account: shortAccountId(acc) })
      saveState()
    }
  }
  const matrix = state.modelMatrix
  if (!model || !matrix) return pool
  return pool.filter(acc => !isModelBlocked(matrix, acc.id, model, { now: Date.now(), ttlMs: MODEL_MATRIX_TTL_MS }))
}

/**
 * 取一个有空闲并发名额的账号：优先未冷却、未在飞的号；全部在飞时排队等待释放。
 * 所有可用号都在冷却/无号 → 返回 null（交给上层给准确归因）；
 * 等待超时（QW_ACCOUNT_QUEUE_TIMEOUT_MS，0 = 不排队）→ 抛 429 account_busy。
 */
async function acquireAccount({ exclude = new Set(), model = '', signal, timeoutMs = ACCOUNT_QUEUE_TIMEOUT_MS } = {}) {
  const deadline = Date.now() + Math.max(0, Number(timeoutMs) || 0)
  while (true) {
    if (signal?.aborted) throw new ProviderError('客户端已断开连接', 499, 'client_closed')
    const acc = pickAccount(exclude, model, { requireFree: true })
    if (acc) return acc
    if (!hasWarmAccount(accountsForModel(model), { model, cooldowns: modelCooldowns })) return null
    const remaining = deadline - Date.now()
    if (remaining <= 0) {
      counters.incQueueTimeout()
      log({ type: 'account_queue_timeout', model, waiters: inflight.waiting(), timeoutMs })
      notifyAlert('queue_saturated', {
        model, waiters: inflight.waiting(), timeoutMs,
      }, { key: 'queue_saturated' }).catch(() => {})
      const error = new ProviderError('所有可用账号并发已满，请稍后重试', 429, 'account_busy')
      error.retryAfterSec = 1
      throw error
    }
    await inflight.waitForChange(Math.min(remaining, 250), signal)
  }
}

let chatModesSyncing = false
/**
 * 同步官方在线模型目录：GET {origin}/api/desktop/chat-modes（客户端 2.6.x 模型选择器的数据源）。
 * 成功就以在线列表替换上游模型（replaceUpstreams=true），写入 data/chat-overlay.json；
 * 失败保留上一次的目录。启动后异步同步一次，之后按 QW_CHATMODES_SYNC_MS 周期同步（0 关闭）。
 */
async function syncChatModes() {
  if (chatModesSyncing) return { ok: false, error: '同步正在进行中' }
  const rt = runtimeInfo()
  const accounts = state.accounts.filter(a => a.access && a.status === 'ok')
  if (!accounts.length) return { ok: false, error: '没有可用账号，无法拉取在线模型目录' }
  chatModesSyncing = true
  try {
    let lastError = null
    for (const acc of accounts) {
      try {
        const response = await fetch(`${acc.origin || GATEWAY}${CHAT_MODES_PATH}`, {
          headers: { ...clientHeaders(rt), Accept: 'application/json', Authorization: `Bearer ${acc.access}` },
          signal: AbortSignal.timeout(15_000),
          redirect: 'error',
        })
        if (!response.ok) { lastError = new Error(`chat-modes HTTP ${response.status}`); continue }
        const payload = await response.json()
        const parsed = parseChatModes(payload)
        // 上游偶尔会回空目录（灰度/故障）：这种情况保留上一次的目录，别把网关写成没有任何模型
        if (!Object.keys(parsed.upstreams).length) {
          lastError = new Error('在线目录为空，保留上一次的目录')
          continue
        }
        const overlay = {
          replaceUpstreams: true,
          clientVersion: rt.version || '',
          source: 'desktop-chat-modes',
          schemaVersion: parsed.schemaVersion,
          fetchedAt: parsed.fetchedAt,
          upstreams: parsed.upstreams,
          aliases: {},
          subtaskRouting: parsed.subtaskRouting,
        }
        saveChatOverlay(overlay, CHAT_LIVE_FILE)
        reloadChatCatalog()
        log({ type: 'chatmodes_sync', account: shortAccountId(acc), models: Object.keys(parsed.upstreams).length, schema: parsed.schemaVersion })
        return { ok: true, ...summarizeChatModes(parsed), catalog: catalogInfo() }
      } catch (error) {
        lastError = error
      }
    }
    return { ok: false, error: redact(lastError?.message || '同步失败') }
  } finally {
    chatModesSyncing = false
  }
}

// 首字节超时：真正中断底层 fetch，而不是只在表面 reject
async function upstreamWithTimeout(body, acc, rt, clientSignal) {
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(new Error('header timeout')), HEADER_TIMEOUT)
  // 客户端断开 → 立刻中断上游，别让它继续生成（白烧额度）
  const onClientGone = () => ctrl.abort(new Error('client closed'))
  if (clientSignal) {
    if (clientSignal.aborted) ctrl.abort(clientSignal.reason)
    else clientSignal.addEventListener('abort', onClientGone, { once: true })
  }
  try {
    return await chatResponse(body, acc, rt, { signer: prepareQwenworkInfer, signal: ctrl.signal })
  } catch (e) {
    if (clientSignal?.aborted) throw new ProviderError('客户端已断开连接', 499, 'client_closed')
    if (ctrl.signal.aborted) throw new ProviderError(`千问办公 ${Math.round(HEADER_TIMEOUT / 1000)}s 未返回首字节`, 504, 'upstream_timeout')
    throw e
  } finally {
    clearTimeout(timer)
    clientSignal?.removeEventListener('abort', onClientGone)
  }
}

// 流式读一帧，带空闲超时（对应 WB 的 stream idle timeout）
async function readWithTimeout(reader) {
  let timer
  try {
    return await Promise.race([
      reader.read(),
      new Promise((_, rej) => { timer = setTimeout(() => rej(new ProviderError(`千问办公流式 ${Math.round(STREAM_IDLE / 1000)}s 无数据`, 504, 'stream_idle_timeout')), STREAM_IDLE) })
    ])
  } finally { clearTimeout(timer) }
}

// 逐跳头不能透传：Node 会自己补 Connection/Transfer-Encoding，透传反而可能让反代解析异常。
const HOP_BY_HOP = new Set(['connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization', 'te', 'trailer', 'transfer-encoding', 'upgrade'])
const MAX_EVENT_BYTES = 8 * 1024 * 1024

/** 背压安全写：缓冲区满时等 drain；客户端断开返回 false，让上层停止转发。 */
async function writeChunk(res, buf) {
  if (res.destroyed || res.writableEnded) return false
  if (res.write(buf)) return true
  // 等缓冲排空；客户端中途断开时 drain 可能永远不来，必须和 close 一起等
  await Promise.race([
    once(res, 'drain').catch(() => {}),
    once(res, 'close').catch(() => {}),
  ])
  return !res.destroyed && !res.writableEnded
}

// 账号余额的后台刷新：别把首个请求卡在这上面（原来同步等待，空闲 10 分钟后首个调用要多 1-2 个 RTT）
const refreshingAccounts = new Set()
function scheduleAccountRefresh(acc) {
  if (refreshingAccounts.has(acc.id)) return
  refreshingAccounts.add(acc.id)
  refreshAccount(acc).catch(() => {}).finally(() => refreshingAccounts.delete(acc.id))
}

// 聊天编排（serveOnce / 换号重试 / handleChat）已抽到 lib/chat-handlers.mjs


// 媒体编排（生图 / 音乐 / 视频 / 产物画廊）已抽到 lib/media-handlers.mjs


// Responses / Anthropic 协议适配已抽到 lib/chat-handlers.mjs



// 管理 API 处理器（server 创建后注入 ctx 赋值）
let handleAdminApi = null
// 聊天 / 媒体处理器（server 创建后注入 ctx 赋值）
let chatHandlers = null
let mediaHandlers = null
let v1Routes = null

// ---------- 路由 ----------
/**
 * 就绪判定：签名组件可用 + 至少一个能聊天的账号 + 一次真流式自检。
 * 浅检查（wasm/账号）不过就不打上游；真流式自检失败同样算未就绪 —— 否则「进程活着但会话全挂」
 * 依旧会显示绿色（真实事故）。
 * @param {{deep?: boolean, cacheOnly?: boolean}} [options]
 *   deep 强制重新自检（`/ready?deep=1`）；cacheOnly 只用缓存结果、绝不探测（`/metrics` 抓取）
 */
async function readinessCheck({ deep = false, cacheOnly = false } = {}) {
  const rt = runtimeInfo()
  const usable = state.accounts.filter(acc => acc && acc.access && !acc.claimOnly && acc.status !== 'quota_exhausted' && acc.status !== 'circuit_open').length
  let shallow
  if (!rt.ok) shallow = { ok: false, wasm: false, accounts: usable, reason: rt.error }
  else if (!usable) shallow = { ok: false, wasm: true, accounts: 0, reason: '没有可用账号，请先在面板授权' }
  else shallow = { ok: true, wasm: true, accounts: usable, reason: '' }
  // 浅检查没过就别打上游：白花一次请求，也掩盖不住根因
  if (!shallow.ok) return { ...shallow, stream: null }
  const stream = await streamProbe.check({ force: deep, cacheOnly })
  // 自检关闭（QW_READY_PROBE_MS=0）或还没有结果时，退化成原来的浅检查语义
  if (!stream || stream.ok) return { ...shallow, stream }
  return {
    ok: false,
    wasm: shallow.wasm,
    accounts: shallow.accounts,
    reason: `真流式自检失败：${stream.error || '未知错误'}`,
    stream,
  }
}

const server = http.createServer((req, res) => {
  const requestId = randomUUID()
  // 请求 id 进 AsyncLocalStorage：日志/告警在异步链里都能自动带上 rid
  runWithRequestId(requestId, () => {
    handleRequest(req, res, requestId).catch(error => {
      const e = error instanceof ProviderError ? error : new ProviderError(redact(error.message || 'internal error'), 500)
      if (!res.headersSent) fail(res, e.status ?? 500, e.message, e.code, e.code)
      else res.end()
    })
  })
})

async function handleRequest(req, res, requestId) {
  // `GET // HTTP/1.1` 这类畸形请求会让 new URL 抛 ERR_INVALID_URL；必须在 try 里解析，
  // 否则 async 处理器变成 rejected promise，Node 22 默认直接退出进程（一个请求就能打挂服务）。
  let url
  try {
    url = new URL(req.url || '/', 'http://localhost')
  } catch {
    res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' })
    return res.end(JSON.stringify({ error: { message: '无效的请求路径', type: 'invalid_request_error', code: 'invalid_request_error' } }))
  }
  const p = url.pathname
  // 每个请求都有可回传的 id：客户端报错截图能和日志/网关同一条请求对上
  try { res.setHeader('X-Request-Id', requestId) } catch {}
  // 管理面统一安全头（面板与 API 都不允许被内嵌、不嗅探 MIME）
  if (p === '/' || p === '/admin' || p.startsWith('/admin/')) {
    try { setAdminSecurityHeaders(res) } catch {}
  }
  try {
    // CORS：浏览器里的 OpenAI 客户端直接调 /v1/* 时放行（QW_CORS_ORIGIN 可收紧成单个源）
    if (p.startsWith('/v1/') || p === '/health' || p === '/ready') {
      const allowOrigin = CFG.corsOrigin
      res.setHeader('Access-Control-Allow-Origin', allowOrigin)
      res.setHeader('Vary', 'Origin')
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS')
      res.setHeader('Access-Control-Allow-Headers', 'Authorization, x-api-key, Content-Type, X-Requested-With, OpenAI-Beta, Anthropic-Version, Anthropic-Dangerous-Direct-Browser-Access, X-Stainless-Os, X-Stainless-Lang, X-Stainless-Package-Version, X-Stainless-Runtime, X-Stainless-Runtime-Version')
      if (req.method === 'OPTIONS') { res.writeHead(204); return res.end() }
    }
    // 管理页：panel.html 由 scripts/build-panel.mjs 从模板生成，缺失时给出可执行的提示
    if (p === '/' || p === '/index.html') {
      // 第一次访问域名的人不该看到 JSON 404
      res.writeHead(302, { Location: '/admin' })
      return res.end()
    }
    if (p === '/admin' || p === '/admin/') {
      const panel = path.join(ROOT, 'panel.html')
      if (!existsSync(panel)) return text(res, 503, 'panel.html 缺失：先执行 node scripts/build-panel.mjs')
      return text(res, 200, readFileSync(panel), 'text/html; charset=utf-8')
    }

    // 管理 API 的路由、鉴权、用户/设置/日志等处理都在 lib/admin-api.mjs（依赖通过 ctx 注入）
    // 必须 await：管理块里的 readBody 会抛 413/400，不 await 的话异常绕过下面的 catch 变成 unhandledRejection
    if (p.startsWith('/admin/api/')) return await handleAdminApi(req, res, p, url)

    // /v1/* 协议路由（OpenAI / Anthropic / Responses / 媒体）已抽到 lib/v1-routes.mjs
    if (p.startsWith('/v1/')) return await v1Routes(req, res, p, url)

    // Prometheus 抓取端点：默认公开（只有聚合数字与账号短哈希）；设了 QW_METRICS_TOKEN 才要求 Bearer
    if (p === '/metrics' && req.method === 'GET') {
      const metricsToken = CFG.metricsToken
      if (metricsToken && req.headers.authorization !== `Bearer ${metricsToken}`) {
        return text(res, 401, 'unauthorized\n', 'text/plain; charset=utf-8')
      }
      // 异步日志最多滞后 100ms；指标里的 stats 依赖日志索引，先刷一次再算才和面板一致
      await flushLogs()
      logIndex.refresh()
      // 只用缓存的自检结果：Prometheus 抓取不能触发上游探测（否则抓一次打一次）
      const readiness = await readinessCheck({ cacheOnly: true })
      return text(res, 200, renderMetrics({
        now: Date.now(),
        startedAt: STARTED_AT,
        state,
        stats: logIndex.stats(),
        inflight: inflight.snapshot(),
        cooldowns: modelCooldowns.size(),
        runtime: runtimeInfo(),
        version: APP_VERSION,
        shortId: shortAccountId,
        counters: counters.snapshot(),
        storage: storeInfo(),
        ready: readiness.ok,
        stream: readiness.stream,
        queueWaiters: inflight.waiting(),
        breakdown: logIndex.usage({ days: 1 }),
      }), 'text/plain; version=0.0.4; charset=utf-8')
    }

    // 就绪探针：与 /health（存活）分开——签名组件缺失、没有可用账号，或「真流式自检」失败时返回 503，
    // 让容器编排/负载均衡真正摘掉实例，而不是“进程活着但所有请求都失败”。
    // 自检结果按 QW_READY_PROBE_MS 缓存；`?deep=1` 强制重测（重启后验收用它，别信缓存）。
    if (p === '/ready' && req.method === 'GET') {
      const ready = await readinessCheck({ deep: url.searchParams.get('deep') === '1' })
      return json(res, ready.ok ? 200 : 503, ready)
    }

    if (p === '/health') {
      const rt = runtimeInfo()
      return json(res, 200, {
        ok: true,
        name: normalizeSettings(state.settings).systemName,
        appVersion: APP_VERSION,
        wasm: rt.ok,
        accounts: state.accounts.length,
        models: listPublicModels().map(item => item.id),
        instance: { mode: 'single', pid: process.pid },
        ...(rt.ok
          ? { version: rt.version, releaseVersion: rt.releaseVersion, versionSource: rt.versionSource }
          : { error: rt.error }),
        media: {
          image: listSupportedMediaModels('image').length,
          video: listSupportedMediaModels('video').length,
          audio: listSupportedMediaModels('audio').length,
          catalog: listMediaModels().length,
          legacy: listMediaModels().filter(endpoint => mediaChannelFor(endpoint.id) === 'legacy').length,
          maas: listMediaModels().filter(endpoint => mediaChannelFor(endpoint.id) === 'maas').length,
          clientVersion: loadCatalog().clientVersion,
        },
        chat: catalogInfo(),
        storage: storeInfo(),
      })
    }

    return json(res, 404, { error: 'not found' })
  } catch (error) {
    const e = error instanceof ProviderError ? error : new ProviderError(redact(error.message || 'internal error'), 500)
    if (!res.headersSent) fail(res, e.status ?? 500, e.message, e.code, e.code)
    else res.end()
  }
}

const HOST = CFG.host
// 客户端连接池（undici、Go http.Client 等）会复用 keep-alive 连接。Node 默认 5 秒就关空闲连接，
// 客户端在 5 秒边界上正好复用到「服务端已关闭」的 socket，就会拿到 ECONNRESET（POST 不会自动重试）。
// 放宽到 65 秒，比常见反代的 60 秒长一点，既减少误伤又不会长期占住连接。
server.keepAliveTimeout = 65_000
server.headersTimeout = 66_000

server.listen(PORT, HOST, () => {
  const rt = runtimeInfo()
  const localHost = HOST === '0.0.0.0' || HOST === '::' || HOST === '' ? '127.0.0.1' : HOST
  console.log(`[qwenwork2api] listening ${HOST}:${PORT}`)
  console.log(`[qwenwork2api] admin  http://${localHost}:${PORT}/admin   (密码登录)`)
  console.log(`[qwenwork2api] wasm   ${rt.ok ? 'OK ' + rt.sha256.slice(0, 16) + ' ' + rt.bytes + 'B' + ' (' + rt.version + ')' : 'MISSING ' + rt.error}`)
  if (!rt.ok) notifyAlert('wasm_missing', { path: WASM_FILE, error: rt.error }, { key: 'wasm_missing' }).catch(() => {})
  if (panelUsers.anyDefaultPassword()) {
    console.log(`[qwenwork2api] 初始密码 ${panelUsers.defaultPassword} —— 首次登录会强制改密（用户名 admin）`)
    if (HOST !== '127.0.0.1' && HOST !== '::1') {
      console.log(`[qwenwork2api] ⚠ 当前监听 ${HOST}：改密前，任何能连到该端口的人都能接管面板；公网部署请设 PANEL_PASSWORD 并走 HTTPS 反代`)
    }
  }
})
server.on('error', error => {
  // 端口占用/权限不足：必须退出让 PM2 重启，而不是留在“online 但不监听”的假活状态
  fatal('server_error', error)
})

// 优雅退出：停止接收 → 关空闲连接 → 等在途请求（上限可配）→ 强关剩余 → 刷盘 → 释放锁
let shuttingDown = false
async function shutdown(signal) {
  if (shuttingDown) return
  shuttingDown = true
  console.log(`[qwenwork2api] ${signal} received, 正在退出…`)
  try { log({ type: 'shutdown', signal }) } catch {}
  const drainMs = CFG.shutdownTimeoutMs
  const closed = new Promise(resolve => server.close(resolve))
  server.closeIdleConnections?.()
  const force = setTimeout(() => {
    try { server.closeAllConnections?.() } catch {}
  }, drainMs)
  force.unref?.()
  try { await Promise.race([closed, new Promise(resolve => setTimeout(resolve, drainMs + 1_000))]) } catch {}
  clearTimeout(force)
  try { await logWriter.close() } catch {}
  try { saveState() } catch {}
  try { mediaHandlers?.flushMediaTasks?.() } catch {}
  try { closeStore() } catch {}
  try { instanceLock.release?.() } catch {}
  process.exit(0)
}
process.on('SIGTERM', () => { void shutdown('SIGTERM') })
process.on('SIGINT', () => { void shutdown('SIGINT') })

// 兜底：进程级异常按 Node 22 的默认语义处理——记日志、尽量刷盘、退出让 PM2 拉起。
// 之前只打日志继续跑，进程可能带着半损坏状态对外服务。
function fatal(kind, error) {
  const message = error instanceof Error ? (error.stack || error.message) : String(error)
  console.error(`[qwenwork2api] ${kind}: ${redact(message)}`)
  try { log({ type: kind, error: redact(message) }) } catch {}
  try { saveState() } catch {}
  try { logWriter.flushSync() } catch {}
  try { closeStore() } catch {}
  try { instanceLock.release?.() } catch {}
  process.exit(1)
}
process.on('unhandledRejection', error => fatal('unhandled_rejection', error))
process.on('uncaughtException', error => fatal('uncaught_exception', error))

// 启动后异步同步一次在线模型目录，之后周期同步（保持和客户端最新模型列表一致）
const CHATMODES_SYNC_MS = CFG.chatModesSyncMs
if (CHATMODES_SYNC_MS > 0) {
  setTimeout(() => { syncChatModes().catch(() => {}) }, 4000).unref?.()
  setInterval(() => { syncChatModes().catch(() => {}) }, CHATMODES_SYNC_MS).unref?.()
}

// 启动时补齐设备画像与指纹盐值（老账号没有这两个字段）
for (const acc of state.accounts) { try { ensureDevice(acc) } catch {} }
// 模型矩阵里过期的条目顺手清掉（TTL=0 表示永不过期）
if (pruneModelMatrix(state.modelMatrix, { ttlMs: MODEL_MATRIX_TTL_MS })) log({ type: 'model_matrix_pruned' })
saveState()

// 启动后 45 秒补一次当日领取（错峰，别跟首屏请求抢），之后每小时检查一次
setTimeout(() => { (async () => {
  if (state.settings?.claimEnabled === false) return
  for (const acc of state.accounts) {
    try { await claimAccount(acc) } catch (e) { log({ type: 'claim_error', account: acc.email || acc.uid, error: redact(e.message) }) }
  }
  saveState()
})() }, 45 * 1000).unref()
setInterval(async () => {
  if (state.settings?.claimEnabled === false) return
  for (const acc of state.accounts) {
    if (acc.claim?.date === today() && acc.claim?.ok) continue
    try { await claimAccount(acc) } catch (e) { log({ type: 'claim_error', account: acc.email || acc.uid, error: redact(e.message) }) }
  }
  saveState()
}, 60 * 60 * 1000).unref()

// 模型可用矩阵按 TTL 过期：每小时清一次，避免长期堆积已放开的档位
setInterval(() => {
  if (pruneModelMatrix(state.modelMatrix, { ttlMs: MODEL_MATRIX_TTL_MS })) {
    log({ type: 'model_matrix_pruned' })
    saveState()
  }
}, 60 * 60 * 1000).unref()

// 定时刷新余额（默认 10 分钟）
// 0 / 非法值 = 关闭（以前 `REFRESH_MS=0` 会被当成真值变成 1ms 热循环，每轮全量刷新 + 落盘）
const REFRESH_MS = CFG.refreshMs
if (Number.isFinite(REFRESH_MS) && REFRESH_MS >= 5000) {
  setInterval(async () => {
    for (const acc of state.accounts) {
      try { await refreshAccount(acc) } catch (e) { log({ type: 'refresh_error', account: acc.email || acc.uid, error: redact(e.message) }) }
    }
  }, REFRESH_MS).unref()
}

/** 管理接口读日志前先刷写队列：异步日志最多滞后 100ms，不刷会看不到刚发生的请求 */
async function flushLogs() {
  await logWriter.flush()
}

// 处理器与依赖注入：只建一次；可变绑定（state/modelFallbacks/chatErrorWindow）用 getter 避免旧快照
const sharedCtx = {
    APP_VERSION,
    CHAT_LIVE_FILE,
    CHAT_OVERLAY_FILE,
    DATA,
    DEFAULT_SETTINGS,
    GATEWAY,
    HOP_BY_HOP,
    HOST,
    LOG_FILE,
    MAX_EVENT_BYTES,
    MAX_RETRIES,
    MODEL_COOLDOWN_MS,
    MediaGallery,
    PORT,
    ProviderError,
    SETTINGS_LIMITS,
    STREAM_IDLE,
    SSE_HEARTBEAT_MS,
    acquireAccount,
    accountFailure,
    accountSuccess,
    alertLatest,
    allModelEntries,
    anthropicMessages,
    anthropicToChat,
    applyAccess,
    buildChatOverlayEntry,
    buildImageParameters,
    buildMusicParameters,
    buildVideoParameters,
    catalogInfo,
    catalogSnapshot,
    counters,
    chatModelEntries,
    chatResponse,
    chatToAnthropic,
    checkKey,
    claimAccount,
    clientHeaders,
    clientIp,
    createSseForwarder,
    ensureDevice,
    errorResponse,
    fail,
    flushLogs,
    fallbackEligible,
    fetchMediaTask,
    fileToDataUrl,
    filterModelEntries,
    finalError,
    finishLogin,
    flows,
    generateSecret,
    inflight,
    isMediaSupported,
    isModelBlockedFor,
    json,
    listMediaModels,
    listPublicModels,
    listSupportedMediaModels,
    loadChatOverlay,
    log,
    logIndex,
    loginGuard,
    mediaChannelFor,
    mediaModelEntries,
    modelChainFor,
    modelCooldowns,
    normalizeSettings,
    noteChatFailure,
    noteModelFailure,
    noteModelSuccess,
    noteAccountLatency,
    notifyAlert,
    organizationIdFromAccess,
    otpauthUrl,
    panelUsers,
    parseMultipart,
    path,
    pendingTotp,
    pollLogin,
    prepareQwenworkInfer,
    publicAccount,
    publicBranding,
    randomBytes,
    randomUUID,
    readBody,
    readRawBody,
    redeem,
    redact,
    refreshAccount,
    reloadChatCatalog,
    renameModel,
    requestApiKey,
    resolveChain,
    resolveImageEditEndpoint,
    resolveMediaModel,
    resolveModel,
    resolveVideoModel,
    retryAfterHeaders,
    rotateFingerprint,
    runChatProbe,
    runtimeInfo,
    saveChatOverlay,
    saveModelFallbacks,
    saveState,
    scheduleAccountRefresh,
    shortAccountId,
    sleep,
    startLogin,
    state,
    submitMediaTask,
    switchIdentity,
    syncChatModes,
    toImageResponse,
    toVideoObject,
    unauthorized,
    upstreamWithTimeout,
    usageFromText,
    verifyTotp,
    waitForMediaTask,
    writeChunk,
}
chatHandlers = createChatHandlers(sharedCtx)

mediaHandlers = createMediaHandlers(sharedCtx)
const { mediaGallery, mediaErrorBody, withMediaAccount, rememberMediaTask, accountForMediaTask, pruneMediaTasks } = mediaHandlers
// 媒体任务索引按 TTL 清理（默认 7 天；QW_MEDIA_TASKS_TTL_MS=0 关闭）
setInterval(() => { if (pruneMediaTasks() > 0) log({ type: 'media_tasks_pruned' }) }, 60 * 60 * 1000).unref()

const v1Ctx = { ...sharedCtx, chatHandlers, mediaHandlers }
v1Routes = createV1Routes(v1Ctx)

const adminCtx = { ...sharedCtx }
Object.defineProperties(adminCtx, {
  state: { get: () => state, enumerable: true },
  modelFallbacks: { get: () => modelFallbacks, enumerable: true },
  chatErrorWindow: { get: () => chatErrorWindow, enumerable: true },
  mediaGallery: { get: () => mediaGallery, enumerable: true },
  mediaErrorBody: { get: () => mediaErrorBody, enumerable: true },
  withMediaAccount: { get: () => withMediaAccount, enumerable: true },
  rememberMediaTask: { get: () => rememberMediaTask, enumerable: true },
  accountForMediaTask: { get: () => accountForMediaTask, enumerable: true },
})
handleAdminApi = createAdminApi(adminCtx)
