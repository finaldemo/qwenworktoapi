// 真流式自检（/ready 用）：证明「现在真的能流式聊一句」，而不只是「进程活着 + 有账号」。
// 背景（真实事故）：/health、/ready、/metrics 全绿，但流式路径一直在抛
// `SSE_HEARTBEAT_MS is not defined`，DSH 的每个会话 turn 都失败 —— 就绪探针不覆盖真实流式，
// 重启后就只能是假绿。
//
// 三条硬约束（否则探针本身会变成新的故障源）：
// 1. 不能每次轮询都打上游：结果缓存 ttlMs（0 = 关闭自检），失败同样缓存，避免探测风暴；
// 2. 不能把 /ready 拖成慢接口：单次探测 timeoutMs 硬超时，并 abort 真正中断上游请求；
// 3. 同一时刻只跑一个探测：并发轮询共享同一次结果，不叠加请求。

const ERROR_TEXT_MAX = 300

/**
 * @param {object} options
 * @param {(signal: AbortSignal) => Promise<{model?: string, ms?: number, ttftMs?: number}>} options.run
 *   真正发起一次流式请求；成功 resolve（可带耗时信息），失败 throw。
 * @param {number} [options.ttlMs] 结果缓存时长，0 表示关闭自检
 * @param {number} [options.timeoutMs] 单次探测硬超时
 * @param {() => number} [options.now] 时钟（单测注入）
 */
export function createStreamProbe({ run, ttlMs = 60_000, timeoutMs = 6_000, now = () => Date.now() } = {}) {
  if (typeof run !== 'function') throw new TypeError('createStreamProbe({ run }) 需要一个 run 函数')

  const ttl = Math.max(0, Number(ttlMs) || 0)
  const timeout = Math.max(1, Math.trunc(Number(timeoutMs) || 0))
  let last = null          // { ok, model, ms, ttftMs, error, checkedAt }
  let inflight = null      // 同一时刻只跑一个探测

  const view = (result, cached) => ({
    ok: result.ok,
    model: result.model,
    ms: result.ms,
    ttftMs: result.ttftMs,
    error: result.error,
    checkedAt: result.checkedAt,
    ageMs: Math.max(0, now() - result.checkedAt),
    cached,
  })

  async function execute() {
    const startedAt = now()
    const controller = new AbortController()
    const timedOut = new Error(`真流式自检超时（${timeout}ms 内没有完成）`)
    let timer = null
    const deadline = new Promise((_, reject) => {
      timer = setTimeout(() => {
        // 先中断上游请求再拒绝：否则超时只是「不再等」，请求还在后台白跑
        controller.abort()
        reject(timedOut)
      }, timeout)
      timer.unref?.()
    })
    try {
      const result = await Promise.race([Promise.resolve().then(() => run(controller.signal)), deadline])
      return {
        ok: true,
        model: String(result?.model ?? ''),
        ms: Number.isFinite(result?.ms) ? result.ms : Math.max(0, now() - startedAt),
        ttftMs: Number.isFinite(result?.ttftMs) ? result.ttftMs : null,
        error: '',
        checkedAt: now(),
      }
    } catch (error) {
      const message = error === timedOut ? timedOut.message : (error?.message || String(error))
      return {
        ok: false,
        model: '',
        ms: Math.max(0, now() - startedAt),
        ttftMs: null,
        error: String(message).slice(0, ERROR_TEXT_MAX),
        checkedAt: now(),
      }
    } finally {
      clearTimeout(timer)
      // 已结束的请求上 abort 是空操作；这里兜住「刚超时 / 刚完成」那条竞态，保证连接被收尾
      try { controller.abort() } catch {}
    }
  }

  /**
   * @param {{force?: boolean, cacheOnly?: boolean}} [options]
   *   force 忽略缓存重新探测（`/ready?deep=1`）；cacheOnly 只用已有结果、绝不探测（`/metrics` 抓取）
   * @returns {Promise<null | {ok: boolean, model: string, ms: number, ttftMs: number|null,
   *   error: string, checkedAt: number, ageMs: number, cached: boolean}>}
   *   关闭自检或还没有任何结果时返回 null，调用方应当退化成「只看浅检查」。
   */
  async function check({ force = false, cacheOnly = false } = {}) {
    if (!ttl) return null
    if (last && !force && now() - last.checkedAt < ttl) return view(last, true)
    if (cacheOnly) return last ? view(last, true) : null
    if (!inflight) {
      const current = execute()
        .then(result => { last = result; return result })
        .finally(() => { inflight = null })
      inflight = current
    }
    return view(await inflight, false)
  }

  return { check, get enabled() { return ttl > 0 } }
}
