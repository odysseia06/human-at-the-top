import assert from 'node:assert/strict'
import {mkdtempDisposableSync} from 'node:fs'
import {tmpdir} from 'node:os'
import path from 'node:path'
import test from 'node:test'
import {defaults} from '../agents.js'
import {applyPlan} from '../annotations.js'
import {Desk} from '../desk.js'
import {mutatePlaytest,seedPlaytests} from '../playtests.js'
import {captureShipment,shipmentCoverage} from '../shipment.js'
import {criterionRecord,criterionView} from '../criteria.js'
import {renderCriteria} from '../../web/criteria.js'

function fixture() {
  const head='b'.repeat(40),base='a'.repeat(40)
  const check={id:'check',head,status:'passed',testResults:{reports:[{names:[
    {name:'<singular>',status:'passed'},{name:'empty',status:'skipped'},
    {name:'a.test.js',status:'passed'},{name:'later',status:'todo'}
  ]},{names:[{name:'unexpected',status:'failed'}]}]}}
  const run={id:'run',base,head,checks:[{...check,id:'old',head:base},check],rounds:[],reviews:[]}
  const item={id:1,title:'Count',status:'ready',events:[],run}
  applyPlan(item,{design:'Counts',slices:[{id:'slice',title:'Count',criteria:'Singular\r\n\nPlural\nPlural'}]})
  item.approvedPlanRevision=item.planRevision
  const p={id:'project',items:[item]}
  const view=()=>criterionView(p,item)
  const add=input=>{
    const record=criterionRecord(p,item,input)
    ;(item.criterionEvidence??=[]).push(record)
    return record
  }
  const ship=()=>{
    const slice=item.slices[0]
    slice.shipped={head,base,check:check.status}
    captureShipment(p,item,slice)
    seedPlaytests(item)
    item.status='shipped'
    return slice
  }
  return {item,p,view,add,ship,check,run}
}

function input(section,index,source,fields={}) {
  const {line,text,current}=section.rows[index]
  return {target:section.target,line,text,previous:current?.id??null,source,...fields}
}

test('a passing suite leaves every approved line unlinked until the owner chooses a specific test',()=>{
  const {view,add,item,run}=fixture()
  const section=view().active
  assert.deepEqual(section.rows.map(r=>[r.line,r.text]),[[1,'Singular'],[3,'Plural'],[4,'Plural']])
  assert.ok(section.rows.every(r=>!r.current))
  assert.deepEqual(section.choices.map(c=>c.key),['test:0:0','test:1:0'])
  const before=structuredClone(run)
  const picked=input(section,1,'test:0:0',{name:'Forged',status:'failed'})
  const link=add(picked)
  assert.equal(link.name,'<singular>')
  assert.equal(link.status,'passed')
  assert.equal(link.head,run.head)
  assert.equal(view().active.rows[1].current.id,link.id)
  assert.equal(view().active.rows[2].current,null)
  assert.equal(view().active.rows[1].current.checkId,'check')
  assert.throws(()=>add(picked),/changed/)
  for(const key of ['test:0:1','test:0:2','test:0:3','test:2:0','playtest:fake'])
    assert.throws(()=>add(input(section,0,key)),/available/)
  assert.deepEqual(run,before)
  assert.equal(item.status,'ready')
  assert.equal(item.tryout,undefined)
})

test('stale forms cannot cross a plan, request, run, check, slice, line or shipment boundary',()=>{
  const {view,add,ship,item,p}=fixture()
  const selected=input(view().active,0,'test:0:0')
  for(const key of Object.keys(selected.target))
    assert.throws(()=>add({...selected,target:{...selected.target,[key]:'other'}}),/changed/)
  for(const patch of [{line:2},{text:'edited'},{previous:'unknown'}])
    assert.throws(()=>add({...selected,...patch}),/changed/)
  item.status='running'
  assert.throws(()=>add(selected),/changed/)
  item.status='ready'
  item.slices[0].criteria='Different intent'
  assert.equal(view().active,null)
  item.slices[0].criteria='Singular\r\n\nPlural\nPlural'
  ship()
  assert.throws(()=>add(selected),/changed/)
  assert.equal(view().active,null)
  item.slices.push({id:'new',title:'Other',criteria:'Other'})
  item.status='blocked'
  assert.equal(view().active,null)
  assert.throws(()=>criterionRecord({...p,id:'elsewhere'},item,input(view().shipped[0],0,'test:0:0')),/changed/)
})

test('a revision or a fresh run retains the original evidence without carrying a verdict forward',()=>{
  const {view,add,run,check,item}=fixture()
  const original=add(input(view().active,0,'test:0:0'))
  const previous=structuredClone(view().active)
  run.id='other'
  assert.equal(view().active.rows[0].current,null)
  assert.throws(()=>add(input(previous,1,'test:0:0')),/changed/)
  run.head='c'.repeat(40)
  assert.deepEqual(view().active.choices,[])
  const row=view().active.rows[0]
  assert.equal(row.current,null)
  assert.equal(row.earlier[0].head,original.head)
  assert.throws(()=>add(input(view().active,0,'test:0:0')),/available/)
  const gap=add(input(view().active,0,'gap',{note:'Verify translations'}))
  const manual=add(input(view().active,0,'manual',{build:'Build 4',observed:'Saw one entry'}))
  assert.deepEqual(view().active.rows[0].earlier.map(r=>r.id),[gap.id,original.id])
  assert.equal(view().active.rows[0].current.build,'Build 4')
  assert.equal(manual.head,run.head)
  assert.throws(()=>add(input(view().active,2,'manual',{observed:'Missing build'})))
  assert.throws(()=>add(input(view().active,2,'gap',{note:' '})))
  item.run=null
  assert.equal(view().archived.length,3)
  assert.equal(check.head,original.head)
})

test('a replacement check, a failed result and a changed plan keep their own identities',()=>{
  const {item,view,run,add,check}=fixture()
  const old=view().active
  add(input(old,0,'test:0:0'))
  run.checks.push({...check,id:'later',status:'failed'})
  item.status='blocked'
  assert.equal(view().active.rows[0].current,null)
  assert.throws(()=>add(input(old,1,'test:0:0')),/changed/)
  const failure=add(input(view().active,0,'test:1:0'))
  assert.equal(failure.status,'failed')
  assert.equal(failure.checkId,'later')
  assert.equal(item.status,'blocked')
  applyPlan(item,{design:'New',slices:[{id:'slice',title:'New',criteria:'Singular'}]})
  assert.equal(view().active,null)
  assert.equal(view().archived.length,2)
})

test('shipped evidence uses the saved check and only the latest manual playtest on that slice',async()=>{
  const {item,p,view,add,ship,check}=fixture()
  const original=add(input(view().active,0,'test:0:0'))
  const slice=ship()
  const merged=structuredClone(slice.shipped)
  check.testResults.reports[0].names=[]
  item.run=null
  item.slices[0].criteria='New text'
  const section=()=>view().shipped[0]
  assert.equal(section().rows[0].current.id,original.id)
  assert.equal(section().choices[0].name,'<singular>')
  const record=test=>mutatePlaytest(p,item,{mode:'record',testId:test.id,head:test.head,
    status:'passed',build:'1.0',steps:'Run',observed:'Saw one entry'}).test
  const first=record(item.playtests[0])
  item.playtests.push({...first,id:'other',rowId:'other',sliceId:'elsewhere'})
  assert.throws(()=>add(input(section(),0,'playtest:other')),/available/)
  const selected=input(section(),1,'playtest:'+first.id)
  const manual=add({...selected,observed:'Forged'})
  assert.equal(manual.observed,'Saw one entry')
  assert.equal(manual.build,'1.0')
  const next=record(first)
  assert.equal(section().rows[1].current,null)
  assert.equal(section().rows[1].earlier[0].id,manual.id)
  assert.throws(()=>add(selected),/available|changed/)
  add(input(section(),1,'playtest:'+next.id))
  assert.deepEqual(slice.shipped,merged)
  const coverage=await shipmentCoverage({...p,path:'/missing-fixture-directory'},slice.shipped)
  assert.equal(coverage.slices[0].criteriaView.rows[1].current.playtestId,next.id)
  delete slice.shipped.evidence
  assert.deepEqual(view().shipped,[])
})

test('criterion links survive restart and a rejected save cannot leak into later writes',async t=>{
  const dir=mkdtempDisposableSync(path.join(tmpdir(),'hatt-criteria-'))
  let desk=new Desk(dir.path,()=>assert.fail('Unexpected agent call'))
  t.after(()=>{desk.db.close();dir.remove()})
  const {p,item,view}=fixture()
  Object.assign(p,{path:dir.path,config:defaults(),mode:'paused',readings:[],next:2})
  desk.state.projects.push(p)
  desk.save()
  const save=entry=>desk.handle({action:'criterionLink',id:1,project:p.id,...entry})
  const selected=input(view().active,0,'test:0:0')
  const write=desk.writeState
  desk.writeState=()=>{throw Error('Disk full')}
  await assert.rejects(save(selected),/Disk full/)
  desk.writeState=write
  assert.equal(item.criterionEvidence,undefined)
  await save(input(view().active,2,'gap',{note:'Inspect labels'}))
  desk.db.close()
  desk=new Desk(dir.path,()=>assert.fail('Unexpected agent call'))
  const state=await desk.handle({action:'view',project:p.id,criteriaFor:1})
  const saved=state.project.items[0]
  assert.equal(saved.criteriaView.active.rows[0].current,null)
  assert.equal(saved.criteriaView.active.rows[2].current.note,'Inspect labels')
  assert.deepEqual(saved.events,[])
  assert.equal(saved.status,'ready')
})

test('the read-only view escapes owner notes and test names and shows gaps and history',()=>{
  const {view,add}=fixture()
  add(input(view().active,0,'test:0:0'))
  add(input(view().active,1,'gap',{note:'<missing>'}))
  add(input(view().active,1,'manual',{build:'1.2',observed:'<observed>'}))
  const html=renderCriteria(view().active,{esc:s=>String(s).replaceAll('<','&lt;'),short:s=>s.slice(0,8)})
  assert.match(html,/&lt;singular>/)
  assert.match(html,/&lt;observed>/)
  assert.match(html,/&lt;missing>/)
  assert.match(html,/Earlier evidence/)
  assert.match(html,/Previous gap/)
  assert.match(html,/No evidence linked/)
  assert.doesNotMatch(html,/<button|<observed>|<missing>|<singular>/)
})
