import {existsSync} from 'node:fs'
import {spawn,spawnSync} from 'node:child_process'
import {fileURLToPath} from 'node:url'

const app=fileURLToPath(new URL('../target/HATT/HATT.exe',import.meta.url))
if(!existsSync(app)) {
  const build=spawnSync(process.execPath,[process.env.npm_execpath,'run','desktop:build'],{stdio:'inherit'})
  if(build.status!==0)process.exit(build.status??1)
}
const child=spawn(app,[],{stdio:'ignore',detached:true})
child.on('error',error=>{console.error(error.message);process.exitCode=1})
child.unref()
