// SQLite 持久层：读写、迁移、备份、回退语义。
// 每个测试用独立 data 目录；store 是进程级单例，测完必须 closeStore，避免串数据。
import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'

import {
  appendLogs, backupStore, closeStore, countLogs, deleteJson, hasJson, isDataDoc, listDocuments, openStore,
  pruneLogs, queryLogs, readJson, readJsonResult, storeInfo, writeJsonAtomic,
} from '../lib/store.mjs'

const tempDir = () => mkdtempSync(path.join(tmpdir(), 'qw-store-'))

test('SQLite：写入/读取/覆盖/删除走库，落盘为单文件', async t => {
  const dir = tempDir()
  t.after(() => { closeStore(); rmSync(dir, { recursive: true, force: true }) })
  const info = openStore({ dataDir: dir, mode: 'sqlite' })
  assert.equal(info.mode, 'sqlite')
  assert.ok(existsSync(path.join(dir, 'qwenwork.db')))

  const file = path.join(dir, 'state.json')
  assert.equal(writeJsonAtomic(file, { accounts: [1], keys: [] }), true)
  assert.deepEqual(readJson(file), { accounts: [1], keys: [] })
  assert.equal(hasJson(file), true)
  assert.deepEqual(readJsonResult(file).value, { accounts: [1], keys: [] })
  assert.equal(readJson(path.join(dir, 'missing.json'), 'fallback'), 'fallback')

  writeJsonAtomic(file, { accounts: [] })
  assert.deepEqual(readJson(file), { accounts: [] })
  assert.deepEqual(listDocuments(), ['state.json'])
  assert.ok(storeInfo().bytes > 0)
  assert.equal(storeInfo().documents, 1)

  assert.equal(deleteJson(file), true)
  assert.equal(hasJson(file), false)

  // 重开后数据仍在（WAL 正常落盘）
  writeJsonAtomic(file, { persisted: true })
  closeStore()
  openStore({ dataDir: dir, mode: 'sqlite' })
  assert.deepEqual(readJson(file), { persisted: true })
})

test('SQLite：首次启动把旧 JSON 导入并把原文件改名留档', async t => {
  const dir = tempDir()
  t.after(() => { closeStore(); rmSync(dir, { recursive: true, force: true }) })
  writeFileSync(path.join(dir, 'state.json'), JSON.stringify({ accounts: [{ id: 'a1' }], keys: [], settings: {} }))
  writeFileSync(path.join(dir, 'panel-sessions.json'), JSON.stringify({ abc: { exp: Date.now() + 1000 } }))
  writeFileSync(path.join(dir, 'users.json'), JSON.stringify({ version: 1, users: [] }))
  // 坏 JSON：应跳过并保留原文件
  writeFileSync(path.join(dir, 'broken.json'), '{oops')

  const info = openStore({ dataDir: dir, mode: 'sqlite' })
  assert.equal(info.mode, 'sqlite')
  assert.equal(info.migrated, 3)
  assert.deepEqual(listDocuments(), ['panel-sessions.json', 'state.json', 'users.json'])
  assert.deepEqual(readJson(path.join(dir, 'state.json')), { accounts: [{ id: 'a1' }], keys: [], settings: {} })

  const names = readdirSync(dir)
  assert.ok(names.some(name => name.startsWith('state.json.pre-sqlite-')), '旧 JSON 必须留档')
  assert.ok(names.includes('broken.json'), '解析失败的文件保持原样')

  // 二次启动不重复迁移
  closeStore()
  const again = openStore({ dataDir: dir, mode: 'sqlite' })
  assert.equal(again.migrated, 0)
  assert.deepEqual(readJson(path.join(dir, 'state.json')), { accounts: [{ id: 'a1' }], keys: [], settings: {} })
})

test('SQLite：备份快照可独立打开', async t => {
  const dir = tempDir()
  t.after(() => { closeStore(); rmSync(dir, { recursive: true, force: true }) })
  openStore({ dataDir: dir, mode: 'sqlite' })
  writeJsonAtomic(path.join(dir, 'state.json'), { accounts: [{ id: 'snap' }] })
  const target = path.join(dir, 'backups', 'db-snapshot.db')
  assert.equal(backupStore(target), true)
  assert.ok(statSync(target).size > 0)

  const snapshot = new DatabaseSync(target)
  try {
    const row = snapshot.prepare('SELECT body FROM documents WHERE name = ?').get('state.json')
    assert.deepEqual(JSON.parse(row.body), { accounts: [{ id: 'snap' }] })
  } finally {
    snapshot.close()
  }
})

test('SQLite：库里 body 损坏时 readJson 回退、readJsonResult 报错', async t => {
  const dir = tempDir()
  t.after(() => { closeStore(); rmSync(dir, { recursive: true, force: true }) })
  openStore({ dataDir: dir, mode: 'sqlite' })
  const file = path.join(dir, 'state.json')
  writeJsonAtomic(file, { ok: 1 })
  closeStore()

  const raw = new DatabaseSync(path.join(dir, 'qwenwork.db'))
  raw.prepare('UPDATE documents SET body = ? WHERE name = ?').run('{corrupted', 'state.json')
  raw.close()

  openStore({ dataDir: dir, mode: 'sqlite' })
  assert.equal(readJson(file, 'fallback'), 'fallback')
  const result = readJsonResult(file)
  assert.equal(result.found, true)
  assert.ok(result.error instanceof Error)
  assert.equal(result.raw, '{corrupted')
})

test('isDataDoc：只把 data 下的业务 JSON 收进库', async t => {
  const dir = tempDir()
  t.after(() => { closeStore(); rmSync(dir, { recursive: true, force: true }) })
  openStore({ dataDir: dir, mode: 'sqlite' })
  assert.equal(isDataDoc(path.join(dir, 'state.json')), true)
  assert.equal(isDataDoc(path.join(dir, 'media', 'gallery.json')), true)
  assert.equal(isDataDoc(path.join(dir, 'media', 'other.json')), false, '媒体产物目录里的 json 不迁移')
  assert.equal(isDataDoc(path.join(dir, 'logs.jsonl')), false)
  assert.equal(isDataDoc(path.join(dir, 'state.json.pre-sqlite-2026')), false)
  assert.equal(isDataDoc(path.join(dir, '..', 'outside.json')), false)
})

test('JSON 模式：不建库、按文件原子写；已有库时给告警', async t => {
  const dir = tempDir()
  t.after(() => { closeStore(); rmSync(dir, { recursive: true, force: true }) })
  const warnings = []
  const info = openStore({ dataDir: dir, mode: 'json', onWarn: message => warnings.push(message) })
  assert.equal(info.mode, 'json')
  assert.equal(existsSync(path.join(dir, 'qwenwork.db')), false)
  writeJsonAtomic(path.join(dir, 'state.json'), { json: true })
  assert.deepEqual(JSON.parse(readFileSync(path.join(dir, 'state.json'), 'utf8')), { json: true })
  assert.equal(backupStore(path.join(dir, 'x.db')), false)
  assert.equal(warnings.length, 0)

  writeFileSync(path.join(dir, 'qwenwork.db'), '')
  openStore({ dataDir: dir, mode: 'json', onWarn: message => warnings.push(message) })
  assert.equal(warnings.length, 1, '已有数据库却用 JSON 模式必须告警')
})

test('SQLite 日志归档：写入/按天与范围查询/计数/清理；JSON 模式为空', async t => {
  const dir = tempDir()
  t.after(() => { closeStore(); rmSync(dir, { recursive: true, force: true }) })
  openStore({ dataDir: dir, mode: 'sqlite' })
  const day1 = Date.UTC(2026, 11, 16, 4, 0, 0)
  const day2 = day1 + 86400_000
  const inserted = appendLogs([
    { ts: day1, type: 'chat', model: 'flash', key: 'k1', account: 'a@x', tokens: 5 },
    { ts: day1 + 1000, type: 'chat_error', model: 'pro', key: 'k2', account: 'b@x' },
    { ts: day2, type: 'media', model: 'open-image-2', key: 'k1', account: 'a@x' },
    { ts: day2, type: 'bad' },
    { type: 'no-ts' },
  ])
  assert.equal(inserted, 4, '没有 ts 的条目应跳过')
  assert.equal(countLogs(), 4)
  assert.equal(storeInfo().logRows, 4)
  const all = queryLogs({ limit: 10 })
  assert.equal(all.length, 4)
  assert.equal(all[0].entry.type, 'bad', '新写入在前')
  const dayKey = all.find(row => row.ts === day1).day
  assert.equal(queryLogs({ day: dayKey }).length, 2)
  assert.equal(queryLogs({ day: dayKey, limit: 1 }).length, 1)
  assert.equal(queryLogs({ since: day2, until: day2 + 1 }).length, 2)
  assert.equal(pruneLogs(day2), 2, '清理早于 day2 的两条')
  assert.equal(countLogs(), 2)
  closeStore()
  openStore({ dataDir: dir, mode: 'json' })
  assert.equal(appendLogs([{ ts: Date.now(), type: 'x' }]), 0)
  assert.deepEqual(queryLogs(), [])
  assert.equal(countLogs(), 0)
  assert.equal(pruneLogs(Date.now()), 0)
})
