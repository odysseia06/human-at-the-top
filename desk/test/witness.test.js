import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync,mkdirSync,writeFileSync,readFileSync,renameSync,rmSync,existsSync} from 'node:fs'
import {randomUUID} from 'node:crypto'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {setTimeout as delay} from 'node:timers/promises'
import {Desk} from '../desk.js'
import {git,linux,revision} from '../process.js'
import {defaultsFor} from '../policy.js'
import {requireIdle} from '../local.js'

const impl='export const status = paid => paid ? 200 : 403\r\n'
const tests=[
  "import { test } from 'node:test'",
  "import assert from 'node:assert/strict'",
  "import { status } from './invoice.mjs'",
  "test('denies unpaid', () => {",
  '  assert.equal(status(false), 403)',
  '})',
  "test('returns a status', () => {",
  '  assert.ok(status(false) > 0)',
  '})',
].join('\n')
const change={path:'invoice.mjs',find:'200 : 403',text:'200 : 200'}

async function fixture(t) {
  const base=mkdtempSync(join(tmpdir(),'hatt-project-tests-'))
  const dir=join(base,'An existing checkout')
  const home=join(base,'state')
  mkdirSync(dir)
  const put=(name,s)=>writeFileSync(join(dir,name),s)
  await git(dir,['init','--quiet','-b','main'])
  await git(dir,['config','user.name','Fixture'])
  await git(dir,['config','user.email','fixture@example.invalid'])
  put('invoice.mjs',impl)
  put('invoice.test.mjs',tests)
  put('.gitignore','ignored.test.js\n')
  await git(dir,['add','.'])
  await git(dir,['commit','-qm','Two invoice tests'])
  put('.env','secret')
  put('ignored.test.js','test("ignored",()=>{})')
  put('extra.txt','untracked')
  let desk
  const reopen=()=>{
    desk?.db.close()
    desk=new Desk(home,()=>assert.fail('No agent calls'))
  }
  reopen()
  t.after(async()=>{
    for(const job of desk.jobs.values())job.abort()
    while(desk.jobs.size)await delay(20)
    desk.db.close()
    rmSync(base,{recursive:true,force:true,maxRetries:4})
  })
  const project=await desk.handle({action:'connect',path:dir})
  const call=(action,data)=>desk.handle({action,project,...data})
  const state=()=>call('witness')
  const settle=async()=>{
    for(let n=0;n<3000 && desk.jobs.size;n++)await delay(30)
    assert.equal(desk.jobs.size,0)
    return state()
  }
  const discover=async()=>{
    await call('witnessDiscover')
    const view=await settle()
    assert.equal(view.error,'')
    assert.ok(view.snapshot)
    return view.snapshot
  }
  const run=async(snapshot,n=0,patch=change)=>{
    const test=snapshot.tests[n]
    const {id}=await call('witnessStart',{snapshotId:snapshot.id,testId:test.id,assertionLine:test.assertions[0]?.line,change:patch})
    await settle()
    return call('witnessRecord',{id})
  }
  return {dir,project,call,state,discover,settle,run,reopen,put,get desk(){return desk}}
}

test('an existing checkout exposes captured tests without a request, respects scope and rejects stale runs',async t=>{
  const f=await fixture(t)
  assert.equal((await f.state()).snapshot,null)
  const p=f.desk.get(f.project)
  const policy=defaultsFor('worker')
  policy.exclude=['private']
  p.config.profiles={worker:policy}
  mkdirSync(join(f.dir,'private'))
  f.put('private/private.test.mjs',tests)
  const s=await f.discover()
  assert.deepEqual(s.files,['.gitignore','extra.txt','invoice.mjs','invoice.test.mjs'])
  assert.deepEqual(s.changeableFiles,['invoice.mjs'])
  assert.deepEqual(s.tests.map(t=>t.name),['denies unpaid','returns a status'])
  assert.equal(s.tests[0].assertions[0].line,5)
  assert.equal(p.items.length,0)
  const source=path=>f.call('witnessSource',{snapshotId:s.id,path})
  assert.equal((await source('invoice.mjs')).text,impl)
  for(const name of ['../invoice.mjs','.env','ignored.test.js','private/private.test.mjs'])await assert.rejects(source(name))
  for(const edit of [{path:'invoice.test.mjs'},{find:' '},{find:'does not exist'},{text:change.find},{path:'../invoice.mjs'}])
    await assert.rejects(f.run(s,0,{...change,...edit}))
  await assert.rejects(f.call('witnessStart',{snapshotId:s.id,testId:s.tests[0].id,assertionLine:6,change}))
  f.desk.witness.execute=()=>assert.fail('Stale captures should not run')
  f.put('invoice.mjs',impl.replace('403','404'))
  assert.ok((await f.state()).stale)
  assert.match((await f.run(s)).detail,/checkout or file scope/)
  const fresh=await f.discover()
  assert.notEqual(s.id,fresh.id)
  await assert.rejects(f.run(s),/Discover tests again/)
  assert.equal((await source('invoice.mjs')).text,impl)
  policy.access.test='deny'
  await assert.rejects(f.run(fresh),/denies/)
})

test('a reviewed change affects only its isolated phase, replay verifies bytes after the repo moves',async t=>{
  const f=await fixture(t), s=await f.discover()
  const inputs=[], limits=[]
  f.desk.witness.execute=async({dir,test,assertion,changedPath,seconds})=>{
    limits.push(seconds)
    assert.notEqual(dir,f.dir)
    assert.equal(readFileSync(join(dir,test.path),'utf8'),tests)
    assert.equal(assertion.line,5)
    inputs.push(readFileSync(join(dir,change.path),'utf8'))
    writeFileSync(join(dir,test.path),'transient output')
    return {status:changedPath?'failed':'passed',assertionHit:!!changedPath,detail:'verified',output:'captured'}
  }
  const result=await f.run(s)
  assert.equal(result.status,'detected')
  assert.deepEqual(inputs,[impl,impl.replace('403','200'),impl])
  assert.deepEqual(limits,Array(3).fill(result.conditions.seconds))
  assert.equal(result.conditions.fileCount,s.files.length)
  assert.equal(readFileSync(join(f.dir,change.path),'utf8'),impl)
  assert.deepEqual(result.phases.map(p=>p.phase),['control','changed','restored'])
  renameSync(f.dir,f.dir+' moved')
  f.reopen()
  const view=await f.state()
  assert.ok(view.stale)
  assert.equal(view.history[0].status,'detected')
  const replay=()=>f.call('witnessRecord',{id:result.id})
  assert.deepEqual(await replay(),result)
  const another=await f.desk.handle({action:'connect',path:f.dir+' moved'})
  await assert.rejects(f.call('witnessRecord',{id:result.id,project:another}),/missing/)
  await assert.rejects(f.call('witnessSource',{project:another,path:'invoice.mjs',snapshotId:s.id}),/missing/)
  f.desk.db.exec("UPDATE witness_blobs SET bytes=x'00'")
  await assert.rejects(replay(),/damaged/)
})

test('a failed control, unrelated failure, bad restoration or interrupted work cannot count as detection',async t=>{
  const f=await fixture(t), s=await f.discover()
  for(const [sequence,status] of [['f','inconclusive'],['pxp','inconclusive'],['pff','inconclusive'],['ppp','missed'],['pi','inconclusive'],['pe','error']]) {
    let index=0
    f.desk.witness.execute=async()=>{
      const row=sequence[index++]
      return {status:row==='e'?'error':row==='i'?'inconclusive':row==='p'?'passed':'failed',assertionHit:row==='f',detail:'fixture'}
    }
    const result=await f.run(s)
    assert.equal(result.status,status,sequence)
    assert.equal(index,sequence.length)
  }
  const partial=(await f.state()).history[0]
  f.desk.witness.store.save(f.project,{...partial,status:'running',phases:[{phase:'control',status:'passed'}]})
  const name='hatt-witness-'+randomUUID()
  const scratch=await f.desk.witness.scratch(name)
  mkdirSync(scratch)
  f.desk.witness.store.reserve(f.project,name,false)
  f.reopen()
  await f.settle()
  assert.ok(!existsSync(scratch))
  const record=await f.call('witnessRecord',{id:partial.id})
  assert.equal(record.status,'interrupted')
  assert.equal(record.phases.length,1)
})

test('a literal edit preserves mixed line endings and does not interpret substitution characters',async t=>{
  const f=await fixture(t)
  const source='// start\r\n// unmodified\n// next\n'+impl
  f.put('invoice.mjs',source)
  const snap=await f.discover()
  const inputs=[]
  f.desk.witness.execute=async({dir})=>{
    inputs.push(readFileSync(join(dir,change.path),'utf8'))
    return {status:'passed'}
  }
  const result=await f.run(snap,0,{path:change.path,find:'unmodified\n// next',text:'$&\n// replacement'})
  assert.equal(result.status,'missed')
  assert.deepEqual(inputs,[source,'// start\r\n// $&\n// replacement\n'+impl,source])
})

test('cancellation keeps completed phases, blocks overlap and releases the idle guard',async t=>{
  const f=await fixture(t), s=await f.discover()
  const ready=Promise.withResolvers()
  f.desk.witness.execute=async({signal,changedPath})=>{
    if(!changedPath)return {status:'passed'}
    ready.resolve()
    await delay(30000,null,{signal})
  }
  const op=f.run(s)
  await ready.promise
  assert.throws(()=>requireIdle(f.desk),/active runs/)
  assert.equal((await f.state()).job.phase,'changed')
  assert.equal((await f.call('witnessActivity')).job.phase,'changed')
  await assert.rejects(f.call('witnessDiscover'),/already running/)
  await f.call('witnessCancel')
  const result=await op
  assert.equal(result.status,'cancelled')
  assert.equal(result.phases.length,1)
  requireIdle(f.desk)
  await f.call('witnessDiscover')
  await f.call('witnessCancel')
  const after=await f.settle()
  assert.match(after.error,/Cancelled/)
  assert.equal(after.snapshot.id,s.id)
})

test('live isolated Node run, strict detection and weak miss leave the original Git checkout intact',
  {skip:process.env.HATT_WITNESS_LIVE!=='1',timeout:180000},async t=>{
    const f=await fixture(t)
    const original=await git(f.dir,['status','--porcelain'])
    const head=await revision(f.dir)
    const s=await f.discover()
    const plain=await f.run(s,0,null)
    assert.equal(plain.status,'passed',JSON.stringify(plain))
    for(const [n,status] of [[0,'detected'],[1,'missed']]) {
      const r=await f.run(s,n)
      assert.equal(r.status,status,JSON.stringify(r))
      assert.deepEqual(r.phases.map(p=>p.status),['passed',n?'passed':'failed','passed'])
    }
    assert.equal(await revision(f.dir),head)
    assert.equal(await git(f.dir,['status','--porcelain']),original)
    assert.equal(readFileSync(join(f.dir,'invoice.mjs'),'utf8'),impl)
    assert.equal(readFileSync(join(f.dir,'invoice.test.mjs'),'utf8'),tests)
  })

test('live offline Vitest replays the strict and weak experiments across a commit and a restart',
  {skip:!process.env.HATT_WITNESS_VITEST_IMAGE,timeout:180000},async t=>{
    const f=await fixture(t)
    const policy=defaultsFor('worker')
    policy.environment='docker'
    policy.image=process.env.HATT_WITNESS_VITEST_IMAGE
    f.desk.get(f.project).config.profiles={worker:policy}
    f.put('access.ts','export const response = (paid: boolean) => paid ? 200 : 403\n')
    f.put('access.test.ts',[
      "import {describe,expect,test} from 'vitest'",
      "import {response} from './access'",
      "describe('invoices',()=>{",
      "  test('denies unpaid',()=>{",
      "    expect(response(false))",
      "      .toBe(403)",
      "  })",
      "  test('has status',()=>expect(response(false)).toBeGreaterThan(0))",
      "})"
    ].join('\n'))
    const status=await git(f.dir,['status','--porcelain'])
    const s=await f.discover()
    const ids=s.tests.flatMap((test,n)=>test.framework==='vitest'?[n]:[])
    assert.equal(ids.length,2)
    const patch={...change,path:'access.ts'}
    const strict=await f.run(s,ids[0],patch)
    assert.equal(strict.status,'detected',JSON.stringify(strict))
    assert.equal(strict.phases[1].expected,'403')
    assert.equal(strict.phases[1].actual,'200')
    assert.match(strict.environment,/sha256:/)
    const weak=await f.run(s,ids[1],patch)
    assert.equal(weak.status,'missed',JSON.stringify(weak))
    assert.equal(await git(f.dir,['status','--porcelain']),status)
    await git(f.dir,['add','access.ts','access.test.ts'])
    await git(f.dir,['commit','-qm','Commit invoice implementation'])
    assert.notEqual((await f.discover()).id,s.id)
    f.reopen()
    for(const record of [strict,weak])assert.deepEqual(await f.call('witnessRecord',{id:record.id}),record)
  })

const rustPath='billing/src/lib.rs'
const rustChange={path:rustPath,find:'else { 403 }',text:'else { 200 }'}
const rustSource=[
  'pub fn response(paid: bool) -> u16 { if paid { 200 } else { 403 } }',
  '#[cfg(test)]',
  'mod checks {',
  '    use super::response;',
  '    #[test]',
  '    fn denies_unpaid() {',
  '        assert_eq!(response(false), 403);',
  '    }',
  '    #[test]',
  '    fn returns_a_status() {',
  '        assert!(response(false) > 0);',
  '    }',
  '    #[test]',
  '    fn denies_unpaid_other() { panic!("the selector was not exact"); }',
  '    #[ignore]',
  '    #[test]',
  '    fn later() { assert!(false); }',
  '}',
].join('\r\n')

function rustProject(f) {
  for(const path of ['billing/src','billing/tests'])mkdirSync(join(f.dir,path),{recursive:true})
  f.put('Cargo.toml','[workspace]\nmembers = ["billing"]\nresolver = "2"\n')
  f.put('billing/Cargo.toml','[package]\nname = "billing"\nversion = "0.1.0"\nedition = "2021"\n')
  f.put(rustPath,rustSource)
  f.put('billing/src/unused.rs','pub fn other() -> u16 { 403 }\n')
  f.put('billing/tests/service.rs','#[test]\nfn denies_unpaid() {\n    assert_eq!(billing::response(false), 403);\n}\n')
}

test('Rust experiments allow a co-located implementation while protecting test code and locations',async t=>{
  const f=await fixture(t)
  rustProject(f)
  mkdirSync(join(f.dir,'.cargo'))
  f.put('.cargo/credentials','excluded')
  f.put('.cargo/credentials.toml','excluded')
  const s=await f.discover()
  assert.ok(!s.files.some(path=>path.includes('credentials')))
  const selected=s.tests.findIndex(row=>row.path===rustPath && row.name==='denies_unpaid')
  assert.ok(selected>=0)
  assert.deepEqual(s.implementations.rust,[rustPath,'billing/src/unused.rs'])
  const row=s.tests[selected]
  if(linux) {
    // Local Rust toolchains are supported on Windows only. Docker runs them here.
    assert.match(row.reason,/choose Docker/)
    await assert.rejects(f.run(s,selected,rustChange),/choose Docker/)
    return
  }
  assert.equal(row.reason,'')
  assert.equal(row.selector,'checks::denies_unpaid')
  assert.equal(row.assertions[0].line,7)
  for(const edit of [
    {find:'false), 403',text:'false), 200'},
    {find:'#[cfg(test)]',text:''},
    {find:'else { 403 }',text:'else {\n200 }'},
    {path:'billing/tests/service.rs',find:'403',text:'200'},
    change,
  ])await assert.rejects(f.run(s,selected,{...rustChange,...edit}))
  await assert.rejects(f.run(s,s.tests.findIndex(row=>row.name==='later'),null),/ignor/i)
  assert.deepEqual((await f.state()).history,[])
  const copies=[]
  f.desk.witness.execute=async({dir,test,assertion})=>{
    copies.push(readFileSync(join(dir,test.path),'utf8'))
    assert.equal(assertion.line,7)
    return {status:'passed'}
  }
  assert.equal((await f.run(s,selected,rustChange)).status,'missed')
  assert.deepEqual(copies,[rustSource,rustSource.replace(rustChange.find,rustChange.text),rustSource])
  const policy=defaultsFor('worker')
  policy.exclude=['Cargo.toml','billing/Cargo.toml']
  f.desk.get(f.project).config.profiles={worker:policy}
  const withoutManifest=await f.discover()
  const blocked=withoutManifest.tests.findIndex(t=>t.path===rustPath && t.name==='denies_unpaid')
  assert.match(withoutManifest.tests[blocked].reason,/Cargo\.toml/)
  await assert.rejects(f.run(withoutManifest,blocked,null),/Cargo\.toml/)
})

for(const [runtime,enabled] of [['MXC',process.env.HATT_WITNESS_RUST_LIVE==='1'],['Docker',!!process.env.HATT_WITNESS_RUST_IMAGE]]) {
  test('live offline Rust '+runtime+' selects one workspace test, detects and misses changes, and replays after restart',
    {skip:!enabled,timeout:360000},async t=>{
      const f=await fixture(t)
      rustProject(f)
      if(runtime==='Docker') {
        const policy=defaultsFor('worker')
        policy.environment='docker'
        policy.image=process.env.HATT_WITNESS_RUST_IMAGE
        f.desk.get(f.project).config.profiles={worker:policy}
      }
      const before=await git(f.dir,['status','--porcelain'])
      const s=await f.discover()
      const select=(path,name)=>s.tests.findIndex(row=>row.path===path && row.name===name)
      const strong=select(rustPath,'denies_unpaid')
      const integration=select('billing/tests/service.rs','denies_unpaid')
      const plain=await f.run(s,strong,null)
      assert.equal(plain.status,'passed',JSON.stringify(plain))
      const detected=await f.run(s,runtime==='Docker'?integration:strong,rustChange)
      assert.equal(detected.status,'detected',JSON.stringify(detected))
      assert.deepEqual(detected.phases.map(row=>row.status),['passed','failed','passed'])
      assert.equal(detected.phases[1].assertionHit,true)
      const weak=await f.run(s,select(rustPath,'returns_a_status'),rustChange)
      assert.equal(weak.status,'missed',JSON.stringify(weak))
      const broken=await f.run(s,strong,{...rustChange,text:'else { missing_name }'})
      assert.ok(['error','inconclusive'].includes(broken.status),JSON.stringify(broken))
      assert.equal(broken.phases[0].status,'passed')
      assert.ok(!broken.phases[1].assertionHit)
      const excluded=await f.run(s,strong,{path:'billing/src/unused.rs',find:'403',text:'200'})
      assert.equal(excluded.status,'inconclusive',JSON.stringify(excluded))
      assert.equal(await git(f.dir,['status','--porcelain']),before)
      assert.equal(readFileSync(join(f.dir,rustPath),'utf8'),rustSource)
      assert.ok(!existsSync(join(f.dir,'target')))
      assert.ok(!existsSync(join(f.dir,'Cargo.lock')))
      f.put(rustPath,'// new working tree\n')
      await f.discover()
      f.reopen()
      assert.deepEqual(await f.call('witnessRecord',{id:detected.id}),detected)
      assert.equal((await f.call('witnessSource',{snapshotId:s.id,path:rustPath})).text,rustSource)
    })
}
