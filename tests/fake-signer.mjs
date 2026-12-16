// 仅供 HTTP 级假上游端到端测试：通过 `node --import tests/fake-signer.mjs server.mjs` 预加载，
// 把 WASM 签名器替换为「原样返回推理地址 + 把账号/模型带进请求头」的桩，便于本地假上游分流。
import { __setInferSignerForTests } from '../lib/wasm.mjs'

__setInferSignerForTests(async options => {
  const headers = {
    'X-Fake-Account': String(options.uid || ''),
    'X-Fake-Model': String(options.modelKey || ''),
  }
  return {
    url: `${options.endpoint}/algo/api/v2/service/pro/sse/agent_chat_generation?fake=1`,
    headers,
    body: options.body,
  }
})
