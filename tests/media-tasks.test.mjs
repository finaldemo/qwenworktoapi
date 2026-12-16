import test from 'node:test'
import assert from 'node:assert/strict'
import { pruneMediaTaskMap } from '../lib/media-tasks.mjs'

test('媒体任务 TTL：删除过期与非法 createdAt，保留边界内任务', () => {
  const now = 1_000_000
  const map = new Map([
    ['old', { createdAt: now - 7001 }],
    ['edge', { createdAt: now - 7000 }],
    ['fresh', { createdAt: now - 10 }],
    ['bad', {}],
  ])
  assert.equal(pruneMediaTaskMap(map, { now, ttlMs: 7000 }), 2)
  assert.deepEqual([...map.keys()].sort(), ['edge', 'fresh'])
})

test('ttlMs<=0 表示不按时间清理', () => {
  const map = new Map([['old', { createdAt: 0 }]])
  assert.equal(pruneMediaTaskMap(map, { now: 1, ttlMs: 0 }), 0)
  assert.equal(map.size, 1)
  assert.equal(pruneMediaTaskMap(null, { ttlMs: 1 }), 0)
})