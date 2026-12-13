import {test} from 'node:test'
import assert from 'node:assert/strict'
import {resultSession} from '../tool-results.js'

function session(t,signal=new AbortController().signal) {
  const s=resultSession(signal,'indexed')
  t.after(()=>s.close())
  return s
}

function search(session,query,start) {
  const response=session.request('search_results',{query,start})
  assert.ok(Buffer.byteLength(response)<=3072)
  return JSON.parse(response)
}

const opts={remaining:2}
test('BM25 ranks closer matches ahead of earlier captures and treats operators as words',t=>{
  const s=session(t)
  const documents=['one two match distant','match match match near','another item','match quiet','nothing']
  for(const [i,text] of documents.entries())assert.equal(s.present(text,{...opts,source:'input'+i}),text)
  assert.deepEqual(search(s,'MATCH').hits.map(h=>h.source),['input1','input3','input0'])
  assert.deepEqual(search(s,'match "near"').hits.map(h=>h.source),['input1'])
  assert.deepEqual(search(s,'match OR something*').hits,[])
  assert.equal(s.stats().ranked,3)
  assert.equal(s.stats().lookups,3)
  assert.equal(s.stats().indexed,5)
  assert.equal(s.stats().saved,0)
})

test('a word which crosses the default passage boundary remains searchable',t=>{
  const s=session(t)
  s.present('a '.repeat(698)+'opalword tail',opts)
  const [hit]=search(s,'opalword').hits
  assert.equal(hit.offset,1396)
})

test('ranked search pages are bounded, stable and exhaust the original matches',t=>{
  const s=session(t)
  const text='résumé '+'🧿'.repeat(240)
  const sources=Array.from({length:17},(_,i)=>'source'+i)
  for(const source of sources)s.present(text,{...opts,source})
  let start=0
  const seen=[]
  while(start!==null) {
    const page=search(s,'resume',start)
    assert.ok(page.hits.length>0 && page.hits.length<=6)
    seen.push(...page.hits.map(hit=>hit.source))
    start=page.next
    if(start!==null)assert.equal(start,seen.length)
  }
  assert.deepEqual(seen,sources)
  assert.deepEqual(search(s,'resume',500).hits,[])
  assert.ok(s.stats().lookupBytes>0)
})

test('hits resolve to the original characters after CRLF, marker bytes, Unicode and capture cuts',t=>{
  const s=session(t)
  const prefix='🧿 phrase\u0000 \x01 \x02 \ud800 token '
  const line=prefix+'isolate warning'
  const text='ready\r\n'.repeat(600)+line
  const excerpt=JSON.parse(s.present(text,{...opts,source:'test',failed:true,truncated:true}))
  const [hit]=search(s,'isolate warning').hits
  assert.equal(hit.id,excerpt.id)
  assert.equal(hit.line,601)
  assert.equal(hit.offset,prefix.length)
  assert.equal(hit.failed,true)
  assert.equal(hit.truncated,true)
  assert.ok(hit.snippet.includes('isolate warning'))
  const page=JSON.parse(s.inspect({id:hit.id,line:hit.line}))
  assert.deepEqual(page.lines,[line])
  assert.ok(page.failed && page.truncated)
})

test('large minified JSON supports direct drilldown and exact bounded page reconstruction',t=>{
  const s=session(t)
  const text=JSON.stringify({first:'🧿'.repeat(1200),task:{name:'opalword',note:'\u0000'.repeat(900)}})+'\r\nfinal'
  const {id}=JSON.parse(s.present(text,{...opts,source:'tasks.json'}))
  const [hit]=search(s,'opalword').hits
  assert.equal(hit.kind,'json')
  assert.equal(hit.line,1)
  assert.equal(hit.offset,text.indexOf('opalword'))
  const direct=JSON.parse(s.inspect({id,line:1,offset:hit.offset}))
  assert.ok(direct.lines[0].startsWith('opalword'))
  const literal=JSON.parse(s.inspect({id,find:'opalword'}))
  assert.equal(literal.match,1)
  assert.equal(literal.offset,hit.offset)
  assert.equal(literal.partial,true)
  let line=1,offset,restored=''
  while(line) {
    const body=s.inspect({id,line,offset})
    assert.ok(Buffer.byteLength(body)<=1536)
    const page=JSON.parse(body)
    const piece=page.lines.join('\n')
    assert.ok(piece.isWellFormed())
    restored+=piece
    if(page.next && page.next!==line)restored+='\n'
    if(page.nextOffset!==undefined)assert.ok(page.nextOffset>(offset??0))
    offset=page.nextOffset
    line=page.next
  }
  assert.equal(restored,text)
  for(const offset of [-1,1.1,'1',text.indexOf('🧿')+1,text.length+1])
    assert.throws(()=>s.inspect({id,offset}),/offset/)
})

test('literal search can continue beyond a partial match window on the same line',t=>{
  const s=session(t)
  const text='alpha '+'z'.repeat(5000)+' alpha\nanother alpha'
  const {id}=JSON.parse(s.present(text,opts))
  const find='alpha'
  const first=JSON.parse(s.inspect({id,find}))
  assert.equal(first.match,1)
  assert.equal(first.next,1)
  assert.equal(first.nextOffset,5007)
  const second=JSON.parse(s.inspect({id,find,line:first.next,offset:first.nextOffset}))
  assert.equal(second.match,1)
  assert.equal(second.offset,5007)
  assert.equal(second.next,2)
  assert.equal(second.nextOffset,undefined)
  const final=JSON.parse(s.inspect({id,find,line:second.next}))
  assert.equal(final.match,2)
  assert.equal(final.next,null)
})

test('queries and pages reject malformed input before accounting a successful lookup',t=>{
  const s=session(t)
  for(const args of [null,[],{},{query:3},{query:'***'},{query:'a\nb'},{query:'a '.repeat(13)},
    {query:'a'.repeat(161)},{query:'a',raw:true},{query:'ok',start:-1},{query:'ok',start:1.5}])
    assert.throws(()=>s.request('search_results',args))
  assert.equal(s.stats().lookups,0)
  assert.equal(s.stats().ranked,0)
  assert.equal(s.stats().lookupBytes,0)
})

test('temporary indices are private and release their handles on abort and close',t=>{
  const controller=new AbortController()
  const s=session(t,controller.signal),other=session(t)
  const {id}=JSON.parse(s.present('private entry\n'.repeat(300),opts))
  assert.deepEqual(search(other,'private').hits,[])
  assert.throws(()=>other.inspect({id}),/No such result/)
  assert.equal(search(s,'private').hits[0].id,id)
  const stats=s.stats()
  controller.abort()
  assert.throws(()=>s.inspect({id}),/No such result/)
  assert.throws(()=>search(s,'private'),/closed/)
  assert.equal(s.present('unused',opts),'unused')
  s.close()
  assert.deepEqual(s.stats(),stats)
  other.close()
  assert.throws(()=>search(other,'private'),/closed/)
})

test('an 8 MiB index keeps older documents when the next capture will not fit',t=>{
  const s=session(t)
  // Dense, short lines spill beyond the SQLite cache without unbounded test data.
  const text=('capacity '+'.'.repeat(1014)+'\n').repeat(1024)
  assert.equal(Buffer.byteLength(text),1024*1024)
  let first
  for(let n=0;n<8;n++) {
    const excerpt=JSON.parse(s.present(text,opts))
    first??=excerpt.id
  }
  const excess='notindexed\n'.repeat(500)
  assert.equal(s.present(excess,opts),excess)
  assert.equal(s.stats().indexedBytes,8*1024*1024)
  assert.equal(s.stats().skipped,1)
  assert.equal(JSON.parse(s.inspect({id:first})).lines[0],text.split('\n')[0])
  assert.deepEqual(search(s,'notindexed'),{hits:[],next:null,skipped:1})
})
