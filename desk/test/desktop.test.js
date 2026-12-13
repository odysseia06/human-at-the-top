import test from 'node:test'
import assert from 'node:assert/strict'
import {spawn} from 'node:child_process'
import {createInterface} from 'node:readline'
import {mkdtempSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {once} from 'node:events'
import {setTimeout as delay} from 'node:timers/promises'

test('desktop pipes preserve request IDs, workspace lock, evidence and safe quit', {timeout:90000}, async t=>{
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
    const child=spawn(process.execPath,['desk/desktop.js'],{windowsHide:true,env:{...process.env,HATT_HOME:home}})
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
  assert.equal((await request(null,true)).value,true)
  const reopened=start()
  assert.equal((await reopened({action:'view'})).value.project.id,project)
  assert.equal((await reopened(null,true)).value,true)
})
