import test from 'node:test'
import assert from 'node:assert/strict'
import {appendFileSync,mkdtempDisposableSync,realpathSync} from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {setTimeout as delay} from 'node:timers/promises'
import {Desk} from '../desk.js'
import {prompts} from '../agents.js'
import {git,revision} from '../process.js'
import {setupSample} from '../sample.js'
import {requiresMxc} from './mxc.js'

const approved={verdict:'approve',summary:'The change meets the criterion.',findings:[]}
const firstSlice={title:'Normalize dates',criteria:'Cover the UTC boundary and the first slice regression case.'}
const secondSlice={title:'Format dates',criteria:'Check formatting at the UTC boundary.'}
const design='Normalize timestamps before formatting them.'
const discovery='Normalize the UTC boundary before applying the calendar label.'
const repairDecision='Apply UTC boundary decisions before formatting a label.'
const rawReply='Private implementation reply about an unrelated experiment.'
const scriptOutput='Private data script output from the earlier session.'
const scriptSource='// Earlier session script source marker'

async function rpc(url,method,params) {
  const response=await fetch(url,{method:'POST',headers:{'content-type':'application/json'},
    body:JSON.stringify({jsonrpc:'2.0',id:1,method,params})})
  assert.equal(response.status,200)
  return (await response.json()).result
}

function endpoint(tool,args) {
  if(tool==='claude')return JSON.parse(args[args.indexOf('--mcp-config')+1]).mcpServers.hatt?.url
  return args.find(arg=>arg.startsWith('mcp_servers.hatt='))?.split('"')[1]
}

function cliResult(tool,reply,onEvent) {
  const text=typeof reply==='string'?reply:JSON.stringify(reply)
  const usage={input_tokens:120,output_tokens:27}
  const events=tool==='claude'?
    [{type:'result',subtype:'success',result:text,num_turns:1,usage,total_cost_usd:0}]:
    [{type:'item.completed',item:{type:'agent_message',text}},{type:'turn.completed',usage}]
  const lines=events.map(event=>JSON.stringify(event))
  lines.forEach(onEvent)
  return lines.join('\n')+'\n'
}

async function identity(dir) {
  await git(dir,['config','--local','user.name','HATT fixture'])
  await git(dir,['config','--local','user.email','fixture@example.invalid'])
}

async function fixture(t,{slices,routed=false,check=[],analyze=false}) {
  const temp=mkdtempDisposableSync(path.join(os.tmpdir(),'hatt-handoff-'))
  // Windows can supply a short name or different casing for the temp directory.
  const root=realpathSync.native(temp.path)
  const repo=path.join(root,'checkout')
  const desk=new Desk(path.join(root,'state'))
  t.after(()=>{desk.db.close();temp.remove()})
  await setupSample(repo)
  await identity(repo)
  const project=await desk.handle({action:'connect',path:repo})
  const p=desk.get(project)
  const call=(action,options={})=>desk.handle({action,project,id:1,...options})
  const config={...p.config,repairs:1,check,reviewer:{...p.config.reviewer,connectionId:'read'}}
  if(routed)config.worker={...config.worker,pool:['build']}
  await call('settings',{config})
  for(const typeId of ['worker','planner','reviewer']) {
    const policy=structuredClone(desk.view(project).policies[typeId])
    policy.context.continuity=typeId==='worker'?'request':'session'
    if(typeId==='worker' && analyze) {
      policy.context.resultMode='focused'
      policy.access.analyze='allow'
    }
    await call('policy',{typeId,policy,version:desk.state.library.version})
  }
  await call('capture',{kind:'Bug',title:'Consistent UTC dates',details:'Use the UTC boundary consistently.'})
  await call('edit',{design,slices})
  const item=p.items[0]
  const approve=()=>call('approve',{snapshot:JSON.stringify([item.design,item.slices,p.config])})
  async function settle(status) {
    for(let i=0;desk.jobs.size && i<375;i++)await delay(80)
    assert.equal(desk.jobs.size,0,'the queue did not settle')
    assert.equal(item.status,status,item.error)
  }
  return {desk,repo,item,call,approve,settle}
}

function harness(w,reply) {
  const calls=[]
  const configured=new Set()
  w.desk.harnessProcess=async (dir,tool,args,opts)=>{
    const prompt=opts.input
    const phase=['work','review','reconcile'].find(value=>prompt.includes(prompts[value])) || 'route'
    const routeText='Select a type and connection for each requested role'
    if(phase==='route')assert.ok(prompt.includes(routeText),prompt)
    const run=w.item.run
    if(phase==='work' && !configured.has(run.dir)) {
      // The clone does not inherit the fixture repository's local Git identity.
      await identity(run.dir)
      configured.add(run.dir)
    }
    const url=endpoint(tool,args)
    const names=url?(await rpc(url,'tools/list')).tools.map(tool=>tool.name):[]
    const role=phase==='work'?'worker':args.includes('model_reasoning_effort="medium"')?'reviewer':'planner'
    const call={phase,role,prompt,names,url,dir,checkout:run.dir,head:run.head,round:run.round,
      tool:(name,args)=>rpc(url,'tools/call',{name,arguments:args})}
    calls.push(call)
    return cliResult(tool,await reply(call),opts.onEvent)
  }
  return calls
}

async function note(call,kind,text) {
  assert.ok(call.names.includes('save_note'))
  const result=await call.tool('save_note',{kind,text})
  assert.ok(!result.isError,result.content[0].text)
}

async function recall(call,args={}) {
  assert.ok(call.names.includes('recall_notes'))
  const result=await call.tool('recall_notes',args)
  assert.ok(!result.isError,result.content[0].text)
  return JSON.stringify(JSON.parse(result.content[0].text))
}

function excludes(text,...markers) {
  for(const marker of markers)assert.ok(!text.includes(marker),'Unexpected context: '+marker)
}

async function independent(call) {
  excludes(call.prompt,discovery,repairDecision,rawReply,scriptOutput,scriptSource,'save_note','recall_notes')
  assert.ok(!call.names.includes('save_note') && !call.names.includes('recall_notes'))
  if(call.phase==='route')assert.equal(call.url,undefined)
  else {
    assert.ok(call.names.includes('list'))
    const denied=await call.tool('recall_notes',{})
    assert.equal(denied.isError,true)
  }
}

test('a repair on the reviewed clone inherits the explicit worker note, while a fresh retry cannot',async t=>{
  const w=await fixture(t,{slices:[firstSlice]})
  let work=0
  const calls=harness(w,async call=>{
    if(call.phase==='work') {
      work++
      if(work===2) {
        assert.ok(call.prompt.includes(discovery))
        assert.ok((await recall(call,{query:'UTC boundary'})).includes(discovery))
        assert.ok(call.prompt.includes('Use the normalized UTC timestamp.'))
        await note(call,'decision',repairDecision)
      } else {
        excludes(call.prompt,discovery,repairDecision)
        excludes(await recall(call),discovery,repairDecision)
        if(work===1)await note(call,'discovery',discovery)
      }
      excludes(call.prompt,rawReply)
      appendFileSync(path.join(call.dir,'daybook.mjs'),'// fixture edit '+work+'\n')
      return rawReply
    }
    await independent(call)
    if(call.phase==='reconcile')return {decision:'fix',reason:'The regression case is reproducible.',
      instructions:'Use the normalized UTC timestamp.'}
    if(work===1 && call.role==='reviewer')return {verdict:'changes',summary:'The boundary case is missing.',
      findings:['daybook.mjs:1 missing the boundary case']}
    return approved
  })
  await w.approve()
  await w.settle('ready')
  const run=w.item.run
  const [workStart,repair]=calls.filter(call=>call.phase==='work')
  assert.equal(workStart.checkout,repair.checkout)
  assert.equal(repair.round,1)
  assert.equal(repair.head,run.checks[0].head)
  assert.notEqual(repair.head,run.head)
  assert.equal(run.checks[1].head,run.head)
  assert.deepEqual(run.checks.map(check=>check.status),['missing','missing'])
  assert.deepEqual(calls.filter(call=>call.phase==='review').map(call=>call.role),['planner','reviewer','planner','reviewer'])
  assert.equal(calls.filter(call=>call.phase==='reconcile').length,1)
  const logs=(await w.call('spawns')).filter(call=>call.phase==='work').reverse()
  assert.ok(logs[0].journal.some(note=>note.kind==='discovery' && note.text===discovery))
  assert.ok(logs[1].journalStats.inherited>0)
  assert.ok(logs[1].journal.some(note=>note.kind==='decision' && note.text===repairDecision))
  await w.call('retry')
  await w.settle('ready')
  assert.equal(work,3)
  assert.notEqual(w.item.run.dir,run.dir)
  const retry=(await w.call('spawns')).find(call=>call.phase==='work')
  assert.equal(retry.journalStats.inherited,0)
})

test('only the next worker sees an explicit note after the owner merges the earlier slice',requiresMxc,async t=>{
  const check=[process.execPath,'-e',"console.log('UTC fixture checked')"]
  const w=await fixture(t,{slices:[firstSlice,secondSlice],routed:true,check,analyze:true})
  const targetStart=await revision(w.repo)
  let work=0
  const calls=harness(w,async call=>{
    if(call.phase==='work') {
      work++
      if(work===1) {
        await note(call,'discovery',discovery)
        const script=await call.tool('process_data',{path:'daybook.mjs',code:scriptSource+'\nconsole.log('+JSON.stringify(scriptOutput)+')'})
        assert.ok(!script.isError,script.content[0].text)
        assert.ok(script.content[0].text.includes(scriptOutput))
      } else {
        assert.ok(call.prompt.includes(discovery))
        assert.ok((await recall(call,{query:'UTC boundary'})).includes(discovery))
        excludes(await recall(call),rawReply,scriptOutput,scriptSource,firstSlice.criteria)
        excludes(call.prompt,rawReply,scriptOutput,scriptSource,firstSlice.criteria)
      }
      appendFileSync(path.join(call.dir,'daybook.mjs'),'// slice '+work+'\n')
      return rawReply
    }
    await independent(call)
    if(call.phase==='route')return {reason:'The approved worker handles UTC dates.',
      worker:{typeId:'worker',connectionId:'build'}}
    assert.equal(call.phase,'review')
    return approved
  })
  await w.approve()
  await w.settle('ready')
  assert.equal(work,1)
  const first=w.item.run.head
  assert.equal(await revision(w.repo),targetStart)
  assert.equal(w.item.run.checks[0].status,'passed')
  assert.equal(w.item.run.checks[0].head,first)
  await w.call('merge',{head:first})
  await w.settle('ready')
  assert.equal(work,2)
  assert.equal(await revision(w.repo),first)
  assert.equal(w.item.run.base,first)
  assert.equal(calls.filter(call=>call.phase==='work')[1].head,first)
  assert.equal(calls.filter(call=>call.phase==='route').length,2)
  assert.deepEqual(calls.filter(call=>call.phase==='review').map(call=>call.role),['planner','reviewer','planner','reviewer'])
  assert.equal(w.item.run.checks[0].status,'passed')
  assert.equal(w.item.run.checks[0].head,w.item.run.head)
  assert.match(w.item.run.checks[0].output,/UTC fixture checked/)
  const second=w.item.run.head
  await w.call('merge',{head:second})
  await w.settle('shipped')
  assert.equal(await revision(w.repo),second)
  const logs=(await w.call('spawns')).filter(call=>call.phase==='work').reverse()
  assert.ok(logs[1].journalStats.inherited>0)
  excludes(JSON.stringify(logs.map(log=>log.journal)),rawReply,scriptOutput,scriptSource,firstSlice.criteria)
})
