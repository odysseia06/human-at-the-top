import { copyFileSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'

if (process.platform !== 'win32') throw new Error('This packaging target requires Windows.')
const root = fileURLToPath(new URL('../', import.meta.url))
const out = join(root, 'target', 'HATT')
const runtime = join(out,'runtime')
mkdirSync(join(runtime,'desk'), {recursive:true})
mkdirSync(join(runtime,'web'), {recursive:true})
copyFileSync(join(root,'web','names.js'),join(runtime,'web','names.js'))
copyFileSync(join(root,'target','desktop','release','hatt-desktop.exe'), join(out,'HATT.exe'))
copyFileSync(join(root,'target','release','hatt.exe'), join(runtime,'hatt.exe'))
copyFileSync(process.execPath, join(runtime,'node.exe'))
writeFileSync(join(runtime,'package.json'), '{"private":true,"type":"module"}\n')
for (const name of readdirSync(join(root,'desk'))) {
  if (name.endsWith('.js') && !['stop.js','server.js'].includes(name)) {
    copyFileSync(join(root,'desk',name),join(runtime,'desk',name))
  }
}
console.log(join(out,'HATT.exe'))
