// SSE 转发用的「按帧切分 + 模型改名」。
//
// 为什么单独抽出来：早期实现是每个网络 chunk 先 toString('utf8') 再 Buffer.from()，
// 一个中文字被 TCP 切成两半时就会变成 U+FFFD（乱码），而且 model 改名也会因为
// 帧不完整而漏改。帧边界一定是 ASCII 换行，所以按帧解码既安全又准确。
import { StringDecoder } from 'node:string_decoder'

export const SSE_FRAME_SEPARATOR = /\r?\n\r?\n/

/** 把上游模型名替换成对外模型名（只作用于完整帧，不会产生半个字符）。 */
export function renameModel(text, from, to) {
  if (!from || !to || from === to) return text
  return text
    .replaceAll(`"model":"${from}"`, `"model":"${to}"`)
    .replaceAll(`"model": "${from}"`, `"model": "${to}"`)
}

export function createSseForwarder({ maxEventBytes = 8 * 1024 * 1024 } = {}) {
  const decoder = new StringDecoder('utf8')
  let pending = ''
  const drain = (final = false) => {
    const frames = []
    while (true) {
      const match = SSE_FRAME_SEPARATOR.exec(pending)
      if (!match) break
      const end = match.index + match[0].length
      frames.push(pending.slice(0, end))
      pending = pending.slice(end)
    }
    if (final && pending) {
      frames.push(pending)
      pending = ''
    }
    if (pending.length > maxEventBytes) throw new Error('上游单个流事件超过限制')
    return frames
  }
  return {
    /** 喂一段字节，返回可立即转发的完整帧（可能为空数组） */
    push(chunk) {
      pending += decoder.write(Buffer.from(chunk))
      return drain(false)
    },
    /** 上游结束：冲出解码器余量与最后一帧 */
    flush() {
      pending += decoder.end()
      return drain(true)
    },
    get pending() {
      return pending
    },
  }
}