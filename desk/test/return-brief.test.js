import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync, rmSync, writeFileSync, renameSync} from 'node:fs'
import {tmpdir} from 'node:os'
import path from 'node:path'
import {git, revision} from '../process.js'
import {Desk} from '../desk.js'
import {captureShipment} from '../shipment.js'
import {returnBrief} from '../return-brief.js'
import {renderReturnBrief} from '../../web/return-brief.js'

const time='2026-12-30T14:00:00.000Z'
const missing='a'.repeat(40)
const esc=value=>String(value??'').replaceAll('<','&lt;').replaceAll('>','&gt;')
const render=data=>renderReturnBrief(data,{
  esc,short:value=>value?.slice(0,8),when:esc,nav:(dest,text)=>'#'+dest+' '+esc(text)
})

async function fixture(t) {
  const dir=mkdtempSync(path.join(tmpdir(),'hatt-return-'))
  t.after(()=>rmSync(dir,{recursive:true,force:true}))
  await git(dir,['init','-q'])
  const write=(name,text)=>writeFileSync(path.join(dir,name),text)
  async function commit(title) {
    await git(dir,['add','-A'])
    await git(dir,['commit','-qm',title])
    return revision(dir)
  }
  write('count.js','export const count = "none"\n')
  const base=await commit('Before')
  const item={id:1,title:'Count labels',events:[],slices:[]}
  const p={id:'example',path:dir,items:[item]}
  const history={checkout:{checkpoint:base},briefs:[],questions:[]}
  const read=()=>returnBrief(p,history)
  return {p,item,history,write,commit,base,read}
}

test('reads only committed changes, one verified criterion and its own evidence, without changing history',async t=>{
  const {p,item,history,write,commit,base,read}=await fixture(t)
  write('count.js','export const count = "one <entry>"\n')
  write('count.test.js','assert.equal(count, "one <entry>")\n')
  const head=await commit('Show <entries>')
  write('count.js','uncommitted edit')
  const slice={id:'s',title:'Singular',criteria:'Format the count\nOne entry',
    shipped:{time,base,head,check:'passed'}}
  item.slices.push(slice)
  item.run={id:'run'}
  item.approvedPlanRevision='plan'
  captureShipment(p,item,slice)
  item.criterionEvidence=[{sliceId:'s',project:p.id,request:1,plan:'plan',runId:'run',head,base,
    checkId:null,line:2,text:'One entry',kind:'gap',note:'Check <one>'}]
  slice.title='Rewritten title'
  const saved=structuredClone({p,history})
  const data=await read()
  assert.deepEqual({p,history},saved)
  assert.equal(data.project,p.id)
  assert.equal(data.base,base)
  assert.equal(data.head,head)
  assert.equal(data.status,'matched')
  assert.equal(data.decision.head,head)
  assert.equal(data.shipment.sliceTitle,'Singular')
  assert.equal(data.shipment.criterion.current.note,'Check <one>')
  assert.equal(data.code.path,'count.js')
  assert.match(data.code.patch,/one <entry>/)
  assert.equal(data.test.path,'count.test.js')
  const html=render(data)
  assert.match(html,/One entry/)
  assert.match(html,/Check &lt;one&gt;/)
  assert.match(html,/Show &lt;entries&gt;/)
  assert.doesNotMatch(html,/Rewritten title|uncommitted|<entry|<entries|<one|Test passed|data-do=/)
})

test('keeps project decisions and questions without guessing a checkpoint or trust from owner prose',async t=>{
  const {p,history,item,read,base}=await fixture(t)
  history.checkout.checkpoint=null
  item.events.push({role:'owner',text:'Approved the plan and run settings.',time})
  assert.equal((await read()).decision,null)
  item.events.unshift({role:'owner',text:'First request',time:'2026-01-01',revision:{roundId:'r'}})
  assert.equal((await read()).decision.text,'First request')
  p.items.push({id:2,title:'Second',slices:[],events:[{role:'owner',decision:'approve',text:'Approved',time}]})
  history.questions=[{status:'resolved'}, {brief:'b1',group:'file-1',origin_head:base,text:'Why <now>?',status:'open',anchors:[]},
    {text:'Later',status:'open',anchors:[]}]
  history.briefs=[{id:'b1',groups:[{id:'file-1',title:'Date formatting'}]}]
  const data=await read()
  assert.equal(data.status,'no-checkpoint')
  assert.equal(data.decision.itemId,2)
  const html=render(data)
  assert.match(html,/Why &lt;now&gt;/)
  assert.match(html,/Date formatting/)
  assert.match(html,/#brief\/b1/)
  assert.doesNotMatch(html,/Later|undefined|<now>/)
})

test('flags changed, renamed, deleted and missing references even at an up-to-date checkpoint',async t=>{
  const {p,history,write,commit,read}=await fixture(t)
  write('old name.js','move this file')
  write('remove.txt','delete this file')
  const pin=await commit('Pin')
  write('count.js','new line')
  renameSync(path.join(p.path,'old name.js'),path.join(p.path,'new name.js'))
  rmSync(path.join(p.path,'remove.txt'))
  const head=await commit('Reorganize')
  history.checkout.checkpoint=head
  const anchors=['count.js','old name.js','remove.txt','lost.js','count.js'].map((path,i)=>
    ({path,commit:i===4?missing:pin,lines:[1,1]}))
  history.questions.push({status:'open',brief:'b1',group:'file-1',origin_head:pin,text:'Old question',anchors})
  const data=await read()
  assert.equal(data.status,'empty')
  assert.deepEqual(data.question.anchors.map(a=>a.state),['changed','moved','removed','unavailable','unavailable'])
  assert.deepEqual(history.questions[0].anchors[1],{path:'old name.js',commit:pin,lines:[1,1]})
  const html=render(data)
  assert.match(html,/old name.js.*new name.js/s)
  assert.match(html,/unavailable/i)
  assert.doesNotMatch(html,/#brief\/b1/)
})

test('withholds even exact saved evidence for a missing or divergent checkpoint',async t=>{
  const {p,item,history,write,commit,base,read}=await fixture(t)
  write('count.js','side')
  const side=await commit('Side')
  await git(p.path,['checkout','--detach',base])
  write('count.js','main')
  const head=await commit('Current')
  for(const checkpoint of [side,missing]) {
    history.checkout.checkpoint=checkpoint
    item.slices=[{title:'Unverified',shipped:{time,head,base:checkpoint,check:'passed'}}]
    const data=await read()
    assert.equal(data.status,'unavailable')
    assert.ok(!data.shipment && !data.code && !data.test)
    assert.match(render(data),/verify/i)
  }
})

test('keeps untracked shipments distinct from file examples and handles literal paths and clipped patches',async t=>{
  const {write,commit,read,history}=await fixture(t)
  write('value[1].js','x'.repeat(50000))
  write('value1.js','wrong path')
  await commit('Outside HATT')
  const data=await read()
  assert.equal(data.status,'uncovered')
  assert.equal(data.test,null)
  assert.equal(data.code.path,'value1.js')
  write('value[1].js','y'.repeat(50000))
  history.checkout.checkpoint=data.head
  await commit('Long patch')
  const next=await read()
  assert.equal(next.code.path,'value[1].js')
  assert.match(next.code.patch,/output truncated/)
  assert.doesNotMatch(next.code.patch,/wrong path/)
  assert.match(render(next),/No .*test file/i)
})

test('the desk uses its own checkpoint and HEAD without writing a brief, mark, decision or resolution',async t=>{
  const {p,write,commit,base}=await fixture(t)
  write('count.js','first')
  const checkpoint=await commit('First')
  const home=mkdtempSync(path.join(tmpdir(),'hatt-return-home-'))
  const desk=new Desk(home)
  t.after(()=>{desk.db.close();rmSync(home,{recursive:true,force:true})})
  const project=await desk.handle({action:'connect',path:p.path})
  const call=(action,input={})=>desk.handle({action,project,...input})
  const brief=await call('brief',{base})
  const group=(await call('history')).briefs[0].groups[0].id
  await call('question',{brief,group,text:'How many?'})
  await call('mark',{brief,group,accept:true})
  await call('capture',{title:'Counter',kind:'Feature'})
  await call('cancel',{id:1})
  write('count.js','second')
  const head=await commit('Second')
  const before=await call('history'), state=JSON.stringify(desk.state)
  const data=await call('returnBrief',{base,head:base,brief:'missing'})
  assert.equal(data.head,head)
  assert.equal(data.base,checkpoint)
  assert.match(data.decision.text,/Closed/)
  assert.equal(data.question.text,'How many?')
  assert.equal(data.question.anchors[0].state,'changed')
  assert.deepEqual({...await call('history'),exported_at:before.exported_at},before)
  assert.equal(JSON.stringify(desk.state),state)
})

test('a mixed range shows code and test from the example slice and warns if that code changed again',async t=>{
  const {item,p,write,commit,base,read}=await fixture(t)
  write('count.js','one')
  write('count.test.js','test one')
  const head=await commit('Singular')
  const slice={title:'Count',id:'slice',criteria:'One entry',shipped:{base,head,time,check:'passed'}}
  item.slices.push(slice)
  item.run={id:'r'}
  item.approvedPlanRevision='plan'
  captureShipment(p,item,slice)
  write('another.js','unrelated')
  write('another.test.js','other test')
  write('count.js','two')
  await commit('Unrelated work and another edit')
  const data=await read()
  assert.equal(data.unmatched,1)
  assert.equal(data.status,'partial')
  assert.equal(data.code.path,'count.js')
  assert.equal(data.test.path,'count.test.js')
  assert.match(data.code.patch,/\+one/)
  assert.doesNotMatch(data.code.patch,/\+two/)
  assert.equal(data.code.state,'changed')
  assert.match(render(data),/changed again/i)
  assert.doesNotMatch(render(data),/Test passed/)
})

test('a slice straddling the checkpoint cannot supply a whole behavior or result',async t=>{
  const {item,history,write,commit,base,read}=await fixture(t)
  write('count.js','one')
  history.checkout.checkpoint=await commit('First half')
  write('count.js','two')
  const head=await commit('Second half')
  item.slices.push({title:'Whole slice',shipped:{base,head,time}})
  const data=await read()
  assert.equal(data.partial,true)
  assert.equal(data.shipment,null)
  assert.doesNotMatch(data.code.patch,/none/)
  assert.match(render(data),/partial/i)
})

test('an original tree entry cannot establish that its file content is still available',async t=>{
  const {p,history,base,read}=await fixture(t)
  const blob=await git(p.path,['rev-parse',base+':count.js'])
  rmSync(path.join(p.path,'.git','objects',blob.slice(0,2),blob.slice(2)))
  history.questions.push({status:'open',brief:'b1',group:'file-1',origin_head:base,text:'How many?',
    anchors:[{path:'count.js',commit:base}]})
  assert.equal((await read()).question.anchors[0].state,'unavailable')
})
