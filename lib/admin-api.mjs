// 管理 API（/admin/api/*）：路由表 + 每个路由一个处理函数，依赖全部走 ctx 注入。
// 分发顺序：公开路由 → 登录态校验 → viewer 只读门禁 → 初始密码强制改密门禁 → 静态路由表 → 动态路由（媒体画廊）。
import { existsSync, readFileSync } from 'node:fs'
import { readJsonLimited } from './errors.mjs'
import { hasJson, queryLogs, countLogs } from './store.mjs'
import { isModelUnavailableError, recordModelResult } from './affinity.mjs'
import { resetAccountCircuit } from './breaker.mjs'
import { apiKeyMeta, maskApiKey } from './keyhash.mjs'
import { qrSvg } from './qr.mjs'

const SELF_SERVICE = new Set(['logout', 'password', 'totp/setup', 'totp/enable', 'totp/disable'])

export function createAdminApi(ctx) {
  const {
    APP_VERSION,
    CHAT_LIVE_FILE,
    CHAT_OVERLAY_FILE,
    DEFAULT_SETTINGS,
    GATEWAY,
    HOST,
    LOG_FILE,
    PORT,
    ProviderError,
    SETTINGS_LIMITS,
    accountForMediaTask,
    acquireAccount,
    accountFailure,
    accountSuccess,
    alertLatest,
    applyAccess,
    buildChatOverlayEntry,
    buildImageParameters,
    buildMusicParameters,
    buildVideoParameters,
    catalogInfo,
    catalogSnapshot,
    chatModelEntries,
    chatResponse,
    claimAccount,
    clientHeaders,
    clientIp,
    ensureDevice,
    fail,
    flushLogs,
    fetchMediaTask,
    finishLogin,
    flows,
    generateSecret,
    inflight,
    isMediaSupported,
    json,
    listMediaModels,
    listPublicModels,
    loadChatOverlay,
    log,
    logIndex,
    loginGuard,
    mediaChannelFor,
    mediaErrorBody,
    mediaGallery,
    mediaModelEntries,
    normalizeSettings,
    notifyAlert,
    organizationIdFromAccess,
    otpauthUrl,
    panelUsers,
    pendingTotp,
    pollLogin,
    prepareQwenworkInfer,
    publicAccount,
    publicBranding,
    randomBytes,
    randomUUID,
    readBody,
    redact,
    redeem,
    refreshAccount,
    reloadChatCatalog,
    rememberMediaTask,
    resolveChain,
    resolveImageEditEndpoint,
    resolveMediaModel,
    resolveModel,
    resolveVideoModel,
    rotateFingerprint,
    runChatProbe,
    runtimeInfo,
    saveChatOverlay,
    saveModelFallbacks,
    saveState,
    shortAccountId,
    sleep,
    startLogin,
    state,
    submitMediaTask,
    switchIdentity,
    syncChatModes,
    verifyTotp,
    withMediaAccount,
  } = ctx

  const routes = new Map()
  const route = (method, action, handler, { public: isPublic = false } = {}) => {
    routes.set(`${method} ${action}`, { public: isPublic, handler })
  }

  // ======================= 无需登录的三个端点 =======================

  route('POST', 'login', async ({ req, res }) => {
    const ip = clientIp(req)
    const locked = loginGuard.check(ip)
    if (locked) return json(res, 429, { error: `登录失败次数过多，请 ${locked.retryAfterSec} 秒后再试`, retryAfterSec: locked.retryAfterSec })
    const { username, password, totp } = await readBody(req, 64 * 1024)
    const user = panelUsers.authenticate(username, password)
    if (!user) {
      loginGuard.fail(ip)
      await sleep(300)
      return json(res, 401, { error: '用户名或密码不正确' })
    }
    // 已开启两步验证的账号必须带一次性验证码（±1 个时间步容错）
    if (user.totpSecret) {
      if (!totp) {
        loginGuard.fail(ip)
        await sleep(300)
        return json(res, 401, { error: '该账号已开启两步验证，请输入 6 位验证码', code: 'totp_required', totpRequired: true })
      }
      if (!verifyTotp(user.totpSecret, String(totp).trim())) {
        loginGuard.fail(ip)
        await sleep(300)
        return json(res, 401, { error: '两步验证码不正确或已过期', code: 'totp_invalid', totpRequired: true })
      }
    }
    loginGuard.success(ip)
    return json(res, 200, {
      ok: true, token: panelUsers.issue(user), expiresIn: Math.floor(panelUsers.ttlMs / 1000),
      username: user.username,
      mustChangePassword: panelUsers.requiresPasswordChange(user),
      totpEnabled: Boolean(user.totpSecret),
    })
  }, { public: true })

  route('GET', 'session', async ({ res, bearer }) => {
    const current = panelUsers.check(bearer)
    return json(res, 200, {
      ok: Boolean(current),
      username: current?.user?.username || '',
      totpEnabled: Boolean(current?.user?.totpSecret),
      mustChangePassword: current ? panelUsers.requiresPasswordChange(current.user) : false,
    })
  }, { public: true })

  // 品牌信息：登录页也要显示自定义系统名称，所以公开（只有名字/链接，无任何凭据）
  route('GET', 'branding', async ({ res }) => json(res, 200, {
    branding: publicBranding(state.settings), version: APP_VERSION,
  }), { public: true })

  // ======================= 自助操作（任何角色） =======================

  route('POST', 'logout', async ({ res, bearer }) => {
    panelUsers.revoke(bearer)
    return json(res, 200, { ok: true })
  })

  route('POST', 'password', async ({ req, res, session }) => {
    const { current, next } = await readBody(req, 64 * 1024)
    if (!panelUsers.verifyPassword(session.user, current)) return json(res, 400, { error: '当前密码不正确' })
    if (!next || String(next).length < 6) return json(res, 400, { error: '新密码至少 6 位' })
    if (String(next) === panelUsers.defaultPassword) return json(res, 400, { error: '新密码不能与初始密码相同' })
    panelUsers.update(session.userId, { password: String(next) })
    const refreshed = panelUsers.findById(session.userId)
    return json(res, 200, {
      ok: true, token: panelUsers.issue(refreshed),
      mustChangePassword: false, username: refreshed.username,
    })
  })

  route('POST', 'totp/setup', async ({ res, session }) => {
    const secret = generateSecret()
    pendingTotp.set(session.userId, secret)
    const issuer = normalizeSettings(state.settings).systemName || 'QwenWorkToApi'
    const url = otpauthUrl({ issuer, account: session.user.username, secret })
    return json(res, 200, {
      ok: true,
      secret,
      url,
      // 二维码内容就是上面的 otpauth:// 链接：直接用验证器 App 扫码绑定
      qrSvg: qrSvg(url, { ecLevel: 'M', title: '两步验证绑定二维码' }),
      digits: 6, step: 30,
      hint: '用验证器 App 扫描二维码（或手动输入密钥）后，输入当前 6 位验证码完成启用',
    })
  })

  route('POST', 'totp/enable', async ({ req, res, session }) => {
    const { code } = await readBody(req, 64 * 1024)
    const secret = pendingTotp.get(session.userId)
    if (!secret) return json(res, 400, { error: '绑定已过期，请重新获取密钥' })
    if (!verifyTotp(secret, String(code || '').trim())) return json(res, 400, { error: '验证码不正确，请确认设备时间准确后重试' })
    panelUsers.setTotp(session.userId, secret)
    pendingTotp.delete(session.userId)
    return json(res, 200, { ok: true, totpEnabled: true })
  })

  route('POST', 'totp/disable', async ({ req, res, session }) => {
    const { password, code } = await readBody(req, 64 * 1024)
    if (!panelUsers.verifyPassword(session.user, password)) return json(res, 400, { error: '密码不正确' })
    if (session.user.totpSecret && !verifyTotp(session.user.totpSecret, String(code || '').trim())) {
      return json(res, 400, { error: '需要输入当前两步验证码', code: 'totp_required' })
    }
    panelUsers.setTotp(session.userId, '')
    return json(res, 200, { ok: true, totpEnabled: false })
  })

  // ======================= 总览与账号 =======================

  route('GET', 'state', async ({ res }) => {
    const rt = runtimeInfo()
    return json(res, 200, {
      runtime: { ok: rt.ok, error: rt.error, version: rt.version, releaseVersion: rt.releaseVersion, sha256: rt.sha256, bytes: rt.bytes, wasmPath: rt.wasmPath },
      accounts: state.accounts.map(publicAccount),
      keys: state.keys.map(k => {
        const { keyHash, ...safe } = k
        return { ...safe, key: maskApiKey(safe) }
      }),
      modelMatrix: state.modelMatrix || {},
      models: listPublicModels().map(({ id, upstream, canonical, model }) => ({
        id, upstream, canonical, name: model.name ?? id, limit: model.limit,
        price: model.price, frontier: model.frontier, default: model.default,
        vision: model.vision, efforts: model.efforts, format: model.format,
      })),
      catalog: catalogInfo(),
      settings: publicBranding(state.settings),
      stats: {
        accounts: state.accounts.length,
        usable: state.accounts.filter(a => a.status === 'ok').length,
        remaining: state.accounts.reduce((s, a) => s + (a.quota?.remaining ?? 0), 0),
        requests: state.keys.reduce((s, k) => s + (k.requests ?? 0), 0),
      },
      version: APP_VERSION,
    })
  })

  route('POST', 'login/start', async ({ req, res }) => {
    const rt = runtimeInfo()
    if (!rt.ok) return json(res, 400, { error: rt.error })
    // origin 可选：'daily' 走 daily.gateway.qwenwork.cn（那个环境有每日领取接口）
    const body = await readBody(req).catch(() => ({}))
    const origin = body?.origin === 'daily'
      ? (process.env.QWENWORK_DAILY_ORIGIN || 'https://daily.gateway.qwenwork.cn')
      : undefined
    const flow = startLogin(rt, origin)
    const id = randomUUID()
    flows.set(id, { flow, createdAt: Date.now() })
    return json(res, 200, { flowId: id, url: flow.url, origin: flow.origin || null, expiresIn: 300 })
  })

  route('GET', 'login/poll', async ({ res, url }) => {
    const id = url.searchParams.get('flowId')
    const item = flows.get(id)
    if (!item) return json(res, 404, { error: '授权流程不存在或已过期' })
    if (Date.now() - item.createdAt > 10 * 60 * 1000) { flows.delete(id); return json(res, 408, { error: '授权超时，请重新生成链接' }) }
    const tokens = await pollLogin(item.flow)
    if (!tokens) return json(res, 200, { status: 'pending' })
    const auth = await finishLogin(item.flow, tokens)
    flows.delete(id)
    let acc = state.accounts.find(a => a.uid === auth.uid)
    if (!acc) {
      acc = { id: randomUUID(), createdAt: Date.now() }
      state.accounts.push(acc)
    }
    Object.assign(acc, auth, { status: 'ok' })
    // daily 环境授权的号：领取要回 daily 打（prod 没有那条路由）
    if (item.flow.origin && item.flow.origin !== GATEWAY) {
      acc.claimOrigin = item.flow.origin
      acc.claimOnly = true
    }
    ensureDevice(acc)
    saveState()
    await refreshAccount(acc, { force: true }).catch(() => {})
    log({ type: 'login', account: acc.email || acc.uid })
    return json(res, 200, { status: 'ok', account: publicAccount(acc) })
  })

  route('POST', 'account/refresh', async ({ req, res }) => {
    const { id } = await readBody(req)
    const acc = state.accounts.find(a => a.id === id)
    if (!acc) return json(res, 404, { error: '账号不存在' })
    await refreshAccount(acc, { force: true })
    return json(res, 200, { account: publicAccount(acc) })
  })

  // 熔断停用后的唯一恢复入口：人工确认凭据已修复，再重新放回号池；
  // 同时清掉该账号的模型禁用记录，避免刚启用就被旧矩阵挡住。
  route('POST', 'account/enable', async ({ req, res }) => {
    const { id } = await readBody(req)
    const acc = state.accounts.find(a => a.id === id)
    if (!acc) return json(res, 404, { error: '账号不存在' })
    resetAccountCircuit(acc)
    if (state.modelMatrix) delete state.modelMatrix[id]
    saveState()
    log({ type: 'account_enabled', account: shortAccountId(acc) })
    return json(res, 200, { ok: true, account: publicAccount(acc) })
  })

  route('POST', 'account/claim', async ({ req, res }) => {
    const { id } = await readBody(req)
    const acc = state.accounts.find(a => a.id === id)
    if (!acc) return json(res, 404, { error: '账号不存在' })
    const r = await claimAccount(acc, { force: true })
    saveState()
    return json(res, 200, { ok: r.ok, claim: r, account: publicAccount(acc) })
  })

  // 兑换码：上游 redeem 接口只支持「账号 token + {code}」，body 形状尚未在 prod 实测到 200，
  // 因此原样回传上游 data/message，成不成功以 ok/status 为准，不在这里猜测语义。
  route('POST', 'account/redeem', async ({ req, res }) => {
    const { id, code } = await readBody(req)
    const acc = state.accounts.find(a => a.id === id)
    if (!acc) return json(res, 404, { error: '账号不存在' })
    const value = String(code || '').trim()
    if (!value) return json(res, 400, { error: '缺少兑换码' })
    const r = await redeem(acc, value)
    log({ type: 'redeem', account: shortAccountId(acc), ok: r.ok, status: r.status ?? 0, message: r.message || '' })
    if (r.ok) {
      // 兑换会改变余额：后台刷新一次，面板无需等下一次定时刷新
      refreshAccount(acc).catch(() => {})
    }
    return json(res, r.ok ? 200 : (r.status && r.status >= 400 ? r.status : 502), r)
  })

  route('POST', 'account/fingerprint', async ({ req, res }) => {
    const { id } = await readBody(req)
    const acc = state.accounts.find(a => a.id === id)
    if (!acc) return json(res, 404, { error: '账号不存在' })
    rotateFingerprint(acc)
    saveState()
    log({ type: 'fingerprint', account: acc.email || acc.uid, rot: acc.fpRotated })
    return json(res, 200, { ok: true, account: publicAccount(acc) })
  })

  // 企业版组织：设置账号的 organizationId（空 = 自动用 token 里的 biz_org_id）
  // 说明：desktop 的“切换组织”走 /auth/oauth/switch（需要浏览器重新授权），
  // 网关只能把组织 id 写进签名材料；要换到另一个组织得有那个组织的授权账号。
  route('POST', 'account/organization', async ({ req, res }) => {
    const { id, organizationId } = await readBody(req)
    const acc = state.accounts.find(a => a.id === id)
    if (!acc) return json(res, 404, { error: '账号不存在' })
    const next = String(organizationId ?? '').trim()
    acc.organizationId = next || organizationIdFromAccess(acc.access)
    saveState()
    return json(res, 200, { ok: true, organizationId: acc.organizationId, account: publicAccount(acc) })
  })

  // 切换身份：个人（target='c'）或企业某个团队（target='biz' + teamId）。
  // 企业身份下 account-context 返回企业套餐与企业积分账本；个人身份则是个人的。
  route('POST', 'account/identity', async ({ req, res }) => {
    const { id, target = 'c', teamId = '' } = await readBody(req)
    const acc = state.accounts.find(a => a.id === id)
    if (!acc) return json(res, 404, { error: '账号不存在' })
    const rt = runtimeInfo()
    if (!rt.ok) return json(res, 503, { error: rt.error })
    const wantBiz = target === 'biz'
    if (wantBiz) {
      const known = (acc.identities || []).find(i => i.teamId === teamId && i.orgType === 'enterprise')
      if (!known) return json(res, 400, { error: '这个团队不在账号的企业身份列表里，先刷新账号' })
      if (known.status !== 'active') return json(res, 400, { error: `企业身份状态是 ${known.status}（未激活），切换过去也用不了` })
    }
    let sw
    try {
      sw = await switchIdentity(acc, rt, { target: wantBiz ? 'biz' : 'c', teamId })
    } catch (error) {
      const e = error instanceof ProviderError ? error : new ProviderError(redact(error.message || '切换身份失败'), 502)
      log({ type: 'identity_switch', account: shortAccountId(acc), target: wantBiz ? 'biz' : 'c', ok: false, err: e.message })
      return json(res, e.status || 502, { error: e.message })
    }
    applyAccess(acc, sw.access)
    acc.identity = wantBiz ? { target: 'biz', teamId: sw.teamId || teamId } : { target: 'c' }
    const known = (acc.identities || []).find(i => i.teamId === acc.identity.teamId)
    if (known) acc.identity.orgName = known.orgName || known.teamName || ''
    // 切完立刻按新身份刷新，让 plan/积分/钱包都换成新身份的
    await refreshAccount(acc).catch(() => {})
    saveState()
    log({ type: 'identity_switch', account: shortAccountId(acc), target: acc.identity.target, org: acc.identity.orgName || '', plan: acc.plan, ok: true })
    return json(res, 200, { ok: true, account: publicAccount(acc) })
  })

  route('POST', 'account/delete', async ({ req, res }) => {
    const { id } = await readBody(req)
    state.accounts = state.accounts.filter(a => a.id !== id)
    if (state.modelMatrix) delete state.modelMatrix[id]
    saveState()
    return json(res, 200, { ok: true })
  })

  // ======================= API Key =======================

  route('POST', 'keys', async ({ req, res, session }) => {
    const body = await readBody(req)
    const { name, disabled, id } = body
    if (id) {
      const k = state.keys.find(x => x.id === id)
      if (!k) return json(res, 404, { error: '令牌不存在' })
      if (typeof disabled === 'boolean') k.disabled = disabled
      if (typeof name === 'string' && name) k.name = name
      saveState()
      log({ type: 'key_updated', by: session.user.username, id: k.id, name: k.name, disabled: k.disabled })
      return json(res, 200, { ok: true })
    }
    const key = 'sk-qw-' + randomBytes(24).toString('hex')
    const item = {
      id: randomUUID(), name: name || '默认令牌', ...apiKeyMeta(key), createdAt: Date.now(), requests: 0, disabled: false,
    }
    state.keys.push(item)
    saveState()
    log({ type: 'key_created', by: session.user.username, id: item.id, name: item.name })
    const { keyHash, ...safe } = item
    return json(res, 200, { key, item: { ...safe, key: maskApiKey(safe) } })
  })

  route('POST', 'keys/delete', async ({ req, res, session }) => {
    const { id } = await readBody(req)
    const removed = state.keys.find(k => k.id === id)
    state.keys = state.keys.filter(k => k.id !== id)
    saveState()
    log({ type: 'key_deleted', by: session.user.username, id, name: removed?.name || '' })
    return json(res, 200, { ok: true })
  })

  // 轮换 Key：生成新密钥替换旧密钥（旧 Key 立即失效）
  route('POST', 'keys/rotate', async ({ req, res, session }) => {
    const body = await readBody(req)
    const k = state.keys.find(x => x.id === body.id)
    if (!k) return json(res, 404, { error: '令牌不存在' })
    const key = 'sk-qw-' + randomBytes(24).toString('hex')
    Object.assign(k, apiKeyMeta(key))
    k.rotatedAt = Date.now()
    saveState()
    log({ type: 'key_rotated', by: session.user.username, id: k.id, name: k.name })
    const { keyHash, ...safe } = k
    return json(res, 200, { ok: true, key, item: { ...safe, key: maskApiKey(safe) } })
  })

  // ======================= 日志 / 统计 / 用量 =======================

  route('GET', 'logs', async ({ res, url }) => {
    // 走增量索引的环形缓冲：不再为了取最后 N 行而读整份日志
    const rawN = Number(url.searchParams.get('n') ?? 100)
    const n = Number.isFinite(rawN) ? Math.min(Math.max(Math.trunc(rawN), 1), 1000) : 100
    await flushLogs()
    logIndex.refresh()
    return json(res, 200, { logs: logIndex.recentLogs(n) })
  })

  // SQLite 日志归档查询（按天分区，替代被轮转丢弃的历史）
  route('GET', 'logs/archive', async ({ res, url }) => {
    const day = String(url.searchParams.get('day') || '').trim()
    const since = Number(url.searchParams.get('since') || 0) || 0
    const until = Number(url.searchParams.get('until') || 0) || 0
    const rawLimit = Number(url.searchParams.get('limit') ?? 200)
    const limit = Number.isFinite(rawLimit) ? Math.min(Math.max(Math.trunc(rawLimit), 1), 1000) : 200
    await flushLogs()
    return json(res, 200, { logs: queryLogs({ day, since, until, limit }), total: countLogs() })
  })

  route('GET', 'stats', async ({ res }) => {
    // 近 24h 按小时 / 按模型 / 按账号 + 今日汇总（与用量页同一口径，含媒体请求）
    await flushLogs()
    logIndex.refresh()
    return json(res, 200, logIndex.stats())
  })

  route('POST', 'bulk', async ({ req, res }) => {
    // 批量：全部刷新余额 / 全部领取每日积分（面板不要为每个号发一次请求）
    const { op } = await readBody(req)
    if (!['refresh', 'claim'].includes(op)) return json(res, 400, { error: '未知操作' })
    const out = []
    for (const acc of state.accounts) {
      try {
        if (op === 'refresh') await refreshAccount(acc, { force: true })
        else await claimAccount(acc, { force: true })
        out.push({ id: acc.id, email: acc.email || acc.uid, ok: true })
      } catch (e) {
        out.push({ id: acc.id, email: acc.email || acc.uid, ok: false, error: redact(e.message) })
      }
    }
    saveState()
    return json(res, 200, { ok: true, results: out })
  })

  route('GET', 'usage', async ({ res, url }) => {
    // 近 N 天用量：聚合逻辑在 lib/logindex.mjs（增量索引，输出与 lib/usage.mjs 一致）
    const rawDays = Number(url.searchParams.get('days') ?? 7)
    const days = Number.isFinite(rawDays) ? Math.min(Math.max(Math.trunc(rawDays), 1), 30) : 7
    await flushLogs()
    logIndex.refresh()
    const data = logIndex.usage({ days })
    return json(res, 200, data)
  })

  // ======================= 媒体产物画廊（列表 + 动态路由） =======================

  route('GET', 'media/gallery', async ({ res, url }) => {
    const type = url.searchParams.get('type') || ''
    const limit = Number(url.searchParams.get('limit') ?? 60)
    return json(res, 200, { items: mediaGallery.list({ type, limit }), total: mediaGallery.items.length })
  })

  const dynamicRoutes = [
    {
      method: 'GET',
      pattern: action => (
        action.startsWith('media/gallery/') && action.endsWith('/file')
          ? { id: action.slice('media/gallery/'.length, -'/file'.length) }
          : null
      ),
      handler: async ({ res, params }) => {
        const item = mediaGallery.get(params.id)
        if (!item) return fail(res, 404, '产物不存在或已被删除', 'not_found')
        const file = mediaGallery.filePath(item)
        if (file && existsSync(file)) {
          const body = readFileSync(file)
          res.writeHead(200, {
            'Content-Type': item.mime || 'application/octet-stream',
            'Content-Length': body.length,
            'Cache-Control': 'private, max-age=3600',
          })
          return res.end(body)
        }
        // 本地没落盘（超限/下载失败/已过期）时回源，链接失效就 404，前端会提示
        res.writeHead(302, { Location: item.url, 'Cache-Control': 'no-store' })
        return res.end()
      },
    },
    {
      method: 'DELETE',
      pattern: action => (action.startsWith('media/gallery/') ? { id: action.slice('media/gallery/'.length) } : null),
      handler: async ({ res, session, params }) => {
        if (!mediaGallery.remove(params.id)) return fail(res, 404, '产物不存在', 'not_found')
        log({ type: 'media_gallery_deleted', by: session.user.username, id: params.id })
        return json(res, 200, { ok: true })
      },
    },
  ]

  // ======================= 模型降级链 =======================

  route('GET', 'fallbacks', async ({ res }) => {
    const current = ctx.modelFallbacks || {}
    return json(res, 200, {
      fallbacks: current,
      chains: Object.fromEntries(Object.keys(current).map(model => [model, resolveChain(model, current)])),
    })
  })

  route('POST', 'fallbacks', async ({ req, res, session }) => {
    const { fallbacks } = await readBody(req)
    const saved = saveModelFallbacks(fallbacks)
    log({ type: 'fallbacks_updated', by: session.user.username, models: Object.keys(saved).length })
    return json(res, 200, { ok: true, fallbacks: saved })
  })

  // ======================= 告警 =======================

  route('GET', 'alerts', async ({ res }) => {
    const settings = normalizeSettings(state.settings)
    let webhookHost = ''
    try { webhookHost = settings.alertWebhookUrl ? new URL(settings.alertWebhookUrl).host : '' } catch {}
    const recent = [...alertLatest.entries()]
      .map(([key, item]) => ({ key, event: item.event, ts: item.ts, sent: item.sent, reason: item.reason }))
      .sort((a, b) => b.ts - a.ts)
      .slice(0, 20)
    return json(res, 200, {
      config: {
        webhookConfigured: Boolean(settings.alertWebhookUrl),
        webhookHost,
        minBalance: settings.alertMinBalance,
        errorThreshold: settings.alertErrorThreshold,
        cooldownSec: settings.alertCooldownSec,
      },
      recent,
    })
  })

  route('POST', 'alerts/test', async ({ res }) => {
    const settings = normalizeSettings(state.settings)
    if (!settings.alertWebhookUrl) return json(res, 400, { error: '还没有配置 Webhook 地址' })
    const result = await notifyAlert('test', {}, { key: 'test:' + Date.now() })
    return json(res, 200, { ok: result.sent, ...result })
  })

  // ======================= 系统设置 =======================

  route('GET', 'settings', async ({ res }) => json(res, 200, {
    settings: normalizeSettings(state.settings),
    defaults: DEFAULT_SETTINGS,
    limits: SETTINGS_LIMITS,
    branding: publicBranding(state.settings),
    runtime: {
      version: runtimeInfo().version, releaseVersion: runtimeInfo().releaseVersion,
      port: PORT, appVersion: APP_VERSION, host: process.env.HOST || '0.0.0.0',
    },
  }))

  route('POST', 'settings', async ({ req, res, session }) => {
    const body = await readBody(req)
    state.settings = normalizeSettings(body, state.settings)
    saveState()
    log({ type: 'settings', by: session.user.username, changed: Object.keys(body || {}).join(',') })
    return json(res, 200, { ok: true, settings: state.settings, branding: publicBranding(state.settings) })
  })

  // ======================= 聊天模型目录 =======================

  route('GET', 'chat/models', async ({ res }) => json(res, 200, {
    ...catalogSnapshot(),
    catalog: catalogInfo(),
    overlay: hasJson(CHAT_OVERLAY_FILE) ? loadChatOverlay(CHAT_OVERLAY_FILE) : null,
    live: hasJson(CHAT_LIVE_FILE) ? loadChatOverlay(CHAT_LIVE_FILE) : null,
    health: state.modelHealth || {},
  }))

  // 聊天档位运行时更新：{id, name, efforts} 新增/覆盖档位；{id, aliasOf} 加别名
  route('POST', 'chat/models', async ({ req, res }) => {
    const body = await readBody(req)
    try {
      const current = loadChatOverlay(CHAT_OVERLAY_FILE)
      const overlay = buildChatOverlayEntry(current, body)
      saveChatOverlay(overlay, CHAT_OVERLAY_FILE)
      reloadChatCatalog()
      return json(res, 200, { ok: true, ...catalogInfo() })
    } catch (error) {
      return json(res, 400, { error: error.message })
    }
  })

  // 立即同步官方在线目录（/api/desktop/chat-modes）
  route('POST', 'chat/models/sync', async ({ res }) => {
    const result = await syncChatModes()
    return json(res, result.ok ? 200 : 502, result)
  })

  // ======================= 积分流水 =======================

  // 优先上游 billings（仅企业旗舰版 premium IAM 会话开放），否则退回本地用量流水
  route('GET', 'credits/history', async ({ res, url }) => {
    const days = Math.min(Math.max(Number(url.searchParams.get('days') || 7), 1), 30)
    const since = Date.now() - (days - 1) * 86400_000
    const balances = state.accounts.map(a => ({
      id: a.id, name: a.email || a.uid, plan: a.plan || '', organizationId: a.organizationId || '',
      remaining: a.quota?.remaining ?? 0, used: a.quota?.used ?? 0, total: a.quota?.total ?? 0,
    }))
    for (const acc of state.accounts) {
      if (!acc?.access) continue
      try {
        const r = await fetch(`${acc.origin || GATEWAY}/api/client/biz/v1/billings?source=all`, {
          headers: { ...clientHeaders(runtimeInfo()), Accept: 'application/json', Authorization: `Bearer ${acc.access}` },
          signal: AbortSignal.timeout(12_000),
        })
        if (r.ok) {
          const j = await r.json()
          const items = (Array.isArray(j.items) ? j.items : []).map(item => ({
            ts: Date.parse(item.created_at) || 0,
            amount: String(item.amount ?? ''),
            type: String(item.type ?? ''),
            title: String(item.detail?.title ?? ''),
            source: item.source || '',
          }))
          return json(res, 200, { source: 'upstream', account: shortAccountId(acc), days, balances, items })
        }
      } catch {}
    }
    const items = []
    const logFiles = [LOG_FILE, ...[1, 2, 3, 4, 5].map(i => `${LOG_FILE}.${i}`)].filter(file => existsSync(file))
    for (const file of logFiles) {
      for (const line of readFileSync(file, 'utf8').split('\n')) {
        if (!line.trim()) continue
        let l; try { l = JSON.parse(line) } catch { continue }
        if (!['chat', 'chat_error', 'media', 'media_error'].includes(l.type)) continue
        if (l.ts < since) continue
        items.push({
          ts: l.ts, type: l.type, model: l.model || '', key: l.key || '',
          tokens: typeof l.tokens === 'number' ? l.tokens : (l.tokens?.total_tokens ?? 0),
          ms: l.ms || 0, ok: !String(l.type).endsWith('error'), error: l.error || '',
        })
      }
    }
    items.sort((a, b) => b.ts - a.ts)
    return json(res, 200, {
      source: 'local', days, balances, items: items.slice(0, 500),
      reason: '上游积分流水接口仅企业旗舰版（premium IAM）会话开放；当前展示本地调用用量流水',
    })
  })

  // ======================= 面板媒体页 =======================

  // 提交生成任务（不占用 Key 限额）与查询任务
  route('POST', 'media/submit', async ({ req, res }) => {
    const body = await readBody(req)
    const type = String(body.type || 'image').toLowerCase()
    const kind = type === 'audio' ? 'music' : type
    let endpoint = null
    if (kind === 'edit') endpoint = resolveImageEditEndpoint(body.model)
    else if (kind === 'image') endpoint = resolveMediaModel('image', body.model)
    else if (kind === 'video') endpoint = resolveVideoModel(body.model, {
      hasImage: typeof body.input_reference === 'string' || typeof body.first_frame === 'string',
      hasReference: Array.isArray(body.images) || Array.isArray(body.reference_images),
    })
    else if (kind === 'music') endpoint = resolveMediaModel('audio', body.model)
    if (!endpoint) return json(res, 400, { error: `未知或不支持的${kind === 'video' ? '视频' : kind === 'music' ? '音乐' : '图像'}模型 ${body.model ?? '(默认)'}` })
    if (kind === 'edit' && !(Array.isArray(body.images) && body.images.length)) {
      return json(res, 400, { error: '编辑需要 images（图片 URL 或 data URL 数组）' })
    }
    const rt = runtimeInfo()
    if (!rt.ok) return json(res, 400, { error: rt.error })
    const parameters = kind === 'video' ? buildVideoParameters(endpoint, body)
      : kind === 'music' ? buildMusicParameters(endpoint, body)
        : buildImageParameters(endpoint, body)
    if ((kind === 'image' || kind === 'edit' || kind === 'music') && !parameters.prompt) return json(res, 400, { error: 'prompt 不能为空' })
    try {
      const { task, account } = await withMediaAccount({ name: 'admin' }, endpoint.id, async acc => {
        const submitted = await submitMediaTask(endpoint, parameters, acc, rt)
        rememberMediaTask(submitted, acc, endpoint, {
          model: endpoint.id,
          prompt: String(parameters.prompt || body.prompt || ''),
          seconds: parameters.seconds,
        })
        return { task: submitted, account: acc }
      })
      // 面板测试与 /v1 走同一套产物回收：提交时若已完成就直接入画廊
      mediaGallery.record({
        taskId: task.id, type: endpoint.outputType, model: endpoint.id,
        prompt: String(parameters.prompt || body.prompt || ''),
        artifacts: task.artifacts || [], account: account.email || account.uid,
      }).catch(() => {})
      log({ type: 'media', key: 'admin', account: account.email || account.uid, model: endpoint.id, mediaType: endpoint.outputType, ms: 0, status: task.status, via: 'panel', taskId: task.id })
      return json(res, 200, {
        id: task.id, status: task.status, model: endpoint.id, endpointId: endpoint.id,
        mediaType: endpoint.outputType, channel: task.channel || 'legacy',
      })
    } catch (error) {
      const { status, body: payload } = mediaErrorBody(error)
      return json(res, status, payload)
    }
  })

  route('GET', 'media/task', async ({ res, url }) => {
    const id = url.searchParams.get('id') || ''
    if (!id) return json(res, 400, { error: '缺少 id' })
    const rt = runtimeInfo()
    if (!rt.ok) return json(res, 503, { error: rt.error })
    const found = await accountForMediaTask(id)
    if (!found) return json(res, 503, { error: '没有可用账号查询该任务' })
    try {
      const task = await fetchMediaTask(id, found.account, rt, { channel: found.meta?.channel, route: found.meta?.route })
      const status = String(task.status || '').toLowerCase()
      const terminal = ['completed', 'succeeded', 'failed', 'rejected', 'cancelled', 'error', 'timeout'].includes(status)
      // 面板测试的提交日志只代表“已提交”；终态补一条结果日志（每个任务只写一次）
      if (found.meta && terminal && !found.meta.resultLogged) {
        found.meta.resultLogged = true
        const ok = status === 'completed' || status === 'succeeded'
        const ms = found.meta.createdAt ? Date.now() - found.meta.createdAt : 0
        log({
          type: ok ? 'media' : 'media_error', key: 'admin',
          account: found.account.email || found.account.uid,
          model: found.meta.endpointId || '', mediaType: found.meta.mediaType || '',
          ms, status, via: 'panel', taskId: task.id || id,
          ...(task.error ? { error: task.error } : {}),
        })
      }
      // 模型测试的产物轮询到完成时补录画廊；taskId 去重，重复轮询不会产生多条
      if (found.meta && Array.isArray(task.artifacts) && task.artifacts.some(item => item?.url)) {
        mediaGallery.record({
          taskId: task.id || id,
          type: found.meta.mediaType || 'image',
          model: found.meta.endpointId || '',
          prompt: found.meta.prompt || '',
          artifacts: task.artifacts,
          account: found.account.email || found.account.uid,
        }).catch(() => {})
      }
      return json(res, 200, {
        id: task.id || id, status: task.status, progress: task.progress ?? null,
        artifacts: task.artifacts ?? [], error: task.error || '',
        model: found.meta?.endpointId || '', mediaType: found.meta?.mediaType || '',
      })
    } catch (error) {
      const { status, body: payload } = mediaErrorBody(error)
      return json(res, status, payload)
    }
  })

  route('GET', 'media/models', async ({ res }) => {
    // 媒体端点目录（由客户端导出，客户端升级后重跑 scripts/dump-media-catalog.mjs）
    return json(res, 200, {
      models: listMediaModels().map(endpoint => ({
        id: endpoint.id,
        realId: endpoint.realId,
        action: endpoint.action,
        outputType: endpoint.outputType,
        supported: isMediaSupported(endpoint.id),
        channel: mediaChannelFor(endpoint.id),
        inputTypes: endpoint.inputTypes,
        tags: endpoint.tags,
        description: endpoint.description,
        parameters: (endpoint.parameters ?? []).map(parameter => ({
          name: parameter.name, type: parameter.type, required: !!parameter.required,
          default: parameter.default, enum: parameter.enum,
        })),
      })),
    })
  })

  // ======================= 模型体检 / 导入 / 测试 =======================

  route('GET', 'models/health', async ({ res }) => json(res, 200, { health: state.modelHealth || {} }))

  // 逐个模型真实打一条，记录可用性与耗时（套餐不含的会回 Model is not available for this user）
  route('POST', 'models/health', async ({ req, res }) => {
    const rt = runtimeInfo()
    if (!rt.ok) return json(res, 400, { error: rt.error })
    const body = await readBody(req).catch(() => ({}))
    // 默认只测「官方档位」（不含兼容别名），避免 15+11 次重复请求；也可以传 models 子集，或 scope:"all" 连别名一起测
    const names = Array.isArray(body?.models) && body.models.length
      ? body.models.map(String).filter(Boolean)
      : listPublicModels().filter(item => item.canonical).map(item => item.id)
    if (String(body?.scope || '') === 'all') {
      for (const name of listPublicModels().map(item => item.id)) if (!names.includes(name)) names.push(name)
    }
    const health = { ...(state.modelHealth || {}) }
    if (!state.modelMatrix) state.modelMatrix = {}
    const out = []
    for (const name of names) {
      const hit = resolveModel(name)
      if (!hit) { out.push({ model: name, ok: false, error: 'no account' }); continue }
      let acc = null
      try {
        acc = await acquireAccount({ timeoutMs: 5000 })
      } catch (e) {
        out.push({ model: name, ok: false, upstream: hit.upstream, status: e?.status ?? 0, ms: 0, at: Date.now(), error: redact(e?.message || String(e)).slice(0, 120) })
        continue
      }
      if (!acc) { out.push({ model: name, ok: false, error: 'no account' }); continue }
      const t0 = Date.now()
      inflight.enter(acc.id)
      try {
        const up = await chatResponse(
          { model: hit.upstream, messages: [{ role: 'user', content: 'ping' }], max_tokens: 16, stream: false },
          acc, rt, { signer: prepareQwenworkInfer })
        const j = await readJsonLimited(up)
        const msg = j?.choices?.[0]?.message?.content ?? j?.error?.message ?? (j?.error ? JSON.stringify(j.error) : '')
        const ok = up.status === 200
        health[name] = { ok, upstream: hit.upstream, status: up.status, ms: Date.now() - t0, at: Date.now(), error: ok ? '' : String(msg).slice(0, 120) }
        // 体检同时维护账号 × 模型的可用矩阵：成功即解禁，套餐不含的档位则记下来
        if (ok) {
          recordModelResult(state.modelMatrix, acc.id, hit.upstream, { ok: true })
          accountSuccess?.(acc)
        } else if (isModelUnavailableError({ message: health[name].error })) {
          recordModelResult(state.modelMatrix, acc.id, hit.upstream, { ok: false, status: up.status, error: health[name].error })
        }
      } catch (e) {
        health[name] = { ok: false, status: e?.status ?? 0, upstream: hit.upstream, ms: Date.now() - t0, at: Date.now(), error: redact(e.message || String(e)).slice(0, 120) }
        accountFailure?.(acc, e)
        if (isModelUnavailableError(e)) {
          recordModelResult(state.modelMatrix, acc.id, hit.upstream, { ok: false, status: e?.status ?? 0, error: health[name].error })
        }
      } finally {
        inflight.leave(acc.id)
      }
      out.push({ model: name, ...health[name] })
    }
    state.modelHealth = health
    saveState()
    return json(res, 200, { ok: true, tested: out.length, results: out })
  })

  // 账号 × 上游模型可用矩阵：查看被标记为「套餐不含该档位」的账号，支持按账号/模型定向清除
  route('GET', 'models/matrix', async ({ res }) => json(res, 200, { matrix: state.modelMatrix || {} }))

  route('POST', 'models/matrix/reset', async ({ req, res }) => {
    const body = await readBody(req).catch(() => ({}))
    const accountId = String(body?.accountId || '').trim()
    const upstream = String(body?.upstream || '').trim()
    if (!state.modelMatrix) state.modelMatrix = {}
    if (accountId && upstream) {
      delete state.modelMatrix[accountId]?.[upstream]
      if (state.modelMatrix[accountId] && !Object.keys(state.modelMatrix[accountId]).length) delete state.modelMatrix[accountId]
    } else if (accountId) {
      delete state.modelMatrix[accountId]
    } else if (upstream) {
      for (const id of Object.keys(state.modelMatrix)) {
        delete state.modelMatrix[id]?.[upstream]
        if (state.modelMatrix[id] && !Object.keys(state.modelMatrix[id]).length) delete state.modelMatrix[id]
      }
    } else {
      state.modelMatrix = {}
    }
    saveState()
    log({ type: 'model_matrix_reset', account: accountId, upstream })
    return json(res, 200, { ok: true, matrix: state.modelMatrix })
  })

  // 从本机客户端 / 手工粘贴导入账号：只要 access(+refresh) 就够，自带 uid/email 可选
  route('POST', 'import', async ({ req, res }) => {
    const body = await readBody(req)
    const access = String(body.access || '').trim()
    if (!access) return json(res, 400, { error: '缺少 access token' })
    let uid = String(body.uid || '').trim()
    if (!uid) {
      try {
        const payload = JSON.parse(Buffer.from(access.split('.')[1], 'base64url').toString('utf8'))
        uid = payload.user_id || payload.sub || ''
      } catch {}
    }
    if (!uid) return json(res, 400, { error: '无法确定 uid（token 不是 JWT？）' })
    const rt = runtimeInfo()
    if (!rt.ok) return json(res, 400, { error: rt.error })
    const existing = state.accounts.find(a => a.uid === uid)
    const acc = existing || {
      id: randomUUID(), uid,
      email: body.email || `phone_${uid}@phone.local`,
      name: body.name || '', plan: body.plan || '',
      createdAt: Date.now(), quota: {}, status: 'ok',
    }
    acc.access = access
    if (body.refresh) acc.refresh = String(body.refresh)
    try {
      const payload = JSON.parse(Buffer.from(access.split('.')[1], 'base64url').toString('utf8'))
      if (payload.exp) acc.accessExpires = payload.exp * 1000
    } catch {}
    // 组织：显式传入优先；否则从 token 的 biz_org_id 自动识别（个人账号为空）
    if (typeof body.organizationId === 'string' && body.organizationId.trim()) acc.organizationId = body.organizationId.trim()
    else if (!acc.organizationId) acc.organizationId = organizationIdFromAccess(access)
    if (!existing) state.accounts.push(acc)
    ensureDevice(acc)
    await refreshAccount(acc, { force: true }).catch(() => null)
    saveState()
    log({ type: 'import', account: acc.email, ok: true })
    return json(res, 200, { ok: true, account: publicAccount(acc) })
  })

  // 模型测试目录：一次拿全「聊天档位（含健康状态）+ 媒体端点」
  route('GET', 'test/models', async ({ res }) => json(res, 200, {
    chat: chatModelEntries(listPublicModels(), state.modelHealth || {}),
    media: mediaModelEntries(listMediaModels().map(endpoint => ({
      ...endpoint,
      channel: mediaChannelFor(endpoint.id),
      supported: isMediaSupported(endpoint.id),
    }))),
  }))

  // 聊天模型测试：默认 SSE 逐字返回，stream:false 则一次性返回完整结果
  route('POST', 'test/chat', async ({ req, res }) => {
    const body = await readBody(req)
    const stream = body.stream !== false
    if (!stream) {
      try {
        return json(res, 200, await runChatProbe(body))
      } catch (error) {
        const e = error instanceof ProviderError ? error : new ProviderError(redact(error?.message || '测试失败'), 502)
        return json(res, e.status, { error: { message: redact(e.message), type: e.code, code: e.code } })
      }
    }
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    })
    let closed = false
    res.on('close', () => { closed = true })
    const send = event => { if (!closed && !res.writableEnded) res.write(`data: ${JSON.stringify(event)}\n\n`) }
    try {
      const hit = String(body.upstream || '').trim() || String(body.model || '').trim()
      send({ type: 'meta', model: hit, startedAt: Date.now() })
      const result = await runChatProbe(body, {
        onDelta: step => send({ type: 'delta', content: step.content, reasoning: step.reasoning }),
      })
      send({ type: 'done', ...result })
    } catch (error) {
      const e = error instanceof ProviderError ? error : new ProviderError(redact(error?.message || '测试失败'), 502)
      send({ type: 'error', error: redact(e.message), status: e.status, code: e.code || 'upstream_error' })
    } finally {
      if (!res.writableEnded) res.end()
    }
    return
  })

  // 旧版「试跑」接口保留：等价于 test/chat 的非流式模式
  route('POST', 'test', async ({ req, res }) => {
    const body = await readBody(req)
    try {
      return json(res, 200, await runChatProbe(body))
    } catch (error) {
      const e = error instanceof ProviderError ? error : new ProviderError(redact(error?.message || '测试失败'), 502)
      const hit = resolveModel(String(body.model ?? ''))
      return json(res, 200, {
        ok: false, status: e.status, model: hit?.publicModel ?? String(body.model ?? body.upstream ?? ''),
        upstream: hit?.upstream ?? String(body.upstream ?? ''), ms: 0, error: redact(e.message),
      })
    }
  })

  return async function handleAdminApi(req, res, p, url) {
    if (!p.startsWith('/admin/api/')) return
    const action = p.slice('/admin/api/'.length)
    // 只认 Authorization 头：`?token=` 会跟着反代日志/浏览器历史一起泄漏（尤其是 keys/full 这种明文 Key 接口）
    const bearer = (req.headers['authorization'] || '').replace(/^Bearer\s+/i, '')
    const entry = routes.get(`${req.method} ${action}`)
    const base = { req, res, url, action, bearer }
    if (entry?.public) return entry.handler(base)

    const session = panelUsers.check(bearer)
    if (!session) return json(res, 401, { error: '未登录或会话已过期' })
    // 初始密码未修改：除了改密/退出/查会话，其他管理接口一律拒绝
    if (panelUsers.requiresPasswordChange(session.user) && !SELF_SERVICE.has(action) && action !== 'session') {
      return json(res, 403, { error: '请先修改初始密码', code: 'must_change_password', mustChangePassword: true })
    }

    const call = { ...base, session }
    if (entry) return entry.handler(call)
    for (const item of dynamicRoutes) {
      if (item.method !== req.method) continue
      const params = item.pattern(action)
      if (params) return item.handler({ ...call, params })
    }
    return json(res, 404, { error: 'not found' })
  }
}
