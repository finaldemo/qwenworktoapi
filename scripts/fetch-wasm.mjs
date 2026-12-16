#!/usr/bin/env node
// 取签名组件 qoder_auth_wasm_bg.wasm（项目唯一的外部二进制依赖，不入库）。
//
// 用法：
//   node scripts/fetch-wasm.mjs                 # 从本机已安装的千问办公客户端复制（推荐）
//   node scripts/fetch-wasm.mjs --from <目录>    # 从指定安装目录 / 解包目录里找
//   node scripts/fetch-wasm.mjs --out ./x.wasm  # 指定输出路径（默认仓库根目录）
//   node scripts/fetch-wasm.mjs --check         # 只列出找到的候选，不写文件
//
// 找不到本机客户端时只打印手动提取步骤，不会自动联网下载（避免供应链风险）。
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = resolve(HERE, '..')
const TARGET = 'qoder_auth_wasm_bg.wasm'
const args = process.argv.slice(2)

const flag = name => {
  const i = args.indexOf(name)
  if (i < 0) return null
  const value = args[i + 1]
  return value && !value.startsWith('--') ? value : true
}

const out = typeof flag('--out') === 'string' ? resolve(flag('--out')) : join(ROOT, TARGET)
const from = typeof flag('--from') === 'string' ? resolve(flag('--from')) : null
const checkOnly = flag('--check') === true

const describe = file => {
  const bytes = readFileSync(file)
  return { size: bytes.length, sha: createHash('sha256').update(bytes).digest('hex') }
}

function findUnder(dir, depth = 0) {
  if (!dir || depth > 7 || !existsSync(dir)) return []
  let entries
  try { entries = readdirSync(dir, { withFileTypes: true }) } catch { return [] }
  const found = []
  for (const entry of entries) {
    const full = join(dir, entry.name)
    if (entry.isFile() && entry.name === TARGET) found.push(full)
    else if (entry.isDirectory() && !entry.name.startsWith('.')) found.push(...findUnder(full, depth + 1))
  }
  return found
}

// 优先用项目自己的发现逻辑（已覆盖 Windows / macOS / Linux 的默认安装位置）
async function fromDiscovery() {
  try {
    const { discoverRuntime } = await import(pathToFileURL(join(ROOT, 'lib', 'runtime.mjs')).href)
    const rt = discoverRuntime()
    return rt?.wasmPath && existsSync(rt.wasmPath) ? rt.wasmPath : null
  } catch { return null }
}

const candidates = []
if (from) {
  candidates.push(...findUnder(from))
  if (!candidates.length) candidates.push(...(existsSync(join(from, TARGET)) ? [join(from, TARGET)] : []))
} else {
  const auto = await fromDiscovery()
  if (auto) candidates.push(auto)
  for (const dir of [
    'C:/Program Files/QwenWorkCN', 'C:/Program Files (x86)/QwenWorkCN',
    '/Applications/QwenWorkCN.app/Contents/Resources',
    '/opt/apps/QwenWorkCN/resources', '/usr/lib/qwenworkcn', '/opt/QwenWorkCN/resources',
  ]) candidates.push(...findUnder(dir))
}

const unique = [...new Set(candidates)].filter(file => existsSync(file))

if (unique.length) {
  const src = unique.sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs)[0]
  if (checkOnly) {
    console.log(`找到 ${unique.length} 个候选：`)
    for (const file of unique) console.log(' -', file)
    process.exit(0)
  }
  mkdirSync(dirname(out), { recursive: true })
  copyFileSync(src, out)
  const { size, sha } = describe(out)
  console.log(`来源：${src}`)
  console.log(`输出：${out}`)
  console.log(`大小：${size} B`)
  console.log(`sha256：${sha}`)
  console.log('重启网关后生效（pm2 restart <name>，或重新 node server.mjs）。')
  process.exit(0)
}

console.error(`没有在本机找到 ${TARGET}；脚本不会自动联网下载，可以任选一种方式：`)
console.error('')
console.error('  1) 装一份官方千问办公客户端（Windows / macOS / Linux 均可），再跑一次本脚本；')
console.error('  2) 已知安装位置：node scripts/fetch-wasm.mjs --from "<客户端 resources 目录>"；')
console.error('  3) 纯服务器环境（无桌面客户端）：')
console.error('       curl -LO https://assets.qwenwork.cn/release/latest/qwenworkcn-linux-amd64.deb')
console.error('       mkdir -p unpack && cd unpack && ar x ../qwenworkcn-linux-amd64.deb && tar -xf data.tar.*')
console.error(`       cp opt/apps/QwenWorkCN/resources/qoder-auth-wasm/${TARGET} ../`)
console.error(`  4) 或者把已有的 ${TARGET} 直接放到项目根目录，启动时会自动使用。`)
process.exit(1)