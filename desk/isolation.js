import {existsSync,lstatSync,mkdirSync,mkdtempSync,readdirSync,readFileSync,realpathSync,rmSync,writeFileSync} from 'node:fs'
import path from 'node:path'
import {tmpdir} from 'node:os'
import {executable,linux,localSandbox,requireThat,run,windows} from './process.js'
import {stageFiles} from './staging.js'
import {manifest} from './sandbox.js'
import {seedRustCache} from './witness-rust-cache.js'
import {backends,systemEnv} from './backends.js'
import {harnesses} from './harnesses.js'
export {accountEnvironment,codexHome,hasLogin,loginNeeded,signIn} from './harnesses.js'

// What one kind of program may reach besides the workspace and scratch.
function access(kind,{binary,harness:prepared,script,goRoot,rustRoots=[]},paths) {
  const harness=harnesses[kind]
  if(harness)return {...harness.sandbox(prepared,binary,paths),network:{hosts:harness.domains}}
  const read=[binary]
  if(kind==='go')read.push(goRoot)
  if(kind==='rust')read.push(...rustRoots)
  if(kind==='custom' && script)read.push(script)
  return {read,write:[],environment:{},network:null}
}

const goEnvironment=(goRoot,temp,paths)=>({HOME:temp,USERPROFILE:temp,LOCALAPPDATA:temp,APPDATA:temp,
  GOROOT:goRoot,GOENV:'off',GOFLAGS:'',GOTOOLCHAIN:'local',GOWORK:'off',GOPROXY:'off',GOSUMDB:'off',
  CGO_ENABLED:'0',GOTMPDIR:temp,GOPATH:paths.join(temp,'go'),GOCACHE:paths.join(temp,'go-cache'),
  GOMODCACHE:paths.join(temp,'go-modcache'),GOTELEMETRYDIR:paths.join(temp,'go-telemetry')})

function rustEnvironment(tools,scratch,temp,paths) {
  const homeRoot=paths.parse(temp).root
  const env={PATH:tools.path.join(paths.delimiter),HOME:temp,USERPROFILE:temp,LOCALAPPDATA:temp,APPDATA:temp,
    HOMEDRIVE:homeRoot.slice(0,2),HOMEPATH:temp.slice(2),CARGO_HOME:paths.join(scratch,'cargo-home'),RUSTUP_HOME:paths.join(scratch,'rustup'),
    CARGO_TARGET_DIR:paths.join(scratch,'target'),CARGO_NET_OFFLINE:'true',CARGO_TERM_COLOR:'never',CARGO_INCREMENTAL:'0',RUST_BACKTRACE:'0',
    HATT_RUST_TEMP:temp,RUSTC:tools.rustc,RUSTDOC:paths.join(paths.dirname(tools.rustc),'rustdoc.exe')}
  if(tools.linker)Object.assign(env,{[tools.linkerEnv]:tools.linker,LIB:tools.libraries.join(paths.delimiter),
    INCLUDE:tools.includes.join(paths.delimiter)})
  return env
}

// The launcher command for one program, from host state that isolated() resolved.
// Pure: pass another backend and path module to check a different platform.
export function launchPlan({backend,paths=path,env={},node,launcher,scratch,kind='command',named,binary,args=[],write=false,
  endpoint,harness,script,goRoot,rust,rustScript}) {
  const temp=paths.join(scratch,'temp')
  const allowed=access(kind,{binary,harness,script,goRoot,rustRoots:rust?.roots},paths)
  if(kind==='go')Object.assign(allowed.environment,goEnvironment(goRoot,temp,paths))
  if(kind==='rust') {
    Object.assign(allowed.environment,rustEnvironment(rust,scratch,temp,paths))
    args=['-e',rustScript,'--',rust.cargo,...args]
  }
  const program=harnesses[kind]?[binary]:backend.program(named,binary)
  return backend.launch({...allowed,launcher,scratch,state:paths.join(scratch,'launcher'),temp,writable:write,
    network:allowed.network && {...allowed.network,endpoint},command:[...program,...args]},{env,node})
}

// Permission arguments for one kind with resolved paths. Go and Rust run only in MXC.
export function sandboxArgs({kind='command',binary,scratch,write,...resolved}) {
  const backend=linux && !['go','rust'].includes(kind)?backends.linux:backends.mxc
  const allowed=access(kind,{binary,harness:resolved,...resolved},path)
  return backend.launch({...allowed,scratch,writable:write,command:[binary]},{env:{}}).args
}

// Recognize output from the launcher itself, before the requested program started.
export const launcherFailure=text=>(windows?backends.mxc:backends.linux).failure(text)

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

// The CLI and command sandboxes are siblings on both platforms. Commands get a fresh empty home,
// no CLI credentials, no provider proxy and no access to the MCP listener.
export async function isolated(cwd,file,args,options,{kind='command',home,write=false,endpoint,rustScript,rustInputs}={}) {
  const backend=localSandbox
  requireThat(backend,'Agent isolation requires Windows 11 or Linux. No host fallback.')
  requireThat(windows || !['go','rust'].includes(kind),'Use Docker to run this toolchain on Linux.')
  const launcher=backend.locate({executable,realpath:realpathSync.native})
  const goRoot=kind==='go' && path.join(process.env.ProgramFiles||'','Go')
  const goBinary=goRoot && path.join(goRoot,'bin','go.exe')
  if(kind==='go')requireThat(file==='go' && path.isAbsolute(goRoot) && existsSync(goBinary) &&
    realpathSync.native(goRoot)===goRoot && realpathSync.native(goBinary)===goBinary && lstatSync(goBinary).isFile(),
    'Install Go under Program Files to use the offline Windows runtime.')
  const named=goBinary || executable(file)
  const binary=goBinary || realpathSync.native(named)
  // Codex refuses to keep its Linux helpers below /tmp and would add a warning to every failed command.
  const scratch=realpathSync.native(mkdtempSync(path.join(linux && existsSync('/var/tmp')?'/var/tmp':tmpdir(),'hatt-private-')))
  const deadline=Date.now()+1000*options.seconds
  try {
    mkdirSync(path.join(scratch,'launcher'))
    mkdirSync(path.join(scratch,'temp'))
    const request={backend,env:process.env,node:realpathSync.native(process.execPath),launcher,scratch,
      kind,named,binary,args,write,endpoint,goRoot,rustScript}
    const harness=harnesses[kind]
    if(harness)request.harness=harness.prepare({home})
    else if(kind==='rust') {
      const tools=await rustTools(scratch,options)
      const cargoHome=path.join(scratch,'cargo-home')
      mkdirSync(cargoHome)
      if(rustInputs.args.includes('test'))await seedRustCache({...rustInputs,cargoHome,signal:options.signal})
      request.rust={...tools,roots:tools.roots.map(root=>realpathSync.native(root))}
      const remaining=(deadline-Date.now())/1000
      requireThat(remaining>0,`Timed out after ${options.seconds}s.`)
      options={...options,seconds:remaining}
    } else if(kind==='custom' && args[0] && path.isAbsolute(args[0]) && /\.(?:[cm]?js|py|ps1)$/i.test(args[0])) {
      requireThat(lstatSync(args[0]).isFile(),'Use a regular custom CLI script.')
      request.script=realpathSync.native(args[0])
    }
    const plan=launchPlan(request)
    return await run(cwd,plan.file,plan.args,{...options,environment:plan.environment})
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
