import assert from 'node:assert/strict'
import {spawnSync} from 'node:child_process'
import {mkdtempDisposableSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import path from 'node:path'
import test from 'node:test'
import {defaults} from '../agents.js'
import {applyPlan} from '../annotations.js'
import {Desk} from '../desk.js'
import {mutatePlaytest,seedPlaytests} from '../playtests.js'
import {captureShipment,shipmentCoverage} from '../shipment.js'
import {criterionRecord,criterionView} from '../criteria.js'
import {nodeResults} from '../test-results.js'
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

test('an extensionless file selected without matching tests is never a named result, before or after merge',t=>{
  const dir=mkdtempDisposableSync(path.join(tmpdir(),'hatt-empty-filter-'))
  t.after(()=>dir.remove())
  writeFileSync(path.join(dir.path,'checks'),"require('node:test').test('unit',()=>{throw Error('must not run')})")
  const env={...process.env,NO_COLOR:'1'}
  delete env.NODE_TEST_CONTEXT
  for(const reporter of ['spec','tap']) {
    const command=['--test','--test-reporter='+reporter,'--test-name-pattern=nomatch','checks']
    const child=spawnSync(process.execPath,command,{cwd:dir.path,env,encoding:'utf8',timeout:30000})
    assert.equal(child.status,0,child.stderr)
    const {view,check,ship}=fixture()
    check.testResults=nodeResults({stdout:child.stdout,files:reporter==='spec'?['checks']:[]})
    assert.equal(check.testResults.reports[0].fileEntry,true)
    assert.deepEqual(view().active.choices,[])
    ship()
    assert.deepEqual(view().shipped[0].choices,[])
  }
})

test('old reports exclude file operands and duplicated names even with distinct result positions',()=>{
  const {view,check}=fixture()
  check.command=['node','--test','./checks']
  check.testResults.reports[0].names=['checks','works','works','unique'].map(name=>({name,status:'passed'}))
  assert.deepEqual(view().active.choices.map(c=>c.name),['unique','unexpected'])
})

test('both Node name-filter syntaxes preserve a selected named result',()=>{
  for(const filter of [['--test-name-pattern','works'],['--test-name-pattern=works']]) {
    const {view,check,ship}=fixture()
    check.command=['node','--test','--test-reporter','tap',...filter,'test.cjs']
    const stdout='✔ works (1ms)\nℹ tests 1\nℹ suites 0\nℹ pass 1\nℹ fail 0\nℹ cancelled 0\nℹ skipped 0\nℹ todo 0\nℹ duration_ms 1'
    check.testResults=nodeResults({stdout,files:['test.cjs']},check.command)
    assert.equal(check.testResults.reports[0].fileEntry,false)
    assert.equal(view().active.choices[0].name,'works')
    ship()
    assert.equal(view().shipped[0].choices[0].name,'works')
  }
})

test('a repeated name outside the retention limit still makes the first result ambiguous',()=>{
  const {view,check}=fixture()
  const lines=Array.from({length:41},(_,i)=>'✔ '+(i%40?'test '+i:'works')+' (1ms)')
  lines.push('ℹ tests 41','ℹ suites 0','ℹ pass 41','ℹ fail 0','ℹ cancelled 0','ℹ skipped 0','ℹ todo 0','ℹ duration_ms 10')
  check.testResults=nodeResults({stdout:lines.join('\n')})
  assert.equal(check.testResults.reports[0].names.length,40)
  assert.equal(view().active.choices.length,39)
  assert.ok(!view().active.choices.some(c=>c.name==='works'))
})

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
