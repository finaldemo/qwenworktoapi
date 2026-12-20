// 从官方客户端自带的 qwenwork-router 库里导出媒体生成端点目录（不联网）
// 用法：node scripts/dump-media-catalog.mjs [客户端版本目录] [输出文件]
//
// 产出 lib/catalog.media.json：
//   { generatedFrom, clientVersion, endpoints: [{ id, realId, submitPath, outputType, ... parameters, sampleBody }] }
//   id        = 客户端里看到的端点（qwenwork/open-image-2/generation）
//   realId    = 真正提交给上游的模型标识（openai/gpt-image-2/generation）
//   submitPath= 上游 vendor 路径（/vendors/openai/v1/gpt-image-2/generation）
//   sampleBody= 用最小合法参数跑一遍 run 捕获到的提交体（可作为字段参考）
//
// 做法：用假 host 调库自己的 execute(['run', ...])，在 submitTask 处截获，全程不联网。
import { createRequire } from 'node:module'
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import path from 'node:path'

// 缺省参数：自动找本机已安装的最高版本客户端（多版本共存时取最高）
function latestInstalledClient() {
  const base = 'C:/Program Files/QwenWorkCN'
  try {
    const dirs = readdirSync(base, { withFileTypes: true })
      .filter(entry => entry.isDirectory() && /^\d+\.\d+\.\d+/.test(entry.name))
      .map(entry => entry.name)
      .sort((a, b) => b.localeCompare(a, undefined, { numeric: true }))
      .map(name => path.join(base, name))
      .filter(dir => existsSync(path.join(dir, 'resources/media-router/qwenwork-router-lib.cjs')))
    return dirs[0] || ''
  } catch { return '' }
}
const versionDir = process.argv[2] || latestInstalledClient() || 'C:/Program Files/QwenWorkCN/2.8.0-26121801'
const outFile = process.argv[3] || 'lib/catalog.media.json'
const require = createRequire(import.meta.url)
const libPath = path.join(versionDir, 'resources/media-router/qwenwork-router-lib.cjs')
const libText = readFileSync(libPath, 'utf8')
const { execute } = require(libPath)

const clientVersion = path.basename(versionDir).replace(/^(\d+\.\d+\.\d+).*$/, '$1')
const clean = value => String(value).replace(/\\n/g, ' ').trim()

// apiPath 兜底表（探测失败时用）：按 `var endpointXX = { ... }` 对象块精确解析
function objectBlock(name) {
  const start = libText.indexOf(`var ${name} = {`)
  if (start < 0) return ''
  let depth = 0, inString = null, escaped = false
  for (let i = libText.indexOf('{', start); i < libText.length; i++) {
    const ch = libText[i]
    if (inString) {
      if (escaped) escaped = false
      else if (ch === '\\') escaped = true
      else if (ch === inString) inString = null
      continue
    }
    if (ch === '"' || ch === "'" || ch === '`') { inString = ch; continue }
    if (ch === '{') depth++
    else if (ch === '}' && --depth === 0) return libText.slice(start, i + 1)
  }
  return ''
}

const apiPaths = new Map()
for (const match of libText.matchAll(/var (endpoint[A-Za-z0-9_$]*) = \{/g)) {
  const block = objectBlock(match[1])
  if (!block || block.length > 60000) continue
  const modelId = block.match(/modelId:\s*"([^"]+)"/)?.[1]
  const action = block.match(/action:\s*"([^"]+)"/)?.[1]
  const apiPath = block.match(/apiPath:\s*"([^"]+)"/)?.[1]
  if (modelId && action && apiPath) apiPaths.set(`${modelId}/${action}`, apiPath)
}

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64')
const host = {
  mode: 'managed',
  hostApiVersion: 1,
  canUseEndpoint: () => true,
  readMaterial: async () => ({ bytes: PNG, mimeType: 'image/png' }),
  submitTask: async () => { throw new Error('PROBE_STOP') },
  queryTask: async () => { throw new Error('PROBE_STOP') },
}
const options = { signal: new AbortController().signal }

// 让每类参数都能通过本地校验的占位值
function placeholder(param, name) {
  if (Array.isArray(param.enum) && param.enum.length) return String(param.enum[0])
  if (param.default !== undefined) return String(param.default)
  if (param.type === 'array') {
    if (/audio/i.test(name)) return JSON.stringify(['https://example.com/probe.mp3'])
    if (/video/i.test(name)) return JSON.stringify(['https://example.com/probe.mp4'])
    return JSON.stringify(['https://example.com/probe.png'])
  }
  if (/image/i.test(name)) return 'https://example.com/probe.png'
  if (/video/i.test(name)) return 'https://example.com/probe.mp4'
  if (/audio/i.test(name)) return 'https://example.com/probe.mp3'
  if (param.type === 'integer' || param.type === 'number') return '5'
  if (param.type === 'boolean') return 'true'
  if (param.type === 'array') return JSON.stringify(['https://example.com/probe.png'])
  return 'probe'
}

function argvFor(id, schema) {
  const flags = []
  const parameters = schema?.parameters ?? []
  const required = parameters.filter(p => p.required)
  for (const param of required) {
    const name = param.name.replace(/_/g, '-')
    flags.push(`--${name}`, placeholder(param, param.name))
  }
  if (!required.length) {
    const prompt = parameters.find(p => p.name === 'prompt')
    if (prompt) flags.push('--prompt', 'probe')
  }
  if (id.includes('music')) flags.push('--lyrics-optimizer', 'true')
  if (id.includes('reference-to-video')) {
    if (!flags.includes('--videos')) flags.push('--videos', JSON.stringify(['https://example.com/probe.mp4']))
  }
  return ['run', id, ...flags]
}

async function probe(id, schema) {
  let captured
  const hostProbe = { ...host, submitTask: async request => { captured = request; throw new Error('PROBE_STOP') } }
  try { await execute(argvFor(id, schema), hostProbe, options) } catch {}
  return captured
}

const list = await execute(['list'], host, options)
if (list.kind !== 'discovery') throw new Error(`unexpected list result: ${list.kind}`)
const entries = list.data?.models ?? []

const endpoints = []
for (const entry of entries) {
  const id = `${entry.model_id}/${entry.action}`
  const paramsResult = await execute(['params', id], host, options)
  const schema = paramsResult.kind === 'discovery' ? paramsResult.data : { parameters: [] }
  const probeResult = await probe(id, schema)
  const realId = probeResult?.endpoint?.id ?? id
  const submitPath = probeResult?.endpoint?.submitPath ?? apiPaths.get(realId) ?? apiPaths.get(id) ?? ''
  endpoints.push({
    id,
    realId,
    submitPath,
    outputType: entry.output_type,
    inputTypes: entry.input_types ?? [],
    provider: entry.provider,
    model: entry.model_name,
    action: entry.action,
    resultKey: entry.result_key,
    description: clean(entry.description ?? ''),
    tags: entry.tags ?? [],
    parameters: schema.parameters ?? [],
    sampleBody: probeResult?.body ?? null,
    ...(submitPath ? {} : { missingSubmitPath: true }),
  })
}

const missing = endpoints.filter(e => !e.submitPath)
writeFileSync(outFile, JSON.stringify({ generatedFrom: libPath, clientVersion, endpoints }, null, 2))
console.log(`wrote ${outFile}: ${endpoints.length} endpoints, ${missing.length} missing submitPath`)
if (missing.length) console.error('missing:', missing.map(e => e.id).join(', '))
console.log('sample:', JSON.stringify(endpoints[0]?.sampleBody))
