import test from 'node:test'
import assert from 'node:assert/strict'
import { organizationIdFromAccess, identityFromAccess, switchIdentity, renewAuth } from '../lib/account.mjs'

function fakeJwt(payload) {
  const enc = obj => Buffer.from(JSON.stringify(obj)).toString('base64url')
  return `${enc({ alg: 'HS256' })}.${enc(payload)}.sig`
}

test('组织 id：从 access token 的 biz_org_id/org_id 解析，非法 token 返回空', () => {
  assert.equal(organizationIdFromAccess(fakeJwt({ uid: 'u', biz_org_id: 'org-123' })), 'org-123')
  assert.equal(organizationIdFromAccess(fakeJwt({ uid: 'u', org_id: 'org-456' })), 'org-456')
  assert.equal(organizationIdFromAccess(fakeJwt({ uid: 'u' })), '')
  assert.equal(organizationIdFromAccess('not-a-jwt'), '')
  assert.equal(organizationIdFromAccess(''), '')
})

test('身份：登录/刷新后的身份以 token 的 user_id/sub 为准（不能沿用旧 uid）', () => {
  assert.deepEqual(
    identityFromAccess(fakeJwt({ user_id: 'u-new', email: 'new@dingtalk.local', username: '朱' })),
    { uid: 'u-new', email: 'new@dingtalk.local', name: '朱', isBiz: false, orgId: '', teamId: '' },
  )
  assert.deepEqual(
    identityFromAccess(fakeJwt({ sub: 'sub-1', email: 'a@b', name: '名字' })),
    { uid: 'sub-1', email: 'a@b', name: '名字', isBiz: false, orgId: '', teamId: '' },
  )
  // 企业身份的 token：is_biz=true + biz_org_id/biz_team_id
  assert.deepEqual(
    identityFromAccess(fakeJwt({ user_id: 'u-biz', is_biz: true, biz_org_id: 'org-1', biz_team_id: 'team-1' })),
    { uid: 'u-biz', email: '', name: '', isBiz: true, orgId: 'org-1', teamId: 'team-1' },
  )
  const empty = { uid: '', email: '', name: '', isBiz: false, orgId: '', teamId: '' }
  assert.deepEqual(identityFromAccess('not-a-jwt'), empty)
  assert.deepEqual(identityFromAccess(''), empty)
})

const runtime = { wasmPath: 'x.wasm', version: '2.6.2', releaseVersion: '2.6.2-26121502' }

test('身份切换：企业身份带 target=biz + team_id，个人带 target=c，返回新 token 与团队信息', async () => {
  const seen = []
  const fetchImpl = async (url, init) => {
    seen.push({ url, body: JSON.parse(init.body) })
    return new Response(JSON.stringify({
      code: 'ok',
      data: {
        access_token: fakeJwt({ user_id: 'u-biz', is_biz: true, biz_team_id: 'team-1' }),
        identity: { org_id: 'org-1', team_id: 'team-1', org_type: 'enterprise' },
      },
    }), { headers: { 'content-type': 'application/json' } })
  }
  const auth = { access: fakeJwt({ user_id: 'u-c' }), machineId: 'm' }
  const sw = await switchIdentity(auth, runtime, { target: 'biz', teamId: 'team-1', fetchImpl })
  assert.equal(seen[0].body.target, 'biz')
  assert.equal(seen[0].body.team_id, 'team-1')
  assert.match(seen[0].url, /\/api\/v1\/adapter\/auth\/switch$/)
  assert.equal(sw.target, 'biz')
  assert.equal(sw.teamId, 'team-1')
  assert.equal(identityFromAccess(sw.access).uid, 'u-biz')

  await switchIdentity(auth, runtime, { target: 'c', fetchImpl })
  assert.deepEqual(seen[1].body, { target: 'c' })
  await assert.rejects(() => switchIdentity(auth, runtime, { target: 'biz', teamId: '', fetchImpl }), /团队 id/)
})

test('刷新：账号固定在企业身份时，renewAuth 必须带 target=biz + team_id（否则会退回个人套餐）', async () => {
  const bodies = []
  const fetchImpl = async (url, init) => {
    bodies.push(JSON.parse(init.body))
    return new Response(JSON.stringify({
      device_token: fakeJwt({ user_id: 'u-biz', is_biz: true, biz_team_id: 'team-1', exp: 9999999999 }),
      refresh_token: 'r2',
    }), { headers: { 'content-type': 'application/json' } })
  }
  const auth = { access: fakeJwt({ user_id: 'u' }), refresh: 'r1', machineId: 'm' }
  const biz = await renewAuth(auth, runtime, { identity: { target: 'biz', teamId: 'team-1' }, fetchImpl })
  assert.equal(bodies[0].target, 'biz')
  assert.equal(bodies[0].team_id, 'team-1')
  assert.equal(biz.uid, 'u-biz')
  await renewAuth(auth, runtime, { identity: { target: 'c' }, fetchImpl })
  assert.equal(bodies[1].target, 'c')
  assert.equal('team_id' in bodies[1], false)
})
