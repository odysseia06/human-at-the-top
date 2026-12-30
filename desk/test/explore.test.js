import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempDisposableSync} from 'node:fs'
import {tmpdir} from 'node:os'
import path from 'node:path'
import {Desk} from '../desk.js'

const draft={title:'Dash timing',a:'Dash on press',b:'Dash on release',
  question:'Which timing makes a dodge easier to predict?',notes:'Private observation'}
const ref=({id,version})=>({explorationId:id,version})
const choice={choice:'b',reason:'Private reason'}

async function fixture(t) {
  const dir=mkdtempDisposableSync(path.join(tmpdir(),'hatt-explore-'))
  const home=path.join(dir.path,'desk')
  let desk=new Desk(home)
  t.after(()=>{desk.db.close();dir.remove()})
  const project=await desk.handle({action:'createProject',path:path.join(dir.path,'game')})
  const call=(action,data={})=>desk.handle({action,project,...data})
  const read=async()=> (await call('explorations')).records
  const create=async()=>{
    const id=await call('createExploration',{...draft,requestId:9,...choice})
    return (await read()).find(r=>r.id===id)
  }
  const choose=async()=>{
    const row=await create()
    await call('chooseExploration',{...ref(row),...choice})
    return (await read())[0]
  }
  return {call,read,create,choose,project,get desk(){return desk},get p(){return desk.get(project)},
    restart(){desk.db.close();desk=new Desk(home)}}
}

test('drafts, choices and set-aside alternatives stay out of the queue, decisions and Learning',async t=>{
  const w=await fixture(t)
  const {call,read}=w
  const row=await w.create()
  assert.equal(row.choice,null)
  assert.ok(!row.requestId)
  assert.equal(row.question,draft.question)
  assert.equal(row.notes,draft.notes)
  await assert.rejects(call('promoteExploration',{...ref(row),...choice}),/choose/i)
  await call('chooseExploration',{...ref(row),...choice})
  const [selected]=await read()
  assert.equal(selected.choice,'b')
  assert.equal(selected.reason,choice.reason)
  await call('shelveExploration',ref(selected))
  const [saved]=await read()
  assert.equal(saved.shelved,true)
  await assert.rejects(call('promoteExploration',ref(saved)))
  await assert.rejects(call('editExploration',{...ref(saved),...draft}))
  w.restart()
  assert.deepEqual(await read(),[saved])
  await call('resumeExploration',ref(saved))
  assert.equal((await read())[0].choice,'b')
  assert.equal(w.p.next,1)
  assert.deepEqual(w.p.items,[])
  assert.equal((await call('view')).projects[0].waiting,0)
  assert.equal((await call('workspace'))[0].items.length,0)
  assert.equal((await call('learning')).total,0)
  assert.equal((await call('workflowReview')).decisions,0)
  assert.deepEqual(await call('spawns'),[])
  assert.equal(w.desk.jobs.size,0)
  assert.equal((await call('previewWorkflowExport')).quiet,true)
})

test('only distinct behaviors in the selected real project are eligible, with versioned edits and choices',async t=>{
  const w=await fixture(t)
  const {call,read}=w
  for(const invalid of [{title:' '},{question:''},{a:' '},{b:'  '+draft.a+' '},{notes:'x'.repeat(5000)}])
    await assert.rejects(call('createExploration',{...draft,...invalid}))
  const row=await w.create()
  await assert.rejects(call('chooseExploration',{...ref(row),choice:'c'}))
  const project=await call('createProject',{path:path.join(w.desk.home,'..','another')})
  assert.deepEqual(await call('explorations',{project}),{project,records:[]})
  for(const action of ['editExploration','chooseExploration','promoteExploration','shelveExploration'])
    await assert.rejects(call(action,{...ref(row),project,...draft,...choice}))
  w.desk.get(project).demo=true
  await assert.rejects(call('createExploration',{project,...draft}))
  await call('chooseExploration',{...ref(row),...choice})
  const [selected]=await read()
  await assert.rejects(call('editExploration',{...ref(row),...draft}),/changed/i)
  await call('editExploration',{...ref(selected),...draft,notes:'More observations'})
  const [updated]=await read()
  assert.equal(updated.choice,'b')
  await call('editExploration',{...ref(updated),...draft,b:'Dash twice',...choice})
  const [changed]=await read()
  assert.equal(changed.choice,null)
  assert.equal(changed.reason,'')
  await assert.rejects(call('chooseExploration',{...ref(selected),...choice}),/changed/i)
  await assert.rejects(call('promoteExploration',ref(selected)),/changed/i)
  await assert.rejects(call('promoteExploration',ref(changed)),/choose/i)
  assert.equal(w.p.next,1)
})

test('a double confirmation creates one linked inbox Feature with just the chosen behavior',async t=>{
  const w=await fixture(t)
  const selected=await w.choose()
  const {call,read}=w
  const promote=()=>call('promoteExploration',{...ref(selected),...draft,kind:'Bug',choice:'a',details:'Forged',title:'Forged'})
  const results=await Promise.allSettled([promote(),promote()])
  assert.deepEqual(results.map(r=>r.status).sort(),['fulfilled','rejected'])
  const [record]=await read()
  assert.equal(record.requestId,1)
  assert.equal(results.find(r=>r.status==='fulfilled').value,1)
  assert.equal(record.choice,'b')
  assert.equal(record.a,draft.a)
  for(const action of ['promoteExploration','chooseExploration','editExploration','shelveExploration'])
    await assert.rejects(call(action,{...ref(record),...draft,choice:'a'}))
  w.restart()
  assert.deepEqual(await read(),[record])
  const view=await call('view')
  assert.equal(view.project.items.length,1)
  const [item]=view.project.items
  assert.equal(item.explorationId,selected.id)
  assert.equal(item.status,'inbox')
  assert.equal(item.title,draft.title)
  assert.equal(item.kind,'Feature')
  assert.equal(item.details,draft.b)
  assert.deepEqual(item.slices,[])
  assert.deepEqual(item.events,[])
  assert.doesNotMatch(JSON.stringify(view),/Dash on press|Private observation|Private reason|dodge easier|Forged/)
  assert.equal(view.projects[0].waiting,1)
  assert.equal(w.p.next,2)
  assert.equal(w.desk.jobs.size,0)
  assert.equal((await call('learning')).total,0)
  await assert.rejects(call('merge',{id:1}))
  await assert.rejects(call('approve',{id:1}))
})

test('failed writes preserve the choice, live project references and next request number',async t=>{
  const w=await fixture(t)
  const selected=await w.choose()
  const {p,desk}=w
  const seq=desk.state.seq
  desk.db.exec("CREATE TEMP TRIGGER refuse BEFORE INSERT ON desk BEGIN SELECT RAISE(ABORT,'write failed'); END")
  await assert.rejects(w.create(),/write failed/)
  await assert.rejects(w.call('chooseExploration',{...ref(selected),choice:'a'}),/write failed/)
  await assert.rejects(w.call('promoteExploration',ref(selected)),/write failed/)
  assert.equal(w.p,p)
  assert.equal(p.next,1)
  assert.equal(p.items.length,0)
  assert.equal(desk.state.seq,seq)
  assert.deepEqual(await w.read(),[selected])
  desk.db.exec('DROP TRIGGER refuse')
  desk.save()
  w.restart()
  assert.deepEqual(await w.read(),[selected])
  assert.equal(w.p.next,1)
  const live=w.p
  assert.equal(await w.call('promoteExploration',ref(selected)),1)
  assert.equal(live,w.p)
  assert.equal(live.items.length,1)
})

test('comparison and handoff escape owner text and pin the preview to the exact saved choice',async t=>{
  const {createExplore}=await import('../../web/explore.js')
  const w=await fixture(t)
  const id=await w.call('createExploration',{...draft,b:'Release <dash>',title:'A <test>'})
  const esc=v=>String(v).replaceAll('<','&lt;').replaceAll('>','&gt;')
  let modal
  const explore=createExplore({esc,btn:(op,label)=>op+' '+label,nav:(route,label)=>'#'+route+' '+esc(label),
    modal:(title,body)=>{modal=body},section:String,heading:esc,when:String,empty:String,area:String,field:String})
  const before=await w.call('explorations')
  assert.match(explore.render(before),/A &lt;test&gt;/)
  const comparison=explore.render(before,id)
  assert.match(comparison,/Release &lt;dash&gt;/)
  assert.match(comparison,/Choose A/)
  assert.doesNotMatch(comparison,/promoteExploration|<dash>|<test>/)
  await w.call('chooseExploration',{...ref(before.records[0]),...choice})
  const data=await w.call('explorations')
  assert.match(explore.render(data,id),/promoteExploration/)
  explore.action({dataset:{do:'promoteExploration'}},data,id)
  assert.match(modal,/Release &lt;dash&gt;/)
  assert.match(modal,/name="version" value="2"/)
  assert.ok(modal.includes(w.project)&&modal.includes(id))
  assert.doesNotMatch(modal,/Private reason|Dash on press|Private observation|dodge easier|<dash>/)
  await w.call('promoteExploration',ref(data.records[0]))
  const linked=explore.render(await w.call('explorations'),id)
  assert.match(linked,/#item\/1\/plan/)
  assert.doesNotMatch(linked,/chooseExploration|editExploration|promoteExploration/)
})
