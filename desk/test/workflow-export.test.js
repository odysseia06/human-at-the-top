import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdirSync,mkdtempDisposableSync,readFileSync,readdirSync,realpathSync,statSync,symlinkSync,writeFileSync} from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {Desk} from '../desk.js'

const now=Date.UTC(2026,3,8,12),first=Date.UTC(2026,3,2)
const event=(roundId,reason='missed',time=now-1)=>({
  role:'owner',time:new Date(time).toISOString(),text:'private guidance',revision:{roundId,reason,workerId:91}
})
const item=(id,...events)=>({id,title:'private request',events})
function fixture(t) {
  t.mock.timers.enable({apis:['Date'],now})
  const dir=mkdtempDisposableSync(path.join(os.tmpdir(),'review-'))
  const folder=path.join(dir.path,'private notes')
  mkdirSync(folder)
  const desk=new Desk(path.join(dir.path,'data'))
  t.after(()=>{desk.db.close();dir.remove()})
  const project={id:'private project',demo:false,path:path.join(dir.path,'code'),items:[item(1,event('private round'))]}
  desk.state.projects=[project]
  const preview=()=>desk.handle({action:'previewWorkflowExport'})
  const write=(token,destination=folder)=>desk.handle({action:'exportWorkflowReview',token,folder:destination,
    name:'override.md',markdown:'private replacement'})
  return {desk,project,folder,preview,write}
}

test('preview covers seven UTC dates and uses only counts and known labels',async t=>{
  const {desk,project,folder,preview}=fixture(t)
  project.items.push(item(2,event('b','missed',first),event('c','mixed',first-1),
    event('d','private reason'),event('e','mixed',now+1)))
  desk.state.projects.push({...project,demo:true,id:'demo'})
  desk.state.corrections=[{requirement:'private behavior',kind:'check',refs:['private round','b'].map((roundId,i)=>
    ({project:project.id,itemId:i+1,roundId}))}]
  const insert=desk.db.prepare('INSERT INTO imported_inputs VALUES (?,?,?,?,?,?)')
  for(const [i,day] of ['2026-04-01','2026-04-02','2026-04-08','2026-04-09'].entries())
    insert.run('codex','private event '+i,'private session',day,'interactive',1)
  insert.run('claude','x','y','2026-04-02','headless',0)
  insert.run('claude','z','w','2026-04-03','hatt',0)
  insert.run('claude','v','u','2026-04-03','unknown',0)
  const trial={verdict:'kept',closed:first,draft:'private draft',target:project.id,
    before:[{label:'affected'},{label:'clear'}],during:[{label:''}]}
  desk.state.workflowTrials=[trial,{...trial,verdict:'dropped',closed:first-1},
    {...trial,verdict:'private verdict',closed:now-1}]
  const result=await preview()
  assert.deepEqual(readdirSync(folder),[])
  assert.equal(result.name,'2026-04-08 HATT Workflow Review.md')
  assert.doesNotMatch(JSON.stringify(result),/private|\| Dropped \||override/)
  const {markdown}=result
  assert.match(markdown,/2026-04-02 through 2026-04-08 UTC/)
  assert.match(markdown,/3 revisions across 2 requests/)
  assert.match(markdown,/Missed requirement \| 2 \| 2/)
  assert.match(markdown,/No reason selected \| 1 \| 1/)
  assert.match(markdown,/1 recurring correction/)
  assert.match(markdown,/Codex \| Interactive \| 2 \| 1 \| 1/)
  for(const label of ['Headless','HATT','Unknown'])assert.ok(markdown.includes('Claude Code | '+label+' | 1 | 1 | 0'))
  assert.match(markdown,/Kept.*1 of 2 affected.*1 request.*unlabeled/)
  assert.equal((await desk.handle({action:'importedSessions'})).find(r=>r.provider==='codex').inputs,4)
})

test('only an explicit single-use confirmation writes the exact preview and never touches other notes',async t=>{
  const {folder,preview,write}=fixture(t)
  const original=path.join(folder,'2026-04-08.md')
  writeFileSync(original,'- [x] Kept')
  const first=await preview(),next=await preview()
  await assert.rejects(write(first.token),/preview/i)
  assert.deepEqual(readdirSync(folder),['2026-04-08.md'])
  assert.deepEqual(await write(next.token),{created:true})
  await assert.rejects(write(next.token),/preview/i)
  const file=path.join(folder,next.name)
  assert.equal(readFileSync(file,'utf8'),next.markdown)
  assert.equal(readFileSync(original,'utf8'),'- [x] Kept')
  assert.equal(readdirSync(folder).length,2)
  const edited=next.markdown.replace('[ ] Tried','[x] Tried')+'private owner notes\n'
  assert.match(edited,/\[x\] Tried/)
  for(const text of [next.markdown,edited]) {
    writeFileSync(file,text)
    const before=statSync(file,{bigint:true}).mtimeNs
    assert.deepEqual(await write((await preview()).token),{created:false})
    assert.equal(statSync(file,{bigint:true}).mtimeNs,before)
    assert.equal(readFileSync(file,'utf8'),text)
  }
})

test('a quiet week offers no file, even with old verdicts or sample activity',async t=>{
  const {desk,project,preview,write,folder}=fixture(t)
  const old=await preview()
  project.demo=true
  desk.state.workflowTrials=[{verdict:'kept',closed:first-1}]
  assert.equal((await preview()).quiet,true)
  await assert.rejects(write(old.token),/preview/i)
  assert.deepEqual(readdirSync(folder),[])
})

test('trial activity can stand alone and distinguishes empty, unlabeled and clear samples',async t=>{
  const {desk,project,preview}=fixture(t)
  project.items=[]
  desk.state.workflowTrials=[{target:project.id,started:first,until:now+1,verdict:'',before:[],during:[],next:2}]
  assert.match((await preview()).markdown,/In progress.*No comparable requests/)
  desk.state.workflowTrials=[{closed:now,verdict:'dismissed',before:[{label:''}],during:[{label:'clear'}]}]
  assert.match((await preview()).markdown,/Dismissed.*all unlabeled.*0 of 1 affected/)
})

test('changed activity, expired previews and different existing notes require owner attention',async t=>{
  const {folder,project,preview,write}=fixture(t)
  const stale=await preview()
  project.items.push(item(2,event('more')))
  await assert.rejects(write(stale.token),/preview/i)
  const expired=await preview()
  t.mock.timers.tick(601000)
  await assert.rejects(write(expired.token),/preview/i)
  assert.deepEqual(readdirSync(folder),[])
  const current=await preview()
  const file=path.join(folder,current.name)
  writeFileSync(file,'private other note')
  await assert.rejects(write(current.token),/different|exists/)
  assert.equal(readFileSync(file,'utf8'),'private other note')
})

test('destinations exclude app data, projects and nested Git worktrees, even through aliases',async t=>{
  const {desk,project,folder,preview,write}=fixture(t)
  const nested=path.join(folder,'sub')
  mkdirSync(nested)
  mkdirSync(project.path)
  writeFileSync(path.join(folder,'.git'),'gitdir: elsewhere')
  const blocked={relative:'relative',home:desk.home,project:project.path,nested,missing:path.join(folder,'private missing')}
  for(const [kind,dest] of Object.entries(blocked))
    await assert.rejects(write((await preview()).token,dest),e=>/folder|directory/i.test(e.message)&&!e.message.includes('private'),kind)
  if(process.platform!=='win32'){
    const link=path.join(path.dirname(folder),'alias')
    symlinkSync(nested,link)
    await assert.rejects(write((await preview()).token,link),/folder|directory/i)
  }
  assert.deepEqual(readdirSync(nested),[])
})

test('an alias in the saved project path still excludes its real subfolders',async t=>{
  const {project,folder,preview,write}=fixture(t)
  symlinkSync(folder,project.path,'junction')
  const nested=path.join(folder,'notes')
  mkdirSync(nested)
  await assert.rejects(write((await preview()).token,nested),/folder|directory/i)
  assert.deepEqual(readdirSync(nested),[])
})

test('an inaccessible project blocks export with a path-free project access error',async t=>{
  const {project,folder,preview,write}=fixture(t)
  mkdirSync(project.path)
  const resolve=realpathSync.native
  const denied=t.mock.method(realpathSync,'native',file=>{
    if(file===project.path)throw Object.assign(Error('Access denied at '+file),{code:'EACCES'})
    return resolve(file)
  })
  const note=await preview()
  await assert.rejects(write(note.token),e=>/access/i.test(e.message)&&/project/i.test(e.message)&&!e.message.includes(project.path))
  assert.deepEqual(readdirSync(folder),[])
  denied.mock.restore()
  assert.deepEqual(await write(note.token),{created:true})
})

test('a linked output file cannot redirect the write',{skip:process.platform==='win32'},async t=>{
  const {folder,preview,write}=fixture(t)
  const result=await preview()
  const target=path.join(folder,'elsewhere')
  symlinkSync(target,path.join(folder,result.name))
  await assert.rejects(write(result.token),/exists|file/)
  assert.deepEqual(readdirSync(folder),[result.name])
})

test('the deadline of an already full trial does not create activity in another week',async t=>{
  const {desk,project,preview}=fixture(t)
  const started=first-86400000
  const time=new Date(started+1000).toISOString()
  project.items=[1,2,3].map(id=>({...item(id),kind:'Bug',created:time,status:'shipped',slices:[{shipped:{time}}]}))
  desk.state.workflowTrials=[{target:project.id,kind:'Bug',next:1,started,until:started+7*86400000,
    verdict:'',before:[],during:[]}]
  assert.equal((await preview()).quiet,true)
  project.items=[]
  assert.match((await preview()).markdown,/Ready for review.*No comparable requests/)
})

test('a changed same-day snapshot cannot replace an earlier export or log its contents',async t=>{
  const {desk,project,folder,preview,write}=fixture(t)
  const first=await preview()
  await write(first.token)
  const file=path.join(folder,first.name)
  const edited=first.markdown+'private annotation'
  writeFileSync(file,edited)
  project.items.push(item(2,event('other')))
  const revised=await preview()
  assert.notEqual(revised.markdown,first.markdown)
  await assert.rejects(write(revised.token),/different file/)
  assert.equal(readFileSync(file,'utf8'),edited)
  assert.doesNotMatch(readFileSync(desk.appLog.file,'utf8'),/private|HATT Workflow Review.md/)
})

test('an imported input alone counts and expires at the next UTC date boundary',async t=>{
  const {desk,project,preview}=fixture(t)
  project.items=[]
  desk.db.prepare('INSERT INTO imported_inputs VALUES (?,?,?,?,?,?)').run('claude','a','b','2026-04-02','unknown',0)
  const {markdown}=await preview()
  assert.match(markdown,/No structured owner revisions/)
  assert.match(markdown,/Claude Code \| Unknown/)
  t.mock.timers.tick(12*3600000)
  assert.equal((await preview()).quiet,true)
})

test('an interrupted write publishes no partial note and leaves a clean retry',async t=>{
  const {default:fs}=await import('node:fs')
  const {syncBuiltinESMExports}=await import('node:module')
  const {folder,preview,write}=fixture(t)
  const note=await preview()
  const save=fs.writeFileSync
  const fault=t.mock.method(fs,'writeFileSync',(file,data,options)=>{
    if(data!==note.markdown)return save(file,data,options)
    save(file,data.slice(0,-35),options)
    throw Error('partial write')
  })
  syncBuiltinESMExports()
  try {
    await assert.rejects(write(note.token),/create the file/)
  } finally {
    fault.mock.restore()
    syncBuiltinESMExports()
  }
  assert.deepEqual(readdirSync(folder),[])
  assert.deepEqual(await write((await preview()).token),{created:true})
  assert.equal(readFileSync(path.join(folder,note.name),'utf8'),note.markdown)
})
