// 公开模型 → 备选模型的降级链（纯逻辑、无副作用，方便单测）
//
// 背景：公开模型名（如 qwen4-max）在上游持续 429/5xx 时，允许按面板配置的
// data/model-fallbacks.json 自动降级到链上的下一个模型（qwen3.8-max → deepseek-v4.1-flash）。
// 这里只做「配置归一 + 链展开 + 取下一个候选」，不碰网络、账号与错误对象：
//   · normalizeFallbacks：把面板里的任意输入（字符串/数组混用、带空白、脏值）
//     归一成 { 模型: [备选...] }；
//   · resolveChain：递归展开出真正可用的降级顺序（去重、防环、限长），
//     展开推迟到这里做，normalize 只负责清洗，职责单一；
//   · nextModel / describeChain：重试循环与日志各自要用的两个小工具。

/** 一条降级链的最大长度（含公开模型自身）。防止面板配置把一次请求拖成无休止的重试。 */
export const MAX_CHAIN = 5

/** 只认字符串；其余（数字、null、对象、数组元素里的嵌套）一律当空串丢弃。 */
const clean = value => (typeof value === 'string' ? value.trim() : '')

/** 普通对象判定：数组与 null 都不算配置对象。 */
const isConfigObject = value => !!value && typeof value === 'object' && !Array.isArray(value)

/**
 * 把任意输入归一成 `{ [model]: string[] }`。
 *   · key / value 都去首尾空白；
 *   · 值可以是单个字符串，也可以是字符串数组（混合脏值按元素逐个过滤）；
 *   · 空字符串、非字符串、空 key 直接丢弃；整条链为空时连 key 一起丢弃
 *     （等价于「没配置」，resolveChain 里自然会把它当终点）；
 *   · 每级最多保留 MAX_CHAIN - 1 个备选（自身占 1 个名额）；
 *   · 不做递归展开——展开在 resolveChain 里做，避免配置里出现环时归一化就卡死。
 */
export function normalizeFallbacks(raw) {
  const out = {}
  if (!isConfigObject(raw)) return out
  for (const [key, value] of Object.entries(raw)) {
    const model = clean(key)
    if (!model) continue
    const list = (Array.isArray(value) ? value : [value])
      .map(clean)
      .filter(Boolean)
      .slice(0, MAX_CHAIN - 1)
    if (!list.length) continue
    out[model] = list
  }
  return out
}

/**
 * 返回从 model 开始的降级顺序（含自身）。
 *   · 深度优先展开：先走完第一个备选的整条链，再走第二个（与面板里书写的顺序一致）；
 *   · 同一个模型只出现一次（去重即防环；a→b→a、a→a 都只是提前收尾）；
 *   · 链上某个模型在 fallbacks 里没有配置时，它就是终点；
 *   · 总长度不超过 maxDepth（默认 MAX_CHAIN）；
 *   · model 为空 / 非字符串 → []。
 */
export function resolveChain(model, fallbacks = {}, { maxDepth = MAX_CHAIN } = {}) {
  const start = clean(model)
  if (!start) return []
  const rawDepth = Number(maxDepth)
  const limit = Number.isFinite(rawDepth) ? Math.max(0, Math.floor(rawDepth)) : MAX_CHAIN
  if (!limit) return []

  const table = isConfigObject(fallbacks) ? fallbacks : {}
  const chain = []
  const seen = new Set()

  const walk = name => {
    if (chain.length >= limit) return
    if (seen.has(name)) return // 环 / 重复项：只保留第一次出现的位置
    seen.add(name)
    chain.push(name)
    const next = Array.isArray(table[name]) ? table[name] : []
    for (const child of next) {
      const target = clean(child)
      if (target) walk(target)
    }
  }

  walk(start)
  return chain
}

/**
 * 取 chain 里第一个还没试过的模型；全部试过（或链为空）返回 null。
 * tried 可以是 Set，也可以是数组；缺省视为「一个都没试过」。
 */
export function nextModel(chain, tried) {
  if (!Array.isArray(chain) || !chain.length) return null
  const used = tried instanceof Set ? tried : new Set(Array.isArray(tried) ? tried : [])
  for (const model of chain) {
    if (!used.has(model)) return model
  }
  return null
}

/**
 * 日志用的一行降级链，例如 `'qwen4-max -> qwen3.8-max -> flash'`；空链返回 ''。
 * 只做展示，不参与判断，所以脏元素直接跳过而不是抛错。
 */
export function describeChain(chain) {
  if (!Array.isArray(chain) || !chain.length) return ''
  return chain.map(clean).filter(Boolean).join(' -> ')
}