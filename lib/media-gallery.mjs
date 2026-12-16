// 媒体产物画廊：把生成结果落一份索引（可选下载到本地），面板按图/视频/音频展示。
//
// 为什么要落本地：上游产物 URL 会过期（签名链接），面板过几天再打开就只剩 404。
// 默认把不超过 maxBytes 的产物下载到 data/media/，仍保留原始 URL 作为兜底。
import { existsSync, mkdirSync, unlinkSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { readJson, writeJsonAtomic } from './store.mjs'

const EXT_BY_TYPE = {
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/webp': '.webp',
  'image/gif': '.gif',
  'audio/mpeg': '.mp3',
  'audio/mp4': '.m4a',
  'audio/wav': '.wav',
  'video/mp4': '.mp4',
  'video/webm': '.webm',
}

export class MediaGallery {
  constructor(dataDir, { maxItems = 500, maxBytes = 20 * 1024 * 1024, totalBytes = 2 * 1024 * 1024 * 1024, saveFiles = true, fetchImpl = fetch, now = Date.now } = {}) {
    this.dir = dataDir
    this.file = path.join(dataDir, 'media-gallery.json')
    this.filesDir = path.join(dataDir, 'media')
    this.maxItems = Math.max(1, Number(maxItems) || 500)
    this.maxBytes = Math.max(0, Number(maxBytes) || 0)
    this.totalBytes = Math.max(0, Number(totalBytes) || 0)
    this.saveFiles = saveFiles !== false
    this.fetchImpl = fetchImpl
    this.now = now
    this.items = []
    this.usedBytes = this.items.reduce((sum, item) => sum + (Number(item.bytes) || 0), 0)
    this.pending = Promise.resolve()
    this.load()
  }

  load() {
    const record = readJson(this.file, null)
    const list = Array.isArray(record?.items) ? record.items : []
    this.items = list.filter(item => item && item.id && (item.url || item.file)).slice(0, this.maxItems)
    this.usedBytes = this.items.reduce((sum, item) => sum + (Number(item.bytes) || 0), 0)
  }

  save() {
    mkdirSync(this.dir, { recursive: true })
    writeJsonAtomic(this.file, { version: 1, items: this.items }, {
      mode: 0o600,
      onError: error => console.error('[media-gallery] 保存索引失败：' + error.message),
    })
  }

  /** 新→旧 */
  list({ type = '', limit = 60 } = {}) {
    const count = Math.min(Math.max(Number(limit) || 60, 1), this.maxItems)
    const filtered = type ? this.items.filter(item => item.type === type) : this.items
    return filtered.slice(0, count)
  }

  get(id) {
    return this.items.find(item => item.id === id) || null
  }

  filePath(item) {
    return item?.file ? path.join(this.filesDir, item.file) : ''
  }

  async record({ taskId = '', type = 'image', model = '', prompt = '', artifacts = [], account = '' } = {}) {
    const list = (Array.isArray(artifacts) ? artifacts : []).filter(item => item && item.url).slice(0, 4)
    if (!list.length) return []
    const known = taskId ? new Set(this.items.filter(item => item.taskId === String(taskId)).map(item => item.url)) : null
    const created = []
    for (const artifact of list) {
      if (known?.has(String(artifact.url))) continue
      const item = {
        id: randomUUID().replace(/-/g, '').slice(0, 16),
        taskId: String(taskId || ''),
        type,
        model: String(model || ''),
        prompt: String(prompt || '').slice(0, 500),
        url: String(artifact.url),
        file: '',
        bytes: 0,
        mime: '',
        account: String(account || ''),
        createdAt: this.now(),
      }
      this.items.unshift(item)
      known?.add(item.url)
      created.push(item)
    }
    if (!created.length) return []
    this.items = this.items.slice(0, this.maxItems)
    this.save()
    if (this.saveFiles) {
      // 串行下载，避免一次性打满上游/磁盘
      this.pending = this.pending.then(() => this.downloadAll(created)).catch(() => {})
      await this.pending
    }
    return created
  }

  async downloadAll(items) {
    for (const item of items) {
      try {
        const response = await this.fetchImpl(item.url, { signal: AbortSignal.timeout(60_000) })
        if (!response.ok) continue
        const length = Number(response.headers.get('content-length') || 0)
        if (length > this.maxBytes) continue
        const buffer = Buffer.from(await response.arrayBuffer())
        if (buffer.length > this.maxBytes) continue
        // 磁盘总量上限：超了就不再落盘，索引里保留原始 URL 兜底
        if (this.totalBytes > 0 && this.usedBytes + buffer.length > this.totalBytes) continue
        const mime = String(response.headers.get('content-type') || '').split(';')[0].trim()
        const ext = EXT_BY_TYPE[mime] || (item.type === 'video' ? '.mp4' : item.type === 'audio' ? '.mp3' : '.png')
        mkdirSync(this.filesDir, { recursive: true })
        const name = `${item.id}${ext}`
        writeFileSync(path.join(this.filesDir, name), buffer, { mode: 0o600 })
        item.file = name
        item.bytes = buffer.length
        item.mime = mime
        this.usedBytes += buffer.length
        this.save()
      } catch {
        // 下载失败不影响索引：面板仍会用原始 URL 兜底
      }
    }
  }

  remove(id) {
    const item = this.get(id)
    if (!item) return false
    const file = this.filePath(item)
    if (file && existsSync(file)) { try { unlinkSync(file) } catch {} }
    this.usedBytes = Math.max(0, this.usedBytes - (Number(item.bytes) || 0))
    this.items = this.items.filter(entry => entry.id !== id)
    this.save()
    return true
  }
}
