import {existsSync,lstatSync,mkdirSync,readdirSync,readFileSync,readlinkSync,realpathSync,statSync,symlinkSync,unlinkSync,writeFileSync} from 'node:fs'
import path from 'node:path'
import {executable,git,requireThat,run} from './process.js'
import {systemEnv} from './backends.js'
import {missingDependency,seedRustCache} from './witness-rust-cache.js'

// Toolchain profiles let a command or check use the owner's installed Rust and
// Node in the local sandbox. A profile adds read-only roots, variables and PATH
// entries to the sandbox spec. Nothing here downloads, and nothing exposes the
// host Cargo home, npm configuration or the rest of the home folder.

// Whether child is parent or below it. path.win32 compares without case.
const contains=(parent,child,paths=path)=>{
  const relative=paths.relative(parent,child)
  return !relative.startsWith('..') && !paths.isAbsolute(relative)
}
const inside=(parent,child,paths=path)=>contains(parent,child,paths) && !!paths.relative(parent,child)
const unixName=name=>name.split('/')
export const rustTool=/^(?:cargo|rustc|rustdoc|rustfmt|clippy-driver|cargo-[\w-]+|rust-(?:gdb|gdbgui|lldb|analyzer))(?:\.exe)?$/i
const nodeTool=/^(?:node|npm|npx|pnpm|yarn|corepack)(?:\.exe|\.cmd)?$/i

// Pure: the sandbox view of one resolved Rust toolchain. Witness adds its own
// home, rustup and output settings on top.
export function cargoEnvironment(tools,scratch,paths=path) {
  const environment={CARGO_HOME:paths.join(scratch,'cargo-home'),CARGO_TARGET_DIR:paths.join(scratch,'target'),
    CARGO_NET_OFFLINE:'true',CARGO_INCREMENTAL:'0',RUSTC:tools.rustc,
    RUSTDOC:paths.join(paths.dirname(tools.rustc),'rustdoc'+paths.extname(tools.rustc))}
  if(tools.linker)Object.assign(environment,{[tools.linkerEnv]:tools.linker,LIB:tools.libraries.join(paths.delimiter),
    INCLUDE:tools.includes.join(paths.delimiter)})
  return environment
}
export const rustProfile=(tools,scratch,paths=path)=>({read:tools.roots,path:tools.path,environment:cargoEnvironment(tools,scratch,paths)})

// Pure: expose the Node binary and its global modules, never the folder around
// them, which can be a shared one such as ~/.local/bin. Programs find node, npm
// and npx through a private folder in scratch.
export function nodeProfile({node,modules,tools,scratch,platform=process.platform}) {
  const paths=platform==='win32'?path.win32:path.posix
  const shims=paths.join(scratch,'node-bin')
  const read=[node,...(modules?[modules]:[])]
  const environment={npm_config_cache:paths.join(scratch,'temp','npm-cache'),npm_config_update_notifier:'false'}
  if(platform!=='win32')return {read,path:[shims],environment,node:{node,tools},
    shims:[{name:'node',link:node},...tools.map(({name,target})=>({name,link:target}))]}
  // Links need extra rights on Windows. Command files start Node with the tool's script.
  const quote=file=>'"'+file.replaceAll('%','%%')+'"'
  return {read,path:[shims,paths.dirname(node)],environment,node:{node,tools},
    shims:tools.map(({name,target})=>({name:name+'.cmd',text:'@'+quote(node)+' '+quote(target)+' %*\r\n'}))}
}

// Pure: on Windows, npm and npx on PATH are scripts that cannot start without a
// shell. Run their JavaScript entry with the profile's node.exe instead.
export function windowsNodeCommand(file,args,{node,tools}) {
  const name=/^(npm|npx)(?:\.cmd)?$/i.exec(file)?.[1].toLowerCase()
  const tool=name && tools.find(entry=>entry.name===name)
  return tool?[node,[tool.target,...args]]:null
}

// The tools that belong to one Node installation. Unix installs link them from
// <prefix>/bin into <prefix>/lib/node_modules. Windows keeps node_modules beside node.exe.
function nodeTools(node) {
  const bin=path.dirname(node)
  if(process.platform==='win32') {
    const modules=path.join(bin,'node_modules')
    const tools=[['npm','npm/bin/npm-cli.js'],['npx','npm/bin/npx-cli.js'],['corepack','corepack/dist/corepack.js']]
      .map(([name,file])=>({name,target:path.join(modules,...file.split('/'))})).filter(tool=>existsSync(tool.target))
    return {modules:existsSync(modules)?realpathSync.native(modules):undefined,tools}
  }
  if(path.basename(bin)!=='bin')return {tools:[]}
  let modules=path.join(path.dirname(bin),'lib','node_modules')
  if(!existsSync(modules))return {tools:[]}
  modules=realpathSync.native(modules)
  const tools=[]
  for(const entry of readdirSync(bin,{withFileTypes:true})) {
    if(!entry.isSymbolicLink() || entry.name==='node' || !/^[\w.-]+$/.test(entry.name))continue
    try {
      const target=realpathSync.native(path.join(bin,entry.name))
      if(inside(modules,target))tools.push({name:entry.name,target})
    } catch {}
  }
  return {modules,tools}
}

const installedRust='Install a default Windows Rust toolchain with rustup to use offline Cargo in MXC.'
const installedMsvc='Install Visual Studio C++ Build Tools and a Windows SDK to use the MSVC Rust toolchain in MXC.'

// The MSVC linker, libraries and headers for one Windows toolchain architecture.
async function msvcTools(tools,arch,cwd,probes) {
  const architecture={x86_64:'x64',i686:'x86',aarch64:'arm64'}[arch]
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
  tools.linkerEnv='CARGO_TARGET_'+arch.toUpperCase()+'_PC_WINDOWS_MSVC_LINKER'
  return tools
}

// rustup 1.28 and later honor RUSTUP_AUTO_INSTALL=0. As a second guard, any
// download it still attempts goes to a name that cannot resolve.
const nowhere='https://rustup-disabled.invalid'
const rustupEnvironment=()=>{
  const environment={...systemEnv(),RUSTUP_AUTO_INSTALL:'0',RUSTUP_DIST_SERVER:nowhere,RUSTUP_UPDATE_ROOT:nowhere+'/rustup'}
  for(const key of ['HOME','RUSTUP_HOME'])if(process.env[key])environment[key]=process.env[key]
  return environment
}

// Witness keeps using the default toolchain. Its probe runs from scratch so it
// cannot read a project toolchain file.
export async function witnessRustTools(cwd,options) {
  const environment=systemEnv()
  if(process.env.RUSTUP_HOME)environment.RUSTUP_HOME=process.env.RUSTUP_HOME
  const probes={signal:options.signal,seconds:Math.min(options.seconds,8),max:16000,environment}
  const listed=await run(cwd,'rustup',['toolchain','list','--verbose'],probes).catch(error=>{
    options.signal?.throwIfAborted()
    throw Error(installedRust,{cause:error})
  })
  const match=/^\S+?-(x86_64|i686|aarch64)-pc-windows-(msvc|gnu) \([^)]*\bdefault\b[^)]*\) (.+)$/m.exec(listed)
  requireThat(match && path.isAbsolute(match[3].trim()),installedRust)
  const [,arch,abi,location]=match
  const toolchain=realpathSync.native(location.trim())
  const bin=path.join(toolchain,'bin')
  const cargo=path.join(bin,'cargo.exe')
  const rustc=path.join(bin,'rustc.exe')
  const lib=path.join(toolchain,'lib')
  requireThat([cargo,rustc].every(file=>lstatSync(file,{throwIfNoEntry:false})?.isFile()) &&
    lstatSync(lib,{throwIfNoEntry:false})?.isDirectory(),installedRust)
  const tools={cargo,rustc,roots:[bin,lib],path:[bin,path.join(process.env.SystemRoot||'','System32')]}
  return abi==='gnu'?tools:msvcTools(tools,arch,cwd,probes)
}

const firstLine=text=>String(text||'').split(/\r?\n/).map(line=>line.replace(/^error:\s*/,'').replace(/\.$/,'').trim()).find(Boolean)||''

// A rustup directory override for the original project, which a copy elsewhere would miss.
async function directoryOverride(project,cwd,probes) {
  const listed=await run(cwd,'rustup',['override','list'],probes)
  let best
  for(const line of listed.split(/\r?\n/)) {
    const [dir,name]=line.split('\t').map(part=>part.trim())
    if(!name || !/^[\w.+-]{1,128}$/.test(name) || !path.isAbsolute(dir))continue
    if(contains(dir,project) && (!best || dir.length>best[0].length))best=[dir,name]
  }
  return best?.[1]
}

// Ask rustup on the host which toolchain the project selects, honoring toolchain
// files and overrides with auto install off. Accept only an installed toolchain
// inside rustup's own folder, so a project cannot expose an arbitrary path.
export async function projectRustTools({checkout,project,manifests,scratch,signal,seconds}) {
  const relative=manifests.map(name=>path.posix.dirname(name)).sort((a,b)=>unixName(a).length-unixName(b).length || (a<b?-1:1))[0]
  const cwd=path.join(checkout,...unixName(relative))
  const environment=rustupEnvironment()
  const probes={signal,seconds:Math.min(seconds,8),max:16000,environment,captureFailure:true}
  const ask=(args,dir=scratch)=>run(dir,'rustup',args,probes).then(out=>out.trim()).catch(error=>{
    signal?.throwIfAborted()
    throw Error('Rust tools are unavailable: '+(firstLine(error.message)||'rustup did not answer')+
      '. Install the toolchain with rustup on this computer. HATT never downloads toolchains.',{cause:error})
  })
  try {executable('rustup')}
  catch {throw Error('Install Rust with rustup to run Cargo in the local sandbox.')}
  const version=/^rustup (\d+)\.(\d+)\.\d+/m.exec(await ask(['--version']))
  requireThat(version && (Number(version[1])>1 || Number(version[2])>=28),
    'Update rustup to 1.28 or newer with rustup self update. Older versions can download toolchains while HATT checks them.')
  if(project) {
    const override=await directoryOverride(path.join(project,...unixName(relative)),scratch,probes).catch(()=>undefined)
    if(override)environment.RUSTUP_TOOLCHAIN=override
  }
  const home=await ask(['show','home'])
  const rustc=await ask(['which','rustc'],cwd)
  requireThat(path.isAbsolute(home) && path.isAbsolute(rustc),'rustup returned an unexpected toolchain location.')
  const toolchains=realpathSync.native(path.join(home,'toolchains'))
  const toolchain=realpathSync.native(path.dirname(path.dirname(rustc)))
  requireThat(path.dirname(toolchain)===toolchains,
    'Use a Rust toolchain installed by rustup. HATT does not expose linked or custom toolchain folders.')
  const bin=path.join(toolchain,'bin'),suffix=process.platform==='win32'?'.exe':''
  const tools={cargo:path.join(bin,'cargo'+suffix),rustc:path.join(bin,'rustc'+suffix),roots:[toolchain],path:[bin]}
  requireThat([tools.cargo,tools.rustc].every(file=>lstatSync(file,{throwIfNoEntry:false})?.isFile()),
    'The selected Rust toolchain has no cargo or rustc. Reinstall it with rustup.')
  if(process.platform!=='win32')return tools
  const triple=/-(x86_64|i686|aarch64)-pc-windows-(msvc|gnu)$/.exec(path.basename(toolchain))
  requireThat(triple,'Use a Windows MSVC or GNU Rust toolchain.')
  return triple[2]==='gnu'?tools:msvcTools(tools,triple[1],scratch,probes)
}

// The Node the owner runs, through version managers and shims. The probe runs in
// an empty folder so a project version pin cannot start a download.
async function nodeBinary(scratch,signal) {
  let shim
  try {shim=executable('node')} catch {return}
  const out=await run(scratch,shim,['-e','process.stdout.write("\\n"+JSON.stringify(process.execPath))'],
    {signal,seconds:8,max:16000}).catch(()=>'')
  let node
  try {node=JSON.parse(out.trim().split('\n').at(-1))} catch {return}
  if(typeof node!=='string' || !path.isAbsolute(node))return
  node=realpathSync.native(node)
  return lstatSync(node).isFile()?node:undefined
}

// Dependency folders the owner installed. Each must be ignored by the project's
// own rules, sit beside a package.json in the checkout and resolve to a folder
// named node_modules inside the project. Anything else in the checkout is kept.
export async function dependencyLinks({files,checkout,project,signal}) {
  const result={links:[],notes:[]}
  if(!project)return result
  const root=realpathSync.native(project)
  const names=[...new Set(files.filter(name=>/(?:^|\/)package\.json$/.test(name)).map(name=>path.posix.join(path.posix.dirname(name),'node_modules')))]
    .filter(name=>!unixName(name).slice(0,-1).includes('node_modules'))
  if(!names.length)return result
  const listed=await git(root,['check-ignore','-z','--stdin'],{signal,input:names.join('\0'),captureFailure:true}).catch(error=>{
    if(error.exitCode===1)return ''
    throw error
  })
  const ignored=new Set(listed.split('\0').filter(Boolean))
  for(const name of names) {
    if(!ignored.has(name) || files.some(file=>file.startsWith(name+'/')))continue
    const at=path.join(checkout,...unixName(name))
    if(!existsSync(path.join(path.dirname(at),'package.json')) || lstatSync(at,{throwIfNoEntry:false}))continue
    const original=path.join(root,...unixName(name))
    if(!lstatSync(original,{throwIfNoEntry:false}))continue
    const target=realpathSync.native(original)
    // Never link another folder. Checks that do not need it still run.
    if(!inside(root,target) || path.basename(target)!=='node_modules' || !statSync(target).isDirectory()) {
      result.notes.push('HATT did not link '+name+' because it resolves outside the project.')
      continue
    }
    result.links.push({at,target})
  }
  return result
}

// Read-only dependencies appear at the matching place in the copy through a link
// (a junction on Windows). The sandbox may read the target but never write it.
// The copy is canonical, so each link's folder must keep its own real path.
// Links HATT made and has not removed yet. A listing of a live workspace skips
// exactly these, whatever the project's ignore rules say.
export const attached=new Set()
export function attach(links) {
  const made=[]
  try {
    for(const link of links) {
      requireThat(realpathSync.native(path.dirname(link.at))===path.dirname(link.at),'The copy moved before its dependencies were linked.')
      symlinkSync(link.target,link.at,process.platform==='win32'?'junction':'dir')
      made.push(link)
      attached.add(link.at)
    }
  } catch(error) {
    detach(made)
    throw error
  }
  return made
}
// Remove only a link HATT made, at the place it made it. The program may have
// replaced a parent folder with a link into the owner's checkout, or the link
// itself. Then the path leads elsewhere, so leave it: removing the disposable
// copy afterwards deletes links without following them.
export function detach(links) {
  for(const {at,target} of links) {
    attached.delete(at)
    try {
      const parent=path.dirname(at)
      if(realpathSync.native(parent)!==parent || !lstatSync(at,{throwIfNoEntry:false})?.isSymbolicLink())continue
      if(path.relative(path.resolve(parent,readlinkSync(at).replace(/^\\\\\?\\/,'')),target)==='')unlinkSync(at)
    } catch {}
  }
}

// Host state for one command's toolchains, or a whole CLI session's when command is
// absent. Call after the scratch folder exists. A project that merely contains
// Cargo.toml still runs non-Rust commands when no Rust toolchain is installed; the
// reason is kept for a Rust command. A session always gets Node, which agents run directly.
export async function toolchainProfile({files,checkout,scratch,project,policy,command,signal,seconds}) {
  const profile={read:[],path:[],environment:{},links:[],notes:[],rust:false,problem:''}
  const add=part=>{
    profile.read.push(...part.read)
    profile.path.push(...part.path)
    Object.assign(profile.environment,part.environment)
  }
  const manifests=files.filter(name=>/(?:^|\/)Cargo\.toml$/.test(name))
  if(manifests.length) {
    try {
      const rust=rustProfile(await projectRustTools({checkout,project,manifests,scratch,signal,seconds}),scratch)
      // Every captured workspace root brings its own lockfile.
      const roots=manifests.filter(name=>files.includes(path.posix.join(path.posix.dirname(name),'Cargo.lock')))
      await seedRustCache({dir:checkout,files,manifests:roots,policy,cargoHome:rust.environment.CARGO_HOME,signal}).catch(error=>{
        throw Error('HATT could not prepare the offline Cargo cache. '+error.message,{cause:error})
      })
      add(rust)
      profile.rust=true
    } catch(error) {
      signal?.throwIfAborted()
      profile.problem=error.message
    }
  }
  if(files.some(name=>/(?:^|\/)package\.json$/.test(name)) || !command || nodeTool.test(path.basename(command))) {
    const node=await nodeBinary(path.join(scratch,'temp'),signal)
    if(node) {
      const part=nodeProfile({node,...nodeTools(node),scratch})
      const shims=part.path[0]
      mkdirSync(shims)
      for(const shim of part.shims) {
        if(shim.link)symlinkSync(shim.link,path.join(shims,shim.name))
        else writeFileSync(path.join(shims,shim.name),shim.text,{flag:'wx'})
      }
      add(part)
      profile.node=part.node
    }
    const {links,notes}=await dependencyLinks({files,checkout,project,signal})
    profile.links=links
    profile.notes.push(...notes)
    profile.read.push(...links.map(link=>link.target))
  }
  return profile
}

export const missingCrates='Cargo needs crates that are not in this computer’s Cargo cache. Run cargo fetch for the project on this computer, then try again. HATT never downloads crates.'
// Judge only Cargo's own error stream, so a test that prints the same words is still a test failure.
export const lacksCrates=(profile,error,capture)=>profile?.rust && Number.isInteger(error.exitCode) && missingDependency(capture?.stderr??'')
// The project needs Rust but its toolchain could not be prepared, and a program
// such as npm then could not find cargo. Shells and Node report it like this.
const rustMissing=/^(?:.*[\s:])?(?:cargo|rustc|rustdoc|rustfmt|rustup|cargo-[\w-]+)(?:\.exe)?['"]?: (?:command not found|not found|No such file or directory|Permission denied)\s*$|^'(?:cargo|rustc|rustup)(?:\.exe)?' is not recognized as an internal or external command|The term '(?:cargo|rustc|rustup)(?:\.exe)?' is not recognized|\bspawn (?:cargo|rustc|rustup)(?:\.exe)? ENOENT\b/m
export const lacksRust=(profile,error,capture)=>!!profile?.problem && !profile.rust && Number.isInteger(error.exitCode) &&
  rustMissing.test(capture?.stderr??'')
