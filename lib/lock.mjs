// 单实例锁：同一 data 目录只允许一个网关进程。
// 两个进程共用 JSON 状态/会话/限流窗口时，后写的会覆盖先写的，属于静默数据损坏。
import { existsSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return error?.code === 'EPERM'
  }
}

/**
 * @param {string} dataDir
 * @param {{pid?:number, port?:number, host?:string}} [options]
 * @returns {{ ok: true, release: () => void } | { ok: false, holder: object|null, reason: string }}
 */
export function acquireLock(dataDir, { pid = process.pid, port = 0, host = os.hostname() } = {}) {
  const file = path.join(dataDir, '.lock')
  const payload = JSON.stringify({ pid, port, host, startedAt: Date.now() })
  const tryWrite = () => {
    try {
      writeFileSync(file, payload, { flag: 'wx', mode: 0o600 })
      return true
    } catch (error) {
      return error
    }
  }
  const first = tryWrite()
  if (first === true) return { ok: true, release: () => releaseLock(file, pid) }

  let holder = null
  try { holder = JSON.parse(readFileSync(file, 'utf8')) } catch {}
  const sameHost = !holder?.host || holder.host === host
  if (holder && sameHost && pidAlive(Number(holder.pid))) {
    return { ok: false, holder, reason: `data 目录已被进程 ${holder.pid}（端口 ${holder.port || '?'}）占用` }
  }
  // 残留锁（进程已退出 / 换了机器挂载同一目录）：清掉再抢一次
  try { unlinkSync(file) } catch {}
  const second = tryWrite()
  if (second === true) return { ok: true, release: () => releaseLock(file, pid) }
  return { ok: false, holder, reason: '无法写入 data/.lock（目录只读或权限不足）' }
}

function releaseLock(file, pid) {
  try {
    if (!existsSync(file)) return
    const holder = JSON.parse(readFileSync(file, 'utf8'))
    if (Number(holder?.pid) === pid) unlinkSync(file)
  } catch {}
}