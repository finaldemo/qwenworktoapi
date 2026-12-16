// /v1/* 协议路由：OpenAI / Anthropic Messages / Responses / 媒体，统一在这里分发。
// 从 server.mjs 抽出；鉴权（checkKey）与各处理器由 ctx 注入。
export function createV1Routes(ctx) {
  const {
    allModelEntries,
    chatHandlers,
    counters,
    checkKey,
    fail,
    filterModelEntries,
    json,
    mediaHandlers,
    readBody,
    requestApiKey,
    unauthorized,
  } = ctx

  // 聊天类请求统一计时：prometheus 直方图 + 按状态码的错误计数（含 fallback 后的最终状态）
  const observeChat = async (res, fn) => {
    const started = Date.now()
    try {
      return await fn()
    } finally {
      counters?.observeChat?.({
        status: res.statusCode,
        durationMs: Date.now() - started,
        ttftMs: res._qwFirstChunkAt ? res._qwFirstChunkAt - started : 0,
      })
    }
  }

  return async function handleV1(req, res, p, url) {
    // OpenAI 兼容
    if (p === '/v1/models') {
      const k = checkKey(req.headers.authorization)
      if (!k) return unauthorized(res)
      const entries = allModelEntries()
      const data = filterModelEntries(entries, {
        type: url.searchParams.get('type') || '',
      })
      return json(res, 200, { object: 'list', data })
    }

    // OpenAI 客户端（部分 SDK / 网关）会单独取单个模型详情
    const singleModel = p.match(/^\/v1\/models\/([^/]+)$/)
    if (singleModel && req.method === 'GET') {
      const k = checkKey(req.headers.authorization)
      if (!k) return unauthorized(res)
      const id = decodeURIComponent(singleModel[1])
      const entry = allModelEntries().find(item => item.id === id)
      if (!entry) return fail(res, 404, `模型 ${id} 不存在`, 'invalid_request_error', 'model_not_found')
      return json(res, 200, entry)
    }

    if (p === '/v1/chat/completions' && req.method === 'POST') {
      const k = checkKey(req.headers.authorization)
      if (!k) return unauthorized(res)
      return await observeChat(res, () => chatHandlers.handleChat(req, res, k))
    }

    // 生图 / 视频（OpenAI 兼容形状，底层走官方 media 接口）
    if (p === '/v1/images/generations' && req.method === 'POST') {
      const k = checkKey(req.headers.authorization)
      if (!k) return unauthorized(res)
      return await mediaHandlers.handleImageGeneration(req, res, k)
    }
    if (p === '/v1/images/edits' && req.method === 'POST') {
      const k = checkKey(req.headers.authorization)
      if (!k) return unauthorized(res)
      return await mediaHandlers.handleImageEdit(req, res, k)
    }
    if ((p === '/v1/audio/music' || p === '/v1/audio/generations') && req.method === 'POST') {
      const k = checkKey(req.headers.authorization)
      if (!k) return unauthorized(res)
      return await mediaHandlers.handleMusic(req, res, k)
    }
    if (p === '/v1/responses' && req.method === 'POST') {
      const k = checkKey(req.headers.authorization)
      if (!k) return unauthorized(res)
      return await observeChat(res, () => chatHandlers.handleResponses(req, res, k))
    }
    // Anthropic Messages 协议（Claude Code 原生接入）
    if (p === '/v1/messages' && req.method === 'POST') {
      const k = checkKey(requestApiKey(req))
      if (!k) return unauthorized(res)
      return await observeChat(res, () => chatHandlers.handleMessages(req, res, k))
    }
    if (p === '/v1/messages/count_tokens' && req.method === 'POST') {
      const k = checkKey(requestApiKey(req))
      if (!k) return unauthorized(res)
      const body = await readBody(req, 16 * 1024 * 1024)
      return json(res, 200, { input_tokens: chatHandlers.estimateInputTokens(body) })
    }
    if (p === '/v1/videos' && req.method === 'POST') {
      const k = checkKey(req.headers.authorization)
      if (!k) return unauthorized(res)
      return await mediaHandlers.handleVideoCreate(req, res, k)
    }
    const videoTask = p.match(/^\/v1\/videos\/([^/]+)(\/content)?$/)
    if (videoTask && req.method === 'GET') {
      const k = checkKey(req.headers.authorization)
      if (!k) return unauthorized(res)
      return await mediaHandlers.handleVideoTask(req, res, k, decodeURIComponent(videoTask[1]), { content: !!videoTask[2] })
    }

    // /v1 下的未知路径也回 OpenAI 形状，免得客户端拿到字符串错误解析不了
    return fail(res, 404, `未知接口 ${p}`, 'invalid_request_error', 'not_found')
  }
}
