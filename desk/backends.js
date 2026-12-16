import {accessSync,constants} from 'node:fs'
import {tmpdir} from 'node:os'
import path from 'node:path'

// Each backend enforces one sandbox spec on one platform. The spec states intent only:
// launcher      resolved launcher from locate()
// scratch       private writable folder, removed after the run
// state, temp   folders inside scratch for the launcher and the program
// writable      whether the workspace (the working directory) is writable
// read, write   further paths the program may read or write
// network       null for no network, or {hosts, endpoint} for listed hosts plus HATT's local tool endpoint
// loopback      whether an offline program may reach servers it starts on its own loopback
// command       resolved program and arguments
// environment   program variables over the backend's base environment
// Argument and environment construction stay pure so every platform can be checked anywhere.

const system=/^(PATH|SystemRoot|WINDIR|COMSPEC|USERPROFILE|HOMEDRIVE|HOMEPATH|LOCALAPPDATA|APPDATA|PATHEXT|TEMP|TMP|LANG|ProgramFiles|ProgramData)$/i
export const systemEnv=(env=process.env)=>Object.fromEntries(Object.entries(env).filter(([k])=>system.test(k)))
const table=values=>'{'+Object.entries(values).map(([key,value])=>JSON.stringify(key)+'='+JSON.stringify(value)).join(',')+'}'

// Codex's sandbox command runs bubblewrap on Linux and MXC on Windows from one permission profile.
function codexArgs(spec,offline,support=[],command=spec.command) {
  const roots={':minimal':'read',':workspace_roots':spec.writable?'write':'read',[spec.scratch]:'write'}
  for(const file of spec.read)roots[file]='read'
  for(const file of spec.write)roots[file]='write'
  for(const file of support)roots[file]??='read'
  const network=spec.network?['--enable','network_proxy','-c','permissions.hatt.network.enabled=true',
    '-c','permissions.hatt.network.allow_local_binding=true',
    '-c','permissions.hatt.network.domains='+table(Object.fromEntries([...spec.network.hosts,'127.0.0.1'].map(h=>[h,'allow'])))]:offline
  return ['sandbox','--include-managed-config','-P','hatt','-c','windows.sandbox="mxc"',
    '-c','permissions.hatt.filesystem='+table(roots),...network,'--',...command]
}
const codexEnvironment=(spec,host,platform)=>Object.assign({...systemEnv(host.env),CODEX_HOME:spec.state,
  TEMP:spec.temp,TMP:spec.temp,NO_COLOR:'1',NO_PROXY:'localhost,127.0.0.1'},platform,spec.environment)

// Linux gives each sandbox its own loopback. Listen there on HATT's tool port
// and forward requests through the managed proxy, then run the CLI unchanged.
const toolRelay=`
const http=require('node:http')
const {spawn}=require('node:child_process')
const [port,binary,...args]=process.argv.slice(1)
const proxy=new URL(process.env.HTTP_PROXY)
const server=http.createServer((req,res)=>{
  const out=http.request({host:proxy.hostname,port:proxy.port,method:req.method,headers:req.headers,agent:false,
    path:'http://127.0.0.1:'+port+req.url},reply=>{
    res.writeHead(reply.statusCode,reply.headers)
    reply.pipe(res)
  })
  out.on('error',()=>{if(!res.headersSent)res.writeHead(502);res.end()})
  res.on('close',()=>out.destroy())
  req.pipe(out)
})
server.on('error',error=>{console.error('HATT tool relay: '+error.message);process.exit(125)})
server.listen(Number(port),'127.0.0.1',()=>{
  const child=spawn(binary,args,{stdio:'inherit'})
  child.on('error',error=>{console.error('HATT tool relay: '+error.message);process.exit(125)})
  child.on('close',code=>process.exit(code??125))
})`

const linux={
  id:'linux',
  name:'Linux sandbox',
  // Program kinds this backend can run. Witness Go and Rust use Docker on Linux.
  kinds:['claude','codex','custom','command'],
  unsupported:'Use Docker to run this toolchain on Linux.',
  locate:({executable,realpath})=>realpath(executable('codex')),
  // Codex refuses to keep its Linux helpers below /tmp and would add a warning to every failed command.
  // A check that runs HATT's own tests sees a read-only /var/tmp.
  scratchRoot() {
    try {
      accessSync('/var/tmp',constants.W_OK)
      return '/var/tmp'
    } catch {return tmpdir()}
  },
  // One Linux binary can serve several commands and choose by the name it was
  // started with. Resolving the link alone could run a different program.
  program(named,binary) {
    const name=path.posix.basename(named)
    // A Rust toolchain profile puts the real tools first on PATH. Without one,
    // the rustup proxy would look for toolchains the sandbox hides.
    if(path.posix.basename(binary)==='rustup' && name!=='rustup')
      throw Error(name+' comes from rustup. HATT runs Rust tools only for a project with Cargo.toml in the file scope and an installed rustup toolchain.')
    if(/^\/(?:usr|bin|sbin)\//.test(named))return [named]
    return path.posix.basename(binary)===name?[binary]:
      ['/bin/bash','--noprofile','--norc','-c','exec -a "$0" "$@"',named,binary]
  },
  launch(spec,host) {
    // The launcher starts itself again inside the sandbox.
    const support=spec.launcher?[spec.launcher]:[]
    let command=spec.command
    // Each sandbox has its own loopback, which the host cannot see (checked by a test).
    // The launcher points every proxy variable at a proxy that refuses local
    // addresses, so a check could not reach a server it started itself.
    if(!spec.network && spec.loopback)command=['/usr/bin/env',...['NO_PROXY','no_proxy'].map(key=>key+'=localhost,127.0.0.1,::1'),...command]
    if(spec.network?.endpoint) {
      support.push(host.node)
      command=[host.node,'-e',toolRelay,'--',new URL(spec.network.endpoint).port,...command]
    }
    // Codex's plain offline mode on Linux rejects the socket calls Node makes on
    // its own stdio, so nested test output disappears. A private network namespace
    // whose proxy allows no destination keeps the output and stays offline.
    const offline=['--enable','network_proxy','-c','permissions.hatt.network.enabled=true',
      '-c','permissions.hatt.network.allow_local_binding=false','-c','permissions.hatt.network.domains={}']
    return {file:spec.launcher,args:codexArgs(spec,offline,support,command),
      environment:codexEnvironment(spec,host,{HOME:spec.temp,TMPDIR:spec.temp})}
  },
  // Output from the launcher itself, before the requested program started.
  failure:text=>/^bwrap: |panicked at linux-sandbox\/|^HATT tool relay: /m.test(text)
}

const mxc={
  id:'mxc',
  name:'Windows MXC',
  kinds:['claude','codex','custom','command','go','rust'],
  locate:({executable})=>executable('codex'),
  scratchRoot:()=>tmpdir(),
  program:(named,binary)=>[binary],
  // MXC reaches the tool endpoint through the allowed loopback address.
  launch:(spec,host)=>({file:spec.launcher,args:codexArgs(spec,['-c','permissions.hatt.network.enabled=false']),
    environment:codexEnvironment(spec,host)}),
  failure:text=>/MXC launcher:/i.test(text)
}

export const backends=Object.freeze({__proto__:null,linux,mxc})
export const backendFor=platform=>platform==='win32'?mxc:platform==='linux'?linux:null
