// 轮换凭据加密密钥：用旧密钥解开 state.json / users.json 中的所有 enc:v1: 值，再用新密钥重加密。
// 用法（先停服务并备份 data/）：
//   QW_SECRET_KEY=<旧口令或留空使用 data/.secret.key> \
//   QW_NEW_SECRET_KEY=<新口令> node scripts/rotate-secret.mjs [--data-dir ./data]
// 脚本默认把新密钥的派生值写入 data/.secret.key（0600），下轮启动无需额外环境变量；
// 若你的部署用 QW_SECRET_KEY 覆盖，请把 QW_SECRET_KEY 改为新值。
import { createHash } from 'node:crypto'
import { writeFileSync } from 'node:fs'
import path from 'node:path'
import { closeStore, openStore, readJsonResult, writeJsonAtomic } from '../lib/store.mjs'
import { createSecretBox, rewrapEncrypted } from '../lib/secrets.mjs'

const args = process.argv.slice(2)
const dataArg = args.indexOf('--data-dir')
const DATA = path.resolve(dataArg >= 0 ? (args[dataArg + 1] || '') : (process.env.QW_DATA_DIR || 'data'))
const newKey = String(process.env.QW_NEW_SECRET_KEY || '').trim()
if (!newKey) {
  console.error('[rotate-secret] 缺少 QW_NEW_SECRET_KEY')
  process.exit(2)
}
const oldKey = String(process.env.QW_SECRET_KEY || '').trim()
const mode = process.env.QW_STORAGE === 'json' ? 'json' : 'sqlite'
openStore({ dataDir: DATA, mode })
const oldBox = createSecretBox({ dataDir: DATA, envKey: oldKey })
if (!oldBox.enabled) {
  console.error('[rotate-secret] 找不到旧密钥（QW_SECRET_KEY 或 data/.secret.key）')
  process.exit(2)
}
const newBox = createSecretBox({ envKey: newKey })
const stamp = Date.now()
let rewrapped = 0
for (const name of ['state.json', 'users.json']) {
  const file = path.join(DATA, name)
  const found = readJsonResult(file)
  if (!found.found) { console.log(`[rotate-secret] 跳过 ${name}（不存在）`); continue }
  if (found.error) {
    console.error(`[rotate-secret] ${name} 不是合法 JSON：${found.error.message}`)
    process.exit(1)
  }
  writeFileSync(`${file}.rotated-${stamp}.bak`, JSON.stringify(found.value, null, 2), { mode: 0o600 })
  const next = rewrapEncrypted(found.value, oldBox, newBox)
  if (!writeJsonAtomic(file, next, { mode: 0o600 })) {
    console.error(`[rotate-secret] 写回 ${name} 失败`)
    process.exit(1)
  }
  rewrapped++
  console.log(`[rotate-secret] 已重加密 ${name}`)
}
writeFileSync(path.join(DATA, '.secret.key'), createHash('sha256').update(newKey).digest('hex') + '\n', { mode: 0o600 })
closeStore()
console.log(`[rotate-secret] 完成：${rewrapped} 个文档；新密钥已写入 ${path.join(DATA, '.secret.key')}`)
console.log('[rotate-secret] 如使用 QW_SECRET_KEY 部署，请把它改为 QW_NEW_SECRET_KEY 的值后重启服务')