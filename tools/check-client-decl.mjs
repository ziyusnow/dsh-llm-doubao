/**
 * 检查本插件的 dsh.client 声明是否合法，以及 inject 的包能不能解析到。
 *
 *   node tools/check-client-decl.mjs
 *
 * 以前这里写死了作者本机的 DSH 装路径，换台机器直接崩；现在交给 lib/dsh-locate.js 探测。
 */
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { locateDshPackage } from '../lib/dsh-locate.js'

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)))
const target = join(ROOT, 'package.json')
const pkg = JSON.parse(readFileSync(target, 'utf8'))
const decl = pkg.dsh?.client
console.log('包名:', pkg.name)
console.log('dsh.client:', JSON.stringify(decl))
if (!decl) { console.log('❌ 没有 dsh.client'); process.exit(1) }
if (typeof decl.platform !== 'string') { console.log('❌ platform 不是 string'); process.exit(1) }
if (decl.platform !== 'web') { console.log('❌ platform 不是 web'); process.exit(1) }
const clientRel = pkg.exports?.['./client']
console.log('exports["./client"]:', clientRel)
if (typeof clientRel !== 'string') { console.log('❌ 缺 ./client 导出'); process.exit(1) }
const clientPath = join(ROOT, clientRel)
console.log('client 文件存在:', existsSync(clientPath))

let bad = 0
for (const dep of decl.inject ?? []) {
  const dir = locateDshPackage(dep)
  const hasClient = dir ? Boolean(JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')).exports?.['./client']) : false
  console.log(`  inject ${dep}: ${dir ? '存在' : '❌ 缺失'}${dir ? (hasClient ? ' (有 client bundle)' : ' ⚠ 无 client bundle') : ''}`)
  if (!dir) bad++
}
console.log(bad === 0 ? '✅ inject 全部可解析' : `❌ ${bad} 个 inject 包缺失`)
if (bad > 0) {
  console.log('  （在 DSH 环境外运行本脚本时，用 set DSH_NODE_MODULES=<dsh>/node_modules 指定搜索目录）')
}
