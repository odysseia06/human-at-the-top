import test from 'node:test'
import assert from 'node:assert/strict'
import {DatabaseSync} from 'node:sqlite'
import {mkdtempDisposableSync,readFileSync} from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {Desk} from '../desk.js'
import {sessionSummary} from '../../web/session-import.js'

function fixture(t) {
  const dir=mkdtempDisposableSync(path.join(os.tmpdir(),'session-import-'))
  let desk=new Desk(dir.path)
  t.after(()=>{desk.db.close();dir.remove()})
  return {
    dir:dir.path,call:(action,input={})=>desk.handle({action,...input}),
    restart(){desk.db.close();desk=new Desk(dir.path)}
  }
}
const id=s=>s.repeat(64)
const input=(s,day='2026-01-04')=>[id(s),day]
const record=(extra={})=>({provider:'claude',origin:'interactive',session:id('a'),usage:false,inputs:[input('1')],...extra})
const summary=(...sessions)=>({version:1,sessions})
const save=async(call,data)=>{
  const preview=await call('sessionPreview',{summary:data})
  return call('sessionImport',{token:preview.token})
}
test('preview writes nothing, approval is bound to the preview, and reimport only adds new turns',async t=>{
  const {call,restart}=fixture(t)
  const first=summary(record())
  const extended=summary(record({inputs:[input('1'),input('2','2026-01-05')],usage:true}))
  const preview=await call('sessionPreview',{summary:first})
  assert.equal(preview.added,1)
  assert.deepEqual(await call('importedSessions'),[])
  await call('sessionPreview',{summary:extended})
  await assert.rejects(call('sessionImport',{token:preview.token}),/preview/i)
  assert.deepEqual(await call('importedSessions'),[])
  const saved=await save(call,first)
  assert.equal(saved.added,1)
  restart()
  const same=await call('sessionPreview',{summary:first})
  assert.equal(same.added,0)
  assert.equal(same.known,1)
  const next=await save(call,extended)
  assert.equal(next.added,1)
  assert.equal(next.known,1)
  assert.equal(next.rows[0].first,'2026-01-05')
  assert.equal(next.rows[0].last,'2026-01-05')
  assert.deepEqual(await call('importedSessions'),[{provider:'claude',origin:'interactive',
    sessions:1,inputs:2,metered:1,first:'2026-01-04',last:'2026-01-05'}])
  assert.equal((await call('learning')).total,0)
  assert.equal((await call('workflowReview')).decisions,0)
})
test('source deletion, overlapping records and conflicting classifications stay separate',async t=>{
  const {call,restart}=fixture(t)
  const other=record({provider:'codex',origin:'headless',usage:true})
  const data=summary(record(),record(),other,record({session:id('b'),origin:'hatt',inputs:[input('3')]}))
  const preview=await call('sessionPreview',{summary:data})
  assert.equal(preview.added,3)
  assert.equal(preview.known,1)
  await call('sessionImport',{token:preview.token})
  await assert.rejects(call('sessionImport',{token:preview.token}),/preview/i)
  const conflict=summary(record({origin:'unknown',inputs:[input('1'),input('2')]}),
    record({session:id('c')}),record({inputs:[input('1','2026-01-01')]}))
  const report=await call('sessionPreview',{summary:conflict})
  assert.equal(report.conflicts,4)
  assert.equal(report.added,0)
  assert.equal((await call('importedSessions')).length,3)
  const row=(await call('importedSessions')).find(r=>r.origin==='interactive')
  await assert.rejects(call('sessionRemove',{...row,inputs:5}),/changed/i)
  await call('sessionRemove',row)
  restart()
  assert.deepEqual((await call('importedSessions')).map(r=>r.origin).sort(),['hatt','headless'])
  await assert.rejects(call('sessionImport',{token:report.token}),/preview/i)
})
test('late usage alone updates coverage without adding an input or losing measured usage',async t=>{
  const {call}=fixture(t)
  await save(call,summary(record()))
  const preview=await call('sessionPreview',{summary:summary(record({usage:true}))})
  assert.equal(preview.added,0)
  assert.equal(preview.upgrades,1)
  await save(call,summary(record({usage:true})))
  assert.equal((await call('importedSessions'))[0].metered,1)
  assert.equal((await call('sessionPreview',{summary:summary(record())})).upgrades,0)
})
test('only versioned metadata may persist, never raw identifiers, paths or content',async t=>{
  const {call,dir}=fixture(t)
  const privateText='private-test-marker'
  for(const value of [{version:2,sessions:[record()]},summary(record({prompt:privateText})),
    summary(record({usage:1})),summary(record({session:privateText})),summary(record({provider:'other'})),
    summary(record({inputs:[input('a','2026-02-30')]})),summary(record({origin:'manual'})),
    summary(record({inputs:[[id('a'),'2026-01-05',privateText]]})),summary(record({inputs:Array(8001).fill(input('1'))}))])
    await assert.rejects(call('sessionPreview',{summary:value}),e=>!e.message.includes(privateText))
  const row={type:'user',uuid:privateText,sessionId:privateText,entrypoint:'cli',timestamp:'2026-01-01T00:00:00Z',
    message:{role:'user',content:privateText},cwd:privateText}
  await save(call,await sessionSummary([new File([JSON.stringify(row)],privateText)]))
  assert.equal(readFileSync(path.join(dir,'desk.sqlite')).includes(privateText),false)
  assert.doesNotMatch(JSON.stringify(await call('importedSessions')),/private-test-marker|[0-9a-f]{64}/)
})

test('conflicting files never win by file order and removing a group clears every saved turn',async t=>{
  const {call}=fixture(t)
  const batch=[record(),record({origin:'unknown'}),record({session:id('b'),inputs:[input('2')]}),
    record({session:id('c'),inputs:[input('2')]}),
    record({session:id('d'),inputs:[input('3'),input('4')]})]
  for(const files of [batch,[...batch].reverse()]){
    const preview=await call('sessionPreview',{summary:summary(...files)})
    assert.equal(preview.conflicts,4)
    assert.equal(preview.added,2)
  }
  await save(call,summary(...batch))
  const [group]=await call('importedSessions')
  assert.equal(group.sessions,1)
  assert.equal(group.inputs,2)
  await call('sessionRemove',group)
  assert.deepEqual(await call('importedSessions'),[])
})

test('an expired preview cannot import and a failed insert rolls back the whole batch',async t=>{
  t.mock.timers.enable({apis:['setTimeout']})
  const {call,dir}=fixture(t)
  const data=summary(record({inputs:[input('1'),input('2')]}))
  const {token}=await call('sessionPreview',{summary:data})
  t.mock.timers.tick(10*60*1000)
  await assert.rejects(call('sessionImport',{token}),/preview/i)
  const db=new DatabaseSync(path.join(dir,'desk.sqlite'))
  try {
    db.exec(`CREATE TRIGGER reject_second BEFORE INSERT ON imported_inputs WHEN NEW.event='${id('2')}'
      BEGIN SELECT RAISE(ABORT,'test interruption'); END`)
    await assert.rejects(save(call,data),/test interruption/)
    assert.deepEqual(await call('importedSessions'),[])
  } finally {db.close()}
})
