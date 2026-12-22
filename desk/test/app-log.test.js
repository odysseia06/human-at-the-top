import test from 'node:test'
import assert from 'node:assert/strict'
import {execFileSync,spawnSync} from 'node:child_process'
import {appendFileSync,existsSync,mkdirSync,mkdtempSync,readFileSync,readdirSync,rmSync,statSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import path from 'node:path'
import {pathToFileURL} from 'node:url'
import {DatabaseSync} from 'node:sqlite'
import {AppLog,describeError,unexpected} from '../app-log.js'
import {buildInfo} from '../build.js'
import {inspectHealth,inspectRequest,main} from '../inspect.js'
import {openDesk} from '../local.js'
import {Desk} from '../desk.js'
import {requireThat,root} from '../process.js'

// After hooks run in registration order, and Windows cannot remove a folder with an
// open database. Close what a test registers in t.cleanups first, newest first.
function folder(t) {
  const dir=mkdtempSync(path.join(tmpdir(),'hatt-log-'))
  t.cleanups??=[]
  t.after(()=>{
    for(const close of t.cleanups.splice(0).reverse())close()
    rmSync(dir,{recursive:true,force:true,maxRetries:3})
  })
  return dir
}
const lines=home=>readFileSync(path.join(home,'logs/app.jsonl'),'utf8').trim().split('\n').map(line=>JSON.parse(line))

test('log entries keep HATT frames, hide private details and separate bugs from refusals',t=>{
  const home=folder(t)
  const log=new AppLog(home)
  try {requireThat(false,'Cannot read /home/someone/private/repo/file.txt for person@example.com\nAPI_KEY=abc123')}
  catch(error) {log.failure('request.failed',{action:'view',error})}
  try {null.missing} catch(error) {log.failure('request.failed',{action:'view',error})}
  const [refused,bug]=lines(home)
  assert.equal(refused.level,'warn')
  assert.equal(refused.error.unexpected,false)
  assert.equal(refused.error.message,'Cannot read [local path] for [email]\n[redacted]')
  assert.ok(refused.error.stack.some(frame=>/^requireThat \(desk\/process\.js:\d+:\d+\)$/.test(frame)),refused.error.stack.join('\n'))
  assert.doesNotMatch(JSON.stringify(refused),/someone|example\.com|abc123/)
  assert.equal(bug.level,'error')
  assert.equal(bug.error.name,'TypeError')
})

test('frames without a known location never reach the log, and ordinary file errors are not bugs',t=>{
  const fake=new Error('fixture')
  fake.stack=['Error: fixture','    at async file:///home/someone/private/a.js:3:4','    at weird /home/someone/private/thing',
    '    at eval (eval at load (/home/someone/x.js:1:2), <anonymous>:1:1)','    at async Promise.all (index 0)',
    '    at new Promise (<anonymous>)','    at async run ('+pathToFileURL(path.join(root,'desk','x.js')).href+':5:6)'].join('\n')
  const {stack}=describeError(fake)
  assert.doesNotMatch(stack.join('\n'),/someone|private/)
  assert.deepEqual(stack.slice(0,2),['async ([outside HATT]:3:4)','[unrecognized frame]'])
  assert.deepEqual(stack.slice(3,5),['async Promise.all (index 0)','new Promise (<anonymous>)'])
  assert.match(stack[5],/^async run \(\/?desk\/x\.js:5:6\)$/)
  // A moved project or a refused process is an ordinary failure. Bugs stay errors.
  let moved
  try {readFileSync(path.join(folder(t),'moved','file.txt'))} catch(error) {moved=error}
  const db=new DatabaseSync(':memory:')
  let sqlite
  try {db.exec('SELEC')} catch(error) {sqlite=error}
  db.close()
  const cases=[[moved,false],[Object.assign(Error('git exited 128'),{exitCode:128}),false],[new DOMException('stop','AbortError'),false],
    [new TypeError('x'),true],[new RangeError('x'),true],[sqlite,true],['thrown text',true],[undefined,true]]
  for(const [error,bug] of cases)assert.equal(unexpected(error),bug,String(error?.code||error))
  const home=folder(t)
  const log=new AppLog(home)
  log.failure('request.failed',{error:moved})
  log.failure('request.failed',{error:sqlite})
  assert.deepEqual(lines(home).map(entry=>entry.level),['warn','error'])
})

test('the log rotates within its limit and never recreates a removed workspace',t=>{
  const home=folder(t)
  const log=new AppLog(home,{limit:600,keep:2})
  for(let n=0;n<40;n++)log.info('fixture.entry',{n})
  const files=readdirSync(path.join(home,'logs')).sort()
  assert.deepEqual(files,['app.1.jsonl','app.2.jsonl','app.jsonl'])
  assert.ok(files.every(file=>statSync(path.join(home,'logs',file)).size<=600))
  assert.equal(lines(home).at(-1).n,39)
  const gone=path.join(home,'gone')
  new AppLog(gone).info('fixture.entry')
  assert.equal(existsSync(gone),false)
})

test('a worker crash is recorded before Node exits with its usual trace',t=>{
  const home=folder(t)
  const source=`import {AppLog,recordCrashes} from ${JSON.stringify(new URL('../app-log.js',import.meta.url).href)}
    recordCrashes(new AppLog(${JSON.stringify(home)}))
    setTimeout(()=>{throw new RangeError('fixture crash')})`
  const result=spawnSync(process.execPath,['--input-type=module','-e',source],{encoding:'utf8'})
  assert.notEqual(result.status,0)
  assert.match(result.stderr,/fixture crash/)
  const [entry]=lines(home)
  assert.deepEqual([entry.level,entry.event,entry.origin,entry.error.message],['error','worker.crash','uncaughtException','fixture crash'])
})

test('requests and background jobs leave an entry without changing their errors',async t=>{
  const home=folder(t)
  const desk=new Desk(home,()=>assert.fail('No agent calls'))
  t.cleanups.push(()=>desk.db.close())
  await assert.rejects(desk.handle({action:'view',project:'missing'}),/Select a connected project/)
  await assert.rejects(desk.handle({action:'private text /home/someone'}),/Select a connected project/)
  const failures=[]
  await new Promise(resolve=>desk.job('project:1',async()=>{throw new TypeError('fixture bug')},message=>failures.push(message),resolve))
  assert.deepEqual(failures,['fixture bug'])
  const entries=lines(home)
  assert.deepEqual(entries.map(e=>[e.level,e.event,e.action??e.job]),
    [['warn','request.failed','view'],['warn','request.failed','unknown'],['error','job.failed','project:1']])
  assert.doesNotMatch(JSON.stringify(entries),/someone/)
})

test('build information comes from the package or its own checkout only',t=>{
  const dir=folder(t)
  assert.deepEqual(buildInfo(dir),{packaged:false,commit:null,dirty:null})
  const git=(...args)=>execFileSync('git',['-c','user.name=Fixture','-c','user.email=fixture@example.invalid',...args],{cwd:dir,encoding:'utf8'}).trim()
  git('init','--quiet')
  git('commit','--quiet','--allow-empty','-m','Fixture')
  const commit=git('rev-parse','HEAD')
  assert.deepEqual(buildInfo(dir),{packaged:false,commit,dirty:false})
  mkdirSync(path.join(dir,'nested'))
  writeFileSync(path.join(dir,'nested/file.txt'),'change')
  assert.equal(buildInfo(dir).dirty,true)
  assert.equal(buildInfo(path.join(dir,'nested')).commit,null)
  writeFileSync(path.join(dir,'build.json'),JSON.stringify({commit,dirty:false}))
  assert.deepEqual(buildInfo(dir),{packaged:true,commit,dirty:false})
})

test('inspection reads an open workspace without taking its lock, changing state or exposing prompts',async t=>{
  const home=folder(t)
  const workspace=await openDesk(home)
  let open=true
  const close=()=>{if(open)workspace.close();open=false}
  t.cleanups.push(close)
  const {desk}=workspace
  for(let n=0;n<400 && desk.jobs.size;n++)await new Promise(resolve=>setTimeout(resolve,50))
  const [p]=desk.state.projects
  const item=p.items[0]
  const spawn=desk.log.insert(p.id,{role:'reviewer',phase:'review',status:'failed',itemId:item.id,started:new Date().toISOString(),tool:'claude',
    error:'Provider stopped\ntoken=fixture-value',policy:{budget:{calls:2},tools:'full',environment:'clone'},operations:2},'PRIVATE PROMPT','PRIVATE REPLY')
  item.run.checks.push({id:'x',head:item.run.head,status:'error',cause:'timeout',command:['node','--token','fixture-secret','/home/someone/private/check.js'],
    time:new Date().toISOString(),output:'late'})
  desk.save()
  appendFileSync(path.join(home,'logs/app.jsonl'),'not json\n')
  appendFileSync(path.join(home,'logs/desktop.jsonl'),JSON.stringify({time:Date.now(),level:'error',event:'worker.exit',expected:false,signal:6})+'\n')
  const before=desk.db.prepare('SELECT data FROM desk WHERE id=1').get().data

  const health=await inspectHealth(home,{probe:async()=>{throw Error('fixture sandbox problem')}})
  assert.equal(health.app.running,true)
  assert.equal(health.log.unreadableLines,1)
  assert.deepEqual(health.isolation.status,'failed')
  const codes=health.signals.map(s=>s.code)
  for(const code of ['isolation-failed','worker-crash','session-failures'])assert.ok(codes.includes(code),code)
  const report=inspectRequest(home,{request:item.id})
  assert.equal(report.run.stages[0].stage,'Preparing isolated checkout')
  assert.ok(report.signals.some(s=>s.code==='check-timeout'))
  // The check command is shown the way the decision view shows it.
  assert.deepEqual(report.run.checks.at(-1).command,['node','[redacted]','[redacted]','[local path]'])
  assert.equal(report.sessions.find(s=>s.id===spawn.id).tools,'full')
  assert.ok(report.signals.some(s=>s.code==='session-failed' && s.session===spawn.id && s.detail==='Provider stopped'))
  assert.ok(report.signals.some(s=>s.code==='tool-limit' && s.session===spawn.id))
  const output=await main(['--home',home,'--request','#'+item.id])
  assert.equal(JSON.parse(output).request.id,item.id)
  assert.doesNotMatch(output+JSON.stringify(health),/PRIVATE|fixture-value|fixture-secret|someone/)
  assert.equal(desk.db.prepare('SELECT data FROM desk WHERE id=1').get().data,before)

  close()
  assert.equal((await inspectHealth(home)).app.running,false)
  assert.equal((await inspectHealth(home)).isolation.status,'not-tested')
  await assert.rejects(main(['--home',home,'--request','999']),/No request #999/)
  const missing=path.join(home,'absent')
  await assert.rejects(main(['--home',missing]),/No HATT workspace/)
  assert.equal(existsSync(missing),false)
  assert.ok(existsSync(path.join(root,'desk/inspect.js')))
})
