// 日志与用量的小工具：可单测，不依赖服务器状态。
import { existsSync, statSync, renameSync, rmSync } from 'node:fs'

/**
 * 按大小轮转：file → file.1 → … → file.keep，超出 keep 的最老一份删除。
 * 只在调用时检查大小；服务器每 200 条日志调用一次，长跑不会把磁盘写满。
 */
export function rotateLogFile(file, { maxBytes = 10 * 1024 * 1024, keep = 5 } = {}) {
  if (!existsSync(file) || statSync(file).size < maxBytes) return false
  for (let i = keep; i >= 1; i--) {
    if (i === keep) {
      if (existsSync(`${file}.${i}`)) rmSync(`${file}.${i}`, { force: true })
      continue
    }
    const from = `${file}.${i}`
    if (existsSync(from)) renameSync(from, `${file}.${i + 1}`)
  }
  renameSync(file, `${file}.1`)
  return true
}

/** 从 SSE 帧里抠 usage（上游最后一帧带 prompt/completion/total tokens，可能含嵌套 details） */
export function usageFromText(text) {
  const input = String(text ?? '')
  let index = input.lastIndexOf('"usage"')
  while (index >= 0) {
    const start = input.indexOf('{', index)
    if (start < 0) return null
    if (!/^\s*:\s*$/.test(input.slice(index + 7, start))) {
      index = input.lastIndexOf('"usage"', index - 1)
      continue
    }
    // 括号配对，支持嵌套对象（completion_tokens_details 之类）
    let depth = 0
    let end = -1
    for (let i = start; i < input.length; i++) {
      const ch = input[i]
      if (ch === '{') depth++
      else if (ch === '}') { depth--; if (depth === 0) { end = i; break } }
    }
    if (end > start) {
      try {
        const value = JSON.parse(input.slice(start, end + 1))
        if (Number.isFinite(value.total_tokens) || Number.isFinite(value.prompt_tokens)) return value
      } catch {}
    }
    index = input.lastIndexOf('"usage"', index - 1)
  }
  return null
}
