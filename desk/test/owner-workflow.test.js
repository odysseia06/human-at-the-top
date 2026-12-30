import test from 'node:test'
import {requiresMxc} from './mxc.js'
import assert from 'node:assert/strict'
import {appendFileSync,mkdtempDisposableSync} from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {setTimeout as delay} from 'node:timers/promises'
import {Desk} from '../desk.js'
import {setupSample} from '../sample.js'
import {revision} from '../process.js'
import {shipmentCoverage} from '../shipment.js'

test('owner handoff withdraws approval and preserves both rounds on the shipped slice',requiresMxc,async t=>{
  const home=mkdtempDisposableSync(path.join(os.tmpdir(),'hatt-owner-'))
  const state=path.join(home.path,'state')
  const repo=path.join(home.path,'fixture')
  const calls=[]
  const plan={design:'Report daily counts',slices:[{title:'Count entries',criteria:'Show zero for empty days.'}]}
  const agent=async ({phase,role,dir,prompt,packet})=>{
    calls.push({phase,role,text:prompt+'\n'+packet})
    if(phase==='plan')return {text:JSON.stringify({...plan,design:'Report the daily count in the title',reply:'Updated the design.'})}
    if(phase==='work') {
      appendFileSync(path.join(dir,'daybook.mjs'),'// fixture edit '+calls.length+'\n')
      return {text:'Updated the journal.'}
    }
    return {text:JSON.stringify({verdict:'approve',summary:'Count meets the criterion.',findings:[]})}
  }
  let desk=new Desk(state,agent)
  t.after(()=>{ desk.db.close();home.remove() })
  await setupSample(repo)
  const project=await desk.handle({action:'connect',path:repo})
  const request=()=>desk.get(project).items[0]
  const call=(action,options={})=>desk.handle({action,project,id:1,...options})
  async function settle(status) {
    for(let n=0;desk.jobs.size && n<480;n++)await delay(80)
    assert.equal(request().status,status,request().error)
    assert.equal(desk.jobs.size,0)
  }
  await call('settings',{config:{...desk.get(project).config,repairs:1,check:[process.execPath,'-e',"console.log('Count verified')"]}})
  await call('capture',{title:'Daybook counts',kind:'Feature'})
  await call('edit',plan)
  const version=request().planRevision
  const anchor={kind:'plan',version,field:'design',start:1,end:1}
  const design=await call('annotationSave',{anchor,body:'Selected design detail'})
  await call('annotationSave',{anchor,body:'Private plan draft'})
  await call('plan',{selection:{version,annotationIds:[design],annotationRevisions:[1]}})
  await settle('plan')
  assert.match(calls[0].text,/Selected design detail/)
  assert.equal(request().planVersions.length,2)
  const snapshot=JSON.stringify([request().design,request().slices,desk.get(project).config])
  await call('approve',{snapshot})
  await settle('ready')
  const {patch}=await call('annotationContext',{target:'diff'})
  const {run,base,head}=patch
  const {file,line}=patch.rows.find(row=>row.text.startsWith('+// fixture edit')).head
  const diff={kind:'diff',run,base,head,file,side:'head',start:line,end:line}
  const chosen=await call('annotationSave',{anchor:diff,body:'Selected implementation detail'})
  const other=await call('annotationSave',{anchor:diff,body:'Private implementation draft'})
  const follow=await call('annotationFollowup',{annotationId:chosen,revision:1})
  assert.equal(await call('annotationFollowup',{annotationId:chosen,revision:1}),follow)
  assert.equal(desk.get(project).items.length,2)
  assert.equal(desk.get(project).items[1].origin.head,head)
  desk.db.close()
  desk=new Desk(state,agent)
  const selection={run,head,annotationIds:[chosen],annotationRevisions:[1]}
  await call('mode',{mode:'paused'})
  const round=request().run.rounds.at(-1)
  assert.equal(await call('revisionComparison'),null)
  await call('resolveReview',{head,selection})
  assert.deepEqual(request().events.at(-1).revision,{roundId:round.id,workerId:round.workerId,reason:'unspecified'})
  await settle('queued')
  assert.equal((await call('revisionComparison')).pending,true)
  await assert.rejects(call('merge',{head}),/changed/)
  await call('mode',{mode:'active'})
  await settle('ready')
  const revised=request().run
  assert.notEqual(revised.head,head)
  const comparison=await call('revisionComparison',{from:base,head:base,dir:repo})
  assert.deepEqual([comparison.from,comparison.head],[head,revised.head])
  assert.deepEqual(comparison.notes.map(n=>n.body),['Selected implementation detail'])
  assert.doesNotMatch(JSON.stringify(comparison),/Private implementation draft/)
  assert.match(comparison.patch,/\+\/\/ fixture edit 5/)
  const target={runId:revised.id,base,head:revised.head}
  await assert.rejects(call('diff',{...target,head}),/stale/)
  await assert.rejects(call('merge',{...target,runId:'changed'}),/stale/)
  assert.equal(request().status,'ready')
  assert.match(await call('diff',target),/\+\/\/ fixture edit 5/)
  assert.deepEqual(revised.checks.map(check=>check.head),[head,revised.head])
  assert.deepEqual(calls.map(c=>c.role),['planner','worker','planner','reviewer','worker','planner','reviewer'])
  assert.match(calls[4].text,/Selected implementation detail/)
  assert.doesNotMatch(JSON.stringify(calls),/Private plan draft|Private implementation draft/)
  assert.doesNotMatch(JSON.stringify(calls.filter(c=>c.phase==='review')),/Selected implementation detail|Selected design detail/)
  const notes=(await call('annotationContext',{target:'diff'})).notes
  assert.ok(notes.every(n=>!n.current))
  assert.equal(notes.find(n=>n.id===other).uses.length,0)
  await assert.rejects(call('resolveReview',{head:revised.head,guidance:'Again'}),/repair limit/)
  await assert.rejects(call('merge',{head}),/stale/)
  assert.equal(await revision(repo),base)
  await call('merge',{head:revised.head,tryout:true})
  await settle('shipped')
  assert.deepEqual(await call('revisionComparison'),comparison)
  assert.equal(request().playtests[0].head,revised.head)
  const coverage=await shipmentCoverage(desk.get(project),{base,head:revised.head})
  assert.equal(coverage.status,'matched')
  const saved=coverage.slices[0].evidence
  assert.equal(saved.planRevisionId,request().planRevision)
  assert.equal(saved.rounds.length,2)
  assert.match(saved.rounds[0].ownerDecision,/selected owner notes/)
  await call('playtest',{outcome:'accepted'})
  await assert.rejects(call('playtest',{outcome:'changes',note:'Should not overwrite'}),/checklist/)
  assert.deepEqual(saved.rounds.map(r=>r.reviews.length),[2,2])
  assert.match(saved.checks[1].output,/Count verified/)
})
