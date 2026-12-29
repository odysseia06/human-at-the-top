import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempDisposableSync,readdirSync} from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {Desk} from '../desk.js'

const date=days=>new Date(Date.now()-days*86400000).toISOString()
const event=(roundId,reason,days=1)=>({
  role:'owner',time:date(days),text:'private guidance',revision:{roundId,reason,workerId:1}
})
const item=(id,...events)=>({id,title:'Request '+id,details:'private details',events})
const project=(id,...items)=>({id,demo:false,items})
const requirement='Keep the selected filter after reload.'
const ref=(project,itemId,roundId)=>({project,itemId,roundId})
const a=ref('alpha',1,'r1'),b=ref('alpha',1,'r2'),c=ref('alpha',2,'r3'),d=ref('beta',1,'r1')
const update=({id,version})=>({groupId:id,version})
function fixture(t) {
  const dir=mkdtempDisposableSync(path.join(os.tmpdir(),'hatt-corrections-'))
  let desk=new Desk(dir.path)
  t.after(()=>{desk.db.close();dir.remove()})
  const all=[project('alpha',item(1,event('r1','missed',22),event('r2','regression'),event('r2','regression')),
    item(2,event('r3','mixed'),event('r4','explore'),event('r5','scope'),event('r6','unspecified'))),
    project('beta',item(1,event('r1','missed'))),
    {...project('sample',item(1,event('r1','missed'))),demo:true}]
  desk.state.projects=all
  const call=(action,data={})=>desk.handle({action,...data})
  return {all,call,save:(refs,more={})=>call('saveCorrection',{requirement,kind:'instruction',refs,...more}),
    restart(){desk.db.close();desk=new Desk(dir.path)}}
}

test('the picker includes older correction rounds but excludes sample, automatic and unclassified work',async t=>{
  const {call,all}=fixture(t)
  const events=all[0].items[0].events
  events.push({...event('auto','missed'),role:'worker'},event('future','missed',-1),
    {role:'owner',text:'legacy'},{...event('invalid','missed'),time:'invalid'})
  Object.defineProperty(events[0],'text',{get(){throw Error('read private guidance')}})
  const choices=await call('correctionChoices',{scope:'alpha'})
  assert.deepEqual(choices.map(r=>r.roundId).sort(),['r1','r2','r3'])
  assert.equal(choices.find(r=>r.roundId==='r1').title,'Request 1')
  assert.doesNotMatch(JSON.stringify(choices),/private|workerId/)
  assert.deepEqual(await call('correctionChoices',{demo:true}),[])
  assert.deepEqual(await call('correctionChoices',{scope:'sample'}),[])
  assert.equal((await call('workflowReview',{scope:'alpha'})).references.some(r=>r.roundId==='r1'),false)
  assert.deepEqual((await call('corrections')).groups,[])
})

test('only owner-linked evidence across different requests unlocks a single draft',async t=>{
  const {save,call}=fixture(t)
  await save([a,b])
  const [first]=(await call('corrections')).groups
  assert.equal(first.requests,1)
  assert.equal(first.refs.length,2)
  assert.equal(first.draft,null)
  await save([a,b,c],update(first))
  const {groups}=await call('corrections',{scope:'alpha'})
  assert.equal(groups.length,1)
  const [linked]=groups
  assert.equal(linked.requests,2)
  assert.ok(linked.draft.includes(requirement))
  assert.match(linked.draft,/verify/i)
  assert.doesNotMatch(JSON.stringify(groups),/private|Request 1|workerId/)
  await save([a,c],{...update(linked),kind:'check'})
  const [check]=(await call('corrections')).groups
  assert.match(check.draft,/regression test/i)
  await save([a],update(check))
  assert.equal((await call('corrections')).groups[0].draft,null)
})

test('request numbers and round IDs are specific to a project and combined evidence stays in All real projects',async t=>{
  const {save,call}=fixture(t)
  await save([a,d])
  const [group]=(await call('corrections')).groups
  assert.equal(group.requests,2)
  assert.ok(group.draft)
  for(const scope of ['alpha','beta','sample','missing'])
    assert.deepEqual((await call('corrections',{scope})).groups,[])
  assert.deepEqual((await call('corrections',{demo:true})).groups,[])
  await assert.rejects(save([a,c],{...update(group),scope:'alpha'}),/changed|scope/i)
  await assert.rejects(call('removeCorrection',{...update(group),scope:'beta'}),/changed|scope/i)
  assert.equal((await call('corrections')).groups[0].requests,2)
})

test('forged links and stale or duplicate edits cannot create or overwrite a correction',async t=>{
  const {save,call,all}=fixture(t)
  for(const invalid of [[],[a,a],[a,null],[ref('sample',1,'r1')],[ref('alpha',2,'r1')],
    [ref('alpha',1,'imported')],...['r4','r5','r6'].map(id=>[ref('alpha',2,id)])])
    await assert.rejects(save(invalid),/revision|link/i)
  for(const change of [{scope:'alpha',refs:[d]},{demo:true},{requirement:' '},{kind:'auto'},{requirement:'x'.repeat(241)}])
    await assert.rejects(save([a],change))
  assert.deepEqual((await call('corrections')).groups,[])
  await save([a,c])
  await assert.rejects(save([c,a]),/already/i)
  const [first]=(await call('corrections')).groups
  await save([a,b,c],{...update(first),requirement:'New wording'})
  await assert.rejects(save([a],update(first)),/changed/i)
  await assert.rejects(call('removeCorrection',update(first)),/changed/i)
  all[0].items[1].events=[]
  const [current]=(await call('corrections')).groups
  assert.equal(current.missing,1)
  assert.equal(current.draft,null)
  assert.equal(current.requirement,'New wording')
  await call('removeCorrection',update(current))
  assert.deepEqual((await call('corrections')).groups,[])
  assert.equal((await call('correctionChoices')).length,3)
})

test('local links survive restart and stay outside projects, agent settings, notifications and checkouts',async t=>{
  const root=mkdtempDisposableSync(path.join(os.tmpdir(),'hatt-evidence-'))
  t.after(()=>root.remove())
  const {all,call,save,restart}=fixture(t)
  all.splice(0)
  const dir=path.join(root.path,'repo')
  const project=await call('createProject',{path:dir})
  const id=await call('capture',{project,kind:'Bug',title:'Reload filters'})
  all[0].items[0].events.push(event('r1','missed'))
  const before=await call('view',{project})
  await save([{...ref(project,id,'r1'),note:'private marker'}])
  restart()
  const group=(await call('corrections')).groups[0]
  assert.equal(group.requirement,requirement)
  assert.doesNotMatch(JSON.stringify(group),/private/)
  const after=await call('view',{project})
  assert.deepEqual(after.library,before.library)
  assert.deepEqual(after.project.items[0].events,before.project.items[0].events)
  assert.ok(!JSON.stringify(after).includes(requirement))
  assert.deepEqual(readdirSync(dir),['.git'])
  await call('removeCorrection',update(group))
  restart()
  assert.deepEqual((await call('corrections')).groups,[])
})

test('Learning escapes owner text, links each request once and keeps draft controls out of Daybook',async t=>{
  const {createOverview}=await import('../../web/overview.js')
  const {all,call,save}=fixture(t)
  all[0].name=all[1].name='Calendar'
  all[0].items[0].title='Unsafe <img>'
  let dialog
  const view=createOverview({
    read:()=>({state:{projects:all}}),api:(op,input)=>op==='learning'?{groups:[],pairs:[],total:0}:call(op,input),
    refresh:()=>view.load('learning'),heading:String,nav:()=>'',empty:String,when:String,
    section:(s,extra='')=>s+extra,btn:(_,text)=>text,select:()=>'',modal:(title,body)=>{dialog=body},
    esc:value=>String(value).replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;').replaceAll('"','&quot;')
  })
  await save([a,b],{requirement:'Use <local> filters.'})
  await view.load('learning')
  assert.match(view.learning(),/Use &lt;local&gt; filters/)
  assert.doesNotMatch(view.learning(),/Copy draft/)
  const [group]=(await call('corrections')).groups
  await save([a,b,d],{...update(group),requirement:'Use <local> filters.'})
  await view.change({name:'learn-phase',value:'review'})
  const html=view.learning()
  const panel=html.slice(html.indexOf('Recurring corrections'),html.indexOf('Imported sessions'))
  assert.match(panel,/3 revisions across 2 requests/)
  assert.match(panel,/Copy draft/)
  assert.match(panel,/Calendar \(1\) #1/)
  assert.match(panel,/Calendar \(2\) #1/)
  assert.deepEqual([...panel.matchAll(/data-id="(\w+)" data-route="item\/1\/activity"/g)].map(m=>m[1]).sort(),['alpha','beta'])
  assert.doesNotMatch(panel,/private|<local>|Unsafe/)
  await view.action({dataset:{do:'editCorrection',id:group.id}})
  assert.match(dialog,/Unsafe &lt;img&gt;/)
  assert.doesNotMatch(dialog,/private|<img>/)
  assert.equal((dialog.match(/ checked/g)||[]).length,3)
  await view.change({name:'learnScope',value:'alpha'})
  assert.doesNotMatch(view.learning(),/Copy draft|Use &lt;local&gt;/)
  await view.change({name:'learnScope',value:'sample'})
  assert.doesNotMatch(view.learning(),/Recurring corrections|Link revisions|Copy draft/)
})
