import { randomBytes, randomUUID, createHash } from 'node:crypto'
import { ACCOUNT_PATH, CLIENT_ID, REDIRECT_URI, GATEWAY, REFRESH_PATH, clientHeaders } from './constants.mjs'
import { abortSignal, jsonResponse, ProviderError } from './errors.mjs'

const isoTime = value => typeof value === 'number' ? value : typeof value === 'string' ? Date.parse(value) || 0 : 0
function expiry(data, prefix = '', now = Date.now()) {
  const absolute = isoTime(data[`${prefix}expires_at`])
  const relative = data[`${prefix}expires_in`]
  return absolute || (Number.isFinite(relative) && relative > 0 ? now + relative * 1000 : 0)
}

export function startLogin(runtime, origin) {
  const verifier = randomBytes(48).toString('base64url')
  const challenge = createHash('sha256').update(verifier).digest('base64url')
  const nonce = randomUUID()
  const machineId = randomUUID()
  const query = new URLSearchParams({ challenge, challenge_method: 'S256', nonce, machine_id: machineId, client_id: CLIENT_ID, redirect_uri: REDIRECT_URI })
  const base = origin || GATEWAY
  return { verifier, challenge, nonce, machineId, runtime, origin: base, url: `${base}/device/selectAccounts?${query}` }
}

export async function pollLogin(flow, { fetchImpl = fetch, signal } = {}) {
  const query = new URLSearchParams({ nonce: flow.nonce, verifier: flow.verifier, challenge_method: 'S256' })
  const response = await fetchImpl(`${flow.origin || GATEWAY}/api/v1/deviceToken/poll?${query}`, { method: 'GET', headers: clientHeaders(flow.runtime), signal: abortSignal(signal), redirect: 'error' })
  if (response.status === 404) return null
  const data = await jsonResponse(response)
  if (!data?.token) return null
  if (typeof data.token !== 'string' || (data.nonce !== undefined && data.nonce !== flow.nonce) || (data.code_challenge !== undefined && data.code_challenge !== flow.challenge)) throw new ProviderError('授权响应与本次登录不匹配，请重新授权', 401, 'authentication_error')
  return data
}

const delay = (ms, signal) => new Promise((resolve, reject) => {
  signal?.throwIfAborted()
  const cleanup = () => signal?.removeEventListener('abort', stop)
  const timer = setTimeout(() => { cleanup(); resolve() }, ms)
  const stop = () => { clearTimeout(timer); cleanup(); reject(signal.reason) }
  signal?.addEventListener('abort', stop, { once: true })
})

export async function waitForLogin(flow, { fetchImpl = fetch, sleep = delay, timeout = 300000, interval = 1500, now = Date.now, signal } = {}) {
  const deadline = now() + timeout
  while (now() < deadline) {
    signal?.throwIfAborted()
    const tokens = await pollLogin(flow, { fetchImpl, signal })
    if (tokens) return tokens
    await sleep(interval, signal)
  }
  throw new ProviderError('浏览器授权超时，请重新点击登录生成新链接', 408, 'authentication_error')
}

export async function getAccount(auth, runtime, { fetchImpl = fetch, signal, origin } = {}) {
  if (!auth?.access) throw new ProviderError('请先登录千问办公插件', 401, 'authentication_error')
  // daily 环境的 token 只在 daily 栈有效，取账号信息也必须打 daily
  const base = origin || auth?.origin || GATEWAY
  const response = await fetchImpl(base + ACCOUNT_PATH, { headers: { ...clientHeaders(runtime), Authorization: `Bearer ${auth.access}` }, signal: abortSignal(signal), redirect: 'error' })
  const data = await jsonResponse(response)
  if (!data || typeof data !== 'object') throw new ProviderError('千问办公返回了无效账号信息')
  return data
}

/**
 * 从 access token 的 JWT 载荷里取身份。
 * 这是「wasm 签名必须匹配」的那份身份：上游会用 token 的 user_id/sub 校验签名里的 uid，
 * 所以 uid 一旦和 token 不一致就会 403 User identity could not be verified。
 */
export function identityFromAccess(access) {
  try {
    const payload = JSON.parse(Buffer.from(String(access).split('.')[1].replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8'))
    return {
      uid: String(payload.user_id || payload.sub || ''),
      email: typeof payload.email === 'string' ? payload.email : '',
      name: typeof payload.name === 'string' ? payload.name : (typeof payload.username === 'string' ? payload.username : ''),
      // 企业身份：is_biz=true 时 token 属于某个企业的某个团队，套餐/积分也走企业账本
      isBiz: payload.is_biz === true,
      orgId: String(payload.biz_org_id || payload.org_id || ''),
      teamId: String(payload.biz_team_id || payload.team_id || ''),
    }
  } catch { return { uid: '', email: '', name: '', isBiz: false, orgId: '', teamId: '' } }
}
function jwtUser(access) {
  const claim = identityFromAccess(access)
  return { id: claim.uid || undefined, email: claim.email, name: claim.name }
}

export function authFromTokens(tokens, previous = {}, now = Date.now()) {
  const access = tokens.device_token ?? tokens.token ?? tokens.access_token
  if (typeof access !== 'string' || !access || typeof tokens.refresh_token !== 'string' || !tokens.refresh_token) throw new ProviderError('授权响应缺少访问令牌或刷新令牌', 401, 'authentication_error')
  const accessExpires = expiry(tokens, '', now)
  const refreshExpires = expiry(tokens, 'refresh_token_', now)
  const dates = [accessExpires, refreshExpires].filter(value => value > 0)
  return { ...previous, type: 'oauth', access, refresh: tokens.refresh_token, expires: dates.length ? Math.min(...dates) : 0, accessExpires, refreshExpires }
}

export async function finishLogin(flow, tokens, options = {}) {
  const auth = authFromTokens(tokens, { machineId: flow.machineId })
  let context = {}
  try {
    context = await getAccount(auth, flow.runtime, { ...options, origin: flow.origin })
  } catch (error) {
    // 取账号信息失败不要整个授权作废：token 已经拿到了，uid/email 从 JWT 里兜底
    if (!(error?.status === 401 || error?.status === 403 || /INVALID_TOKEN|User not authenticated/i.test(String(error?.message || '')))) throw error
    context = { user: jwtUser(auth.access) }
  }
  const user = context.user ?? {}
  // 身份以 token 的 JWT 为准：上游推理校验的是签名里的 uid 与 token 的身份是否一致
  const claim = identityFromAccess(auth.access)
  const uid = String(claim.uid || user.id || user.uid || tokens.user_id || '')
  if (!uid) throw new ProviderError('千问办公未返回账号标识，未保存本次授权', 502)
  const email = claim.email || (typeof user.email === 'string' ? user.email : '')
  const origin = flow.origin && flow.origin !== GATEWAY ? flow.origin : undefined
  return { ...auth, origin, uid, accountId: email || uid, email, name: String(user.name ?? user.username ?? tokens.user_name ?? ''), organizationId: String(user.organization_id ?? user.orgId ?? ''), plan: context.plan?.name ?? '' }
}

export async function renewAuth(auth, runtime, { fetchImpl = fetch, signal, identity } = {}) {
  const REFRESH_BASE = auth?.origin || GATEWAY
  if (!auth?.refresh) throw Object.assign(new ProviderError('插件缺少刷新令牌，请重新授权', 401, 'authentication_error'), { signIn: 'expired' })
  try {
    // 账号被固定到企业身份时，刷新也要指定 target/team_id，否则换回来的是个人身份 token
    const scope = identity?.target === 'biz' && identity.teamId
      ? { target: 'biz', team_id: identity.teamId }
      : { target: 'c' }
    const response = await fetchImpl(REFRESH_BASE + REFRESH_PATH, { method: 'POST', headers: { ...clientHeaders(runtime), 'Content-Type': 'application/json' }, body: JSON.stringify({ refresh_token: auth.refresh, ...scope }), signal: abortSignal(signal), redirect: 'error' })
    const next = authFromTokens(await jsonResponse(response), auth)
    // 刷新后的 token 可能换了身份主体（实测 deviceToken/refresh 会给出不同的 sub）：
    // 不跟着更新，后续签名就会继续用旧 uid，上游直接 403；这里让账号身份跟 token 对齐。
    const claim = identityFromAccess(next.access)
    if (claim.uid) next.uid = claim.uid
    if (claim.email) next.email = claim.email
    if (claim.name && !next.name) next.name = claim.name
    return next
  } catch (error) {
    if (error.status === 401 || error.status === 403 || /invalid.?grant/i.test(error.message)) error.signIn = 'expired'
    throw error
  }
}

/**
 * 切换到某个身份：个人（target='c'）或企业某个团队（target='biz' + teamId）。
 * 企业身份拿到的 token 是 is_biz=true，account-context 会返回企业套餐与企业积分账本。
 */
export async function switchIdentity(auth, runtime, { target = 'c', teamId = '', fetchImpl = fetch, signal, origin } = {}) {
  if (!auth?.access) throw new ProviderError('请先登录千问办公插件', 401, 'authentication_error')
  if (target === 'biz' && !teamId) throw new ProviderError('切换企业身份需要团队 id', 400)
  const base = origin || auth?.origin || GATEWAY
  const body = target === 'biz' ? { target: 'biz', team_id: teamId } : { target: 'c' }
  const response = await fetchImpl(base + '/api/v1/adapter/auth/switch', {
    method: 'POST',
    headers: { ...clientHeaders(runtime), Accept: 'application/json', 'Content-Type': 'application/json', Authorization: `Bearer ${auth.access}` },
    body: JSON.stringify(body),
    signal: abortSignal(signal),
    redirect: 'error',
  })
  const data = await jsonResponse(response)
  const payload = data?.data && typeof data.data === 'object' ? data.data : data
  const access = payload?.access_token ?? payload?.token
  if (typeof access !== 'string' || !access) throw new ProviderError('切换身份失败：上游没有返回访问令牌', 502)
  const identity = payload?.identity && typeof payload.identity === 'object' ? payload.identity : null
  return {
    access,
    expiresAt: typeof payload?.expires_at === 'string' ? Date.parse(payload.expires_at) || 0 : 0,
    target: identity?.org_type ? 'biz' : 'c',
    orgId: typeof identity?.org_id === 'string' ? identity.org_id : '',
    teamId: typeof identity?.team_id === 'string' ? identity.team_id : teamId,
  }
}

export function quotaForMagpie(context, auth) {
  const quota = context.quota
  if (!quota || typeof quota.remaining !== 'number' || !Number.isFinite(quota.remaining)) return { error: '千问办公未返回积分余额', signIn: 'kept' }
  const remaining = quota.remaining
  const exceeded = quota.exceeded === true || remaining <= 0
  const display = `剩余 ${remaining.toLocaleString('en-US', { maximumFractionDigits: 4 })} 积分`
  const total = quota.total
  const used = quota.used
  const known = Number.isFinite(total) && total > 0 && Number.isFinite(used)
  const windows = known ? [{ name: '办公积分', used: exceeded ? 100 : Math.max(0, used / total * 100), amount: used, limit: total, unit: 'credits', display }]
    : exceeded ? [{ name: '办公积分已用尽', used: 100, display }]
      : []
  return { plan: String(context.plan?.name ?? auth.plan ?? '千问办公'), user: auth.email || auth.name || auth.uid, balance: display, windows, signIn: 'kept' }
}

/** 从 access token 的 JWT 载荷里取组织 id（biz_org_id / org_id / organization_id） */
export function organizationIdFromAccess(access) {
  try {
    const part = String(access || '').split('.')[1]
    if (!part) return ''
    const payload = JSON.parse(Buffer.from(part, 'base64url').toString('utf8'))
    for (const key of ['biz_org_id', 'org_id', 'organization_id']) {
      if (typeof payload[key] === 'string' && payload[key]) return payload[key]
    }
    return ''
  } catch { return '' }
}

/**
 * 账号绑定的「身份列表」：个人身份（'c'）+ 各企业组织/团队（'biz'）。
 * 面板需要它来解释「为什么选了企业，套餐还是个人免费版」：
 * 企业身份在，但 status 是 frozen / has_active_plan=false 时，上游只会给个人套餐与个人积分。
 */
export async function fetchIdentities(auth, runtime, { fetchImpl = fetch, signal, origin } = {}) {
  if (!auth?.access) return { ok: false, identities: [] }
  const base = origin || auth?.origin || GATEWAY
  try {
    const response = await fetchImpl(base + '/api/v1/adapter/auth/identities', { headers: { ...clientHeaders(runtime), Authorization: `Bearer ${auth.access}` }, signal: abortSignal(signal), redirect: 'error' })
    if (!response.ok) return { ok: false, identities: [] }
    const data = await jsonResponse(response)
    const list = Array.isArray(data?.identities) ? data.identities : []
    return {
      ok: true,
      identities: list.slice(0, 20).map(item => ({
        orgId: String(item.org_id ?? ''),
        teamId: String(item.team_id ?? ''),
        orgName: String(item.org_name ?? ''),
        teamName: String(item.team_name ?? ''),
        orgType: String(item.org_type ?? ''),
        status: String(item.status ?? ''),
        orgStatus: String(item.org_status ?? ''),
        hasActivePlan: item.has_active_plan === true,
        pendingSeat: item.has_pending_seat_request === true,
      })).filter(item => item.orgId || item.teamId),
    }
  } catch { return { ok: false, identities: [] } }
}
