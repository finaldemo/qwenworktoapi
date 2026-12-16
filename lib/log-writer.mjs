// 异步日志写入器：热路径只入队，按 100ms / 4MB 批量 append，避免每个事件一次 appendFileSync
// 阻塞事件循环。退出时 close() 保证把队列刷完；fatal 路径用 flushSync() 兜底。
import { appendFileSync, existsSync, promises as fsp, statSync } from 'node:fs'

export function createLogWriter({
  file,
  maxBytes = 10 * 1024 * 1024,
  keep = 5,
  rotate = null,
  onBatch = null,
  flushMs = 100,
  maxQueueBytes = 4 * 1024 * 1024,
  onDrop = null,
  onError = null,
} = {}) {
  let queue = []
  let queuedBytes = 0
  let timer = null
  let flushing = null
  let closed = false

  const schedule = () => {
    if (timer || flushing || closed) return
    timer = setTimeout(() => { timer = null; void flush() }, flushMs)
    timer.unref?.()
  }

  function write(entry) {
    if (closed) { onDrop?.(1); return false }
    let line
    try { line = JSON.stringify(entry) + '\n' } catch (error) { onError?.(error); return false }
    const bytes = Buffer.byteLength(line)
    if (bytes > maxQueueBytes) { onDrop?.(1); return false }
    // 队列满时丢最旧的，宁可少几条历史日志也不让内存无限涨
    while (queuedBytes + bytes > maxQueueBytes && queue.length) {
      queuedBytes -= queue.shift().bytes
      onDrop?.(1)
    }
    queue.push({ line, bytes, entry })
    queuedBytes += bytes
    if (queuedBytes >= maxQueueBytes / 2) void flush()
    else schedule()
    return true
  }

  async function flush() {
    if (flushing) return flushing
    if (!queue.length) return
    const batch = queue
    queue = []
    queuedBytes = 0
    const payload = batch.map(item => item.line).join('')
    flushing = (async () => {
      try {
        try {
          await fsp.appendFile(file, payload, { mode: 0o600 })
          if (rotate) {
            const size = existsSync(file) ? statSync(file).size : 0
            if (size >= maxBytes) rotate(file, { maxBytes, keep })
          }
        } catch (error) {
          onError?.(error)
          onDrop?.(batch.length)
        }
        if (onBatch) {
          try { await onBatch(batch.map(item => item.entry)) } catch (error) { onError?.(error) }
        }
      } finally {
        flushing = null
        if (queue.length) schedule()
      }
    })()
    return flushing
  }

  async function close() {
    closed = true
    if (timer) { clearTimeout(timer); timer = null }
    if (flushing) await flushing
    await flush()
  }

  /** 致命退出路径：同步把队列写完，尽量不丢最后几条日志 */
  function flushSync() {
    if (timer) { clearTimeout(timer); timer = null }
    if (!queue.length) return
    const batch = queue
    const payload = batch.map(item => item.line).join('')
    queue = []
    queuedBytes = 0
    try {
      appendFileSync(file, payload, { mode: 0o600 })
      if (rotate) {
        const size = existsSync(file) ? statSync(file).size : 0
        if (size >= maxBytes) rotate(file, { maxBytes, keep })
      }
    } catch (error) {
      onError?.(error)
    }
    if (onBatch) {
      try { onBatch(batch.map(item => item.entry)) } catch (error) { onError?.(error) }
    }
  }

  return { write, flush, close, flushSync }
}
