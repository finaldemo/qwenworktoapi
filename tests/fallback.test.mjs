// 降级链（model fallbacks）的回归测试（node --test）
// 覆盖：面板配置归一、递归展开（多级/环/自引用/去重/限长）、取下一个候选、日志文案。
import test from 'node:test'
import assert from 'node:assert/strict'

import {
  MAX_CHAIN, normalizeFallbacks, resolveChain, nextModel, describeChain,
} from '../lib/fallback.mjs'

test('normalizeFallbacks：字符串与数组混用，key/value 两边都去空白', () => {
  const raw = {
    ' qwen4-max ': [' qwen3.8-max ', 'flash'],
    '  flash  ': '  deepseek-flash  ',
  }
  assert.deepEqual(normalizeFallbacks(raw), {
    'qwen4-max': ['qwen3.8-max', 'flash'],
    flash: ['deepseek-flash'],
  })
})

test('normalizeFallbacks：空字符串、空值、非字符串、空 key 全部丢弃', () => {
  const raw = {
    '': ['x'],
    '   ': ['y'],
    a: '',
    b: '   ',
    c: [],
    d: [123, null, {}, [], '  '],
    e: 42,
    f: true,
    g: [' ok ', 7, ''],
  }
  assert.deepEqual(normalizeFallbacks(raw), { g: ['ok'] })
})

test('normalizeFallbacks：非对象输入返回空对象', () => {
  for (const bad of [null, undefined, 'qwen4-max', 42, true, [], ['qwen3.8-max'], () => {}]) {
    assert.deepEqual(normalizeFallbacks(bad), {}, `输入 ${String(bad)} 应被忽略`)
  }
})

test('normalizeFallbacks：每级链最多保留 MAX_CHAIN - 1 个备选', () => {
  assert.equal(MAX_CHAIN, 5)
  const list = ['m1', 'm2', 'm3', 'm4', 'm5', 'm6']
  assert.deepEqual(normalizeFallbacks({ a: list }), { a: ['m1', 'm2', 'm3', 'm4'] })
  // 单个字符串不截断（本来就 1 个）
  assert.deepEqual(normalizeFallbacks({ a: 'b' }), { a: ['b'] })
})

test('resolveChain：单级降级，未配置的模型就是终点', () => {
  const f = normalizeFallbacks({ 'qwen4-max': ['qwen3.8-max'] })
  assert.deepEqual(resolveChain('qwen4-max', f), ['qwen4-max', 'qwen3.8-max'])
  // 终点模型没有配置 → 链就停在它
  assert.deepEqual(resolveChain('qwen3.8-max', f), ['qwen3.8-max'])
  // 完全没配置
  assert.deepEqual(resolveChain('solo', {}), ['solo'])
  assert.deepEqual(resolveChain('solo', null), ['solo'])
})

test('resolveChain：多级递归展开（深度优先）', () => {
  const f = normalizeFallbacks({
    'qwen4-max': ['qwen3.8-max'],
    'qwen3.8-max': ['deepseek-v4.1-flash'],
    'deepseek-v4.1-flash': 'deepseek-flash',
    'deepseek-flash': [],
  })
  assert.deepEqual(resolveChain('qwen4-max', f), [
    'qwen4-max', 'qwen3.8-max', 'deepseek-v4.1-flash', 'deepseek-flash',
  ])
  // 从链中间进入，也是完整的后续链
  assert.deepEqual(resolveChain('qwen3.8-max', f), [
    'qwen3.8-max', 'deepseek-v4.1-flash', 'deepseek-flash',
  ])
})

test('resolveChain：环 a→b→a 不死循环，自引用 a→a 只出现一次', () => {
  assert.deepEqual(resolveChain('a', { a: ['b'], b: ['a'] }), ['a', 'b'])
  assert.deepEqual(resolveChain('a', { a: ['a'] }), ['a'])
  assert.deepEqual(resolveChain('a', { a: ['b'], b: ['b'] }), ['a', 'b'])
  // 三节点环：a→b→c→a
  assert.deepEqual(resolveChain('a', { a: ['b'], b: ['c'], c: ['a'] }), ['a', 'b', 'c'])
})

test('resolveChain：重复项去重（同一模型只出现一次）', () => {
  // a 的两个备选都指向 b，b 又指向 c：b 只保留一次
  assert.deepEqual(
    resolveChain('a', { a: ['b', 'b'], b: ['c'], c: ['b'] }),
    ['a', 'b', 'c'],
  )
  // 兄弟分支交叉：a→[b,c]，b→[c]，c→[b]
  assert.deepEqual(
    resolveChain('a', { a: ['b', 'c'], b: ['c'], c: ['b'] }),
    ['a', 'b', 'c'],
  )
  // 首尾重复：a→[b, a]
  assert.deepEqual(resolveChain('a', { a: ['b', 'a'], b: ['c'] }), ['a', 'b', 'c'])
})

test('resolveChain：maxDepth 截断总长度，默认上限 MAX_CHAIN', () => {
  const f = normalizeFallbacks({
    a: ['b'], b: ['c'], c: ['d'], d: ['e'], e: ['f'], f: ['g'],
  })
  // 默认最多 5 个（含自身）
  assert.equal(resolveChain('a', f).length, MAX_CHAIN)
  assert.deepEqual(resolveChain('a', f), ['a', 'b', 'c', 'd', 'e'])
  // 显式截断
  assert.deepEqual(resolveChain('a', f, { maxDepth: 3 }), ['a', 'b', 'c'])
  assert.deepEqual(resolveChain('a', f, { maxDepth: 1 }), ['a'])
  assert.deepEqual(resolveChain('a', f, { maxDepth: 0 }), [])
  // 非法 / 缺省 maxDepth 回落默认上限
  assert.deepEqual(resolveChain('a', f, { maxDepth: NaN }).length, MAX_CHAIN)
  assert.deepEqual(resolveChain('a', f, {}).length, MAX_CHAIN)
  // 深链也不会超过 maxDepth
  assert.ok(resolveChain('a', f, { maxDepth: 2 }).length <= 2)
})

test('resolveChain：空 / 非字符串模型返回空链，首尾空白被忽略', () => {
  for (const bad of ['', '   ', null, undefined, 42, {}, []]) {
    assert.deepEqual(resolveChain(bad, { a: ['b'] }), [], `模型 ${String(bad)} 应返回 []`)
  }
  assert.deepEqual(resolveChain('  a  ', { a: ['b'] }), ['a', 'b'])
})

test('nextModel：跳过已试过的模型（tried 支持 Set 与数组）', () => {
  const chain = ['qwen4-max', 'qwen3.8-max', 'deepseek-v4.1-flash']
  assert.equal(nextModel(chain, new Set()), 'qwen4-max')
  assert.equal(nextModel(chain, new Set(['qwen4-max'])), 'qwen3.8-max')
  assert.equal(nextModel(chain, new Set(['qwen4-max', 'qwen3.8-max'])), 'deepseek-v4.1-flash')
  // 数组形式
  assert.equal(nextModel(chain, ['qwen4-max']), 'qwen3.8-max')
  // 缺省 tried = 都没试过
  assert.equal(nextModel(chain, undefined), 'qwen4-max')
  assert.equal(nextModel(chain, null), 'qwen4-max')
  // tried 里出现链外的模型不影响结果
  assert.equal(nextModel(chain, new Set(['something-else'])), 'qwen4-max')
})

test('nextModel：全部试过或链为空时返回 null', () => {
  const chain = ['a', 'b']
  assert.equal(nextModel(chain, new Set(['a', 'b'])), null)
  assert.equal(nextModel(chain, ['a', 'b', 'c']), null)
  assert.equal(nextModel([], new Set()), null)
  assert.equal(nextModel(null, new Set(['a'])), null)
  assert.equal(nextModel(undefined, undefined), null)
  // 反复驱动：每次取下一个，最终收敛到 null（调用方重试循环的用法）
  const tried = new Set()
  const picked = []
  for (let m = nextModel(chain, tried); m; m = nextModel(chain, tried)) {
    picked.push(m)
    tried.add(m)
  }
  assert.deepEqual(picked, ['a', 'b'])
  assert.equal(nextModel(chain, tried), null)
})

test('describeChain：正常链输出一行箭头文案，空链返回空串', () => {
  assert.equal(
    describeChain(['qwen4-max', 'qwen3.8-max', 'flash']),
    'qwen4-max -> qwen3.8-max -> flash',
  )
  assert.equal(describeChain(['only']), 'only')
  assert.equal(describeChain([]), '')
  assert.equal(describeChain(null), '')
  assert.equal(describeChain(undefined), '')
  // 与 resolveChain 串起来就是日志里能直接打的那行
  const f = normalizeFallbacks({ 'qwen4-max': ['qwen3.8-max', 'flash'] })
  assert.equal(describeChain(resolveChain('qwen4-max', f)), 'qwen4-max -> qwen3.8-max -> flash')
})