import {existsSync,lstatSync,mkdirSync,mkdtempSync,realpathSync,rmSync,writeFileSync} from 'node:fs'
import path from 'node:path'
import {tmpdir} from 'node:os'
import {executable,linux,localSandbox,requireThat,run,windows} from './process.js'
import {stageFiles} from './staging.js'
import {manifest} from './sandbox.js'
import {seedRustCache} from './witness-rust-cache.js'
import {backends} from './backends.js'
import {harnesses} from './harnesses.js'
import {freshLogin} from './codex-account.js'
import {attach,cargoEnvironment,detach,lacksCrates,lacksRust,missingCrates,rustTool,toolchainProfile,windowsNodeCommand,witnessRustTools} from './toolchains.js'
export {accountDir,codexHome,hasLogin,loginNeeded,signIn,withLogin} from './harnesses.js'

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

const rustEnvironment=(tools,scratch,temp,paths)=>({PATH:tools.path.join(paths.delimiter),HOME:temp,USERPROFILE:temp,
  LOCALAPPDATA:temp,APPDATA:temp,HOMEDRIVE:paths.parse(temp).root.slice(0,2),HOMEPATH:temp.slice(2),
  ...cargoEnvironment(tools,scratch,paths),RUSTUP_HOME:paths.join(scratch,'rustup'),CARGO_TERM_COLOR:'never',RUST_BACKTRACE:'0',
  HATT_RUST_TEMP:temp})

// The launcher command for one program, from host state that isolated() resolved.
// Pure: pass another backend and path module to check a different platform.
export function launchPlan({backend,paths=path,env={},node,launcher,scratch,kind='command',named,binary,args=[],write=false,
  endpoint,harness,script,goRoot,rust,rustScript,toolchain}) {
  const temp=paths.join(scratch,'temp')
  const allowed=access(kind,{binary,harness,script,goRoot,rustRoots:rust?.roots},paths)
  if(toolchain) {
    // Profile folders come first, also for grandchildren such as npm running cargo.
    const key=Object.keys(env).find(name=>/^path$/i.test(name)) || 'PATH'
    allowed.read.push(...toolchain.read)
    Object.assign(allowed.environment,toolchain.environment,
      {[key]:[...toolchain.path,...(env[key]?[env[key]]:[])].join(paths.delimiter)})
  }
  if(kind==='go')Object.assign(allowed.environment,goEnvironment(goRoot,temp,paths))
  if(kind==='rust') {
    Object.assign(allowed.environment,rustEnvironment(rust,scratch,temp,paths))
    args=['-e',rustScript,'--',rust.cargo,...args]
  }
  const adapter=harnesses[kind]
  const program=adapter?[binary]:backend.program(named,binary)
  if(adapter?.contained)args=adapter.contained(args)
  return backend.launch({...allowed,launcher,scratch,state:paths.join(scratch,'launcher'),temp,writable:write,
    network:allowed.network && {...allowed.network,endpoint},loopback:!!toolchain,command:[...program,...args]},{env,node})
}

// Permission arguments for one kind with resolved paths. Go and Rust run only in MXC.
export function sandboxArgs({kind='command',binary,scratch,write,...resolved}) {
  const backend=linux && backends.linux.kinds.includes(kind)?backends.linux:backends.mxc
  const allowed=access(kind,{binary,harness:resolved,...resolved},path)
  return backend.launch({...allowed,scratch,writable:write,command:[binary]},{env:{}}).args
}

// Recognize output from the launcher itself, before the requested program started.
export const launcherFailure=text=>!!localSandbox?.failure(text)

// The CLI and command sandboxes are siblings on both platforms. Commands get a fresh empty home,
// no CLI credentials, no provider proxy and no access to the MCP listener. A command with a
// toolchain request ({files, project, policy}) also gets the project's Rust and Node profiles.
// So does a Full tools CLI session, once for all of its native commands.
export async function isolated(cwd,file,args,options,{kind='command',home,write=false,endpoint,rustScript,rustInputs,toolchain}={}) {
  const backend=localSandbox
  requireThat(backend,'Agent isolation requires Windows 11 or Linux. No host fallback.')
  requireThat(backend.kinds.includes(kind),backend.unsupported)
  const launcher=backend.locate({executable,realpath:realpathSync.native})
  const goRoot=kind==='go' && path.join(process.env.ProgramFiles||'','Go')
  const goBinary=goRoot && path.join(goRoot,'bin','go.exe')
  if(kind==='go')requireThat(file==='go' && path.isAbsolute(goRoot) && existsSync(goBinary) &&
    realpathSync.native(goRoot)===goRoot && realpathSync.native(goBinary)===goBinary && lstatSync(goBinary).isFile(),
    'Install Go under Program Files to use the offline Windows runtime.')
  // A session's copy of the Codex login is discarded, so refresh an old one on the host first.
  if(kind==='codex')await freshLogin(home,options.seconds,{signal:options.signal})
  const scratch=realpathSync.native(mkdtempSync(path.join(backend.scratchRoot(),'hatt-private-')))
  const deadline=Date.now()+1000*options.seconds
  let profile,capture,links=[]
  try {
    mkdirSync(path.join(scratch,'launcher'))
    mkdirSync(path.join(scratch,'temp'))
    const command=kind==='command'
    if(toolchain && (command || harnesses[kind])) {
      profile=await toolchainProfile({...toolchain,checkout:cwd,scratch,command:command?file:undefined,
        signal:options.signal,seconds:options.seconds})
      const node=command && windows && profile.node && windowsNodeCommand(file,args,profile.node)
      if(node)[file,args]=node
    }
    const named=goBinary || executable(file,command?profile?.path:[])
    // A rustup proxy (a link on Linux, a copy on Windows) needs a Rust profile.
    // Say why there is none instead of letting the proxy fail in the sandbox.
    if(profile && !profile.rust && rustTool.test(path.basename(named)) &&
      existsSync(path.join(path.dirname(named),'rustup'+path.extname(named))))
      throw Error(profile.problem || 'Include the project’s Cargo.toml in the file scope to run Rust tools.')
    const binary=goBinary || realpathSync.native(named)
    const request={backend,env:process.env,node:realpathSync.native(process.execPath),launcher,scratch,
      kind,named,binary,args,write,endpoint,goRoot,rustScript,toolchain:profile}
    const harness=harnesses[kind]
    if(harness)request.harness=harness.prepare({home,scratch})
    else if(kind==='rust') {
      const tools=await witnessRustTools(scratch,options)
      const cargoHome=path.join(scratch,'cargo-home')
      mkdirSync(cargoHome)
      if(rustInputs.args.includes('test'))await seedRustCache({...rustInputs,cargoHome,signal:options.signal})
      request.rust={...tools,roots:tools.roots.map(root=>realpathSync.native(root))}
    } else if(kind==='custom' && args[0] && path.isAbsolute(args[0]) && /\.(?:[cm]?js|py|ps1)$/i.test(args[0])) {
      requireThat(lstatSync(args[0]).isFile(),'Use a regular custom CLI script.')
      request.script=realpathSync.native(args[0])
    }
    if(kind==='rust' || profile) {
      const remaining=(deadline-Date.now())/1000
      requireThat(remaining>0,`Timed out after ${options.seconds}s.`)
      options={...options,seconds:remaining}
    }
    const plan=launchPlan(request)
    links=attach(profile?.links||[])
    // Keep the program's own error stream apart to judge toolchain failures.
    capture=options.capture || {}
    return await run(cwd,plan.file,plan.args,{...options,capture,environment:plan.environment})
  } catch(error) {
    // A missing crate or Rust toolchain says nothing about the patch. A CLI session's
    // error stream is its own, so judge commands only.
    if(kind==='command') {
      if(lacksCrates(profile,error,capture))error.toolchain=missingCrates
      else if(lacksRust(profile,error,capture))error.toolchain=profile.problem
      if(profile?.notes.length && Number.isInteger(error.exitCode)) {
        error.notes=profile.notes
        error.message+='\n'+profile.notes.join('\n')
      }
    }
    throw error
  } finally {
    try {detach(links)}
    finally {rmSync(scratch,{recursive:true,force:true,maxRetries:4})}
  }
}

// project is the owner's checkout, where installed dependencies may live.
export async function checkCopy(dir,policy,command,options,project) {
  const copy=realpathSync.native(mkdtempSync(path.join(tmpdir(),'hatt-check-')))
  try {
    const staged=stageFiles(dir,copy,policy,await manifest(dir,policy,options.signal),options.signal)
    const files=[...staged.keys()]
    if(options.capture)options.capture.files=files
    return await isolated(copy,command[0],command.slice(1),options,{write:true,toolchain:{files,project,policy}})
  }finally{rmSync(copy,{recursive:true,force:true,maxRetries:4})}
}

export async function probeIsolation({signal}={}) {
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
    const out=await isolated(dir,process.execPath,['-e',source],{seconds:15,signal})
    requireThat(out.trim()==='scoped','Sandbox probe failed.')
    return {checked:true}
  } finally {rmSync(parent,{recursive:true,force:true,maxRetries:4})}
}
