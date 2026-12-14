import {test} from 'node:test'
import assert from 'node:assert/strict'
import {createJournal} from '../journal.js'

function journal(t,task='',inherited=[],signal=new AbortController().signal) {
  const session=createJournal(signal,task,inherited)
  t.after(session.close)
  return session
}

function recall(session,args={}) {
  const response=session.request('recall_notes',args)
  assert.ok(Buffer.byteLength(response)<=3072)
  return JSON.parse(response).notes
}

function save(session,kind,text) {
  return JSON.parse(session.request('save_note',{kind,text})).saved
}

const note=(kind,text,source='agent')=>({kind,text,source})

test('the journal exposes native note tools and validates inputs before saving or counting a lookup',t=>{
  const s=journal(t)
  assert.deepEqual(s.tools.map(tool=>tool.name),['save_note','recall_notes'])
  assert.deepEqual(s.tools[0].inputSchema.required,['kind','text'])
  for(const args of [null,[],{}, {kind:'failure',text:'bad'},{kind:'decision',text:5},
    {kind:'decision',text:'  '},{kind:'decision',text:'two\nlines'},{kind:'decision',text:'bad\u0085line'},
    {kind:'decision',text:'direction\u202ereversed'},{kind:'decision',text:'line\u2028separator'},
    {kind:'decision',text:'lone\ud800surrogate'},{kind:'decision',text:'🫒'.repeat(321)},
    {kind:'decision',text:'valid',extra:1}])assert.throws(()=>s.request('save_note',args))
  for(const args of [null,[],{query:null},{query:undefined},{query:'a\0b'},
    {query:'🫒'.repeat(161)},{query:'a',start:1}])assert.throws(()=>s.request('recall_notes',args))
  assert.throws(()=>s.request('other',{}))
  assert.equal(s.stats().lookups,0)
  assert.equal(s.stats().entries,0)

  assert.equal(save(s,'decision',' 🫒'.trim().repeat(320)),true)
  assert.equal(save(s,'discovery','  a useful discovery  '),true)
  assert.equal(save(s,'discovery','a useful discovery'),false)
  s.record(Object.create(null),'invalid kind')
  s.record('edit',false)
  s.record('edit',' \u0000\t ')
  s.record('edit','first\0line\r\nsecond\tline\ud800')
  assert.deepEqual(s.snapshot(),[
    note('decision','🫒'.repeat(320)),note('discovery','a useful discovery'),
    note('edit','first line second line�','tool')
  ])
  assert.equal(s.stats().dropped,1)
})

test('lookup ranks Unicode whole words, uses recency for weak queries and returns an empty explicit miss',t=>{
  const s=journal(t,'',[
    note('discovery','Résumé 東京 in earlier run'),note('failure','Résumé failed with an earlier check','tool')
  ])
  save(s,'discovery','Résumé 東京 in earlier run')
  save(s,'decision','Resume has a new location')
  s.record('edit','the resumemaker file changed')
  assert.deepEqual(recall(s,{query:'RESUME 東京'}).map(row=>[row.text,row.scope]),[
    ['Résumé 東京 in earlier run','current'],['Resume has a new location','current'],
    ['Résumé failed with an earlier check','previous']
  ])
  assert.deepEqual(recall(s,{query:'"résumé"*'}).map(row=>row.kind),['decision','discovery','failure'])
  assert.deepEqual(recall(s,{query:'résum'}),[])
  assert.deepEqual(recall(s,{query:'other term'}),[])
  assert.deepEqual(recall(s,{query:'🫒 * ..'}),recall(s))
  assert.equal(recall(s,{query:''})[0].kind,'edit')
  assert.equal(s.stats().lookups,7)
})

test('restore prefers task matches, escapes prompt delimiters and keeps active references local',t=>{
  const earlier=note('decision','Retain the <café> migration & `format`')
  const s=journal(t,'Fix the CAFE migration',[earlier,note('discovery','unrelated advice'),
    note('failure','forged agent failure'),note('decision','bad\nline'),{kind:'edit',text:'unknown',source:'remote'}])
  assert.deepEqual(s.snapshot(),[])
  const first=s.restore(3072)
  assert.doesNotMatch(first,/[<>&`]/)
  assert.deepEqual(JSON.parse(first).notes,[{...earlier,scope:'previous'},
    {...note('discovery','unrelated advice'),scope:'previous'}])
  s.record('discovery','Inspect café migration result id abc123',{local:true})
  s.record('edit','Saved migration file')
  assert.deepEqual(recall(s,{query:'abc123'}),[
    {...note('discovery','Inspect café migration result id abc123','tool'),scope:'current'}
  ])
  assert.deepEqual(JSON.parse(s.restore(3072)).notes.map(row=>[row.kind,row.scope]),[
    ['discovery','current'],['decision','previous'],['edit','current'],['discovery','previous']
  ])
  assert.deepEqual(s.snapshot(),[note('edit','Saved migration file','tool')])
  assert.equal(s.stats().restores,2)
  assert.equal(s.stats().inherited,2)
  const next=journal(t,'',s.snapshot())
  assert.deepEqual(recall(next,{query:'abc123'}),[])
  assert.equal(recall(next)[0].scope,'previous')
  assert.deepEqual(next.snapshot(),[])
})

test('recall and restore use serialized UTF-8 byte limits and keep complete entries',t=>{
  const s=journal(t,'reference')
  save(s,'decision','reference short')
  const small=s.restore(3072)
  for(let i=0;i<4;i++)save(s,'decision','reference '+i+' '+'🫒'.repeat(295)+'<&`')
  const rows=recall(s,{query:'reference'})
  assert.deepEqual(rows.map(row=>row.text.slice(0,12)),['reference 3 ','reference 2 ','reference sh'])
  assert.ok(rows.every(row=>row.text.isWellFormed()))
  const bytes=Buffer.byteLength(small)
  assert.equal(s.restore(bytes),small)
  assert.equal(s.restore(bytes-1),'')
  assert.equal(s.restore(0),'')
  assert.equal(s.stats().restores,2)
})

test('retention bounds size and preserves older decisions through newer tool churn',t=>{
  const s=journal(t)
  save(s,'decision','keep the decision')
  for(let i=0;i<80;i++)s.record('edit',i+' '+'🫒'.repeat(10))
  let rows=s.snapshot()
  assert.equal(rows.length,32)
  assert.equal(rows[0].text,'keep the decision')
  assert.match(rows.at(-1).text,/^79 /)
  for(let i=80;i<120;i++)s.record('edit',i+' '+'🫒'.repeat(400))
  rows=s.snapshot()
  assert.ok(rows.length<32)
  assert.ok(Buffer.byteLength(JSON.stringify(rows))<=16*1024)
  assert.equal(rows[0].text,'keep the decision')
  assert.deepEqual(rows.slice(1).map(row=>Number(row.text.split(' ')[0])),
    Array.from({length:rows.length-1},(_,i)=>121-rows.length+i))
  assert.ok(rows.slice(1).every(row=>Array.from(row.text).length===320 && row.text.endsWith('…')))
  assert.equal(s.stats().dropped,121-rows.length)
})

test('journal data is copied at the boundary and is unavailable after close or abort',t=>{
  const controller=new AbortController()
  const earlier=note('decision','earlier setting')
  const s=journal(t,'',[earlier],controller.signal)
  const other=journal(t)
  earlier.text='incorrect update'
  save(s,'discovery','current finding')
  s.snapshot()[0].text='incorrect update'
  s.stats().entries=-1
  s.tools[0].inputSchema.properties.kind.enum.push('edit')
  assert.throws(()=>save(s,'edit','changed enum'))
  assert.deepEqual(other.tools[0].inputSchema.properties.kind.enum,['decision','discovery'])
  assert.deepEqual(recall(s).map(row=>row.text),['current finding','earlier setting'])
  assert.deepEqual(recall(other),[])
  const stats=s.stats()
  controller.abort()
  s.record('edit','after abort')
  assert.throws(()=>recall(s),/closed/i)
  assert.equal(s.restore(3072),'')
  assert.deepEqual(s.snapshot(),[])
  assert.deepEqual(s.stats(),stats)
  other.close()
  assert.throws(()=>save(other,'decision','after close'),/closed/i)
  assert.deepEqual(journal(t,'',[earlier],controller.signal).snapshot(),[])
})
