import test from 'node:test'
import assert from 'node:assert/strict'
import { mediaModelType, shortMediaId, chatModelEntries, mediaModelEntries, filterModelEntries, buildModelEntries } from '../lib/modellist.mjs'

const chat = [
  { id: 'flash', upstream: 'flash', canonical: true, model: { name: '标准', limit: { context: 1000000, output: 8192 }, efforts: [], price: 0.1, frontier: false, vision: true } },
  { id: 'qwen4-max', upstream: 'qwen4-max', canonical: true, model: { name: 'Qwen4-Max', limit: { context: 1000000, output: 8192 }, efforts: ['low', 'high'], price: 1.6, frontier: true, vision: true } },
  { id: 'qwenwork-ultimate', upstream: 'qwen4-max', canonical: false, model: { name: 'Qwen4-Max', limit: { context: 1000000, output: 8192 }, efforts: ['low', 'high'], price: 1.6, frontier: true } },
]

const media = [
  { id: 'qwenwork/banana-image-2/generation', realId: 'banana-image-2', action: 'generate', outputType: 'image', channel: 'legacy', supported: true },
  { id: 'qwenwork/banana-image-2/edit', realId: 'banana-image-2', action: 'edit', outputType: 'image', channel: 'legacy', supported: true },
  { id: 'qwenwork/seedance-2.0/text-to-video', realId: 'seedance-2.0', action: 'generate', outputType: 'video', channel: 'maas', supported: true },
  { id: 'minimax/minimax-music-2.5/generation', realId: 'minimax-music-2.5', action: 'generate', outputType: 'audio', channel: 'legacy', supported: true },
]

test('mediaModelType / shortMediaId：媒体类型与短名', () => {
  assert.equal(mediaModelType({ outputType: 'video' }), 'video')
  assert.equal(mediaModelType({ outputType: 'audio' }), 'music')
  assert.equal(mediaModelType({ outputType: 'image' }), 'image')
  assert.equal(mediaModelType({}), 'image')
  assert.equal(shortMediaId('alibaba/qwen-image-3.0/generation'), 'alibaba/qwen-image-3.0')
  assert.equal(shortMediaId('minimax/minimax-music-2.5/generation'), 'minimax/minimax-music-2.5')
  assert.equal(shortMediaId('flash'), 'flash')
  assert.equal(shortMediaId(undefined), '')
})

test('chatModelEntries：带 type/健康状态/别名标记', () => {
  const health = { flash: { ok: true, at: 111, ms: 700, error: '' } }
  const entries = chatModelEntries(chat, health)
  assert.equal(entries.length, 3)
  assert.equal(entries[0].type, 'chat')
  assert.equal(entries[0].object, 'model')
  assert.equal(entries[0].context_length, 1000000)
  assert.equal(entries[0].price_factor, 0.1)
  assert.deepEqual(entries[0].health, { ok: true, at: 111, ms: 700, error: '' })
  assert.equal(entries[0].alias, false)
  assert.equal(entries[2].alias, true)
  assert.equal(entries[2].upstream, 'qwen4-max')
  assert.equal(entries[1].health, undefined, '没有自检记录的模型不带 health')
})

test('mediaModelEntries：短名进 aliases，便于客户端按短名调用', () => {
  const entries = mediaModelEntries(media)
  assert.deepEqual(entries.map(entry => entry.type), ['image', 'image', 'video', 'music'])
  assert.equal(entries[0].owned_by, 'qwenwork')
  assert.ok(entries[0].aliases.includes('qwenwork/banana-image-2'))
  assert.ok(entries[0].aliases.includes('banana-image-2'))
  assert.equal(entries[2].action, 'generate')
  assert.equal(entries[2].channel, 'maas')
})

test('filterModelEntries：按类型过滤 + Key 白名单（大小写不敏感，别名/短名都算命中）', () => {
  const entries = buildModelEntries({ chat, media })
  assert.deepEqual(entries.map(entry => entry.type), ['chat', 'chat', 'chat', 'image', 'image', 'video', 'music'], '按 chat→image→video→music 排序')

  assert.equal(filterModelEntries(entries, { type: 'chat' }).length, 3)
  assert.equal(filterModelEntries(entries, { type: 'CHAT' }).length, 3)
  assert.equal(filterModelEntries(entries, { type: 'image' }).length, 2)
  assert.equal(filterModelEntries(entries, { type: 'unknown' }).length, 0)

  assert.equal(filterModelEntries(entries, { allowed: [] }).length, 7, '白名单为空 = 全放行')
  assert.deepEqual(filterModelEntries(entries, { allowed: ['FLASH'] }).map(entry => entry.id), ['flash'])
  assert.deepEqual(filterModelEntries(entries, { allowed: ['qwenwork-ultimate'] }).map(entry => entry.id), ['qwenwork-ultimate'])
  assert.deepEqual(filterModelEntries(entries, { allowed: ['qwen4-max'] }).map(entry => entry.id), ['qwen4-max', 'qwenwork-ultimate'], '上游键命中时别名一起放行')
  assert.deepEqual(filterModelEntries(entries, { allowed: ['banana-image-2'] }).map(entry => entry.id), ['qwenwork/banana-image-2/edit', 'qwenwork/banana-image-2/generation'], '短名命中媒体模型')
  assert.deepEqual(filterModelEntries(entries, { allowed: ['flash'], type: 'image' }), [], '类型与白名单同时生效')
})