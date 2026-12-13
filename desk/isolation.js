import {existsSync,lstatSync,mkdirSync,mkdtempSync,readdirSync,readFileSync,realpathSync,rmSync,writeFileSync} from 'node:fs'
import path from 'node:path'
import {homedir,tmpdir} from 'node:os'
import {executable,requireThat,run,windows} from './process.js'
import {stageFiles} from './staging.js'
import {manifest} from './sandbox.js'
import {seedRustCache} from './witness-rust-cache.js'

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
export function sandboxArgs({kind,binary,scratch,account,login,script,goRoot,rustRoots=[],write}) {
  const roots={':minimal':'read',':workspace_roots':write?'write':'read',[scratch]:'write'}
  if(kind==='codex') {
    roots[path.dirname(binary)]='read'
    roots[account]='write'
  }else {
    roots[binary]='read'
    if(kind==='go')roots[goRoot]='read'
    if(kind==='rust')for(const root of rustRoots)roots[root]='read'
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

const installedRust='Install a default Windows Rust toolchain with rustup to use offline Cargo in MXC.'
const installedMsvc='Install Visual Studio C++ Build Tools and a Windows SDK to use the MSVC Rust toolchain in MXC.'

async function rustTools(cwd,options) {
  // List installed tools from scratch so the probe cannot read a project toolchain file.
  const environment=systemEnv()
  if(process.env.RUSTUP_HOME)environment.RUSTUP_HOME=process.env.RUSTUP_HOME
  const probes={signal:options.signal,seconds:Math.min(options.seconds,8),max:16000,environment}
  const listed=await run(cwd,'rustup',['toolchain','list','--verbose'],probes).catch(error=>{
    options.signal?.throwIfAborted()
    throw Error(installedRust,{cause:error})
  })
  const match=/^\S+?-(x86_64|i686|aarch64)-pc-windows-(msvc|gnu) \([^)]*\bdefault\b[^)]*\) (.+)$/m.exec(listed)
  requireThat(match && path.isAbsolute(match[3].trim()),installedRust)
  const [,,abi,location]=match
  const toolchain=realpathSync.native(location.trim())
  const bin=path.join(toolchain,'bin')
  const cargo=path.join(bin,'cargo.exe')
  const rustc=path.join(bin,'rustc.exe')
  const lib=path.join(toolchain,'lib')
  requireThat([cargo,rustc].every(file=>lstatSync(file,{throwIfNoEntry:false})?.isFile()) &&
    lstatSync(lib,{throwIfNoEntry:false})?.isDirectory(),installedRust)
  const tools={cargo,rustc,roots:[bin,lib],path:[bin,path.join(process.env.SystemRoot||'','System32')]}
  if(abi==='gnu')return tools

  const architecture={x86_64:'x64',i686:'x86',aarch64:'arm64'}[match[1]]
  const hostArchitecture={x64:'x64',ia32:'x86',arm64:'arm64'}[process.arch]
  const programs=process.env['ProgramFiles(x86)']||process.env.ProgramFiles||''
  const vswhere=path.join(programs,'Microsoft Visual Studio','Installer','vswhere.exe')
  requireThat(path.isAbsolute(vswhere) && existsSync(vswhere),installedMsvc)
  const visualStudio=(await run(cwd,vswhere,['-latest','-products','*','-requires',
    'Microsoft.VisualStudio.Component.VC.Tools.x86.x64','-property','installationPath'],probes)).trim()
  requireThat(path.isAbsolute(visualStudio),installedMsvc)
  const vc=path.join(visualStudio,'VC')
  const version=readFileSync(path.join(vc,'Auxiliary','Build','Microsoft.VCToolsVersion.default.txt'),'utf8').trim()
  requireThat(/^\d+(?:\.\d+){2}$/.test(version),installedMsvc)
  const toolRoot=path.join(vc,'Tools','MSVC',version)
  const compiler=path.join(toolRoot,'bin','Host'+hostArchitecture,architecture)
  const vcLib=path.join(toolRoot,'lib',architecture)
  const sdk=path.join(programs,'Windows Kits','10')
  const sdkLib=path.join(sdk,'Lib')
  requireThat(existsSync(sdkLib),installedMsvc)
  const libs=readdirSync(sdkLib,{withFileTypes:true}).filter(entry=>entry.isDirectory() && /^10\.\d+\.\d+\.\d+$/.test(entry.name))
    .map(entry=>entry.name).sort((a,b)=>b.localeCompare(a,undefined,{numeric:true}))
  const sdkVersion=libs.find(dir=>existsSync(path.join(sdkLib,dir,'um',architecture,'kernel32.lib')) &&
    existsSync(path.join(sdkLib,dir,'ucrt',architecture,'ucrt.lib')))
  requireThat(existsSync(path.join(compiler,'link.exe')) && existsSync(path.join(vcLib,'libcmt.lib')) && sdkVersion,installedMsvc)
  tools.libraries=[vcLib,...['um','ucrt'].map(name=>path.join(sdkLib,sdkVersion,name,architecture))]
  tools.includes=[path.join(toolRoot,'include'),...['shared','um','ucrt','winrt'].map(name=>path.join(sdk,'Include',sdkVersion,name))]
    .filter(dir=>existsSync(dir))
  const sdkBin=path.join(sdk,'bin',sdkVersion,hostArchitecture)
  if(existsSync(sdkBin)) {
    tools.path.unshift(sdkBin)
    tools.roots.push(sdkBin)
  }
  tools.path.unshift(compiler)
  tools.roots.push(compiler,...tools.libraries,...tools.includes)
  tools.linker=path.join(compiler,'link.exe')
  tools.linkerEnv='CARGO_TARGET_'+match[1].toUpperCase()+'_PC_WINDOWS_MSVC_LINKER'
  return tools
}

// The CLI and command sandboxes are siblings. Commands get a fresh empty home,
// no CLI credentials, no provider proxy and no access to the MCP listener.
export async function isolated(cwd,file,args,options,{kind='command',home,write=false,rustScript,rustInputs}={}) {
  requireThat(windows,'This build requires Windows MXC for agent isolation. No host fallback.')
  const launcher=executable('codex')
  const goRoot=kind==='go' && path.join(process.env.ProgramFiles||'','Go')
  const goBinary=goRoot && path.join(goRoot,'bin','go.exe')
  if(kind==='go')requireThat(file==='go' && path.isAbsolute(goRoot) && existsSync(goBinary) &&
    realpathSync.native(goRoot)===goRoot && realpathSync.native(goBinary)===goBinary && lstatSync(goBinary).isFile(),
    'Install Go under Program Files to use the offline Windows runtime.')
  const binary=goBinary || realpathSync.native(executable(file))
  const scratch=realpathSync.native(mkdtempSync(path.join(tmpdir(),'hatt-private-')))
  const deadline=Date.now()+1000*options.seconds
  try {
    const account=path.join(scratch,'launcher')
    const temp=path.join(scratch,'temp')
    mkdirSync(account)
    mkdirSync(temp)
    const env={...systemEnv(),CODEX_HOME:account,TEMP:temp,TMP:temp,NO_COLOR:'1',NO_PROXY:'localhost,127.0.0.1'}
    const settings={kind,binary,scratch,goRoot,write}
    if(kind==='codex') {
      requireThat(hasLogin(home),loginNeeded)
      settings.account=env.CODEX_HOME=accountEnvironment(home).CODEX_HOME
    } else if(kind==='go') {
      Object.assign(env,{HOME:temp,USERPROFILE:temp,LOCALAPPDATA:temp,APPDATA:temp,
        GOROOT:goRoot,GOENV:'off',GOFLAGS:'',GOTOOLCHAIN:'local',GOWORK:'off',GOPROXY:'off',GOSUMDB:'off',
        CGO_ENABLED:'0',GOTMPDIR:temp,GOPATH:path.join(temp,'go'),GOCACHE:path.join(temp,'go-cache'),
        GOMODCACHE:path.join(temp,'go-modcache'),GOTELEMETRYDIR:path.join(temp,'go-telemetry')})
    } else if(kind==='rust') {
      const tools=await rustTools(scratch,options)
      const cargoHome=path.join(scratch,'cargo-home')
      mkdirSync(cargoHome)
      if(rustInputs.args.includes('test'))await seedRustCache({...rustInputs,cargoHome,signal:options.signal})
      const homeRoot=path.parse(temp).root
      Object.assign(env,{PATH:tools.path.join(path.delimiter),HOME:temp,USERPROFILE:temp,LOCALAPPDATA:temp,APPDATA:temp,
        HOMEDRIVE:homeRoot.slice(0,2),HOMEPATH:temp.slice(2),CARGO_HOME:cargoHome,RUSTUP_HOME:path.join(scratch,'rustup'),
        CARGO_TARGET_DIR:path.join(scratch,'target'),CARGO_NET_OFFLINE:'true',CARGO_TERM_COLOR:'never',CARGO_INCREMENTAL:'0',RUST_BACKTRACE:'0',
        HATT_RUST_TEMP:temp,RUSTC:tools.rustc,RUSTDOC:path.join(path.dirname(tools.rustc),'rustdoc.exe')})
      if(tools.linker)Object.assign(env,{[tools.linkerEnv]:tools.linker,LIB:tools.libraries.join(path.delimiter),
        INCLUDE:tools.includes.join(path.delimiter)})
      settings.rustRoots=tools.roots.map(root=>realpathSync.native(root))
      args=['-e',rustScript,'--',tools.cargo,...args]
      const remaining=(deadline-Date.now())/1000
      requireThat(remaining>0,`Timed out after ${options.seconds}s.`)
      options={...options,seconds:remaining}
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
