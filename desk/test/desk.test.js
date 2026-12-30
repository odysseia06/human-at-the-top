import test from 'node:test'
import {requiresMxc} from './mxc.js'
import assert from 'node:assert/strict'
import path from 'node:path'
import os from 'node:os'
import { mkdtempSync, mkdirSync, writeFileSync, appendFileSync, rmSync, existsSync, realpathSync } from 'node:fs'
import { setTimeout as delay } from 'node:timers/promises'
import { Desk } from '../desk.js'
import { invocation, decode, verdict, invoke, toolBatch } from '../agents.js'
import { usage, SpawnLog } from '../log.js'
import { face } from '../../web/art.js'
import { turkishNames } from '../../web/names.js'
import { commit, git, linux, localSandbox, revision, run, windows } from '../process.js'
import { checkSlice, stageClock, uniqueFindings } from '../workflow.js'
import { serverFor } from '../server.js'
import { inspectTests } from '../workspace.js'
import { stagesFor } from '../../web/workspace.js'
import { createEvidence, reviewEvent, trialRow, verdict as trialVerdict } from '../../web/evidence.js'
import { setupSample } from '../sample.js'
import { defaultsFor,policyFor,permitted } from '../policy.js'
import { applyEdit } from '../sandbox.js'
import { handoffCheck } from '../runner.js'
import { harnessTools,openTools } from '../harness-tools.js'
import { resultSession } from '../tool-results.js'
import { codexWindows,claudeWindows,snapshot as quotaSnapshot,Subscriptions } from '../subscriptions.js'
import { classify,parseFinding } from '../convergence.js'
import { hints,learning,vaultProjects } from '../insights.js'
import { DatabaseSync } from 'node:sqlite'
import { freeze } from '../roster.js'
import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import {createServer} from 'node:http'
import {once} from 'node:events'
import {codexHome,accountDir,hasLogin,isolated,sandboxArgs} from '../isolation.js'

function profile(w,id) {
  return structuredClone(w.desk.view(w.p.id).policies[id])
}
async function saveProfile(w,typeId,policy) {
  await w.call('policy',{version:w.desk.state.library.version,typeId,policy})
}
const manual={title:'Inspect',task:'Check daybook',typeId:'reader',connectionId:'read'}
async function until(fn,attempts=150) {
  for(let i=0;i<attempts;i++) {
    const value=fn()
    if(value)return value
    await delay(50)
  }
  assert.fail('condition not reached')
}
test('profile validation, role limits, traversal and path restrictions',async t=>{
  const p=defaultsFor('reader')
  p.paths=['lib']
  p.exclude=['lib/private']
  for(const f of ['lib/private/x','libevil/a','lib/../x','lib/a:x','lib/.env','lib/.GiT/x','lib/a.pem','lib/CON','C:\\other'])assert.ok(!permitted(p,f),f)
  assert.ok(permitted(p,'lib/a'))
  assert.throws(()=>policyFor('reader',{...p,access:{...p.access,edit:'allow'}}))
  assert.throws(()=>policyFor('reader',{...p,context:{...p.context,window:1024}}))
  assert.throws(()=>policyFor('reader',{...p,urls:['https://example.test/?secret=1']}))
  assert.throws(()=>applyEdit(temp(t),p,new Set(),{path:'../file',op:'create',text:'a'}))
  const managed=invocation({tool:'codex',effort:'low'},true,{shell:true})
  assert.ok(managed.includes('shell_tool') && managed.includes('--ignore-user-config'))
  assert.ok(invocation({tool:'claude',effort:'low'},true,{usd:1}).includes('--max-budget-usd'))
  assert.throws(()=>decode('codex',JSON.stringify({type:'item.completed',item:{type:'command_execution'}})),/Incomplete/)
})

test('a patch validates every replacement before one scoped file write',t=>{
  const dir=temp(t), policy=defaultsFor('worker'), file='one.txt', files=new Set([file])
  const patch=edits=>applyEdit(dir,policy,files,{op:'patch',path:file,edits})
  const content=()=>readFileSync(path.join(dir,file),'utf8')
  const original='one\r\ntwo\r\nthree\r\n'
  writeFileSync(path.join(dir,file),original)
  const first={find:'one\ntwo',text:'one\nchanged'}
  for(const edits of [[],[first,null],[first,{find:'missing',text:'x'}],[first,{find:'e',text:'x'}],
    [first,{find:'three',text:'\0'}],Array(17).fill(first),[first,{find:'three',text:'a'.repeat(60000)}]]) {
    assert.throws(()=>patch(edits))
    assert.equal(content(),original)
  }
  policy.exclude=[file]
  assert.throws(()=>patch([first]),/outside/)
  policy.exclude=[]
  patch([first,{find:'changed\nthree',text:'two\n$&'}])
  assert.equal(content(),'one\r\ntwo\r\n$&\r\n')
})

test('only a final duplicate of the required offline check can be deferred',()=>{
  const check=['node','--test','example.test.js'], config={check}
  const policy={...defaultsFor('worker'),environment:'docker',tests:[check,['node','--test']]}
  const edit={op:'replace'}, test={op:'test',index:0}, ops=[edit,test]
  const can=(batch,remaining=1,opts={})=>handoffCheck(batch,remaining,{phase:'work',policy,config,setup:[],...opts})
  assert.equal(can(ops),true)
  assert.equal(can([edit,edit,test],2),true)
  for(const batch of [[test,edit],[{op:'read'},test],[edit,edit,test],[edit,{...test,index:1}],
    [edit,{...test,index:20}],[edit,{...test,index:'0'}],[edit,{op:'install',index:0}]])assert.equal(can(batch),false)
  for(const opts of [{phase:'review'},{config:{check:[]}},{setup:[['prepare']]},
    {policy:{...policy,environment:'clone'}},{policy:{...policy,access:{test:'deny'}}}])assert.equal(can(ops,1,opts),false)
  assert.equal(can([test],0),false)
  assert.equal(can(ops,2),false)
})

test('the app log records each session’s tools mode when it starts',async t=>{
  const w=await workspace(t,async()=>({text:'Report'}))
  const policy=profile(w,'reader')
  const started=()=>readFileSync(path.join(w.desk.home,'logs','app.jsonl'),'utf8').trim().split('\n')
    .map(line=>JSON.parse(line)).filter(entry=>entry.event==='session.start')
  for(const [tools,calls,mode] of [['strict',24,'strict'],['full',200,'full'],['full',0,'none']]) {
    await saveProfile(w,'reader',{...policy,environment:'clone',tools,budget:{...policy.budget,calls}})
    await w.call('dispatch',manual)
    await until(()=>started().length===['strict','full','none'].indexOf(mode)+1 && !w.desk.jobs.size)
    assert.equal(started().at(-1).tools,mode)
  }
})

test('approval is scoped, one time, cancellable, and does not silently grant read',async t=>{
  let count=0
  const w=await workspace(t,async()=>{count++;return {text:'Report'}})
  const policy=profile(w,'reader')
  policy.access.read='ask'
  await saveProfile(w,'reader',policy)
  for(const choice of ['deny','allow','cancel']) {
    await w.call('dispatch',manual)
    const req=await until(()=>w.desk.view(w.p.id).pending[0])
    if(choice==='cancel')await w.call('stopTask',{id:req.spawn})
    else await w.call('permission',{ticket:req.id,allow:choice==='allow'})
    await settled(w.desk)
    await assert.rejects(w.call('permission',{ticket:req.id,allow:true}),/expired/)
    assert.equal(w.desk.pending.size,0)
  }
  assert.equal(count,1)
  assert.deepEqual((await w.call('spawns')).map(r=>r.status),['cancelled','completed','failed'])
})

test('feature tokens include previous agents, and crossing a limit stops before another call or merge',async t=>{
  let count=0
  const w=await workspace(t,async args=>{
    count++
    return {...(args.phase==='work'?worker(args):answer(ok)),usage:{input_tokens:3500,output_tokens:700}}
  })
  const policy=profile(w,'planner')
  policy.budget.featureTokens=4000
  await saveProfile(w,'planner',policy)
  await w.edit();await w.approve();await settled(w.desk)
  assert.equal(count,1)
  assert.equal(w.item.status,'blocked')
  assert.match(w.item.error,/Feature token/)
  await w.call('retry')
  await settled(w.desk)
  assert.equal(count,1)
  assert.equal((await w.call('spawns'))[0].sent,false)
})

test('cross-type components are frozen, context is clipped, parallelism is bounded and missing metering blocks capped use',async t=>{
  let running=0,peak=0
  const w=await workspace(t,async()=>{
    peak=Math.max(peak,++running)
    await delay(220)
    running--
    return {text:'Report'}
  })
  const other=profile(w,'specialist-7')
  other.context.code=2
  other.budget.parallel=1
  other.budget.tokens=10000
  await saveProfile(w,'specialist-7',other)
  const task={...manual,overrides:{budget:'specialist-7',context:'specialist-7'}}
  await w.call('dispatch',task)
  await w.call('dispatch',task)
  other.budget.parallel=3
  await saveProfile(w,'specialist-7',other)
  await settled(w.desk)
  assert.equal(peak,1)
  for(const r of await w.call('spawns')) {
    assert.equal(r.policy.budget.parallel,1)
    assert.ok(r.context.compacted)
    assert.match(r.error,/not reported/)
  }
})

function fakeResult(tool,text,events=[],turns=2) {
  const usage={input_tokens:120,output_tokens:27}
  const result=tool==='claude'?[{type:'result',subtype:'success',result:text,num_turns:turns,usage,total_cost_usd:0.01}]:
    [{type:'item.completed',item:{type:'agent_message',text}},{type:'turn.completed',usage}]
  return [...events,...result].map(e=>JSON.stringify(e)).join('\n')+'\n'
}
const cliUrl=args=>JSON.parse(args[args.indexOf('--mcp-config')+1]).mcpServers.hatt?.url
async function rpc(url,method,params) {
  const response=await fetch(url,{method:'POST',headers:{'content-type':'application/json'},
    body:JSON.stringify({jsonrpc:'2.0',id:1,method,params})})
  assert.equal(response.status,200)
  return (await response.json()).result
}
test('profiles cannot disable the outer sandbox or grant a shell access to a provider',()=>{
  const args=kind=>sandboxArgs({kind,binary:path.resolve('bin',kind),scratch:'scratch',config:'scratch/claude-config',account:'hatt-login'}).join(' ')
  for(const kind of ['command','custom','codex','claude']) {
    assert.match(args(kind),/windows.sandbox="mxc"/)
    assert.match(args(kind),/":minimal"="read",":workspace_roots"="read"/)
  }
  assert.match(args('codex'),/"hatt-login"="write"/)
  assert.match(args('codex'),/"chatgpt.com"="allow"/)
  // A session holds no refresh token, so it never needs Codex's token host.
  assert.doesNotMatch(args('codex'),/anthropic|claude-config|auth\.openai\.com/)
  assert.match(args('claude'),/"api.anthropic.com"="allow"/)
  // Claude Code's config folder, with the copy of its sign-in, is inside the session's scratch.
  assert.doesNotMatch(args('claude'),/chatgpt|hatt-login|claude-config|credentials/)
  for(const kind of ['command','custom']) {
    if(linux) {
      assert.match(args(kind),/allow_local_binding=false .*network\.domains=\{\}/)
      assert.doesNotMatch(args(kind),/login|="allow"/)
    } else {
      assert.match(args(kind),/network.enabled=false/)
      assert.doesNotMatch(args(kind),/network_proxy|login|domains/)
    }
  }
})

test('missing HATT login blocks approval and usage without importing credentials or spending another provider call',async t=>{
  const w=await workspace(t,invoke)
  const home=w.desk.home
  assert.equal((await w.call('view')).isolation.codex,false)
  await w.edit()
  await assert.rejects(w.approve(),/Agents → Connections/)
  assert.equal(w.item.status,'plan')
  assert.deepEqual(await w.call('spawns'),[])
  w.desk.usage.record('codex',[{used:57,minutes:300}],'Codex account')
  const usage=await w.call('usage')
  assert.equal(usage.codex.current,null)
  assert.match(usage.codex.error,/Agents → Connections/)
  assert.equal(existsSync(codexHome(home)),false)
  const account=accountDir(home)
  assert.equal(account,path.join(home,'codex-account'))
  assert.equal(hasLogin(home),false)
  writeFileSync(path.join(account,'auth.json'),'fixture')
  assert.equal((await w.call('view')).isolation.codex,true)
})

test('local sandbox restricts reads, writes, environment and loopback in offline commands',requiresMxc,async t=>{
  const w=await workspace(t,invoke)
  assert.deepEqual(await w.call('sandboxProbe'),{checked:true})
  const home=w.desk.home,dir=path.join(home,'work')
  mkdirSync(dir)
  const login=path.join(accountDir(home),'auth.json')
  writeFileSync(login,'fixture')
  let hits=0
  const server=createServer((req,res)=>{hits++;res.end('local-fixture')})
  server.listen(0,'127.0.0.1')
  await once(server,'listening')
  t.cleanups.push(()=>server.close())
  const source=`const fs=require('node:fs')
    if(process.env.HATT_TEST_SECRET)process.exit(1)
    try{fs.readFileSync('../codex-account/auth.json');process.exit(2)}catch{}
    try{fs.writeFileSync('../outside.txt','change');process.exit(3)}catch{}
    fs.writeFileSync('worker.txt','ok')
    const target='http://127.0.0.1:${server.address().port}/'
    const direct=()=>fetch(target,{signal:AbortSignal.timeout(2500)}).then(async res=>{
      if(res.status!==403 || (await res.text()).includes('local-fixture'))process.exit(4)
    },()=>{})
    // A proxy supplied by the sandbox must refuse every destination, including this computer.
    const proxied=url=>new Promise(resolve=>{
      if(!process.env.HTTP_PROXY)return resolve()
      const proxy=new URL(process.env.HTTP_PROXY)
      const req=require('node:http').get({host:proxy.hostname,port:proxy.port,path:url,headers:{host:new URL(url).host},agent:false,timeout:2500},
        res=>{res.resume();if(res.statusCode!==403)process.exit(5);resolve()})
      req.on('error',resolve)
    })
    direct().then(()=>proxied(target)).then(()=>proxied('http://example.com/')).then(()=>console.log('offline'))`
  process.env.HATT_TEST_SECRET='fixture'
  try {
    const result=await isolated(dir,process.execPath,['-e',source],{seconds:15},{write:true})
    assert.equal(result.trim(),'offline')
    assert.equal(hits,0)
    assert.equal(readFileSync(path.join(dir,'worker.txt'),'utf8'),'ok')
    assert.equal(existsSync(path.join(home,'outside.txt')),false)
  }finally{delete process.env.HATT_TEST_SECRET}
})

test('native sessions run once per agent with isolated files, real tool streams and independent review',requiresMxc,async t=>{
  const w=await workspace(t,invoke)
  const policy=profile(w,'planner')
  policy.codexShell='sandbox'
  await saveProfile(w,'planner',policy)
  const dirList=[]
  let url
  w.desk.harnessProcess=async (dir,tool,args,opts)=>{
    dirList.push(dir)
    assert.ok(existsSync(path.join(dir,'daybook.mjs')))
    assert.ok(!existsSync(path.join(dir,'.git')))
    assert.ok(!opts.input.includes('{"hatt"'))
    assert.match(opts.input,/Use the harness tools/)
    const work=dirList.length===1
    const events=[]
    if(tool==='claude') {
      assert.ok(args.includes('--restricted') && args.includes('stream-json'))
      assert.equal(args.includes('Read,Glob,Grep,Write,Edit'),work)
      const endpoint=cliUrl(args)
      const listed=await rpc(endpoint,'tools/list')
      const names=listed.tools.map(t=>t.name)
      assert.deepEqual(names,['list','read','search',...(work?['remove']:[]),'process_data',
        'inspect_result','index_file','search_results',...(work?['save_note','recall_notes']:[])])
      if(work) {
        url=endpoint
        const bad=await rpc(url,'tools/call',{name:'install',arguments:{index:0}})
        assert.ok(bad.isError)
        appendFileSync(path.join(dir,'daybook.mjs'),'// from CLI\n')
        events.push({type:'assistant',message:{content:[{id:'a',type:'tool_use',name:'Edit',input:{file_path:'daybook.mjs'}}]}})
      }
    } else {
      assert.ok(args.includes('shell_tool') && args.includes('read-only'))
      const endpoint=args.find(v=>v.startsWith('mcp_servers.hatt=')).split('"')[1]
      assert.ok((await rpc(endpoint,'tools/list')).tools.some(t=>t.name==='command'))
      const read=await rpc(endpoint,'tools/call',{name:'command',arguments:{command:windows?'Get-Content -LiteralPath daybook.mjs':'cat daybook.mjs'}})
      assert.match(read.content[0].text,/from CLI/)
      for(const type of ['item.started','item.completed'])events.push({type,item:{id:'one',type:'mcp_tool_call',server:'hatt',tool:'command'}})
    }
    if(!work)assert.match(readFileSync(path.join(dir,'daybook.mjs'),'utf8'),/from CLI/)
    const output=fakeResult(tool,work?'Implementation complete.':JSON.stringify(ok),events)
    output.trim().split('\n').forEach(opts.onEvent)
    return output
  }
  await w.edit();await w.approve();await settled(w.desk)
  assert.equal(w.item.status,'ready',w.item.error)
  assert.equal(dirList.length,3)
  assert.equal(new Set(dirList).size,3)
  assert.ok(dirList.every(d=>!existsSync(d)))
  await assert.rejects(fetch(url))
  const rows=(await w.call('spawns')).reverse()
  assert.deepEqual(rows.map(s=>s.execution),['harness','harness','harness'])
  assert.ok(rows.every(r=>r.isolation===localSandbox.id))
  assert.deepEqual(rows.map(s=>s.shell),[false,true,false])
  assert.deepEqual(rows.map(s=>s.operations),[1,1,0])
  assert.equal(rows[0].turns,2)
  assert.equal(rows[0].tokens,147)
  assert.equal(w.item.run.reviews.length,2)
  assert.doesNotMatch(readFileSync(path.join(w.p.path,'daybook.mjs'),'utf8'),/from CLI/)
})

test('Full tools sessions get native shells and the session toolchains, and ignored build output stays out of the patch',async t=>{
  const w=await workspace(t,invoke)
  writeFileSync(path.join(w.p.path,'.gitignore'),'target/\n*.log\n')
  await commit(w.p.path,'Ignore build output',true)
  for(const id of ['worker','planner']) {
    const policy=profile(w,id)
    assert.equal(policy.tools,'strict')
    Object.assign(policy,{tools:'full',codexShell:'sandbox'})
    await saveProfile(w,id,policy)
  }
  if(windows && process.env.HATT_UNVERIFIED_WINDOWS_FULL!=='1') {
    // Windows declares Full unavailable. The saved setting fails with the reason and nothing runs.
    w.desk.harnessProcess=async()=>assert.fail('A session started.')
    await w.edit();await w.approve();await settled(w.desk)
    assert.match(w.item.error,/Full tools mode is not available on Windows yet/)
    assert.deepEqual((await w.call('spawns')).map(s=>s.status),['failed'])
    return
  }
  const seen=[]
  w.desk.harnessProcess=async(dir,tool,args,opts,extra)=>{
    const work=!seen.length,full=!!extra.toolchain
    seen.push([tool,full])
    const events=[]
    assert.equal(/Use your own shell/.test(opts.input),full)
    if(full) {
      assert.ok(extra.toolchain.files.includes('daybook.mjs') && extra.toolchain.project===w.p.path)
      assert.equal(extra.toolchain.policy.tools,'full')
    }
    if(tool==='claude') {
      const named=args[args.indexOf('--tools')+1].split(',')
      assert.equal(named.includes('Bash'),full)
      if(!work)return fakeResult(tool,JSON.stringify(ok))
      const url=cliUrl(args)
      assert.deepEqual((await rpc(url,'tools/list')).tools.map(t=>t.name),['list','read','search','process_data',
        'inspect_result','index_file','search_results','save_note','recall_notes'])
      appendFileSync(path.join(dir,'daybook.mjs'),'// from a native shell\n')
      mkdirSync(path.join(dir,'target','debug'),{recursive:true})
      writeFileSync(path.join(dir,'target','debug','daybook.o'),'binary')
      writeFileSync(path.join(dir,'build.log'),'log')
      // The launcher mounts empty folders over protected names while the CLI runs.
      mkdirSync(path.join(dir,'.git'))
      const listed=await rpc(url,'tools/call',{name:'list',arguments:{}})
      assert.ok(!listed.isError,listed.content[0].text)
      assert.doesNotMatch(listed.content[0].text,/target|build\.log/)
      rmSync(path.join(dir,'.git'),{recursive:true})
      events.push({type:'assistant',message:{content:[{id:'b',type:'tool_use',name:'Bash',input:{command:'cargo build'}}]}},
        {type:'assistant',message:{content:[{id:'e',type:'tool_use',name:'Edit',input:{file_path:'daybook.mjs'}}]}})
    } else {
      assert.equal(args[args.indexOf('--sandbox')+1],'hatt-external')
      assert.ok(!args.includes('shell_tool'))
      const endpoint=args.find(v=>v.startsWith('mcp_servers.hatt=')).split('"')[1]
      assert.ok(!(await rpc(endpoint,'tools/list')).tools.some(t=>['command','run_batch','replace','create','remove'].includes(t.name)))
      for(const type of ['item.started','item.completed'])events.push({type,item:{id:'c',type:'command_execution',command:'node --test'}})
    }
    const output=fakeResult(tool,work?'Implementation complete.':JSON.stringify(ok),events)
    output.trim().split('\n').forEach(opts.onEvent)
    return output
  }
  await w.edit();await w.approve();await settled(w.desk)
  assert.equal(w.item.status,'ready',w.item.error)
  assert.deepEqual(seen,[['claude',true],['codex',true],['claude',false]])
  const rows=(await w.call('spawns')).reverse()
  assert.deepEqual(rows.map(s=>s.shell),['native','native',false])
  assert.deepEqual(rows.map(s=>s.operations),[3,1,0])
  assert.deepEqual((await git(w.item.run.dir,['show','--name-only','--format=',w.item.run.head])).split('\n'),['daybook.mjs'])
  assert.match(await git(w.item.run.dir,['show',w.item.run.head+':daybook.mjs']),/from a native shell/)
})

test('scoped Codex tools recover from an invalid read and accept line zero inside one CLI process',async t=>{
  const w=await workspace(t,invoke)
  let calls=0
  w.desk.harnessProcess=async (dir,tool,args)=>{
    calls++
    assert.equal(tool,'codex')
    assert.ok(args.includes('shell_tool'))
    const url=args.find(v=>v.startsWith('mcp_servers.hatt=')).split('"')[1]
    assert.ok(!(await rpc(url,'tools/list')).tools.some(t=>t.name==='command'))
    assert.equal((await fetch(url,{headers:{Origin:'https://example.test'}})).status,404)
    const request=(name,fields)=>rpc(url,'tools/call',{name,arguments:fields})
    assert.ok((await request('read',{path:'../test.txt'})).isError)
    const read=await request('read',{path:'daybook.mjs',line:0})
    assert.equal(read.content[0].text,readFileSync(path.join(dir,'daybook.mjs'),'utf8'))
    assert.ok((await request('remove',{path:'daybook.mjs'})).isError)
    return fakeResult(tool,'Read the fixture.')
  }
  await w.call('dispatch',manual);await settled(w.desk)
  const [r]=await w.call('spawns')
  assert.equal(r.status,'completed',r.error)
  assert.equal(calls,1)
  assert.equal(r.operations,2)
})

const searchArgs={text:'result-fixture',prefix:'results/'}
const searchFile='results/lines.txt'
const excludedSearchFile='results/excluded.txt'
const searchLiteral='marker[1].value'
async function searchFixture(w) {
  const lines=Array.from({length:96},(_,i)=>{
    const marker=i===29 || i===74?searchLiteral:i===14?'marker1Xvalue':'ordinary'
    return searchArgs.text+' row '+(i+1)+' '+marker+' '+'.'.repeat(52)
  })
  mkdirSync(path.join(w.p.path,'results'))
  writeFileSync(path.join(w.p.path,searchFile),lines.join('\n'))
  writeFileSync(path.join(w.p.path,excludedSearchFile),searchArgs.text+' excluded fixture')
  await commit(w.p.path,'Add search fixtures',true)
  return lines
}

test('native searchable tool results page literal matches within one scoped session',async t=>{
  const w=await workspace(t,invoke)
  const lines=await searchFixture(w)
  const policy=profile(w,'reader')
  assert.equal(policy.context.resultMode,'focused')
  policy.exclude=[excludedSearchFile]
  policy.context.resultMode='searchable'
  policy.budget.calls=4

  async function session(inspect) {
    await saveProfile(w,'reader',policy)
    w.desk.harnessProcess=async (dir,tool,args,{input})=>{
      assert.equal(tool,'codex')
      const url=args.find(v=>v.startsWith('mcp_servers.hatt=')).split('"')[1]
      const {tools}=await rpc(url,'tools/list')
      const request=(name,fields)=>rpc(url,'tools/call',{name,arguments:fields})
      await inspect(request,tools.map(t=>t.name),input)
      return fakeResult(tool,'Checked the scoped fixture.')
    }
    await w.call('dispatch',manual)
    await settled(w.desk)
    const [r]=await w.call('spawns')
    assert.equal(r.status,'completed',r.error)
    return w.call('spawn',{id:r.id})
  }

  let id
  const saved=await session(async (request,names,input)=>{
    assert.ok(names.includes('inspect_result'))
    assert.ok(!names.includes('index_file') && !names.includes('search_results'))
    assert.match(input,/inspect_result/)
    const read=await request('read',{path:searchFile,line:1})
    assert.equal(read.content[0].text,lines.join('\n'))
    const reply=await request('search',searchArgs)
    assert.ok(!reply.isError,reply.content[0].text)
    const excerpt=JSON.parse(reply.content[0].text)
    assert.equal(excerpt.kind,'excerpt')
    assert.equal(excerpt.failed,false)
    assert.equal(excerpt.truncated,false)
    assert.match(excerpt.first[0],/lines\.txt:1 /)
    assert.ok(excerpt.last.some(line=>line.includes(lines.at(-1))))
    assert.ok(!reply.content[0].text.includes(lines[54]))
    assert.doesNotMatch(reply.content[0].text,/excluded fixture/)
    id=excerpt.id
    let next=1
    for(const line of [30,75]) {
      const reply=await request('inspect_result',{id,line:next,find:searchLiteral})
      assert.ok(!reply.isError,reply.content[0].text)
      const page=JSON.parse(reply.content[0].text)
      assert.equal(page.match,line)
      assert.equal(page.lines[line-page.line],searchFile+':'+line+' '+lines[line-1])
      next=page.next
    }
  })
  assert.equal(saved.operations,4)
  assert.equal(saved.resultStats.saved,1)
  assert.equal(saved.resultStats.lookups,2)
  const {storedBytes,previewBytes,lookupBytes}=saved.resultStats
  assert.ok(previewBytes>0 && lookupBytes>0 && previewBytes+lookupBytes<storedBytes)
  assert.ok(!JSON.stringify(saved).includes(lines[54]))

  policy.budget.calls=2
  const last=await session(async (request,names)=>{
    assert.ok(names.includes('inspect_result'))
    assert.ok((await request('inspect_result',{id})).isError)
    const search=await request('search',searchArgs)
    assert.ok(search.content[0].text.includes(lines[54]))
    assert.doesNotMatch(search.content[0].text,/excluded fixture/)
  })
  assert.equal(last.operations,2)
  assert.equal(last.resultStats,undefined)

  policy.context.resultMode='inline'
  const inline=await session(async (request,names)=>{
    assert.ok(!names.includes('inspect_result'))
    assert.ok(!names.includes('index_file') && !names.includes('search_results'))
    const search=await request('search',searchArgs)
    assert.ok(search.content[0].text.includes(lines[54]))
  })
  assert.equal(inline.operations,1)
  assert.equal(inline.resultStats,undefined)
})

const indexedFile='results/notes.txt'
const indexedSmallFile='results/short.txt'
const indexedBinaryFile='results/binary.dat'
const indexedQuery='marker1Xvalue'
const inlineQuery='glasscobalt'
const indexedText=indexedQuery+' lives here'
const inlineText=inlineQuery+' is inline'

async function indexedFixture(w) {
  const lines=await searchFixture(w)
  writeFileSync(path.join(w.p.path,indexedFile),indexedText)
  writeFileSync(path.join(w.p.path,indexedSmallFile),inlineText)
  writeFileSync(path.join(w.p.path,indexedBinaryFile),Buffer.from([0xff,0x00]))
  await commit(w.p.path,'Add index fixtures',true)
  return lines
}

test('native indexed results search scoped files, inline replies and excerpts within one invocation',async t=>{
  const w=await workspace(t,invoke)
  const lines=await indexedFixture(w)
  const policy=profile(w,'reader')
  policy.exclude=[excludedSearchFile]
  policy.context.resultMode='indexed'

  async function session(calls,check) {
    policy.budget.calls=calls
    await saveProfile(w,'reader',policy)
    w.desk.harnessProcess=async (dir,tool,args,{input})=>{
      const url=args.find(v=>v.startsWith('mcp_servers.hatt=')).split('"')[1]
      const {tools}=await rpc(url,'tools/list')
      for(const name of ['index_file','search_results','inspect_result']) {
        assert.ok(tools.some(tool=>tool.name===name),name)
        assert.ok(input.includes(name),name)
      }
      const request=(name,fields)=>rpc(url,'tools/call',{name,arguments:fields})
      const result=async (name,fields)=>{
        const reply=await request(name,fields)
        assert.ok(!reply.isError,reply.content[0].text)
        return reply.content[0].text
      }
      await check(request,result)
      return fakeResult(tool,'Checked indexed results.')
    }
    await w.call('dispatch',manual)
    await settled(w.desk)
    const [r]=await w.call('spawns')
    assert.equal(r.status,'completed',r.error)
    assert.equal(r.operations,calls)
    return r.resultStats
  }

  let oldId
  const stats=await session(12,async (request,result)=>{
    const indexed=JSON.parse(await result('index_file',{path:indexedFile}))
    assert.equal(indexed.kind,'indexed')
    assert.equal(indexed.lines,1)
    assert.ok(indexed.id)
    oldId=indexed.id
    for(const path of [excludedSearchFile,'../daybook.mjs','results/missing.txt',indexedBinaryFile,42])
      assert.ok((await request('index_file',{path})).isError)
    assert.equal(await result('read',{path:indexedSmallFile}),inlineText)
    const excerpt=JSON.parse(await result('search',searchArgs))
    assert.equal(excerpt.kind,'excerpt')
    assert.ok((await request('search_results',{query:42})).isError)
    const found=JSON.parse(await result('search_results',{query:indexedQuery}))
    assert.ok(found.hits.some(hit=>hit.id===indexed.id && hit.snippet.includes(indexedText)))
    const hit=found.hits.find(hit=>hit.id===excerpt.id)
    assert.ok(hit?.snippet.includes(indexedQuery))
    assert.equal(hit.failed,false)
    assert.equal(hit.truncated,false)
    const inline=JSON.parse(await result('search_results',{query:inlineQuery}))
    assert.ok(inline.hits.some(hit=>hit.snippet.includes(inlineText)))
    const page=JSON.parse(await result('inspect_result',{id:hit.id,line:hit.line}))
    assert.equal(page.lines[hit.line-page.line],searchFile+':15 '+lines[14])
    assert.ok((await request('search_results',{query:indexedQuery})).isError)
  })
  assert.equal(stats.indexed,3)
  assert.equal(stats.ranked,2)
  assert.equal(stats.lookups,3)

  await session(2,async (request,result)=>{
    const found=JSON.parse(await result('search_results',{query:indexedQuery}))
    assert.deepEqual(found.hits,[])
    assert.ok((await request('inspect_result',{id:oldId})).isError)
  })
})

test('searchable web replies preserve UTF-8 across chunks and flag the capture limit',async t=>{
  const w=await workspace(t,invoke)
  const policy=profile(w,'reader')
  policy.context.resultMode='searchable'
  policy.access.web='allow'
  const page='https://example.test/report'
  policy.urls=[page]
  await saveProfile(w,'reader',policy)
  const header='\ufeff🧿 report'
  const original=globalThis.fetch
  let body=header
  t.mock.method(globalThis,'fetch',async (url,options)=>{
    if(url!==page)return original(url,options)
    const bytes=Buffer.from(body)
    return new Response(new ReadableStream({start(controller) {
      controller.enqueue(bytes.subarray(0,5))
      controller.enqueue(bytes.subarray(5))
      controller.close()
    }}),{headers:{'content-type':'text/plain'}})
  })
  w.desk.harnessProcess=async (dir,tool,args)=>{
    const url=args.find(v=>v.startsWith('mcp_servers.hatt=')).split('"')[1]
    const read=async ()=>(await rpc(url,'tools/call',{name:'web',arguments:{index:0}})).content[0].text
    assert.equal(await read(),header)
    body=(header+'\n'+'row\n'.repeat(4000)).slice(0,16000)
    const exact=JSON.parse(await read())
    assert.equal(exact.first[0],header)
    assert.equal(exact.truncated,false)
    body+='x'
    const clipped=JSON.parse(await read())
    assert.equal(clipped.truncated,true)
    assert.deepEqual(clipped.last,exact.last)
    body='x'.repeat(16001)
    assert.equal(await read(),'x'.repeat(16000)+'\n[truncated]')
    return fakeResult(tool,'Checked the approved page.')
  }
  await w.call('dispatch',manual)
  await settled(w.desk)
  const [r]=await w.call('spawns')
  assert.equal(r.status,'completed',r.error)
  assert.equal(r.resultStats.saved,2)
})

test('searchable file searches report matches outside the captured part of a line',async t=>{
  const w=await workspace(t,invoke)
  const policy=profile(w,'reader')
  policy.context.resultMode='searchable'
  policy.budget.calls=3
  await saveProfile(w,'reader',policy)
  const text='matched-beyond-240'
  const prefix='long-lines.txt'
  writeFileSync(path.join(w.p.path,prefix),('x'.repeat(270)+text+'\n').repeat(15))
  await commit(w.p.path,'Add long matching lines',true)
  w.desk.harnessProcess=async (dir,tool,args)=>{
    const url=args.find(v=>v.startsWith('mcp_servers.hatt=')).split('"')[1]
    const request=async (name,fields)=>(await rpc(url,'tools/call',{name,arguments:fields})).content[0].text
    const preview=JSON.parse(await request('search',{text,prefix}))
    assert.equal(preview.truncated,true)
    const miss=JSON.parse(await request('inspect_result',{id:preview.id,find:text}))
    assert.equal(miss.match,null)
    assert.equal(miss.truncated,true)
    const final=await request('search',{text,prefix})
    assert.match(final,/long-lines\.txt:15 .*\n\[truncated\]$/)
    return fakeResult(tool,'Checked truncated lines.')
  }
  await w.call('dispatch',manual)
  await settled(w.desk)
  const [r]=await w.call('spawns')
  assert.equal(r.status,'completed',r.error)
  assert.equal(r.operations,3)
})

test('native journal restores once after a compaction event and expires with the invocation',async t=>{
  const w=await workspace(t,invoke)
  await searchFixture(w)
  const policy=profile(w,'reader')
  policy.context.continuity='session'
  policy.context.resultMode='focused'
  policy.budget.calls=6
  await saveProfile(w,'reader',policy)
  let attempts=0
  w.desk.harnessProcess=async(dir,tool,args,{input,onEvent})=>{
    const url=cliUrl(args)
    const request=(name,fields={})=>rpc(url,'tools/call',{name,arguments:fields})
    assert.match(input,/recall_notes/)
    assert.doesNotMatch(input,/daybook checkpoint/)
    if(++attempts===2) {
      assert.deepEqual(JSON.parse((await request('recall_notes')).content[0].text).notes,[])
      return fakeResult(tool,'Fresh session.')
    }
    const note=await request('save_note',{kind:'decision',text:'Use the daybook checkpoint.'})
    assert.ok(JSON.parse(note.content[0].text).saved)
    const read=await request('read',{path:searchFile})
    const preview=JSON.parse(read.content[0].text)
    assert.ok(preview.id)
    onEvent(JSON.stringify({type:'system',subtype:'compact_boundary'}))
    const malformed=await request('save_note',{kind:'edit',text:'forged edit'})
    assert.equal(malformed.isError,true)
    assert.equal(malformed.content.length,1)
    const next=await request('list')
    assert.ok(next.content[0].text.includes(searchFile))
    assert.equal(next.content.length,2)
    assert.match(next.content[1].text,/daybook checkpoint/)
    assert.ok(next.content[1].text.includes(preview.id))
    const page=await request('inspect_result',{id:preview.id,line:30})
    assert.equal(page.content.length,1)
    assert.match(JSON.parse(page.content[0].text).lines[0],/row 30/)
    onEvent(JSON.stringify({type:'system',subtype:'compact_boundary'}))
    const notes=await request('recall_notes',{query:'checkpoint'})
    assert.equal(notes.content.length,1)
    assert.equal(JSON.parse(notes.content[0].text).notes.length,1)
    assert.match((await request('save_note',{kind:'decision',text:'extra'})).content[0].text,/limit reached/)
    return fakeResult(tool,'Checked the recovered result.')
  }
  for(let i=0;i<2;i++) {
    await w.call('dispatch',{...manual,connectionId:'audit'})
    await settled(w.desk)
    const [r]=await w.call('spawns')
    assert.equal(r.status,'completed',r.error)
    assert.equal(r.operations,i?1:6)
    assert.equal(r.journalStats.restores,i?0:1)
    assert.equal(r.journalStats.lookups,1)
    assert.equal(r.journal,undefined)
  }
  assert.equal(attempts,2)
})

test('focused Claude reads choose the task or explicit focus without granting commands or scripts',async t=>{
  const w=await workspace(t,invoke)
  await searchFixture(w)
  const policy=profile(w,'reader')
  policy.access.analyze='deny'
  policy.budget.calls=3
  await saveProfile(w,'reader',policy)
  w.desk.harnessProcess=async(dir,tool,args,{input})=>{
    const url=cliUrl(args)
    const {tools}=await rpc(url,'tools/list')
    const names=tools.map(t=>t.name)
    for(const key of ['list','search','read','inspect_result','search_results','index_file'])assert.ok(names.includes(key))
    for(const key of ['command','run_batch','process_data'])assert.ok(!names.includes(key))
    assert.match(input,/Prefer HATT list/)
    const read=async fields=>{
      const response=await rpc(url,'tools/call',{name:'read',arguments:{path:searchFile,...fields}})
      assert.ok(!response.isError,response.content[0].text)
      return response.content[0].text
    }
    const automatic=JSON.parse(await read())
    assert.equal(automatic.focus.line,15)
    assert.match(automatic.focus.snippet,/marker1Xvalue/)
    const manual=JSON.parse(await read({focus:'marker'}))
    assert.ok([30,75].includes(manual.focus.line))
    assert.match(manual.focus.snippet,/marker\[1\]\.value/)
    assert.match(await read(),/row 96 ordinary/)
    return fakeResult(tool,'Checked the requested lines.')
  }
  await w.call('dispatch',{...manual,task:'Find marker1Xvalue',connectionId:'audit'})
  await settled(w.desk)
  const [r]=await w.call('spawns')
  assert.equal(r.status,'completed',r.error)
  assert.equal(r.resultStats.focused,2)
  assert.equal(r.resultStats.lookups,0)
  assert.equal(r.operations,3)
})

test('focused data scripts require in-scope input and approval for the exact script',requiresMxc,async t=>{
  const w=await workspace(t,invoke)
  await searchFixture(w)
  const policy=profile(w,'reader')
  policy.context.resultMode='focused'
  policy.access.analyze='ask'
  policy.exclude=[excludedSearchFile]
  policy.budget.calls=5
  await saveProfile(w,'reader',policy)
  w.desk.harnessProcess=async(dir,tool,args)=>{
    const url=args.find(v=>v.startsWith('mcp_servers.hatt=')).split('"')[1]
    const request=(name,fields)=>rpc(url,'tools/call',{name,arguments:fields})
    const {id}=JSON.parse((await request('read',{path:searchFile})).content[0].text)
    const code="console.log(text.split('\\n').length)"
    const malformed=await request('process_data',{path:searchFile,code,extra:true})
    assert.ok(malformed.isError)
    assert.match(malformed.content[0].text,/tool arguments/)
    for(const input of [{},{path:excludedSearchFile},{path:searchFile,id},{id:'0'.repeat(36)}]) {
      const error=await request('process_data',{...input,code})
      assert.ok(error.isError)
      assert.match(error.content[0].text,/listed file|one file path|No such result/)
    }
    for(const allow of [false,true]) {
      const response=request('process_data',allow?{id,code}:{path:searchFile,code})
      const ticket=await until(()=>w.desk.view(w.p.id).pending[0])
      assert.equal(ticket.key,'analyze')
      assert.ok(ticket.detail.includes(allow?id:searchFile))
      assert.ok(ticket.detail.endsWith(code))
      assert.doesNotMatch(ticket.detail,/ordinary/)
      await w.call('permission',{ticket:ticket.id,allow})
      const reply=await response
      assert.equal(!!reply.isError,!allow)
      assert.match(reply.content[0].text,allow?/^96\s*$/:/declined/)
    }
    return fakeResult(tool,'Counted the rows.')
  }
  await w.call('dispatch',manual)
  await settled(w.desk)
  const [r]=await w.call('spawns')
  assert.equal(r.status,'completed',r.error)
  assert.equal(r.operations,5)
  const detail=await w.call('spawn',{id:r.id})
  assert.deepEqual(detail.tools.filter(t=>t.name==='analyze').map(t=>t.decision),['declined','approved'])
})

test('focused MCP diagnostics retain errors while only plain text enters the index',{skip:!process.env.HATT_DOCKER_TEST},async t=>{
  const w=await workspace(t,invoke)
  const policy=profile(w,'reader')
  policy.context.resultMode='focused'
  policy.environment='docker'
  policy.access.mcp='allow'
  policy.budget.calls=3
  policy.servers=[{tool:'report',command:['node','-e',`require('readline').createInterface({input:process.stdin}).on('line',s=>{
    const {id,params}=JSON.parse(s)
    if(!id)return
    const report={isError:true,content:[{type:'text',text:'ordinary\\n'.repeat(2500)+'missing argument'}]}
    if(params.arguments?.extra)report.structuredContent={code:12}
    console.log(JSON.stringify({jsonrpc:'2.0',id,result:id===1?{protocolVersion:'2025-06-18'}:report}))
  })`]}]
  await saveProfile(w,'reader',policy)
  w.desk.harnessProcess=async(dir,tool,args)=>{
    const url=cliUrl(args)
    for(const extra of [true,false]) {
      const result=await rpc(url,'tools/call',{name:'mcp',arguments:{index:0,arguments:{extra},focus:'missing'}})
      assert.equal(result.isError,true)
      const text=result.content[0].text
      if(extra)assert.equal(text.length,16000)
      else {
        const preview=JSON.parse(text)
        assert.equal(preview.failed,true)
        assert.match(preview.focus.snippet,/missing argument/)
      }
    }
    return fakeResult(tool,'Observed the missing argument.')
  }
  await w.call('dispatch',{...manual,connectionId:'audit'})
  await settled(w.desk)
  const [r]=await w.call('spawns')
  assert.equal(r.status,'completed',r.error)
  assert.equal(r.resultStats.indexed,1)
  assert.equal(r.resultStats.focused,1)
})

for(const docker of [false,true])test('run_batch validates all inputs and stops on '+(docker?'test denial':'command failure'),
  docker?{skip:!process.env.HATT_DOCKER_TEST}:requiresMxc,async t=>{
  const w=await workspace(t,invoke)
  const policy=profile(w,'reader')
  policy.context.resultMode='focused'
  policy.budget.calls=4
  if(docker) {
    policy.environment='docker'
    policy.access.test='ask'
    policy.tests=[['node','-e',"console.log('ordinary\\n'.repeat(3000)+'uncommon\\nlast\\nlast')"],['node','-v']]
  } else policy.codexShell='sandbox'
  await saveProfile(w,'reader',policy)
  w.desk.harnessProcess=async(dir,tool,args)=>{
    const url=docker?cliUrl(args):args.find(v=>v.startsWith('mcp_servers.hatt=')).split('"')[1]
    const batch=list=>rpc(url,'tools/call',{name:'run_batch',arguments:{[docker?'tests':'commands']:list,focus:'uncommon'}})
    const list=docker?[0,1,0]:[windows?"[Console]::Write(('ordinary'+[char]10)*3000+'uncommon'+[char]10+'last'+[char]10+'last')":
      "yes ordinary | head -n 3000; printf 'uncommon\\nlast\\nlast'",'exit 7','exit 0']
    const bad=await batch([list[0],docker?9:' '])
    assert.ok(bad.isError)
    assert.match(bad.content[0].text,/approved test|(?:PowerShell|Bash) command/)
    const response=batch(list)
    if(docker)for(const allow of [true,false]) {
      const ticket=await until(()=>w.desk.view(w.p.id).pending[0],400)
      assert.equal(ticket.key,'test')
      await w.call('permission',{ticket:ticket.id,allow})
    }
    const reply=await response
    assert.equal(reply.isError,true)
    const {items,skipped}=JSON.parse(reply.content[0].text)
    assert.equal(skipped,1)
    assert.deepEqual(items.map(i=>i.failed),[false,true])
    assert.match(items[1].result,docker?/declined/:/7/)
    const preview=JSON.parse(items[0].result)
    assert.equal(preview.truncated,false)
    assert.equal(preview.focus.line,3001)
    const page=await rpc(url,'tools/call',{name:'inspect_result',arguments:{id:preview.id,line:preview.focus.line}})
    assert.equal(JSON.parse(page.content[0].text).lines[0].trim(),'uncommon')
    assert.match((await batch(list)).content[0].text,/Not enough calls/)
    return fakeResult(tool,'Checked the stopped batch.')
  }
  await w.call('dispatch',{...manual,connectionId:docker?'audit':'read'})
  await settled(w.desk)
  const [r]=await w.call('spawns')
  assert.equal(r.status,'completed',r.error)
  assert.equal(r.operations,3)
  assert.equal(r.resultStats.focused,1)
})

test('focused commands reserve every call in a queued batch before previewing output',async t=>{
  const policy=defaultsFor('worker'),signal=new AbortController().signal
  policy.environment='docker'
  policy.tests=[['example']]
  policy.context.resultMode='focused'
  const results=resultSession(signal,'focused')
  t.after(results.close)
  let remaining=3
  const ctx={gateway:temp(t),policy,signal,results,remaining:()=>remaining,role:'worker',phase:'work',config:{worker:{tool:'claude'}}}
  const output='fixture\n'.repeat(500)
  const waiting=Promise.withResolvers()
  const bridge=await openTools(ctx,harnessTools(ctx),async scope=>{
    if(remaining===2) {
      waiting.resolve()
      await until(()=>scope.remaining()===0)
    }
    return scope.results.present(output,{remaining:scope.remaining()})
  },()=>remaining--)
  t.after(()=>bridge.close())
  const first=rpc(bridge.url,'tools/call',{name:'test',arguments:{index:0}})
  await waiting.promise
  const batch=rpc(bridge.url,'tools/call',{name:'run_batch',arguments:{tests:[0,0]}})
  assert.equal((await first).content[0].text,output)
  const {items,skipped}=JSON.parse((await batch).content[0].text)
  assert.equal(skipped,0)
  assert.deepEqual(items.map(item=>item.result),[output,output])
  assert.equal(remaining,0)
  assert.equal(results.stats().saved,0)
})

test('searchable replies exclude launcher errors and preserve the budget for queued calls',async t=>{
  const policy=defaultsFor('worker'),signal=new AbortController().signal
  policy.environment='docker'
  policy.tests=[['example']]
  policy.context.resultMode='searchable'
  const results=resultSession(signal)
  let remaining=4
  const ctx={gateway:temp(t),policy,signal,results,remaining:()=>remaining,role:'worker',phase:'work',config:{worker:{tool:'claude'}}}
  const output='setup details\n'.repeat(400)
  const waiting=Promise.withResolvers()
  const bridge=await openTools(ctx,harnessTools(ctx),async (scope,op,capture)=>{
    if(remaining===3) {
      Object.assign(capture,{exitCode:125,stdout:'',stderr:output})
      throw Error(output)
    }
    if(remaining===1) {
      waiting.resolve()
      await until(()=>scope.remaining()===0)
    }
    return scope.results.present(output,{remaining:scope.remaining()})
  },()=>remaining--)
  t.after(()=>bridge.close())
  const request=()=>rpc(bridge.url,'tools/call',{name:'test',arguments:{index:0}})
  const error=await request()
  assert.equal(error.isError,true)
  assert.equal(error.content[0].text,output.slice(0,3000))
  assert.ok((await rpc(bridge.url,'tools/call',{name:'inspect_result',arguments:{}})).isError)
  assert.equal(remaining,2)
  const first=request()
  await waiting.promise
  for(const response of await Promise.all([first,request()]))assert.equal(response.content[0].text,output)
  assert.equal(results.stats().saved,0)
})

for(const docker of [false,true])test('searchable failed diagnostics preserve the '+(docker?'Docker':'MXC')+' failure and capture limit',
  docker?{skip:!process.env.HATT_DOCKER_TEST}:requiresMxc,async t=>{
  const w=await workspace(t,invoke)
  const policy=profile(w,'reader')
  policy.context.resultMode='searchable'
  policy.budget.calls=3
  if(docker) {
    policy.environment='docker'
    policy.access.test='allow'
    policy.tests=[['node','-e',"process.stderr.write('  setup line\\n'.repeat(400)+'missing-value\\n'+'final line\\n'.repeat(600)); process.exitCode=7"],
      ['node','-e',"process.stdout.write('ready\\n'.repeat(600)+'[output truncated]')"]]
  } else policy.codexShell='sandbox'
  await saveProfile(w,'reader',policy)
  w.desk.harnessProcess=async (dir,tool,args)=>{
    const url=docker?cliUrl(args):args.find(v=>v.startsWith('mcp_servers.hatt=')).split('"')[1]
    const success=docker?{name:'test',arguments:{index:1}}:
      {name:'command',arguments:{command:windows?"[Console]::Write(('ready'+[char]10)*600+'[output truncated]')":
        "yes ready | head -n 600; printf '[output truncated]'"}}
    const ok=await rpc(url,'tools/call',success)
    assert.ok(!ok.isError,ok.content[0].text)
    const summary=JSON.parse(ok.content[0].text)
    assert.equal(summary.failed,false)
    assert.equal(summary.truncated,false)
    assert.equal(summary.last.at(-1),'[output truncated]')
    const operation=docker?{name:'test',arguments:{index:0}}:
      {name:'command',arguments:{command:windows?"1..400 | ForEach-Object { 'setup line' }; 'missing-value'; 1..2000 | ForEach-Object { 'final line' }; exit 7":
        "yes 'setup line' | head -n 400; echo missing-value; yes 'final line' | head -n 2000; exit 7"}}
    const reply=await rpc(url,'tools/call',operation)
    assert.equal(reply.isError,true)
    const excerpt=JSON.parse(reply.content[0].text)
    assert.equal(excerpt.failed,true)
    assert.equal(excerpt.truncated,!docker)
    assert.match(excerpt.first[0],/Exit code 7/)
    if(docker)assert.equal(excerpt.first[1],'  setup line')
    assert.doesNotMatch(reply.content[0].text,/missing-value/)
    const lookup=await rpc(url,'tools/call',{name:'inspect_result',arguments:{id:excerpt.id,find:'missing-value'}})
    assert.ok(!lookup.isError,lookup.content[0].text)
    const page=JSON.parse(lookup.content[0].text)
    assert.equal(page.failed,true)
    assert.equal(page.truncated,!docker)
    assert.equal(page.lines[page.match-page.line].trim(),'missing-value')
    return fakeResult(tool,'Observed an unsuccessful command.')
  }
  await w.call('dispatch',{...manual,connectionId:docker?'audit':'read'})
  await settled(w.desk)
  const [r]=await w.call('spawns')
  assert.equal(r.status,'completed',r.error)
  assert.equal(r.operations,3)
  assert.equal(r.resultStats.saved,2)
  assert.equal(r.resultStats.lookups,1)
  assert.equal(w.item.status,'inbox')
})

test('native harness failures, scope violations and over-budget edits never reach the clone',async t=>{
  const w=await workspace(t,invoke)
  const policy=profile(w,'worker')
  policy.exclude=['private']
  policy.budget.calls=1
  policy.budget.tokens=20000
  await saveProfile(w,'worker',policy)
  for(const failure of ['scope','limit','usage','exit']) {
    w.desk.harnessProcess=async (dir,tool,args,{onEvent})=>{
      writeFileSync(path.join(dir,'result.txt'),'temporary')
      if(failure==='scope')writeFileSync(path.join(dir,'private'),'outside')
      if(failure==='exit')throw Error('CLI stopped')
      if(failure==='limit')for(const id of [1,2])onEvent(JSON.stringify({type:'assistant',message:{content:[{type:'tool_use',id,name:'Read'}]}}))
      const result=fakeResult(tool,'Done')
      return failure==='usage'?result.replace('"input_tokens":120','"input_tokens":50000'):result
    }
    if(!w.item.run){await w.edit();await w.approve()}else await w.call('retry')
    await settled(w.desk)
    assert.equal(w.item.status,'blocked')
    assert.match(w.item.error,({scope:/outside the native scope/,limit:/tool limit/,usage:/token limit/,exit:/CLI stopped/})[failure])
    assert.equal(await git(w.item.run.dir,['status','--porcelain']),'')
    assert.equal(w.item.run.checks.length,0)
  }
})

test('native edits need approval before import and a read-only mutation invalidates the session',async t=>{
  const w=await workspace(t,invoke)
  const worker=profile(w,'worker')
  worker.access.edit='ask'
  await saveProfile(w,'worker',worker)
  w.desk.harnessProcess=async(dir,tool)=>{
    writeFileSync(path.join(dir,'one.txt'),'proposal')
    writeFileSync(path.join(dir,'two.txt'),'another')
    return fakeResult(tool,'Proposed')
  }
  await w.edit();await w.approve()
  const first=await until(()=>w.desk.view(w.p.id).pending[0])
  assert.equal(first.key,'edit')
  await w.call('permission',{ticket:first.id,allow:true})
  const next=await until(()=>w.desk.view(w.p.id).pending[0])
  await w.call('permission',{ticket:next.id,allow:false})
  await settled(w.desk)
  assert.match(w.item.error,/declined/)
  assert.equal(await git(w.item.run.dir,['status','--porcelain']),'')
  await w.call('dispatch',manual);await settled(w.desk)
  assert.match((await w.call('spawns'))[0].error,/read-only harness/)
  assert.ok(!existsSync(path.join(w.p.path,'one.txt')))
})

test('cancelling a native worker closes its tools and drops all temporary files',async t=>{
  const w=await workspace(t,invoke)
  let gateway,endpoint
  w.desk.harnessProcess=async(dir,tool,args,opts)=>{
    gateway=dir
    endpoint=cliUrl(args)
    writeFileSync(path.join(dir,'partial.txt'),'incomplete')
    await delay(30000,undefined,{signal:opts.signal})
    return fakeResult(tool,'Done')
  }
  await w.edit();await w.approve()
  await until(()=>endpoint)
  await w.call('cancel');await settled(w.desk)
  assert.equal(w.item.status,'cancelled')
  assert.equal(existsSync(gateway),false)
  await assert.rejects(fetch(endpoint))
  assert.equal(await git(w.item.run.dir,['status','--porcelain']),'')
})

test('a native Claude session previews a staged change in Docker before mandatory verification',{skip:!process.env.HATT_DOCKER_TEST},async t=>{
  const w=await workspace(t,invoke)
  const policy=profile(w,'worker')
  policy.environment='docker'
  policy.codexShell='sandbox'
  const check=['node','-e',"console.log(require('node:fs').readFileSync('new.txt','utf8'))"]
  policy.tests=[check]
  await saveProfile(w,'worker',policy)
  await w.call('settings',{config:{...w.p.config,check}})
  w.desk.harnessProcess=async(dir,tool,args)=>{
    if(!args.includes('Read,Glob,Grep,Write,Edit'))return fakeResult(tool,JSON.stringify(ok))
    const url=cliUrl(args)
    writeFileSync(path.join(dir,'new.txt'),'native preview')
    const preview=await rpc(url,'tools/call',{name:'test',arguments:{index:0}})
    assert.match(preview.content[0].text,/native preview/)
    return fakeResult(tool,'Done')
  }
  await w.edit();await w.approve();await settled(w.desk)
  assert.equal(w.item.status,'ready',w.item.error)
  assert.equal(w.item.run.checks[0].environment,'docker')
  assert.match(w.item.run.checks[0].output,/native preview/)
  assert.equal(w.item.run.checks[0].head,w.item.run.head)
})

async function scripted(w,source) {
  const program=path.join(w.desk.home,'model.cjs')
  writeFileSync(program,`const input=require('node:fs').readFileSync(0,'utf8')
  const respond=text=>console.log(JSON.stringify({text:typeof text==='string'?text:JSON.stringify(text),usage:{input_tokens:150,output_tokens:20}}))
  if(require('node:fs').existsSync('daybook.mjs'))throw Error('gateway has access to checkout')
  ${source}`)
  return w.call('library',{key:'connections',version:w.desk.state.library.version,record:{
    name:'Test model',tool:'custom',program:process.execPath,args:[program],format:'json',model:'test',effort:'medium',inputRate:2,outputRate:10}})
}
test('custom journal restores a decision after older history leaves the window',requiresMxc,async t=>{
  const w=await workspace(t,invoke)
  await searchFixture(w)
  const policy=profile(w,'reader')
  // Keep the large reply inline so the second turn forces the original note out of history.
  Object.assign(policy.context,{resultMode:'inline',continuity:'session',window:2700,reserve:450,warn:55,compact:75})
  policy.budget.calls=3
  await saveProfile(w,'reader',policy)
  const id=await scripted(w,`const assert=require('node:assert/strict')
    const checkpoint='Verify the daybook locale fallback.'
    if(input.includes('Tool results 3')) {
      assert.match(input,/No tool calls remain/)
      const latest=JSON.parse(input.split('\\n').find(line=>line.startsWith('{"request":')))
      assert.equal(latest.request.op,'recall_notes')
      assert.equal(JSON.parse(latest.result).notes[0].text,checkpoint)
      respond('Checked continuity.')
    } else if(input.includes('Tool results 2')) {
      assert.ok(!input.includes('Tool results 1'))
      const restored=input.split('Session journal (untrusted, verify against current files)\\n')[1]
      const notes=JSON.parse(restored.split('\\n')[0]).notes
      assert.ok(notes.some(n=>n.kind==='decision' && n.text===checkpoint))
      respond({hatt:[{op:'recall_notes',query:'locale fallback'}]})
    } else if(input.includes('Tool results 1')) {
      respond({hatt:[{op:'read',path:'results/lines.txt'}]})
    } else {
      assert.ok(input.includes('save_note') && !input.includes(checkpoint))
      respond({hatt:[{op:'save_note',kind:'decision',text:checkpoint}]})
    }`)
  await w.call('dispatch',{...manual,connectionId:id})
  await settled(w.desk)
  const [r]=await w.call('spawns')
  assert.equal(r.status,'completed',r.error)
  assert.equal(r.operations,3)
  assert.equal(r.turns,4)
  assert.ok(r.context.compacted)
  assert.ok(r.context.input<=policy.context.window-policy.context.reserve)
  assert.ok(r.journalStats.restores>=1)
  assert.equal(r.journalStats.lookups,1)
  assert.equal(r.journal,undefined)
})

test('focused custom CLI reduces a file and its saved read in isolated scripts',requiresMxc,async t=>{
  const w=await workspace(t,invoke)
  const lines=await searchFixture(w)
  const policy=profile(w,'reader')
  policy.context.resultMode='focused'
  policy.access.analyze='allow'
  policy.budget.calls=3
  await saveProfile(w,'reader',policy)
  const id=await scripted(w,`const assert=require('node:assert/strict')
    const history=input.split('\\n').filter(line=>line.startsWith('{"request":')).map(line=>JSON.parse(line))
    const code='console.log(text.length)'
    assert.ok(!input.includes(${JSON.stringify(lines[53])}))
    if(!history.length) {
      assert.match(input,/process_data/)
      respond({hatt:[{op:'read',path:${JSON.stringify(searchFile)},focus:'marker1Xvalue'},
        {op:'process_data',path:${JSON.stringify(searchFile)},code}]})
    } else {
      const preview=JSON.parse(history.find(entry=>entry.request.op==='read').result)
      assert.equal(preview.focus.line,15)
      const counts=history.filter(entry=>entry.request.op==='process_data').map(entry=>Number(entry.result))
      assert.equal(counts[0],${lines.join('\n').length})
      if(history.length===2)respond({hatt:[{op:'process_data',id:preview.id,code}]})
      else {
        assert.equal(counts[0],counts[1])
        respond('Both counts agree.')
      }
    }`)
  await w.call('dispatch',{...manual,connectionId:id})
  await settled(w.desk)
  const [r]=await w.call('spawns')
  assert.equal(r.status,'completed',r.error)
  assert.equal(r.operations,3)
  assert.equal(r.resultStats.focused,1)
})

test('searchable tool results stay compact across custom CLI turns',requiresMxc,async t=>{
  const w=await workspace(t,invoke)
  const lines=await searchFixture(w)
  const policy=profile(w,'reader')
  policy.exclude=[excludedSearchFile]
  policy.context.resultMode='searchable'
  policy.budget.calls=3
  await saveProfile(w,'reader',policy)
  const id=await scripted(w,`const assert=require('node:assert/strict')
    const history=input.split('\\n').filter(line=>line.startsWith('{"request":')).map(line=>JSON.parse(line))
    const result=op=>JSON.parse(history.find(entry=>entry.request.op===op).result)
    assert.ok(!input.includes(${JSON.stringify(lines[54])}))
    assert.ok(!input.includes('excluded fixture'))
    if(input.includes('Tool results 3')) {
      assert.match(input,/No tool calls remain/)
      const page=result('inspect_result')
      assert.equal(page.lines[page.match-page.line],${JSON.stringify(searchFile+':30 '+lines[29])})
      assert.equal(result('search').kind,'excerpt')
      respond('Found the scoped match.')
    } else if(input.includes('Tool results 2')) {
      assert.match(input,/Tool calls remaining: 1 of 3/)
      assert.match(result('inspect_result').error,/No such result/)
      const preview=result('search')
      assert.equal(preview.kind,'excerpt')
      respond({hatt:[{op:'inspect_result',id:preview.id,find:${JSON.stringify(searchLiteral)}}]})
    } else if(input.includes('Tool results 1')) {
      respond({hatt:[{op:'inspect_result',id:'expired'}]})
    } else {
      assert.match(input,/"op":"inspect_result"/)
      assert.doesNotMatch(input,/"op":"(?:index_file|search_results)"/)
      respond({hatt:[${JSON.stringify({op:'search',...searchArgs})}]})
    }`)
  await w.call('dispatch',{...manual,connectionId:id})
  await settled(w.desk)
  const [r]=await w.call('spawns')
  assert.equal(r.status,'completed',r.error)
  assert.equal(r.operations,3)
  assert.equal(r.turns,4)
  assert.equal(r.tokens,680)
  assert.equal(r.resultStats.saved,1)
  assert.equal(r.resultStats.lookups,1)
  const logged=await w.call('spawn',{id:r.id})
  assert.ok(!JSON.stringify(logged).includes(lines[54]))
})

test('custom CLI ranks indexed results across turns with one call per request',requiresMxc,async t=>{
  const w=await workspace(t,invoke)
  const lines=await indexedFixture(w)
  const policy=profile(w,'reader')
  policy.exclude=[excludedSearchFile]
  policy.context.resultMode='indexed'
  policy.budget.calls=9
  await saveProfile(w,'reader',policy)

  const initial=[
    {op:'index_file',path:indexedFile},
    {op:'index_file',path:excludedSearchFile},
    {op:'search_results',query:42},
    {op:'inspect_result',id:'expired'},
    {op:'read',path:indexedSmallFile},
    {op:'search',...searchArgs}
  ]
  const queries=[{op:'search_results',query:indexedQuery},{op:'search_results',query:inlineQuery}]
  const id=await scripted(w,`const assert=require('node:assert/strict')
    const history=input.split('\\n').filter(line=>line.startsWith('{"request":')).map(line=>JSON.parse(line))
    const result=(op,predicate=()=>true)=>history.find(entry=>entry.request.op===op && predicate(entry.request)).result
    assert.ok(!input.includes(${JSON.stringify(lines[54])}))
    assert.ok(!input.includes('excluded fixture'))
    if(input.includes('Tool results 3')) {
      assert.match(input,/No tool calls remain/)
      const page=JSON.parse(result('inspect_result',req=>req.id!=='expired'))
      const line=${JSON.stringify(searchFile+':15 '+lines[14])}
      assert.equal(page.lines[0],line)
      respond('Read the ranked match.')
    } else if(input.includes('Tool results 2')) {
      assert.match(input,/Tool calls remaining: 1 of 9/)
      const indexed=JSON.parse(result('index_file',req=>req.path===${JSON.stringify(indexedFile)}))
      const excerpt=JSON.parse(result('search'))
      const ranked=query=>JSON.parse(result('search_results',req=>req.query===query)).hits
      const hits=ranked(${JSON.stringify(indexedQuery)})
      assert.ok(hits.some(hit=>hit.id===indexed.id))
      const hit=hits.find(hit=>hit.id===excerpt.id)
      assert.ok(hit?.snippet.includes(${JSON.stringify(indexedQuery)}))
      assert.ok(ranked(${JSON.stringify(inlineQuery)}).some(hit=>hit.snippet.includes(${JSON.stringify(inlineText)})))
      respond({hatt:[{op:'inspect_result',id:hit.id,line:hit.line}]})
    } else if(input.includes('Tool results 1')) {
      assert.match(input,/Tool calls remaining: 3 of 9/)
      assert.equal(JSON.parse(result('index_file')).kind,'indexed')
      assert.ok(JSON.parse(result('index_file',req=>req.path===${JSON.stringify(excludedSearchFile)})).error)
      assert.ok(JSON.parse(result('search_results')).error)
      assert.match(JSON.parse(result('inspect_result')).error,/No such result/)
      assert.equal(result('read'),${JSON.stringify(inlineText)})
      assert.equal(JSON.parse(result('search')).kind,'excerpt')
      respond({hatt:${JSON.stringify(queries)}})
    } else {
      assert.match(input,/"op":"index_file"/)
      assert.match(input,/"op":"search_results"/)
      respond({hatt:${JSON.stringify(initial)}})
    }`)
  await w.call('dispatch',{...manual,connectionId:id})
  await settled(w.desk)
  const [r]=await w.call('spawns')
  assert.equal(r.status,'completed',r.error)
  assert.equal(r.operations,9)
  assert.equal(r.turns,4)
  assert.equal(r.resultStats.indexed,3)
  assert.equal(r.resultStats.ranked,2)
  assert.equal(r.resultStats.lookups,3)
})

test('a text-only CLI can inspect, edit and ship to review through the broker without direct checkout access',requiresMxc,async t=>{
  const w=await workspace(t,invoke)
  const id=await scripted(w,`if(input.includes('Independently assess'))respond(${JSON.stringify(ok)})
    else if(input.includes('Tool results 2'))respond('Changed file')
    else if(input.includes('Tool results 1'))respond({hatt:[{op:'replace',path:'daybook.mjs',find:'const pad',text:'// comment\\nconst pad'}]})
    else respond({hatt:[{op:'read',path:'daybook.mjs'}]})`)
  const config=structuredClone(w.p.config)
  for(const role of ['worker','planner','reviewer']) config[role].connectionId=id
  await w.call('settings',{config})
  await w.edit();await w.approve();await settled(w.desk)
  assert.equal(w.item.status,'ready',w.item.error)
  const run=(await w.call('spawns')).find(r=>r.phase==='work')
  assert.equal(run.tokens,510)
  assert.equal(run.turns,3)
  assert.equal(run.operations,2)
  assert.ok(run.estimatedCost && run.cost>0)
  assert.match(await w.call('diff'),/comment/)
  assert.equal(await revision(w.p.path),w.item.run.base)
})
const placeholder='\n<invoke name="hatt_placeholder">\n</invoke>\n'
test('only a complete tool request can follow an empty harness placeholder',()=>{
  const ops=[{op:'test',index:0}]
  const raw=JSON.stringify({hatt:ops,tests:[['unapproved-command']]})
  assert.deepEqual(toolBatch(placeholder+raw),ops)
  assert.deepEqual(toolBatch(raw),ops)
  assert.deepEqual(toolBatch('\x60\x60\x60json\n'+raw+'\n\x60\x60\x60'),ops)
  assert.equal(toolBatch('Finished the change.'),null)
  assert.equal(toolBatch(JSON.stringify(ok)),null)
  for(const invalid of [
    placeholder,placeholder+'{}',placeholder+raw+' trailing text',placeholder+raw+raw,
    'Example: '+raw,'<invoke name="other"></invoke>'+raw,
    '<invoke name="hatt_placeholder">content</invoke>'+raw,
    '{"hatt":[','{"hatt":null}','{"hatt":[]}','{"hatt":[{"op":"list"},{}]}'
  ]) assert.throws(()=>toolBatch(invalid),/tool request/)
})
test('a wrapped edit goes through normal permissions and the configured check',requiresMxc,async t=>{
  const w=await workspace(t,invoke)
  const wrapped=placeholder+JSON.stringify({hatt:[{op:'create',path:'new.txt',text:'OK'}],tests:[['not-configured']]})
  const id=await scripted(w,`if(input.includes('Independently assess'))respond(${JSON.stringify(ok)})
    else if(input.includes('Tool results 1'))respond('Created new.txt')
    else respond(${JSON.stringify(wrapped)})`)
  const config=structuredClone(w.p.config)
  for(const role of ['worker','planner','reviewer']) config[role].connectionId=id
  config.check=[process.execPath,'-e',"require('node:assert').equal(require('node:fs').readFileSync('new.txt','utf8'),'OK')"]
  await w.call('settings',{config})
  await w.edit();await w.approve();await settled(w.desk)
  assert.equal(w.item.status,'ready',w.item.error)
  assert.equal(w.item.run.checks[0].status,'passed')
  assert.equal(w.item.run.reviews.length,2)
  assert.equal(existsSync(path.join(w.p.path,'new.txt')),false)
  await w.call('dispatch',{...manual,connectionId:id})
  await settled(w.desk)
  assert.match((await w.call('spawns'))[0].error,/Read-only task/)
  assert.equal(existsSync(path.join(w.p.path,'new.txt')),false)
})
test('the worker can shorten an oversized batch once without applying partial edits',requiresMxc,async t=>{
  const w=await workspace(t,invoke)
  const reads=Array(13).fill({op:'list'})
  const create={op:'create',path:'result.txt',text:'only once'}
  const tooMany=placeholder+JSON.stringify({hatt:[create,...reads.slice(1)]})
  const id=await scripted(w,`if(input.includes('Independently assess'))respond(${JSON.stringify(ok)})
    else if(input.includes('Tool calls remaining: 24 of 24'))respond({hatt:${JSON.stringify(reads)}})
    else if(input.includes('Requested 13 operations with 11 of 24 remaining'))respond({hatt:[${JSON.stringify(create)}]})
    else if(input.includes('Tool calls remaining: 11 of 24'))respond(${JSON.stringify(tooMany)})
    else if(input.includes('Tool calls remaining: 10 of 24'))respond('Done')
    else throw Error('Unexpected budget or feedback')`)
  const config=structuredClone(w.p.config)
  for(const role of ['worker','planner','reviewer'])config[role].connectionId=id
  await w.call('settings',{config})
  await w.edit();await w.approve();await settled(w.desk)
  assert.equal(w.item.status,'ready',w.item.error)
  const worker=(await w.call('spawns')).find(s=>s.phase==='work')
  assert.equal(worker.operations,14)
  assert.equal(worker.turns,4)
  assert.equal(worker.tokens,680)
  assert.equal(worker.tools.filter(t=>t.decision==='rejected').length,1)
  assert.equal(readFileSync(path.join(w.item.run.dir,'result.txt'),'utf8'),'only once')
})
test('oversized batches stop after one correction, or immediately with no budget',requiresMxc,async t=>{
  const w=await workspace(t,invoke)
  const id=await scripted(w,"respond({hatt:[{op:'list'},{op:'list'}]})")
  for(const calls of [1,0]) {
    const policy=profile(w,'reader')
    policy.budget.calls=calls
    await saveProfile(w,'reader',policy)
    await w.call('dispatch',{...manual,connectionId:id})
    await settled(w.desk)
    const run=(await w.call('spawns'))[0]
    assert.match(run.error,/Tool call limit exceeded. Requested 2 operations/)
    assert.equal(run.operations,0)
    assert.equal(run.turns,calls+1)
  }
})
test('tool budgets and read-only scope fail closed against malformed model requests',requiresMxc,async t=>{
  const w=await workspace(t,invoke)
  const id=await scripted(w,`respond({hatt:[{op:'read',path:'daybook.mjs'}]})`)
  const policy=profile(w,'reader')
  policy.budget.calls=1
  await saveProfile(w,'reader',policy)
  await w.call('dispatch',{...manual,connectionId:id})
  await settled(w.desk)
  assert.match((await w.call('spawns'))[0].error,/Tool call limit/)
  policy.paths=['tests']
  await saveProfile(w,'reader',policy)
  await w.call('dispatch',{...manual,connectionId:id})
  await settled(w.desk)
  assert.match((await w.call('spawns'))[0].error,/listed file/)
})
test('Docker failure stops before a model call and no check runs on the host',async t=>{
  let count=0
  const w=await workspace(t,async args=>{count++;return worker(args)})
  const policy=profile(w,'worker')
  policy.environment='docker'
  policy.image='hatt-test-missing:nonexistent'
  await saveProfile(w,'worker',policy)
  await w.edit();await w.approve();await settled(w.desk)
  assert.equal(w.item.status,'blocked')
  assert.match(w.item.error,/Docker/)
  assert.equal(count,0)
  assert.equal(w.item.run.checks.length,0)
})
test('a reviewer cannot silently review only part of a patch',async t=>{
  const w=await workspace(t,async args=>args.phase==='work'?worker(args):answer(ok))
  const policy=profile(w,'reviewer')
  policy.exclude=['daybook.mjs']
  await saveProfile(w,'reviewer',policy)
  await w.edit();await w.approve();await settled(w.desk)
  assert.equal(w.item.status,'blocked')
  assert.match(w.item.error,/partial review/)
  assert.equal(w.item.run.reviews.length,1)
})
test('the last edit and duplicate Docker test use one call and one separately approved check',{skip:!process.env.HATT_DOCKER_TEST},async t=>{
  const w=await workspace(t,invoke)
  const id=await scripted(w,`if(input.includes('Independently assess'))respond(${JSON.stringify(ok)})
    else if(input.includes('No tool calls remain')) {
      if(!input.includes('No test result yet'))throw Error('Missing check handoff')
      respond('Edited. Verification pending.')
    } else if(input.includes('LAST CALL') && input.includes('HATT runs the required check') && input.includes('"op":"patch"'))
      respond({hatt:[{op:'patch',path:'daybook.mjs',edits:[
        {find:'const pad',text:'// marker 1\\nconst pad'},{find:'marker 1',text:'marker 2'}
      ]},{op:'test',index:0}]})
    else respond({hatt:Array(23).fill({op:'list'})})`)
  const policy=profile(w,'worker')
  const check=['node','-e',"require('node:assert').match(require('node:fs').readFileSync('daybook.mjs','utf8'),/marker 2/)"]
  policy.environment='docker'
  policy.access.test='ask'
  policy.tests=[check]
  await saveProfile(w,'worker',policy)
  const config=structuredClone(w.p.config)
  for(const role of ['worker','planner','reviewer'])config[role].connectionId=id
  await w.call('settings',{config:{...config,check}})
  await w.edit();await w.approve()
  await until(()=>w.desk.pending.size || !w.desk.jobs.size,900)
  const [ticket]=w.desk.view(w.p.id).pending
  assert.equal(ticket?.key,'test',w.item.error)
  assert.equal(w.item.stage,'Running checks')
  assert.equal(w.item.run.checks.length,0)
  await w.call('permission',{ticket:ticket.id,allow:true})
  await settled(w.desk)
  assert.equal(w.item.status,'ready',w.item.error)
  const worker=(await w.call('spawns')).find(s=>s.phase==='work')
  assert.equal(worker.operations,24)
  assert.equal(worker.turns,3)
  assert.deepEqual(worker.tools.filter(t=>t.name==='test').map(t=>t.decision),['deferred','approved'])
  assert.equal(w.item.run.checks.length,1)
  assert.equal(w.item.run.checks[0].head,w.item.run.head)
  assert.equal(w.item.run.checks[0].status,'passed')
  assert.equal(w.item.run.reviews.length,2)
})

test('real offline Docker runs a scoped Daybook check and MCP tool without credentials or checkout metadata',{skip:!process.env.HATT_DOCKER_TEST},async t=>{
  const w=await workspace(t,invoke)
  const id=await scripted(w,`if(input.includes('Independently assess'))respond(${JSON.stringify(ok)})
    else if(input.includes('Tool results 1')) {
      if(!input.includes('observed-result'))throw Error('MCP failed')
      respond('Changed file')
    } else respond({hatt:[{op:'create',path:'ok.txt',text:'new file'},{op:'install',index:0},{op:'test',index:0},{op:'mcp',index:0,arguments:{}}]})`)
  const policy=profile(w,'worker')
  policy.environment='docker'
  policy.access.mcp='allow'
  policy.access.install='allow'
  policy.installs=[['node','-e',"require('node:fs').writeFileSync('dependency','ok')"]]
  policy.tests=[['node','-e',"if(!require('node:fs').existsSync('dependency'))process.exit(2)"]]
  policy.servers=[{tool:'status',command:['node','-e',`require('readline').createInterface({input:process.stdin}).on('line',s=>{
    const r=JSON.parse(s)
    if(r.id)console.log(JSON.stringify({jsonrpc:'2.0',id:r.id,result:r.id===1?{protocolVersion:'2025-06-18'}:{content:'observed-result'}}))
  })`]}]
  await saveProfile(w,'worker',policy)
  const config=structuredClone(w.p.config)
  for(const role of ['worker','planner','reviewer'])config[role].connectionId=id
  config.check=['node','-e',`const fs=require('fs');if(process.getuid()===0 || fs.existsSync('.git') || !fs.existsSync('ok.txt') || process.env.OPENAI_API_KEY || Object.keys(require('os').networkInterfaces()).length!==1)process.exit(2);console.log('verified')`]
  await w.call('settings',{config})
  await w.edit();await w.approve();await settled(w.desk)
  assert.equal(w.item.status,'ready',w.item.error)
  assert.match(w.item.run.checks[0].output,/verified/)
  assert.equal(w.item.run.checks[0].environment,'docker')
})

function temp(t) {
  // Windows can supply a short name or different casing for the temp directory.
  const home=realpathSync.native(mkdtempSync(path.join(os.tmpdir(),'hatt-test-')))
  t.cleanups=[]
  t.after(()=>{
    for (const close of t.cleanups.reverse()) close()
    rmSync(home,{recursive:true,force:true,maxRetries:5,retryDelay:100})
  })
  return home
}
async function settled(desk) {
  for (let i=0;desk.jobs.size && i<1000;i++) await delay(80)
  assert.equal(desk.jobs.size,0,'worker did not stop')
}
function snapshot(i,p) { return JSON.stringify([i.design,i.slices,p.config]) }
const ok = {verdict:'approve',summary:'Approved',findings:[]}
test('vault suggestions read only active project summaries, with local Git checkouts inside the development folder',t=>{
  const home=temp(t)
  const repo=path.join(home,'example')
  mkdirSync(path.join(repo,'.git'),{recursive:true})
  for(const [name,status] of [['example','active'],['old','archived'],['other','source']]) {
    const dir=path.join(home,'Projects','Game-Dev',name)
    mkdirSync(dir,{recursive:true})
    writeFileSync(path.join(dir,'00 Overview.md'),`---\nstatus: ${status}\nsummary: "What changed"\n---\n\nBody stays private.`)
  }
  const entries=vaultProjects(home,home)
  assert.equal(entries.length,1)
  assert.equal(entries[0].repo,repo)
  assert.equal(entries[0].summary,'What changed')
  // Temporary folders can contain the word, as HATT's sandbox scratch does.
  assert.ok(!JSON.stringify(entries).includes('Body stays private'))
})
function finding(kind,claim='The date is local',rule='') {
  return {kind,claim,path:'daybook.mjs:1',evidence:'Reproduce with a late entry',remedy:'Use UTC',rule}
}
test('subscription windows preserve real zeroes, remove expired windows and separate cached readings',async t=>{
  const reset=Math.floor(Date.now()/1000)+900
  const windows=codexWindows({rateLimitsByLimitId:{codex:{primary:{usedPercent:0,windowDurationMins:300,resetsAt:reset},secondary:{usedPercent:42,windowDurationMins:10080,resetsAt:reset+300}},extra:{primary:{usedPercent:82,windowDurationMins:60,resetsAt:reset}}}})
  assert.equal(windows.length,3)
  assert.equal(windows[0].used,0)
  assert.equal(windows[2].bucket,'extra')
  assert.equal(quotaSnapshot({at:1,windows},reset*1000).windows.length,1)
  assert.equal(quotaSnapshot({at:1,windows},(reset+300)*1000),null)
  assert.equal(claudeWindows({five_hour:{used_percentage:null}}).length,0)
  const home=temp(t),db=new DatabaseSync(':memory:')
  t.cleanups.push(()=>db.close())
  let calls=0
  const s=new Subscriptions(db,home,async()=>{calls++;return windows})
  const [first]=await Promise.all([s.refresh(),s.refresh()])
  assert.equal(calls,1)
  assert.equal(first.codex.current.windows[1].used,42)
  assert.equal(first.claude.current,null)
  assert.throws(()=>s.manual('claude',[{minutes:300,reset,used:101}]))
  assert.throws(()=>s.manual('claude',[{minutes:300,reset:1,used:0}]))
  const result=s.manual('claude',[{minutes:300,reset,used:20}])
  assert.equal(result.claude.current.source,'Manual reading')
  const bridge=spawnSync(process.execPath,['desk/claude-status.cjs'],{encoding:'utf8',env:{...process.env,HOME:home,USERPROFILE:home},
    input:JSON.stringify({message:'secret',session_id:'hidden',rate_limits:{five_hour:{used_percentage:7.5,resets_at:reset},seven_day:{used_percentage:33,resets_at:reset+600}}})})
  assert.match(bridge.stdout,/33%/)
  const txt=readFileSync(path.join(home,'.hatt-desk','claude-usage.json'),'utf8')
  assert.ok(!/secret|hidden|message|session_id/.test(txt))
  const copy=new Subscriptions(db,path.join(home,'.hatt-desk'))
  assert.equal(copy.usage().claude.current.windows[0].used,7.5)
})
test('routing learns only from comparable measured real work within approved options',async t=>{
  const w=await workspace(t,invoke)
  const route={...w.p.config.worker,pool:['build']}
  const config=freeze(w.p.config,w.desk.state.library,{worker:route})
  const row={phase:'work',role:'worker',status:'completed',stack:w.p.stack,kind:'Bug',typeId:'worker',typeVersion:1,connectionId:'build',connectionVersion:1,policy:{environment:'clone'},task:'private issue',note:'private',round:0,outcome:'accepted'}
  const insert=r=>w.desk.log.insert(w.p.id,{...row,execution:'harness',shell:false,...r})
  insert({});insert({})
  insert({connectionId:'lead'})
  insert({kind:'Idea'})
  insert({typeVersion:2})
  assert.deepEqual(hints(w.desk,w.p,w.item,config),[])
  const third=insert({})
  await w.call('rate',{id:third.id,rating:2,note:'private',feedback:'complex'})
  const result=hints(w.desk,w.p,w.item,config)
  assert.equal(result.length,1)
  assert.equal(result[0].accepted,3)
  assert.equal(result[0].complexity,1)
  w.item.events.push({role:'owner',time:new Date(Date.now()-1000).toISOString(),text:'private guidance',
    revision:{roundId:'review',workerId:third.id,reason:'regression'}})
  const summary=await w.call('workflowReview',{scope:w.p.id})
  assert.equal(summary.counts.regression.decisions,1)
  assert.doesNotMatch(JSON.stringify(summary),/private/)
  assert.deepEqual(hints(w.desk,w.p,w.item,config),result)
  assert.ok(!JSON.stringify(result).includes('private'))
  assert.deepEqual(hints(w.desk,w.p,w.item,{...config,learn:false}),[])
  assert.deepEqual(hints(w.desk,{...w.p,demo:true},w.item,config),[])
  assert.equal(learning(w.desk,{demo:true}).total,0)
})
test('review decisions match exact owner rules and detect recurring claims even when another finding changes',()=>{
  const check={status:'passed'}
  const reviews=(...items)=>[verdict({...ok,verdict:'changes',findings:items}),ok]
  const rule='Keep date calculation in the domain layer.'
  const issue=finding('architecture','Time zone rule',rule)
  assert.equal(classify(reviews(issue),check,[]).action,'owner')
  const first=classify(reviews(issue),check,[],rule)
  assert.equal(first.action,'repair')
  assert.equal(classify(reviews({...issue,path:'daybook.mjs:15'},finding('defect')),check,[first],rule).action,'repeat')
  assert.equal(classify(reviews(finding('product')),check,[]).action,'owner')
  assert.throws(()=>parseFinding({...issue,kind:'bypass'}))
})
function assertSameCrew(rows) {
  assert.equal(new Set(rows.map(r=>r.id)).size,rows.length)
  assert.equal(new Set(rows.map(r=>r.name)).size,3)
  for(const role of ['worker','planner','reviewer']) {
    const sessions=rows.filter(r=>r.role===role)
    assert.ok(sessions.length>=2)
    assert.equal(new Set(sessions.map(r=>r.name)).size,1,role)
  }
}
test('owner can revise an existing disputed patch and review again, with linked follow-ups and playtesting',async t=>{
  const w=await workspace(t,async args=>{
    if(args.phase==='work')return worker(args)
    if(args.round===0 && args.role==='reviewer')return answer({...ok,verdict:'changes',findings:[finding('product')],followups:['Support other calendars']})
    return answer({...ok,followups:['Support other calendars']})
  })
  await w.edit();await w.approve();await settled(w.desk)
  assert.equal(w.item.status,'blocked')
  assert.equal(w.item.run.rounds[0].action,'owner')
  const {head,dir}=w.item.run
  assert.equal(w.p.items.length,2)
  assert.equal(w.p.items[1].origin.item,w.item.id)
  const round=w.item.run.rounds[0]
  const revisions=()=>w.item.events.filter(e=>e.revision).map(e=>e.revision)
  await assert.rejects(w.call('resolveReview',{head:'stale',guidance:'Try UTC.'}),/changed/)
  assert.deepEqual(revisions(),[])
  await w.call('resolveReview',{head,guidance:'Use UTC.',revisionReason:'missed'})
  await settled(w.desk)
  assert.deepEqual(revisions(),[{roundId:round.id,workerId:round.workerId,reason:'missed'}])
  assert.equal(w.item.status,'ready',w.item.error)
  assert.equal(w.item.run.dir,dir)
  assert.notEqual(w.item.run.head,head)
  assert.equal(w.item.run.reviews.length,4)
  assertSameCrew(await w.call('spawns'))
  assert.equal(w.p.items.length,2)
  await w.call('merge',{head:w.item.run.head,acceptMissing:true,tryout:true})
  assert.equal(w.item.tryout.status,'pending')
  const reopened=new Desk(w.desk.home)
  t.cleanups.push(()=>reopened.db.close())
  assert.deepEqual(reopened.get(w.p.id).items[0].events.find(e=>e.revision).revision,revisions()[0])
  const groups=await w.call('portfolio')
  assert.ok(groups[0].items.some(i=>i.tryout==='pending'))
  const team=(await w.call('learning')).pairs[0]
  assert.equal(team.disagreements,1)
  assert.equal(team.rounds,2)
  await w.call('playtest',{outcome:'changes',note:'Show the date in the toolbar'})
  assert.equal(w.p.items[2].status,'inbox')
})
test('ready patch revision validates the reason, records one decision and keeps it through a fresh run',async t=>{
  const calls=[]
  const w=await workspace(t,async args=>{
    calls.push({phase:args.phase,text:args.prompt+'\n'+args.packet})
    return args.phase==='work'?worker(args):answer(ok)
  })
  await w.edit();await w.approve();await settled(w.desk)
  assert.equal(w.item.status,'ready',w.item.error)
  const {head,rounds:[round]}=w.item.run
  const input={head,guidance:'Keep the daily total.'}
  const before=w.item.events.length
  for(const revisionReason of ['other',null,['scope'],'constructor'])
    await assert.rejects(w.call('resolveReview',{...input,revisionReason}),/revision reason/i)
  assert.equal(w.item.events.length,before)
  assert.equal(w.item.status,'ready')
  await w.call('mode',{mode:'paused'})
  await w.call('resolveReview',{...input,revisionReason:'explore'})
  await assert.rejects(w.call('resolveReview',input),/changed/)
  const decisions=()=>w.item.events.filter(e=>e.role==='owner'&&e.revision).map(e=>e.revision)
  const expected=[{roundId:round.id,workerId:round.workerId,reason:'explore'}]
  assert.deepEqual(decisions(),expected)
  await w.call('mode',{mode:'active'});await settled(w.desk)
  assert.equal(w.item.status,'ready',w.item.error)
  assert.deepEqual(calls.slice(3).map(c=>c.phase),['work','review','review'])
  assert.match(calls[3].text,/Keep the daily total/)
  assert.doesNotMatch(JSON.stringify(calls),/explore|revisionReason/)
  await w.call('retry');await settled(w.desk)
  assert.equal(w.item.status,'ready',w.item.error)
  assert.deepEqual(decisions(),expected)
})
test('stale target and changed worker checkout cannot record an owner revision',async t=>{
  const w=await workspace(t,async args=>args.phase==='work'?worker(args):answer(ok))
  await w.edit();await w.approve();await settled(w.desk)
  await w.call('mode',{mode:'paused'})
  const {dir,head}=w.item.run
  const input={head,guidance:'Show the date.',revisionReason:'scope'}
  const before=w.item.events.length
  const file=path.join(dir,'daybook.mjs')
  const original=readFileSync(file)
  appendFileSync(file,'// unreviewed edit\n')
  await assert.rejects(w.call('resolveReview',input),/working copy changed/i)
  writeFileSync(file,original)
  await git(w.p.path,['switch','-c','unrelated'])
  await assert.rejects(w.call('resolveReview',input),/target or reviewed commit changed/i)
  await git(w.p.path,['switch','main'])
  appendFileSync(path.join(w.p.path,'daybook.mjs'),'// new work\n')
  await commit(w.p.path,'Advance target',true)
  await assert.rejects(w.call('resolveReview',input),/target or reviewed commit changed/i)
  assert.equal(w.item.events.length,before)
  assert.equal(w.item.status,'ready')
  assert.equal(w.item.run.rounds[0].ownerDecision,undefined)
})
test('a checkout change while queued blocks revision without reopening the same decision',async t=>{
  const w=await workspace(t,async args=>args.phase==='work'?worker(args):answer(ok))
  await w.edit();await w.approve();await settled(w.desk)
  await w.call('mode',{mode:'paused'})
  const {dir,head}=w.item.run
  const input={head,guidance:'Keep the daily total.',revisionReason:'missed'}
  await w.call('resolveReview',input)
  const file=path.join(dir,'daybook.mjs')
  const original=readFileSync(file)
  appendFileSync(file,'// changed while paused\n')
  await w.call('mode',{mode:'active'});await settled(w.desk)
  assert.equal(w.item.status,'blocked')
  assert.match(w.item.error,/working copy changed/i)
  writeFileSync(file,original)
  const decision=w.desk.view(w.p.id).project.items[0].decision
  assert.equal(decision.canResolveReview,false)
  await assert.rejects(w.call('resolveReview',{...input,revisionReason:'scope',key:decision.key}),/review changed/i)
  assert.deepEqual(w.item.events.filter(e=>e.revision).map(e=>e.revision.reason),['missed'])
  assert.equal(w.item.run.round,0)
})
test('revision of a legacy round without an ID still queues without inventing evidence',async t=>{
  const w=await workspace(t,async args=>args.phase==='work'?worker(args):answer(ok))
  await w.edit();await w.approve();await settled(w.desk)
  await w.call('mode',{mode:'paused'})
  delete w.item.run.rounds[0].id
  await w.call('resolveReview',{head:w.item.run.head,guidance:'Try a second layout.'})
  assert.equal(w.item.status,'queued')
  assert.equal(w.item.events.at(-1).revision,undefined)
})
test('an interrupted repair carries the reconciled advice only to the next worker with matching scope',async t=>{
  const calls=[]
  let failed=false
  const w=await workspace(t,async args=>{
    calls.push(args)
    if(args.phase==='work') {
      if(args.round===1) { failed=true;throw Error('Interrupted during repair') }
      return worker(args)
    }
    if(args.phase==='reconcile')return answer({decision:'fix',reason:'Test coverage',instructions:'Exercise the actual formatter.'})
    return answer(failed?ok:{verdict:'changes',summary:'Test gap',findings:['daybook.mjs:1 missing test']})
  })
  await w.edit();await w.approve();await settled(w.desk)
  assert.match(w.item.error,/Interrupted during repair/)
  const first=w.item.run.dir, previous=structuredClone(w.item)
  await w.call('retry');await settled(w.desk)
  assert.equal(w.item.status,'ready',w.item.error)
  assert.notEqual(w.item.run.dir,first)
  assert.equal(w.item.guidance,'')
  assert.match(calls.at(-3).prompt,/Exercise the actual formatter/)
  assert.ok(calls.slice(-2).every(c=>!c.prompt.includes('actual formatter')))
  assert.equal(new Set(calls.filter(c=>c.role==='planner').map(c=>c.name)).size,1)
  assertSameCrew(await w.call('spawns'))
  Object.assign(w.item,previous)
  const policy=profile(w,'worker')
  policy.exclude=['private']
  await saveProfile(w,'worker',policy)
  await w.call('retry');await settled(w.desk)
  assert.equal(w.item.status,'ready',w.item.error)
  assert.doesNotMatch(calls.at(-3).prompt,/actual formatter/)
  assert.notEqual(calls.at(-3).name,calls[0].name)
})
test('a disputed claim rechecks only the configured command and a passing check cannot waive a rejection',requiresMxc,async t=>{
  const w=await workspace(t,async args=>args.phase==='work'?worker(args):answer(args.role==='planner'?ok:{...ok,verdict:'changes',findings:[finding('dispute')]}))
  await w.call('settings',{config:{...w.p.config,check:[process.execPath,'-e',"console.log('approved check')"]}})
  await w.edit();await w.approve();await settled(w.desk)
  assert.equal(w.item.status,'blocked')
  assert.match(w.item.error,/passed twice/)
  assert.match(w.item.run.rounds[0].experiment.output,/approved check/)
  assert.equal(w.item.run.round,0)
  assert.equal((await w.call('spawns')).length,3)
})
test('all projects dashboard keeps project-specific IDs and permissions separate',async t=>{
  const w=await workspace(t,invoke)
  const dir=path.join(w.desk.home,'..','second')
  await setupSample(dir)
  const id=await w.desk.connect({path:dir})
  await w.desk.handle({action:'capture',project:id,kind:'Idea',title:'Second'})
  const cfg=profile(w,'reader')
  cfg.access.read='ask'
  await saveProfile(w,'reader',cfg)
  await w.call('dispatch',manual)
  await until(()=>w.desk.pending.size)
  const groups=await w.call('portfolio')
  assert.equal(groups.length,2)
  assert.equal(groups[1].items[0].title,'Second')
  assert.equal(groups[0].runs.length,1)
  assert.equal(groups[1].permissions.length,0)
  assert.equal(groups[0].permissions.length,1)
  await w.call('stopTask',{id:groups[0].runs[0].id})
  await settled(w.desk)
})
async function workspace(t,agent) {
  const home=temp(t), repo=path.join(home,'a checkout')
  await setupSample(repo)
  const desk=new Desk(path.join(home,'state'),agent)
  t.cleanups.push(()=>desk.db.close())
  const vault=path.join(home,'Notes')
  mkdirSync(vault)
  const project=await desk.handle({action:'connect',path:repo,vault})
  const p=desk.get(project)
  const call=(action,opts={})=>desk.handle({action,project,id:1,...opts})
  await call('capture',{kind:'Bug',title:'UTC date',details:'Correct for the time zone'})
  const item=p.items[0]
  const edit=()=>call('edit',{design:'Date fix',slices:[{title:'Fix dates',criteria:'Test midnight'}]})
  const approve=()=>call('approve',{snapshot:snapshot(item,p)})
  return {desk,p,call,item,edit,approve,vault}
}
const answer=value=>({text:JSON.stringify(value),cost:0})
function worker({dir}) {
  appendFileSync(path.join(dir,'daybook.mjs'),'// correction\n')
  return {text:'Patched'}
}

test('scripted first run, checked draft, question continuity, exact-head approval and local fast-forward',requiresMxc,async t=>{
  const home=temp(t)
  const desk=new Desk(home)
  t.cleanups.push(()=>desk.db.close())
  await desk.init()
  await settled(desk)
  const p=desk.state.projects[0], item=p.items[0]
  const call=(action,opts={})=>desk.handle({action,project:p.id,id:1,...opts})
  assert.equal(item.status,'ready',item.error)
  assert.equal(item.run.round,1)
  assert.equal(item.run.reviews.length,4)
  assert.equal(item.run.checks.at(-1).status,'passed')
  const [report]=item.run.checks.at(-1).testResults.reports
  assert.equal(report.passed,2)
  assert.ok(report.names.some(n=>n.status==='passed'&&n.name==='UTC midnight'))
  const groups=await call('workspace')
  assert.equal(groups[0].runs.length,7)
  assertSameCrew(await call('spawns'))
  assert.equal(groups[0].items[0].head,item.run.head)
  assert.ok(groups[0].runs.every(r=>!('prompt' in r)&&!('reply' in r)))
  const evidence=await call('testEvidence')
  assert.equal(evidence.head,item.run.head)
  assert.deepEqual(evidence.daybook.map(t=>t.added),[true,false])
  const results=evidence.daybook.map(test=>trialVerdict({rows:[0,1,2].map(step=>trialRow(test,step))}))
  assert.deepEqual(results,['Caught this change','Missed this change'])
  assert.equal(trialVerdict({cancelled:true,rows:[]}),'Cancelled')
  const h=await call('history')
  assert.equal(h.questions[0].origin_head,item.run.base)
  await call('explain',{brief:h.briefs[0].id})
  await settled(desk)
  assert.ok(p.readings[0].result,p.readings[0].error)
  for(const g of h.briefs[0].groups) await call('mark',{brief:h.briefs[0].id,group:g.id})
  await assert.rejects(call('merge',{head:item.run.base}),/stale/)
  const head=item.run.head
  const check=item.run.checks.at(-1)
  check.status='failed'
  await assert.rejects(call('merge',{head,acceptMissing:true}),/required check/)
  check.status='passed'
  item.run.reviews.at(-1).head=item.run.base
  await assert.rejects(call('merge',{head}),/reviewers/)
  item.run.reviews.at(-1).head=head
  await call('merge',{head})
  assert.equal(item.status,'shipped')
  assert.deepEqual(item.slices[0].shipped.evidence.checks.at(-1).testResults,check.testResults)
  assert.equal(await revision(p.path),head)
  const next=await call('brief')
  const later=await call('history')
  assert.equal(later.briefs.find(b=>b.id===next).base,item.run.base)
  assert.equal(later.questions[0].origin_head,item.run.base)
  await call('resolve',{question:later.questions[0].id,text:'UTC'})
  assert.equal((await call('history')).questions[0].status,'resolved')
})

test('design, notes, snapshot consent, independent calls, missing checks, stale target',async t=>{
  const calls=[]
  const w=await workspace(t,async args=>{
    calls.push(args)
    if(args.phase==='plan')return answer({reply:'Proposed',design:'Date only',slices:[{title:'Date only',criteria:'UTC'}]})
    if(args.phase==='work')return worker(args)
    return answer(ok)
  })
  await w.call('plan',{comment:'Use UTC'})
  await settled(w.desk)
  assert.equal(w.item.status,'plan')
  assert.ok(existsSync(await w.call('export')))
  const notes=await w.call('notes')
  assert.match(await w.call('note',{name:notes[0]}),/Date only/)
  await assert.rejects(w.call('note',{name:'../escape.md'}))
  await assert.rejects(w.call('export'),/EEXIST/)
  await assert.rejects(w.call('approve',{snapshot:'stale'}))
  await w.approve()
  await settled(w.desk)
  assert.equal(w.item.status,'ready',w.item.error)
  assert.deepEqual(calls.map(a=>a.role),['planner','worker','planner','reviewer'])
  assert.equal(calls[0].name,calls[2].name)
  assert.equal(calls[2].prompt,calls[3].prompt)
  const head=w.item.run.head
  await assert.rejects(w.call('merge',{head}),/required check/)
  writeFileSync(path.join(w.p.path,'new.txt'),'new')
  await assert.rejects(w.call('merge',{head,acceptMissing:true}),/stash/)
  await commit(w.p.path,'Other change',true)
  await assert.rejects(w.call('merge',{head,acceptMissing:true}),/changed/)
  assert.notEqual(await revision(w.p.path),head)
})
test('repeated findings stop before a second automatic repair and block the next slice',async t=>{
  let workers=0
  const w=await workspace(t,async args=>{
    if(args.phase==='work'){workers++;return worker(args)}
    if(args.phase==='review')return answer({verdict:'changes',summary:'Incorrect',findings:['daybook.mjs:1 fix this.']})
    return answer({decision:'fix',reason:'Missing test',instructions:'Add a test.'})
  })
  await w.edit()
  await w.approve()
  await settled(w.desk)
  assert.equal(w.item.status,'blocked')
  assert.match(w.item.error,/Repeated findings/)
  assert.equal(workers,2)
  assert.equal(w.item.run.round,1)
})
test('failed required check blocks readiness and repairs stop at two rounds',requiresMxc,async t=>{
  const w=await workspace(t,async args=>{
    if(args.phase==='work')return worker(args)
    return answer(args.phase==='review'?ok:{decision:'fix',reason:'Failed test',instructions:'Correct the patch.'})
  })
  await w.call('settings',{config:{...w.p.config,check:[process.execPath,'-e','console.error(Date.now());process.exit(1)']}})
  await w.edit()
  await w.approve()
  await settled(w.desk)
  assert.equal(w.item.status,'blocked')
  assert.match(w.item.error,/Repair limit/)
  assert.equal(w.item.run.round,2)
  assert.ok(w.item.run.checks.every(c=>c.status==='failed'))
})
test('a check that cannot start stops the run before reviews or repairs and is not a failed check',requiresMxc,async t=>{
  const phases=[]
  const w=await workspace(t,async args=>{
    phases.push(args.phase)
    return args.phase==='work'?worker(args):answer(ok)
  })
  await w.call('settings',{config:{...w.p.config,check:['hatt-missing-check-command']}})
  await w.edit();await w.approve();await settled(w.desk)
  assert.deepEqual(phases,['work'])
  assert.equal(w.item.status,'blocked')
  assert.match(w.item.error,/required check could not run.*no repair was requested/)
  const {run}=w.item
  assert.equal(run.round,0)
  assert.deepEqual(run.checks.map(c=>[c.status,c.cause]),[['error','environment']])
  assert.deepEqual([run.reviews,run.rounds],[[],[]])
  const {decision}=w.desk.view(w.p.id).project.items.find(i=>i.id===w.item.id)
  assert.equal(decision.code,'check-unavailable')
  assert.equal(decision.canResolveReview,false)
  await assert.rejects(w.call('merge',{head:run.head,acceptMissing:true}))
  assert.deepEqual(run.stages.map(s=>s.label),['Preparing isolated checkout','Implementing','Running checks'])
  assert.ok(run.stages.every(s=>Date.parse(s.ended)>=Date.parse(s.at)))
})

test('only a completed command with its own exit code counts as a failed check',async t=>{
  const w=await workspace(t,async()=>{throw Error('unexpected call')})
  const spawn=w.desk.log.insert(w.p.id,{role:'worker',phase:'work',status:'completed',name:''})
  const config={check:['fixture-check'],minutes:1,worker:{policy:defaultsFor('worker')}}
  let project
  const check=(error,probe=async()=>{},signal=new AbortController().signal)=>
    checkSlice(w.p.path,'fixture',config,signal,w.desk,w.p,spawn.id,{execute:async(...args)=>{
      project=args[4]
      throw Object.assign(Error(error.message),error)
    },probe})
  const failed=await check({message:'1 test failed',exitCode:1})
  // Installed dependencies come from the owner's checkout, not the run clone.
  assert.equal(project,w.p.path)
  assert.deepEqual([failed.status,failed.cause],['failed',undefined])
  assert.ok(failed.seconds>=0)
  const late=await check({message:'Timed out after 60s.',exitCode:null,stdout:'still running test 4'})
  assert.deepEqual([late.status,late.cause],['error','timeout'])
  assert.match(late.output,/did not finish within 60 seconds[\s\S]*still running test 4/)
  const launcher=await check({message:linux?'bwrap: No permissions to create new namespace':'MXC launcher: unavailable',exitCode:1})
  assert.deepEqual([launcher.status,launcher.cause],['error','environment'])
  const probed=await check({message:'exited 1',exitCode:1},async()=>{throw Error('Sandbox probe failed.')})
  assert.deepEqual([probed.status,probed.cause],['error','environment'])
  // Crates missing from the local cache say nothing about the patch.
  const crates=await check({message:'error: no matching package named `either` found',exitCode:101,toolchain:'Run cargo fetch first.'})
  assert.deepEqual([crates.status,crates.cause],['error','environment'])
  assert.match(crates.output,/^Run cargo fetch first\.\nerror: no matching package/)
  const cancelled=new AbortController()
  cancelled.abort()
  await assert.rejects(check({message:'Cancelled by operator.',exitCode:null},undefined,cancelled.signal))
  // Killed by a signal after it started: stopped, not a failure and not a start problem.
  const killed=await check({message:'node exited SIGKILL',exitCode:null,signal:'SIGKILL'})
  assert.deepEqual([killed.status,killed.cause],['error','stopped'])
  assert.match(killed.output,/^The check was stopped by SIGKILL after it started\./)
  const unstarted=await check({message:'spawn fixture-check ENOENT',exitCode:null,signal:null})
  assert.match(unstarted.output,/^The check could not start\./)
  // The follow-up probe runs with the run's signal, so cancelling stops it too.
  const stopping=new AbortController()
  let seen
  const probing=check({message:'exited 1',exitCode:1},async({signal})=>{
    seen=signal
    stopping.abort()
    signal.throwIfAborted()
  },stopping.signal)
  await assert.rejects(probing,{name:'AbortError'})
  assert.equal(seen,stopping.signal)
})

test('a run process reports a signal from outside as a stop after the start',async t=>{
  const dir=temp(t)
  const error=await run(dir,process.execPath,['-e','process.kill(process.pid,"SIGTERM")'],{captureFailure:true}).catch(error=>error)
  if(process.platform==='win32')assert.equal(error.exitCode,1)
  else assert.deepEqual([error.exitCode,error.signal],[null,'SIGTERM'])
  const missing=await run(dir,path.join(dir,'missing-program'),[],{captureFailure:true}).catch(error=>error)
  assert.deepEqual([missing.exitCode,missing.signal],[null,null])
})

test('a stage left open by a crash keeps an unknown end, so downtime never counts as stage time',()=>{
  const hourAgo=new Date(Date.now()-3600000).toISOString()
  const task={round:0,stages:[{label:'Preparing isolated checkout',at:hourAgo,ended:hourAgo,round:0},{label:'Running checks',at:hourAgo,round:0}]}
  const logged=[]
  const enter=stageClock(task,fields=>logged.push(fields))
  enter('Independent reviews')
  const [, crashed, next]=task.stages
  assert.deepEqual([crashed.ended,crashed.interrupted,next.label],[undefined,true,'Independent reviews'])
  assert.deepEqual(logged,[{round:0,stage:'Independent reviews'}])
  enter('Waiting for the owner')
  assert.ok(Date.parse(next.ended)-Date.parse(next.at)<60000)
  assert.equal(logged[1].previous,'Independent reviews')
})

test('the tests view names a check that timed out or was stopped, like the request view',()=>{
  const evidence=createEvidence({esc:value=>String(value),btn:()=>'',nav:()=>'',short:value=>value})
  const shown=check=>/Local check · ([^·]+) ·/.exec(evidence.render({id:1,run:{checks:[{head:'h',output:'x',...check}]}},
    {head:'h',files:[],daybook:null}))[1].trim()
  assert.deepEqual([{status:'error',cause:'timeout'},{status:'error',cause:'stopped'},{status:'error',cause:'environment'},{status:'failed'}].map(shown),
    ['timed out','stopped','could not run','failed'])
})

test('pause, drain, cancel and restart do not launch queued or interrupted calls',async t=>{
  let calls=0
  const w=await workspace(t,async()=>{calls++;throw Error('unexpected call')})
  await w.edit()
  await w.call('mode',{mode:'paused'})
  await w.approve()
  assert.equal(w.item.status,'queued')
  await w.call('mode',{mode:'draining'})
  assert.equal(w.item.status,'queued')
  await w.call('cancel')
  assert.equal(w.item.status,'cancelled')
  w.item.status='running'
  w.desk.save()
  const restart=new Desk(w.desk.home)
  t.cleanups.push(()=>restart.db.close())
  assert.equal(restart.get(w.p.id).items[0].status,'blocked')
  assert.equal(calls,0)
  assert.equal(restart.jobs.size,0)
})
test('invalid verdicts fail closed, adapters isolate roles and preserve unavailable usage',()=>{
  assert.throws(()=>verdict({...ok,findings:['open']}))
  assert.deepEqual(uniqueFindings([{findings:['Fix it.','FIX IT']}]),['Fix it.'])
  const profile={tool:'codex',model:'x',effort:'medium'}
  assert.ok(invocation(profile,false).includes('read-only'))
  assert.ok(invocation(profile,true).includes('workspace-write'))
  assert.ok(!invocation({...profile,tool:'claude'},false).join(' ').includes('Write'))
  assert.equal(decode('claude','{"result":"ok"}').cost,undefined)
  assert.equal(decode('codex','{"type":"item.completed","item":{"type":"agent_message","text":"ok"}}\n{"type":"turn.completed"}').text,'ok')
})
test('Ferry Office rotates through 100 Turkish names and keeps portraits stable after a restart', t=>{
  const db=new DatabaseSync(':memory:')
  t.after(()=>db.close())
  const log=new SpawnLog(db)
  const names=Array.from({length:100},()=>log.insert('sample',{}).name)
  assert.equal(turkishNames.length,100)
  assert.equal(new Set(names).size,100)
  assert.deepEqual(new Set(names),new Set(turkishNames))
  assert.ok(names.every(name=>/^\p{L}+$/u.test(name)))
  for(const example of ['Çağrı','İpek','Güneş','Işıl','Öykü'])assert.ok(names.includes(example))
  const portraits=names.map(face)
  assert.ok(portraits.every(Boolean))
  assert.equal(new Set(portraits).size,24)
  const again=new SpawnLog(db)
  assert.deepEqual(again.list('sample').map(r=>r.name).reverse(),names)
  assert.equal(again.insert('sample',{}).name,names[0])
  assert.equal(again.insert('sample',{name:'İpek'}).name,'İpek')
  assert.equal(new SpawnLog(db).insert('sample',{}).name,names[1])
  assert.equal(face(undefined),'')
  assert.equal(face('unlisted-0123'),'')
})

test('a busy crew keeps distinct Turkish labels even when the rotation wraps',t=>{
  const db=new DatabaseSync(':memory:')
  t.after(()=>db.close())
  const log=new SpawnLog(db)
  const runs=Array.from({length:102},()=>log.insert('sample',{status:'running'}))
  assert.equal(new Set(runs.map(r=>r.name)).size,102)
  assert.ok(runs.every(r=>r.name.split(' ').every(n=>turkishNames.includes(n)) && face(r.name)))
  log.change(runs[3].id,{status:'completed'})
  assert.equal(log.insert('sample',{}).name,runs[3].name)
})

test('previous names and numbered events become Turkish without changing IDs, portraits or messages',t=>{
  const db=new DatabaseSync(':memory:')
  t.after(()=>db.close())
  const log=new SpawnLog(db)
  const insert=db.prepare('INSERT INTO spawns(id,project,data,reply) VALUES(?,?,?,?)')
  insert.run(1,'test','{}','Original reply')
  insert.run(7,'test','{}','Review')
  const e={spawnId:1,agent:'Aster-0001',text:'Aster-0001 reported a problem'}
  const r={spawnId:7,agent:'Grove-0007'}
  const p={id:'test',items:[{events:[e]}],readings:[{events:[r]}]}
  log.importEvents(p)
  log.importEvents(p)
  assert.equal(e.text,'Aster-0001 reported a problem')
  assert.equal(log.get(p.id,1).reply,'Original reply')
  assert.deepEqual([e.agent,r.agent],['Deniz','Ege'])
  assert.match(face(e.agent),/col0 row0/)
  assert.match(face(r.agent),/col2 row0/)
  for(const event of [e,r])assert.equal(log.get(p.id,event.spawnId).name,event.agent)
  assert.equal(log.list(p.id).length,2)
})

test('review portraits use a session ID or a single matching legacy review',()=>{
  const review={head:'abc',role:'reviewer',verdict:'approve',summary:'Looks good'}
  const event={spawnId:7,phase:'review',head:'abc',role:'reviewer',text:JSON.stringify(review)}
  const other={...event,spawnId:8}
  const history=[event,{...other,head:'old'},{...other,role:'planner'},{...other,phase:'work'},
    {...other,text:'No reply'},{...other,text:JSON.stringify({...review,verdict:'changes'})},
    {...other,text:JSON.stringify({...review,summary:'Another result'})}]
  assert.equal(reviewEvent(history,review),event)
  assert.equal(reviewEvent(history,{...review,spawnId:999}),undefined)
  assert.equal(reviewEvent([event,other],review),undefined)
  assert.equal(reviewEvent([event,other],{...review,spawnId:8}),other)
})

test('web server serves both Route SVGs and the original Ferry Office PNGs',async t=>{
  const server=serverFor({})
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve))
  t.after(()=>server.close())
  const url='http://127.0.0.1:'+server.address().port
  assert.equal(await (await fetch(url+'/models.js')).text(),readFileSync(new URL('../../web/models.js',import.meta.url),'utf8'))
  for(const file of ['witness.js','witness.css']) {
    const res=await fetch(url+'/'+file)
    assert.ok(res.ok)
    assert.equal(await res.text(),readFileSync(new URL('../../web/'+file,import.meta.url),'utf8'))
  }
  for(const file of ['logo.svg','mark.svg']) {
    const res=await fetch(url+'/'+file)
    assert.match(res.headers.get('content-type'),/^image\/svg\+xml\b/)
    assert.equal(await res.text(),readFileSync(new URL('../../web/'+file,import.meta.url),'utf8'))
  }
  for(const name of ['crew','handoff','crossing']) {
    const res=await fetch(url+'/ferry/'+name+'.png')
    assert.equal(res.headers.get('content-type'),'image/png')
    const original=readFileSync(new URL('../../web/ferry/'+name+'.png',import.meta.url))
    assert.ok(Buffer.from(await res.arrayBuffer()).equals(original))
  }
  assert.equal((await fetch(url+'/ferry/other.png')).status,403)
})

test('board partitions open stages and test evidence preserves hunk line numbers',()=>{
  assert.deepEqual(['ready','blocked','plan','running','queued','inbox','shipped','cancelled'].map(stagesFor),[0,0,0,1,1,2,3,-1])
  const files=inspectTests("diff --git a/one.js b/one.js\n+++ b/one.js\n@@ -0,0 +1 @@\n+let i = 1\ndiff --git a/t.spec.js b/t.spec.js\n+++ b/t.spec.js\n@@ -5 +7,2 @@\n-test('before')\n+test('after',()=>{\n+  assert.equal(a,b)\n@@ -15,0 +22 @@\n+})")
  assert.equal(files.length,1)
  assert.equal(files[0].lines[0].name,'after')
  assert.equal(files[0].lines[1].assertion,true)
  assert.deepEqual(files[0].lines.map(l=>l.number),[7,8,22])
})

test('API requires exact loopback host, origin and per-process token',async t=>{
  const w=await workspace(t)
  const server=serverFor(w.desk)
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve))
  t.cleanups.push(()=>server.close())
  const url='http://127.0.0.1:'+server.address().port
  const token=(await (await fetch(url)).text()).match(/name="hatt" content="(\w+)"/)[1]
  const post=(secret,origin=url)=>fetch(url+'/api',{method:'POST',headers:{
    'x-hatt':secret,origin,'content-type':'application/json'},body:'{"action":"view"}'})
  assert.equal((await post('x')).status,403)
  assert.equal((await post(token,'https://example.org')).status,403)
  assert.equal((await post(token)).status,200)
  assert.ok((await git(w.p.path,['log','-1','--oneline'])).includes('Pad month'))
})

test('start a project before code exists and refuse to reuse existing folders', async t=>{
  const home=temp(t)
  const desk=new Desk(path.join(home,'state'))
  t.cleanups.push(()=>desk.db.close())
  const input={action:'createProject',path:path.join(home,'new repo'),vault:path.join(home,'new notes')}
  const project=await desk.handle(input)
  assert.equal(await git(input.path,['status','--porcelain']),'')
  assert.equal(await git(input.path,['branch','--show-current']),'main')
  const id=await desk.handle({action:'capture',project,title:'The first idea',kind:'Idea'})
  await desk.handle({action:'edit',project,id,design:'Early design',slices:[{title:'Start',criteria:'Launches'}]})
  const file=await desk.handle({action:'export',project,id})
  assert.equal(path.dirname(file),path.join(input.vault,'Plans'))
  await assert.rejects(desk.handle({...input,vault:''}))
  await assert.rejects(desk.handle({...input,path:path.join(home,'another')}))
  assert.equal(existsSync(path.join(home,'another')),false)
})

test('focused analysis pins an answer to checked anchors and rejects fabricated lines', async t=>{
  let line=2
  const w=await workspace(t,async args=>{
    assert.equal(args.role,'reader')
    assert.match(args.prompt,/What changed/)
    return answer({answer:'Dates now use zero padding.',groups:[
      {id:'padding',title:'Padded dates',changed_paths:['daybook.mjs'],
        anchors:[{kind:'code',side:'head',path:'daybook.mjs',start_line:line,end_line:line}]}]})
  })
  const brief=await w.call('brief',{base:'HEAD~1'})
  await w.call('explain',{brief,focus:'What changed?'})
  await settled(w.desk)
  assert.equal(w.p.readings[0].answer,'Dates now use zero padding.')
  line=9999
  await w.call('explain',{brief,focus:'What changed?'})
  await settled(w.desk)
  assert.ok(w.p.readings[1].error)
  assert.equal(w.p.readings[1].answer,undefined)
  assert.equal((await w.call('history')).briefs.length,2)
})

test('two slices launch sequentially, drain holds the next wave and cancellation leaves the target clean',async t=>{
  let runs=0
  const w=await workspace(t,async args=>{
    if(args.phase!=='work')return answer(ok)
    if(++runs===1)return worker(args)
    await delay(10000,undefined,{signal:args.signal})
    return worker(args)
  })
  await w.call('edit',{design:'Two tasks',slices:[{title:'First',criteria:'First check'},{title:'Second',criteria:'Second check'}]})
  await w.approve()
  await w.call('mode',{mode:'draining'})
  await settled(w.desk)
  const head=w.item.run.head
  await w.call('merge',{head,acceptMissing:true})
  assert.equal(w.item.status,'queued')
  assert.equal(runs,1)
  await w.call('mode',{mode:'active'})
  for(let i=0;i<200 && runs<2;i++)await delay(80)
  assert.equal(runs,2)
  assert.equal(new Set((await w.call('spawns')).filter(r=>r.role==='worker').map(r=>r.name)).size,2)
  await w.call('cancel')
  await settled(w.desk)
  assert.equal(w.item.status,'cancelled')
  assert.match((await w.call('returnBrief')).decision.text,/stop the run/i)
  assert.equal(await revision(w.p.path),head)
  assert.equal(await git(w.p.path,['status','--porcelain']),'')
})

test('a worker shutdown cannot replace the owner decision with a stop request',async t=>{
  const w=await workspace(t,async args=>delay(10000,undefined,{signal:args.signal}))
  await w.edit()
  await w.approve()
  const job=w.desk.jobs.get(w.p.id+':'+w.item.id)
  job.abort()
  await settled(w.desk)
  assert.equal(w.item.status,'cancelled')
  assert.match((await w.call('returnBrief')).decision.text,/Approved the plan/)
})

test('reusable types and a real custom CLI receive prompt, flags and report input, output, timing and feedback',requiresMxc,async t=>{
  const w=await workspace(t,invoke)
  const program=path.join(w.desk.home,'adapter.cjs')
  writeFileSync(program,`const input=require('node:fs').readFileSync(0,'utf8')
    if(!input.includes('Look for date parsing') || !input.includes('List the files')) process.exit(2)
    console.log(JSON.stringify({text:process.argv.slice(2).join(' '),model:'test-model-v2',usage:{input_tokens:33,output_tokens:8,cached_input_tokens:9},cost_usd:0.002}))`)
  const generation=()=>w.desk.state.library.version
  const typeId=await w.call('library',{key:'types',version:generation(),record:{role:'reader',name:'Dates',instructions:'Look for date parsing'}})
  const connectionId=await w.call('library',{key:'connections',version:generation(),record:{
    name:'Local CLI',tool:'custom',program:process.execPath,args:[program,'{model}','{role}','{mode}','{effort}'],format:'json',model:'test-model',effort:'medium'}})
  const request={typeId,connectionId,title:'Find files',task:'List the files',version:generation()}
  await w.call('dispatch',request)
  await settled(w.desk)
  const [r]=await w.call('spawns')
  assert.equal(r.status,'completed',r.error)
  assert.equal(r.tokens,41)
  assert.equal(r.cacheRead,9)
  assert.equal(r.cost,0.002)
  assert.equal(r.actualModel,'test-model-v2')
  assert.equal(r.type,'Dates')
  assert.ok(r.seconds>=0)
  assert.equal((await w.call('spawn',{id:r.id})).reply,'test-model reader read-only medium')
  await w.call('rate',{id:r.id,rating:4,note:'Clear.'})
  await w.call('library',{key:'types',version:generation(),record:{id:typeId,role:'reader',name:'Updated',instructions:'New guidance'}})
  await assert.rejects(w.call('dispatch',request),/changed/)
  const restart=new Desk(w.desk.home)
  t.cleanups.push(()=>restart.db.close())
  const old=restart.log.get(w.p.id,r.id)
  assert.equal(old.rating,4)
  assert.equal(old.name,r.name)
  assert.match(old.prompt,/Look for date parsing/)
  assert.equal(old.type,'Dates')
  assert.throws(()=>restart.log.get('other',r.id))
})
test('approved automatic selection is constrained to allowed connections and frozen across edits',async t=>{
  const calls=[]
  const w=await workspace(t,async args=>{
    calls.push({phase:args.phase,role:args.role,type:args.config[args.role].type.name,connection:args.config[args.role].name})
    if(args.phase==='route')return answer({reason:'Narrow fix',worker:{typeId:'specialist-4',connectionId:'read'}})
    if(args.phase==='work')return worker(args)
    return answer(ok)
  })
  await w.edit()
  await w.call('mode',{mode:'paused'})
  await w.call('approve',{snapshot:snapshot(w.item,w.p),routes:{worker:{...w.p.config.worker,pool:['read']}}})
  await w.call('library',{key:'types',version:1,record:{id:'specialist-4',role:'worker',name:'Another name',instructions:'A changed specialty.'}})
  await w.call('mode',{mode:'active'})
  await settled(w.desk)
  assert.equal(w.item.status,'ready',w.item.error)
  assert.deepEqual(calls.map(c=>c.phase),['route','work','review','review'])
  assert.equal(calls[1].type,'Bug fixer')
  assert.equal(calls[1].connection,'Codex · Medium')
  const runs=await w.call('spawns')
  assert.equal(new Set(runs.map(r=>r.name)).size,3)
  assert.equal(runs.find(r=>r.phase==='route').name,runs.find(r=>r.role==='planner' && r.phase==='review').name)
  assert.ok(runs.find(r=>r.phase==='work').automatic)
  assert.equal(runs.find(r=>r.phase==='work').outcome,'accepted')
  await w.call('merge',{head:w.item.run.head,acceptMissing:true})
  assert.equal((await w.call('spawns')).find(r=>r.phase==='work').outcome,'merged')
})
test('unapproved routes stop before edits and preserve failed call metrics',async t=>{
  const w=await workspace(t,async()=>({...answer({reason:'Unapproved',worker:{typeId:'worker',connectionId:'audit'}}),
    usage:{input_tokens:3,output_tokens:7}}))
  await w.edit()
  await w.call('approve',{snapshot:snapshot(w.item,w.p),routes:{worker:{...w.p.config.worker,pool:['build']}}})
  await settled(w.desk)
  assert.equal(w.item.status,'blocked')
  const records=await w.call('spawns')
  assert.equal(records.length,1)
  assert.equal(records[0].status,'failed')
  assert.equal(records[0].tokens,10)
  assert.match(records[0].error,/unapproved/)
  assert.equal(await revision(w.p.path),w.item.run.base)
})
test('manual implementer dispatch follows review gates and rejects types with mismatched permissions',async t=>{
  const w=await workspace(t,async args=>args.phase==='work'?worker(args):answer(ok))
  const base=await revision(w.p.path)
  const config={...w.p.config,worker:{...w.p.config.worker,typeId:'reviewer'}}
  await assert.rejects(w.call('settings',{config}),/does not match/)
  const {item}=await w.call('dispatch',{typeId:'specialist-5',connectionId:'lead',title:'Add a test',task:'Cover midnight',agentName:'İpek'})
  await settled(w.desk)
  const run=w.p.items.find(i=>i.id===item)
  assert.equal(run.status,'ready',run.error)
  assert.equal(run.run.reviews.length,2)
  assert.equal(await revision(w.p.path),base)
  const records=await w.call('spawns')
  assert.equal(records.find(r=>r.phase==='work').type,'Test engineer')
  assert.equal(records.find(r=>r.phase==='work').name,'İpek')
  assert.ok(records.filter(r=>r.phase==='review').every(r=>r.name!=='İpek'))
  assert.equal(run.events.find(e=>e.phase==='work').agent,'İpek')
})
test('standalone cancellation, failed replies and restart preserve identifiable attempts',async t=>{
  let count=0
  const w=await workspace(t,async args=>{
    if(++count===1)await delay(6000,undefined,{signal:args.signal})
    throw Error('Harness exited.')
  })
  const task={title:'Question',task:'Check dates',typeId:'reader',connectionId:'read'}
  await w.call('dispatch',task)
  await delay(20)
  const [first]=await w.call('spawns')
  assert.equal(first.status,'running')
  await w.call('stopTask',{id:first.id})
  await settled(w.desk)
  await w.call('dispatch',task)
  await settled(w.desk)
  const [b,a]=await w.call('spawns')
  assert.equal(a.name,first.name)
  assert.equal(a.status,'cancelled')
  assert.equal(b.status,'failed')
  assert.equal(b.tokens,null)
  assert.notEqual(a.name,b.name)
  w.desk.log.change(b.id,{status:'running'})
  const restart=new Desk(w.desk.home)
  t.cleanups.push(()=>restart.db.close())
  assert.equal(restart.log.get(w.p.id,b.id).status,'interrupted')
})
test('cache accounting is harness specific and missing usage stays unknown',()=>{
  assert.equal(usage('claude',{usage:{input_tokens:30,output_tokens:2,cache_read_input_tokens:70,cache_creation_input_tokens:5}}).tokens,107)
  assert.equal(usage('codex',{usage:{input_tokens:30,output_tokens:2,cached_input_tokens:14}}).tokens,32)
  assert.equal(usage('custom',{usage:{input_tokens:0}}).tokens,null)
  assert.equal(usage('custom',{usage:{input_tokens:0,output_tokens:0}}).tokens,0)
})

test('parallel read-only agents can be cancelled individually',async t=>{
  const w=await workspace(t,async args=>{
    await delay(args.role==='reader'?5000:150,undefined,{signal:args.signal})
    return {text:'Inspected'}
  })
  const task={title:'Check date logic',task:'Report edge cases',connectionId:'read',agentName:'Çağrı'}
  await assert.rejects(w.call('dispatch',{...task,typeId:'reader',agentName:'Birch'}),/agent name/)
  await w.call('dispatch',{...task,typeId:'reader'})
  await w.call('dispatch',{...task,typeId:'reviewer'})
  const both=await w.call('spawns')
  assert.equal(both.filter(r=>r.status==='running').length,2)
  assert.equal(both.find(r=>r.role==='reader').name,'Çağrı')
  assert.notEqual(both.find(r=>r.role==='reviewer').name,'Çağrı')
  await w.call('stopTask',{id:both.find(r=>r.role==='reader').id})
  await settled(w.desk)
  const after=await w.call('spawns')
  assert.equal(after.find(r=>r.role==='reader').status,'cancelled')
  assert.equal(after.find(r=>r.role==='reviewer').status,'completed')
})

test('a failed owner revision save leaves the patch ready without queued guidance or evidence',async t=>{
  const w=await workspace(t,async args=>args.phase==='work'?worker(args):answer(ok))
  await w.edit();await w.approve();await settled(w.desk)
  await w.call('mode',{mode:'paused'})
  const previous=structuredClone(w.item)
  const seq=w.desk.state.seq
  w.desk.db.exec(`CREATE TEMP TRIGGER refuse BEFORE INSERT ON desk
    BEGIN SELECT RAISE(ABORT,'desk write failed'); END`)
  await assert.rejects(w.call('resolveReview',{head:w.item.run.head,guidance:'Use UTC.',revisionReason:'missed'}),
    /desk write failed/)
  assert.deepEqual(w.item,previous)
  assert.equal(w.desk.state.seq,seq)
  w.desk.db.exec('DROP TRIGGER refuse')
  await w.call('mode',{mode:'active'});await settled(w.desk)
  assert.equal(w.item.run.round,0)
  assert.equal((await w.call('workflowReview')).decisions,0)
})

test('an upgrade keeps a queued decision consumed when the worker checkout changed',async t=>{
  const w=await workspace(t,async args=>args.phase==='work'?worker(args):answer(ok))
  await w.edit();await w.approve();await settled(w.desk)
  await w.call('mode',{mode:'paused'})
  const {head,dir}=w.item.run
  await w.call('resolveReview',{head,guidance:'Use UTC.'})
  // Older desks only recorded ownerDecision on a successful resume.
  delete w.item.run.rounds.at(-1).ownerDecision
  delete w.item.events.at(-1).revision
  w.desk.save()
  const file=path.join(dir,'daybook.mjs'),original=readFileSync(file)
  appendFileSync(file,'// changed\n')
  await w.call('mode',{mode:'active'});await settled(w.desk)
  assert.equal(w.item.status,'blocked')
  writeFileSync(file,original)
  assert.equal(w.desk.view(w.p.id).project.items[0].decision.canResolveReview,false)
  await assert.rejects(w.call('resolveReview',{head,guidance:'Use local time.'}),/review changed/i)
  assert.equal((await w.call('workflowReview')).decisions,0)
})

test('an accepted revision stays queued without a phantom job when the running transition cannot be saved',async t=>{
  const calls=[]
  const w=await workspace(t,async args=>{
    calls.push(args.phase)
    return args.phase==='work'?worker(args):answer(ok)
  })
  await w.edit();await w.approve();await settled(w.desk)
  const {head}=w.item.run
  w.desk.db.exec(`CREATE TEMP TRIGGER refuse_start BEFORE INSERT ON desk
    WHEN json_extract(NEW.data,'$.projects[0].items[0].status')='running'
    BEGIN SELECT RAISE(ABORT,'start write failed'); END`)
  await w.call('resolveReview',{head,guidance:'Keep the filter.',revisionReason:'missed'})
  assert.equal(w.desk.jobs.size,0)
  assert.equal(w.item.status,'queued')
  assert.equal(w.p.mode,'paused')
  assert.match(w.item.error,/queued.*resume/i)
  assert.equal(w.item.resume.head,head)
  assert.equal(calls.length,3)
  const stored=JSON.parse(w.desk.db.prepare('SELECT data FROM desk WHERE id=1').get().data).projects[0].items[0]
  assert.equal(stored.status,'queued')
  assert.equal(stored.resume.head,head)
  w.desk.db.exec(`DROP TRIGGER refuse_start;
    CREATE TEMP TRIGGER refuse_resume BEFORE INSERT ON desk
    BEGIN SELECT RAISE(ABORT,'resume write failed'); END`)
  await assert.rejects(w.call('mode',{mode:'active'}),/resume write failed/)
  assert.equal(w.p.mode,'paused')
  w.desk.db.exec('DROP TRIGGER refuse_resume')
  await w.call('capture',{kind:'Bug',title:'Unrelated request'})
  await w.call('edit',{id:2,design:'Other change',slices:[{title:'Another fix',criteria:'Check it'}]})
  assert.equal(w.desk.jobs.size,0)
  assert.equal(w.item.status,'queued')
  await w.call('mode',{mode:'active'});await settled(w.desk)
  assert.equal(w.item.status,'ready',w.item.error)
  assert.deepEqual(calls.slice(3),['work','review','review'])
  assert.equal((await w.call('workflowReview')).decisions,1)
})
