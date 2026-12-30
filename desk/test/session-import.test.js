import test from 'node:test'
import assert from 'node:assert/strict'
import {sessionSummary} from '../../web/session-import.js'

const timestamp='2026-03-02T01:15:30+03:00'
const secret='PRIVATE_SAMPLE_TEXT'
const file=(...records)=>new File([records.map(r=>JSON.stringify(r)).join('\r\n')],secret+'.jsonl')
const claude=(uuid,extra={})=>({type:'user',uuid,sessionId:'test-session',timestamp,
  entrypoint:'cli',message:{role:'user',content:secret},...extra})
const usage={type:'assistant',sessionId:'test-session',message:{usage:{input_tokens:0}}}
const meta={type:'session_meta',payload:{id:'test-thread',source:'exec',cwd:secret}}
const event=(type,extra={})=>({type:'event_msg',timestamp,payload:{type,...extra}})

test('Claude import counts user input, excludes tool feedback and private text, and preserves stable IDs',async()=>{
  const log=file(claude('a'),claude('a'),claude('b',{message:{role:'user',content:[{type:'text',text:secret}]}}),
    claude('c',{message:{role:'user',content:[{type:'tool_result',content:secret}]}}),
    claude('d',{isMeta:true}),claude('e',{isCompactSummary:true}),usage)
  const summary=await sessionSummary([log])
  assert.equal(summary.version,1)
  const [session]=summary.sessions
  assert.equal(session.provider,'claude')
  assert.equal(session.origin,'interactive')
  assert.equal(session.usage,true)
  assert.equal(session.inputs.length,2)
  assert.match(session.session,/^[a-f0-9]{64}$/)
  assert.match(session.inputs[0][0],/^[a-f0-9]{64}$/)
  assert.equal(session.inputs[0][1],'2026-03-01')
  assert.doesNotMatch(JSON.stringify(summary),/PRIVATE_SAMPLE_TEXT|test-session|test-thread/)
  assert.deepEqual(await sessionSummary([log]),summary)
})

test('Codex counts one input per turn across old and new event shapes, never tool and assistant messages',async()=>{
  const log=file(meta,event('task_started',{turn_id:'turn-1'}),
    event('user_message',{message:secret}),
    event('item_completed',{turn_id:'turn-1',item:{type:'UserMessage',id:'1',content:secret}}),
    event('item_completed',{turn_id:'turn-2',item:{type:'UserMessage',id:'2'}}),
    event('item_completed',{turn_id:'turn-3',item:{type:'AgentMessage',id:'3'}}),
    {type:'response_item',payload:{type:'message',role:'user'}},
    event('token_count',{info:{total_token_usage:{input_tokens:123}}}))
  const {sessions:[row]}=await sessionSummary([log])
  assert.equal(row.provider,'codex')
  assert.equal(row.origin,'headless')
  assert.equal(row.usage,true)
  assert.equal(row.inputs.length,2)
  assert.doesNotMatch(JSON.stringify(row),/PRIVATE_SAMPLE_TEXT|test-thread|turn-/)
  const {sessions:[legacy]}=await sessionSummary([file({...meta,payload:{id:'test-thread',source:'cli'}},
    event('task_started',{turn_id:'turn-1'}),event('user_message'))])
  assert.equal(legacy.origin,'interactive')
  assert.deepEqual(legacy.inputs,[row.inputs[0].slice(0,2)])
  assert.equal(legacy.usage,false)
})

test('separates unknown, automated and owner-identified HATT traffic',async()=>{
  for(const [extra,origin] of [[{entrypoint:undefined},'unknown'],[{entrypoint:'sdk-cli'},'headless'],
    [{isSidechain:true},'headless'],[{entrypoint:'unrecognized'},'unknown']]){
    const log=file(claude('test',extra))
    assert.equal((await sessionSummary([log])).sessions[0].origin,origin)
    assert.equal((await sessionSummary([log],'hatt')).sessions[0].origin,'hatt')
  }
})

test('unsupported or corrupted logs fail without exposing their contents',async()=>{
  for(const bad of [new File([secret],secret),file(meta),file({}),file(claude('x',{timestamp:'bad'})),
    file(claude('a'),claude('b',{sessionId:'other'})),file(claude('a'),meta)]){
    await assert.rejects(sessionSummary([bad]),error=>!error.message.includes(secret))
  }
})

test('input dates require a valid day and explicit zone and cannot change for one ID',async()=>{
  for(const value of ['2026-02-30T12:00:00Z','2026-03-02T01:00:00','12/31/2026','2026-03-02T24:00:00Z'])
    await assert.rejects(sessionSummary([file(claude('a',{timestamp:value}))]),/dated input/)
  await assert.rejects(sessionSummary([file(claude('a'),claude('a',{timestamp:'2026-03-03T00:00:00Z'}))]),/dated input/)
})

test('Codex turn context, unknown client and usage record work without relying on response content',async()=>{
  const unknown={type:'session_meta',payload:{id:'thread-id',source:'custom'}}
  const ctx={type:'turn_context',payload:{turn_id:'turn-1'}}
  const tokens={type:'token_usage_record',payload:{usage:{total_tokens:7}}}
  const {sessions:[row]}=await sessionSummary([file(unknown,ctx,event('user_message'),tokens)])
  assert.equal(row.origin,'unknown')
  assert.equal(row.usage,true)
  assert.equal(row.inputs.length,1)
  await assert.rejects(sessionSummary([file(unknown,ctx,event('task_complete'),event('user_message'))]),/dated input/)
})
