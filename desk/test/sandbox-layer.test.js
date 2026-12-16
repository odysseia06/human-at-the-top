import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdirSync,mkdtempSync,readFileSync,readdirSync,realpathSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import path from 'node:path'
import {backendFor,backends} from '../backends.js'
import {harnesses,loginNeeded} from '../harnesses.js'
import {isolated,launchPlan} from '../isolation.js'
import {decode,invocation} from '../agents.js'
import {observe} from '../native.js'
import {linux} from '../process.js'

// Launcher arguments, environments and harness behavior captured from the
// implementation before the sandbox layer existed. The win32 launches were
// captured on Linux with the platform set to win32, so their joins use POSIX
// separators. Both sides use the same fake paths.
const golden=JSON.parse(readFileSync(new URL('./fixtures/sandbox-launch.json',import.meta.url),'utf8'))
const F='/fixture',scratch='/scratch',node='/usr/bin/node',endpoint='http://127.0.0.1:43210/capability'
const linuxEnv={PATH:F+'/bin:/usr/bin:/bin',LANG:'C.UTF-8',HOME:F+'/home',HATT_TEST_SECRET:'never'}
const windowsEnv={...linuxEnv,PATH:F+'/winbin:'+F+'/bin:/usr/bin:/bin',SystemRoot:F+'/Windows',WINDIR:F+'/Windows',
  COMSPEC:F+'/Windows/System32/cmd.exe',USERPROFILE:F+'/home',HOMEDRIVE:'C:',HOMEPATH:'/home',LOCALAPPDATA:F+'/home/local',
  APPDATA:F+'/home/roaming',PATHEXT:'.COM;.EXE',TEMP:F+'/wintemp',TMP:F+'/wintemp',ProgramFiles:F+'/pf',
  'ProgramFiles(x86)':F+'/pf86',ProgramData:F+'/data'}
const tool={named:F+'/bin/tool',binary:F+'/bin/tool'}
const claude={kind:'claude',named:F+'/bin/claude',binary:F+'/bin/claude',args:['-p']}
const codex={kind:'codex',named:F+'/bin/codex',binary:F+'/bin/codex',args:['exec','-'],harness:{account:scratch+'/codex-home'}}
const common={
  'command-read':{...tool,args:['-c','echo hi']},
  'command-write':{...tool,args:['-c','echo hi'],write:true},
  'command-renamed':{named:F+'/bin/renamed',binary:F+'/bin/tool-real',args:['--flag'],write:true},
  'command-system':{named:'/usr/bin/env',binary:'/usr/bin/env',args:['true']},
  'command-lookup':{...tool,args:['x'],kind:'command'},
  'custom-script':{...tool,kind:'custom',args:[F+'/script.mjs','--x'],script:F+'/script.mjs'},
  'custom-plain':{...tool,kind:'custom',args:['--x'],write:true},
  // The session's copy of the sign-in, without its refresh token, is in its scratch.
  'claude-login-endpoint':{...claude,write:true,endpoint,harness:{config:scratch+'/claude-config'}},
  'claude-empty':{...claude,harness:{config:scratch+'/claude-config'}},
  'codex-endpoint':{...codex,write:true,endpoint},
  'codex-plain':codex
}
const msvc=F+'/pf86/Microsoft Visual Studio/2022/BuildTools/VC/Tools/MSVC/14.40.33807'
const kits=F+'/pf86/Windows Kits/10'
const rust=abi=>({kind:'rust',named:node,binary:node,args:['build'],write:true,rustScript:'/* runner */',
  rust:{cargo:F+`/rust/${abi}/bin/cargo.exe`,rustc:F+`/rust/${abi}/bin/rustc.exe`,roots:[F+`/rust/${abi}/bin`,F+`/rust/${abi}/lib`],
    path:[F+`/rust/${abi}/bin`,F+'/Windows/System32']}})
const libraries=[msvc+'/lib/x64',kits+'/Lib/10.0.22621.0/um/x64',kits+'/Lib/10.0.22621.0/ucrt/x64']
const includes=[msvc+'/include',...['shared','um','ucrt'].map(name=>kits+'/Include/10.0.22621.0/'+name)]
const compiler=msvc+'/bin/Hostx64/x64',sdkBin=kits+'/bin/10.0.22621.0/x64'
const windowsOnly={
  'rustup-shim':{named:F+'/bin/cargo',binary:F+'/bin/rustup',args:['--version']},
  go:{kind:'go',named:F+'/pf/Go/bin/go.exe',binary:F+'/pf/Go/bin/go.exe',goRoot:F+'/pf/Go',args:['test','./...'],write:true},
  'rust-gnu':rust('gnu'),
  'rust-msvc':(({rust:tools,...request})=>({...request,rust:{...tools,libraries,includes,linker:compiler+'/link.exe',
    linkerEnv:'CARGO_TARGET_X86_64_PC_WINDOWS_MSVC_LINKER',path:[compiler,sdkBin,...tools.path],
    roots:[...tools.roots,sdkBin,compiler,...libraries,...includes]}}))(rust('msvc'))
}
const plans={
  linux:{backend:backends.linux,env:linuxEnv,cases:common},
  win32:{backend:backends.mxc,env:windowsEnv,cases:{...common,...windowsOnly}}
}

for(const [platform,{backend,env,cases}] of Object.entries(plans)) {
  test(`${platform} launches match the captured launcher arguments and environment`,()=>{
    assert.deepEqual(Object.keys(cases).sort(),Object.keys(golden.launches[platform]).sort())
    for(const [name,request] of Object.entries(cases)) {
      const plan=launchPlan({backend,paths:path.posix,env,node,launcher:F+'/bin/codex',scratch,...request})
      const expected=golden.launches[platform][name]
      assert.equal(plan.file,expected.file,name)
      assert.deepEqual(plan.args,expected.args,name)
      // Node sorts a Windows child environment, so only Linux keeps this order.
      const entries=Object.entries(plan.environment)
      assert.deepEqual(platform==='linux'?entries:entries.sort(([a],[b])=>a<b?-1:a>b?1:0),expected.environment,name)
    }
  })
}

test('the Linux backend refuses rustup shims and keeps the name a shared binary was started with',()=>{
  const program=backends.linux.program
  assert.throws(()=>program(F+'/bin/cargo',F+'/bin/rustup'),/^Error: cargo comes from rustup.*Cargo\.toml in the file scope/)
  assert.deepEqual(program(F+'/bin/rustup',F+'/bin/rustup'),[F+'/bin/rustup'])
  assert.deepEqual(program('/usr/bin/cc',F+'/real'),['/usr/bin/cc'])
  assert.deepEqual(program(F+'/bin/renamed',F+'/bin/real').slice(-2),[F+'/bin/renamed',F+'/bin/real'])
  assert.deepEqual(backends.mxc.program(F+'/bin/cargo',F+'/bin/rustup'),[F+'/bin/rustup'])
})

test('Windows launches build Windows paths and keep provider access to the harness that needs it',()=>{
  const paths=path.win32,root='C:\\Temp\\hatt-private-1',account='C:\\HATT\\codex-account'
  const base={backend:backends.mxc,paths,env:{Path:'C:\\Windows',SECRET:'x'},launcher:'C:\\Tools\\codex.exe',scratch:root}
  const agent=launchPlan({...base,kind:'codex',binary:'C:\\Tools\\codex.exe',args:['exec'],harness:{account},endpoint})
  assert.deepEqual(agent.environment,{Path:'C:\\Windows',CODEX_HOME:account,TEMP:root+'\\temp',TMP:root+'\\temp',
    NO_COLOR:'1',NO_PROXY:'localhost,127.0.0.1'})
  assert.match(agent.args.join(' '),/"C:\\\\Tools"="read","C:\\\\HATT\\\\codex-account"="write"/)
  assert.match(agent.args.join(' '),/"chatgpt.com"="allow".*"127.0.0.1"="allow"/)
  assert.deepEqual(agent.args.slice(-3),['--','C:\\Tools\\codex.exe','exec'])
  const command=launchPlan({...base,named:'C:\\Tools\\node.exe',binary:'C:\\Tools\\node.exe',args:['-v']})
  assert.ok(command.args.includes('permissions.hatt.network.enabled=false'))
  assert.doesNotMatch(command.args.join(' '),/allow|network_proxy|codex-account/)
  const tools={cargo:'C:\\R\\bin\\cargo.exe',rustc:'C:\\R\\bin\\rustc.exe',roots:['C:\\R\\bin'],path:['C:\\R\\bin','C:\\Windows\\System32'],
    libraries:['C:\\L\\a','C:\\L\\b'],includes:['C:\\I'],linker:'C:\\VC\\link.exe',linkerEnv:'CARGO_TARGET_X86_64_PC_WINDOWS_MSVC_LINKER'}
  const cargo=launchPlan({...base,kind:'rust',named:'C:\\Tools\\node.exe',binary:'C:\\Tools\\node.exe',args:['test'],rust:tools,rustScript:''}).environment
  assert.equal(cargo.PATH,'C:\\R\\bin;C:\\Windows\\System32')
  assert.equal(cargo.LIB,'C:\\L\\a;C:\\L\\b')
  assert.equal(cargo.HOMEDRIVE,'C:')
  assert.equal(cargo.HOMEPATH,'\\Temp\\hatt-private-1\\temp')
  assert.equal(cargo.CARGO_HOME,root+'\\cargo-home')
  assert.equal(cargo.RUSTDOC,'C:\\R\\bin\\rustdoc.exe')
})

test('each backend recognizes only its own launcher failures',()=>{
  assert.equal(backendFor('linux'),backends.linux)
  assert.equal(backendFor('win32'),backends.mxc)
  assert.equal(backendFor('darwin'),null)
  assert.deepEqual([backends.linux.id,backends.mxc.id],['linux','mxc'])
  for(const text of ['bwrap: No permissions to create new namespace','x\npanicked at linux-sandbox/src/main.rs','HATT tool relay: EADDRINUSE']) {
    assert.equal(backends.linux.failure(text),true,text)
    assert.equal(backends.mxc.failure(text),false,text)
  }
  assert.equal(backends.mxc.failure('MXC launcher: failed'),true)
  assert.equal(backends.linux.failure('MXC launcher: failed'),false)
  assert.equal(backends.linux.failure('test output mentions bwrap: inline'),false)
})

test('harness invocations, replies and native events match the captured behavior',()=>{
  const url='http://127.0.0.1:43210/0f6e'
  const attempt=f=>{try {return f()} catch(error) {return {error:error.message}}}
  for(const name of Object.keys(golden.invocations)) {
    const [tool,label,mode,...rest]=name.split(' ')
    const profile=label==='model'?{tool,model:'model-a',effort:'high'}:{tool,model:'',effort:'default'}
    const options={none:undefined,read:{},'no tools':{tools:false},url:{url},usd:{usd:2.5},
      all:{url,usd:1,tools:true,shell:true,writes:true},'zero usd':{usd:0,url}}[rest.join(' ')]
    assert.deepEqual(attempt(()=>invocation(profile,mode==='write',options)),golden.invocations[name],name)
  }
  const fixture=tool=>readFileSync(new URL(`./fixtures/${tool}.jsonl`,import.meta.url),'utf8')
  const samples={
    claude:[fixture('claude'),'{"result":"ok"}','{"type":"result","is_error":true,"result":"denied"}','{"type":"result","subtype":"error_max_turns","errors":["a","b"]}',''],
    codex:[fixture('codex'),'{"type":"turn.failed","error":{"message":"bad"}}','{"type":"item.completed","item":{"type":"agent_message","text":"ok"}}\n{"type":"turn.completed","model":"m"}',''],
    custom:['{"text":"hi","usage":{"input_tokens":1},"cost_usd":0.1,"model":"m"}']
  }
  for(const [tool,list] of Object.entries(samples))list.forEach((text,i)=>{
    let result
    try {result=decode(tool,text)} catch(error) {result=error.report?{error:error.message,report:error.report}:{error:error.message}}
    assert.deepEqual(JSON.parse(JSON.stringify(result)),golden.decoded[tool+' '+i],tool+' '+i)
  })
  const events={
    claude:[...fixture('claude').split('\n'),
      '{"type":"system","subtype":"compact_boundary"}',
      '{"type":"assistant","message":{"content":[{"type":"tool_use","name":"Read","id":"read1","input":{"file_path":"again"}},{"type":"tool_use","name":"mcp__hatt__read","id":"m1"},{"type":"tool_use","name":"Grep","id":"g1","input":{"path":"src"}}]}}',
      '{"type":"assistant","message":{"content":[{"type":"tool_use","name":"Edit","id":"e1","input":{"file_path":"a.txt"}}]}}',
      '{"type":"assistant","message":{"content":[{"type":"tool_use","name":"Bash","id":"b1","input":{}}]}}'],
    codex:[...fixture('codex').split('\n'),
      '{"type":"item.started","item":{"id":"p1","type":"file_change","changes":[{"path":"a.txt"},{"path":"b.txt"}]}}',
      '{"type":"item.completed","item":{"id":"p1","type":"file_change","changes":[{"path":"a.txt"}]}}',
      '{"type":"item.completed","item":{"id":"t1","type":"mcp_tool_call","server":"hatt"}}',
      '{"type":"item.completed","item":{"id":"t2","type":"mcp_tool_call","server":"other"}}',
      '{"type":"item.completed","item":{"id":"w1","type":"web_search"}}',
      '{"type":"item.started","item":{"id":"c1","type":"command_execution"}}']
  }
  for(const [tool,list] of Object.entries(events)) {
    for(const [name,native] of [['read',{tools:true,writes:false}],['write',{tools:true,writes:true,url}],['off',{tools:false,writes:false}]]) {
      const log=[]
      const step=observe(tool,{...native,onCompact:()=>log.push('compact')},(n,d)=>log.push([n,d]))
      for(const line of list) {
        try {step(line)} catch(error) {log.push('error '+error.message)}
      }
      assert.deepEqual(log,golden.observed[tool+' '+name],tool+' '+name)
    }
  }
  assert.throws(()=>invocation({tool:'custom'},false),/supported harness/)
  assert.throws(()=>invocation({tool:'toString'},false),/supported harness/)
})

test('a signed-out Codex harness stops before any launch and Claude reads only its scratch config folder',t=>{
  const home=realpathSync.native(mkdtempSync(path.join(tmpdir(),'hatt-layer-')))
  t.after(()=>rmSync(home,{recursive:true,force:true}))
  const scratch=path.join(home,'scratch')
  mkdirSync(scratch)
  assert.throws(()=>harnesses.codex.prepare({home,scratch}),error=>error.message===loginNeeded)
  assert.throws(()=>harnesses.codex.requireLogin(home),error=>error.message===loginNeeded)
  // Without a sign-in file Claude Code gets an empty folder and reports that itself.
  const config=path.join(scratch,'claude-config')
  assert.deepEqual(harnesses.claude.prepare({scratch,env:{CLAUDE_CONFIG_DIR:home}}),{config})
  assert.deepEqual(readdirSync(config),[])
  const access=harnesses.claude.sandbox({config},'/bin/claude')
  assert.deepEqual([access.read,access.write,access.environment.CLAUDE_CONFIG_DIR],[['/bin/claude'],[],config])
})

test('Go and Rust toolchains are refused before the Linux sandbox starts',{skip:!linux && 'Linux only'},async()=>{
  for(const kind of ['go','rust'])
    await assert.rejects(isolated(tmpdir(),'go',[],{seconds:1},{kind}),/Use Docker to run this toolchain on Linux/)
})
