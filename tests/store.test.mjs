import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { readJson, writeJsonAtomic } from '../lib/store.mjs'

const tempDir = () => mkdtempSync(path.join(tmpdir(), 'qw-store-'))

test('writeJsonAtomic：写入内容、权限与临时文件清理', async t => {
  const dir = tempDir()
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const file = path.join(dir, 'state.json')
  assert.equal(writeJsonAtomic(file, { a: 1, b: '中文' }), true)
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), { a: 1, b: '中文' })
  assert.deepEqual(readdirSync(dir).filter(name => name.endsWith('.tmp')), [], '不应留下临时文件')

  // 覆盖写：老文件内容必须被完整替换
  assert.equal(writeJsonAtomic(file, { c: 2 }), true)
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), { c: 2 })
})

test('writeJsonAtomic：目录不可写时回调错误并返回 false', async t => {
  const dir = tempDir()
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const blocker = path.join(dir, 'blocked')
  writeFileSync(blocker, 'not a directory')
  const errors = []
  const ok = writeJsonAtomic(path.join(blocker, 'x.json'), { a: 1 }, { onError: error => errors.push(error) })
  assert.equal(ok, false)
  assert.equal(errors.length, 1)
})

test('readJson：坏文件返回兜底值', t => {
  const dir = tempDir()
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  assert.equal(readJson(path.join(dir, 'missing.json'), 'fallback'), 'fallback')
  writeFileSync(path.join(dir, 'bad.json'), '{oops')
  assert.deepEqual(readJson(path.join(dir, 'bad.json'), {}), {})
})