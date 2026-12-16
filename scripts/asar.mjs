// 读取官方客户端 app.asar：列目录 / 抽文件 / 搜字符串
// 用法：
//   node scripts/asar.mjs list  <asar> [前缀] [--limit N]
//   node scripts/asar.mjs cat   <asar> <内部路径> [--out 目标文件]
//   node scripts/asar.mjs grep  <asar> <内部路径> <正则> [--context N]
//   node scripts/asar.mjs tree  <asar> [前缀]
import { openSync, readSync, closeSync, writeFileSync, statSync } from 'node:fs'

function readIndex(asarPath) {
  const fd = openSync(asarPath, 'r')
  try {
    const head = Buffer.alloc(16)
    if (readSync(fd, head, 0, 16, 0) !== 16) throw new Error('文件太短')
    const jsonLen = head.readUInt32LE(12)
    const base = 8 + head.readUInt32LE(4)
    const json = Buffer.alloc(jsonLen)
    if (readSync(fd, json, 0, jsonLen, 16) !== jsonLen) throw new Error('头部 JSON 不完整')
    return { fd, base, index: JSON.parse(json.toString('utf8')) }
  } catch (error) { closeSync(fd); throw error }
}

function walk(node, prefix, out) {
  for (const [name, entry] of Object.entries(node.files ?? {})) {
    const path = prefix ? `${prefix}/${name}` : name
    if (entry.files) walk(entry, path, out)
    else out.push({ path, size: entry.size ?? 0, unpacked: !!entry.unpacked, offset: entry.offset })
  }
  return out
}

function readEntry(ctx, entry) {
  if (entry.unpacked) throw new Error('unpacked 文件请直接读 app.asar.unpacked')
  const buf = Buffer.alloc(entry.size)
  const pos = ctx.base + Number(entry.offset)
  if (readSync(ctx.fd, buf, 0, entry.size, pos) !== entry.size) throw new Error('读取不完整')
  return buf
}

const [cmd, asarPath, ...rest] = process.argv.slice(2)
const ctx = readIndex(asarPath)
const files = walk(ctx.index, '', [])
try {
  if (cmd === 'list') {
    const prefix = rest[0] && !rest[0].startsWith('--') ? rest[0] : ''
    const limitAt = rest.indexOf('--limit')
    const limit = limitAt >= 0 ? Number(rest[limitAt + 1]) : 200
    const hit = files.filter(f => f.path.startsWith(prefix)).sort((a, b) => b.size - a.size)
    console.log(`${hit.length} files (showing ${Math.min(limit, hit.length)})`)
    for (const f of hit.slice(0, limit)) console.log(`${String(f.size).padStart(11)}  ${f.path}${f.unpacked ? '  [unpacked]' : ''}`)
  } else if (cmd === 'cat') {
    const target = rest[0]
    const entry = files.find(f => f.path === target)
    if (!entry) { console.error('not found:', target); process.exit(2) }
    const buf = readEntry(ctx, entry)
    const out = rest.indexOf('--out')
    if (out >= 0) { writeFileSync(rest[out + 1], buf); console.log(`wrote ${rest[out + 1]} (${buf.length} bytes)`) }
    else console.log(buf.toString('utf8'))
  } else if (cmd === 'grep') {
    const target = rest[0], pattern = rest[1]
    const entry = files.find(f => f.path === target)
    if (!entry) { console.error('not found:', target); process.exit(2) }
    const text = readEntry(ctx, entry).toString('utf8')
    const re = new RegExp(pattern, 'g')
    const ctxAt = rest.indexOf('--context')
    const pad = ctxAt >= 0 ? Number(rest[ctxAt + 1]) : 80
    let m, n = 0
    while ((m = re.exec(text))) {
      const start = Math.max(0, m.index - pad), end = Math.min(text.length, m.index + m[0].length + pad)
      console.log(`#${++n} @${m.index}\n${text.slice(start, end).replace(/\n/g, '\\n')}\n`)
      if (n >= 50) { console.log('...truncated'); break }
    }
    console.log(`${n} matches in ${entry.size} bytes`)
  } else if (cmd === 'tree') {
    const prefix = rest[0] ?? ''
    const dirs = new Map()
    for (const f of files) {
      if (!f.path.startsWith(prefix)) continue
      const parts = f.path.split('/')
      for (let i = 1; i < parts.length; i++) {
        const dir = parts.slice(0, i).join('/')
        dirs.set(dir, (dirs.get(dir) ?? 0) + 1)
      }
    }
    for (const [dir, count] of [...dirs].sort()) console.log(`${String(count).padStart(5)}  ${dir}/`)
  } else {
    console.error('用法: list|cat|grep|tree')
    process.exit(1)
  }
} finally {
  closeSync(ctx.fd)
}