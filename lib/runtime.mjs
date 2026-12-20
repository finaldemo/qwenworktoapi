import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { createHash } from 'node:crypto'
import { FALLBACK_VERSION, FALLBACK_RELEASE } from './constants.mjs'

function readPackage(archive) {
  let fd
  try {
    fd = fs.openSync(archive, 'r')
    const head = Buffer.alloc(16)
    if (fs.readSync(fd, head, 0, 16, 0) !== 16) return {}
    const size = head.readUInt32LE(12)
    if (size <= 0 || size > 16 * 1024 * 1024) return {}
    const data = Buffer.alloc(size)
    if (fs.readSync(fd, data, 0, size, 16) !== size) return {}
    const entry = JSON.parse(data).files?.['package.json']
    if (!entry || entry.unpacked || entry.size > 256 * 1024 || !/^\d+$/.test(entry.offset)) return {}
    const pkg = Buffer.alloc(entry.size)
    if (fs.readSync(fd, pkg, 0, pkg.length, 8 + head.readUInt32LE(4) + Number(entry.offset)) !== pkg.length) return {}
    return JSON.parse(pkg)
  } catch { return {} } finally { if (fd !== undefined) fs.closeSync(fd) }
}

// 新版客户端按版本号分目录安装（Program Files/QwenWorkCN/<version>/resources），
// 所以每个 root 还要把「一级子目录 + resources」也算成候选；多版本共存时取版本号最高的。
function versionParts(dir) {
  const match = dir.match(/^(\d+)\.(\d+)\.(\d+)/)
  return match ? [Number(match[1]), Number(match[2]), Number(match[3])] : null
}

function expandVersioned(root, paths) {
  const roots = [root]
  try {
    const versions = fs.readdirSync(root, { withFileTypes: true })
      .filter(entry => entry.isDirectory() && versionParts(entry.name))
      .map(entry => entry.name)
      .sort((a, b) => {
        const left = versionParts(a), right = versionParts(b)
        for (let i = 0; i < 3; i++) if (left[i] !== right[i]) return right[i] - left[i]
        return 0
      })
    for (const name of versions) {
      const child = paths.join(root, name)
      if (fs.existsSync(paths.join(child, 'resources'))) roots.push(child)
    }
  } catch {}
  return roots
}

export function runtimeCandidates({ env = process.env, platform = process.platform, home = os.homedir() } = {}) {
  const paths = platform === 'win32' ? path.win32 : path.posix
  const roots = []
  if (env.QWENWORK_APP_PATH) roots.push(env.QWENWORK_APP_PATH)
  if (platform === 'darwin') roots.push('/Applications/QwenWorkCN.app/Contents/Resources', paths.join(home, 'Applications/QwenWorkCN.app/Contents/Resources'))
  if (platform === 'win32') {
    for (const base of [env.LOCALAPPDATA, env.ProgramFiles, env['ProgramFiles(x86)']].filter(Boolean)) {
      for (const folder of ['Programs/QwenWorkCN', 'QwenWorkCN', 'Programs/QwenWork', 'QwenWork']) {
        roots.push(...expandVersioned(paths.join(base, folder), paths))
      }
    }
  }
  if (platform === 'linux') roots.push(...expandVersioned('/opt/QwenWorkCN', paths), ...expandVersioned('/opt/qwenworkcn', paths), paths.join(home, '.local/share/qwenworkcn'))
  const resources = roots.flatMap(root => root.endsWith('.app') ? [paths.join(root, 'Contents/Resources')] : [root, paths.join(root, 'resources')])
  const files = resources.map(root => paths.join(root, 'qoder-auth-wasm/qoder_auth_wasm_bg.wasm'))
  return [...new Set([env.QWENWORK_WASM_PATH, ...files].filter(Boolean))]
}

export function discoverRuntime(options = {}) {
  const env = options.env ?? process.env
  const candidates = runtimeCandidates(options)
  for (const wasmPath of candidates) {
    try {
      const stat = fs.statSync(wasmPath)
      if (!stat.isFile() || stat.size < 8 || stat.size > 8 * 1024 * 1024) continue
      const bytes = fs.readFileSync(wasmPath)
      if (bytes.subarray(0, 4).toString('hex') !== '0061736d') continue
      const pkg = readPackage(path.join(path.dirname(path.dirname(wasmPath)), 'app.asar'))
      const version = env.QWENWORK_CLIENT_VERSION || pkg.version || FALLBACK_VERSION
      const releaseVersion = env.QWENWORK_RELEASE_VERSION || pkg.qoderworkUpgradeVersion || FALLBACK_RELEASE
      if (!/^\d+\.\d+\.\d+(?:[-+][\w.-]+)?$/.test(version) || !/^[\w.+-]+$/.test(releaseVersion)) throw new Error('无效的客户端版本信息')
      return { wasmPath: path.resolve(wasmPath), version, releaseVersion, sha256: createHash('sha256').update(bytes).digest('hex'), bytes: bytes.length }
    } catch (error) { if (env.QWENWORK_WASM_PATH === wasmPath) throw new Error(`无法加载指定的千问办公签名组件：${error.code ?? error.message}`) }
  }
  throw new Error('未找到千问办公签名组件。请先安装千问办公官方 App；非标准位置可设置 QWENWORK_APP_PATH 或 QWENWORK_WASM_PATH。插件不读取 App 的登录文件。')
}

/**
 * 运行时解析缓存：TTL + 文件存在性校验。
 * 千问办公升级会删除旧版本目录并新建版本目录：若一直缓存旧的 wasmPath，下一次签名会直接 ENOENT。
 * 这里保证「TTL 到期」或「缓存路径已消失」就重新发现，失败结果也在下次调用时重试。
 */
export function createRuntimeResolver({ resolve = discoverRuntime, ttlMs = 60_000, exists = fs.existsSync, now = Date.now } = {}) {
  let cache = null
  let resolvedAt = 0
  return function runtimeInfo({ refresh = false } = {}) {
    const fresh = cache && cache.ok && !refresh
      && now() - resolvedAt < ttlMs
      && exists(cache.wasmPath)
    if (fresh) return cache
    try { cache = resolve() } catch (error) { cache = { ok: false, error: error?.message || String(error) } }
    resolvedAt = now()
    return cache
  }
}
