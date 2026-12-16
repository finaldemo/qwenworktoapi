import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { acquireLock } from '../lib/lock.mjs'

const tempDir = () => mkdtempSync(path.join(tmpdir(), 'qw-lock-'))

test('acquireLock：同目录第二个实例被拒绝，释放后可重新获取', async t => {
  const dir = tempDir()
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const first = acquireLock(dir, { pid: process.pid, port: 12345 })
  assert.equal(first.ok, true)
  const second = acquireLock(dir, { pid: process.pid + 1, port: 4022 })
  assert.equal(second.ok, false)
  assert.equal(second.holder.pid, process.pid)
  assert.match(second.reason, /占用/)
  first.release()
  const third = acquireLock(dir, { pid: process.pid, port: 4023 })
  assert.equal(third.ok, true)
  third.release()
})

test('acquireLock：残留锁（进程已退出）会被接管', async t => {
  const dir = tempDir()
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  writeFileSync(path.join(dir, '.lock'), JSON.stringify({ pid: 999999, port: 1, host: 'other-host', startedAt: 1 }))
  const lock = acquireLock(dir, { pid: process.pid, port: 4024 })
  assert.equal(lock.ok, true, '别的机器留下的锁（或已死进程）应能接管')
  assert.equal(JSON.parse(readFileSync(path.join(dir, '.lock'), 'utf8')).pid, process.pid)
  lock.release()
})

test('acquireLock：release 不会删掉别人的锁', async t => {
  const dir = tempDir()
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const lock = acquireLock(dir, { pid: process.pid })
  assert.equal(lock.ok, true)
  // 模拟锁被另一个活跃进程替换
  writeFileSync(path.join(dir, '.lock'), JSON.stringify({ pid: process.pid + 1, port: 1, host: 'x' }))
  lock.release()
  assert.equal(JSON.parse(readFileSync(path.join(dir, '.lock'), 'utf8')).pid, process.pid + 1)
  rmSync(path.join(dir, '.lock'), { force: true })
})