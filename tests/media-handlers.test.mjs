// 媒体编排（lib/media-handlers.mjs）的假上游测试：验证「提交与轮询分开」的重试语义，
// 以及 Idempotency-Key 复用（串行/并发/冲突）、视频任务查询与 401 续期重试。
import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { createMediaHandlers } from '../lib/media-handlers.mjs'
import { createInflight } from '../lib/inflight.mjs'
import { MediaGallery } from '../lib/media-gallery.mjs'
import { json, fail, readBody, readRawBody } from '../lib/http.mjs'
import { parseMultipart, fileToDataUrl } from '../lib/multipart.mjs'
import { ProviderError, redact } from '../lib/errors.mjs'
import {
  resolveMediaModel, resolveVideoModel, resolveImageEditEndpoint,
  buildImageParameters, buildMusicParameters, buildVideoParameters,
  listSupportedMediaModels, listMediaModels, mediaChannelFor, isMediaSupported,
  toImageResponse, toVideoObject,
} from '../lib/media.mjs'

const KEY = { id: 'k1', name: 'test' }

function reqOf(body, headers = {}) {
  const buf = Buffer.from(typeof body === 'string' ? body : JSON.stringify(body))
  return { headers, async *[Symbol.asyncIterator]() { yield buf } }
}

function fakeRes() {
  const res = new EventEmitter()
  res.statusCode = 200
  res.headersSent = false
  res.headers = {}
  res.chunks = []
  res.writableEnded = false
  res.destroyed = false
  res.writeHead = (status, headers = {}) => {
    res.statusCode = status
    res.headersSent = true
    for (const [name, value] of Object.entries(headers)) res.headers[name.toLowerCase()] = value
  }
  res.setHeader = (name, value) => { res.headers[name.toLowerCase()] = value }
  res.write = chunk => { res.chunks.push(Buffer.from(chunk)); return true }
  res.end = chunk => {
    if (chunk) res.chunks.push(Buffer.from(chunk))
    res.writableEnded = true
    return res
  }
  res.text = () => Buffer.concat(res.chunks).toString('utf8')
  res.jsonBody = () => JSON.parse(res.text())
  return res
}

function account(id, extra = {}) {
  return {
    id, access: `tok-${id}`, uid: `uid-${id}`, email: `${id}@x`, machineId: `m-${id}`,
    status: 'ok', quota: { remaining: 100 }, lastRefresh: Date.now(), ...extra,
  }
}

function makeHarness(t, { accounts = [account('a1')], submit, fetchTask, waitTask } = {}) {
  const dir = mkdtempSync(path.join(tmpdir(), 'qw-media-'))
  t.after(() => { rmSync(dir, { recursive: true, force: true }) })
  const prevSave = process.env.QW_GALLERY_SAVE_FILES
  process.env.QW_GALLERY_SAVE_FILES = 'false'
  const calls = { submit: [], fetch: [], poll: [], refresh: [] }
  const logs = []
  const inflight = createInflight({ limit: 8 })
  const state = { accounts, keys: [KEY] }
  let seq = 0
  const submitImpl = submit || (async (endpoint) => {
    const id = `task-${++seq}`
    return { id, status: 'pending', channel: mediaChannelFor(endpoint.id), route: endpoint.submitPath }
  })
  const fetchImpl = fetchTask || (async taskId => ({
    id: taskId, status: 'succeeded', artifacts: [{ url: 'https://cdn.example/out.bin' }],
  }))
  const waitImpl = waitTask || (async submitted => ({
    ...submitted, status: 'succeeded', artifacts: [{ url: 'https://cdn.example/out.bin' }],
  }))
  const ctx = {
    ProviderError, redact,
    DATA: dir, path, MediaGallery,
    state,
    log: entry => logs.push(entry),
    counters: { incPersistError() {} },
    json, fail, readBody, readRawBody, parseMultipart, fileToDataUrl,
    runtimeInfo: () => ({ ok: true }),
    resolveMediaModel, resolveVideoModel, resolveImageEditEndpoint,
    buildImageParameters, buildMusicParameters, buildVideoParameters,
    listSupportedMediaModels, listMediaModels, mediaChannelFor, isMediaSupported,
    submitMediaTask: async (endpoint, parameters, acc, rt) => {
      calls.submit.push({ endpoint: endpoint.id, parameters, acc: acc.id })
      return submitImpl(endpoint, parameters, acc, rt)
    },
    fetchMediaTask: async (taskId, acc, rt, opts) => {
      calls.fetch.push({ taskId, acc: acc.id, opts })
      return fetchImpl(taskId, acc, rt, opts)
    },
    waitForMediaTask: async (submitted, acc, rt, opts) => {
      calls.poll.push({ id: submitted.id, acc: acc.id, opts })
      return waitImpl(submitted, acc, rt, opts)
    },
    pickAccount: (exclude = new Set()) => accounts.find(a => a.access && !exclude.has(a.id)) || null,
    acquireAccount: async ({ exclude = new Set() } = {}) => accounts.find(a => a.access && !exclude.has(a.id) && !inflight.busy(a.id)) || null,
    inflight,
    refreshAccount: async (acc, opts) => { calls.refresh.push({ id: acc.id, opts }) },
    MAX_RETRIES: 2,
    sleep: async () => {},
    toImageResponse, toVideoObject,
  }
  let handlers
  try {
    handlers = createMediaHandlers(ctx)
  } finally {
    if (prevSave === undefined) delete process.env.QW_GALLERY_SAVE_FILES
    else process.env.QW_GALLERY_SAVE_FILES = prevSave
  }
  return { handlers, calls, logs, state, dir }
}

const tick = () => new Promise(resolve => setTimeout(resolve, 10))

test('生图：提交一次 + 轮询到成功，响应含产物地址并收录画廊', async t => {
  const { handlers, calls, logs } = makeHarness(t)
  const res = fakeRes()
  await handlers.handleImageGeneration(reqOf({ model: 'open-image-2', prompt: 'cat' }), res, KEY)
  assert.equal(res.statusCode, 200)
  const body = res.jsonBody()
  assert.equal(body.data[0].url, 'https://cdn.example/out.bin')
  assert.equal(body.task_id, 'task-1')
  assert.equal(calls.submit.length, 1)
  assert.equal(calls.poll.length, 1)
  assert.ok(logs.some(entry => entry.type === 'media' && entry.status === 'succeeded'))
  await tick()
  assert.equal(handlers.mediaGallery.items.length, 1)
})

test('轮询失败不会重新提交任务：带回 task_id 让调用方稍后再查', async t => {
  const { handlers, calls } = makeHarness(t, {
    waitTask: async () => { throw new ProviderError('poll boom', 502, 'upstream_error') },
  })
  const res = fakeRes()
  await handlers.handleImageGeneration(reqOf({ model: 'open-image-2', prompt: 'cat' }), res, KEY)
  assert.equal(res.statusCode, 502)
  assert.equal(res.jsonBody().task_id, 'task-1')
  assert.equal(calls.submit.length, 1, '轮询失败绝不能触发第二次提交（会重复扣积分）')
  assert.equal(calls.poll.length, 1)
})

test('Idempotency-Key：重复请求复用同一任务，不同模型报 400 冲突', async t => {
  const { handlers, calls } = makeHarness(t)
  const body = { model: 'open-image-2', prompt: 'cat', async: true }
  const first = fakeRes()
  await handlers.handleImageGeneration(reqOf(body, { 'idempotency-key': 'idem-1' }), first, KEY)
  assert.equal(first.statusCode, 200)
  assert.equal(first.jsonBody().task_id, 'task-1')

  const second = fakeRes()
  await handlers.handleImageGeneration(reqOf(body, { 'idempotency-key': 'idem-1' }), second, KEY)
  assert.equal(second.statusCode, 200)
  assert.equal(second.jsonBody().task_id, 'task-1')
  assert.equal(second.jsonBody().status, 'succeeded', '复用时返回当前真实状态')
  assert.equal(calls.submit.length, 1, '同 key 不应再次提交')
  assert.equal(calls.fetch.length, 1)

  const conflict = fakeRes()
  await handlers.handleImageGeneration(reqOf({ model: 'banana-image-2', prompt: 'dog', async: true }, { 'idempotency-key': 'idem-1' }), conflict, KEY)
  assert.equal(conflict.statusCode, 400)
  assert.equal(conflict.jsonBody().error.code, 'idempotency_conflict')
  assert.equal(calls.submit.length, 1)
})

test('Idempotency-Key 并发：两个同时在飞的同 key 请求只提交一次', async t => {
  let release
  const gate = new Promise(resolve => { release = resolve })
  const { handlers, calls } = makeHarness(t, {
    submit: async endpoint => {
      await gate
      return { id: 'task-c', status: 'pending', channel: 'legacy', route: endpoint.submitPath }
    },
  })
  const body = { model: 'open-image-2', prompt: 'cat', async: true }
  const resA = fakeRes()
  const resB = fakeRes()
  const pendingA = handlers.handleImageGeneration(reqOf(body, { 'idempotency-key': 'same-key' }), resA, KEY)
  const pendingB = handlers.handleImageGeneration(reqOf(body, { 'idempotency-key': 'same-key' }), resB, KEY)
  await tick()
  release()
  await Promise.all([pendingA, pendingB])
  assert.equal(resA.statusCode, 200)
  assert.equal(resB.statusCode, 200)
  assert.equal(resA.jsonBody().task_id, 'task-c')
  assert.equal(resB.jsonBody().task_id, 'task-c')
  assert.equal(calls.submit.length, 1)
})

test('图片编辑（JSON 路径）与音乐：同样走提交/轮询分离', async t => {
  const { handlers, calls } = makeHarness(t)
  const edit = fakeRes()
  await handlers.handleImageEdit(reqOf({
    model: 'open-image-2', prompt: 'edit cat', images: ['https://x/a.png'],
  }), edit, KEY)
  assert.equal(edit.statusCode, 200)
  assert.equal(edit.jsonBody().data[0].url, 'https://cdn.example/out.bin')

  const music = fakeRes()
  await handlers.handleMusic(reqOf({ model: 'minimax-music-2.5', prompt: 'song' }), music, KEY)
  assert.equal(music.statusCode, 200)
  assert.equal(music.jsonBody().object, 'audio.generation')
  assert.equal(calls.submit.length, 2)
  assert.equal(calls.poll.length, 2)
})

test('客户端断开：媒体轮询收到 abort 信号并停止，不重新提交任务', async t => {
  let aborted = false
  const signals = []
  const { handlers, calls, logs } = makeHarness(t, {
    waitTask: (submitted, acc, rt, opts) => new Promise((resolve, reject) => {
      signals.push(opts.signal)
      opts.signal?.addEventListener('abort', () => {
        aborted = true
        reject(opts.signal.reason || new Error('aborted'))
      }, { once: true })
    }),
  })
  const res = fakeRes()
  const pending = handlers.handleImageGeneration(reqOf({ model: 'open-image-2', prompt: 'cat' }), res, KEY)
  await tick()
  assert.ok(signals[0], '等待任务时必须带上客户端断开信号')
  res.emit('close')
  await pending
  assert.equal(aborted, true)
  assert.equal(calls.submit.length, 1, '客户端断开不能触发重新提交')
  assert.ok(logs.some(entry => entry.type === 'media_error' && entry.clientClosed === true))
  assert.equal(res.writableEnded, false, '客户端已断开时不应再写响应体')
})

test('图片编辑 JSON 请求体：超过旧 2MB 上限但小于 32MB 仍可处理', async t => {
  const { handlers, calls } = makeHarness(t)
  const res = fakeRes()
  await handlers.handleImageEdit(reqOf({
    model: 'open-image-2', prompt: 'edit big', images: ['https://x/a.png'], padding: 'a'.repeat(2.5 * 1024 * 1024),
  }), res, KEY)
  assert.equal(res.statusCode, 200)
  assert.equal(calls.submit.length, 1)
})

test('视频：创建记录任务，查询返回 OpenAI video 对象；401 续期后重试一次', async t => {
  let fetchCalls = 0
  const { handlers, calls } = makeHarness(t, {
    fetchTask: async taskId => {
      fetchCalls++
      if (fetchCalls === 1) throw new ProviderError('expired', 401, 'authentication_error')
      return { id: taskId, status: 'succeeded', artifacts: [{ url: 'https://cdn.example/v.mp4' }] }
    },
    waitTask: async () => { throw new Error('视频创建不应在这里轮询') },
  })
  const created = fakeRes()
  await handlers.handleVideoCreate(reqOf({ model: 'seedance-2.0', prompt: 'run' }), created, KEY)
  assert.equal(created.statusCode, 200)
  const video = created.jsonBody()
  assert.equal(video.object, 'video')
  assert.equal(video.status, 'queued')
  assert.equal(calls.submit.length, 1)

  const queried = fakeRes()
  await handlers.handleVideoTask(reqOf({}), queried, KEY, video.id, {})
  assert.equal(queried.statusCode, 200)
  assert.equal(queried.jsonBody().status, 'completed')
  assert.equal(calls.refresh.length, 1)
  assert.equal(fetchCalls, 2)
})
