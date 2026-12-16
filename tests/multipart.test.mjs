import test from 'node:test'
import assert from 'node:assert/strict'
import { parseMultipart, fileToDataUrl } from '../lib/multipart.mjs'

test('multipart 解析：字段与文件都能取到，二进制不损坏', () => {
  const boundary = '----qwtest123'
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
  const body = Buffer.concat([
    Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="prompt"\r\n\r\n把背景换成大海\r\n`),
    Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="model"\r\n\r\nbanana-image-2\r\n`),
    Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="image"; filename="in.png"\r\nContent-Type: image/png\r\n\r\n`),
    png,
    Buffer.from(`\r\n--${boundary}--\r\n`),
  ])
  const parsed = parseMultipart(body, `multipart/form-data; boundary=${boundary}`)
  assert.equal(parsed.fields.prompt, '把背景换成大海')
  assert.equal(parsed.fields.model, 'banana-image-2')
  assert.equal(parsed.files.image.length, 1)
  assert.equal(parsed.files.image[0].filename, 'in.png')
  assert.equal(parsed.files.image[0].contentType, 'image/png')
  assert.deepEqual(parsed.files.image[0].data, png)
  const dataUrl = fileToDataUrl(parsed.files.image[0])
  assert.match(dataUrl, /^data:image\/png;base64,/)
  assert.equal(Buffer.from(dataUrl.split(',')[1], 'base64').length, png.length)
  assert.equal(parseMultipart(body, 'application/json'), null)
})