// 重新生成 panel.html：panel_template.html + panel_theme.css
// 只用仓库内相对路径，换机器也能跑；改完模板/样式务必执行一次，否则 /admin 还是旧的。
import { readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)))
const template = readFileSync(path.join(root, 'panel_template.html'), 'utf8')
const theme = readFileSync(path.join(root, 'panel_theme.css'), 'utf8')
if (!template.includes('/*__WB_CSS__*/')) throw new Error('panel_template.html 缺少 /*__WB_CSS__*/ 占位符')
const out = template.replace('/*__WB_CSS__*/', theme)
writeFileSync(path.join(root, 'panel.html'), out)
console.log(`panel.html ${Buffer.byteLength(out)} bytes (template ${Buffer.byteLength(template)}, theme ${Buffer.byteLength(theme)})`)
