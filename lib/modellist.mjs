// /v1/models 的条目构建：把「聊天档位（含兼容别名）」和「媒体端点」统一成 OpenAI model 对象，
// 并用 type 区分 chat / image / video / music，方便客户端分组，也方便按类型过滤（?type=chat）。
// 纯函数，便于单测。

/** 媒体端点 → 模型类型 */
export function mediaModelType(meta) {
  const output = String(meta?.outputType || '').toLowerCase()
  if (output === 'video') return 'video'
  if (output === 'audio' || output === 'music') return 'music'
  return 'image'
}

/** 媒体端点 ID 里的「短名」：alibaba/qwen-image-3.0/generation → qwen-image-3.0 */
export function shortMediaId(id) {
  const parts = String(id || '').split('/').filter(Boolean)
  return parts.length >= 2 ? parts.slice(0, -1).join('/') : (parts[0] || '')
}

/**
 * 聊天条目。
 * @param {Array} models listPublicModels() 的返回值
 * @param {object} health state.modelHealth（可选）
 */
export function chatModelEntries(models, health = {}) {
  return (models || []).map(({ id, upstream, canonical, model }) => {
    const probe = health?.[id] || health?.[upstream] || null
    return {
      id,
      object: 'model',
      created: 0,
      owned_by: 'qwenwork',
      type: 'chat',
      name: model?.name ?? id,
      upstream,
      alias: canonical === false,
      context_length: model?.limit?.context ?? null,
      max_output_tokens: model?.limit?.output ?? null,
      supported_efforts: model?.efforts ?? [],
      price_factor: model?.price ?? 0,
      frontier: model?.frontier === true,
      vision: model?.vision === true,
      ...(probe ? { health: { ok: probe.ok === true, at: probe.at ?? 0, ms: probe.ms ?? 0, error: probe.error ?? '' } } : {}),
    }
  })
}

/**
 * 媒体条目。
 * @param {Array} endpoints listMediaModels() 的返回值
 */
export function mediaModelEntries(endpoints) {
  return (endpoints || []).map(meta => ({
    id: meta.id,
    object: 'model',
    created: 0,
    owned_by: String(meta.id || '').includes('/') ? String(meta.id).split('/')[0] : 'qwenwork',
    type: mediaModelType(meta),
    name: shortMediaId(meta.id),
    action: meta.action || 'generate',
    output_type: meta.outputType || '',
    channel: meta.channel || '',
    supported: meta.supported !== false,
    /** 客户端给 /v1/images/* 或 /v1/videos 传这个短名也能路由 */
    aliases: [shortMediaId(meta.id), meta.realId].filter(Boolean),
  }))
}

/** 按 key 的模型白名单过滤（白名单为空表示全放行；大小写不敏感，别名与上游键都算命中） */
export function filterModelEntries(entries, { type = '', allowed = [] } = {}) {
  const want = String(type || '').trim().toLowerCase()
  const list = (entries || []).filter(entry => !want || entry.type === want)
  if (!allowed.length) return list
  const allow = new Set(allowed.map(item => String(item).trim().toLowerCase()).filter(Boolean))
  return list.filter(entry => {
    const names = [entry.id, entry.upstream, entry.name, ...(entry.aliases ?? [])]
      .filter(Boolean)
      .map(name => String(name).toLowerCase())
    return names.some(name => allow.has(name) || allow.has(name.split('/').pop()))
  })
}

/** 合并聊天 + 媒体条目，按类型稳定排序：chat → image → video → music */
export function buildModelEntries({ chat = [], media = [] } = {}) {
  const order = { chat: 0, image: 1, video: 2, music: 3 }
  return [...chatModelEntries(chat), ...mediaModelEntries(media)]
    .sort((a, b) => (order[a.type] ?? 9) - (order[b.type] ?? 9) || String(a.id).localeCompare(String(b.id)))
}