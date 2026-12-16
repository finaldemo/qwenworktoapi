import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync, existsSync, statSync, rmSync, readdirSync } from 'node:fs'
import path from 'node:path'
import { rotateLogFile, usageFromText } from '../lib/logutil.mjs'

test('日志轮转：超过阈值才切，保留 keep 份', () => {
  const dir = path.join(process.cwd(), 'tests', '.tmp-log')
  mkdirSync(dir, { recursive: true })
  try {
    const file = path.join(dir, 'logs.jsonl')
    writeFileSync(file, 'x'.repeat(1024))
    assert.equal(rotateLogFile(file, { maxBytes: 2048, keep: 3 }), false, '没超阈值不切')

    writeFileSync(file, 'y'.repeat(4096))
    assert.equal(rotateLogFile(file, { maxBytes: 2048, keep: 3 }), true)
    assert.equal(existsSync(file), false)
    assert.ok(statSync(`${file}.1`).size === 4096)

    // 再写两次，最老的一份应被删除（最多 file + .1 + .2 + .3）
    for (let i = 0; i < 3; i++) {
      writeFileSync(file, 'z'.repeat(4096))
      rotateLogFile(file, { maxBytes: 2048, keep: 3 })
    }
    const names = readdirSync(dir).sort()
    assert.deepEqual(names, ['logs.jsonl.1', 'logs.jsonl.2', 'logs.jsonl.3'])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('usage 提取：从 SSE 帧里拿 prompt/completion/total', () => {
  assert.deepEqual(
    usageFromText('data: {"choices":[{"index":0}],"usage":{"prompt_tokens":12,"completion_tokens":34,"total_tokens":46}}'),
    { prompt_tokens: 12, completion_tokens: 34, total_tokens: 46 },
  )
  // 上游真实形状：usage 里带嵌套 details
  assert.deepEqual(
    usageFromText('data: {"model_level":"none","usage":{"completion_tokens":8,"completion_tokens_details":{"reasoning_tokens":8},"prompt_tokens":84,"prompt_tokens_details":{"cached_tokens":0},"total_tokens":92}}'),
    { completion_tokens: 8, completion_tokens_details: { reasoning_tokens: 8 }, prompt_tokens: 84, prompt_tokens_details: { cached_tokens: 0 }, total_tokens: 92 },
  )
  assert.equal(usageFromText('data: {"usage":null}'), null)
  assert.equal(usageFromText('data: {"choices":[]}'), null)
  assert.equal(usageFromText(''), null)
  assert.equal(usageFromText('data: {"usage":{"prompt_tokens":"oops"}}'), null)
})