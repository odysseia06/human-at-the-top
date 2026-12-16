import test from 'node:test'
import {requiresMxc} from './mxc.js'
import assert from 'node:assert/strict'
import {execFileSync,spawn} from 'node:child_process'
import {createInterface} from 'node:readline'
import {mkdirSync,mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join,resolve} from 'node:path'
import {once} from 'node:events'
import {setTimeout as delay} from 'node:timers/promises'

const exe=process.platform==='win32'?'.exe':''
const runtime=process.env.HATT_TEST_PACKAGE && resolve(process.env.HATT_TEST_PACKAGE,'runtime')

test('desktop worker loads and answers quit before opening a workspace',()=>{
  const opts={cwd:runtime,encoding:'utf8',windowsHide:true,timeout:15000}
  if(runtime)assert.match(execFileSync(join(runtime,'hatt'+exe),['--version'],opts),/^hatt /)
  const reply=execFileSync(runtime?join(runtime,'node'+exe):process.execPath,['desk/desktop.js'],
    {...opts,input:'{"id":42,"quit":true}\n'})
  assert.deepEqual(JSON.parse(reply),{id:42,value:true})
})

test('desktop pipes preserve request IDs, workspace lock, evidence and safe quit', {...requiresMxc,timeout:90000}, async t=>{
  const home=mkdtempSync(join(tmpdir(),'hatt-desktop-'))
  const workers=[]
  t.after(async()=>{
    for(const worker of workers) {
      if(worker.process.exitCode===null)worker.process.stdin.end()
      await worker.closed
    }
    rmSync(home,{recursive:true,force:true,maxRetries:3})
  })
  function start() {
    const env={...process.env,HATT_HOME:home}
    if(runtime)env.HATT_CLI=join(runtime,'hatt'+exe)
    const child=spawn(runtime?join(runtime,'node'+exe):process.execPath,['desk/desktop.js'],{windowsHide:true,cwd:runtime,env})
    const pending=new Map()
    let next=0
    const worker={process:child,closed:once(child,'close'),request(input,quit=false){
      const id=++next
      const {promise,resolve}=Promise.withResolvers()
      pending.set(id,resolve)
      child.stdin.write(JSON.stringify({id,input,quit})+'\n')
      return promise
    }}
    createInterface({input:child.stdout}).on('line',line=>{
      const record=JSON.parse(line)
      if(record.notice)return
      assert.ok(pending.has(record.id))
      pending.get(record.id)(record)
      pending.delete(record.id)
    })
    workers.push(worker)
    return worker.request
  }
  const request=start()
  const [a,b]=await Promise.all([request({action:'view'}),request({action:'workspace'})])
  assert.ok(!a.error,a.error)
  const project=a.value.project.id
  assert.equal(b.value[0].id,project)
  assert.match((await request(null,true)).error,/active runs/)
  const second=start()
  assert.match((await second({action:'view'})).error,/already open/)
  assert.equal((await second(null,true)).value,true)
  const history=await request({action:'history',project})
  const brief=history.value.briefs[0].id
  assert.match((await request({action:'evidence',project,brief})).value,/<!DOCTYPE html>/)
  assert.ok((await request({action:'evidence',project,brief:'../other'})).error)
  for(let n=0;n<250;n++){
    if(!(await request({action:'view'})).value.globalBusy)break
    await delay(100)
  }
  const current=await request({action:'view'})
  assert.equal(current.value.project.items[0].status,'ready',current.value.project.items[0].error)
  const settle=async()=>{
    for(let n=0;n<300;n++){
      const result=await request({action:'witnessActivity',project})
      assert.ok(!result.error,result.error)
      if(!result.value.job)return
      await delay(100)
    }
    assert.fail('The desktop test job did not stop.')
  }
  // Use one of the reader's locked, already cached dependencies. Only the
  // disposable Daybook workspace is changed, before its first capture.
  if(process.env.HATT_WITNESS_RUST_LIVE==='1') {
    const dir=join(home,'Daybook')
    // App state can live below a different Rust project. Cargo must never
    // discover that project's manifest as the parent of the isolated copy.
    writeFileSync(join(home,'Cargo.toml'),'unrelated manifest')
    const lock=readFileSync(new URL('../../Cargo.lock',import.meta.url),'utf8').replaceAll('\r\n','\n')
    const item=lock.split('\n\n').find(section=>section.startsWith('[[package]]\nname = "itoa"\n'))
    assert.ok(item)
    mkdirSync(join(dir,'src'))
    writeFileSync(join(dir,'Cargo.toml'),'[package]\nname = "daybook"\nversion = "0.1.0"\nedition = "2021"\n[dependencies]\nitoa = "1"\n')
    writeFileSync(join(dir,'Cargo.lock'),'version = 4\n\n[[package]]\nname = "daybook"\nversion = "0.1.0"\ndependencies = ["itoa"]\n\n'+item+'\n')
    writeFileSync(join(dir,'src/lib.rs'),[
      'fn day() -> u16 { 23 }',
      '#[test]',
      'fn prints_day() {',
      '    assert_eq!(itoa::Buffer::new().format(day()), "23");',
      '}',
    ].join('\n'))
  }
  const scan=await request({action:'witnessDiscover',project})
  assert.ok(scan.value?.id,scan.error)
  await settle()
  const {value:view}=await request({action:'witness',project})
  assert.ok(view.snapshot,view.error)
  const selected=view.snapshot.tests.find(row=>row.name==='pads month and day')
  assert.ok(selected)
  assert.deepEqual(view.snapshot.implementations.node,['daybook.mjs'])
  let run
  if(process.env.HATT_WITNESS_LIVE==='1') {
    run=await request({action:'witnessStart',project,snapshotId:view.snapshot.id,testId:selected.id,
      assertionLine:selected.assertions[0].line,change:{path:'daybook.mjs',find:"padStart(2, '0')",text:"padStart(2, '9')"}})
    assert.ok(run.value?.id,run.error)
    await settle()
  }
  let rust
  if(process.env.HATT_WITNESS_RUST_LIVE==='1') {
    const test=view.snapshot.tests.find(row=>row.name==='prints_day')
    assert.ok(test)
    rust=await request({action:'witnessStart',project,snapshotId:view.snapshot.id,testId:test.id,
      assertionLine:test.assertions[0].line,change:{path:'src/lib.rs',find:'{ 23 }',text:'{ 31 }'}})
    assert.ok(rust.value?.id,rust.error)
    await settle()
  }
  assert.equal((await request(null,true)).value,true)
  const reopened=start()
  assert.equal((await reopened({action:'view'})).value.project.id,project)
  const restored=await reopened({action:'witness',project})
  assert.equal(restored.value.snapshot.id,view.snapshot.id)
  for(const experiment of [run,rust].filter(Boolean)) {
    const result=await reopened({action:'witnessRecord',project,id:experiment.value.id})
    assert.equal(result.value?.status,'detected',JSON.stringify(result))
    assert.deepEqual(result.value.phases.map(phase=>phase.status),['passed','failed','passed'])
  }
  assert.equal((await reopened(null,true)).value,true)
})
