import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, existsSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { MediaGallery } from '../lib/media-gallery.mjs'

function tempDir() {
  return mkdtempSync(path.join(tmpdir(), 'qw-gallery-'))
}

function fakeFetch(bytes = 4, { status = 200, type = 'image/png', throwIt = false } = {}) {
  const calls = []
  const impl = async (url) => {
    calls.push(url)
    if (throwIt) throw new Error('network down')
    return {
      ok: status >= 200 && status < 300,
      status,
      headers: { get: name => (name === 'content-type' ? type : name === 'content-length' ? String(bytes) : null) },
      arrayBuffer: async () => new Uint8Array(bytes),
    }
  }
  impl.calls = calls
  return impl
}

test('record：写入索引并按 content-type 落盘（新→旧排序）', async () => {
  const dir = tempDir()
  const gallery = new MediaGallery(dir, { fetchImpl: fakeFetch(8), now: () => 1000 })
  const [item] = await gallery.record({
    taskId: 'task-1', type: 'image', model: 'wanx', prompt: '一只猫',
    artifacts: [{ url: 'https://cdn.example.com/a.png' }], account: 'a@b.c',
  })
  assert.ok(item.id)
  assert.equal(item.file.endsWith('.png'), true)
  assert.equal(item.bytes, 8)
  assert.equal(gallery.list().length, 1)
  assert.equal(gallery.list()[0].taskId, 'task-1')

  const second = await gallery.record({ type: 'audio', artifacts: [{ url: 'https://cdn.example.com/a.mp3' }] })
  // 扩展名跟随响应 content-type；这里假 fetch 固定返回 image/png，只断言确实落了盘
  assert.ok(second[0].file.startsWith(second[0].id))
  assert.equal(gallery.list()[0].type, 'audio', '最新的在最前')
  assert.equal(gallery.list({ type: 'image' }).length, 1)

  // 重新打开能读到索引（持久化）
  const reopened = new MediaGallery(dir, { fetchImpl: fakeFetch(1) })
  assert.equal(reopened.list().length, 2)
  rmSync(dir, { recursive: true, force: true })
})

test('record：同一 taskId 重复记录不会重复入画廊（轮询/异步补录幂等）', async () => {
  const dir = tempDir()
  const gallery = new MediaGallery(dir, { fetchImpl: fakeFetch(1), saveFiles: false })
  const artifacts = [{ url: 'https://cdn.example.com/same.png' }]
  const first = await gallery.record({ taskId: 'task-same', type: 'image', prompt: 'p', artifacts })
  assert.equal(first.length, 1)
  const again = await gallery.record({ taskId: 'task-same', type: 'image', prompt: 'p', artifacts })
  assert.deepEqual(again, [])
  assert.equal(gallery.list().length, 1)
  // 不同 taskId 的相同 URL 仍各自记录
  await gallery.record({ taskId: 'task-other', type: 'image', artifacts })
  assert.equal(gallery.list().length, 2)
  rmSync(dir, { recursive: true, force: true })
})

test('record：下载失败/超限时不落盘，但索引和原始 URL 保留', async () => {
  const dir = tempDir()
  const gallery = new MediaGallery(dir, { maxBytes: 4, fetchImpl: fakeFetch(400) })
  const [item] = await gallery.record({ type: 'image', artifacts: [{ url: 'https://cdn.example.com/big.png' }] })
  assert.equal(item.file, '')
  assert.equal(item.url, 'https://cdn.example.com/big.png')
  assert.equal(gallery.list().length, 1)

  const broken = new MediaGallery(tempDir(), { fetchImpl: fakeFetch(4, { throwIt: true }) })
  const [failed] = await broken.record({ type: 'video', artifacts: [{ url: 'https://cdn.example.com/x.mp4' }] })
  assert.equal(failed.file, '')
  assert.equal(failed.bytes, 0)
  rmSync(dir, { recursive: true, force: true })
})

test('record：没有 artifact 时不产生记录；最多只取前 4 个', async () => {
  const dir = tempDir()
  const gallery = new MediaGallery(dir, { fetchImpl: fakeFetch(4), saveFiles: false })
  assert.deepEqual(await gallery.record({ artifacts: [] }), [])
  assert.deepEqual(await gallery.record({ artifacts: [{}, { url: '' }] }), [])
  const items = await gallery.record({ artifacts: Array.from({ length: 6 }, (_, i) => ({ url: `https://cdn.example.com/${i}.png` })) })
  assert.equal(items.length, 4)
  rmSync(dir, { recursive: true, force: true })
})

test('上限：超过 maxItems 时旧记录与旧文件被裁掉', async () => {
  const dir = tempDir()
  const gallery = new MediaGallery(dir, { maxItems: 2, fetchImpl: fakeFetch(4) })
  for (let i = 0; i < 4; i++) {
    await gallery.record({ type: 'image', artifacts: [{ url: `https://cdn.example.com/${i}.png` }] })
  }
  assert.equal(gallery.list().length, 2)
  assert.equal(gallery.list()[0].file.endsWith('.png'), true)
  rmSync(dir, { recursive: true, force: true })
})

test('remove：删除索引与本地文件；不存在的 id 返回 false', async () => {
  const dir = tempDir()
  const gallery = new MediaGallery(dir, { fetchImpl: fakeFetch(4) })
  const [item] = await gallery.record({ type: 'image', artifacts: [{ url: 'https://cdn.example.com/a.png' }] })
  const file = gallery.filePath(item)
  assert.equal(existsSync(file), true)
  assert.equal(gallery.remove(item.id), true)
  assert.equal(existsSync(file), false)
  assert.equal(gallery.remove(item.id), false)
  const raw = JSON.parse(readFileSync(path.join(dir, 'media-gallery.json'), 'utf8'))
  assert.equal(raw.items.length, 0)
  rmSync(dir, { recursive: true, force: true })
})

test('损坏的索引文件：忽略并当空画廊', async () => {
  const dir = tempDir()
  const fs = await import('node:fs')
  fs.writeFileSync(path.join(dir, 'media-gallery.json'), '{not json')
  const gallery = new MediaGallery(dir, { fetchImpl: fakeFetch(4) })
  assert.equal(gallery.list().length, 0)
  rmSync(dir, { recursive: true, force: true })
})
