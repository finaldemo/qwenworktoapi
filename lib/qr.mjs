// 二维码（QR Code）编码器：纯 JS、零依赖，用来把 TOTP 的 otpauth:// 链接渲染成可扫码的 SVG。
// 支持字节模式、版本 1–40 自动选择、纠错等级 L/M/Q/H（默认 M）与自动掩码；
// 算法遵循 ISO/IEC 18004，结构参考 Nayuki 的 QR Code generator（MIT）。

const EC_INDEX = { L: 0, M: 1, Q: 2, H: 3 }
const EC_FORMAT_BITS = { L: 1, M: 0, Q: 3, H: 2 }

// 每块纠错码字数（行 = L/M/Q/H，列 = 版本 0..40，0 为占位）
const ECC_CODEWORDS_PER_BLOCK = [
  [-1, 7, 10, 15, 20, 26, 18, 20, 24, 30, 18, 20, 24, 26, 30, 22, 24, 28, 30, 28, 28, 28, 28, 30, 30, 26, 28, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30],
  [-1, 10, 16, 26, 18, 24, 16, 18, 22, 22, 26, 30, 22, 22, 24, 24, 28, 28, 26, 26, 26, 26, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28],
  [-1, 13, 22, 18, 26, 18, 24, 18, 22, 20, 24, 28, 26, 24, 20, 30, 24, 28, 28, 26, 30, 28, 30, 30, 30, 30, 28, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30],
  [-1, 17, 28, 22, 16, 22, 28, 26, 26, 24, 28, 24, 28, 22, 24, 24, 30, 28, 28, 26, 28, 30, 24, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30],
]

// 纠错块数（同上）
const NUM_ERROR_CORRECTION_BLOCKS = [
  [-1, 1, 1, 1, 1, 1, 2, 2, 2, 2, 4, 4, 4, 4, 4, 6, 6, 6, 6, 7, 8, 8, 9, 9, 10, 12, 12, 12, 13, 14, 15, 16, 17, 18, 19, 19, 20, 21, 22, 24, 25],
  [-1, 1, 1, 1, 2, 2, 4, 4, 4, 5, 5, 5, 8, 9, 9, 10, 10, 11, 13, 14, 16, 17, 17, 18, 20, 21, 23, 25, 26, 28, 29, 31, 33, 35, 37, 38, 40, 43, 45, 47, 49],
  [-1, 1, 1, 2, 2, 4, 4, 6, 6, 8, 8, 8, 10, 12, 16, 12, 17, 16, 18, 21, 20, 23, 23, 25, 27, 29, 34, 34, 35, 38, 40, 43, 45, 48, 51, 53, 56, 59, 62, 65, 68],
  [-1, 1, 1, 2, 4, 4, 4, 5, 6, 8, 8, 11, 11, 16, 16, 18, 16, 19, 21, 25, 25, 25, 34, 30, 32, 35, 37, 40, 42, 45, 48, 51, 54, 57, 60, 63, 66, 70, 74, 77, 81],
]

const MAX_VERSION = 40
const MODE_BYTE = 0b0100

const getBit = (value, index) => ((value >>> index) & 1) !== 0

/** 某个版本能容纳的原始数据模块数（位） */
function numRawDataModules(version) {
  let result = (16 * version + 128) * version + 64
  if (version >= 2) {
    const numAlign = Math.floor(version / 7) + 2
    result -= (25 * numAlign - 10) * numAlign - 55
    if (version >= 7) result -= 36
  }
  return result
}

function numDataCodewords(version, ecl) {
  return Math.floor(numRawDataModules(version) / 8)
    - ECC_CODEWORDS_PER_BLOCK[ecl][version] * NUM_ERROR_CORRECTION_BLOCKS[ecl][version]
}

/** 校正图形中心坐标 */
function alignmentPatternPositions(version) {
  if (version === 1) return []
  const numAlign = Math.floor(version / 7) + 2
  const step = version === 32 ? 26 : Math.ceil((version * 4 + 4) / (numAlign * 2 - 2)) * 2
  const result = [6]
  for (let pos = version * 4 + 10; result.length < numAlign; pos -= step) result.splice(1, 0, pos)
  return result
}

/** 字节模式字符计数指示符的位数：版本 1–9 为 8 位，10–26 为 16 位，27–40 同样 16 位 */
function charCountBits(version) {
  return version <= 9 ? 8 : 16
}

class BitBuffer {
  constructor() { this.bits = [] }
  get length() { return this.bits.length }
  append(value, count) {
    for (let i = count - 1; i >= 0; i--) this.bits.push((value >>> i) & 1)
  }
  toBytes() {
    const out = new Array(Math.ceil(this.bits.length / 8)).fill(0)
    for (let i = 0; i < this.bits.length; i++) out[i >>> 3] |= (this.bits[i] & 1) << (7 - (i & 7))
    return out
  }
}

function reedSolomonMultiply(x, y) {
  let z = 0
  for (let i = 7; i >= 0; i--) {
    z = (z << 1) ^ ((z >>> 7) * 0x11D)
    z ^= ((y >>> i) & 1) * x
  }
  return z & 0xFF
}

function reedSolomonComputeDivisor(degree) {
  const result = new Array(degree).fill(0)
  result[degree - 1] = 1
  let root = 1
  for (let i = 0; i < degree; i++) {
    for (let j = 0; j < result.length; j++) {
      result[j] = reedSolomonMultiply(result[j], root)
      if (j + 1 < result.length) result[j] ^= result[j + 1]
    }
    root = reedSolomonMultiply(root, 0x02)
  }
  return result
}

function reedSolomonComputeRemainder(data, divisor) {
  const result = new Array(divisor.length).fill(0)
  for (const byte of data) {
    const factor = byte ^ result.shift()
    result.push(0)
    for (let i = 0; i < divisor.length; i++) result[i] ^= reedSolomonMultiply(divisor[i], factor)
  }
  return result
}

/** 把数据码字分块、算纠错码并交错排列 */
function addEccAndInterleave(data, version, ecl) {
  const numBlocks = NUM_ERROR_CORRECTION_BLOCKS[ecl][version]
  const blockEccLen = ECC_CODEWORDS_PER_BLOCK[ecl][version]
  const rawCodewords = Math.floor(numRawDataModules(version) / 8)
  const numShortBlocks = numBlocks - (rawCodewords % numBlocks)
  const shortBlockLen = Math.floor(rawCodewords / numBlocks)

  const blocks = []
  const rsDiv = reedSolomonComputeDivisor(blockEccLen)
  for (let i = 0, k = 0; i < numBlocks; i++) {
    const dat = data.slice(k, k + shortBlockLen - blockEccLen + (i < numShortBlocks ? 0 : 1))
    k += dat.length
    const ecc = reedSolomonComputeRemainder(dat, rsDiv)
    if (i < numShortBlocks) dat.push(0)
    blocks.push(dat.concat(ecc))
  }
  const result = []
  for (let i = 0; i < blocks[0].length; i++) {
    for (let j = 0; j < blocks.length; j++) {
      // 短块没有第 shortBlockLen - blockEccLen 个数据字节，跳过那个占位
      if (i !== shortBlockLen - blockEccLen || j >= numShortBlocks) result.push(blocks[j][i])
    }
  }
  return result
}

/** 选择能装下内容的最小版本；内容过长时抛 RangeError */
function chooseVersion(byteLength, ecl) {
  for (let version = 1; version <= MAX_VERSION; version++) {
    const capacityBits = numDataCodewords(version, ecl) * 8
    const cci = charCountBits(version)
    if (byteLength >= (1 << cci)) continue
    if (4 + cci + byteLength * 8 <= capacityBits) return version
  }
  throw new RangeError('内容过长，超出二维码容量')
}

/**
 * 生成二维码矩阵。
 * @param {string} text 要编码的文本（按 UTF-8 字节模式）
 * @param {{ ecLevel?: 'L'|'M'|'Q'|'H' }} [options]
 * @returns {{ version: number, size: number, ecLevel: string, modules: boolean[][] }}
 */
export function encodeQr(text, { ecLevel = 'M' } = {}) {
  const level = String(ecLevel).toUpperCase()
  if (!(level in EC_INDEX)) throw new RangeError(`不支持的纠错等级：${ecLevel}`)
  const ecl = EC_INDEX[level]
  const bytes = Array.from(new TextEncoder().encode(String(text ?? '')))
  const version = chooseVersion(bytes.length, ecl)

  // 组装数据位流：模式指示符 + 字符计数 + 字节数据 + 终止符 + 补齐
  const bb = new BitBuffer()
  bb.append(MODE_BYTE, 4)
  bb.append(bytes.length, charCountBits(version))
  for (const byte of bytes) bb.append(byte, 8)
  const capacityBits = numDataCodewords(version, ecl) * 8
  bb.append(0, Math.min(4, capacityBits - bb.length))
  bb.append(0, (8 - (bb.length % 8)) % 8)
  for (let pad = 0xEC; bb.length < capacityBits; pad ^= 0xEC ^ 0x11) bb.append(pad, 8)
  const codewords = addEccAndInterleave(bb.toBytes(), version, ecl)

  const size = version * 4 + 17
  /** @type {boolean[][]} */
  const modules = Array.from({ length: size }, () => new Array(size).fill(false))
  const isFunction = Array.from({ length: size }, () => new Array(size).fill(false))

  const setFunction = (x, y, dark) => {
    if (x < 0 || y < 0 || x >= size || y >= size) return
    modules[y][x] = dark
    isFunction[y][x] = true
  }

  function drawFinder(x, y) {
    for (let dy = -4; dy <= 4; dy++) {
      for (let dx = -4; dx <= 4; dx++) {
        const dist = Math.max(Math.abs(dx), Math.abs(dy))
        setFunction(x + dx, y + dy, dist !== 2 && dist !== 4)
      }
    }
  }

  function drawAlignment(x, y) {
    for (let dy = -2; dy <= 2; dy++) {
      for (let dx = -2; dx <= 2; dx++) {
        setFunction(x + dx, y + dy, Math.max(Math.abs(dx), Math.abs(dy)) !== 1)
      }
    }
  }

  function drawFormatBits(mask) {
    const data = (EC_FORMAT_BITS[level] << 3) | mask
    let rem = data
    for (let i = 0; i < 10; i++) rem = (rem << 1) ^ ((rem >>> 9) * 0x537)
    const bits = ((data << 10) | rem) ^ 0x5412

    // 左上角一份
    for (let i = 0; i <= 5; i++) setFunction(8, i, getBit(bits, i))
    setFunction(8, 7, getBit(bits, 6))
    setFunction(8, 8, getBit(bits, 7))
    setFunction(7, 8, getBit(bits, 8))
    for (let i = 9; i < 15; i++) setFunction(14 - i, 8, getBit(bits, i))

    // 左下 / 右上各一份
    for (let i = 0; i < 8; i++) setFunction(size - 1 - i, 8, getBit(bits, i))
    for (let i = 8; i < 15; i++) setFunction(8, size - 15 + i, getBit(bits, i))
    setFunction(8, size - 8, true) // 固定黑模块
  }

  function drawVersion() {
    if (version < 7) return
    let rem = version
    for (let i = 0; i < 12; i++) rem = (rem << 1) ^ ((rem >>> 11) * 0x1F25)
    const bits = (version << 12) | rem
    for (let i = 0; i < 18; i++) {
      const bit = getBit(bits, i)
      const a = size - 11 + (i % 3)
      const b = Math.floor(i / 3)
      setFunction(a, b, bit)
      setFunction(b, a, bit)
    }
  }

  // 功能区：定时图形、定位图形、校正图形、格式信息与版本信息
  for (let i = 0; i < size; i++) {
    setFunction(6, i, i % 2 === 0)
    setFunction(i, 6, i % 2 === 0)
  }
  drawFinder(3, 3)
  drawFinder(size - 4, 3)
  drawFinder(3, size - 4)
  const alignPos = alignmentPatternPositions(version)
  const numAlign = alignPos.length
  for (let i = 0; i < numAlign; i++) {
    for (let j = 0; j < numAlign; j++) {
      if ((i === 0 && j === 0) || (i === 0 && j === numAlign - 1) || (i === numAlign - 1 && j === 0)) continue
      drawAlignment(alignPos[i], alignPos[j])
    }
  }
  drawFormatBits(0)
  drawVersion()

  // 按之字形把码字填入非功能区
  let bitIndex = 0
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5
    for (let vert = 0; vert < size; vert++) {
      for (let j = 0; j < 2; j++) {
        const x = right - j
        const upward = ((right + 1) & 2) === 0
        const y = upward ? size - 1 - vert : vert
        if (!isFunction[y][x] && bitIndex < codewords.length * 8) {
          modules[y][x] = getBit(codewords[bitIndex >>> 3], 7 - (bitIndex & 7))
          bitIndex++
        }
      }
    }
  }

  function applyMask(mask) {
    for (let y = 0; y < size; y++) {
      for (let x = 0; x < size; x++) {
        if (isFunction[y][x]) continue
        let invert
        switch (mask) {
          case 0: invert = (x + y) % 2 === 0; break
          case 1: invert = y % 2 === 0; break
          case 2: invert = x % 3 === 0; break
          case 3: invert = (x + y) % 3 === 0; break
          case 4: invert = (Math.floor(x / 3) + Math.floor(y / 2)) % 2 === 0; break
          case 5: invert = (x * y) % 2 + (x * y) % 3 === 0; break
          case 6: invert = ((x * y) % 2 + (x * y) % 3) % 2 === 0; break
          case 7: invert = ((x + y) % 2 + (x * y) % 3) % 2 === 0; break
          default: throw new Error('掩码越界')
        }
        if (invert) modules[y][x] = !modules[y][x]
      }
    }
  }

  function addRunHistory(runLength, history) {
    if (history[0] === 0) runLength += size // 初始亮区补上外侧静区
    history.pop()
    history.unshift(runLength)
  }

  function countFinderPatterns(history) {
    const n = history[1]
    const core = n > 0 && history[2] === n && history[3] === n * 3 && history[4] === n && history[5] === n
    return (core && history[0] >= n * 4 && history[6] >= n ? 1 : 0)
      + (core && history[6] >= n * 4 && history[0] >= n ? 1 : 0)
  }

  function terminateAndCount(runColor, runLength, history) {
    if (runColor) {
      addRunHistory(runLength, history)
      runLength = 0
    }
    runLength += size
    addRunHistory(runLength, history)
    return countFinderPatterns(history)
  }

  function scanLine(getCell) {
    let score = 0
    for (let main = 0; main < size; main++) {
      let runColor = false
      let runLength = 0
      const history = [0, 0, 0, 0, 0, 0, 0]
      for (let cross = 0; cross < size; cross++) {
        if (getCell(main, cross) === runColor) {
          runLength++
          if (runLength === 5) score += 3
          else if (runLength > 5) score += 1
        } else {
          addRunHistory(runLength, history)
          if (!runColor) score += countFinderPatterns(history) * 40
          runColor = getCell(main, cross)
          runLength = 1
        }
      }
      score += terminateAndCount(runColor, runLength, history) * 40
    }
    return score
  }

  function penaltyScore() {
    let score = 0
    score += scanLine((y, x) => modules[y][x])
    score += scanLine((x, y) => modules[y][x])
    for (let y = 0; y < size - 1; y++) {
      for (let x = 0; x < size - 1; x++) {
        const color = modules[y][x]
        if (color === modules[y][x + 1] && color === modules[y + 1][x] && color === modules[y + 1][x + 1]) score += 3
      }
    }
    let dark = 0
    for (const row of modules) for (const cell of row) if (cell) dark++
    const total = size * size
    const k = Math.ceil(Math.abs(dark * 20 - total * 10) / total) - 1
    score += k * 10
    return score
  }

  // 逐个试 8 种掩码，取罚分最低的
  let bestMask = -1
  let minPenalty = Infinity
  for (let mask = 0; mask < 8; mask++) {
    applyMask(mask)
    drawFormatBits(mask)
    const penalty = penaltyScore()
    if (penalty < minPenalty) {
      bestMask = mask
      minPenalty = penalty
    }
    applyMask(mask)
  }
  applyMask(bestMask)
  drawFormatBits(bestMask)

  return { version, size, ecLevel: level, modules }
}

function escapeXml(value) {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

/**
 * 把文本编码成可直接内联进 HTML 的 SVG 二维码（自带白色背景与静区，深色主题下也能扫）。
 * @param {string} text
 * @param {{ ecLevel?: 'L'|'M'|'Q'|'H', margin?: number, dark?: string, light?: string, title?: string }} [options]
 * @returns {string} SVG 字符串
 */
export function qrSvg(text, options = {}) {
  const { ecLevel = 'M', margin = 4, dark = '#111111', light = '#ffffff', title = '二维码' } = options
  const qr = encodeQr(text, { ecLevel })
  const dim = qr.size + margin * 2
  let path = ''
  for (let y = 0; y < qr.size; y++) {
    let x = 0
    while (x < qr.size) {
      if (!qr.modules[y][x]) { x++; continue }
      let width = 1
      while (x + width < qr.size && qr.modules[y][x + width]) width++
      path += `M${x + margin} ${y + margin}h${width}v1h-${width}z`
      x += width
    }
  }
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${dim} ${dim}" width="100%" height="100%"`
    + ` role="img" aria-label="${escapeXml(title)}" shape-rendering="crispEdges">`
    + `<rect width="${dim}" height="${dim}" fill="${escapeXml(light)}"/>`
    + `<path fill="${escapeXml(dark)}" d="${path}"/></svg>`
}
