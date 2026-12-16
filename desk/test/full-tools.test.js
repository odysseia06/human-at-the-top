import test from 'node:test'
import assert from 'node:assert/strict'
import {execFileSync,spawn} from 'node:child_process'
import {createServer} from 'node:http'
import {once} from 'node:events'
import {chmodSync,existsSync,mkdirSync,mkdtempSync,readFileSync,realpathSync,renameSync,rmSync,symlinkSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import path from 'node:path'
import {backends} from '../backends.js'
import {harnesses} from '../harnesses.js'
import {invocation} from '../agents.js'
import {isolated,launchPlan} from '../isolation.js'
import {fullSession,fullTools,harnessTools,hasShell,openTools,sessionShell} from '../harness-tools.js'
import {observe} from '../native.js'
import {defaultsFor,defaultsByType,policyFor,resolvePolicy} from '../policy.js'
import {createLibrary} from '../roster.js'
import {importEdits,stageFiles,stagedFiles} from '../staging.js'
import {manifest,textFile} from '../sandbox.js'
import {linux,windows} from '../process.js'
import {attach,dependencyLinks,detach} from '../toolchains.js'
import {requiresMxc} from './mxc.js'

const linuxOnly={skip:!linux?'Linux sandbox only':requiresMxc.skip}
// Full is verified on Linux. On Windows this runs only to verify it (docs/development.md).
const fullBoundary={skip:!linux && !(windows && process.env.HATT_UNVERIFIED_WINDOWS_FULL==='1')?
  'Linux, or Windows with HATT_UNVERIFIED_WINDOWS_FULL=1':requiresMxc.skip}

function folder(t,prefix='hatt-full-') {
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
  const dir=folder(t,'hatt-full-repo-')
  put(dir,files)
  git(dir,'init','-q')
  git(dir,'add','-A','-f')
  git(dir,'commit','-qm','fixture')
  return dir
}
const full=role=>({...defaultsFor(role),tools:'full'})
// Windows declares Full unavailable until it is verified there. These checks are about the rest.
function unverifiedWindows(t) {
  if(!windows)return
  process.env.HATT_UNVERIFIED_WINDOWS_FULL='1'
  t.after(()=>delete process.env.HATT_UNVERIFIED_WINDOWS_FULL)
}

test('Full tools are opt-in per type, travel with the environment and stay strict for older profiles',t=>{
  unverifiedWindows(t)
  const library=createLibrary()
  const worker=library.types.find(t=>t.id==='worker')
  assert.equal(defaultsFor('reviewer').tools,'strict')
  assert.equal(policyFor('worker',{...defaultsFor('worker'),tools:undefined}).tools,'strict')
  assert.equal(policyFor('reviewer',full('reviewer')).tools,'full')
  assert.throws(()=>policyFor('worker',{...defaultsFor('worker'),tools:'host'}),/Invalid tools mode/)
  // A profile saved before the choice existed, and an approved run without the value.
  const {tools:_,...older}=defaultsFor('worker')
  assert.equal(resolvePolicy({profiles:{worker:older}},library,worker).tools,'strict')
  assert.equal(defaultsByType({profiles:{worker:older}},library).worker.tools,'strict')
  const fullWorker={...defaultsFor('worker'),tools:'full'}
  const specialist=library.types.find(t=>t.role==='worker' && t.id!=='worker')
  const config={profiles:{worker:defaultsFor('worker'),[specialist.id]:fullWorker}}
  assert.equal(resolvePolicy(config,library,worker,{environment:specialist.id}).tools,'full')
  assert.equal(resolvePolicy(config,library,worker,{permissions:specialist.id,budget:specialist.id}).tools,'strict')
  // Full needs a local session and calls. It replaces HATT's command tool.
  const shell={...fullWorker,codexShell:'sandbox'}
  assert.deepEqual([fullTools(shell),hasShell(shell)],[true,false])
  assert.deepEqual([fullTools({...shell,environment:'docker'}),fullTools({...shell,budget:{...shell.budget,calls:0}})],[false,false])
  assert.equal(hasShell({...shell,tools:'strict'}),true)
  assert.deepEqual(['claude','codex','custom'].map(tool=>sessionShell(tool,shell)),['native','native',false])
  assert.deepEqual(['claude','codex'].map(tool=>sessionShell(tool,{...shell,tools:'strict'})),[false,true])
})

test('Full sessions offer no HATT command, batch or host-side edit tools',t=>{
  unverifiedWindows(t)
  const names=(tool,policy,phase='work',role='worker')=>harnessTools({config:{[role]:{tool}},role,phase,policy,results:null}).map(t=>t.name)
  const shell={...full('worker'),codexShell:'sandbox'}
  assert.deepEqual(names('codex',{...shell,tools:'strict'}),['command','list','read','search','replace','create','remove'])
  assert.deepEqual(names('codex',shell),['list','read','search'])
  assert.deepEqual(names('claude',{...shell,tools:'strict'}),['remove'])
  assert.deepEqual(names('claude',shell),[])
  assert.deepEqual(names('codex',full('reviewer'),'review','reviewer'),['list','read','search'])
  // Docker keeps its own tools; Full does not apply there.
  assert.deepEqual(names('claude',{...shell,environment:'docker'}),['remove'])
})

test('Full runs only for adapters that opt in, on a backend verified as the boundary',t=>{
  const policy=full('worker'),strict=defaultsFor('worker'),verify={HATT_UNVERIFIED_WINDOWS_FULL:'1'}
  assert.deepEqual(['claude','codex'].map(tool=>fullSession(tool,policy,backends.linux,{})),[true,true])
  assert.equal(fullSession('codex',strict,backends.mxc,{}),false)
  assert.equal(fullSession('custom',policy,backends.linux,{}),false)
  // A saved Full setting on Windows fails with the reason. It never runs, Full or Strict.
  for(const tool of ['claude','codex'])
    assert.throws(()=>fullSession(tool,policy,backends.mxc,{}),/^Error: Full tools mode is not available on Windows yet.*Choose Strict/)
  assert.throws(()=>fullSession('codex',policy,backends.mxc,{HATT_UNVERIFIED_WINDOWS_FULL:'true'}),/not available on Windows/)
  assert.equal(fullSession('codex',policy,backends.mxc,verify),true)
  assert.deepEqual([sessionShell('codex',policy,backends.mxc,{}),sessionShell('codex',policy,backends.mxc,verify)],[false,'native'])
  // An adapter that has not opted in.
  const saved=harnesses.claude.full
  t.after(()=>{harnesses.claude.full=saved})
  harnesses.claude.full=undefined
  assert.throws(()=>fullSession('claude',policy,backends.linux,{}),/^Error: Claude Code does not support Full tools mode/)
  assert.equal(sessionShell('claude',policy,backends.linux,{}),false)
  assert.equal(fullSession('claude',strict,backends.linux,{}),false)
})

test('each adapter states what Full means: Claude names its shell tools and Codex needs HATT’s sandbox',()=>{
  const profile={model:'',effort:'default'}
  const url='http://127.4.5.6:4321/cap'
  const tools=args=>args[args.indexOf('--tools')+1]
  const claude=(writes,options)=>invocation({...profile,tool:'claude'},writes,{url,...options})
  assert.equal(tools(claude(true,{full:true,platform:'linux'})),'Read,Glob,Grep,Write,Edit,Bash,TaskStop,Monitor')
  assert.equal(tools(claude(false,{full:true,platform:'linux'})),'Read,Glob,Grep,Bash,TaskStop,Monitor')
  assert.equal(tools(claude(true,{full:true,platform:'win32'})),'Read,Glob,Grep,Write,Edit,Bash,PowerShell,TaskStop,Monitor')
  for(const args of [claude(true,{full:true}),claude(false,{full:true})]) {
    assert.ok(args.includes('--restricted') && args.includes('--strict-mcp-config') && args.includes('--disable-slash-commands'))
    assert.doesNotMatch(tools(args),/Web|Task\b|Agent|Skill|Notebook/)
    assert.equal(args[args.indexOf('--allowedTools')+1],tools(args)+',mcp__hatt__*')
    assert.equal(args[args.indexOf('--permission-mode')+1],'dontAsk')
  }
  assert.equal(tools(claude(true,{full:true,tools:false})),'')
  assert.ok(!claude(true,{}).includes('--disable-slash-commands'))

  const codex=(writes,options)=>invocation({...profile,tool:'codex'},writes,{url,...options})
  const sandbox=args=>args[args.indexOf('--sandbox')+1]
  for(const writes of [true,false]) {
    const args=codex(writes,{full:true})
    assert.equal(sandbox(args),'hatt-external')
    assert.ok(!args.includes('shell_tool') && !args.includes('unified_exec'))
    assert.ok(args.includes('shell_environment_policy.inherit="all"') && args.includes('web_search="disabled"'))
    for(const feature of ['multi_agent','multi_agent_v2','hooks','apps','browser_use','computer_use'])
      assert.equal(args[args.indexOf(feature)-1],'--disable',feature)
    // Only isolated() swaps in the mode for externally sandboxed runs.
    const swapped=harnesses.codex.contained(args)
    assert.equal(sandbox(swapped),'danger-full-access')
    assert.equal(swapped.filter((arg,i)=>arg!==args[i]).length,1)
  }
  assert.equal(sandbox(codex(true,{})),'workspace-write')
  assert.deepEqual(harnesses.codex.contained(codex(true,{})),codex(true,{}))
  const plan=launchPlan({backend:backends.linux,paths:path.posix,env:{PATH:'/usr/bin'},node:'/usr/bin/node',launcher:'/bin/codex',
    scratch:'/scratch',kind:'codex',binary:'/bin/codex',args:codex(true,{full:true}),harness:{account:'/hatt/codex-account'},write:true})
  assert.ok(plan.args.includes('danger-full-access') && !plan.args.includes('hatt-external'))
})

test('the observer counts each native tool once, accepts shells only in Full and still refuses web, delegation and other servers',()=>{
  const run=(tool,native,lines)=>{
    const log=[]
    const step=observe(tool,native,(name,detail)=>log.push(name+' '+detail))
    for(const line of lines) {
      try {step(JSON.stringify(line))} catch(error) {log.push('error '+error.message)}
    }
    return log
  }
  const use=(name,id,input={})=>({type:'assistant',message:{content:[{type:'tool_use',name,id,input}]}})
  const claude=[use('Bash','b1',{command:'cargo test'}),use('Bash','b1',{command:'cargo test'}),use('TaskStop','s1'),use('Monitor','m1',{command:'tail -f x'}),
    use('PowerShell','p1',{command:'dir'}),use('Edit','e1',{file_path:'a.txt'}),use('mcp__hatt__read','h1'),
    use('WebFetch','w1'),use('WebSearch','w2'),use('Task','t1'),use('Agent','t2'),use('Skill','k1'),use('mcp__other__x','o1')]
  assert.deepEqual(run('claude',{tools:true,writes:true,full:true},claude),['Bash cargo test','TaskStop ','Monitor tail -f x','PowerShell dir','Edit a.txt',
    ...['WebFetch','WebSearch','Task','Agent','Skill','mcp__other__x'].map(name=>'error Unexpected Claude Code tool: '+name)])
  // Read-only Full: an edit attempt is counted and fails inside the session. Strict still stops.
  assert.deepEqual(run('claude',{tools:true,writes:false,full:true},claude.slice(4,6)),['PowerShell dir','Edit a.txt'])
  assert.deepEqual(run('claude',{tools:true,writes:false},claude.slice(5,6)),['error Unexpected Claude Code tool: Edit'])
  assert.deepEqual(run('claude',{tools:true,writes:true},claude.slice(0,1)),['error Unexpected Claude Code tool: Bash'])
  const item=(type,id,extra={},event='item.completed')=>({type:event,item:{id,type,...extra}})
  const codex=[item('command_execution','c1',{command:'cargo build'},'item.started'),item('command_execution','c1',{command:'cargo build'}),
    item('tool_call','v1',{tool:'view_image'}),item('file_change','p1',{changes:[{path:'a.txt'}]}),item('mcp_tool_call','h1',{server:'hatt'}),
    item('mcp_tool_call','o1',{server:'other'}),item('web_search','w1'),item('collab_tool_call','d1')]
  assert.deepEqual(run('codex',{tools:true,writes:true,full:true,url:'http://127.4.5.6:1/x'},codex),['command cargo build','view_image ','patch a.txt',
    'error Unexpected MCP server.','error Unexpected web or delegation tool.','error Unexpected web or delegation tool.'])
  assert.deepEqual(run('codex',{tools:true,writes:false,full:true},codex.slice(3,4)),['patch a.txt'])
  assert.deepEqual(run('codex',{tools:true,writes:false},codex.slice(3,4)),['error Unexpected edit in a read-only session.'])
  assert.deepEqual(run('codex',{tools:true,writes:true},codex.slice(0,1)),['error Unexpected command outside the offline shell tool.'])
})

test('a Full session gets the toolchain profile and only HATT’s literal endpoint address on Linux',()=>{
  const toolchain={read:['/rust/toolchain','/usr/bin/node'],path:['/scratch/node-bin','/rust/toolchain/bin'],
    environment:{CARGO_HOME:'/scratch/cargo-home',CARGO_TARGET_DIR:'/scratch/target'}}
  const endpoint='http://127.81.2.3:43210/token'
  const linuxPlan=launchPlan({backend:backends.linux,paths:path.posix,env:{PATH:'/usr/bin:/bin'},node:'/usr/bin/node',launcher:'/bin/codex',
    scratch:'/scratch',kind:'claude',binary:'/bin/claude',args:['-p'],harness:{config:'/home/.claude'},write:true,endpoint,toolchain})
  const text=linuxPlan.args.join('\n')
  assert.equal(linuxPlan.environment.PATH,'/scratch/node-bin:/rust/toolchain/bin:/usr/bin:/bin')
  assert.equal(linuxPlan.environment.CARGO_TARGET_DIR,'/scratch/target')
  assert.match(text,/"\/rust\/toolchain"="read"/)
  assert.match(text,/allow_local_binding=false/)
  assert.match(text,/"claude\.ai"="allow","127\.81\.2\.3"="allow"\}/)
  assert.doesNotMatch(text,/"127\.0\.0\.1"/)
  assert.deepEqual(linuxPlan.args.slice(-4),['127.81.2.3','43210','/bin/claude','-p'])
  assert.match(backends.linux.endpointHost(),/^127\.(?:[1-9]\d?|1\d\d|2[0-4]\d|25[0-4])\.\d{1,3}\.\d{1,3}$/)
  assert.notEqual(backends.linux.endpointHost(),'127.0.0.1')
  // Windows keeps its unverified loopback rules and gets the same profile in Windows form.
  const paths=path.win32
  const windowsPlan=launchPlan({backend:backends.mxc,paths,env:{Path:'C:\\Windows'},node:'C:\\node.exe',launcher:'C:\\codex.exe',
    scratch:'C:\\T\\s',kind:'codex',binary:'C:\\codex.exe',args:invocation({tool:'codex',model:'',effort:'default'},true,{full:true}),
    harness:{account:'C:\\H\\codex-account'},write:true,endpoint:'http://127.0.0.1:43210/token',
    toolchain:{read:['C:\\R'],path:['C:\\T\\s\\node-bin','C:\\R\\bin'],environment:{CARGO_TARGET_DIR:'C:\\T\\s\\target'}}})
  assert.equal(backends.mxc.endpointHost(),'127.0.0.1')
  assert.equal(windowsPlan.environment.Path,'C:\\T\\s\\node-bin;C:\\R\\bin;C:\\Windows')
  assert.match(windowsPlan.args.join(' '),/allow_local_binding=true .*"127\.0\.0\.1"="allow"/)
  assert.ok(windowsPlan.args.includes('danger-full-access'))
})

test('import skips untracked output that the proposal ignores, without entering it or following links',async t=>{
  const clone=repo(t,{'.gitignore':'target/\nnode_modules\n*.log\n.env\nvendor/\n','src/a.js':'one\n','src/gen/.gitignore':'*.out\n',
    'vendor/kept.js':'tracked\n','README.md':'r\n'})
  // The clone's own excludes count, the owner's global ones do not.
  writeFileSync(path.join(clone,'.git','info','exclude'),'scratch-out/\n')
  const policy={...defaultsFor('worker'),paths:['src','vendor','.gitignore']}
  const gateway=folder(t),signal=AbortSignal.timeout(20000)
  const baseline=stageFiles(clone,gateway,policy,await manifest(clone,policy,signal),signal)
  assert.deepEqual([...baseline.keys()].sort(),['.gitignore','src/a.js','src/gen/.gitignore','vendor/kept.js'])
  const outside=folder(t)
  writeFileSync(path.join(outside,'secret.txt'),'never')
  put(gateway,{'src/a.js':'two\n','src/new.js':'new\n','src/skip.js':'skip\n','target/debug/out.o':'binary','src/build.log':'log',
    '.env':'TOKEN=x','vendor/kept.js':'changed\n','vendor/extra.js':'now included\n','scratch-out/x':'x',
    'src/gen/a.out':'out','src/gen/b.out':'out','src/tmp/cache.bin':'cache'})
  // A large ignored folder is never entered: this one cannot even be listed.
  mkdirSync(path.join(gateway,'target','locked'))
  chmodSync(path.join(gateway,'target','locked'),0)
  // Restore it before the folder is removed, also after a failed assertion.
  try {
    symlinkSync(outside,path.join(gateway,'node_modules'),windows?'junction':'dir')
    // The proposal's rules count, as git add -A will apply them: vendor/ is no longer
    // ignored, src/skip.js now is, a new scoped .gitignore applies and a deleted one no longer does.
    writeFileSync(path.join(gateway,'.gitignore'),'target/\nnode_modules\n*.log\n.env\nsrc/skip.js\n')
    writeFileSync(path.join(gateway,'src','.gitignore'),'tmp/\n')
    rmSync(path.join(gateway,'src','gen','.gitignore'))
    // An empty mount point over a protected name, as the launcher leaves one during a session.
    mkdirSync(path.join(gateway,'.git'))
    const listed=[...await stagedFiles(gateway,policy,{clone,keep:[...baseline.keys()],signal})].sort()
    assert.deepEqual(listed,['.gitignore','src/.gitignore','src/a.js','src/gen/a.out','src/gen/b.out','src/new.js','vendor/extra.js','vendor/kept.js'])
    rmSync(path.join(gateway,'.git'),{recursive:true})
    const asked=[]
    await importEdits({dir:clone,gateway,policy,phase:'work',signal,permission:async(key,detail)=>asked.push(detail.split('\n')[0]),journal:null},baseline)
    assert.deepEqual(asked.sort(),['Create src/.gitignore','Create src/gen/a.out','Create src/gen/b.out','Create src/new.js',
      'Create vendor/extra.js','Delete src/gen/.gitignore','Update .gitignore','Update src/a.js','Update vendor/kept.js'])
  } finally {chmodSync(path.join(gateway,'target','locked'),0o700)}
  // What HATT's commit will add is exactly what was imported.
  git(clone,'add','-A')
  assert.deepEqual(git(clone,'diff','--cached','--name-only').trimEnd().split('\n').sort(),['.gitignore','src/.gitignore','src/a.js',
    'src/gen/.gitignore','src/gen/a.out','src/gen/b.out','src/new.js','vendor/extra.js','vendor/kept.js'])
  for(const name of ['target','node_modules','.env','src/build.log','src/skip.js','src/tmp','scratch-out'])assert.equal(existsSync(path.join(clone,name)),false,name)
  assert.equal(readFileSync(path.join(outside,'secret.txt'),'utf8'),'never')
})

test('ignore rules outside the scope stay the clone’s, and a case-only rename stays an edit where the clone ignores case',async t=>{
  const clone=repo(t,{'.gitignore':'build/\n','src/Main.js':'one\n','src/other.js':'o\n'})
  const policy={...defaultsFor('worker'),paths:['src']}
  const signal=AbortSignal.timeout(20000)
  const run=async(change,ignorecase)=>{
    git(clone,'config','core.ignorecase',String(ignorecase))
    const gateway=folder(t)
    const baseline=stageFiles(clone,gateway,policy,await manifest(clone,policy,signal),signal)
    change(gateway)
    const asked=[]
    await importEdits({dir:clone,gateway,policy,phase:'work',signal,permission:async(key,detail)=>asked.push(detail.split('\n')[0]),journal:null},baseline)
    git(clone,'checkout','--','.')
    return asked.sort()
  }
  // The root .gitignore is outside the scope, so the agent's copy is rejected, never read as rules.
  await assert.rejects(run(dir=>writeFileSync(path.join(dir,'.gitignore'),''),false),/outside the native scope/)
  // Without it, the clone's rule still skips build output.
  assert.deepEqual(await run(dir=>put(dir,{'build/x':'x'}),false),[])
  const rename=dir=>{
    rmSync(path.join(dir,'src','Main.js'))
    writeFileSync(path.join(dir,'src','main.js'),'two\n')
  }
  assert.deepEqual(await run(rename,true),['Update src/Main.js'])
  assert.equal(git(clone,'ls-files','src').trimEnd(),'src/Main.js\nsrc/other.js')
  // A case-only folder rename too, even where the new spelling matches an ignore rule.
  const folderClone=repo(t,{'.gitignore':'build/\n','Build/keep.txt':'k\n','a.txt':'a\n'})
  git(folderClone,'config','core.ignorecase','true')
  const all=defaultsFor('worker'),gateway=folder(t)
  const baseline=stageFiles(folderClone,gateway,all,await manifest(folderClone,all,signal),signal)
  renameSync(path.join(gateway,'Build'),path.join(gateway,'build'))
  writeFileSync(path.join(gateway,'build','keep.txt'),'edited\n')
  // Pathspec magic in an ignored name is only a name. Windows forbids the colon.
  if(!windows)writeFileSync(path.join(gateway,':(exclude)z.log'),'x')
  writeFileSync(path.join(gateway,'.gitignore'),'build/\n*.log\n')
  const asked=[]
  await importEdits({dir:folderClone,gateway,policy:all,phase:'work',signal,permission:async(key,detail)=>asked.push(detail.split('\n')[0]),journal:null},baseline)
  assert.deepEqual(asked.sort(),['Update .gitignore','Update Build/keep.txt'])
  assert.equal(readFileSync(path.join(folderClone,'Build','keep.txt'),'utf8'),'edited\n')
  // A case-sensitive clone sees a delete and a new file, as Git does.
  if(linux) {
    assert.deepEqual(await run(rename,false),['Create src/main.js','Delete src/Main.js'])
    rmSync(path.join(clone,'src','main.js'))
  }
})

test('a live listing skips exactly the dependency links HATT attached',{skip:windows && 'Links need extra rights on Windows'},async t=>{
  // The owner ignores node_modules only locally, so the proposal's rules do not.
  const project=repo(t,{'package.json':'{}','a.txt':'a'})
  writeFileSync(path.join(project,'.git','info','exclude'),'node_modules\n')
  mkdirSync(path.join(project,'node_modules','dep'),{recursive:true})
  const clone=folder(t)
  execFileSync('git',['clone','-q','--no-local',project,clone])
  const policy=defaultsFor('worker'),signal=AbortSignal.timeout(20000)
  const gateway=folder(t)
  const baseline=stageFiles(clone,gateway,policy,await manifest(clone,policy,signal),signal)
  const list=async()=>[...await stagedFiles(gateway,policy,{clone,keep:[...baseline.keys()],signal})].sort()
  const {links}=await dependencyLinks({files:[...baseline.keys()],checkout:gateway,project})
  assert.deepEqual(links.map(link=>path.relative(gateway,link.at)),['node_modules'])
  const made=attach(links)
  try {
    assert.deepEqual(await list(),['a.txt','package.json'])
    // A link the agent makes beside it is still refused.
    symlinkSync(path.join(project,'node_modules'),path.join(gateway,'deps'),'dir')
    await assert.rejects(list(),/Links are not allowed/)
    rmSync(path.join(gateway,'deps'))
  } finally {detach(made)}
  // Once HATT removed its own, a link at the same place is the agent's.
  symlinkSync(path.join(project,'node_modules'),path.join(gateway,'node_modules'),'dir')
  await assert.rejects(list(),/Links are not allowed/)
})

test('links, protected names and files outside scope that are not ignored still reject the import',async t=>{
  const clone=repo(t,{'.gitignore':'*.log\n','src/a.js':'one\n','notes.md':'n\n'})
  const policy={...defaultsFor('worker'),paths:['src']}
  const outside=folder(t)
  const attempt=async change=>{
    const gateway=folder(t),signal=AbortSignal.timeout(20000)
    const baseline=stageFiles(clone,gateway,policy,await manifest(clone,policy,signal),signal)
    change(gateway)
    let asked=false
    await importEdits({dir:clone,gateway,policy,phase:'work',signal,permission:async()=>{asked=true},journal:null},baseline)
    return asked
  }
  await assert.rejects(attempt(dir=>symlinkSync(outside,path.join(dir,'src','linked'),windows?'junction':'dir')),/Links are not allowed/)
  // File links need extra rights on Windows.
  if(!windows)await assert.rejects(attempt(dir=>symlinkSync(path.join(outside,'x'),path.join(dir,'build'))),/Links are not allowed/)
  await assert.rejects(attempt(dir=>writeFileSync(path.join(dir,'notes.md'),'changed')),/^Error: A file outside the native scope or a special file is in the workspace\.$/)
  await assert.rejects(attempt(dir=>writeFileSync(path.join(dir,'.env'),'TOKEN=x')),/^Error: A file outside the native scope or a special file is in the workspace\.$/)
  await assert.rejects(attempt(dir=>put(dir,{'.git/config':'[core]'})),/^Error: A folder outside the native scope is in the workspace\.$/)
  await assert.rejects(attempt(dir=>put(dir,{'src/.claude/settings.json':'{}'})),/^Error: A folder outside the native scope is in the workspace\.$/)
  // A file the rules ignore inside scope is not imported, and deleting a scoped file still is.
  assert.equal(await attempt(dir=>writeFileSync(path.join(dir,'src','x.log'),'log')),false)
  assert.equal(await attempt(dir=>rmSync(path.join(dir,'src','a.js'))),true)
  assert.equal(existsSync(path.join(clone,'src','a.js')),false)
  assert.equal(existsSync(path.join(clone,'src','x.log')),false)
})

test('a host read never returns a file reached through a folder the agent swapped for a link',{skip:windows && 'Links need extra rights on Windows'},async t=>{
  const gateway=folder(t),outside=folder(t),policy=defaultsFor('worker')
  put(gateway,{'src/a.txt':'inside\n'})
  put(outside,{'a.txt':'outside secret\n'})
  // A second process flips src between the real folder and a link to the outside.
  const flipper=spawn(process.execPath,['-e',`const fs=require('node:fs'),path=require('node:path')
    const [dir,outside]=process.argv.slice(1),src=path.join(dir,'src'),real=path.join(dir,'real')
    for(;;){try{fs.renameSync(src,real);fs.symlinkSync(outside,src);fs.unlinkSync(src);fs.renameSync(real,src)}catch{}}`,gateway,outside],{stdio:'ignore'})
  const seen=new Set()
  try {
    await new Promise(resolve=>setTimeout(resolve,200))
    const until=Date.now()+1500
    while(Date.now()<until) {
      try {seen.add(textFile(gateway,'src/a.txt',policy))} catch {seen.add('refused')}
      await new Promise(resolve=>setImmediate(resolve))
    }
  } finally {
    flipper.kill('SIGKILL')
    await once(flipper,'exit')
  }
  assert.ok(seen.has('inside\n'),'The reader never saw the real file.')
  assert.ok(!seen.has('outside secret\n'),'A swapped link exposed a file outside the workspace.')
  // A pipe swapped in cannot block the host.
  if(!windows) {
    execFileSync('mkfifo',[path.join(gateway,'pipe')])
    assert.throws(()=>textFile(gateway,'pipe',policy),/Missing file, link, alias or special file/)
  }
})

test('a Full session writes only its workspace and scratch, reaches only HATT’s endpoint and keeps toolchains',fullBoundary,async t=>{
  const project=repo(t,{'.gitignore':'node_modules\n','package.json':'{"name":"probe","private":true}\n','a.txt':'a\n'})
  put(project,{'node_modules/dep/index.js':'module.exports=42\n'})
  const outside=folder(t)
  put(outside,{'secret.txt':'never'})
  const other=createServer((req,res)=>res.end('other-local-service'))
  other.listen(0,'127.0.0.1')
  await once(other,'listening')
  t.after(()=>other.close())
  // The first folder of the owner's PATH that the sandbox keeps: the toolchain shim must come before it.
  const system=linux?'/usr/bin':path.join(process.env.SystemRoot,'System32')
  // Node stands in for the CLI: the session sandbox, not the program, is under test.
  const source=`const fs=require('node:fs'),http=require('node:http'),path=require('node:path')
    const send=(options,body='')=>new Promise(resolve=>{
      const req=http.request({agent:false,timeout:4000,...options},res=>{let text='';res.on('data',c=>text+=c).on('end',()=>resolve(res.statusCode+' '+text))})
      req.on('error',error=>resolve(error.code));req.on('timeout',()=>{req.destroy();resolve('timeout')});req.end(body)
    })
    const proxy=new URL(process.env.HTTP_PROXY)
    const via=url=>send({host:proxy.hostname,port:proxy.port,path:url,headers:{host:new URL(url).host}})
    const attempt=fn=>{try{fn();return 'yes'}catch{return 'no'}}
    ;(async()=>{
      const endpoint=new URL(process.argv[1])
      console.log(JSON.stringify({
        tool:await send({host:endpoint.hostname,port:endpoint.port,path:endpoint.pathname,method:'POST',headers:{'content-type':'application/json'}},
          JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/call',params:{name:'ping',arguments:{}}})),
        other:await via('http://127.0.0.1:${other.address().port}/'),
        direct:await send({host:'127.0.0.1',port:${other.address().port},path:'/'}),
        download:(await via('http://example.com/')).slice(0,3),
        workspace:attempt(()=>fs.writeFileSync('made.txt','x')),
        scratch:attempt(()=>fs.writeFileSync(path.join(require('node:os').tmpdir(),'build.o'),'x')),
        outside:attempt(()=>fs.writeFileSync(${JSON.stringify(path.join(outside,'escape.txt'))},'x')),
        read:attempt(()=>fs.readFileSync(${JSON.stringify(path.join(outside,'secret.txt'))})),
        node:require('node:child_process').execFileSync('node',['-p','require("dep")'],{encoding:'utf8'}).trim(),
        shim:(list=>{const at=list.findIndex(dir=>path.basename(dir)==='node-bin');return at>=0 && at<list.findIndex(dir=>dir.toLowerCase()===${JSON.stringify(system.toLowerCase())})})(process.env.PATH.split(path.delimiter))
      }))
    })()`
  // Never expose a real sign-in to this fixture.
  const previous=process.env.CLAUDE_CONFIG_DIR
  process.env.CLAUDE_CONFIG_DIR=folder(t)
  t.after(()=>previous===undefined?delete process.env.CLAUDE_CONFIG_DIR:process.env.CLAUDE_CONFIG_DIR=previous)
  for(const write of [true,false]) {
    const gateway=folder(t),signal=AbortSignal.timeout(60000)
    const policy=full('worker')
    const staged=stageFiles(project,gateway,policy,await manifest(project,policy,signal),signal)
    const count=[]
    const ping={name:'ping',description:'Reply pong.',inputSchema:{type:'object',properties:{},required:[],additionalProperties:false}}
    const bridge=await openTools({signal,gateway,dir:project,policy,phase:'work',project,staged:[...staged.keys()],remaining:()=>9,permission:async()=>{}},
      [ping],async()=>'pong',name=>count.push(name))
    let output
    try {
      // Services on 127.0.0.1 must stay hidden, so the endpoint cannot listen there.
      assert.notEqual(new URL(bridge.url).hostname,'127.0.0.1','The tool endpoint listens on 127.0.0.1.')
      output=await isolated(gateway,process.execPath,['-e',source,bridge.url],{signal,seconds:50},
        {kind:'claude',write,endpoint:bridge.url,toolchain:{files:[...staged.keys()],project,policy}})
    } finally {await bridge.close()}
    const seen=JSON.parse(output)
    assert.match(seen.tool,/^200 .*pong/,'The session lost HATT’s endpoint.')
    assert.match(seen.other,/^403 /,'A second service on 127.0.0.1 was reachable.')
    assert.notEqual(seen.direct.split(' ')[0],'200')
    assert.equal(seen.download,'403')
    assert.deepEqual([seen.workspace,seen.scratch,seen.outside,seen.read],[write?'yes':'no','yes','no','no'])
    assert.deepEqual([seen.node,seen.shim],['42',true])
    assert.deepEqual(count,['ping'])
    assert.equal(existsSync(path.join(gateway,'made.txt')),write)
    assert.equal(existsSync(path.join(gateway,'node_modules')),false)
  }
  assert.equal(existsSync(path.join(outside,'escape.txt')),false)
  assert.equal(readFileSync(path.join(project,'node_modules','dep','index.js'),'utf8'),'module.exports=42\n')
})
