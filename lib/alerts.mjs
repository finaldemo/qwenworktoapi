// Webhook 告警：去重 + 冷却 + 发送
//
// 定位（2026-12-15）：网关只在「余额低 / 额度耗尽 / 连续失败 / 签名组件缺失」这几类
// 需要人工介入的情况下推消息，所以这一层刻意不做业务判断——判断留在调用方，
// 模块只负责两件事：同一件事短时间内别刷屏，以及发失败不许把主流程带崩。
//   · 同一个 key 在 cooldownMs 内只发一次；只有「成功发送」才记冷却，发失败可以立刻重试。
//   · fetch 抛错 / 非 2xx 全部吞掉，回 { sent:false, reason:'error' }；要进日志就通过 onError 拿。
//   · 钉钉、企业微信机器人统一吃 { msgtype:'text', text:{ content } }，其余字段是我方诊断信息，
//     官方机器人会忽略多余字段，本地假 webhook 也能据此断言请求体形状。

const DEFAULT_COOLDOWN_MS = 300000
const DEFAULT_TIMEOUT_MS = 5000
/** 成功发送时的 reason（sent:true 时固定是它）。 */
const REASON_SENT = 'sent'
/** 单个告警的正文上限：钉钉文档给的限额是 20000 字节，这里留足余量，主要防毛刺刷屏。 */
const MAX_TEXT_LENGTH = 1800

/** 事件 → 标题。没登记的事件走通用格式。 */
const ALERT_TITLES = {
  low_balance: '余额不足',
  quota_exhausted: '额度耗尽',
  account_breaker: '账号熔断',
  queue_saturated: '账号并发排队超时',
  chat_errors: '连续失败',
  wasm_missing: '签名组件缺失',
  test: '测试告警',
}

const pad2 = n => (n < 10 ? `0${n}` : String(n))

/**
 * 本地时区的 `YYYY-MM-DD HH:mm:ss`。
 * 不用 toLocaleString：它的输出随 ICU / 系统区域设置变化（中文环境下是「2026/12/15 19:50:54」），
 * 告警文案与单测都不该被运行环境左右。非法入参回落到当前时间。
 */
export function formatAlertTime(value = new Date()) {
  let date
  try {
    date = value instanceof Date ? value : new Date(value)
  } catch {
    date = new Date()
  }
  const t = !date || Number.isNaN(date.getTime()) ? new Date() : date
  return `${t.getFullYear()}-${pad2(t.getMonth() + 1)}-${pad2(t.getDate())} ${pad2(t.getHours())}:${pad2(t.getMinutes())}:${pad2(t.getSeconds())}`
}

/** 从 details 的若干别名里取第一个非空值；全空返回 ''（对应那一行直接不输出）。 */
const pick = (details, keys) => {
  for (const key of keys) {
    const value = details?.[key]
    if (value !== undefined && value !== null && String(value).trim() !== '') return String(value).trim()
  }
  return ''
}

/** 数字类字段格式化：12 / 12.5 原样，非数字退回原字符串，空值返回 ''。 */
const numText = (value) => {
  if (value === undefined || value === null || value === '') return ''
  const n = Number(value)
  return Number.isFinite(n) ? String(n) : String(value)
}

const clampText = (text) => (text.length > MAX_TEXT_LENGTH ? `${text.slice(0, MAX_TEXT_LENGTH)}…` : text)

/** 未知事件的「附加信息」行：只带没被单独成行的字段，序列化失败就整行省略。 */
const extraFields = (info) => {
  const skip = new Set([
    'time', 'title', 'subject', 'account', 'email', 'accountName', 'name',
    'message', 'detail', 'error', 'model', 'modelLabel',
  ])
  const rest = {}
  for (const [key, value] of Object.entries(info)) if (!skip.has(key)) rest[key] = value
  if (!Object.keys(rest).length) return ''
  try {
    const json = JSON.stringify(rest)
    return json.length > 300 ? `${json.slice(0, 300)}…` : json
  } catch {
    return ''
  }
}

/**
 * 生成可读的中文告警正文。纯函数：同样的入参永远得到同样的文本（时间也由 details.time 决定）。
 * 支持 low_balance / quota_exhausted / chat_errors / wasm_missing / test，未知事件走通用格式。
 */
export function buildAlertText(event, details = {}) {
  const info = details && typeof details === 'object' ? details : {}
  const name = String(event ?? '').trim()
  const title = ALERT_TITLES[name] || '网关通知'
  const lines = [`【QwenWork 网关告警】${title}`]
  const push = (line) => { if (line) lines.push(line) }
  const account = pick(info, ['account', 'email', 'accountName', 'name'])
  const model = pick(info, ['model', 'modelLabel'])
  const time = formatAlertTime(info.time ?? new Date())

  switch (name) {
    case 'low_balance': {
      const remaining = numText(info.remaining)
      const threshold = numText(info.threshold)
      push(account && `账号：${account}`)
      push(model && `模型：${model}`)
      if (remaining) push(threshold ? `剩余额度：${remaining}（阈值 ${threshold}）` : `剩余额度：${remaining}`)
      else if (threshold) push(`告警阈值：${threshold}`)
      push('说明：可用额度已接近阈值，请及时补充账号或等待额度恢复')
      break
    }
    case 'quota_exhausted': {
      const remaining = numText(info.remaining)
      push(account && `账号：${account}`)
      push(model && `模型：${model}`)
      if (remaining) push(`剩余额度：${remaining}`)
      push('说明：额度已耗尽，该账号已从可用账号中剔除')
      break
    }
    case 'chat_errors': {
      const failures = numText(info.failures ?? info.count ?? info.failed)
      const lastError = pick(info, ['error', 'lastError', 'message', 'reason'])
      push(failures && `连续失败：${failures} 次`)
      push(model && `模型：${model}`)
      push(lastError && `最近错误：${lastError}`)
      push('说明：聊天请求连续失败，请检查上游状态或账号可用性')
      break
    }
    case 'account_breaker': {
      const failures = numText(info.failures)
      const lastError = pick(info, ['error', 'message', 'reason'])
      push(account && `账号：${account}`)
      push(failures && `连续认证失败：${failures} 次`)
      push(lastError && `最近错误：${lastError}`)
      push('说明：账号已自动熔断停用，请检查凭据后在控制台「账号」页人工重新启用')
      break
    }
    case 'queue_saturated': {
      push(model && `模型：${model}`)
      push(numText(info.waiters) && `当前排队：${numText(info.waiters)} 个请求`)
      push(numText(info.timeoutMs) && `排队上限：${numText(info.timeoutMs)} ms`)
      push('说明：所有可用账号并发已满，请求已返回 429 account_busy；请增加账号或调大 QW_ACCOUNT_MAX_CONCURRENCY')
      break
    }
    case 'wasm_missing': {
      push(account && `账号：${account}`)
      push('说明：未找到签名组件 qoder_auth_wasm_bg.wasm，授权与令牌刷新会失败，请重新部署完整包')
      push(pick(info, ['path', 'file']) && `期望路径：${pick(info, ['path', 'file'])}`)
      break
    }
    case 'test': {
      push('说明：这是一条测试告警，收到即表示 Webhook 配置可用')
      break
    }
    default: {
      const custom = pick(info, ['title', 'subject'])
      if (custom) lines[0] = `【QwenWork 网关告警】${custom}`
      push(name && `事件：${name}`)
      push(account && `账号：${account}`)
      push(pick(info, ['message', 'detail', 'error']) && `详情：${pick(info, ['message', 'detail', 'error'])}`)
      push(extraFields(info) && `附加信息：${extraFields(info)}`)
      break
    }
  }

  lines.push(`时间：${time}`)
  return clampText(lines.join('\n'))
}

/** 2xx 视为成功；兼容只给 status 的假响应（单测里很常见）。 */
function responseOk(response) {
  if (!response || typeof response !== 'object') return false
  if (typeof response.ok === 'boolean') return response.ok
  const status = Number(response.status)
  return Number.isFinite(status) && status >= 200 && status < 300
}

/**
 * 创建一个告警发送器。
 *   webhookUrl  机器人地址；空 → notify 一律返回 disabled，连请求都不发
 *   cooldownMs  同一 key 的冷却时长，默认 5 分钟
 *   now         时钟（注入后可在单测里拨动）
 *   fetchImpl   发请求的实现（默认全局 fetch）
 *   timeoutMs   单次请求超时，默认 5 秒；<= 0 表示不设超时
 *   onError     发送失败时的回调 (error, payload)，自身抛错也会被吞掉
 */
export function createAlerter({
  webhookUrl = '',
  cooldownMs = DEFAULT_COOLDOWN_MS,
  now = Date.now,
  fetchImpl = fetch,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  onError = null,
} = {}) {
  const url = String(webhookUrl ?? '').trim()
  // 非法冷却时长回落默认值：宁可少发，也别退化成「每次调用都发」
  const rawCooldown = Number(cooldownMs)
  const quietMs = Number.isFinite(rawCooldown) && rawCooldown > 0 ? rawCooldown : DEFAULT_COOLDOWN_MS
  const rawTimeout = Number(timeoutMs)
  const timeout = Number.isFinite(rawTimeout) ? rawTimeout : DEFAULT_TIMEOUT_MS

  /** 去重键 → 冷却截止时间戳（毫秒） */
  const cooling = new Map()
  /** 已发出、还没拿到结果的键：并发下同一件事也只发一次 */
  const inflight = new Set()

  // 调用方没给 key 时用「级别 + 首行」兜底：同一句告警仍然只发一次，
  // 不同告警又不会互相顶掉（一律用固定值当 key，会让五种告警只剩一种发得出去）。
  const dedupeKey = (key, level, text) => {
    const raw = String(key ?? '').trim()
    if (raw) return raw
    return `${String(level ?? '').trim() || 'warning'}:${text.split('\n')[0].slice(0, 80)}`
  }

  const reportError = (error, payload) => {
    if (typeof onError !== 'function') return
    try {
      onError(error, payload)
    } catch {
      // 告警是旁路：onError 自己炸了也不能影响调用方
    }
  }

  return {
    /**
     * 发一条告警。永不抛错。
     * @returns {Promise<{ sent: boolean, reason: 'sent'|'disabled'|'empty'|'cooldown'|'error' }>}
     */
    async notify(args = {}) {
      const { key = '', text = '', level = 'warning', data = null } = args && typeof args === 'object' ? args : {}
      if (!url) return { sent: false, reason: 'disabled' }

      const content = typeof text === 'string' ? text : String(text ?? '')
      if (!content.trim()) return { sent: false, reason: 'empty' }

      const id = dedupeKey(key, level, content)
      if ((cooling.get(id) || 0) > now()) return { sent: false, reason: 'cooldown' }
      if (inflight.has(id)) return { sent: false, reason: 'cooldown' }

      const ts = now()
      const payload = {
        msgtype: 'text',
        text: { content },
        key: String(key ?? '').trim() || id,
        level: String(level ?? '').trim() || 'warning',
        data: data ?? null,
        ts,
      }

      inflight.add(id)
      const controller = new AbortController()
      let timer = null
      if (timeout > 0) timer = setTimeout(() => controller.abort(), timeout)

      try {
        const response = await fetchImpl(url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
          signal: controller.signal,
        })
        if (!responseOk(response)) throw new Error(`Webhook 返回 HTTP ${response?.status ?? '未知'}`)
        cooling.set(id, ts + quietMs)
        return { sent: true, reason: REASON_SENT }
      } catch (error) {
        // 发不出去只记一笔，绝不让调用方拿到异常
        reportError(error, payload)
        return { sent: false, reason: 'error' }
      } finally {
        if (timer) clearTimeout(timer)
        inflight.delete(id)
      }
    },

    /** 清空冷却（例如后台改了告警配置、或手动「重发一次」）。 */
    reset() {
      cooling.clear()
      inflight.clear()
    },

    /** 当前仍在冷却的 key 列表；过期的顺手清掉，诊断时不会看到一堆死记录。 */
    state() {
      const t = now()
      const alive = []
      for (const [key, until] of cooling) {
        if (until > t) alive.push(key)
        else cooling.delete(key)
      }
      return alive
    },
  }
}