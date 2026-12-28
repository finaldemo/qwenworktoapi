// 前端冒烟测试（零依赖、静态检查）：
// 1) panel.html 与模板+主题构建一致；2) 内联脚本能被 JS 引擎解析（语法错误直接挂）；
// 3) 面板调用的 /admin/api/* 动作都能在后端路由表里找到（防前后端接口漂移）；
// 4) 关键页面容器存在。
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import vm from 'node:vm'

const read = name => readFileSync(new URL(`../${name}`, import.meta.url), 'utf8')
const template = read('panel_template.html')
const theme = read('panel_theme.css')
const built = read('panel.html')
const adminApi = read('lib/admin-api.mjs')

test('panel.html 与 panel_template.html + panel_theme.css 构建结果一致', () => {
  assert.ok(template.includes('/*__WB_CSS__*/'))
  assert.equal(built, template.replace('/*__WB_CSS__*/', theme), '改了模板/样式后必须运行 npm run build:panel')
})

test('内联脚本语法可解析（无 SyntaxError）', () => {
  const scripts = [...template.matchAll(/<script(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/gi)].map(match => match[1])
  assert.ok(scripts.length > 0, '模板应包含内联脚本')
  for (const code of scripts) {
    assert.doesNotThrow(() => new vm.Script(code, { filename: 'panel.html' }), '面板内联脚本必须能通过语法解析')
  }
})

test('面板调用的管理 API 动作都在后端路由表中注册', () => {
  const routes = new Set([...adminApi.matchAll(/route\(\s*'(?:GET|POST)',\s*'([^']+)'/g)].map(match => match[1]))
  assert.ok(routes.size >= 30, `应解析出完整路由表，实际 ${routes.size}`)

  const actions = new Set()
  for (const match of template.matchAll(/api\(\s*'([^']+)'/g)) actions.add(match[1])
  for (const match of template.matchAll(/api\(\s*"([^"]+)"/g)) actions.add(match[1])
  for (const match of template.matchAll(/fetch\(\s*'\/admin\/api\/([^']+)'/g)) actions.add(match[1])
  for (const match of template.matchAll(/fetch\(\s*"\/admin\/api\/([^"]+)"/g)) actions.add(match[1])
  assert.ok(actions.size >= 20, `应解析出足够多的面板接口调用，实际 ${actions.size}`)

  const missing = []
  for (const raw of actions) {
    const action = raw.split('?')[0]
    if (!action) continue
    // 动态拼接（如 media/gallery/<id>/file）只要求后端存在对应动态路由实现
    if (action.endsWith('/') || action.startsWith('media/gallery/')) {
      assert.match(adminApi, /media\/gallery\//, '后端应实现媒体画廊动态路由')
      continue
    }
    if (!routes.has(action)) missing.push(raw)
  }
  assert.deepEqual(missing, [], `面板调用了后端未注册的接口：${missing.join(', ')}`)
})

test('面板包含关键页面容器与导航', () => {
  for (const marker of ['id="nav"', 'id="qwMain"', 'function api(', "api('session')"]) {
    assert.ok(template.includes(marker), `panel_template.html 缺少 ${marker}`)
  }
})

test('弹窗关闭必须限定在当前弹窗（页面还有隐藏的登录/强制改密遮罩）', () => {
  // 曾经用 document.querySelector('.qw-modal-mask') 移除，结果删掉的是排在最前面的隐藏登录遮罩，
  // 当前身份切换弹窗一直留在页面上。现在改为从触发按钮 closest 找到自己的弹窗。
  assert.equal(template.includes("document.querySelector('.qw-modal-mask')?.remove()"), false)
  assert.equal(template.includes("querySelectorAll('.qw-modal-mask .qw-btn')"), false)
  assert.ok(template.includes('doIdentity(this,'), '身份切换按钮应把触发按钮传给 doIdentity')
  assert.ok(template.includes('async function doIdentity(btn,'))
  assert.ok(template.includes("const mask = btn?.closest('.qw-modal-mask') || null;"))
})
