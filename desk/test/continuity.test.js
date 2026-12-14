import {test} from 'node:test'
import assert from 'node:assert/strict'
import {applyPlan} from '../annotations.js'
import {startJournal,recordOperation} from '../continuity.js'
import {defaultsFor} from '../policy.js'
import {assemble} from '../context.js'

function fixture() {
  const worker={id:'build',version:1,type:{id:'worker',version:1,instructions:'Keep files small.'},
    model:'versioned',tool:'custom',policy:defaultsFor('worker')}
  worker.policy.context.continuity='request'
  const project={id:'project',items:[]}
  const item={id:1,title:'Handle locale changes',implementationId:'approval'}
  applyPlan(item,{design:'Keep the fallback',slices:[{id:'first',title:'Locale',criteria:'Use UTF-8'}]})
  item.approvedPlanRevision=item.planRevision
  item.run={id:'run',branch:'main',head:'base',base:'base',round:0,rounds:[]}
  const call={phase:'work',role:'worker',round:0,head:'base',config:{worker,check:['test']},prompt:'Keep the fallback.'}
  const signal=new AbortController().signal
  let reads=0
  const source={status:'completed',phase:'work',role:'worker',itemId:1,patch:'change',round:0,
    outcome:'changes needed',check:'failed'}
  const desk={log:{metadata:(project,id)=>{
    reads++
    assert.equal(project,'project')
    assert.equal(id,11)
    return source
  }}}
  const open=()=>startJournal(desk,project,item,call,signal,'locale')
  const {journal,link}=open()
  journal.request('save_note',{kind:'decision',text:'Keep locale metadata.'})
  recordOperation(journal,{op:'read',path:'README.md'})
  recordOperation(journal,{op:'test',arguments:['raw argument']},true)
  journal.record('discovery','transient snapshot',{local:true})
  source.journal=journal.snapshot()
  source.journalLink=link
  journal.close()
  Object.assign(item.run,{head:'change',round:1,rounds:[{head:'change',number:0,workerId:11}]})
  Object.assign(call,{head:'change',round:1})
  return {item,project,worker,call,source,open,reads:()=>reads}
}

test('worker handoff passes a bounded advisory summary of completed work and failed checks',()=>{
  const f=fixture()
  assert.equal(f.reads(),0)
  const {journal}=f.open()
  const {notes}=JSON.parse(journal.request('recall_notes',{}))
  assert.ok(notes.every(row=>row.scope==='previous'))
  assert.deepEqual(notes.map(n=>n.kind),['failure','failure','discovery','decision'])
  assert.match(notes[0].text,/Required check failed on change/)
  assert.doesNotMatch(JSON.stringify(notes),/transient snapshot|raw argument/)
  assert.deepEqual(journal.snapshot(),[])
  assert.equal(f.reads(),1)
  journal.close()
})

test('only the same approval, profile, checkout and completed worker can supply context',()=>{
  const mutations=[
    f=>f.item.implementationId='fresh',f=>f.item.id++,f=>f.item.run.id='other',
    f=>f.item.run.branch='other',f=>f.item.slices[0].id='other',f=>f.item.slices[0].criteria='revised',
    f=>f.call.config.check=['another-test'],f=>f.worker.version++,f=>f.worker.type.version++,
    f=>f.worker.id='new',f=>f.worker.type.id='new',f=>f.worker.policy.paths=['another/path'],
    f=>f.worker.policy.exclude=['README.md'],f=>f.worker.policy.imageId='changed',
    f=>f.worker.policy.access.test='ask',f=>f.worker.policy.context.discussion='none',
    f=>f.item.revisionNotes='selected owner note',f=>f.item.run.rounds[0].head='unrelated',
    f=>f.source.status='cancelled',f=>f.source.phase='review',f=>f.source.role='planner',
    f=>f.source.itemId++,f=>f.source.patch='stale',f=>f.source.round++,f=>f.source.outcome='invalid patch',
    f=>delete f.source.journalLink,f=>delete f.item.approvedPlanRevision,f=>delete f.item.implementationId
  ]
  for(const change of mutations) {
    const f=fixture()
    change(f)
    const {journal}=f.open()
    assert.equal(journal.stats().inherited,0,String(change))
    assert.equal(journal.restore(1536),'')
    journal.close()
  }
})

test('disabled sessions, review, reconciliation and routing cannot touch the parent journal',()=>{
  for(const change of [f=>f.worker.policy.budget.calls=0,f=>f.worker.policy.context.continuity='off',
    f=>f.call.phase='review',f=>f.call.phase='route',f=>f.call.phase='reconcile']) {
    const f=fixture()
    change(f)
    assert.deepEqual(f.open(),{})
    assert.equal(f.reads(),0)
  }
  const f=fixture()
  f.worker.policy.context.continuity='session'
  const {journal,link}=f.open()
  assert.equal(link,undefined)
  assert.equal(journal.stats().inherited,0)
  assert.equal(f.reads(),0)
  journal.close()
})

test('journal context respects exploration and window limits and never clips a note',()=>{
  const f=fixture()
  const policy=f.worker.policy
  const {journal}=f.open()
  const build=()=>assemble(f.project,f.item,{...f.call,journal},new Set(),policy,'',[])
  policy.context.explore=0
  const original=build()
  assert.doesNotMatch(original.packet,/Session journal/)
  assert.equal(journal.stats().restores,0)
  policy.context.explore=65
  const {packet,stats}=build()
  assert.ok(stats.allocated.explore<=65)
  assert.match(packet,/Session journal/)
  assert.ok(JSON.parse(packet.split('\n').at(-1)).notes.length)
  assert.equal(stats.sources[0].clipped,false)
  policy.context.window=stats.core+policy.context.reserve
  assert.equal(build().packet,original.packet)
  policy.context.window--
  assert.throws(build,/exceeds the input window/)
  journal.close()
})
