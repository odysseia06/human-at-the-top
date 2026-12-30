import assert from 'node:assert/strict'
import {mkdtempDisposableSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import path from 'node:path'
import test from 'node:test'
import {git,revision} from '../process.js'
import {mutateAnnotation,recordAnnotationUse,revisionComparison} from '../annotations.js'
import {createEvidence,currentReview,matchesRevision,mergePreview} from '../../web/evidence.js'

async function fixture(t) {
  const temp=mkdtempDisposableSync(path.join(tmpdir(),'hatt-revision-'))
  t.after(()=>temp.remove())
  const dir=temp.path
  await git(dir,['init','-qb','main'])
  const commit=async (file,content)=>{
    writeFileSync(path.join(dir,file),content)
    await git(dir,['add','--',file])
    await git(dir,['-c','user.name=Fixture','-c','user.email=fixture@example.invalid','commit','-qm','Edit '+file])
    return revision(dir)
  }
  const base=await commit('original.txt','base\n')
  const first=await commit('original.txt','before owner feedback\n')
  const project={id:'repo',path:dir}
  const run={id:'worker',dir,base,head:first,checks:[],reviews:[],rounds:[{id:'one',head:first,ownerDecision:'Keep the first line.'}]}
  const item={id:7,run,events:[{role:'owner',revision:{roundId:'one'}}]}
  return {item,run,project,first,commit,compare:()=>revisionComparison(project,item)}
}

test('a revision spans automatic repairs and includes changes outside sent notes',async t=>{
  const {project,item,run,first,commit,compare}=await fixture(t)
  const anchor={kind:'diff',project:project.id,run:run.id,base:run.base,head:first,file:'original.txt',side:'head',start:1,end:1}
  const id=await mutateAnnotation(project,item,{action:'annotationSave',anchor,body:'Original concern'})
  const note=item.annotations[0]
  recordAnnotationUse([note],'revision',first)
  await mutateAnnotation(project,item,{action:'annotationSave',annotationId:id,revision:1,body:'Private edit'})
  await mutateAnnotation(project,item,{action:'annotationRemove',annotationId:id,revision:2})
  const second=await commit('original.txt','after owner feedback\n')
  run.rounds.push({id:'two',head:second,action:'repair'})
  run.head=await commit('extra space.txt','also changed\n')
  writeFileSync(path.join(run.dir,'original.txt'),'uncommitted text\n')
  const before=structuredClone(item)
  const data=await compare()
  assert.deepEqual([data.from,data.head,data.guidance],[first,run.head,'Keep the first line.'])
  assert.match(data.patch,/-before owner feedback/)
  assert.match(data.patch,/\+after owner feedback/)
  assert.match(data.patch,/\+also changed/)
  assert.doesNotMatch(JSON.stringify(data),/Private edit|uncommitted text/)
  assert.deepEqual(data.notes.map(n=>n.body),['Original concern'])
  assert.deepEqual(data.otherFiles,['extra space.txt'])
  assert.deepEqual(item,before)
  run.rounds.at(-1).ownerDecision='Now check the second fix.'
  const newer=await compare()
  assert.equal(newer.from,second)
  assert.equal(newer.guidance,'Now check the second fix.')
  assert.deepEqual(newer.notes,[])
  assert.doesNotMatch(newer.patch,/original\.txt/)
})

test('no feedback, pending work, no net changes and replacement runs stay distinct',async t=>{
  const {item,run,commit,compare}=await fixture(t)
  assert.equal((await compare()).pending,true)
  await commit('original.txt','temporary\n')
  run.head=await commit('original.txt','before owner feedback\n')
  const same=await compare()
  assert.equal(same.patch,'')
  assert.ok(!same.pending&&!same.unavailable&&!same.clipped)
  item.run={...run,id:'replacement',rounds:[]}
  assert.match((await compare()).unavailable,/earlier run/i)
  item.events=[]
  assert.equal(await compare(),null)
})

test('missing, malformed and unrelated commits cannot produce a comparison',async t=>{
  const {run,compare,commit,first}=await fixture(t)
  run.head=await commit('file.txt','added')
  const second=run.head
  for(const [from,to] of [['0'.repeat(40),second],['HEAD~1',second],[second,first]]){
    run.rounds[0].head=from
    run.head=to
    const result=await compare()
    assert.ok(result.unavailable)
    assert.equal(result.patch,undefined)
    assert.ok(!JSON.stringify(result).includes(run.dir))
  }
})

test('a large change is clearly marked incomplete',async t=>{
  const {run,compare,commit}=await fixture(t)
  run.head=await commit('large.txt','line\n'.repeat(220000))
  const data=await compare()
  assert.equal(data.clipped,true)
  assert.match(data.patch,/large.txt/)
})

test('the read-only view escapes feedback and the diff and drops stale comparisons',async t=>{
  const {project,item,run,compare,commit}=await fixture(t)
  run.rounds[0].ownerDecision='<private>'
  run.head=await commit('file.txt','<script>alert(1)</script>\n')
  const data=await compare()
  const view=createEvidence({esc:value=>String(value).replaceAll('<','&lt;'),short:id=>id.slice(0,8),nav:(target,text)=>target+' '+text})
  const render=()=>view.revision(project,item,data)
  const html=render()
  assert.match(html,/Since my revision/)
  assert.match(html,/No result/)
  run.checks.push({head:run.head,status:'passed'})
  assert.match(render(),/Check passed/)
  assert.match(render(),/0 of 2 verdicts/)
  assert.match(html,/item\/7\/diff/)
  assert.match(html,/&lt;private>/)
  assert.match(html,/&lt;script>/)
  assert.doesNotMatch(html,/<script>|<private>|data-do="merge"|data-annotation-line/)
  assert.match(view.revision(project,item,{...data,clipped:true}),/truncated/i)
  assert.match(view.revision(project,item,{...data,patch:''}),/no net changes/i)
  assert.equal(view.revision({...project,id:'other'},item,data),'')
  assert.equal(view.revision(project,{...item,id:8},data),'')
  assert.equal(matchesRevision(project,item,{...data,run:'another'}),false)
  assert.equal(matchesRevision(project,item,null),false)
  assert.equal(matchesRevision(project,item,{...data,from:run.base}),false)
  run.head=run.base
  assert.equal(matchesRevision(project,item,data),false)
  assert.equal(render(),'')
})

test('a previous check or verdict never represents the latest committed patch',()=>{
  const previous={head:'old',role:'reviewer',verdict:'approve'}
  const current={head:'new',role:'planner',verdict:'changes'}
  const run={head:'new',reviews:[previous,current],checks:[{head:'old',status:'passed'}]}
  const first=currentReview(run)
  assert.equal(first.check,undefined)
  assert.deepEqual(first.reviews,[current])
  assert.deepEqual(first.missing,['reviewer'])
  run.checks.push({head:'new',status:'failed'})
  run.reviews.push({...previous,head:'new'})
  const second=currentReview(run)
  assert.equal(second.check.status,'failed')
  assert.deepEqual(second.missing,[])
})

test('a delayed merge preview cannot open or submit for another request or commit',async()=>{
  const run={id:'run',base:'base',head:'one'}
  const item={id:1,run}
  const state={project:'project',item,route:'#item/1/review',version:1}
  const read=()=>state
  const pending=Promise.withResolvers()
  const late=mergePreview(()=>pending.promise,read)
  state.item={id:2,run:{...run,head:'two'}}
  pending.resolve('first diff')
  await assert.rejects(late,/changed/)
  state.item=item
  const preview=await mergePreview(async(action,target)=>{
    assert.equal(action,'diff')
    assert.deepEqual(target,{project:'project',id:1,runId:'run',base:'base',head:'one'})
    return 'first diff'
  },read)
  assert.equal(preview.patch,'first diff')
  assert.equal(preview.confirm().head,'one')
  for(const [field,value] of [['project','elsewhere'],['route','#item/2'],['version',2],['item',{id:2,run}]]) {
    const saved=state[field]
    state[field]=value
    assert.throws(preview.confirm,/changed/)
    state[field]=saved
  }
  run.head='another'
  assert.throws(preview.confirm,/changed/)
})
