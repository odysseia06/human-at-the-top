import assert from 'node:assert/strict'
import test from 'node:test'
import {createDecisionFollowup, decisionNotices, inspectDecision, projectDecisions} from '../decisions.js'
import {workspace} from '../workspace.js'

const head = 'a'.repeat(40)
const otherHead = 'b'.repeat(40)
const now = Date.now()

function item(id, status, run) {
  return {id,status,run,title:'Request '+id,kind:'Bug',stage:'',updated:new Date(now).toISOString(),
    events:[],slices:[{id:'slice-'+id,title:'First slice',criteria:'Exercise the use case'}]}
}

function fixture(items) {
  const p = {id:'project',name:'Project',mode:'active',items,next:100,config:{planner:{connectionId:'lead'}}}
  const desk = { state:{projects:[p],library:{connections:[{id:'lead',tool:'codex',name:'Lead account'}]}},
    jobs:new Map(), pending:new Map(), log:{list:()=>[]}, usage:{usage:()=>({})}, save(){} }
  const capture = (project,input) => {
    const follow = {...item(project.next++,'inbox'),...input}
    project.items.push(follow)
    return follow
  }
  return {desk,p,capture}
}

function savedRun(check, head = 'a'.repeat(40)) {
  return { id:'run',head,round:0,limit:2,workerId:9,
    checks:[{id:'check', head, status:check, command:['node','--test','fixture.test.js'], environment:'clone',
      output:'Test failed.\nTOKEN=private-value\nC:\\Users\\Fixture\\secret\\test.js\nAssertion failed: expected 2, got 1',
      time:new Date(now).toISOString()}],
    rounds:[],reviewRounds:[] }
}

test('the queue selector keeps the first queued review retry ahead of fresh work', () => {
  const fresh = item(1,'queued')
  const retry = item(2,'queued',savedRun('passed'))
  retry.run.reviewRounds.push({retry:{status:'queued'}})
  const {desk,p} = fixture([fresh,retry])
  const first = projectDecisions(desk,p)
  assert.equal(first.next,retry)
  assert.equal(first.items.get(fresh.id).code,'queue-behind-queued')
  assert.equal(first.items.get(retry.id).title,'Independent review retry is next')

  for (const mode of ['paused','draining']) {
    p.mode=mode
    const paused=projectDecisions(desk,p)
    assert.equal(paused.next,undefined)
    assert.equal(paused.items.get(fresh.id).code,'queue-'+mode)
    assert.equal(paused.items.get(retry.id).action.route,'desk')
  }
  p.mode='active'
  retry.status='cancelled'
  assert.equal(projectDecisions(desk,p,{queueOnly:true}).next,fresh)
})

test('a reviewed prerequisite keeps both a later project request and a later slice waiting on the merge', () => {
  const before = item(1,'ready',savedRun('passed'))
  before.run.rounds.push({id:'round',action:'approved',head,number:0})
  before.slices.push({id:'later',title:'Second slice'})
  const after = item(2,'queued')
  const {desk,p} = fixture([before,after])
  const decision = projectDecisions(desk,p)
  assert.equal(decision.next,undefined)
  assert.deepEqual(decision.items.get(before.id).dependency,{title:'Second slice',prerequisite:'First slice',head})
  assert.equal(decision.items.get(after.id).prerequisiteHead,head)
  assert.equal(decision.items.get(after.id).action.route,'item/1/review')
  assert.match(decision.items.get(after.id).title,/earlier merge/)
  before.status='merging'
  assert.equal(projectDecisions(desk,p).next,undefined)
  before.status='shipped'
  assert.equal(projectDecisions(desk,p).next,after)
})

test('permissions are separate and a stale provider limit does not change dispatch eligibility', () => {
  const first = item(1,'queued')
  const {desk,p} = fixture([first])
  desk.usage.usage=()=>({codex:{current:{at:now,stale:true,source:'Fixture account',
    windows:[{used:100,minutes:300,bucket:'',resetsAt:now+3600000}]}}})
  desk.pending.set('ticket',{info:{id:'ticket',project:p.id,detail:'private inputs',key:'read',spawn:4}})
  desk.log.list=()=>[{id:5,tool:'codex',connectionId:'lead',connection:'Lead account',status:'failed',
    ended:new Date(now).toISOString(),error:'HTTP 429 Too Many Requests'}]
  const snapshot=projectDecisions(desk,p)
  assert.equal(snapshot.next,first)
  assert.equal(snapshot.permissions[0].eventId,'permission/ticket')
  assert.equal(snapshot.permissions[0].detail,undefined)
  assert.equal(snapshot.items.get(first.id).code,'next-in-queue')
  assert.equal(snapshot.providerLimits.length,2)
  assert.equal(snapshot.providerLimits[0].reset,now+3600000)
  assert.deepEqual(snapshot.providerLimits[0].connections,['Lead account'])
  assert.equal(snapshot.providerLimits[1].attempt,5)
  assert.equal(decisionNotices(desk).get('permission/ticket'),'Agent permission needed')
  assert.equal(workspace(desk)[0].items[0].decision.code,'next-in-queue')
  assert.equal(workspace(desk)[0].providerLimits.length,2)
  const report=desk.log.list()[0]
  const current=()=>projectDecisions(desk,p).providerLimits
  desk.usage.usage=()=>({codex:{current:{at:now+100,windows:[{used:20}]}}})
  assert.deepEqual(current(),[])
  desk.usage.usage=()=>({})
  desk.log.list=()=>[report,{...report,id:8,status:'completed'}]
  assert.deepEqual(current(),[])
  desk.log.list=()=>[{...report,ended:new Date(now-8*86400000).toISOString()}]
  assert.deepEqual(current(),[])
})

test('merge trouble is distinct from a review decision or failed worker',()=>{
  const merge=item(1,'blocked',savedRun('passed'))
  merge.run.rounds.push({id:'round',action:'approved',head,number:0})
  merge.run.branch='main'
  merge.interruptedMerge=true
  const {desk,p}=fixture([merge])
  const decision=()=>projectDecisions(desk,p).items.get(1)
  assert.equal(decision().code,'merge-interrupted')
  assert.equal(decision().canResolveReview,false)
  assert.match(decision().reason,/branch may already contain the patch/)
  assert.equal(decision().diagnostic,false)
  delete merge.interruptedMerge
  merge.status='ready'
  merge.error='Target moved'
  assert.equal(decision().title,'Merge needs attention')
  assert.equal(decision().diagnostic,false)
  assert.equal(decision().attempt,undefined)
  merge.status='shipped'
  assert.equal(decisionNotices(desk).size,0)
  merge.status='plan'
  merge.events.push({role:'owner'})
  assert.equal(decisionNotices(desk).size,0)
})

test('a stopped independent review displays the saved check and first verdict with a session link', () => {
  const stopped=item(1,'blocked',savedRun('passed'))
  stopped.run.reviewRounds.push({id:'round',head,number:0,attempts:{
    planner:[{id:'first',status:'completed',verdict:{verdict:'changes'}}],
    reviewer:[{id:'second',spawnId:23,status:'failed',error:'Fixture connection closed'}]}})
  const {desk,p}=fixture([stopped])
  const decision=projectDecisions(desk,p).items.get(1)
  assert.match(decision.title,/Independent reviewer stopped before a verdict/)
  assert.match(decision.reason,/passed required check and the orchestrator’s request for changes/)
  assert.equal(decision.attempt,23)
  assert.equal(decision.action.route,'roles/log/23')
  assert.match(inspectDecision(desk,p,stopped,{key:decision.key}).text,/Fixture connection closed/)
})

test('diagnostic preview redacts output, rejects stale confirmations and creates one linked inbox item', () => {
  const failed=item(1,'blocked',savedRun('failed'))
  failed.error='Repair limit reached.'
  const {desk,p,capture}=fixture([failed])
  const decision=projectDecisions(desk,p).items.get(1)
  assert.equal(decision.code,'check-failed')
  assert.equal(decision.check.head,head)
  assert.deepEqual(decision.check.command,['node','--test','fixture.test.js'])
  assert.match(decision.reason,/Repair round 0 of 2/)
  assert.throws(()=>createDecisionFollowup(desk,p,failed,{key:decision.key},capture),/Inspect the current diagnostic/)

  const preview=inspectDecision(desk,p,failed,{key:decision.key})
  assert.match(preview.text,/Assertion failed: expected 2, got 1/)
  assert.match(preview.text,/Reproduction/)
  assert.doesNotMatch(preview.text,/private-value|Users|TOKEN=/)
  assert.equal(preview.route,'roles/log/9')
  const created=createDecisionFollowup(desk,p,failed,preview,capture)
  assert.equal(createDecisionFollowup(desk,p,failed,preview,capture),created)
  const [source,follow]=p.items
  assert.equal(source.status,'blocked')
  assert.equal(follow.status,'inbox')
  assert.equal(follow.origin.head,head)
  assert.equal(follow.origin.diagnostic.attempt,9)
  assert.equal(follow.origin.diagnostic.route,'roles/log/9')
  assert.equal(inspectDecision(desk,p,failed,{key:decision.key}).existing,created)
  assert.deepEqual([...decisionNotices(desk).keys()],[decision.id])

  failed.run.checks[0].output='New evidence for the same commit'
  const revised=projectDecisions(desk,p).items.get(1)
  assert.equal(revised.id,decision.id)
  assert.notEqual(revised.key,decision.key)
  assert.throws(()=>createDecisionFollowup(desk,p,failed,preview,capture),/This issue changed/)
  failed.run=savedRun('failed',otherHead)
  assert.notEqual(projectDecisions(desk,p).items.get(1).id,decision.id)
})
