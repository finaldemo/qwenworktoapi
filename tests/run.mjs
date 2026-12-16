// 跨平台测试入口：一次性 import 所有 *.test.mjs（node:test 会在同一进程里注册并执行）。
// 为什么不用 `node --test tests/*.test.mjs`：Windows 的 cmd 不展开通配符，npm 会把字面量直接传给 node。
// 想用官方 test runner 也可以：npm run test:node（Node ≥ 20 会自动发现测试文件）。
import { readdirSync } from 'node:fs'
import { pathToFileURL } from 'node:url'

const dir = new URL('./', import.meta.url)
const files = readdirSync(dir).filter(name => name.endsWith('.test.mjs')).sort()
if (!files.length) {
  console.error('tests/ 下没有找到 *.test.mjs')
  process.exit(1)
}
for (const file of files) await import(new URL(file, dir).href)