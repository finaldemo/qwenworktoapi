// 媒体（生图 / 视频）协议层测试：目录、模型解析、参数适配、请求信封、任务归一化
// 这些用例全部离线跑：网络用假 fetch 替身。
import test from 'node:test'
import assert from 'node:assert/strict'

import {
  loadCatalog, listMediaModels, listSupportedMediaModels, resolveMediaModel, resolveVideoModel,
  parseSize, aspectRatioOf, resolutionOf, imageResolutionOf, buildImageParameters,
  buildVideoParameters, parseMediaTask, submitMediaTask, fetchMediaTask, toImageResponse,
  toVideoObject, nextPollDelay, isTerminalStatus, isMediaSupported, mediaChannelFor,
  mintMaasCredential, resetMaasCredentials, maasBase,
  buildMusicParameters, resolveImageEditEndpoint,
} from '../lib/media.mjs'

test('目录：22 个端点，全部有上游路径；旧版通道 10 个 + MaaS 通道 12 个', () => {
  const catalog = loadCatalog()
  assert.equal(catalog.endpoints.length, 22)
  assert.deepEqual(
    catalog.endpoints.filter(endpoint => !endpoint.submitPath).map(endpoint => endpoint.id),
    [],
  )
  assert.equal(listMediaModels('image').length, 10)
  assert.equal(listMediaModels('video').length, 11)
  assert.equal(listMediaModels('audio').length, 1)
  assert.equal(catalog.clientVersion, '2.6.1')
  assert.equal(listSupportedMediaModels('image').length, 10)
  assert.equal(listSupportedMediaModels('video').length, 11)
  assert.equal(listSupportedMediaModels('audio').length, 1)
  assert.equal(isMediaSupported('alibaba/happywan/generation'), true)
  assert.equal(mediaChannelFor('alibaba/happywan/generation'), 'maas')
  assert.equal(mediaChannelFor('alibaba/qwen-image-3.0/generation'), 'maas')
  assert.equal(mediaChannelFor('qwenwork/open-image-2/generation'), 'legacy')
})

test('模型解析：别名 / 完整 id / 无动作 id / 默认值 / 未知 null', () => {
  assert.equal(resolveMediaModel('image', 'open-image-2').id, 'qwenwork/open-image-2/generation')
  assert.equal(resolveMediaModel('image', 'qwenwork/open-image-2').id, 'qwenwork/open-image-2/generation')
  assert.equal(resolveMediaModel('image', 'Open-Image-2'.toLowerCase()).id, 'qwenwork/open-image-2/generation')
  assert.equal(resolveMediaModel('image', 'qwenwork/open-image-2/generation').id, 'qwenwork/open-image-2/generation')
  assert.equal(resolveMediaModel('video', 'seedance-2.0').id, 'qwenwork/seedance-2.0/text-to-video')
  assert.equal(resolveMediaModel('video', '').id, 'qwenwork/seedance-2.0/text-to-video')
  assert.equal(resolveMediaModel('image', '').id, 'qwenwork/open-image-2/generation')
  assert.equal(resolveMediaModel('video', 'happywan').id, 'alibaba/happywan/generation')
  assert.equal(resolveMediaModel('image', 'qwen-image-3.0').id, 'alibaba/qwen-image-3.0/generation')
  assert.equal(resolveMediaModel('image', 'banana-image-2-lite').id, 'qwenwork/banana-image-2-lite/generation')
  assert.equal(resolveMediaModel('image', 'nope-model'), null)
})

test('视频按输入形态挑动作：text / image / reference', () => {
  assert.equal(resolveVideoModel('').id, 'qwenwork/seedance-2.0/text-to-video')
  assert.equal(resolveVideoModel('', { hasImage: true }).id, 'qwenwork/seedance-2.0/image-to-video')
  assert.equal(resolveVideoModel('', { hasReference: true }).id, 'qwenwork/seedance-2.0/reference-to-video')
  assert.equal(resolveVideoModel('happy-horse-1.0', { hasImage: true }).id, 'alibaba/happy-horse-1.0/image-to-video')
  assert.equal(resolveVideoModel('happy-horse-1.0').id, 'alibaba/happy-horse-1.0/text-to-video')
})

test('尺寸解析与画幅换算', () => {
  assert.deepEqual(parseSize('1024x1024'), { width: 1024, height: 1024 })
  assert.deepEqual(parseSize('1280*720'), { width: 1280, height: 720 })
  assert.equal(parseSize('auto'), null)
  assert.equal(parseSize('0x0'), null)
  assert.equal(aspectRatioOf('1280x720'), '16:9')
  assert.equal(aspectRatioOf('720x1280'), '9:16')
  assert.equal(aspectRatioOf('1024x1024'), '1:1')
  assert.equal(resolutionOf('1280x720'), '720P')
  assert.equal(resolutionOf('1920x1080'), '720P')
  assert.equal(resolutionOf('3840x2160'), '1080P')
  assert.equal(imageResolutionOf('1024x1024'), '1K')
  assert.equal(imageResolutionOf('2048x2048'), '2K')
  assert.equal(imageResolutionOf('3840x2160'), '4K')
})

test('生图参数：按端点 schema 适配 size / n / 分辨率，未知字段丢弃', () => {
  const gpt = resolveMediaModel('image', 'open-image-2')
  assert.deepEqual(
    buildImageParameters(gpt, { prompt: 'cat', size: '1024x1024', n: 9, quality: 'high', seed: 42 }),
    { prompt: 'cat', n: 4, quality: 'high', size: '1024x1024' },
  )

  const qwen = loadCatalog().byId.get('alibaba/qwen-image-3.0/generation')
  assert.equal(buildImageParameters(qwen, { prompt: 'cat', size: '2048x2048' }).size, '2048*2048')

  const banana = resolveMediaModel('image', 'banana-image-2')
  assert.deepEqual(
    buildImageParameters(banana, { prompt: 'cat', size: '1280x720' }),
    { prompt: 'cat', aspect_ratio: '16:9', resolution: '1K' },
  )
})

test('视频参数：seconds→duration，size→resolution+ratio，input_reference→首帧', () => {
  const seedance = resolveMediaModel('video', 'qwenwork/seedance-2.0/text-to-video')
  assert.deepEqual(
    buildVideoParameters(seedance, { prompt: 'a cat', seconds: 8.6, size: '1280x720' }),
    { prompt: 'a cat', duration: 9, resolution: '720P', aspect_ratio: '16:9' },
  )

  const img2video = resolveMediaModel('video', 'qwenwork/seedance-2.0/image-to-video')
  assert.deepEqual(
    buildVideoParameters(img2video, { prompt: 'move', seconds: 5, size: '720x1280', input_reference: 'https://x/a.png' }),
    { prompt: 'move', duration: 5, resolution: '720P', aspect_ratio: '9:16', image: 'https://x/a.png' },
  )
  // happy-horse 没有画幅字段，不能硬塞
  const horse = resolveMediaModel('video', 'happy-horse-1.0')
  assert.deepEqual(
    buildVideoParameters(horse, { prompt: 'a cat', seconds: 5, size: '1280x720' }),
    { prompt: 'a cat', duration: 5, resolution: '720P' },
  )
  // 不支持的字段不能硬塞给上游
  assert.deepEqual(buildVideoParameters(img2video, { prompt: 'x', seed: undefined }), { prompt: 'x' })
  // 图片数组的第一张当首帧（面板/普通客户端只会传 images）
  assert.deepEqual(
    buildVideoParameters(img2video, { prompt: 'move', images: ['https://x/a.png'] }),
    { prompt: 'move', image: 'https://x/a.png' },
  )
  // 参考图动作：images 全量透传，不当首帧
  const ref2video = resolveMediaModel('video', 'qwenwork/seedance-2.0/reference-to-video')
  assert.deepEqual(
    buildVideoParameters(ref2video, { prompt: 'mix', images: ['https://x/a.png', 'https://x/b.png'] }),
    { prompt: 'mix', images: ['https://x/a.png', 'https://x/b.png'] },
  )
  // wan3.0 用 first_frame 字段名
  const wan = resolveMediaModel('video', 'wan3.0-video')
  assert.deepEqual(
    buildVideoParameters(wan, { prompt: 'go', images: ['https://x/c.png'] }),
    { prompt: 'go', first_frame: 'https://x/c.png' },
  )
})

test('任务归一化：artifacts / images / videos / results / 字符串 URL / 错误', () => {
  assert.deepEqual(
    parseMediaTask({ task_id: 'mt_1', status: 'SUCCEEDED', artifacts: [{ url: 'https://x/a.png' }] }, 'image').artifacts,
    [{ url: 'https://x/a.png', mimeType: undefined }],
  )
  assert.equal(parseMediaTask({ task_id: 'mt_2', images: ['https://x/b.png'] }).artifacts[0].url, 'https://x/b.png')
  assert.equal(parseMediaTask({ id: 'mt_3', videos: [{ video_url: 'https://x/c.mp4' }] }).artifacts[0].url, 'https://x/c.mp4')
  assert.equal(parseMediaTask({ task_id: 'mt_4', results: [{ download_url: 'https://x/d.mp4' }] }).artifacts[0].url, 'https://x/d.mp4')

  const failed = parseMediaTask({ task_id: 'mt_5', status: 'failed', task_info: { error: { code: 500, message: 'upstream broke' } } })
  assert.equal(failed.error, 'upstream broke')
  assert.equal(isTerminalStatus(failed.status), true)
  assert.equal(isTerminalStatus('running'), false)
  assert.equal(isTerminalStatus('succeeded'), true)
})

test('提交信封：POST media/generations，payload 是旧版路由形状', async () => {
  let captured = null
  const fakeFetch = async (url, init) => {
    captured = { url, init }
    return new Response(JSON.stringify({ task_id: 'mt_abc', status: 'pending' }), { status: 200, headers: { 'content-type': 'application/json' } })
  }
  const endpoint = resolveMediaModel('image', 'open-image-2')
  const task = await submitMediaTask(endpoint, { prompt: 'cat' }, { access: 'tok-1' }, { version: '2.6.1', releaseVersion: '2.6.1-26121404' }, { fetchImpl: fakeFetch, requestId: 'req-1' })

  assert.equal(task.id, 'mt_abc')
  assert.match(captured.url, /\/api\/v2\/service\/pro\/media\/generations\?Encode=0$/)
  assert.equal(captured.init.method, 'POST')
  assert.equal(captured.init.headers.Authorization, 'Bearer tok-1')
  assert.equal(captured.init.headers['User-Agent'], 'QwenWork/2.6.1')

  const outer = JSON.parse(captured.init.body)
  assert.equal(outer.encodeVersion, '0')
  assert.equal(outer.requestId, 'req-1')
  assert.equal(outer.sessionId, 'req-1')
  const payload = JSON.parse(outer.payload)
  assert.deepEqual(payload, {
    mediaType: 'image', operation: 'generate', model: 'open-image-2', parameters: { prompt: 'cat' },
  })

  // 视频：operation 用下划线动作名，model 用短名
  const video = resolveMediaModel('video', 'qwenwork/seedance-2.0/image-to-video')
  await submitMediaTask(video, { prompt: 'move', image: 'https://x/a.png' }, { access: 'tok-1' }, {}, { fetchImpl: fakeFetch, requestId: 'req-2' })
  assert.deepEqual(JSON.parse(JSON.parse(captured.init.body).payload), {
    mediaType: 'video', operation: 'image_to_video', model: 'seedance-2.0',
    parameters: { prompt: 'move', image: 'https://x/a.png' },
  })

  // 音乐端点对外声明成 music，操作名 text_to_music
  const music = resolveMediaModel('audio', 'minimax-music-2.5')
  await submitMediaTask(music, { prompt: 'song' }, { access: 'tok-1' }, {}, { fetchImpl: fakeFetch, requestId: 'req-3' })
  assert.deepEqual(JSON.parse(JSON.parse(captured.init.body).payload), {
    mediaType: 'music', operation: 'text_to_music', model: 'minimax-music-2.5', parameters: { prompt: 'song' },
  })
})

test('MaaS 通道：签发凭据 → 直连 vendor 路径 → 轮询同一路径', async () => {
  resetMaasCredentials()
  const calls = []
  const fakeFetch = async (url, init) => {
    calls.push({ url, init })
    if (url.endsWith('/api/desktop-sessions')) {
      return new Response(JSON.stringify({ access_token: 'maas-tok', expires_at_ms: Date.now() + 7_200_000, session_id: 'sid-1' }), { status: 201 })
    }
    if (init.method === 'POST') {
      return new Response(JSON.stringify({ task_info: { id: 'task-uuid-1', status: 'pending' } }), { status: 202 })
    }
    return new Response(JSON.stringify({ task_info: { id: 'task-uuid-1', status: 'completed' }, images: ['https://x/1.png'] }), { status: 200 })
  }

  assert.equal(maasBase(), 'https://api9.qwenwork.cn')
  const endpoint = resolveMediaModel('video', 'happywan')
  const task = await submitMediaTask(endpoint, { prompt: 'rain', duration: 5 }, { access: 'acct-tok', email: 'a@b' }, { version: '2.6.1' }, { fetchImpl: fakeFetch })
  assert.equal(task.id, 'task-uuid-1')
  assert.equal(task.channel, 'maas')
  assert.equal(task.route, '/vendors/alibaba/v1/happywan/generation')

  const [mint, submit] = calls
  assert.equal(mint.url, 'https://gateway.qwenwork.cn/api/desktop-sessions')
  assert.equal(mint.init.headers.Authorization, 'Bearer acct-tok')
  assert.ok(JSON.parse(mint.init.body).session_id)

  assert.equal(submit.url, 'https://api9.qwenwork.cn/vendors/alibaba/v1/happywan/generation')
  assert.equal(submit.init.headers.Authorization, 'Bearer maas-tok')
  assert.equal(submit.init.headers['X-Agent-Skills'], 'qwenwork-router')
  assert.deepEqual(JSON.parse(submit.init.body), { prompt: 'rain', duration: 5 })

  // 第二次提交复用凭据，不再 mint
  await submitMediaTask(endpoint, { prompt: 'rain' }, { access: 'acct-tok', email: 'a@b' }, {}, { fetchImpl: fakeFetch })
  assert.equal(calls.filter(call => call.url.endsWith('/api/desktop-sessions')).length, 1)

  // 查询走同一 vendor 路径 + 任务 ID，能解析 images 数组
  const polled = await fetchMediaTask('task-uuid-1', { access: 'acct-tok', email: 'a@b' }, {}, {
    fetchImpl: fakeFetch, channel: 'maas', route: endpoint.submitPath,
  })
  assert.equal(polled.status, 'completed')
  assert.deepEqual(polled.artifacts, [{ url: 'https://x/1.png' }])
  assert.equal(calls.at(-1).url, 'https://api9.qwenwork.cn/vendors/alibaba/v1/happywan/generation/task-uuid-1')
})

test('MaaS 凭据签发失败按 401/502 映射，不静默降级', async () => {
  resetMaasCredentials()
  const unauthorized = async () => new Response(JSON.stringify({ message: 'host token invalid' }), { status: 401 })
  await assert.rejects(
    mintMaasCredential({ access: 'bad', email: 'x@y' }, {}, { fetchImpl: unauthorized }),
    error => error.status === 401 && error.code === 'authentication_error',
  )
  resetMaasCredentials()
  const broken = async () => new Response(JSON.stringify({ message: 'boom' }), { status: 500 })
  await assert.rejects(
    mintMaasCredential({ access: 'tok', email: 'x@y' }, {}, { fetchImpl: broken }),
    error => error.status === 502 && error.code === 'maas_mint_failed',
  )
})

test('提交与查询的错误映射：401/402/403/429/112', async () => {
  const endpoint = resolveMediaModel('image', 'open-image-2')
  const make = (status, body) => async () => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })

  await assert.rejects(
    submitMediaTask(endpoint, { prompt: 'x' }, { access: 't' }, {}, { fetchImpl: make(401, { message: 'INVALID_TOKEN' }) }),
    error => error.status === 401 && error.code === 'authentication_error',
  )
  await assert.rejects(
    submitMediaTask(endpoint, { prompt: 'x' }, { access: 't' }, {}, { fetchImpl: make(402, { code: '112', message: 'need plan' }) }),
    error => error.status === 402 && error.code === 'insufficient_quota',
  )
  await assert.rejects(
    submitMediaTask(endpoint, { prompt: 'x' }, { access: 't' }, {}, { fetchImpl: make(403, { message: 'denied' }) }),
    error => error.status === 403,
  )
  await assert.rejects(
    submitMediaTask(endpoint, { prompt: 'x' }, { access: 't' }, {}, { fetchImpl: make(500, { message: 'boom' }) }),
    error => error.status === 502,
  )
  await assert.rejects(
    submitMediaTask(endpoint, { prompt: 'x' }, {}, {}, { fetchImpl: make(200, {}) }),
    error => error.status === 401,
  )
})

test('任务查询：GET media/tasks/{id}，带令牌', async () => {
  let captured = null
  const fakeFetch = async (url, init) => {
    captured = { url, init }
    return new Response(JSON.stringify({ task_id: 'mt_1', status: 'completed', videos: [{ url: 'https://x/v.mp4' }] }), { status: 200 })
  }
  const task = await fetchMediaTask('mt_1', { access: 'tok-2' }, {}, { fetchImpl: fakeFetch })
  assert.equal(task.status, 'completed')
  assert.equal(captured.url, 'https://gateway.qwenwork.cn/api/v2/service/pro/media/tasks/mt_1')
  assert.equal(captured.init.headers.Authorization, 'Bearer tok-2')
})

test('响应适配：OpenAI images 与 videos 形状', () => {
  const image = parseMediaTask({ task_id: 'mt_i', status: 'succeeded', images: [{ url: 'https://x/i.png' }] })
  const body = toImageResponse(image, 'open-image-2')
  assert.equal(body.data[0].url, 'https://x/i.png')
  assert.equal(body.task_id, 'mt_i')
  assert.equal(typeof body.created, 'number')
  assert.equal(body.status, 'succeeded')
  assert.equal(body.progress, 100)

  const video = toVideoObject(parseMediaTask({ task_id: 'mt_v', status: 'succeeded', videos: ['https://x/v.mp4'] }), { model: 'happywan', prompt: 'cat', seconds: 5 })
  assert.equal(video.object, 'video')
  assert.equal(video.status, 'completed')
  assert.equal(video.model, 'happywan')
  assert.equal(video.prompt, 'cat')
  assert.equal(video.seconds, 5)
  // created_at 用任务入池时间：轮询时不能每次变成「刚刚创建」
  const created = toVideoObject(parseMediaTask({ task_id: 'mt_v', status: 'running' }), { createdAt: 1_700_000_000_000 })
  assert.equal(created.created_at, 1_700_000_000)

  assert.equal(toVideoObject(parseMediaTask({ task_id: 'x', status: 'failed', error: 'boom' })).status, 'failed')
  assert.equal(toVideoObject(parseMediaTask({ task_id: 'x', status: 'running' })).status, 'in_progress')
})

test('轮询节奏与客户端一致：5s → 10s → 20s', () => {
  assert.equal(nextPollDelay(0), 5000)
  assert.equal(nextPollDelay(59_999), 5000)
  assert.equal(nextPollDelay(60_000), 10_000)
  assert.equal(nextPollDelay(299_999), 10_000)
  assert.equal(nextPollDelay(300_000), 20_000)
})

test('图像编辑：模型自动切到 /edit，images/mask 按 schema 透传', () => {
  const edit = resolveImageEditEndpoint('open-image-2')
  assert.equal(edit.id, 'qwenwork/open-image-2/edit')
  assert.equal(resolveImageEditEndpoint('qwenwork/banana-image-2/edit').id, 'qwenwork/banana-image-2/edit')
  assert.equal(resolveImageEditEndpoint('qwen-image-3.0').id, 'alibaba/qwen-image-3.0/edit')
  assert.equal(resolveImageEditEndpoint('nope'), null)

  assert.deepEqual(
    buildImageParameters(edit, {
      prompt: 'replace sky',
      images: ['https://x/in.png', 'data:image/png;base64,AAAA'],
      mask: 'https://x/mask.png',
      size: '1024x1024',
    }),
    {
      prompt: 'replace sky',
      images: ['https://x/in.png', 'data:image/png;base64,AAAA'],
      mask: 'https://x/mask.png',
      size: '1024x1024',
    },
  )
  // banana 编辑没有 size/mask 字段，不能被塞进去
  const banana = resolveImageEditEndpoint('banana-image-2')
  assert.deepEqual(
    buildImageParameters(banana, { prompt: 'x', images: ['https://x/a.png'], size: '1024x1024', mask: 'https://x/m.png' }),
    { prompt: 'x', images: ['https://x/a.png'], aspect_ratio: '1:1', resolution: '1K' },
  )
})

test('音乐参数：rompt/lyrics/编码选项映射到上游字段', () => {
  const music = resolveMediaModel('audio', 'minimax-music-2.5')
  assert.deepEqual(
    buildMusicParameters(music, {
      prompt: '雨夜的城市', lyrics: '啦啦啦', format: 'mp3', sample_rate: 44100, bitrate: 128000,
      output_format: 'url', unknown: 'drop',
    }),
    { prompt: '雨夜的城市', lyrics_prompt: '啦啦啦', audio_format: 'mp3', sample_rate: 44100, bitrate: 128000, output_format: 'url' },
  )
  assert.deepEqual(buildMusicParameters(music, { prompt: 'x', lyrics_prompt: '直接给' }), { prompt: 'x', lyrics_prompt: '直接给' })
  // 不给歌词时要自动带 lyrics_optimizer=true（上游实测要求）
  assert.deepEqual(buildMusicParameters(music, { prompt: 'x' }), { prompt: 'x', lyrics_optimizer: true })
})
