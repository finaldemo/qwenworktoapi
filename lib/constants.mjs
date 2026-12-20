export const PROVIDER_ID = 'qwenwork-community'
// 上游网关可在运行时覆盖（QWENWORK_GATEWAY；兼容旧的 QWENWORK_API_BASE），便于指向测试假上游或其它栈
export const GATEWAY = String(process.env.QWENWORK_GATEWAY || process.env.QWENWORK_API_BASE || 'https://gateway.qwenwork.cn').replace(/\/+$/, '')
export const CLIENT_ID = 'e883ade2-e6e3-4d6d-adf7-f92ceff5fdcb'
export const REDIRECT_URI = 'qwenwork-cn://'
export const ACCOUNT_PATH = '/api/v1/adapter/user/account-context?include=user,plan,quota,page,data_sharing'
export const REFRESH_PATH = '/api/v1/deviceToken/refresh'
export const FALLBACK_VERSION = '2.8.0'
export const FALLBACK_RELEASE = '2.8.0-26121801'
// 聊天档位目录已搬到 lib/catalog.chat.json（数据）+ lib/chatcatalog.mjs（解析）。
// 这里保留 re-export，老的 import { MODELS } from './constants.mjs' 继续可用。
export { MODELS } from './chatcatalog.mjs'

export function clientHeaders(runtime = {}) {
  const version = runtime.version || FALLBACK_VERSION
  const release = runtime.releaseVersion || FALLBACK_RELEASE
  return {
    Accept: 'application/json',
    'User-Agent': `QwenWork/${version}`,
    'X-QwenWork-Version': version,
    'X-QwenWork-Release-Version': release,
    'X-QwenWork-Build': release.split('-').at(-1),
    'X-QwenWork-Platform': process.platform,
    'X-QwenWork-Arch': process.arch,
    'X-QwenWork-Channel': 'stable',
    'X-QwenWork-App-Mode': 'standard',
  }
}
