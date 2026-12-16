// 数据目录快照：data/ → backups/<时间戳>/，带 manifest 与保留策略。
// 用法：npm run backup            （跳过 media/，只备份库/索引/日志）
//       npm run backup -- --media （连产物文件一起备份）
//
// SQLite 模式下用 VACUUM INTO 生成一致性快照（等价于 sqlite3 .backup），
// 不会因为拷贝过程中有写入而得到半截数据库；JSON 模式仍按文件复制。
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { backupStore, closeStore, openStore, storeInfo } from '../lib/store.mjs'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const DATA = process.env.QW_DATA_DIR ? path.resolve(process.env.QW_DATA_DIR) : path.join(ROOT, 'data')
const BACKUPS = path.join(ROOT, 'backups')
const KEEP = Math.max(1, Number(process.env.QW_BACKUP_KEEP || 10))
const withMedia = process.argv.includes('--media')
const DB_FILE = path.join(DATA, 'qwenwork.db')

if (!existsSync(DATA)) {
  console.error(`[backup] 数据目录不存在：${DATA}`)
  process.exit(1)
}
mkdirSync(BACKUPS, { recursive: true })
const stamp = new Date().toISOString().replace(/[:.]/g, '-')
const target = path.join(BACKUPS, stamp)
mkdirSync(target, { recursive: true })

const files = []
let storage = 'json'
if (existsSync(DB_FILE)) {
  // 只读打开：migrate=false 防止备份动作反过来改动数据目录
  openStore({ dataDir: DATA, mode: 'sqlite', migrate: false })
  const info = storeInfo()
  storage = info.mode
  const snapshot = path.join(target, 'qwenwork.db')
  backupStore(snapshot)
  closeStore()
  files.push({ name: 'qwenwork.db', bytes: statSync(snapshot).size, documents: info.documents })
} else {
  openStore({ dataDir: DATA, mode: 'json' })
  storage = 'json'
}

for (const name of readdirSync(DATA)) {
  if (!withMedia && name === 'media') continue
  if (name === '.lock') continue // 锁文件不属于数据，恢复了反而可能挡住启动
  if (name === 'qwenwork.db' || name === 'qwenwork.db-wal' || name === 'qwenwork.db-shm') continue
  // 已迁移的旧 JSON（*.pre-sqlite-*）只占空间，不进快照
  if (name.includes('.pre-sqlite-')) continue
  const from = path.join(DATA, name)
  const to = path.join(target, name)
  cpSync(from, to, { recursive: true })
  const stat = statSync(from)
  files.push({ name, bytes: stat.isDirectory() ? null : stat.size })
}
writeFileSync(path.join(target, 'manifest.json'), JSON.stringify({
  createdAt: Date.now(), appVersion: readVersion(), dataDir: DATA, storage, withMedia, files,
}, null, 2))
console.log(`[backup] 已写入 ${target}（storage=${storage}，${files.length} 项${withMedia ? '，含 media' : '，不含 media'}）`)

// 只保留最近 KEEP 份
const snapshots = readdirSync(BACKUPS)
  .filter(name => /^\d{4}-/.test(name))
  .sort()
  .reverse()
for (const name of snapshots.slice(KEEP)) {
  rmSync(path.join(BACKUPS, name), { recursive: true, force: true })
  console.log(`[backup] 清理旧快照 ${name}`)
}

function readVersion() {
  try {
    return JSON.parse(readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version || ''
  } catch { return '' }
}
