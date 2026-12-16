// 全量语法检查：node --check 每个 .mjs / .js 源文件（含 scripts、tests、lib），
// 替代 CI 里只检查 server.mjs 一个文件的旧做法。
import { execFileSync } from 'node:child_process'
import { existsSync, readdirSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const targets = ['server.mjs']
for (const dir of ['lib', 'tests', 'scripts']) {
  const full = path.join(ROOT, dir)
  if (!existsSync(full)) continue
  for (const name of readdirSync(full)) {
    if (name.endsWith('.mjs') || name.endsWith('.js')) targets.push(path.join(dir, name))
  }
}

let failed = 0
for (const file of targets) {
  try {
    execFileSync(process.execPath, ['--check', path.join(ROOT, file)], { stdio: 'pipe' })
  } catch (error) {
    failed++
    console.error(`✗ ${file}`)
    console.error(String(error.stderr || error.message).trim())
  }
}
if (failed) {
  console.error(`\n${failed} 个文件语法检查失败`)
  process.exit(1)
}
console.log(`✓ ${targets.length} 个文件语法检查通过`)
