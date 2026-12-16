// 数据文件 schema 版本与迁移骨架。
// 目前所有文件都是 v1；以后加字段时在 MIGRATIONS 里追加一步，启动时自动升级并回写。
export const CURRENT_SCHEMA = 1

/**
 * 按版本链迁移一条记录。缺省版本按 1 处理（老文件都没有版本字段）。
 * 遇到比当前更新的版本不报错、不丢数据，只告警——降级运行时至少能读。
 * @param {object} raw
 * @param {{migrations?: Array<{from:number, to:number, migrate:(data:any)=>any}>, current?:number, onWarn?:Function}} [options]
 */
export function migrateRecord(raw, { migrations = [], current = CURRENT_SCHEMA, onWarn } = {}) {
  const source = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}
  let version = Number(source.schemaVersion)
  if (!Number.isFinite(version) || version < 1) version = 1
  if (version > current) {
    onWarn?.(`数据文件版本 ${version} 高于当前程序支持的 ${current}，按原样读取`)
    return { data: source, version, newer: true }
  }
  let data = source
  let guard = 0
  while (version < current && guard++ < 100) {
    const step = migrations.find(item => item.from === version)
    if (!step) break
    data = step.migrate(data)
    version = step.to
  }
  return { data, version, newer: false }
}

/** 给记录打上当前版本（不修改入参） */
export function withSchema(record) {
  return { schemaVersion: CURRENT_SCHEMA, ...record }
}