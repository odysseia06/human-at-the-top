import {existsSync,lstatSync,mkdirSync,mkdtempSync,realpathSync,rmSync,writeFileSync} from 'node:fs'
import path from 'node:path'
import {homedir,tmpdir} from 'node:os'
import {executable,requireThat,run,windows} from './process.js'
import {stageFiles} from './staging.js'
import {manifest} from './sandbox.js'

const domains={
  codex:['chatgpt.com','auth.openai.com','api.openai.com','ws.chatgpt.com'],
  claude:['api.anthropic.com','platform.claude.com','claude.ai']
}
const system=/^(PATH|SystemRoot|WINDIR|COMSPEC|USERPROFILE|HOMEDRIVE|HOMEPATH|LOCALAPPDATA|APPDATA|PATHEXT|TEMP|TMP|LANG|ProgramFiles|ProgramData)$/i
const systemEnv=()=>Object.fromEntries(Object.entries(process.env).filter(([k])=>system.test(k)))
export const codexHome=home=>path.join(home,'codex-account')
export function hasLogin(home) {
  const dir=codexHome(home),file=path.join(dir,'auth.json')
  try {return lstatSync(dir).isDirectory() && lstatSync(file).isFile()}
  catch {return false}
}
export function accountEnvironment(home) {
  const dir=codexHome(home)
  mkdirSync(dir,{recursive:true})
  requireThat(realpathSync.native(dir)===dir,'HATT account storage must be a local directory without links.')
  return {...systemEnv(),CODEX_HOME:dir,NO_COLOR:'1'}
}
export const loginNeeded='Sign in to HATT’s separate Codex account under Agents → Connections first.'

// Only the official, user-triggered login and account reader run outside MXC.
// Neither receives a project path, agent prompt or user-supplied arguments.
export async function signIn(home) {
  const environment=accountEnvironment(home)
  await run(environment.CODEX_HOME,'codex',['-c','cli_auth_credentials_store="file"','login'],
    {environment,seconds:360,max:64000})
  requireThat(hasLogin(home),loginNeeded)
}

const table=values=>'{'+Object.entries(values).map(([key,value])=>JSON.stringify(key)+'='+JSON.stringify(value)).join(',')+'}'
export function sandboxArgs({kind,binary,scratch,account,login,script,write}) {
  const roots={':minimal':'read',':workspace_roots':write?'write':'read',[scratch]:'write'}
  if(kind==='codex') {
    roots[path.dirname(binary)]='read'
    roots[account]='write'
  }else {
    roots[binary]='read'
    if(kind==='claude' && login)roots[login]='read'
    if(kind==='custom' && script)roots[script]='read'
  }
  const hosts=domains[kind]
  const network=hosts?['--enable','network_proxy','-c','permissions.hatt.network.enabled=true',
    '-c','permissions.hatt.network.allow_local_binding=true',
    '-c','permissions.hatt.network.domains='+table(Object.fromEntries([...hosts,'127.0.0.1'].map(h=>[h,'allow'])))]:
    ['-c','permissions.hatt.network.enabled=false']
  return ['sandbox','--include-managed-config','-P','hatt','-c','windows.sandbox="mxc"',
    '-c','permissions.hatt.filesystem='+table(roots),...network,'--',binary]
}

// The CLI and command sandboxes are siblings. Commands get a fresh empty home,
// no CLI credentials, no provider proxy and no access to the MCP listener.
export async function isolated(cwd,file,args,options,{kind='command',home,write=false}={}) {
  requireThat(windows,'This build requires Windows MXC for agent isolation. No host fallback.')
  const launcher=executable('codex')
  const binary=realpathSync.native(executable(file))
  const scratch=realpathSync.native(mkdtempSync(path.join(tmpdir(),'hatt-private-')))
  try {
    const account=path.join(scratch,'launcher')
    const temp=path.join(scratch,'temp')
    mkdirSync(account)
    mkdirSync(temp)
    const env={...systemEnv(),CODEX_HOME:account,TEMP:temp,TMP:temp,NO_COLOR:'1',NO_PROXY:'localhost,127.0.0.1'}
    const settings={kind,binary,scratch,write}
    if(kind==='codex') {
      requireThat(hasLogin(home),loginNeeded)
      settings.account=env.CODEX_HOME=accountEnvironment(home).CODEX_HOME
    } else if(kind==='claude') {
      env.CLAUDE_CONFIG_DIR=path.resolve(process.env.CLAUDE_CONFIG_DIR||path.join(homedir(),'.claude'))
      const login=path.join(env.CLAUDE_CONFIG_DIR,'.credentials.json')
      if(existsSync(login)) {
        requireThat(lstatSync(login).isFile() && realpathSync.native(login)===login,'Use a regular Claude sign-in file.')
        settings.login=login
      }
      env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC='1'
      env.CLAUDE_CODE_DISABLE_AUTO_MEMORY='1'
      env.DISABLE_AUTOUPDATER='1'
    } else if(kind==='custom' && args[0] && path.isAbsolute(args[0]) && /\.(?:[cm]?js|py|ps1)$/i.test(args[0])) {
      requireThat(lstatSync(args[0]).isFile(),'Use a regular custom CLI script.')
      settings.script=realpathSync.native(args[0])
    }
    const command=[...sandboxArgs(settings),...args]
    return await run(cwd,launcher,command,{...options,environment:env})
  } finally {
    rmSync(scratch,{recursive:true,force:true,maxRetries:4})
  }
}

export async function checkCopy(dir,policy,command,options) {
  const copy=realpathSync.native(mkdtempSync(path.join(tmpdir(),'hatt-check-')))
  try {
    stageFiles(dir,copy,policy,await manifest(dir,policy,options.signal),options.signal)
    return await isolated(copy,command[0],command.slice(1),options,{write:true})
  }finally{rmSync(copy,{recursive:true,force:true,maxRetries:4})}
}

export async function probeIsolation() {
  const parent=realpathSync.native(mkdtempSync(path.join(tmpdir(),'hatt-probe-')))
  const dir=path.join(parent,'work')
  try {
    mkdirSync(dir)
    writeFileSync(path.join(parent,'outside.txt'),'outside')
    writeFileSync(path.join(dir,'inside.txt'),'inside')
    const source=`const fs=require('node:fs')
      if(fs.readFileSync('inside.txt','utf8')!=='inside')process.exit(1)
      try{fs.readFileSync('../outside.txt');process.exit(2)}catch{}
      try{fs.writeFileSync('inside.txt','change');process.exit(3)}catch{}
      console.log('scoped')`
    const out=await isolated(dir,process.execPath,['-e',source],{seconds:15})
    requireThat(out.trim()==='scoped','Sandbox probe failed.')
    return {checked:true}
  } finally {rmSync(parent,{recursive:true,force:true,maxRetries:4})}
}
