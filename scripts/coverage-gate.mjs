// 覆盖率门禁：跑全量测试并收集覆盖率报告，强制「全局 + 关键文件」各自的最低门槛。
// Node 内置的 --test-coverage-* 只支持全局阈值，会把 chat-handlers 这类核心文件
// 被一堆高覆盖小文件平均掉；这里解析报告并按文件检查。
// 说明：server.mjs / admin-api.mjs / v1-routes.mjs 在 HTTP 集成测试里是子进程运行，
// 本进程覆盖率统计不到它们（由 tests/http*.test.mjs 的端到端断言保护）。
import { spawnSync } from 'node:child_process'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

export const GLOBAL_FLOORS = { lines: 80, branches: 65, functions: 80 }

// 关键文件的单文件门槛（低于当前实测值留出余量，防止后续重构回退）
export const FILE_FLOORS = {
  'chat-handlers.mjs': { lines: 85, branches: 55, functions: 80 },
  'media-handlers.mjs': { lines: 68, branches: 35, functions: 55 },
  'anthropic.mjs': { lines: 90, branches: 70, functions: 95 },
  'sse.mjs': { lines: 95, branches: 90, functions: 95 },
  'store.mjs': { lines: 85, branches: 70, functions: 85 },
  'cooldown.mjs': { lines: 90, branches: 70, functions: 90 },
  'breaker.mjs': { lines: 95, branches: 70, functions: 95 },
  'affinity.mjs': { lines: 95, branches: 80, functions: 95 },
  'keyhash.mjs': { lines: 95, branches: 75, functions: 95 },
  'media-tasks.mjs': { lines: 95, branches: 90, functions: 95 },
  'fallback.mjs': { lines: 95, branches: 90, functions: 95 },
  'errors.mjs': { lines: 90, branches: 70, functions: 90 },
  'logindex.mjs': { lines: 90, branches: 75, functions: 90 },
  'chat.mjs': { lines: 65, branches: 50, functions: 45 },
}

export function parseCoverage(text) {
  const files = new Map()
  let all = null
  for (const line of String(text || '').split(/\r?\n/)) {
    const fileMatch = /^#\s+([\w.-]+\.mjs)\s*\|\s*([\d.]+)\s*\|\s*([\d.]+)\s*\|\s*([\d.]+)/.exec(line)
    if (fileMatch) {
      files.set(fileMatch[1], { lines: Number(fileMatch[2]), branches: Number(fileMatch[3]), functions: Number(fileMatch[4]) })
      continue
    }
    const allMatch = /^#\s+all files\s*\|\s*([\d.]+)\s*\|\s*([\d.]+)\s*\|\s*([\d.]+)/.exec(line)
    if (allMatch) all = { lines: Number(allMatch[1]), branches: Number(allMatch[2]), functions: Number(allMatch[3]) }
  }
  return { files, all }
}

export function checkCoverage(text, { globalFloors = GLOBAL_FLOORS, fileFloors = FILE_FLOORS } = {}) {
  const { files, all } = parseCoverage(text)
  const errors = []
  if (!all) errors.push('未在输出里找到覆盖率汇总（all files）')
  else {
    for (const metric of ['lines', 'branches', 'functions']) {
      if (!(all[metric] >= globalFloors[metric])) errors.push(`全局 ${metric} ${all[metric]}% < 门槛 ${globalFloors[metric]}%`)
    }
  }
  for (const [name, floors] of Object.entries(fileFloors)) {
    const stats = files.get(name)
    if (!stats) { errors.push(`关键文件 ${name} 未出现在覆盖率报告中（可能没被测试加载）`); continue }
    for (const metric of ['lines', 'branches', 'functions']) {
      if (!(stats[metric] >= floors[metric])) errors.push(`${name} ${metric} ${stats[metric]}% < 单文件门槛 ${floors[metric]}%`)
    }
  }
  return { ok: errors.length === 0, errors, all, files }
}

function main() {
  const result = spawnSync(process.execPath, [
    '--test', '--experimental-test-coverage', '--test-coverage-include=lib/**/*.mjs', 'tests/*.test.mjs',
  ], { cwd: ROOT, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
  const stdout = result.stdout || ''
  const stderr = result.stderr || ''
  if (result.status !== 0) {
    process.stdout.write(stdout)
    process.stderr.write(stderr)
    console.error(`\n测试进程退出码 ${result.status ?? result.signal}`)
    process.exit(1)
  }
  const marker = stdout.indexOf('# file')
  if (marker >= 0) console.log(stdout.slice(marker))
  const verdict = checkCoverage(stdout)
  if (!verdict.ok) {
    console.error('\n覆盖率门禁未通过：')
    for (const error of verdict.errors) console.error(`  - ${error}`)
    process.exit(1)
  }
  console.log(`\n✓ 覆盖率门禁通过：全局行 ${verdict.all.lines}% / 分支 ${verdict.all.branches}% / 函数 ${verdict.all.functions}%，关键文件 ${Object.keys(FILE_FLOORS).length} 个均达标`)
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) main()
