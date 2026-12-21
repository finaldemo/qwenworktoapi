// 二维码编码器回归：容量边界、矩阵结构、与参考实现一致的已知向量、SVG 输出。
// 参考向量来自 npm qrcode@1.5.4（同一版本/纠错等级的矩阵逐位一致）。
import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { encodeQr, qrSvg } from '../lib/qr.mjs'

const matrixHash = qr => createHash('sha256')
  .update(qr.modules.map(row => row.map(cell => (cell ? 1 : 0)).join('')).join('\n'))
  .digest('hex')

test('encodeQr：字节模式容量边界决定版本号', () => {
  // 版本 1 的字节容量：L 17 / M 14 / Q 11 / H 7
  for (const [ecLevel, version1Bytes] of [['L', 17], ['M', 14], ['Q', 11], ['H', 7]]) {
    assert.equal(encodeQr('a'.repeat(version1Bytes), { ecLevel }).version, 1, `${ecLevel} 恰好装进版本 1`)
    assert.equal(encodeQr('a'.repeat(version1Bytes + 1), { ecLevel }).version, 2, `${ecLevel} 多 1 字节应升到版本 2`)
  }
  assert.throws(() => encodeQr('a'.repeat(3000), { ecLevel: 'M' }), RangeError, '超出容量应报错')
  assert.throws(() => encodeQr('x', { ecLevel: 'Z' }), RangeError, '非法纠错等级应报错')
})

test('encodeQr：定位/定时图形、尺寸与固定黑模块', () => {
  for (const ecLevel of ['L', 'M', 'Q', 'H']) {
    const qr = encodeQr('otpauth://totp/QwenWorkToApi:admin?secret=JBSWY3DPEHPK3PXP', { ecLevel })
    assert.equal(qr.size, qr.version * 4 + 17)
    assert.equal(qr.modules.length, qr.size)
    assert.equal(qr.modules[0].length, qr.size)

    const checkFinder = (ox, oy) => {
      for (let dy = 0; dy < 7; dy++) {
        for (let dx = 0; dx < 7; dx++) {
          const edge = dx === 0 || dx === 6 || dy === 0 || dy === 6
          const center = dx >= 2 && dx <= 4 && dy >= 2 && dy <= 4
          assert.equal(qr.modules[oy + dy][ox + dx], edge || center, `定位图形 (${ox},${oy}) + (${dx},${dy})`)
        }
      }
    }
    checkFinder(0, 0)
    checkFinder(qr.size - 7, 0)
    checkFinder(0, qr.size - 7)

    // 定时图形：第 6 行/列在定位图形之间按 暗-亮 交替
    for (let i = 8; i < qr.size - 8; i++) {
      assert.equal(qr.modules[6][i], i % 2 === 0, `定时图形行 ${i}`)
      assert.equal(qr.modules[i][6], i % 2 === 0, `定时图形列 ${i}`)
    }
    assert.equal(qr.modules[qr.size - 8][8], true, '固定黑模块')
  }
})

test('encodeQr：与参考实现逐位一致的已知向量', () => {
  const vectors = [
    [13, 'M', 1, 'f8642ca9c34e2d9172b7313d600b1b308194a502edac075bbcf637a13b146f2b'],
    [107, 'M', 7, 'db9bb498dade500ad3eb1e5a3ca6c90f13e94f42078298bc9accef080955e402'],
    [181, 'M', 10, '2b37fb4ed6b1ebcfa9611873f1081d6de91a021139e31c346fa75c3619cae790'],
    [240, 'Q', 13, '827385ee865c7e663a64d534884a2195dd7ce39d029414f581f9fc643014915b'],
    [1368, 'M', 30, 'db266e70c751146ebe72ada2c8f41d0a99938482220ae6f06e5a06f0f19b7b28'],
  ]
  for (const [length, ecLevel, version, sha] of vectors) {
    const qr = encodeQr('a'.repeat(length), { ecLevel })
    assert.equal(qr.version, version, `长度 ${length} 应为版本 ${version}`)
    assert.equal(matrixHash(qr), sha, `长度 ${length} / ${ecLevel} 矩阵应与参考实现一致`)
  }
})

test('encodeQr：UTF-8 字节模式与空串', () => {
  const empty = encodeQr('', { ecLevel: 'M' })
  assert.equal(empty.version, 1)
  assert.equal(empty.size, 21)
  const chinese = encodeQr('千问办公', { ecLevel: 'M' })
  // 「千问办公」UTF-8 12 字节，仍装得进版本 1（M 容量 14 字节）
  assert.equal(chinese.version, 1)
  assert.notEqual(matrixHash(chinese), matrixHash(empty))
})

test('qrSvg：内联 SVG、静区、深色路径与标题转义', () => {
  const text = 'otpauth://totp/QwenWorkToApi:admin?secret=JBSWY3DPEHPK3PXP'
  const svg = qrSvg(text, { title: '绑定 <二维码> & "测试"' })
  const qr = encodeQr(text, { ecLevel: 'M' })
  assert.match(svg, /^<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg"/)
  assert.match(svg, /shape-rendering="crispEdges"/)
  assert.match(svg, /fill="#ffffff"/)
  assert.match(svg, /aria-label="绑定 &lt;二维码&gt; &amp; &quot;测试&quot;"/)
  assert.match(svg, new RegExp(`viewBox="0 0 ${qr.size + 8} ${qr.size + 8}"`), '默认四周留 4 模块静区')

  // 所有深色矩形都必须落在静区之内
  const rects = [...svg.matchAll(/M(\d+) (\d+)h(\d+)v1h-\d+z/g)]
  assert.ok(rects.length > 0, '应包含深色模块路径')
  for (const match of rects) {
    const x = Number(match[1]); const y = Number(match[2]); const width = Number(match[3])
    assert.ok(x >= 4 && y >= 4, `模块不应越过静区：${match[0]}`)
    assert.ok(x + width <= 4 + qr.size && y < 4 + qr.size, `模块不应越界：${match[0]}`)
  }

  assert.match(qrSvg('x', { margin: 0 }), /viewBox="0 0 21 21"/, '可关闭静区')
})
