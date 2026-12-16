// 持久层门面：SQLite（默认）或原子 JSON 文件。
//
// 为什么是 SQLite：原来每个 JSON 都用「tmp + rename」保命，但多份文件之间没有事务，
// 进程被强杀时仍可能出现「state.json 更新了、keyusage.json 没更新」；日志与用量也没法
// 做聚合查询。SQLite 用单文件 + WAL 解决原子性与并发读，迁移时把已有 JSON 原样导入，
// 并把旧文件改名留档（*.pre-sqlite-<时间戳>），不删数据、可回滚。
//
// 关键约束：
// - 日志 logs.jsonl 仍走文件（追加写 + 轮转），不进数据库：每条日志一个事务会把写放大到不可接受；
// - `.lock` 仍是真实文件（跨进程同步原语，不能放进可能损坏的数据库）；
// - 非 data 目录的 JSON（lib/catalog.json、package.json）仍按文件读，避免把只读资产写进库里；
// - 没有 node:sqlite 的旧 Node（<22.5）自动回退 JSON；若已存在 qwenwork.db 则拒绝启动，
//   绝不静默用旧 JSON 顶替，避免两套数据分叉。
import { createRequire } from 'node:module'
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { randomBytes } from 'node:crypto'
import path from 'node:path'
import { localDayKey } from './usage.mjs'

const require = createRequire(import.meta.url)
const DB_BASENAME = 'qwenwork.db'
const PRE_SQLITE = '.pre-sqlite-'

let backend = { mode: 'json', dataDir: null, db: null, file: null, migrated: 0, reason: '' }

const sleepCell = new Int32Array(new SharedArrayBuffer(4))
function sleepSync(ms) {
  if (!(ms > 0)) return
  try { Atomics.wait(sleepCell, 0, 0, ms) } catch { /* 极端环境不支持就跳过等待 */ }
}

/** 数据目录内的 JSON 才进库；库文件自己、日志、锁都排除 */
export function isDataDoc(file) {
  if (!backend.dataDir) return false
  const full = path.resolve(file)
  const root = path.resolve(backend.dataDir)
  if (full === root) return false
  if (!full.startsWith(root + path.sep)) return false
  const rel = path.relative(root, full).split(path.sep).join('/')
  if (!rel.endsWith('.json')) return false
  if (rel.includes(PRE_SQLITE) || rel.includes('.bad-') || rel.endsWith('.tmp')) return false
  if (rel.startsWith('media/') && rel !== 'media/gallery.json') return false
  return true
}

function docName(file) {
  return path.relative(path.resolve(backend.dataDir), path.resolve(file)).split(path.sep).join('/')
}

function openSqlite(file) {
  let sqlite
  try { sqlite = require('node:sqlite') } catch { return null }
  const { DatabaseSync } = sqlite
  if (typeof DatabaseSync !== 'function') return null
  mkdirSync(path.dirname(file), { recursive: true })
  const db = new DatabaseSync(file)
  // 库里有账号 token 与面板密码哈希：与 state.json 一样只给当前用户读
  try { chmodSync(file, 0o600) } catch {}
  db.exec('PRAGMA journal_mode = WAL')
  db.exec('PRAGMA synchronous = NORMAL')
  db.exec('PRAGMA busy_timeout = 5000')
  db.exec(`CREATE TABLE IF NOT EXISTS documents (
    name TEXT PRIMARY KEY,
    body TEXT NOT NULL,
    updated_at INTEGER NOT NULL
  )`)
  db.exec('CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)')
  // 日志长期归档：按天分区列 + 全量 JSON body（logs.jsonl 仍保留用于增量索引与兼容）
  db.exec(`CREATE TABLE IF NOT EXISTS logs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    ts INTEGER NOT NULL,
    day TEXT NOT NULL,
    type TEXT,
    model TEXT,
    key TEXT,
    account TEXT,
    body TEXT NOT NULL
  )`)
  db.exec('CREATE INDEX IF NOT EXISTS idx_logs_day ON logs(day)')
  db.exec('CREATE INDEX IF NOT EXISTS idx_logs_ts ON logs(ts)')
  const select = db.prepare('SELECT body, updated_at FROM documents WHERE name = ?')
  const upsert = db.prepare(`INSERT INTO documents (name, body, updated_at) VALUES (?, ?, ?)
    ON CONFLICT(name) DO UPDATE SET body = excluded.body, updated_at = excluded.updated_at`)
  const remove = db.prepare('DELETE FROM documents WHERE name = ?')
  const names = db.prepare('SELECT name FROM documents ORDER BY name')
  const count = db.prepare('SELECT COUNT(*) AS n FROM documents')
  const metaGet = db.prepare('SELECT value FROM meta WHERE key = ?')
  const metaSet = db.prepare('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
  const insertLog = db.prepare('INSERT INTO logs (ts, day, type, model, key, account, body) VALUES (?, ?, ?, ?, ?, ?, ?)')
  const countLogs = db.prepare('SELECT COUNT(*) AS n FROM logs')
  const deleteLogs = db.prepare('DELETE FROM logs WHERE ts < ?')
  const queryByDay = db.prepare('SELECT id, ts, day, type, model, key, account, body FROM logs WHERE day = ? ORDER BY id DESC LIMIT ?')
  const queryByRange = db.prepare('SELECT id, ts, day, type, model, key, account, body FROM logs WHERE ts >= ? AND ts < ? ORDER BY id DESC LIMIT ?')
  const queryAll = db.prepare('SELECT id, ts, day, type, model, key, account, body FROM logs ORDER BY id DESC LIMIT ?')
  const rowToLog = row => ({
    id: Number(row.id), ts: Number(row.ts), day: String(row.day), type: String(row.type || ''),
    ...(row.model ? { model: String(row.model) } : {}),
    ...(row.key ? { key: String(row.key) } : {}),
    ...(row.account ? { account: String(row.account) } : {}),
    entry: (() => { try { return JSON.parse(String(row.body)) } catch { return null } })(),
  })
  return {
    get(name) {
      const row = select.get(name)
      return row ? { body: String(row.body), updatedAt: Number(row.updated_at) } : null
    },
    set(name, body) { upsert.run(name, body, Date.now()) },
    remove(name) { remove.run(name) },
    names() { return names.all().map(row => String(row.name)) },
    count() { return Number(count.get().n) },
    getMeta(key) { const row = metaGet.get(key); return row ? String(row.value) : null },
    setMeta(key, value) { metaSet.run(key, String(value)) },
    insertLogs(entries) {
      const list = Array.isArray(entries) ? entries.filter(entry => entry && typeof entry === 'object' && Number.isFinite(Number(entry.ts))) : []
      if (!list.length) return 0
      db.exec('BEGIN')
      try {
        for (const entry of list) {
          const ts = Number(entry.ts)
          const body = JSON.stringify(entry)
          insertLog.run(ts, localDayKey(ts), String(entry.type || ''), String(entry.model || ''), String(entry.key || ''), String(entry.account || ''), body)
        }
        db.exec('COMMIT')
      } catch (error) {
        try { db.exec('ROLLBACK') } catch {}
        throw error
      }
      return list.length
    },
    queryLogs({ day = '', since = 0, until = 0, limit = 200 } = {}) {
      const rawLimit = Number(limit)
      const n = Number.isFinite(rawLimit) ? Math.min(Math.max(Math.trunc(rawLimit), 1), 1000) : 200
      if (day) return queryByDay.all(String(day), n).map(rowToLog)
      if (since || until) {
        const from = Number(since) || 0
        const to = Number(until) || Number.MAX_SAFE_INTEGER
        return queryByRange.all(from, to, n).map(rowToLog)
      }
      return queryAll.all(n).map(rowToLog)
    },
    countLogs() { return Number(countLogs.get().n) },
    pruneLogs(beforeTs) { return Number(deleteLogs.run(Number(beforeTs) || 0).changes || 0) },
    bytes() {
      try {
        const pageCount = Number(db.prepare('PRAGMA page_count').get().page_count)
        const pageSize = Number(db.prepare('PRAGMA page_size').get().page_size)
        return pageCount * pageSize
      } catch { return 0 }
    },
    checkpoint() { try { db.exec('PRAGMA wal_checkpoint(TRUNCATE)') } catch {} },
    backup(target) {
      mkdirSync(path.dirname(target), { recursive: true })
      try { unlinkSync(target) } catch {}
      const escaped = target.replace(/'/g, "''")
      db.exec(`VACUUM INTO '${escaped}'`)
    },
    close() { try { db.close() } catch {} },
  }
}

/**
 * 首次启用 SQLite：把 data/ 下已有 JSON 导入 documents，再改名留档。
 * 只导一次（meta.installed_at 存在即跳过），失败的文件跳过并告警，不影响启动。
 */
function migrateJsonFiles(dataDir, db, warn) {
  if (db.getMeta('installed_at')) return 0
  if (db.count() > 0) { db.setMeta('installed_at', String(Date.now())); return 0 }
  const stamp = new Date().toISOString().replace(/[:.]/g, '-')
  const candidates = []
  for (const entry of readdirSync(dataDir, { withFileTypes: true })) {
    if (entry.isFile() && entry.name.endsWith('.json')) candidates.push(entry.name)
  }
  const mediaDir = path.join(dataDir, 'media')
  if (existsSync(mediaDir)) {
    for (const entry of readdirSync(mediaDir, { withFileTypes: true })) {
      if (entry.isFile() && entry.name === 'gallery.json') candidates.push('media/' + entry.name)
    }
  }
  let migrated = 0
  for (const rel of candidates) {
    if (rel.includes(PRE_SQLITE) || rel.includes('.bad-')) continue
    const file = path.join(dataDir, rel)
    try {
      const raw = readFileSync(file, 'utf8')
      const parsed = JSON.parse(raw)
      db.set(rel, JSON.stringify(parsed, null, 2))
      renameSync(file, `${file}${PRE_SQLITE}${stamp}`)
      migrated++
    } catch (error) {
      warn(`[store] 迁移 ${rel} 失败（跳过，保留原文件）：${error.message}`)
    }
  }
  db.setMeta('installed_at', String(Date.now()))
  db.setMeta('migrated_at', stamp)
  return migrated
}

/**
 * 打开持久层。mode=sqlite 时若运行环境没有 node:sqlite：
 * - 已存在 qwenwork.db → 抛错（不能两套数据分叉）；
 * - 不存在 → 回退 JSON 并告警。
 * @returns {{mode:string,file:string|null,documents:number,migrated:number,reason:string}}
 */
export function openStore({ dataDir, mode = 'sqlite', migrate = true, onWarn = message => console.warn(message) } = {}) {
  if (!dataDir) throw new Error('openStore 需要 dataDir')
  if (backend.db) closeStore()
  const file = path.join(dataDir, DB_BASENAME)
  let db = null
  let usedMode = 'json'
  let reason = ''
  if (mode === 'sqlite') {
    db = openSqlite(file)
    if (db) usedMode = 'sqlite'
    else if (existsSync(file)) throw new Error('检测到 qwenwork.db，但当前 Node 不支持 node:sqlite（需要 ≥ 22.5）。请升级 Node，或显式设置 QW_STORAGE=json 并使用旧 JSON 数据。')
    else { reason = 'node:sqlite 不可用，已回退 JSON'; onWarn(`[store] ${reason}`) }
  } else if (mode === 'json' && existsSync(file)) {
    onWarn('[store] 已存在 qwenwork.db，但 QW_STORAGE=json：将在 JSON 文件上运行，两种存储的数据不会自动同步')
  }
  backend = { mode: usedMode, dataDir, db, file: usedMode === 'sqlite' ? file : null, migrated: 0, reason }
  if (db && migrate) {
    try { backend.migrated = migrateJsonFiles(dataDir, db, onWarn) } catch (error) {
      onWarn(`[store] JSON 迁移失败（继续用空库启动）：${error.message}`)
    }
  }
  return storeInfo()
}

export function storeInfo() {
  return {
    mode: backend.mode,
    file: backend.file,
    documents: backend.db ? backend.db.count() : 0,
    logRows: backend.db ? backend.db.countLogs() : 0,
    bytes: backend.db ? backend.db.bytes() : 0,
    migrated: backend.migrated || 0,
    reason: backend.reason || '',
  }
}

export function closeStore() {
  if (backend.db) {
    try { backend.db.checkpoint() } catch {}
    backend.db.close()
  }
  backend = { ...backend, db: null }
}

/** 备份数据库快照（SQLite 用 VACUUM INTO；JSON 模式返回 false，由备份脚本直接拷文件） */
export function backupStore(target) {
  if (!backend.db) return false
  backend.db.backup(target)
  return true
}

/**
 * @param {string} file
 * @param {unknown} value
 * @param {object} [options]
 * @param {number} [options.mode=0o600]
 * @param {number} [options.pretty=2] 0 = 紧凑
 * @param {number} [options.retries=2] 失败后的额外尝试次数
 * @param {number} [options.retryDelayMs=25]
 * @param {(error: Error) => void} [options.onError] 最终失败时回调（用于日志/指标）
 * @returns {boolean}
 */
export function writeJsonAtomic(file, value, { mode = 0o600, pretty = 2, retries = 2, retryDelayMs = 25, onError } = {}) {
  const serialized = JSON.stringify(value, null, pretty)
  if (backend.mode === 'sqlite' && backend.db && isDataDoc(file)) {
    try {
      backend.db.set(docName(file), serialized)
      return true
    } catch (error) {
      try { onError?.(error) } catch {}
      return false
    }
  }
  try {
    mkdirSync(path.dirname(file), { recursive: true })
  } catch (error) {
    try { onError?.(error) } catch {}
    return false
  }
  let lastError = null
  for (let attempt = 0; attempt <= retries; attempt++) {
    const tmp = `${file}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`
    try {
      writeFileSync(tmp, serialized, { mode })
      renameSync(tmp, file)
      return true
    } catch (error) {
      lastError = error
      try { unlinkSync(tmp) } catch {}
      if (attempt < retries) sleepSync(retryDelayMs * (attempt + 1))
    }
  }
  try { onError?.(lastError) } catch {}
  return false
}

export function readJson(file, fallback = null) {
  const result = readJsonResult(file)
  return result.found && !result.error ? result.value : fallback
}

/**
 * 带状态读取：found=false 表示不存在；error 表示内容不是合法 JSON。
 * @returns {{found:boolean, value?:unknown, raw?:string, error?:Error}}
 */
export function readJsonResult(file) {
  if (backend.mode === 'sqlite' && backend.db && isDataDoc(file)) {
    let row
    try { row = backend.db.get(docName(file)) } catch { return { found: false } }
    if (!row) return { found: false }
    try { return { found: true, value: JSON.parse(row.body), raw: row.body } } catch (error) { return { found: true, raw: row.body, error } }
  }
  if (!existsSync(file)) return { found: false }
  let raw
  try { raw = readFileSync(file, 'utf8') } catch (error) { return { found: true, raw: '', error } }
  try { return { found: true, value: JSON.parse(raw), raw } } catch (error) { return { found: true, raw, error } }
}

export function hasJson(file) {
  if (backend.mode === 'sqlite' && backend.db && isDataDoc(file)) {
    try { return Boolean(backend.db.get(docName(file))) } catch { return false }
  }
  return existsSync(file)
}

export function deleteJson(file) {
  if (backend.mode === 'sqlite' && backend.db && isDataDoc(file)) {
    try { backend.db.remove(docName(file)); return true } catch { return false }
  }
  try { unlinkSync(file); return true } catch { return false }
}

/** 文档列表（诊断用；JSON 模式返回空数组） */
export function listDocuments() {
  return backend.db ? backend.db.names() : []
}

/** 追加日志到 SQLite 归档表（JSON 模式静默跳过，返回 0） */
export function appendLogs(entries) {
  if (!backend.db) return 0
  return backend.db.insertLogs(entries)
}

/** 查询日志归档；JSON 模式返回空数组 */
export function queryLogs(options = {}) {
  if (!backend.db) return []
  return backend.db.queryLogs(options)
}

export function countLogs() {
  return backend.db ? backend.db.countLogs() : 0
}

/** 删除早于 beforeTs 的归档日志行，返回删除条数 */
export function pruneLogs(beforeTs) {
  if (!backend.db) return 0
  return backend.db.pruneLogs(beforeTs)
}

/** 旧 JSON 留档文件的命名（供 .gitignore / 备份脚本识别） */
export function isArchivedJson(file) {
  const name = path.basename(file)
  return name.includes(PRE_SQLITE) || name.includes('.bad-') || name.endsWith('.tmp')
}
