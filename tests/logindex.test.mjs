import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync, appendFileSync, rmSync, renameSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { LogIndex } from '../lib/logindex.mjs'
import { aggregateUsage } from '../lib/usage.mjs'

const NOW = new Date('2026-12-15T12:00:00+08:00').getTime()

function entry(over = {}) {
  return {
    ts: NOW - 3_600_000,
    type: 'chat',
    model: 'flash',
    key: 'k1',
    account: 'a@x',
    ms: 120,
    ttft: 40,
    tokens: 10,
    usage: { prompt_tokens: 7, completion_tokens: 3, total_tokens: 10 },
    ...over,
  }
}

function tempDir() {
  const dir = mkdtempSync(path.join(tmpdir(), 'qw-logindex-'))
  return dir
}

test('增量读取：分两次追加，第二次只读新增字节，结果与全量聚合一致', () => {
  const dir = tempDir()
  const file = path.join(dir, 'logs.jsonl')
  const lines = [
    entry({ ts: NOW - 60_000, tokens: 5, usage: { prompt_tokens: 2, completion_tokens: 3, total_tokens: 5 } }),
    entry({ ts: NOW - 30_000, type: 'chat_error', model: 'flash', ms: 0, ttft: 0 }),
  ]
  writeFileSync(file, lines.map(item => JSON.stringify(item)).join('\n') + '\n')
  const index = new LogIndex({ files: [file] })
  const rebuilt1 = index.refresh()
  assert.equal(rebuilt1, false)

  const more = [entry({ ts: NOW - 10_000, model: 'pro' })]
  appendFileSync(file, more.map(item => JSON.stringify(item)).join('\n') + '\n')
  index.refresh()

  const journal = [...lines, ...more]
  assert.deepEqual(index.usage({ now: NOW, days: 7 }), aggregateUsage(journal, { now: NOW, days: 7 }))
  rmSync(dir, { recursive: true, force: true })
})

test('半行不会丢：末尾没有换行的日志等下次补齐后再计入', () => {
  const dir = tempDir()
  const file = path.join(dir, 'logs.jsonl')
  const line = JSON.stringify(entry())
  writeFileSync(file, line.slice(0, 20))
  const index = new LogIndex({ files: [file] })
  index.refresh()
  assert.equal(index.usage({ now: NOW }).total, 0, '半行不该被解析')
  appendFileSync(file, line.slice(20) + '\n')
  index.refresh()
  assert.equal(index.usage({ now: NOW }).total, 1)
  rmSync(dir, { recursive: true, force: true })
})

test('中文字段跨读取边界也不会乱码（StringDecoder 保留半个字符）', () => {
  const dir = tempDir()
  const file = path.join(dir, 'logs.jsonl')
  const line = JSON.stringify(entry({ error: '模型限流，请稍后重试' }))
  const bytes = Buffer.from(line + '\n', 'utf8')
  const cut = bytes.indexOf(Buffer.from('流', 'utf8')) + 1
  writeFileSync(file, bytes.subarray(0, cut))
  const index = new LogIndex({ files: [file] })
  index.refresh()
  appendFileSync(file, bytes.subarray(cut))
  index.refresh()
  const [latest] = index.recentLogs(1)
  assert.equal(latest.error, '模型限流，请稍后重试')
  rmSync(dir, { recursive: true, force: true })
})

test('轮转：inode 变化会整体重建，旧数据不会重复计数', () => {
  const dir = tempDir()
  const file = path.join(dir, 'logs.jsonl')
  const rotated = file + '.1'
  writeFileSync(file, JSON.stringify(entry({ ts: NOW - 120_000 })) + '\n')
  const index = new LogIndex({ files: [rotated, file] })
  index.refresh()
  assert.equal(index.usage({ now: NOW }).total, 1)
  // 模拟真实轮转：旧文件改名成 .1，同名文件重新从 0 开始（inode 变了）
  renameSync(file, rotated)
  writeFileSync(file, JSON.stringify(entry({ ts: NOW - 60_000 })) + '\n')
  const rebuilt = index.refresh()
  assert.equal(rebuilt, true, 'inode 变化应触发重建')
  assert.equal(index.usage({ now: NOW }).total, 2, '轮转前后各一条，且不重复计数')
  rmSync(dir, { recursive: true, force: true })
})

test('stats：近 24h 按小时/模型/账号 + 今日汇总，且包含媒体请求', () => {
  const index = new LogIndex({ files: [] })
  index.ingest(entry({ ts: NOW - 30 * 60_000, model: 'flash', account: 'a@x' }))
  index.ingest(entry({ ts: NOW - 20 * 60_000, type: 'media', mediaType: 'image', model: 'img', account: 'a@x', tokens: 0, usage: undefined }))
  index.ingest(entry({ ts: NOW - 26 * 60 * 60_000, model: 'flash' })) // 昨天同一档，不进 24h
  const stats = index.stats({ now: NOW })
  assert.equal(stats.total, 2)
  assert.equal(stats.today, 2)
  assert.equal(stats.errors, 0)
  assert.equal(stats.hourly.length, 24)
  assert.equal(stats.byModel.find(item => item.model === 'flash').n, 1)
  assert.equal(stats.byAccount[0].n, 2)
  assert.equal(stats.successRate, 1)
})

test('recentLogs：新的在前，n 有上限，非用量类型也保留', () => {
  const index = new LogIndex({ files: [], maxRecent: 3 })
  index.ingest({ ts: 1, type: 'retry' })
  index.ingest({ ts: 2, type: 'chat' })
  index.ingest({ ts: 3, type: 'claim' })
  index.ingest({ ts: 4, type: 'refresh_error' })
  const rows = index.recentLogs(10)
  assert.equal(rows.length, 3, 'maxRecent 生效')
  assert.deepEqual(rows.map(row => row.ts), [4, 3, 2])
})