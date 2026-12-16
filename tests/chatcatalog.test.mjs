import test from 'node:test'
import assert from 'node:assert/strict'
import {
  MODELS, PUBLIC_MODELS, resolveModel, catalogInfo, listPublicModels,
  resolveReasoningEffort, isReasoningRequest,
  mergeCatalogs, buildChatOverlayEntry, applyChatOverlay,
} from '../lib/chatcatalog.mjs'

test('目录：内置 15 个官方模型 + 11 个兼容别名（对齐 2.6.1 在线目录）', () => {
  const info = catalogInfo()
  assert.equal(info.clientVersion, '2.6.1')
  assert.equal(info.upstreams, 15)
  assert.equal(info.aliases, 11)
  assert.equal(info.publicModels, 26)
  assert.equal(MODELS['qwen4-max'].name, 'Qwen4-Max')
  assert.equal(MODELS['deepseek-flash'].display, 'DeepSeek-V4.1-Flash')
  assert.equal(MODELS['flash'].display, '标准')
  assert.equal(MODELS['flash'].default, true)
  assert.equal(MODELS['minimax-m4'].limit.context, 500000)
  assert.deepEqual(MODELS['flash'].limit, { context: 1000000, output: 8192 })
  for (const key of ['qwen3.8-flash', 'ling-3.1-flash', 'minimax-m4', 'step-5', 'glm-5.4']) assert.ok(MODELS[key], `缺少新模型 ${key}`)
  for (const stale of ['lite', 'flagship', 'safety', 'qwork-advanced', 'qmodel_latest', 'qwen3.6-plus']) assert.equal(MODELS[stale], undefined)
})

test('别名解析：大小写不敏感、上游键可直接调用、旧别名兼容、已下线返回 null', () => {
  assert.equal(resolveModel('Qwen3.8-Max').upstream, 'qwen3.8-max-preview')
  assert.equal(resolveModel('qwen3.8max').upstream, 'qwen3.8-max-preview')
  assert.equal(resolveModel('deepseek-v4.1-flash').upstream, 'deepseek-flash')
  assert.equal(resolveModel('step-5-preview').upstream, 'step-5')
  assert.equal(resolveModel('qwenwork-advanced').upstream, 'pro')
  assert.equal(resolveModel('qwenwork-ultimate').upstream, 'qwen4-max')
  assert.equal(resolveModel('flash').upstream, 'flash')
  assert.equal(resolveModel('qwen3.8-flash').upstream, 'qwen3.8-flash')
  assert.equal(resolveModel('qmodel_latest'), null)
  assert.equal(resolveModel('qwenwork-enterprise'), null)
  assert.equal(resolveModel('open-image-2'), null)
  assert.equal(resolveModel(''), null)
})

test('listPublicModels：官方模型在前、别名在后、去重', () => {
  const list = listPublicModels()
  assert.equal(list.length, 26)
  assert.equal(list.filter(item => item.canonical).length, 15)
  assert.equal(list[0].canonical, true)
  assert.ok(list.some(item => !item.canonical && item.id === 'qwen3.8max' && item.upstream === 'qwen3.8-max-preview'))
  assert.equal(new Set(list.map(item => item.id.toLowerCase())).size, list.length)
})

test('思考强度：按目录 efforts 收敛（low/high/max，xhigh→max）', () => {
  assert.equal(resolveReasoningEffort('deepseek-v4-pro', 'high'), 'high')
  assert.equal(resolveReasoningEffort('deepseek-v4-pro', 'xhigh'), 'max')
  assert.equal(resolveReasoningEffort('deepseek-v4-pro', 'low'), 'low')
  assert.equal(resolveReasoningEffort('deepseek-v4-pro', 'none'), '')
  assert.equal(resolveReasoningEffort('deepseek-v4-pro', undefined), '')
  assert.equal(resolveReasoningEffort('qwen4-max', 'xhigh'), 'max')
  assert.equal(resolveReasoningEffort('qwen3.8-max-preview', 'xhigh'), 'xhigh')
  assert.equal(resolveReasoningEffort('qwen3.8-max-preview', 'high'), 'xhigh')
  // 没声明 effort 的模型（flash）不发这个字段
  assert.equal(resolveReasoningEffort('flash', 'high'), '')
  assert.equal(resolveReasoningEffort('nope-model', 'high'), '')
})

test('is_reasoning：none/off/minimal 视为关闭，其余开启', () => {
  assert.equal(isReasoningRequest('none'), false)
  assert.equal(isReasoningRequest('off'), false)
  assert.equal(isReasoningRequest('minimal'), false)
  assert.equal(isReasoningRequest('high'), true)
  assert.equal(isReasoningRequest(undefined), null)
})

test('覆盖机制：合并不删旧键，新增档位/别名后可还原', () => {
  const merged = mergeCatalogs(
    { upstreams: { a: { name: 'A' } }, aliases: { x: 'a' } },
    { upstreams: { b: { name: 'B' } }, aliases: { y: 'b', dead: 'missing' } },
  )
  assert.deepEqual(Object.keys(merged.upstreams).sort(), ['a', 'b'])
  assert.deepEqual(merged.aliases, { x: 'a', y: 'b' }) // 指向不存在上游的别名被丢掉

  const overlay = buildChatOverlayEntry({}, { id: 'qwen5-max', name: 'Qwen5-Max', efforts: ['low', 'high'] })
  assert.equal(overlay.upstreams['qwen5-max'].name, 'Qwen5-Max')
  const withAlias = buildChatOverlayEntry(overlay, { id: 'qwen5', aliasOf: 'qwen5-max' })
  assert.equal(withAlias.aliases.qwen5, 'qwen5-max')

  applyChatOverlay(overlay)
  assert.equal(resolveModel('qwen5'), null)
  applyChatOverlay(withAlias)
  assert.equal(resolveModel('Qwen5').upstream, 'qwen5-max')
  assert.equal(resolveReasoningEffort('qwen5-max', 'xhigh'), 'high')
  applyChatOverlay(null)
  assert.equal(resolveModel('qwen5'), null)
})

test('replaceUpstreams：在线目录替换后，旧别名自动失效', () => {
  const merged = mergeCatalogs(
    { upstreams: { old: { name: '旧' } }, aliases: { legacy: 'old', keep: 'old' } },
    { replaceUpstreams: true, upstreams: { new1: { name: '新' } }, aliases: {} },
  )
  assert.deepEqual(Object.keys(merged.upstreams), ['new1'])
  assert.deepEqual(merged.aliases, {})
})

test('覆盖已有档位时只改显式字段，不重置 vision/reasoning 等能力标记', () => {
  const original = {
    upstreams: {
      'my-model': { name: '我的', display: '我的', reasoning: false, tool_call: false, vision: true, price: 2.5, frontier: true, context: 200000, output: 4096, efforts: ['low'] },
    },
    aliases: {},
  }
  const overlay = buildChatOverlayEntry(original, { id: 'my-model', efforts: ['low', 'high'] })
  const meta = overlay.upstreams['my-model']
  assert.equal(meta.reasoning, false, '未显式传 reasoning 时保留原值')
  assert.equal(meta.tool_call, false)
  assert.equal(meta.vision, true)
  assert.equal(meta.price, 2.5)
  assert.equal(meta.frontier, true)
  assert.equal(meta.context, 200000)
  assert.deepEqual(meta.efforts, ['low', 'high'])
  const flipped = buildChatOverlayEntry(overlay, { id: 'my-model', reasoning: true, vision: false })
  assert.equal(flipped.upstreams['my-model'].reasoning, true)
  assert.equal(flipped.upstreams['my-model'].vision, false)
})
