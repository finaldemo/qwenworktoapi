// 请求上下文：用 AsyncLocalStorage 把 request id 带进异步调用链，
// 这样 log()/告警/重试日志都能自动带上 rid，不需要一路改函数签名。
import { AsyncLocalStorage } from 'node:async_hooks'

export const requestContext = new AsyncLocalStorage()

export function currentRequestId() {
  return requestContext.getStore()?.rid || ''
}

export function runWithRequestId(rid, fn) {
  return requestContext.run({ rid }, fn)
}