// 用假 host 跑一遍 qwenwork_router 的 run 流程，捕获它到底会向上游提交什么（不联网）
// 用法：node scripts/probe-media-request.mjs [客户端版本目录] [端点] [--flag value ...]
import { createRequire } from 'node:module'
import path from 'node:path'

const [versionDir = 'C:/Program Files/QwenWorkCN/2.6.1-26121404', endpoint = 'qwenwork/open-image-2/generation', ...flags] = process.argv.slice(2)
const require = createRequire(import.meta.url)
const { execute } = require(path.join(versionDir, 'resources/media-router/qwenwork-router-lib.cjs'))

const captured = []
const host = {
  mode: 'managed',
  hostApiVersion: 1,
  canUseEndpoint: () => true,
  readMaterial: async () => { throw new Error('readMaterial: offline probe') },
  submitTask: async request => { captured.push(request); throw new Error('PROBE_STOP') },
  queryTask: async () => { throw new Error('queryTask: offline probe') },
}

try {
  const result = await execute(['run', endpoint, ...flags], host, { signal: new AbortController().signal })
  console.log('result:', JSON.stringify(result).slice(0, 500))
} catch (error) {
  console.log('execute threw:', error.message)
}
for (const request of captured) {
  console.log(JSON.stringify(request, null, 2).slice(0, 3000))
}
if (!captured.length) console.log('no submitTask captured')
