import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempDisposableSync,readdirSync} from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {Desk} from '../desk.js'

const start=Date.UTC(2026,3,10,12),day=86400000
const at=days=>new Date(start+days*day).toISOString()
const request=(id,end,extra={})=>({id,kind:'Bug',title:'Private title',details:'Private details',
  created:at(end-.25),status:'shipped',slices:[{shipped:{time:at(end)}}],events:[],...extra})
const missed=roundId=>({role:'owner',time:at(-2),text:'Private guidance',revision:{roundId,reason:'missed'}})
const revision=(project,itemId)=>({project,itemId,roundId:'a'})
const requirement='Keep filters after a reload.'
const edit=({id,version})=>({trialId:id,version})
const review=(trial,labels={},verdict='')=>({...edit(trial),verdict,
  labels:[...trial.before,...trial.during].map(r=>({itemId:r.itemId,label:labels[r.itemId]??r.label}))})

async function fixture(t) {
  t.mock.timers.enable({apis:['Date'],now:start})
  const dir=mkdtempDisposableSync(path.join(os.tmpdir(),'hatt-trial-'))
  const home=path.join(dir.path,'desk'),repo=path.join(dir.path,'app')
  let desk=new Desk(home)
  t.after(()=>{desk.db.close();dir.remove()})
  const call=(action,data={})=>desk.handle({action,...data})
  const project=await call('createProject',{path:repo})
  const p=desk.get(project)
  p.items=[request(1,-20),request(2,-3,{events:[missed('a'),missed('b')]}),
    request(3,-2,{events:[missed('a')]}),request(4,-1),
    request(5,-.5,{kind:'Feature'}),request(6,-.25,{status:'cancelled'}),
    request(7,1,{created:at(-.1),status:'running'})]
  p.next=8
  const refs=[revision(project,2),revision(project,3)]
  await call('saveCorrection',{requirement,kind:'instruction',refs})
  const [g]=(await call('corrections')).groups
  const group={groupId:g.id,version:g.version}
  return {get desk(){return desk},call,p,repo,project,group,refs,get:id=>desk.get(id),
    begin:(change={})=>call('startWorkflowTrial',{...group,target:project,kind:'Bug',...change}),
    view:(opts={})=>call('workflowTrials',opts),
    add:(...items)=>{p.items.push(...items);p.next+=items.length},
    restart(){desk.db.close();desk=new Desk(home)}}
}

test('only a current linked draft and one represented real project and type can start a trial',async t=>{
  const {begin,call,project,group,refs,view}=await fixture(t)
  assert.deepEqual((await view()).history,[])
  assert.equal((await view()).active,null)
  for(const change of [{version:0},{groupId:'missing'},{target:'another'},{kind:'Feature'},{scope:'another'},{demo:true}])
    await assert.rejects(begin(change))
  assert.equal((await view()).active,null)
  await call('saveCorrection',{...group,requirement,kind:'instruction',refs:[refs[0]]})
  await assert.rejects(begin({version:2}),/draft/i)
  await call('saveCorrection',{...group,version:2,requirement,kind:'instruction',refs})
  await begin({version:3,started:1,draft:'forged',verdict:'kept'})
  const {active}=await view({scope:project})
  assert.ok(active.draft.includes(requirement))
  assert.equal(active.started,start)
  assert.equal(active.until,start+7*day)
  assert.equal(active.verdict,'')
  await assert.rejects(begin({version:3}),/open/i)
  assert.equal((await view({scope:'elsewhere'})).active,null)
  assert.equal((await view({demo:true})).active,null)
})

test('counts complete requests once, stops at the third new shipment and never infers recurrence from a reason',async t=>{
  const {begin,p,add,view}=await fixture(t)
  await begin()
  const first=(await view()).active
  assert.deepEqual(first.before.map(r=>[r.itemId,r.label]),[[2,'affected'],[3,'affected'],[4,'']])
  assert.deepEqual(first.during,[])
  assert.doesNotMatch(JSON.stringify(first),/Private/)
  p.items[6].status='shipped'
  add(request(8,5),request(9,2,{events:[missed('new')]}),request(10,1,{kind:'Idea'}),
    request(11,3,{created:at(.5),slices:[{shipped:{time:at(1)}},{shipped:{time:at(3)}}]}),
    request(12,1,{status:'running'}),request(13,4),request(14,2,{slices:[{shipped:{time:'bad'}}]}),
    request(15,2,{slices:[{shipped:{time:at(2)}},{}]}),request(16,1,{created:at(-1)}))
  t.mock.timers.tick(2*day)
  const second=(await view()).active
  assert.equal(second.ready,false)
  assert.deepEqual(second.during.map(r=>[r.itemId,r.label]),[[9,'']])
  t.mock.timers.tick(4*day)
  const third=(await view()).active
  assert.equal(third.ready,true)
  assert.deepEqual(third.during.map(r=>r.itemId),[9,11,13])
})

test('the deadline excludes later work, a quiet trial awaits a verdict and closing it never invents a result',async t=>{
  const {begin,add,view,call}=await fixture(t)
  await begin()
  add(request(8,7),request(9,8))
  t.mock.timers.tick(7*day-1)
  assert.equal((await view()).active.ready,false)
  t.mock.timers.tick(1)
  const {active}=await view()
  assert.equal(active.ready,true)
  assert.deepEqual(active.during,[])
  assert.equal(active.verdict,'')
  await call('reviewWorkflowTrial',review(active,{},'dismissed'))
  t.mock.timers.tick(day)
  const result=await view()
  assert.equal(result.active,null)
  assert.equal(result.history[0].verdict,'dismissed')
  assert.deepEqual(result.history[0].during,[])
})

test('stale, duplicate or invented observations cannot close a trial or overwrite a newer review',async t=>{
  const {begin,view,call,add}=await fixture(t)
  await begin()
  const first=(await view()).active
  add(request(8,1))
  t.mock.timers.tick(day)
  await assert.rejects(call('reviewWorkflowTrial',review(first,{},'kept')),/changed/i)
  const {active}=await view()
  const data=review(active)
  for(const change of [{verdict:'auto'},{scope:'wrong'},{version:100},{labels:[]},
    {labels:[...data.labels.slice(1),data.labels[1]]},{labels:[...data.labels.slice(1),{itemId:55,label:'clear'}]},
    {labels:review(active,{8:'fake'}).labels}])
    await assert.rejects(call('reviewWorkflowTrial',{...data,...change}))
  await call('reviewWorkflowTrial',review(active,{4:'clear',8:'affected'}))
  await assert.rejects(call('reviewWorkflowTrial',review(active,{},'kept')),/changed/i)
  assert.equal((await view()).active.during[0].label,'affected')
})

test('a frozen draft, labels and all four verdicts survive restart and link removal without changing agent input',async t=>{
  const {call,begin,view,restart,repo,project,group}=await fixture(t)
  for(const verdict of ['dropped','tried','dismissed','kept']) {
    await begin()
    const {active}=await view()
    const data=review(active,{4:'clear'},verdict)
    await call('reviewWorkflowTrial',data)
    await assert.rejects(call('reviewWorkflowTrial',data))
  }
  await call('removeCorrection',group)
  restart()
  const {history}=await view()
  assert.deepEqual(history.map(r=>r.verdict),['kept','dismissed','tried','dropped'])
  assert.ok(history.every(r=>r.draft.includes(requirement)&&r.before[2].label==='clear'))
  assert.ok(!JSON.stringify(await call('view',{project})).includes(requirement))
  assert.deepEqual(readdirSync(repo),['.git'])
  await assert.rejects(call('removeWorkflowTrial',{...edit(history[0]),scope:'other'}))
  await call('removeWorkflowTrial',edit(history[0]))
  restart()
  assert.equal((await view()).history.length,3)
})

test('a cross-project draft and trial are only visible in the all-project view',async t=>{
  const {call,begin,view,refs,group,project,repo,get}=await fixture(t)
  const second=await call('createProject',{path:path.join(path.dirname(repo),'second')})
  const id=await call('capture',{project:second,kind:'Bug',title:'Second project'})
  get(second).items[0].events.push(missed('a'))
  await call('saveCorrection',{...group,requirement,kind:'check',refs:[refs[0],revision(second,id)]})
  await begin({version:2})
  assert.equal((await view()).active.before.length,3)
  for(const scope of [project,second]){
    assert.equal((await view({scope})).active,null)
    await assert.rejects(call('reviewWorkflowTrial',{...review((await view()).active,{},'kept'),scope}))
  }
})

test('Learning distinguishes unlabeled work, shows quiet periods and refreshes once at the deadline',async t=>{
  const {createOverview}=await import('../../web/overview.js')
  const {call,begin,view,project,p}=await fixture(t)
  for(const item of p.items)for(const e of item.events)e.time=at(-10)
  let dialog
  const page=createOverview({
    read:()=>({state:{projects:[p,{id:'sample',name:'Daybook',demo:true}]}}),
    api:(op,input)=>call(op,input),refresh:()=>page.load('learning'),
    heading:String,nav:()=>'',empty:String,when:String,esc:String,
    section:(s,extra='')=>s+extra,btn:(_,text)=>text,
    select:(label,name,options)=>label+' '+Object.values(options).join(' '),
    modal:(title,body)=>{dialog=body}
  })
  await page.load('learning')
  assert.match(page.learning(),/Start trial/)
  await begin()
  await page.load('learning')
  const active=(await view()).active
  const html=page.learning()
  assert.match(html,/2 of 3 affected/)
  assert.match(html,/1 unlabeled/)
  assert.match(html,/No comparable requests/)
  assert.doesNotMatch(html,/Start trial|Private|0 of 0/)
  assert.ok(html.includes('data-id="'+project+'" data-route="item/4/activity"'))
  await page.action({dataset:{do:'reviewWorkflowTrial',id:active.id}})
  assert.match(dialog,/Tried.*Kept.*Dropped.*Dismissed/s)
  assert.doesNotMatch(dialog,/Private/)
  t.mock.timers.tick(7*day)
  assert.equal(page.learningExpired(),true)
  await page.load('learning')
  assert.equal(page.learningExpired(),false)
  assert.match(page.learning(),/Ready for verdict/)
  assert.match(page.learning(),/Seven days elapsed/)
  await call('reviewWorkflowTrial',review(active,{2:'',3:''},'tried'))
  await page.load('learning')
  assert.match(page.learning(),/Tried/)
  assert.match(page.learning(),/3 requests · all unlabeled/)
  assert.doesNotMatch(page.learning(),/0 of 3 affected/)
  assert.match(page.learning(),/Start trial/)
  await page.change({name:'learnScope',value:'sample'})
  assert.doesNotMatch(page.learning(),/Tried|Workflow trials|Start trial|Keep filters/)
})

test('a new project with no baseline can save progress, edit its source and resume without changing the trial',async t=>{
  const {call,begin,p,add,group,refs,view,restart}=await fixture(t)
  for(const item of p.items)item.status='inbox'
  await begin()
  const {active}=await view()
  assert.deepEqual(active.before,[])
  assert.deepEqual(active.during,[])
  await assert.rejects(call('removeWorkflowTrial',edit(active)),/verdict/)
  add(request(8,1))
  t.mock.timers.tick(day)
  await call('reviewWorkflowTrial',review((await view()).active,{8:'clear'}))
  await call('saveCorrection',{...group,requirement:'Different behavior.',kind:'check',refs})
  restart()
  const saved=(await view()).active
  assert.equal(saved.draft,active.draft)
  assert.equal(saved.during[0].label,'clear')
  assert.equal(saved.until,active.until)
  assert.equal(saved.ready,false)
  t.mock.timers.tick(6*day)
  assert.equal((await view()).active.ready,true)
})

test('a rejected verdict or correction removal never becomes visible or persists on a later save',async t=>{
  const w=await fixture(t)
  await w.begin()
  const {active}=await w.view()
  const seq=w.desk.state.seq
  w.desk.db.exec(`CREATE TEMP TRIGGER refuse BEFORE INSERT ON desk
    BEGIN SELECT RAISE(ABORT,'desk write failed'); END`)
  await assert.rejects(w.call('reviewWorkflowTrial',review(active,{},'kept')),/desk write failed/)
  await assert.rejects(w.call('removeCorrection',w.group),/desk write failed/)
  assert.deepEqual((await w.view()).active,active)
  assert.equal((await w.call('corrections')).groups.length,1)
  assert.equal(w.desk.state.seq,seq)
  w.desk.db.exec('DROP TRIGGER refuse')
  w.desk.save()
  w.restart()
  assert.deepEqual((await w.view()).active,active)
  assert.equal((await w.call('corrections')).groups.length,1)
})
