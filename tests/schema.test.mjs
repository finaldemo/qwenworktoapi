import test from 'node:test'
import assert from 'node:assert/strict'
import { CURRENT_SCHEMA, migrateRecord, withSchema } from '../lib/schema.mjs'

test('migrateRecord：缺失版本按 1 处理', () => {
  const { version, data } = migrateRecord({ accounts: [] })
  assert.equal(version, 1)
  assert.deepEqual(data, { accounts: [] })
})

test('migrateRecord：按迁移链逐步升级并打版本', () => {
  const migrations = [
    { from: 1, to: 2, migrate: data => ({ ...data, added: true }) },
    { from: 2, to: 3, migrate: data => ({ ...data, extra: 'x' }) },
  ]
  const { data, version } = migrateRecord({ schemaVersion: 1, accounts: [] }, { current: 3, migrations })
  assert.equal(version, 3)
  assert.equal(data.added, true)
  assert.equal(data.extra, 'x')
})

test('migrateRecord：高版本数据不丢，只告警', () => {
  const warnings = []
  const { data, newer } = migrateRecord({ schemaVersion: CURRENT_SCHEMA + 5, accounts: [1] }, { onWarn: message => warnings.push(message) })
  assert.equal(newer, true)
  assert.deepEqual(data.accounts, [1])
  assert.equal(warnings.length, 1)
  assert.match(warnings[0], /高于当前程序支持/)
})

test('withSchema：写入当前版本且不修改入参', () => {
  const input = { accounts: [] }
  const record = withSchema(input)
  assert.equal(record.schemaVersion, CURRENT_SCHEMA)
  assert.equal(input.schemaVersion, undefined)
})