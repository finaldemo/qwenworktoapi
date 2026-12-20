import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { createRuntimeResolver, runtimeCandidates } from '../lib/runtime.mjs'

test('createRuntimeResolver：TTL 内复用、到期重查、缓存文件消失立即重查', () => {
  let clock = 1000
  const calls = []
  let version = '2.7.1-26121701'
  let wasmPath = 'C:/QwenWorkCN/2.7.1-26121701/resources/qoder-auth-wasm/qoder_auth_wasm_bg.wasm'
  const existing = new Set([wasmPath])
  const runtimeInfo = createRuntimeResolver({
    ttlMs: 60_000,
    now: () => clock,
    exists: file => existing.has(file),
    resolve: () => { calls.push(version); return { ok: true, wasmPath, version } },
  })

  const first = runtimeInfo()
  assert.equal(first.version, '2.7.1-26121701')
  assert.equal(runtimeInfo().version, '2.7.1-26121701')
  assert.equal(calls.length, 1, 'TTL 内应复用缓存')

  clock += 60_000
  version = '2.8.0-26121801'
  wasmPath = 'C:/QwenWorkCN/2.8.0-26121801/resources/qoder-auth-wasm/qoder_auth_wasm_bg.wasm'
  existing.add(wasmPath)
  assert.equal(runtimeInfo().version, '2.8.0-26121801', 'TTL 到期应重新发现新客户端')
  assert.equal(calls.length, 2)

  // 客户端升级把旧目录删掉：即使没到 TTL，也必须立刻重新发现（线上 ENOENT 的根因）
  clock += 1000
  version = '2.9.0-26121901'
  existing.delete(wasmPath)
  wasmPath = 'C:/QwenWorkCN/2.9.0-26121901/resources/qoder-auth-wasm/qoder_auth_wasm_bg.wasm'
  existing.add(wasmPath)
  assert.equal(runtimeInfo().version, '2.9.0-26121901', '缓存路径消失应立即重查')
  assert.equal(calls.length, 3)

  assert.equal(runtimeInfo({ refresh: true }).version, '2.9.0-26121901')
  assert.equal(calls.length, 4, 'refresh 强制重查')
})

test('createRuntimeResolver：解析失败不永久缓存，下一次调用会重试', () => {
  let fail = true
  let calls = 0
  const runtimeInfo = createRuntimeResolver({
    ttlMs: 60_000,
    resolve: () => {
      calls++
      if (fail) throw new Error('未找到签名组件')
      return { ok: true, wasmPath: 'x.wasm', version: '2.8.0' }
    },
  })
  const error = runtimeInfo()
  assert.equal(error.ok, false)
  assert.match(error.error, /未找到签名组件/)
  assert.equal(runtimeInfo().ok, false)
  assert.equal(calls, 2, '失败结果不应命中缓存')
  fail = false
  assert.equal(runtimeInfo().version, '2.8.0')
})

test('runtimeCandidates：多版本目录按版本号从高到低', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'qw-runtime-'))
  try {
    for (const version of ['2.7.1-26121701', '2.8.0-26121801']) {
      mkdirSync(path.join(root, 'QwenWorkCN', version, 'resources'), { recursive: true })
    }
    const candidates = runtimeCandidates({
      platform: 'win32',
      home: root,
      env: { LOCALAPPDATA: root, ProgramFiles: root },
    })
    const wanted = version => path.join(root, 'QwenWorkCN', version, 'resources', 'qoder-auth-wasm', 'qoder_auth_wasm_bg.wasm')
    const newer = candidates.indexOf(wanted('2.8.0-26121801'))
    const older = candidates.indexOf(wanted('2.7.1-26121701'))
    assert.ok(newer >= 0 && older >= 0, '应包含两个版本的 wasm 候选')
    assert.ok(newer < older, '高版本候选应排在前面')
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
})