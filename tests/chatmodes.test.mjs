import test from 'node:test'
import assert from 'node:assert/strict'
import { parseChatModes, summarizeChatModes } from '../lib/chatmodes.mjs'
import { mergeCatalogs } from '../lib/chatcatalog.mjs'

const payload = {
  schema_version: 2,
  catalog: [
    {
      key: 'flash', enable: true, is_default: true, frontier: false, price_factor: 0.1, is_reasoning: true, is_vl: true,
      max_input_tokens: 1000000, format: 'openai/chat-completions', harness: 'oc',
      i18n: { display_name: { zh: '标准', en: 'Standard' }, description: { zh: '极速全能' } },
    },
    {
      key: 'qwen4-max', enable: true, is_default: false, frontier: true, price_factor: 1.6, is_reasoning: true, is_vl: true,
      max_input_tokens: 1000000, format: 'anthropic/messages', harness: 'oc',
      i18n: { display_name: { zh: 'Qwen4-Max', en: 'Qwen4-Max' } },
      thinking_policy: {
        default_level: 'auto',
        levels: { auto: { effort: 'high' }, high: { effort: 'max' }, low: { effort: 'low' } },
      },
    },
    { key: 'disabled-one', enable: false, i18n: { display_name: { zh: '已禁用' } } },
  ],
  subtask_routing: { auto_mode_classifier: { key: 'lite' } },
}

test('chat-modes 解析：只取 enable 的档位，带展示名/上下文/frontier/efforts', () => {
  const parsed = parseChatModes(payload)
  assert.equal(parsed.replaceUpstreams, true)
  assert.equal(parsed.schemaVersion, 2)
  assert.equal(Object.keys(parsed.upstreams).length, 2)
  assert.equal(parsed.upstreams['disabled-one'], undefined)
  assert.equal(parsed.upstreams.flash.name, '标准')
  assert.equal(parsed.upstreams.flash.en, 'Standard')
  assert.equal(parsed.upstreams.flash.default, true)
  assert.equal(parsed.upstreams.flash.vision, true)
  assert.equal(parsed.upstreams.flash.context, 1000000)
  assert.deepEqual(parsed.upstreams.flash.efforts, [])
  assert.equal(parsed.upstreams['qwen4-max'].frontier, true)
  assert.equal(parsed.upstreams['qwen4-max'].price, 1.6)
  assert.deepEqual([...parsed.upstreams['qwen4-max'].efforts].sort(), ['high', 'low', 'max'])
  assert.equal(parsed.subtaskRouting.auto_mode_classifier.key, 'lite')
  assert.deepEqual(summarizeChatModes(parsed).defaults, ['flash'])
  assert.deepEqual(summarizeChatModes(parsed).frontier, ['qwen4-max'])
  assert.throws(() => parseChatModes({}), /catalog/)
})

test('chat-modes 覆盖合并：以在线列表为全量，旧别名被清理', () => {
  const parsed = parseChatModes(payload)
  const merged = mergeCatalogs(
    { upstreams: { old: { name: '旧' } }, aliases: { legacy: 'old', qwen: 'old' } },
    parsed,
  )
  assert.deepEqual(Object.keys(merged.upstreams).sort(), ['flash', 'qwen4-max'])
  assert.deepEqual(merged.aliases, {})
  assert.equal(merged.source, 'desktop-chat-modes')
})