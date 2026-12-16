import test from 'node:test'
import assert from 'node:assert/strict'
import { buildRequest, chatResponse } from '../lib/chat.mjs'

const auth = { access: 'tok', uid: 'u1', machineId: '11111111-1111-4111-8111-111111111111', email: 'u@x' }
const runtime = { wasmPath: 'x.wasm', version: '2.6.1', releaseVersion: '2.6.1-26121404' }
const signer = async options => ({ url: '/algo/api/v2/service/pro/sse/agent_chat_generation?x=1', headers: {}, body: options.body })

test('buildRequest：reasoning_effort 映射到 model_config/parameters', () => {
  const body = buildRequest({
    model: 'deepseek-v4-pro', messages: [{ role: 'user', content: 'hi' }], reasoning_effort: 'xhigh',
  })
  assert.equal(body.model_config.reasoning_effort, 'max')
  assert.equal(body.parameters.reasoning_effort, 'max')
  assert.equal(body.model_config.is_reasoning, true)

  const off = buildRequest({ model: 'deepseek-v4-pro', messages: [{ role: 'user', content: 'hi' }], reasoning_effort: 'none' })
  assert.equal(off.model_config.reasoning_effort, undefined)
  assert.equal(off.model_config.is_reasoning, false)

  assert.throws(() => buildRequest({ model: 'nope', messages: [{ role: 'user', content: 'hi' }] }), /模型档位/)
})

test('chatResponse 流式：usage 帧（include_usage）原样透传，最后以 [DONE] 结束', async () => {
  const frames = [
    'data: {"id":"chatcmpl-1","created":1,"choices":[{"index":0,"delta":{"content":"hi"},"finish_reason":null}]}\n\n',
    'data: {"id":"chatcmpl-1","created":1,"choices":[{"index":0,"delta":{"content":""},"finish_reason":"stop"}]}\n\n',
    'data: {"id":"chatcmpl-1","created":1,"choices":[],"usage":{"prompt_tokens":3,"completion_tokens":2,"total_tokens":5}}\n\n',
    'data: [DONE]\n\n',
  ]
  const fakeFetch = async () => new Response(frames.join(''), { headers: { 'content-type': 'text/event-stream' } })
  const response = await chatResponse(
    {
      model: 'deepseek-v4-pro', messages: [{ role: 'user', content: 'hi' }], stream: true,
      stream_options: { include_usage: true },
    },
    auth, runtime, { signer, fetchImpl: fakeFetch },
  )
  const text = await response.text()
  assert.match(text, /"usage":\{"prompt_tokens":3,"completion_tokens":2,"total_tokens":5\}/)
  assert.match(text, /data: \[DONE\]/)
  assert.match(text, /"model":"deepseek-v4-pro"/)
})

test('签名身份：用 token 里的 user_id/sub，而不是账号上可能过期的 uid；平台头跟设备画像一致', async () => {
  const jwt = 'x.' + Buffer.from(JSON.stringify({ user_id: 'token-uid', email: 'token@x' })).toString('base64url') + '.y'
  let seenOptions = null
  let seenHeaders = null
  const frames = [
    'data: {"id":"c1","created":1,"choices":[{"index":0,"delta":{"content":"hi"},"finish_reason":null}]}',
    '',
    'data: {"id":"c1","created":1,"choices":[{"index":0,"delta":{"content":""},"finish_reason":"stop"}]}',
    '',
    'data: [DONE]',
    '',
    '',
  ]
  const fakeFetch = async (url, init) => {
    seenHeaders = init.headers
    return new Response(frames.join('\n'), { headers: { 'content-type': 'text/event-stream' } })
  }
  const staleAuth = {
    access: jwt, uid: 'stale-uid', email: 'stale@x',
    machineId: '11111111-1111-4111-8111-111111111111',
    device: { platform: 'darwin', arch: 'arm64', machineOS: 'arm64_darwin', machineType: '5', version: '2.6.2', releaseVersion: '2.6.2-26121502' },
  }
  const response = await chatResponse(
    { model: 'flash', messages: [{ role: 'user', content: 'hi' }], stream: true },
    staleAuth, runtime,
    {
      signer: async options => {
        seenOptions = options
        return { url: '/algo/api/v2/service/pro/sse/agent_chat_generation?x=1', headers: {}, body: options.body }
      },
      fetchImpl: fakeFetch,
    },
  )
  await response.text()
  assert.equal(seenOptions.uid, 'token-uid')
  assert.equal(seenOptions.email, 'token@x')
  assert.equal(seenHeaders['X-QwenWork-Platform'], 'darwin')
  assert.equal(seenHeaders['X-QwenWork-Arch'], 'arm64')
  assert.equal(seenHeaders['Cosy-MachineOS'], 'arm64_darwin')
})
