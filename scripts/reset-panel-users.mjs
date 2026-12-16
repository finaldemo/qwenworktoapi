// 重置面板账号（忘记密码 / 想清空多用户）：删除 users.json、panel.json、panel-sessions.json 三个文档。
// 用法（先停服务）：
//   node scripts/reset-panel-users.mjs --yes
// 重启后会按 PANEL_PASSWORD 重建 admin；未设置则随机生成并打印一次。
import { existsSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { closeStore, deleteJson, hasJson, openStore, storeInfo } from '../lib/store.mjs'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const DATA = process.env.QW_DATA_DIR ? path.resolve(process.env.QW_DATA_DIR) : path.join(ROOT, 'data')

if (!process.argv.includes('--yes')) {
  console.error('[reset-panel-users] 这会删除所有面板用户与会话，确认请加 --yes')
  process.exit(2)
}
if (!existsSync(DATA)) {
  console.error(`[reset-panel-users] 数据目录不存在：${DATA}`)
  process.exit(1)
}

const dbFile = path.join(DATA, 'qwenwork.db')
openStore({ dataDir: DATA, mode: existsSync(dbFile) ? 'sqlite' : 'json', migrate: false })
const targets = ['users.json', 'panel.json', 'panel-sessions.json']
const removed = targets.filter(name => hasJson(path.join(DATA, name)) && deleteJson(path.join(DATA, name)))
console.log(`[reset-panel-users] storage=${storeInfo().mode}，已删除：${removed.join('、') || '（没有可删的文档）'}`)
closeStore()
console.log('[reset-panel-users] 请重启服务；admin 会按 PANEL_PASSWORD 重建（未设置则随机生成并打印）')
