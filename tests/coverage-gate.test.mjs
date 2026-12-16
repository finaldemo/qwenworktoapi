import test from 'node:test'
import assert from 'node:assert/strict'

import { checkCoverage, parseCoverage } from '../scripts/coverage-gate.mjs'

const SAMPLE = `
# tests 5
# file          | line % | branch % | funcs % | uncovered lines
# ---------------------------------------------------------------------
# chat-handlers.mjs |  90.00 |    60.00 |   85.00 |
# media-handlers.mjs |  75.00 |    40.00 |   65.00 |
# ---------------------------------------------------------------------
# all files          |  91.00 |    74.00 |   88.00 |
`

test('parseCoverage：解析单文件行与汇总行', () => {
  const parsed = parseCoverage(SAMPLE)
  assert.equal(parsed.all.lines, 91)
  assert.equal(parsed.files.get('chat-handlers.mjs').functions, 85)
  assert.equal(parsed.files.get('media-handlers.mjs').branches, 40)
  assert.equal(parsed.files.size, 2)
})

test('checkCoverage：达标通过；低于单文件门槛或缺少关键文件时失败', () => {
  const floors = {
    globalFloors: { lines: 80, branches: 65, functions: 80 },
    fileFloors: { 'chat-handlers.mjs': { lines: 85, branches: 55, functions: 80 } },
  }
  assert.equal(checkCoverage(SAMPLE, floors).ok, true)

  const strict = {
    globalFloors: floors.globalFloors,
    fileFloors: { 'chat-handlers.mjs': { lines: 95, branches: 55, functions: 80 } },
  }
  const failed = checkCoverage(SAMPLE, strict)
  assert.equal(failed.ok, false)
  assert.ok(failed.errors.some(error => error.includes('chat-handlers.mjs lines 90% < 单文件门槛 95%')))

  const missing = {
    globalFloors: floors.globalFloors,
    fileFloors: { 'nope.mjs': { lines: 1, branches: 1, functions: 1 } },
  }
  const missingResult = checkCoverage(SAMPLE, missing)
  assert.equal(missingResult.ok, false)
  assert.ok(missingResult.errors.some(error => error.includes('nope.mjs 未出现在覆盖率报告中')))

  const globalFail = checkCoverage(SAMPLE, {
    globalFloors: { lines: 99, branches: 65, functions: 80 },
    fileFloors: {},
  })
  assert.equal(globalFail.ok, false)
  assert.ok(globalFail.errors.some(error => error.includes('全局 lines')))
})
