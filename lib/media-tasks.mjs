// 媒体任务索引的 TTL 清理（纯函数，便于单测）。ttlMs<=0 表示不按时间清理。
export function pruneMediaTaskMap(map, { now = Date.now(), ttlMs = 7 * 24 * 3600 * 1000 } = {}) {
  if (!map || typeof map.delete !== 'function' || !(Number(ttlMs) > 0)) return 0
  const cutoff = now - Number(ttlMs)
  let removed = 0
  for (const [id, item] of map) {
    if (!item || !(Number(item.createdAt) >= cutoff)) { map.delete(id); removed++ }
  }
  return removed
}