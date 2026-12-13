import assert from 'node:assert/strict'
import { mkdtempDisposableSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { annotationContext, annotationFollowup, annotationSuggestion, applyPlan, markPlanRead, mutateAnnotation,
  planRevision, recordAnnotationUse, selectedAnnotations } from '../annotations.js'
import { git, revision } from '../process.js'
import { createAnnotations } from '../../web/annotations.js'

const project = {id:'project-1'}
const initial = {design:'Keep the control in the header.\nShow the count.',slices:[{title:'Add search',criteria:'Compare the count with displayed rows.'}]}
const save = (p,item,anchor,body) => mutateAnnotation(p,item,{action:'annotationSave',anchor,body})

test('versioned plan keeps its last-read snapshot and relocates only on confirmation',async()=>{
  let item = {id:2,...structuredClone(initial)}
  const original = planRevision(item)
  markPlanRead(item,original)
  const legacy = await annotationContext(project,item,{target:'plan'})
  assert.deepEqual([legacy.plan.current,legacy.plan.read,legacy.plan.versions.length],[original,original,1])
  const id = await save(project,item,{kind:'plan',version:original,field:'criteria',slice:0,start:1,end:1},'Test during project switch.')
  const second = await save(project,item,{kind:'plan',version:original,field:'design',start:2,end:2},'Keep this private.')
  applyPlan(item,{design:'Add an empty state.',slices:[{title:'Show empty state',criteria:'No items.'},...initial.slices]})
  item = JSON.parse(JSON.stringify(item))
  const latest = await annotationContext(project,item,{target:'plan'})
  assert.equal(latest.plan.read,original)
  assert.equal(latest.plan.versions[0].design,initial.design)
  assert.equal(latest.plan.versions.length,2)
  assert.notEqual(latest.plan.current,original)
  assert.ok(latest.notes.every(note=>!note.current))
  assert.throws(()=>markPlanRead(item,original),/plan changed/)
  assert.throws(()=>selectedAnnotations(project,item,{target:'plan',version:latest.plan.current,annotationIds:[id],annotationRevisions:[1]}),/Reattach/)
  assert.equal(await annotationSuggestion(project,item,{annotationId:second,revision:1}),null)
  const proposal = await annotationSuggestion(project,item,{annotationId:id,revision:1})
  assert.equal(proposal.slice,1)
  assert.equal(item.annotations[0].anchor.slice,0)
  await mutateAnnotation(project,item,{action:'annotationReattach',annotationId:id,revision:1,anchor:proposal,suggested:true})
  assert.equal(item.annotations[0].previous[0].version,original)
  const choose = {target:'plan',version:latest.plan.current,annotationIds:[id],annotationRevisions:[2]}
  assert.throws(()=>selectedAnnotations(project,item,{...choose,annotationRevisions:[1]}),/note changed/)
  const selection = selectedAnnotations(project,item,choose)
  assert.match(selection.text,/Test during project switch/)
  assert.doesNotMatch(selection.text,/Keep this private/)
  recordAnnotationUse(selection.notes,'plan',latest.plan.current)
  assert.equal(item.annotations[0].uses[0].body,'Test during project switch.')
  assert.equal(item.annotations[1].uses.length,0)

  const approvedPlan = planRevision(item)
  item.slices[1].id = 'slice-1'
  item.slices[1].shipped = {head:'abc'}
  assert.equal(planRevision(item),approvedPlan)
  markPlanRead(item,approvedPlan)
  applyPlan(item,planShape(item))
  assert.equal(item.planVersions.length,2)
  assert.equal(item.planReadVersion,approvedPlan)
})

const planShape = item => ({design:item.design,slices:item.slices.map(({title,criteria})=>({title,criteria}))})

test('diff notes bind to committed base and head lines and survive reload without silent relocation',async()=>{
  using folder = mkdtempDisposableSync(path.join(tmpdir(),'hatt-annotations-'))
  const dir = folder.path
  await git(dir,['init','-qb','main'])
  const file = 'search café.txt'
  const commitFile = async (source,title) => {
    writeFileSync(path.join(dir,file),source)
    await git(dir,['add','--',file])
    await git(dir,['-c','user.name=Fixture','-c','user.email=fixture@example.invalid','commit','-qm',title])
    return revision(dir)
  }
  const base = await commitFile('one\nremoved from base\ncontext\nlast\n','Base')
  const head = await commitFile('one\nreplacement\ncontext\nlast\n','Patch')
  const p = {...project,path:dir}
  let item = {id:3,run:{dir,branch:'main',base,head}}
  let data = await annotationContext(p,item,{target:'diff'})
  const deleted = data.patch.rows.find(row=>row.text === '-removed from base')
  assert.equal(deleted.head,undefined)
  assert.equal(deleted.base.file,file)
  assert.equal(deleted.base.line,2)
  const anchor = {kind:'diff',...data.patch,file,side:'base',start:2,end:3}
  delete anchor.rows
  const deletion = await save(p,item,anchor,'Keep the empty accessibility label.')
  const replacement = await save(p,item,{...anchor,side:'head',end:2},'This other draft is private.')
  await assert.rejects(save(p,item,{...anchor,base:head},'Fabricated commit.'),/patch changed/)
  await assert.rejects(save(p,item,{...anchor,file:'other.txt'},'Missing file.'),/single side/)
  await assert.rejects(save(p,item,{...anchor,side:'head',start:4,end:5},'Lines outside the hunk.'),/single side/)
  writeFileSync(path.join(dir,file),'Uncommitted content that must not alter validation.\n')
  await save(p,item,{...anchor,side:'head',end:2},'Also kept local.')
  assert.equal(item.annotations.at(-1).anchor.excerpt,'replacement')

  item = JSON.parse(JSON.stringify(item))
  assert.deepEqual((await annotationContext({...project,id:'project-2'}, {id:item.id},{target:'diff'})).notes,[])
  data = await annotationContext(p,item,{target:'diff'})
  assert.equal(data.notes[0].anchor.excerpt,'removed from base\ncontext')
  assert.equal(data.notes[1].anchor.excerpt,'replacement')
  const send = selectedAnnotations(p,item,{target:'diff',run:data.patch.run,head,annotationIds:[deletion],annotationRevisions:[1]})
  assert.match(send.text,/removed from base/)
  assert.doesNotMatch(send.text,/other draft|Also kept/)
  recordAnnotationUse(send.notes,'revision',{head})
  assert.equal(item.annotations[0].uses.length,1)
  assert.equal(item.annotations[1].uses.length,0)

  const changed = await commitFile('new first line\none\nreplacement\ncontext\nlast\n','Later patch')
  item.run.head = changed
  const newPatch = await annotationContext(p,item,{target:'diff'})
  assert.ok(newPatch.notes.every(note=>!note.current))
  assert.throws(()=>selectedAnnotations(p,item,{target:'diff',run:data.patch.run,head,annotationIds:[deletion],annotationRevisions:[1]}),/older revision/)
  const proposed = await annotationSuggestion(p,item,{annotationId:replacement,revision:1})
  assert.equal(proposed.start,3)
  assert.equal(item.annotations[1].anchor.start,2)
  await assert.rejects(mutateAnnotation(p,item,{action:'annotationReattach',annotationId:replacement,revision:1,
    anchor:{...proposed,start:2},suggested:true}),/suggested location changed/)
  await mutateAnnotation(p,item,{action:'annotationReattach',annotationId:replacement,revision:1,anchor:proposed,suggested:true})
  assert.equal(item.annotations[1].original.head,head)
  assert.equal(item.annotations[1].anchor.head,changed)
  assert.equal(item.annotations[0].anchor.head,head)

  const follow = annotationFollowup(p,item,{annotationId:deletion,revision:1})
  assert.equal(follow.head,head)
  assert.match(follow.text,/base/)
  recordAnnotationUse([follow.note],'followup',10)
  assert.equal(annotationFollowup(p,item,{annotationId:deletion,revision:1}).existing,10)
  item.run = null
  const unavailable = await annotationContext(p,item,{target:'diff'})
  assert.equal(unavailable.patch,null)
  assert.ok(unavailable.notes.some(note=>note.id === deletion && note.original.excerpt.includes('removed')))
})

test('annotation views escape owner text and list only eligible, unchecked handoffs',async()=>{
  const item = {id:7,...structuredClone(initial)}
  const first = planRevision(item)
  const field = {kind:'plan',field:'design',start:1,end:1}
  await save(project,item,{...field,version:first},'Older private draft')
  applyPlan(item,{...initial,design:'<em>Updated</em>'})
  const second = planRevision(item)
  const current = await save(project,item,{...field,version:second},'<note>private</note>')
  const esc = value=>String(value).replaceAll('&','&amp;').replaceAll('"','&quot;').replaceAll('<','&lt;').replaceAll('>','&gt;')
  const annotations = createAnnotations({esc,btn:()=>'',section:()=>'',nav:()=>'',read:()=>({p:project,item})})
  const data = await annotationContext(project,item,{target:'plan'})
  const view = annotations.renderPlan(data)
  assert.match(view,/Older private draft/)
  assert.match(view,/Earlier revision/)
  assert.match(view,/&lt;em&gt;Updated/)
  const handoff = annotations.handoff('plan')
  assert.match(handoff,new RegExp(current))
  assert.match(handoff,/&lt;note&gt;private/)
  assert.doesNotMatch(handoff,/Older private draft| checked/)
})
