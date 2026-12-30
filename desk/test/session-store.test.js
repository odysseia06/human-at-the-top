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
    get desk(){return desk},dir:dir.path,call:(action,input={})=>desk.handle({action,...input}),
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
  const [{version,...row}]=await call('importedSessions')
  assert.ok(version)
  assert.deepEqual(row,{provider:'claude',origin:'interactive',
    sessions:1,inputs:2,metered:1,first:'2026-01-04',last:'2026-01-05'})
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

test('a failed desk write rolls back import and removal and leaves the refresh sequence unchanged',async t=>{
  const w=fixture(t)
  const refuse=()=>w.desk.db.exec(`CREATE TEMP TRIGGER refuse BEFORE INSERT ON desk
    BEGIN SELECT RAISE(ABORT,'desk write failed'); END`)
  const seq=w.desk.state.seq
  refuse()
  await assert.rejects(save(w.call,summary(record())),/desk write failed/)
  assert.equal(w.desk.state.seq,seq)
  w.restart()
  assert.deepEqual(await w.call('importedSessions'),[])
  await save(w.call,summary(record()))
  const [row]=await w.call('importedSessions')
  refuse()
  await assert.rejects(w.call('sessionRemove',row),/desk write failed/)
  w.restart()
  assert.equal((await w.call('importedSessions'))[0].inputs,1)
})

test('a stale confirmation cannot remove replacement inputs with identical counts and dates',async t=>{
  const {call}=fixture(t)
  await save(call,summary(record()))
  const [old]=await call('importedSessions')
  await call('sessionRemove',(await call('importedSessions'))[0])
  await save(call,summary(record({inputs:[input('2')]})))
  await assert.rejects(call('sessionRemove',old),/changed/i)
  assert.equal((await call('importedSessions'))[0].inputs,1)
})

const codexLog=(turn,item,day='2026-01-05')=>{
  const rows=[{type:'session_meta',payload:{id:'opaque-thread',source:'cli'}}]
  if(turn)rows.push({type:'turn_context',payload:{turn_id:turn}})
  rows.push({type:'event_msg',timestamp:day+'T01:02:03Z',payload:item?
    {type:'item_completed',item:{type:'UserMessage',id:item}}:{type:'user_message'}})
  return new File([rows.map(row=>JSON.stringify(row)).join('\n')],'example.jsonl')
}

test('overlapping Codex item and turn IDs count once across files, restarts and source removal',async t=>{
  const {call,restart}=fixture(t)
  const bare=codexLog(null,'private-item'),both=codexLog('private-turn','private-item')
  const turn=codexLog('private-turn',null)
  for(const [first,second] of [[bare,both],[both,bare],[turn,both]]) {
    assert.equal((await save(call,await sessionSummary([first]))).added,1)
    restart()
    const data=await sessionSummary([second])
    assert.doesNotMatch(JSON.stringify(data),/private-|opaque-thread/)
    const result=await save(call,data)
    assert.equal(result.added,0)
    assert.equal(result.known,1)
    restart()
    const overlap=await call('sessionPreview',{summary:await sessionSummary([turn,bare,both])})
    assert.equal(overlap.known,3)
    const rows=await call('importedSessions')
    assert.equal(rows[0].inputs,1)
    await call('sessionRemove',rows[0])
  }
  for(const files of [[bare,turn,both],[both,turn,bare]]) {
    const result=await call('sessionPreview',{summary:await sessionSummary(files)})
    assert.equal(result.added,1)
    assert.equal(result.known,2)
  }
  const conflict=await sessionSummary([bare,codexLog('private-turn','private-item','2026-01-06')])
  assert.equal((await call('sessionPreview',{summary:conflict})).conflicts,2)
})

test('ambiguous Codex IDs do not merge unrelated saved inputs',async t=>{
  const {call}=fixture(t)
  await save(call,await sessionSummary([codexLog('turn-a',null),codexLog(null,'item-b')]))
  const summary=await sessionSummary([codexLog('turn-a','item-b')])
  const result=await call('sessionPreview',{summary})
  assert.equal(result.conflicts,1)
  assert.equal(result.added,0)
  assert.equal((await call('importedSessions'))[0].inputs,2)
})

test('an item cannot switch turns after its first confirmed link',async t=>{
  const {call,restart}=fixture(t)
  await save(call,await sessionSummary([codexLog(null,'message'),codexLog('first','message')]))
  restart()
  const report=await call('sessionPreview',{summary:await sessionSummary([codexLog('other','message')])})
  assert.equal(report.conflicts,1)
  assert.equal(report.links,0)
  assert.equal((await save(call,await sessionSummary([codexLog('other',null)]))).added,1)
})

test('old Codex rows can gain aliases without keeping raw IDs, and removal forgets the links',async t=>{
  const w=fixture(t)
  const data=await sessionSummary([codexLog('turn-marker','item-marker')])
  const [session]=data.sessions
  const [turn,day]=session.inputs[0]
  const old={...session,inputs:[[Buffer.from(turn,'base64').toString('hex'),day]]}
  await save(w.call,summary(old))
  w.restart()
  for(const inputs of [[[turn,day,'item-marker']],[[turn,day,null]],[[turn,day,'x'.repeat(44)]]])
    await assert.rejects(w.call('sessionPreview',{summary:{version:2,sessions:[{...session,inputs}]}}),/Invalid session/)
  const linked=await save(w.call,data)
  assert.equal(linked.added,0)
  assert.equal(linked.links,1)
  assert.equal((await w.call('sessionPreview',{summary:data})).links,0)
  assert.doesNotMatch(readFileSync(path.join(w.dir,'desk.sqlite'),'latin1'),/item-marker|turn-marker/)
  await w.call('sessionRemove',(await w.call('importedSessions'))[0])
  assert.equal(w.desk.db.prepare('SELECT count(*) AS n FROM codex_input_aliases').get().n,0)
})
