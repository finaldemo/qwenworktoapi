// 极简 multipart/form-data 解析（不依赖外部库），供 /v1/images/edits 用。
export function parseMultipart(buffer, contentType) {
  const match = /boundary=(?:"([^"]+)"|([^;]+))/i.exec(String(contentType || ''))
  if (!match) return null
  const boundary = `--${(match[1] || match[2]).trim()}`
  const buf = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer)
  const positions = []
  let index = buf.indexOf(boundary)
  while (index >= 0) {
    positions.push(index)
    index = buf.indexOf(boundary, index + boundary.length)
  }
  const fields = {}
  const files = {}
  for (let i = 0; i < positions.length - 1; i++) {
    let start = positions[i] + boundary.length
    if (buf[start] === 13 && buf[start + 1] === 10) start += 2
    else if (buf[start] === 10) start += 1
    let end = positions[i + 1]
    if (buf[end - 2] === 13 && buf[end - 1] === 10) end -= 2
    else if (buf[end - 1] === 10) end -= 1
    const part = buf.subarray(start, end)
    const headerEnd = part.indexOf('\r\n\r\n')
    if (headerEnd < 0) continue
    const headerText = part.subarray(0, headerEnd).toString('utf8')
    const data = part.subarray(headerEnd + 4)
    const nameMatch = /name="([^"]*)"/i.exec(headerText)
    if (!nameMatch) continue
    const name = nameMatch[1]
    const fileMatch = /filename="([^"]*)"/i.exec(headerText)
    if (fileMatch) {
      const typeMatch = /content-type:\s*([^\r\n]+)/i.exec(headerText)
      const file = { filename: fileMatch[1], contentType: (typeMatch?.[1] || 'application/octet-stream').trim(), data }
      ;(files[name] ??= []).push(file)
    } else {
      fields[name] = data.toString('utf8')
    }
  }
  return { fields, files }
}

/** 文件字段 → data URL（上游接受 URL 或 data URL） */
export function fileToDataUrl(file) {
  return `data:${file.contentType};base64,${file.data.toString('base64')}`
}