// 优雅退出：仅 POSIX 可测（Windows 不支持向子进程投递可捕获的 SIGTERM，PM2 也是强杀）。
import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import net from 'node:net'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer()
    server.on('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address()
      server.close(() => resolve(port))
    })
  })
}

test('SIGTERM：等在途请求收尾、刷盘、释放锁，退出码 0', { skip: process.platform === 'win32' }, async t => {
  const dataDir = mkdtempSync(path.join(tmpdir(), 'qw-life-'))
  writeFileSync(path.join(dataDir, 'state.json'), JSON.stringify({ keys: [], accounts: [], settings: {} }))
  const port = await freePort()
  const base = `http://127.0.0.1:${port}`
  const child = spawn(process.execPath, ['server.mjs'], {
    cwd: ROOT,
    env: {
      ...process.env, QW_DATA_DIR: dataDir, PORT: String(port), HOST: '127.0.0.1',
      QWENWORK_WASM_PATH: path.join(dataDir, 'missing.wasm'),
      QW_CHATMODES_SYNC_MS: '0', REFRESH_MS: '0', PANEL_PASSWORD: 'life-pass-123',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  const output = []
  child.stdout.on('data', chunk => output.push(String(chunk)))
  child.stderr.on('data', chunk => output.push(String(chunk)))
  t.after(() => { try { child.kill('SIGKILL') } catch {} rmSync(dataDir, { recursive: true, force: true }) })

  const deadline = Date.now() + 15_000
  let ready = false
  while (Date.now() < deadline && !ready) {
    try { ready = (await fetch(base + '/health')).ok } catch { await new Promise(resolve => setTimeout(resolve, 100)) }
  }
  assert.ok(ready, '服务应能启动：' + output.join(''))

  child.kill('SIGTERM')
  const code = await new Promise(resolve => child.on('exit', resolve))
  assert.equal(code, 0, '优雅退出应返回 0：' + output.join(''))
  assert.match(output.join(''), /正在退出/)
  assert.equal(existsSync(path.join(dataDir, '.lock')), false, '退出后必须释放实例锁')
  assert.ok(existsSync(path.join(dataDir, 'qwenwork.db')), '默认持久层应落成 SQLite 单文件')
  assert.ok(
    readdirSync(dataDir).some(name => name.startsWith('state.json.pre-sqlite-')),
    '旧的 state.json 应迁移并留档',
  )

  const logFile = path.join(dataDir, 'logs.jsonl')
  assert.ok(existsSync(logFile), '日志文件应已落盘')
  const lines = readFileSync(logFile, 'utf8').trim().split('\n').map(line => JSON.parse(line))
  assert.ok(lines.some(item => item.type === 'shutdown'), '应记录 shutdown 日志')
})