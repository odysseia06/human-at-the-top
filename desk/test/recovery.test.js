import assert from 'node:assert/strict'
import { appendFileSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import {requiresMxc} from './mxc.js'
import { setTimeout as delay } from 'node:timers/promises'
import { Desk } from '../desk.js'
import { git, revision } from '../process.js'
import { setupSample } from '../sample.js'

const approval={verdict:'approve',summary:'First review summary stays private',findings:[]}
const productDecision={verdict:'changes',summary:'A product decision is needed',findings:[{
  kind:'product',path:'daybook.mjs:1',claim:'Choose an output convention',evidence:'Two conventions remain possible',remedy:'Choose one convention'
}]}

async function settled(desk) {
  for(let i=0;desk.jobs.size && i<400;i++)await delay(75)
  assert.equal(desk.jobs.size,0,'desk job did not finish')
}

async function fixture(t,{check=[process.execPath,'-e',"console.log('Exact fixture check')"],checkLimit,failedUsage,
  first=approval,second,failAgain=false}={}) {
  const home=mkdtempSync(path.join(os.tmpdir(),'hatt-review-retry-'))
  const repo=path.join(home,'checkout')
  const state=path.join(home,'state')
  const calls=[]
  let oldFinish, failedId
  const usage={input_tokens:100,output_tokens:10}
  const report=text=>({text,usage,cost:0.001})
  const agent=async args=>{
    calls.push({role:args.role,phase:args.phase,head:args.head,prompt:args.prompt,packet:args.packet})
    if(args.phase==='work') {
      appendFileSync(path.join(args.dir,'daybook.mjs'),'// fixture change\n')
      return report('Implemented the fixture.')
    }
    if(args.role==='planner')return report(JSON.stringify(first))
    if(second)return report(JSON.stringify(second))
    const retries=calls.filter(call=>call.role==='reviewer').length
    if(retries===1 || failAgain) {
      const error=new Error('Fixture reviewer lost its connection before a verdict')
      if(failedUsage!==null)error.report={usage:failedUsage || usage,cost:0.001}
      throw error
    }
    return report(JSON.stringify({...approval,summary:'Replacement verdict'}))
  }
  let desk=new Desk(state,agent)
  t.after(()=>{
    desk.db.close()
    rmSync(home,{recursive:true,force:true,maxRetries:5,retryDelay:100})
  })
  await setupSample(repo)
  const project=await desk.handle({action:'connect',path:repo})
  const p=()=>desk.get(project)
  const item=()=>p().items[0]
  const call=(action,input={})=>desk.handle({action,project,id:1,...input})
  const eligibility=()=>desk.view(project).project.items[0].reviewRetryView
  const originalAsk=desk.ask.bind(desk)
  desk.ask=(project,item,options)=>{
    if(options.role==='reviewer' && options.phase==='review' && !oldFinish) {
      oldFinish=options.onFinish
      const onStart=options.onStart
      options.onStart=id=>{failedId=id;onStart(id)}
    }
    return originalAsk(project,item,options)
  }
  await call('settings',{config:{...p().config,check}})
  if(checkLimit) {
    const policy=structuredClone(desk.view(project).policies.reviewer)
    policy.budget.featureTokens=checkLimit
    await call('policy',{typeId:'reviewer',policy,version:desk.state.library.version})
  }
  await call('capture',{kind:'Bug',title:'UTC example',details:'Use the fixture-only timestamp.'})
  await call('edit',{design:'Use a deterministic timestamp',slices:[{title:'Fix the clock',criteria:'Confirm the fixture check runs.'}]})
  await call('approve',{snapshot:JSON.stringify([item().design,item().slices,p().config])})
  await settled(desk)
  return { p,item,call,eligibility,calls,state,repo,failedId,get desk(){return desk},
    restart(){desk.db.close();desk=new Desk(state,agent)},
    finishStale(){oldFinish({id:failedId,status:'completed',value:{...productDecision,role:'reviewer',head:item().run.head,spawnId:failedId}})} }
}

test('one retry survives restart and reuses the same check and first verdict',requiresMxc,async t=>{
  const w=await fixture(t,{checkLimit:25000})
  const original=w.item().run
  assert.equal(w.item().status,'blocked',w.item().error)
  assert.equal(original.checks[0].status,'passed',original.checks[0].output)
  assert.deepEqual(w.calls.map(c=>[c.role,c.phase]),[['worker','work'],['planner','review'],['reviewer','review']])
  const {token}=w.eligibility()
  assert.match(token,/^[a-f0-9-]{36}$/)
  assert.match(original.id,/^[a-f0-9-]{36}$/)
  const sliceId=w.item().slices[0].id
  assert.match(sliceId,/^[a-f0-9-]{36}$/)
  assert.equal(original.reviewRounds[0].attempts.reviewer[0].spawnId,w.failedId)
  assert.equal(w.desk.log.get(w.p().id,w.failedId).tokens,110)
  w.restart()
  assert.equal(w.p().mode,'paused')
  assert.equal(w.eligibility().token,token)
  assert.equal((await w.call('checkReviewRetry',{token})).status,'available')
  const duplicate=await Promise.allSettled([w.call('retryReview',{token}),w.call('retryReview',{token})])
  assert.equal(duplicate[0].value.status,'queued')
  if(duplicate[1].status==='fulfilled')assert.equal(duplicate[1].value.status,'queued')
  else assert.match(duplicate[1].reason.message,/progress/i)
  assert.equal(w.calls.length,3)
  w.restart()
  assert.equal(w.item().status,'queued')
  assert.equal((await w.call('retryReview',{token})).status,'queued')
  const {decision}=await w.call('returnBrief')
  assert.equal(decision.text,'Owner requested one new independent review.')
  assert.equal(decision.head,original.head)
  assert.equal(w.item().events.filter(e=>e.decision==='retryReview').length,1)
  await w.call('mode',{mode:'active'})
  await settled(w.desk)
  const run=w.item().run
  assert.equal(w.item().status,'ready',w.item().error)
  assert.equal(run.id,original.id)
  assert.equal(w.item().slices[0].id,sliceId)
  assert.equal(run.head,original.head)
  assert.equal(await revision(w.repo),original.base)
  assert.equal(w.item().slices[0].shipped,undefined)
  assert.equal(run.round,0)
  assert.equal(run.limit,original.limit)
  assert.deepEqual(run.checks,JSON.parse(JSON.stringify(original.checks)))
  assert.equal(run.reviews[0].spawnId,original.reviews[0].spawnId)
  const attempts=run.reviewRounds[0].attempts.reviewer
  assert.deepEqual(attempts.map(a=>a.status),['failed','completed'])
  assert.notEqual(attempts[0].spawnId,attempts[1].spawnId)
  assert.equal(w.calls.length,4)
  assert.equal(w.calls[3].role,'reviewer')
  assert.deepEqual(w.calls[3],w.calls[2])
  assert.doesNotMatch(w.calls[3].prompt+w.calls[3].packet,/First review summary|lost its connection|Owner requested/)
  assert.equal((await w.call('retryReview',{token})).status,'completed')
  assert.equal(w.calls.length,4)
})

test('closing a queued retry or revision leaves a subsequent approval free of prior instructions',requiresMxc,async t=>{
  const w=await fixture(t)
  await w.call('mode',{mode:'paused'})
  const {token}=w.eligibility()
  const first=w.item().run
  await w.call('retryReview',{token})
  await w.call('cancel')
  assert.equal(first.reviewRounds[0].retry.status,'cancelled')
  await w.call('reopen')
  assert.equal(w.item().run,null)
  await assert.rejects(w.call('retryReview',{token}),/no longer linked/)
  const approve=()=>w.call('approve',{snapshot:JSON.stringify([w.item().design,w.item().slices,w.p().config])})
  await approve()
  await w.call('mode',{mode:'active'})
  await settled(w.desk)
  assert.equal(w.item().status,'ready',w.item().error)
  assert.notEqual(w.item().run.id,first.id)
  await w.call('mode',{mode:'paused'})
  const decision=w.desk.view(w.p().id).project.items[0].decision
  await assert.rejects(w.call('resolveReview',{head:w.item().run.head,key:'outdated',guidance:'Stale'}),/review changed/)
  await w.call('resolveReview',{head:w.item().run.head,key:decision.key,guidance:'Withdrawn guidance'})
  await w.call('cancel')
  await w.call('reopen')
  assert.equal(w.item().resume,null)
  assert.equal(w.item().guidance,'')
  assert.equal(w.item().run,null)
})

test('late and duplicate completion cannot replace the new verdict',requiresMxc,async t=>{
  const w=await fixture(t)
  const {token}=w.eligibility()
  await w.call('retryReview',{token})
  await settled(w.desk)
  const saved=JSON.stringify(w.item().run)
  w.finishStale()
  assert.equal(JSON.stringify(w.item().run),saved)
  assert.equal(w.item().status,'ready',w.item().error)
  assert.equal(w.desk.log.get(w.p().id,w.failedId).status,'failed')
  assert.equal((await w.call('retryReview',{token})).status,'completed')
  assert.equal(w.calls.length,4)
})

test('retry classifies a valid first objection and never replaces a valid second objection',requiresMxc,async t=>{
  await t.test('preserved first objection',async t=>{
    const w=await fixture(t,{first:productDecision})
    const {token}=w.eligibility()
    await w.call('retryReview',{token})
    await settled(w.desk)
    assert.equal(w.item().run.rounds[0].action,'owner')
    assert.equal(w.item().run.reviews[0].verdict,'changes')
    assert.equal(w.calls.length,4)
    await assert.rejects(w.call('merge',{head:w.item().run.head}),/changed/i)
  })
  await t.test('valid second objection',async t=>{
    const w=await fixture(t,{second:productDecision})
    assert.equal(w.item().run.rounds[0].action,'owner')
    assert.equal(w.eligibility(),null)
    await assert.rejects(w.call('retryReview',{token:'invalid'}),/failure to retry/)
    assert.equal(w.calls.length,3)
  })
})

test('retry revalidates the token, both checkouts, scope, approved inputs and pending work',requiresMxc,async t=>{
  const w=await fixture(t)
  const {token}=w.eligibility()
  assert.ok(token,w.item().error)
  const attempt=() => w.call('retryReview',{token})
  await assert.rejects(w.call('retryReview',{token:'stale'}),/stale/i)
  const dirtyTarget=path.join(w.repo,'untracked.txt')
  writeFileSync(dirtyTarget,'fixture')
  await assert.rejects(attempt(),/dirty/i)
  unlinkSync(dirtyTarget)
  const dirtyRun=path.join(w.item().run.dir,'untracked.txt')
  writeFileSync(dirtyRun,'fixture')
  await assert.rejects(attempt(),/dirty/i)
  unlinkSync(dirtyRun)
  w.p().config.profiles={reviewer:{exclude:['daybook.mjs']}}
  await assert.rejects(attempt(),/settings or scope/i)
  delete w.p().config.profiles
  const profile=w.desk.state.library.connections.find(c=>c.id===w.item().config.reviewer.id)
  profile.version++
  await assert.rejects(attempt(),/connection changed/i)
  profile.version--
  w.item().guidance='New fixture guidance'
  await assert.rejects(attempt(),/guidance or review context changed/i)
  delete w.item().guidance
  w.desk.pending.set('fixture',{info:{project:w.p().id}})
  await assert.rejects(attempt(),/permission is still pending/i)
  w.desk.pending.delete('fixture')
  const branch=w.item().run.branch
  await git(w.repo,['switch','--quiet','-c','fixture-other'])
  await assert.rejects(attempt(),/branch or base moved/i)
  await git(w.repo,['switch','--quiet',branch])
  await git(w.repo,['-c','user.name=Fixture','-c','user.email=fixture@example.invalid','commit','--allow-empty','-qm','Move fixture base'])
  await assert.rejects(attempt(),/branch or base moved/i)
  assert.equal(w.item().status,'blocked')
  assert.equal(w.calls.length,3)
  assert.equal(w.item().run.reviewRounds[0].retry,undefined)
})

test('a previously claimed retry rechecks Git before dispatch and never spends on a moved base',requiresMxc,async t=>{
  const w=await fixture(t)
  const {token}=w.eligibility()
  await w.call('mode',{mode:'paused'})
  await w.call('retryReview',{token})
  await git(w.repo,['-c','user.name=Fixture','-c','user.email=fixture@example.invalid','commit','--allow-empty','-qm','Move fixture base'])
  await w.call('mode',{mode:'active'})
  await settled(w.desk)
  assert.equal(w.item().status,'blocked')
  assert.match(w.item().error,/branch or base moved/i)
  assert.equal((await w.call('retryReview',{token})).status,'refused')
  assert.equal(w.calls.length,3)
})

test('a transient dispatch refusal requires a fresh owner action before it can spend',requiresMxc,async t=>{
  const w=await fixture(t)
  const {token}=w.eligibility()
  await w.call('mode',{mode:'paused'})
  await w.call('retryReview',{token})
  const dirtyRun=path.join(w.item().run.dir,'untracked.txt')
  writeFileSync(dirtyRun,'fixture')
  await w.call('mode',{mode:'active'})
  await settled(w.desk)
  assert.equal(w.calls.length,3)
  const refusal=await w.call('retryReview',{token})
  assert.equal(refusal.status,'refused')
  assert.match(refusal.reason,/dirty/)
  const {token:replacement}=w.eligibility()
  assert.ok(replacement)
  assert.notEqual(replacement,token)
  await assert.rejects(w.call('retryReview',{token:replacement}),/dirty/)
  unlinkSync(dirtyRun)
  w.restart()
  await w.call('mode',{mode:'active'})
  await settled(w.desk)
  assert.equal(w.calls.length,3)
  assert.equal(w.eligibility().token,replacement)
  assert.deepEqual(await w.call('retryReview',{token}),refusal)
  await w.call('retryReview',{token:replacement})
  await settled(w.desk)
  assert.equal(w.item().status,'ready',w.item().error)
  assert.equal(w.calls.length,4)
  assert.deepEqual(await w.call('retryReview',{token}),refusal)
  assert.equal((await w.call('retryReview',{token:replacement})).status,'completed')
  assert.ok(w.item().events.some(e=>e.reviewRetryRefusal===token && e.text.includes('dirty')))
})

test('missing, failed and over-budget evidence never offers a retry',async t=>{
  const scenarios=[
    [{check:[]},/passed required check/],
    [{check:[process.execPath,'-e','process.exit(9)']},/passed required check/],
    [{checkLimit:25000,failedUsage:null},/usage was not reported/],
    [{checkLimit:25000,failedUsage:{input_tokens:25000,output_tokens:1}},/limit reached/]
  ]
  for(const [scenario,reason] of scenarios)await t.test(String(reason),scenario.check?.length===0 ? {} : requiresMxc,async t=>{
    const w=await fixture(t,scenario)
    assert.equal(w.calls.length,3,w.item().error)
    assert.equal(w.eligibility().token,undefined)
    assert.match(w.eligibility().reason,reason)
    const {id:token}=w.item().run.reviewRounds[0].attempts.reviewer[0]
    await assert.rejects(w.call('retryReview',{token}),reason)
    assert.equal(w.calls.length,3)
  })
})

test('a second interruption consumes the one retry permanently',requiresMxc,async t=>{
  const w=await fixture(t,{failAgain:true})
  const {token}=w.eligibility()
  await w.call('retryReview',{token})
  await settled(w.desk)
  assert.equal(w.item().status,'blocked')
  assert.equal(w.item().run.reviewRounds[0].attempts.reviewer.length,2)
  w.restart()
  assert.equal((await w.call('retryReview',{token})).status,'failed')
  assert.equal(w.eligibility().token,undefined)
  assert.equal(w.calls.length,4)
})

test('restart leaves an unconfirmed running independent session paused',requiresMxc,async t=>{
  const w=await fixture(t)
  const {token}=w.eligibility()
  w.item().run.reviewRounds[0].attempts.reviewer[0].status='running'
  w.desk.log.change(w.failedId,{status:'running'})
  w.item().status='running'
  w.desk.save()
  w.restart()
  assert.equal(w.p().mode,'paused')
  assert.equal(w.item().status,'blocked')
  assert.equal(w.desk.log.get(w.p().id,w.failedId).status,'interrupted')
  assert.equal(w.item().run.reviewRounds[0].attempts.reviewer[0].status,'interrupted')
  assert.match(w.eligibility().reason,/may still be running/)
  await assert.rejects(w.call('retryReview',{token}),/may still be running/)
  assert.equal(w.calls.length,3)
})
