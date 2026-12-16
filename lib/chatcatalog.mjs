// 聊天档位目录：lib/catalog.chat.json（内置/兜底） + data/chat-overlay.json（运行时覆盖/在线同步） + 解析逻辑
//
// 数据来源优先级：
//   1) 在线同步：GET {gateway}/api/desktop/chat-modes（客户端 2.6.x 模型选择器的数据源）
//      → 解析后写入 data/chat-overlay.json（replaceUpstreams=true，以在线列表为准）
//   2) 后台手工覆盖：POST /admin/api/chat/models
//   3) 兜底：lib/catalog.chat.json
// 对外名（含兼容别名）通过 aliases 映射到上游 key；上游 key 本身也可直接调用。
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { readJson as readDoc, writeJsonAtomic } from './store.mjs'

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)))
const CATALOG_FILE = path.join(ROOT, 'lib', 'catalog.chat.json')
export const DEFAULT_OVERLAY_FILE = path.join(ROOT, 'data', 'chat-overlay.json')

function normalizeCatalog(raw, fallback = {}) {
  const source = raw && typeof raw === 'object' ? raw : {}
  return {
    clientVersion: String(source.clientVersion ?? fallback.clientVersion ?? 'unknown'),
    source: String(source.source ?? fallback.source ?? ''),
    schemaVersion: Number(source.schemaVersion ?? fallback.schemaVersion ?? 0) || 0,
    fetchedAt: Number(source.fetchedAt ?? fallback.fetchedAt ?? 0) || 0,
    upstreams: source.upstreams && typeof source.upstreams === 'object' ? { ...source.upstreams } : { ...(fallback.upstreams ?? {}) },
    aliases: source.aliases && typeof source.aliases === 'object' ? { ...source.aliases } : { ...(fallback.aliases ?? {}) },
    subtaskRouting: source.subtaskRouting ?? fallback.subtaskRouting ?? null,
  }
}

function readJson(file) {
  try {
    return JSON.parse(readFileSync(file, 'utf8'))
  } catch (error) {
    if (error.code === 'ENOENT') return null
    throw new Error(`无法读取聊天档位目录 ${file}: ${error.message}`)
  }
}

/**
 * 纯合并：overlay 覆盖 base 的 upstreams/aliases。
 * overlay.replaceUpstreams=true 时以 overlay 的 upstreams 为全量（在线同步用），否则叠加。
 * 合并后清理指向不存在上游的别名。
 */
export function mergeCatalogs(base, overlay) {
  const a = normalizeCatalog(base)
  const b = overlay && typeof overlay === 'object' ? overlay : {}
  const bUpstreams = b.upstreams && typeof b.upstreams === 'object' ? b.upstreams : {}
  const upstreams = b.replaceUpstreams ? { ...bUpstreams } : { ...a.upstreams, ...bUpstreams }
  const mergedAliases = { ...a.aliases, ...(b.aliases && typeof b.aliases === 'object' ? b.aliases : {}) }
  const aliases = Object.fromEntries(Object.entries(mergedAliases).filter(([name, target]) => upstreams[target] && name !== target))
  return {
    clientVersion: String(b.clientVersion ?? a.clientVersion),
    source: String(b.source ?? a.source),
    schemaVersion: Number(b.schemaVersion ?? a.schemaVersion) || 0,
    fetchedAt: Number(b.fetchedAt ?? a.fetchedAt) || 0,
    upstreams,
    aliases,
    subtaskRouting: b.subtaskRouting ?? a.subtaskRouting ?? null,
  }
}

const baseCatalog = normalizeCatalog(readJson(CATALOG_FILE))
let catalog = baseCatalog
let LOWER = new Map()

export let MODELS = {}
export let PUBLIC_MODELS = {}

function rebuild(cat) {
  catalog = cat
  const upstreams = Object.fromEntries(Object.entries(cat.upstreams).map(([id, meta]) => [id, {
    name: String(meta.name ?? id),
    display: String(meta.display ?? meta.name ?? id),
    en: String(meta.en ?? ''),
    reasoning: meta.reasoning !== false,
    tool_call: meta.tool_call !== false,
    vision: meta.vision === true,
    modalities: { input: meta.vision ? ['text', 'image'] : ['text'], output: ['text'] },
    limit: { context: Number(meta.context ?? 131072), output: Number(meta.output ?? 8192) },
    contextConfig: meta.contextConfig && typeof meta.contextConfig === 'object' ? { ...meta.contextConfig } : {},
    efforts: Array.isArray(meta.efforts) ? meta.efforts.map(String) : [],
    price: Number(meta.price ?? 0),
    frontier: meta.frontier === true,
    default: meta.default === true,
    format: String(meta.format ?? ''),
    harness: String(meta.harness ?? ''),
  }]))
  MODELS = Object.freeze(upstreams)
  PUBLIC_MODELS = Object.freeze({ ...cat.aliases })
  LOWER = new Map(Object.keys(PUBLIC_MODELS).map(key => [key.toLowerCase(), key]))
  // 上游键本身也允许直接调用
  for (const id of Object.keys(MODELS)) if (!LOWER.has(id.toLowerCase())) LOWER.set(id.toLowerCase(), id)
}

rebuild(catalog)

export function applyChatOverlay(overlay) {
  rebuild(mergeCatalogs(baseCatalog, overlay))
  return catalog
}

export function loadChatOverlay(file = DEFAULT_OVERLAY_FILE) {
  // 运行时覆盖属于 data 目录：SQLite 模式下从库里读，JSON 模式下读文件
  return readDoc(file, null)
}

export function saveChatOverlay(overlay, file = DEFAULT_OVERLAY_FILE) {
  if (!writeJsonAtomic(file, overlay)) throw new Error(`保存聊天档位覆盖失败：${file}`)
}

/** 生成新的 overlay（纯函数）：aliasOf 表示新增别名；否则定义/覆盖一个上游档位；live/replaceUpstreams 表示整体替换 */
export function buildChatOverlayEntry(current, entry) {
  const overlay = current && typeof current === 'object' ? structuredClone(current) : {}
  overlay.upstreams ??= {}
  overlay.aliases ??= {}
  if (entry?.replaceUpstreams === true) {
    const next = { ...overlay, ...entry, replaceUpstreams: true }
    if (!next.upstreams || typeof next.upstreams !== 'object') next.upstreams = {}
    if (!next.aliases || typeof next.aliases !== 'object') next.aliases = {}
    return next
  }
  const id = String(entry?.id ?? '').trim()
  if (!id) throw new Error('id 不能为空')
  if (entry.aliasOf) {
    const target = String(entry.aliasOf).trim()
    if (!target) throw new Error('aliasOf 不能为空')
    overlay.aliases[id] = target
    return overlay
  }
  overlay.upstreams[id] = {
    ...(overlay.upstreams[id] ?? {}),
    name: String(entry.name ?? overlay.upstreams[id]?.name ?? id),
    display: String(entry.display ?? entry.name ?? overlay.upstreams[id]?.display ?? id),
    // 只在字段显式出现时覆盖：否则「改一个 effort」会把已有的 reasoning/vision 等能力标记重置掉
    reasoning: typeof entry.reasoning === 'boolean' ? entry.reasoning : (overlay.upstreams[id]?.reasoning ?? true),
    tool_call: typeof entry.tool_call === 'boolean' ? entry.tool_call : (overlay.upstreams[id]?.tool_call ?? true),
    context: Number(entry.context ?? overlay.upstreams[id]?.context ?? 131072),
    output: Number(entry.output ?? overlay.upstreams[id]?.output ?? 8192),
    efforts: Array.isArray(entry.efforts) ? entry.efforts.map(String) : (overlay.upstreams[id]?.efforts ?? []),
    ...(typeof entry.vision === 'boolean' ? { vision: entry.vision } : {}),
    ...(Number.isFinite(Number(entry.price)) ? { price: Number(entry.price) } : {}),
    ...(typeof entry.frontier === 'boolean' ? { frontier: entry.frontier } : {}),
  }
  return overlay
}

export function resolveModel(name) {
  if (!name || typeof name !== 'string') return null
  const exact = PUBLIC_MODELS[name] ? name : (MODELS[name] ? name : null)
  if (exact) return { publicModel: exact, upstream: PUBLIC_MODELS[exact] ?? exact }
  const hit = LOWER.get(name.trim().toLowerCase())
  return hit ? { publicModel: hit, upstream: PUBLIC_MODELS[hit] ?? hit } : null
}

/**
 * 对外可用的模型名列表：官方（上游）模型在前，兼容别名在后，去重。
 * /v1/models 与后台目录表都用它。
 */
export function listPublicModels() {
  const out = []
  const seen = new Set()
  for (const [id, meta] of Object.entries(MODELS)) {
    seen.add(id.toLowerCase())
    out.push({ id, upstream: id, canonical: true, model: meta })
  }
  for (const [name, upstream] of Object.entries(PUBLIC_MODELS)) {
    const lower = name.toLowerCase()
    if (seen.has(lower)) continue
    const meta = MODELS[upstream]
    if (!meta) continue
    seen.add(lower)
    out.push({ id: name, upstream, canonical: false, model: meta })
  }
  return out
}

export function listAliases() {
  return { ...PUBLIC_MODELS }
}

export function catalogInfo() {
  return {
    clientVersion: catalog.clientVersion,
    source: catalog.source,
    schemaVersion: catalog.schemaVersion,
    fetchedAt: catalog.fetchedAt,
    upstreams: Object.keys(MODELS).length,
    aliases: Object.keys(PUBLIC_MODELS).length,
    publicModels: listPublicModels().length,
  }
}

export function catalogSnapshot() {
  return {
    clientVersion: catalog.clientVersion,
    source: catalog.source,
    schemaVersion: catalog.schemaVersion,
    fetchedAt: catalog.fetchedAt,
    models: Object.entries(MODELS).map(([id, meta]) => ({ id, ...meta })),
    aliases: { ...PUBLIC_MODELS },
    subtaskRouting: catalog.subtaskRouting ?? null,
  }
}

/**
 * 思考强度：把 OpenAI 的 reasoning_effort 收敛到该档位真正支持的值。
 * 上游 2.6.1 的 thinking_policy 常见值：low / medium / high / xhigh / max；没声明 efforts 就不发。
 */
const EFFORT_ORDER = ['minimal', 'low', 'medium', 'high', 'xhigh', 'max']
export function resolveReasoningEffort(upstream, requested) {
  if (requested === undefined || requested === null) return ''
  const value = String(requested).trim().toLowerCase()
  if (!value || ['none', 'off'].includes(value)) return ''
  const supported = MODELS[upstream]?.efforts ?? []
  if (!supported.length) return ''
  if (supported.includes(value)) return value
  // xhigh 在部分档位上映射成 max（上游 qwen4-max/glm/deepseek 等用 high/max/low）
  if (value === 'xhigh' && supported.includes('max')) return 'max'
  // high 在 qwen3.8 系档位上对应 xhigh（levels: low/auto(medium)/high(xhigh)）
  if (value === 'high' && supported.includes('xhigh')) return 'xhigh'
  const want = EFFORT_ORDER.indexOf(value)
  if (want < 0) return ''
  const sorted = [...supported].sort((a, b) => EFFORT_ORDER.indexOf(a) - EFFORT_ORDER.indexOf(b))
  const down = [...sorted].reverse().find(item => EFFORT_ORDER.indexOf(item) <= want)
  return down ?? sorted[0]
}

export function isReasoningRequest(requested) {
  if (requested === undefined || requested === null) return null
  return !['none', 'off', 'minimal'].includes(String(requested).trim().toLowerCase())
}
