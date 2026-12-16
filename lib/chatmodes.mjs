// 千问办公桌面端在线的模型目录：GET {origin}/api/desktop/chat-modes（Bearer 账号 token）
// 返回 { schema_version, catalog: [{ key, i18n, enable, is_default, frontier, price_factor, is_reasoning, is_vl,
//   max_input_tokens, format, harness, context_config, thinking_policy, ... }], subtask_routing }
// 这个接口是客户端 2.6.x 模型选择器的数据源，比仓库里写死的表新；同步时以它为准（replaceUpstreams）。

export const CHAT_MODES_PATH = '/api/desktop/chat-modes'

function uniqueEfforts(item) {
  const out = []
  const policy = item?.thinking_policy
  if (policy && typeof policy === 'object' && policy.levels && typeof policy.levels === 'object') {
    for (const level of Object.values(policy.levels)) {
      const effort = level && typeof level === 'object' ? level.effort : null
      if (typeof effort === 'string' && effort && !out.includes(effort)) out.push(effort)
    }
  }
  if (!out.length && typeof item?.model_params?.reasoning_effort === 'string' && item.model_params.reasoning_effort) {
    out.push(item.model_params.reasoning_effort)
  }
  return out
}

/** 把 chat-modes 响应解析成 catalog overlay（upstreams 为全量，replaceUpstreams=true） */
export function parseChatModes(payload) {
  if (!payload || typeof payload !== 'object' || !Array.isArray(payload.catalog)) {
    throw new Error('chat-modes 响应缺少 catalog 数组')
  }
  const upstreams = {}
  for (const item of payload.catalog) {
    if (!item || typeof item !== 'object') continue
    const key = String(item.key || '').trim()
    if (!key || item.enable === false) continue
    const zh = item.i18n?.display_name?.zh
    const en = item.i18n?.display_name?.en
    const display = String(zh || en || key)
    const contextConfig = {}
    if (item.context_config && typeof item.context_config === 'object') {
      for (const [label, value] of Object.entries(item.context_config)) {
        if (value && typeof value === 'object') contextConfig[label] = Number(value.token_count) || 0
      }
    }
    upstreams[key] = {
      name: display,
      display,
      en: typeof en === 'string' ? en : '',
      reasoning: item.is_reasoning !== false,
      tool_call: true,
      vision: item.is_vl === true,
      context: Number(item.max_input_tokens) || 131072,
      output: 8192,
      contextConfig,
      efforts: uniqueEfforts(item),
      price: Number(item.price_factor) || 0,
      frontier: item.frontier === true,
      default: item.is_default === true,
      format: String(item.format || ''),
      harness: String(item.harness || ''),
    }
  }
  return {
    replaceUpstreams: true,
    source: 'desktop-chat-modes',
    schemaVersion: Number(payload.schema_version) || 1,
    fetchedAt: Date.now(),
    upstreams,
    subtaskRouting: payload.subtask_routing ?? null,
  }
}

export function summarizeChatModes(parsed) {
  const models = Object.entries(parsed.upstreams)
  return {
    count: models.length,
    defaults: models.filter(([, meta]) => meta.default).map(([key]) => key),
    frontier: models.filter(([, meta]) => meta.frontier).map(([key]) => key),
  }
}