import test from 'node:test'
import assert from 'node:assert/strict'
import {execFileSync} from 'node:child_process'
import {createHash} from 'node:crypto'
import {createServer} from 'node:net'
import {once} from 'node:events'
import {accessSync,chmodSync,constants,existsSync,lstatSync,mkdirSync,mkdtempSync,readdirSync,readFileSync,realpathSync,rmSync,symlinkSync,writeFileSync} from 'node:fs'
import {homedir,tmpdir} from 'node:os'
import path from 'node:path'
import {backends,systemEnv} from '../backends.js'
import {checkCopy,isolated,launchPlan,launcherFailure} from '../isolation.js'
import {attach,cargoEnvironment,detach,dependencyLinks,lacksCrates,lacksRust,nodeProfile,projectRustTools,rustProfile,windowsNodeCommand} from '../toolchains.js'
import {defaultsFor} from '../policy.js'
import {executable,findExecutable,linux,localSandbox} from '../process.js'
import {loginNeeded} from '../harnesses.js'
import {requiresMxc} from './mxc.js'

const linuxOnly={skip:!linux?'Linux sandbox only':requiresMxc.skip}

function folder(t,prefix='hatt-toolchain-') {
  const dir=realpathSync.native(mkdtempSync(path.join(tmpdir(),prefix)))
  t.after(()=>rmSync(dir,{recursive:true,force:true,maxRetries:3}))
  return dir
}
function put(dir,files) {
  for(const [name,text] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(dir,name)),{recursive:true})
    writeFileSync(path.join(dir,name),text)
  }
}
const git=(dir,...args)=>execFileSync('git',['-C',dir,'-c','user.name=HATT Tests','-c','user.email=hatt@example.invalid',...args],{encoding:'utf8'})
function repo(t,files) {
  const dir=folder(t,'hatt-toolchain-repo-')
  put(dir,files)
  git(dir,'init','-q')
  git(dir,'add','-A')
  git(dir,'commit','-qm','fixture')
  return dir
}
const options=()=>({signal:AbortSignal.timeout(240000),seconds:200,max:64000,clip:true,captureFailure:true})

test('profiles build each platform’s paths and expose only the Node binary and its modules',()=>{
  const win=path.win32,posix=path.posix
  const tools={cargo:'C:\\R\\bin\\cargo.exe',rustc:'C:\\R\\bin\\rustc.exe',roots:['C:\\R'],path:['C:\\VC','C:\\R\\bin'],
    libraries:['C:\\L\\a','C:\\L\\b'],includes:['C:\\I'],linker:'C:\\VC\\link.exe',linkerEnv:'CARGO_TARGET_X86_64_PC_WINDOWS_MSVC_LINKER'}
  assert.deepEqual(rustProfile(tools,'C:\\Temp\\s',win),{read:['C:\\R'],path:['C:\\VC','C:\\R\\bin'],environment:{
    CARGO_HOME:'C:\\Temp\\s\\cargo-home',CARGO_TARGET_DIR:'C:\\Temp\\s\\target',CARGO_NET_OFFLINE:'true',CARGO_INCREMENTAL:'0',
    RUSTC:'C:\\R\\bin\\rustc.exe',RUSTDOC:'C:\\R\\bin\\rustdoc.exe',CARGO_TARGET_X86_64_PC_WINDOWS_MSVC_LINKER:'C:\\VC\\link.exe',
    LIB:'C:\\L\\a;C:\\L\\b',INCLUDE:'C:\\I'}})
  const unix=cargoEnvironment({rustc:'/r/bin/rustc'},'/s',posix)
  assert.equal(unix.RUSTDOC,'/r/bin/rustdoc')
  assert.equal(unix.CARGO_HOME,'/s/cargo-home')
  assert.ok(!('LIB' in unix))

  // Only the binary and its global modules are readable, never the folder around them.
  const local=nodeProfile({node:'/home/o/.local/bin/node',modules:'/home/o/.local/lib/node_modules',scratch:'/s',platform:'linux',
    tools:[{name:'npm',target:'/home/o/.local/lib/node_modules/npm/bin/npm-cli.js'}]})
  assert.deepEqual(local.read,['/home/o/.local/bin/node','/home/o/.local/lib/node_modules'])
  assert.deepEqual(local.path,['/s/node-bin'])
  assert.deepEqual(local.shims,[{name:'node',link:'/home/o/.local/bin/node'},{name:'npm',link:'/home/o/.local/lib/node_modules/npm/bin/npm-cli.js'}])
  assert.equal(local.environment.npm_config_cache,'/s/temp/npm-cache')
  assert.deepEqual(nodeProfile({node:'/home/o/node',tools:[],scratch:'/s',platform:'linux'}).read,['/home/o/node'])
  const windows=nodeProfile({node:'C:\\Users\\O\\AppData\\Local\\bin\\node.exe',modules:'C:\\Users\\O\\AppData\\Local\\bin\\node_modules',
    scratch:'C:\\s',platform:'win32',tools:[{name:'npm',target:'C:\\Users\\O\\AppData\\Local\\bin\\node_modules\\npm\\bin\\npm-cli.js'}]})
  assert.deepEqual(windows.read,['C:\\Users\\O\\AppData\\Local\\bin\\node.exe','C:\\Users\\O\\AppData\\Local\\bin\\node_modules'])
  assert.deepEqual(windows.path,['C:\\s\\node-bin','C:\\Users\\O\\AppData\\Local\\bin'])
  assert.deepEqual(windows.shims,[{name:'npm.cmd',
    text:'@"C:\\Users\\O\\AppData\\Local\\bin\\node.exe" "C:\\Users\\O\\AppData\\Local\\bin\\node_modules\\npm\\bin\\npm-cli.js" %*\r\n'}])
  assert.match(nodeProfile({node:'C:\\100%\\node.exe',scratch:'C:\\s',platform:'win32',tools:[{name:'npx',target:'C:\\100%\\x.js'}]}).shims[0].text,
    /^@"C:\\100%%\\node\.exe" "C:\\100%%\\x\.js" %\*/)
})

test('a toolchain profile reaches the launch on both platforms and leads the owner’s PATH',()=>{
  const toolchain={read:['/r','/p/node_modules'],path:['/r/bin','/n/bin'],environment:{CARGO_HOME:'/s/cargo-home'}}
  const base={node:'/usr/bin/node',launcher:'/bin/codex',scratch:'/s',named:'/bin/bash',binary:'/bin/bash',args:['-c','npm test'],toolchain}
  const unix=launchPlan({...base,backend:backends.linux,paths:path.posix,env:{PATH:'/usr/bin:/bin',SECRET:'x'}})
  assert.equal(unix.environment.PATH,'/r/bin:/n/bin:/usr/bin:/bin')
  assert.equal(unix.environment.CARGO_HOME,'/s/cargo-home')
  assert.ok(!('SECRET' in unix.environment))
  assert.match(unix.args.join(' '),/"\/r"="read","\/p\/node_modules"="read"/)
  assert.doesNotMatch(unix.args.join(' '),/"\/p\/node_modules"="write"/)
  // The program may reach servers it starts on its own loopback.
  assert.deepEqual(unix.args.slice(-7),['--','/usr/bin/env','NO_PROXY=localhost,127.0.0.1,::1','no_proxy=localhost,127.0.0.1,::1','/bin/bash','-c','npm test'])
  const plain=launchPlan({...base,toolchain:undefined,backend:backends.linux,paths:path.posix,env:{PATH:'/usr/bin'}})
  assert.ok(!plain.args.includes('/usr/bin/env'))

  const windows=launchPlan({...base,backend:backends.mxc,paths:path.win32,scratch:'C:\\s',named:'C:\\w\\pwsh.exe',binary:'C:\\w\\pwsh.exe',
    env:{Path:'C:\\Windows;C:\\Windows\\System32'},toolchain:{read:['C:\\R'],path:['C:\\R\\bin','C:\\N'],environment:{}}})
  assert.equal(windows.environment.Path,'C:\\R\\bin;C:\\N;C:\\Windows;C:\\Windows\\System32')
  assert.ok(!('PATH' in windows.environment))
  assert.match(windows.args.join(' '),/"C:\\\\R"="read"/)
  assert.ok(windows.args.includes('permissions.hatt.network.enabled=false'))
  assert.ok(!windows.args.includes('/usr/bin/env'))
})

test('Windows runs npm and npx through node.exe and refuses script shims for bare names',()=>{
  const node='C:\\N\\node.exe',tools=[{name:'npm',target:'C:\\N\\node_modules\\npm\\bin\\npm-cli.js'},
    {name:'npx',target:'C:\\N\\node_modules\\npm\\bin\\npx-cli.js'}]
  assert.deepEqual(windowsNodeCommand('npm',['test'],{node,tools}),[node,[tools[0].target,'test']])
  assert.deepEqual(windowsNodeCommand('NPX.cmd',['x'],{node,tools}),[node,[tools[1].target,'x']])
  assert.equal(windowsNodeCommand('pnpm',[],{node,tools}),null)
  assert.equal(windowsNodeCommand('npm',[],{node,tools:[]}),null)

  const files=new Set(['C:\\N\\npm','C:\\N\\npm.cmd','C:\\N\\node.exe','C:\\G\\git.exe','C:\\G\\git',
    'C:\\A\\codex.cmd','C:\\B\\codex.exe','C:\\T\\tool.com'])
  const find=(name,dirs)=>findExecutable(name,dirs,{win:true,exists:file=>files.has(file),paths:path.win32})
  assert.equal(find('node',['C:\\N']),'C:\\N\\node.exe')
  assert.equal(find('git',['C:\\G']),'C:\\G\\git.exe')
  assert.equal(find('tool',['C:\\T']),'C:\\T\\tool.com')
  // A native program later on PATH wins over a script shim earlier on PATH.
  assert.equal(find('codex',['C:\\A','C:\\B']),'C:\\B\\codex.exe')
  assert.throws(()=>find('npm',['C:\\N']),/npm on PATH is a script \(C:\\N\\npm\), which HATT cannot start on Windows/)
  assert.throws(()=>find('codex',['C:\\A']),/codex on PATH is a script \(C:\\A\\codex\.cmd\)/)
  assert.throws(()=>find('docker',['C:\\N']),/Cannot find docker on PATH/)
  // A dot alone is no extension, and scripts are refused by name or path.
  files.add('C:\\P\\python3.12.exe').add('C:\\P\\tool.v2.cmd').add('C:\\P\\Tool.EXE')
  assert.equal(find('python3.12',['C:\\P']),'C:\\P\\python3.12.exe')
  assert.equal(find('Tool.EXE',['C:\\P']),'C:\\P\\Tool.EXE')
  assert.throws(()=>find('tool.v2',['C:\\P']),/tool\.v2 on PATH is a script \(C:\\P\\tool\.v2\.cmd\)/)
  assert.throws(()=>find('npm.cmd',['C:\\N']),/npm\.cmd on PATH is a script \(C:\\N\\npm\.cmd\).*Install a native npm\.exe/)
  for(const file of ['C:\\N\\npm.cmd','C:\\N\\build.BAT'])
    assert.throws(()=>find(file,[]),/is a script .*which HATT cannot start on Windows/)
  assert.equal(findExecutable('/n/run.cmd',[],{win:false,paths:path.posix}),'/n/run.cmd')
  // Linux keeps extensionless programs.
  assert.equal(findExecutable('npm',['/n'],{win:false,exists:file=>file==='/n/npm',paths:path.posix}),'/n/npm')
})

test('each backend names its kinds and scratch root, and launcher errors come from the active one',()=>{
  assert.ok(!backends.linux.kinds.includes('rust') && !backends.linux.kinds.includes('go'))
  assert.ok(['go','rust','command','claude','codex','custom'].every(kind=>backends.mxc.kinds.includes(kind)))
  assert.match(backends.linux.unsupported,/Docker/)
  let writable=true
  try {accessSync('/var/tmp',constants.W_OK)} catch {writable=false}
  assert.equal(backends.linux.scratchRoot(),writable?'/var/tmp':tmpdir())
  assert.equal(backends.mxc.scratchRoot(),tmpdir())
  for(const text of ['bwrap: No permissions to create new namespace','MXC launcher: failed'])
    assert.equal(launcherFailure(text),!!localSandbox?.failure(text),text)
})

test('only ignored node_modules beside a package.json inside the project are linked, and cleanup keeps the original',async t=>{
  const project=repo(t,{'.gitignore':'node_modules\n','package.json':'{}','packages/a/package.json':'{}',
    'packages/b/package.json':'{}','packages/c/package.json':'{}','tools/package.json':'{}'})
  const install=(dir,file='index.js')=>{put(project,{[dir+'/node_modules/dep/'+file]:'module.exports=1'})}
  install('.');install('packages/a')
  // Tracked dependencies are part of the copy already.
  install('packages/b')
  git(project,'add','-f','packages/b/node_modules')
  git(project,'commit','-qm','vendored')
  const checkout=folder(t)
  put(checkout,{'package.json':'{}','packages/a/package.json':'{}','packages/b/package.json':'{}','packages/c/package.json':'{}',
    'tools/package.json':'{}','tools/node_modules/own.js':'kept'})
  install('tools')
  const files=['package.json','packages/a/package.json','packages/b/package.json','packages/c/package.json','tools/package.json']
  const {links,notes}=await dependencyLinks({files,checkout,project,signal:AbortSignal.timeout(20000)})
  assert.deepEqual(notes,[])
  assert.deepEqual(links,[{at:path.join(checkout,'node_modules'),target:path.join(project,'node_modules')},
    {at:path.join(checkout,'packages','a','node_modules'),target:path.join(project,'packages','a','node_modules')}])
  assert.deepEqual(await dependencyLinks({files,checkout,signal:AbortSignal.timeout(20000)}),{links:[],notes:[]})

  attach(links)
  assert.equal(readFileSync(path.join(checkout,'node_modules','dep','index.js'),'utf8'),'module.exports=1')
  // A crash before detach still leaves the original alone: removal does not follow links.
  rmSync(path.join(checkout,'packages'),{recursive:true,force:true})
  detach(links)
  assert.equal(lstatSync(path.join(checkout,'node_modules'),{throwIfNoEntry:false}),undefined)
  rmSync(checkout,{recursive:true,force:true})
  assert.deepEqual(readdirSync(path.join(project,'node_modules','dep')),['index.js'])
  assert.deepEqual(readdirSync(path.join(project,'packages','a','node_modules','dep')),['index.js'])

  // A node_modules that leaves the project is skipped with a note, also through a
  // link, and does not stop the other folders.
  const outside=folder(t)
  mkdirSync(path.join(outside,'node_modules'))
  rmSync(path.join(project,'packages','a','node_modules'),{recursive:true})
  symlinkSync(path.join(outside,'node_modules'),path.join(project,'packages','a','node_modules'),process.platform==='win32'?'junction':'dir')
  const fresh=folder(t)
  put(fresh,{'package.json':'{}','packages/a/package.json':'{}'})
  const skipped=await dependencyLinks({files:['package.json','packages/a/package.json'],checkout:fresh,project,signal:AbortSignal.timeout(20000)})
  assert.deepEqual(skipped.links,[{at:path.join(fresh,'node_modules'),target:path.join(project,'node_modules')}])
  assert.deepEqual(skipped.notes,['HATT did not link packages/a/node_modules because it resolves outside the project.'])
})

test('cleanup removes only its own links, even after the program swapped a folder for a link into the checkout',t=>{
  const project=folder(t),checkout=folder(t)
  put(project,{'node_modules/dep/index.js':'1','packages/a/package.json':'{}','packages/b/package.json':'{}'})
  const dirLink=process.platform==='win32'?'junction':'dir'
  // The owner keeps one package's dependencies as a link to the shared folder.
  for(const name of ['a','b'])symlinkSync(path.join(project,'node_modules'),path.join(project,'packages',name,'node_modules'),dirLink)
  put(checkout,{'packages/a/package.json':'{}','packages/b/package.json':'{}','other/package.json':'{}'})
  const target=path.join(project,'node_modules')
  const link=name=>({at:path.join(checkout,'packages',name,'node_modules'),target})
  const links=attach([link('a'),link('b'),{at:path.join(checkout,'other','node_modules'),target}])
  // A check replaced the parent folder with a link to the owner's packages.
  rmSync(path.join(checkout,'packages'),{recursive:true})
  symlinkSync(path.join(project,'packages'),path.join(checkout,'packages'),dirLink)
  // And pointed another link elsewhere.
  rmSync(path.join(checkout,'other','node_modules'))
  symlinkSync(path.join(project,'packages'),path.join(checkout,'other','node_modules'),dirLink)
  detach(links)
  for(const name of ['a','b'])assert.ok(lstatSync(path.join(project,'packages',name,'node_modules')).isSymbolicLink(),name)
  assert.ok(lstatSync(path.join(checkout,'other','node_modules')).isSymbolicLink())
  rmSync(checkout,{recursive:true,force:true})
  for(const name of ['a','b'])assert.ok(lstatSync(path.join(project,'packages',name,'node_modules')).isSymbolicLink(),name)
  assert.equal(readFileSync(path.join(project,'node_modules','dep','index.js'),'utf8'),'1')

  // A failure on one link does not skip the others.
  const again=folder(t)
  put(again,{'x/package.json':'{}','y/package.json':'{}'})
  const pair=attach(['x','y'].map(name=>({at:path.join(again,name,'node_modules'),target})))
  rmSync(path.join(again,'x'),{recursive:true})
  detach(pair)
  assert.equal(lstatSync(path.join(again,'y','node_modules'),{throwIfNoEntry:false}),undefined)
  assert.equal(readFileSync(path.join(project,'node_modules','dep','index.js'),'utf8'),'1')
})

// Follow-up from step 1: run the real isolated() with a fake launcher and compare its
// launch with the captured fixture. No sandbox starts.
test('isolated() hands the captured launch to the launcher, including the Claude sign-in and Codex account',{skip:!linux && 'Linux only'},async t=>{
  const golden=JSON.parse(readFileSync(new URL('./fixtures/sandbox-launch.json',import.meta.url),'utf8')).launches.linux
  const root=folder(t),bin=path.join(root,'bin'),config=path.join(root,'claude'),empty=path.join(root,'claude-empty'),hatt=path.join(root,'hatt')
  const marker=path.join(root,'launched')
  for(const dir of [bin,config,empty,hatt])mkdirSync(dir)
  writeFileSync(path.join(bin,'codex'),`#!${process.execPath}
require('node:fs').writeFileSync(${JSON.stringify(marker)},'')
process.stdout.write(JSON.stringify({args:process.argv.slice(2),environment:Object.entries(process.env)}))`)
  chmodSync(path.join(bin,'codex'),0o755)
  for(const name of ['claude','tool'])writeFileSync(path.join(bin,name),'')
  // A fake sign-in: the session gets a copy without its refresh token in its scratch.
  writeFileSync(path.join(config,'.credentials.json'),JSON.stringify({claudeAiOauth:{accessToken:'access-fixture',refreshToken:'refresh-fixture',expiresAt:Date.now()+3600000}}))
  const saved=Object.fromEntries(Object.keys(systemEnv()).concat('CLAUDE_CONFIG_DIR').map(key=>[key,process.env[key]]))
  t.after(()=>{for(const [key,value] of Object.entries(saved))value===undefined?delete process.env[key]:process.env[key]=value})
  for(const key of Object.keys(saved))delete process.env[key]
  Object.assign(process.env,{PATH:bin+':/usr/bin:/bin',LANG:'C.UTF-8'})
  const node=realpathSync.native(process.execPath)
  async function launch(kind,file,args,extra,claude) {
    process.env.CLAUDE_CONFIG_DIR=claude
    const out=JSON.parse(await isolated(root,file,args,{seconds:20},{kind,...extra}))
    const scratch=path.dirname(Object.fromEntries(out.environment).TEMP)
    assert.match(scratch,/hatt-private-/)
    const fixture=text=>[[scratch,'/scratch'],[bin,'/fixture/bin'],[config,'/fixture/home/.claude'],[empty,'/fixture/claude-empty'],
      [hatt,'/fixture/hatt-home'],[node,'/usr/bin/node']].sort(([a],[b])=>b.length-a.length).reduce((value,[from,to])=>value.replaceAll(from,to),text)
    return {args:out.args.map(fixture),environment:out.environment.map(([key,value])=>[key,fixture(value)]).sort()}
  }
  const compare=(actual,name)=>{
    assert.deepEqual(actual.args,golden[name].args,name)
    assert.equal(golden[name].file,'/fixture/bin/codex')
    assert.deepEqual(actual.environment,[...golden[name].environment].sort(),name)
  }
  const endpoint='http://127.0.0.1:43210/capability'
  compare(await launch('claude','claude',['-p'],{write:true,endpoint},config),'claude-login-endpoint')
  compare(await launch('claude','claude',['-p'],{},empty),'claude-empty')
  compare(await launch('command','tool',['-c','echo hi'],{},config),'command-read')
  compare(await launch('command','tool',['-c','echo hi'],{write:true},config),'command-write')
  rmSync(marker)
  await assert.rejects(launch('codex','codex',['exec','-'],{home:hatt},config),error=>error.message===loginNeeded)
  assert.equal(existsSync(marker),false)
  mkdirSync(path.join(hatt,'codex-account'))
  writeFileSync(path.join(hatt,'codex-account','auth.json'),'{"auth_mode":"apikey","OPENAI_API_KEY":"sk-fixture"}')
  compare(await launch('codex','codex',['exec','-'],{home:hatt,write:true,endpoint},config),'codex-endpoint')
  compare(await launch('codex','codex',['exec','-'],{home:hatt},config),'codex-plain')
})

test('a check reads installed dependencies but cannot change them, and the original survives cleanup',linuxOnly,async t=>{
  const project=repo(t,{'.gitignore':'node_modules\n','package.json':'{"private":true}',
    'uses.test.mjs':`import test from 'node:test'\nimport assert from 'node:assert/strict'\nimport dep from 'dep'\ntest('dep',()=>assert.equal(dep,42))\n`,
    'write.mjs':`import fs from 'node:fs'\nfs.writeFileSync('node_modules/dep/changed.js','x')\n`,
    'remove.mjs':`import fs from 'node:fs'\ntry{fs.rmSync('node_modules/',{recursive:true,force:true})}catch{}\ntry{fs.rmSync('node_modules/dep/index.js')}catch{}\n// The link itself is in the writable copy and may be replaced.\nfs.unlinkSync('node_modules')\nfs.writeFileSync('node_modules','replaced')\n`})
  put(project,{'node_modules/dep/package.json':'{"name":"dep","main":"index.js"}','node_modules/dep/index.js':'module.exports=42\n'})
  // Copies go to a private temporary folder so other test files cannot add to it.
  const copies=folder(t),saved=process.env.TMPDIR
  process.env.TMPDIR=copies
  t.after(()=>saved===undefined?delete process.env.TMPDIR:process.env.TMPDIR=saved)
  const policy=defaultsFor('worker')
  assert.match(await checkCopy(project,policy,['node','--test','uses.test.mjs'],options(),project),/pass 1/)
  // Without the owner's checkout nothing is linked.
  await assert.rejects(checkCopy(project,policy,['node','--test','uses.test.mjs'],options()),error=>error.exitCode===1)
  await assert.rejects(checkCopy(project,policy,['node','write.mjs'],options(),project),
    error=>error.exitCode===1 && /EROFS|EACCES|EPERM/.test(error.message))
  await checkCopy(project,policy,['node','remove.mjs'],options(),project)
  assert.deepEqual(readdirSync(path.join(project,'node_modules','dep')).sort(),['index.js','package.json'])
  assert.equal(readFileSync(path.join(project,'node_modules','dep','index.js'),'utf8'),'module.exports=42\n')
  assert.deepEqual(readdirSync(copies),[])
})

test('a check that swaps a folder for a link into the checkout cannot make cleanup delete the owner’s files',linuxOnly,async t=>{
  const project=repo(t,{'.gitignore':'node_modules\n','package.json':'{}','packages/a/package.json':'{}',
    'swap.mjs':`import fs from 'node:fs'
const target=fs.readlinkSync('packages/a/node_modules')
fs.rmSync('packages',{recursive:true})
fs.symlinkSync(target.replace(/node_modules$/,'packages'),'packages')`})
  mkdirSync(path.join(project,'node_modules','dep'),{recursive:true})
  symlinkSync('../../node_modules',path.join(project,'packages','a','node_modules'))
  await checkCopy(project,defaultsFor('worker'),['node','swap.mjs'],options(),project)
  assert.ok(lstatSync(path.join(project,'packages','a','node_modules')).isSymbolicLink())
  assert.ok(existsSync(path.join(project,'packages','a','package.json')))
  assert.ok(existsSync(path.join(project,'node_modules','dep')))
})

test('a node_modules outside the project is skipped, and a failing check says so',linuxOnly,async t=>{
  const project=repo(t,{'.gitignore':'node_modules\n','package.json':'{}','fail.mjs':'process.exit(3)'})
  const outside=folder(t)
  mkdirSync(path.join(outside,'node_modules'))
  symlinkSync(path.join(outside,'node_modules'),path.join(project,'node_modules'))
  const policy=defaultsFor('worker')
  assert.equal((await checkCopy(project,policy,['node','-e','console.log("ran")'],options(),project)).trim(),'ran')
  await assert.rejects(checkCopy(project,policy,['node','fail.mjs'],options(),project),
    error=>error.exitCode===3 && /did not link node_modules because it resolves outside the project/.test(error.message))
})

test('a check reaches servers on its own loopback but not the host’s',linuxOnly,async t=>{
  const host=createServer(socket=>socket.end('host'))
  host.listen(0,'127.0.0.1')
  await once(host,'listening')
  t.after(()=>host.close())
  const project=repo(t,{'serve.mjs':`import http from 'node:http'
import net from 'node:net'
const server=http.createServer((req,res)=>res.end('own')).listen(0,'127.0.0.1',async()=>{
  const own=await (await fetch('http://127.0.0.1:'+server.address().port+'/')).text()
  const outside=await new Promise(resolve=>net.connect(${host.address().port},'127.0.0.1').on('data',()=>resolve('reached')).on('error',error=>resolve(error.code)))
  console.log(JSON.stringify({own,outside}))
  server.close()
})`})
  const out=await checkCopy(project,defaultsFor('worker'),['node','serve.mjs'],options(),project)
  assert.deepEqual(JSON.parse(out),{own:'own',outside:'ECONNREFUSED'})
})

let rustup
try {rustup=executable('rustup')} catch {}
const withRust={skip:linuxOnly.skip || (!rustup && 'rustup is not installed')}

test('Cargo runs from the project’s rustup toolchain with a fresh Cargo home and the host’s hidden',withRust,async t=>{
  const hidden=[path.join(homedir(),'.cargo'),path.join(homedir(),'.rustup','settings.toml')]
  const project=repo(t,{'Cargo.toml':'[package]\nname="probe"\nversion="0.1.0"\nedition="2021"\n',
    'src/lib.rs':`#[test] fn hidden(){
  for p in ${JSON.stringify(hidden)} { assert!(std::fs::read(p).is_err() && std::fs::read_dir(p).is_err(),"readable {}",p) }
  let home=std::env::var("CARGO_HOME").unwrap();
  assert!(home.ends_with("cargo-home") && !home.contains(".cargo"));
  assert!(std::env::var("CARGO_TARGET_DIR").unwrap().ends_with("target"));
}`,'package.json':'{"scripts":{"test":"cargo test --offline"}}'})
  const policy=defaultsFor('worker')
  assert.match(await checkCopy(project,policy,['cargo','test','--offline'],options(),project),/test hidden \.\.\. ok/)
  // A grandchild finds the same toolchain by PATH.
  assert.match(await checkCopy(project,policy,['npm','test'],options(),project),/test hidden \.\.\. ok/)

  put(project,{'rust-toolchain.toml':'[toolchain]\nchannel="0.0.1"\n'})
  git(project,'add','-A');git(project,'commit','-qm','old toolchain')
  await assert.rejects(checkCopy(project,policy,['cargo','--version'],options(),project),
    error=>error.exitCode===undefined && /Rust tools are unavailable: .*0\.0\.1.*not installed.*never downloads/.test(error.message))
  // npm then cannot find cargo. That is a missing toolchain, not a failed patch.
  await assert.rejects(checkCopy(project,policy,['npm','test'],options(),project),
    error=>error.exitCode===127 && /0\.0\.1.*not installed/.test(error.toolchain))
  // A project with Cargo.toml still runs other checks.
  assert.equal((await checkCopy(project,policy,['node','-e','console.log("other")'],options(),project)).trim(),'other')

  // A path toolchain outside rustup's folder is refused before anything runs.
  const fake=folder(t)
  put(fake,{'bin/rustc':'#!/bin/sh\necho fake\n','bin/cargo':'#!/bin/sh\necho fake\n'})
  for(const name of ['rustc','cargo'])chmodSync(path.join(fake,'bin',name),0o755)
  put(project,{'rust-toolchain.toml':`[toolchain]\npath=${JSON.stringify(fake)}\n`})
  git(project,'add','-A');git(project,'commit','-qm','path toolchain')
  await assert.rejects(checkCopy(project,policy,['cargo','--version'],options(),project),
    error=>error.exitCode===undefined && /linked or custom toolchain folders/.test(error.message))
})

// A small public crate from the owner's local Cargo cache, if it holds one.
function cachedCrate() {
  const registry='index.crates.io-1949cf8c6b5b557f'
  const home=process.env.CARGO_HOME || path.join(homedir(),'.cargo')
  try {
    const archives=path.join(home,'registry','cache',registry)
    if(!existsSync(path.join(home,'registry','index',registry,'.cache','cf','g-','cfg-if')))return
    const version=readdirSync(archives).map(name=>/^cfg-if-(1\.0\.\d+)\.crate$/.exec(name)?.[1]).filter(Boolean)
      .sort((a,b)=>a.localeCompare(b,undefined,{numeric:true})).at(-1)
    if(!version)return
    const checksum=createHash('sha256').update(readFileSync(path.join(archives,'cfg-if-'+version+'.crate'))).digest('hex')
    return {version,checksum}
  } catch {}
}
const crate=cachedCrate()

test('Cargo builds with a dependency copied from the local cache, and a test printing Cargo’s words still fails as a test',
  {skip:withRust.skip || (!crate && 'the local Cargo cache has no cfg-if 1.0 archive and index entry')},async t=>{
  const project=repo(t,{'Cargo.toml':`[package]\nname="probe"\nversion="0.1.0"\nedition="2021"\n[dependencies]\ncfg-if="=${crate.version}"\n`,
    'Cargo.lock':`version = 4\n\n[[package]]\nname = "cfg-if"\nversion = "${crate.version}"\nsource = "registry+https://github.com/rust-lang/crates.io-index"\nchecksum = "${crate.checksum}"\n\n[[package]]\nname = "probe"\nversion = "0.1.0"\ndependencies = [\n "cfg-if",\n]\n`,
    'src/lib.rs':`cfg_if::cfg_if!{if #[cfg(unix)]{pub fn two()->u32{2}}else{pub fn two()->u32{2}}}
#[test] fn uses_dependency(){ assert_eq!(two(),2) }
#[test] fn genuine(){ if std::env::var("FAILME").is_ok(){
  println!("error: no matching package named \`foo\` found"); eprintln!("no matching package named \`foo\` found"); panic!("boom") } }`})
  const policy=defaultsFor('worker')
  assert.match(await checkCopy(project,policy,['cargo','test','--locked'],options(),project),/test uses_dependency \.\.\. ok/)
  await assert.rejects(checkCopy(project,policy,['env','FAILME=1','cargo','test','--locked','--','--nocapture'],options(),project),
    error=>error.exitCode===101 && error.toolchain===undefined && /boom/.test(error.message))
  // A crate the cache lacks is a missing environment.
  put(project,{'Cargo.toml':'[package]\nname="probe"\nversion="0.1.0"\nedition="2021"\n[dependencies]\nhatt-missing-crate="1"\n','src/lib.rs':''})
  rmSync(path.join(project,'Cargo.lock'))
  git(project,'add','-A');git(project,'commit','-qm','missing')
  await assert.rejects(checkCopy(project,policy,['cargo','build'],options(),project),
    error=>error.exitCode===101 && /cargo fetch/.test(error.toolchain))
})

test('only Cargo’s own error stream reports missing crates, and only a missing cargo reports a missing toolchain',()=>{
  const rust={rust:true,problem:''},none={rust:false,problem:'Rust tools are unavailable.'}
  const failed={exitCode:101}
  assert.ok(lacksCrates(rust,failed,{stderr:'error: no matching package named `x` found\nlocation searched: crates.io index'}))
  assert.ok(lacksCrates(rust,failed,{stderr:'error: failed to get `x` as a dependency of package `y`\n\nCaused by:\n  attempting to make an HTTP request, but --offline was specified'}))
  assert.ok(!lacksCrates(rust,failed,{stderr:'no matching package named `x` found',stdout:'error: no matching package named `x` found'}))
  assert.ok(!lacksCrates(rust,failed,{stderr:'error: test failed, to rerun pass `--lib`\nno matching package named `x` found'}))
  assert.ok(!lacksCrates(rust,{exitCode:null},{stderr:'error: no matching package named `x` found'}))
  assert.ok(!lacksCrates(none,failed,{stderr:'error: no matching package named `x` found'}))
  for(const stderr of ['sh: line 1: cargo: command not found','/bin/sh: 1: rustc: not found',"'cargo' is not recognized as an internal or external command,",
    "cargo : The term 'cargo' is not recognized as the name of a cmdlet",'Error: spawn cargo ENOENT'])
    assert.ok(lacksRust(none,{exitCode:127},{stderr}),stderr)
  assert.ok(!lacksRust(none,{exitCode:1},{stderr:'test failed',stdout:'sh: cargo: command not found'}))
  assert.ok(!lacksRust(none,{exitCode:1},{stderr:'my-cargo-wrapper: not found'}))
  assert.ok(!lacksRust({rust:true,problem:''},{exitCode:127},{stderr:'sh: cargo: command not found'}))
  assert.ok(!lacksRust({rust:false,problem:''},{exitCode:127},{stderr:'sh: cargo: command not found'}))
})

test('rustup older than 1.28 is refused, and rustup runs with installs and downloads disabled',{skip:!linux && 'Linux only'},async t=>{
  const root=folder(t),bin=path.join(root,'bin'),home=path.join(root,'rustup'),log=path.join(root,'env.log')
  const checkout=path.join(root,'checkout'),scratch=path.join(root,'scratch')
  for(const dir of [bin,checkout,scratch,path.join(home,'toolchains','fake','bin')])mkdirSync(dir,{recursive:true})
  for(const name of ['cargo','rustc'])writeFileSync(path.join(home,'toolchains','fake','bin',name),'')
  const fake=version=>{
    writeFileSync(path.join(bin,'rustup'),`#!/bin/sh
env >> ${JSON.stringify(log)}
case "$1" in
  --version) echo "rustup ${version} (fixture)";;
  show) echo ${JSON.stringify(home)};;
  which) echo ${JSON.stringify(path.join(home,'toolchains','fake','bin','rustc'))};;
  *) echo "no overrides";;
esac`)
    chmodSync(path.join(bin,'rustup'),0o755)
  }
  const saved=process.env.PATH
  process.env.PATH=bin+':'+saved
  t.after(()=>process.env.PATH=saved)
  const resolve=()=>projectRustTools({checkout,project:checkout,manifests:['Cargo.toml'],scratch,seconds:10})
  fake('1.27.1')
  await assert.rejects(resolve(),/Update rustup to 1\.28 or newer/)
  fake('1.28.0')
  assert.deepEqual((await resolve()).roots,[path.join(home,'toolchains','fake')])
  const environment=readFileSync(log,'utf8')
  assert.match(environment,/^RUSTUP_AUTO_INSTALL=0$/m)
  assert.match(environment,/^RUSTUP_DIST_SERVER=https:\/\/rustup-disabled\.invalid$/m)
  assert.match(environment,/^RUSTUP_UPDATE_ROOT=https:\/\/rustup-disabled\.invalid\/rustup$/m)
})
