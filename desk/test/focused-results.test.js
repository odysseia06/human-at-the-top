import {test} from 'node:test'
import assert from 'node:assert/strict'
import {resultSession} from '../tool-results.js'

const opts={remaining:2}
const padding='background chatter from a synthetic fixture.\r\n'.repeat(40)
const output=(...passages)=>[padding,...passages,padding].join('\r\n')

function session(t,task='',controller=new AbortController()) {
  const s=resultSession(controller.signal,'focused',task)
  t.after(s.close)
  return s
}

test('focused previews rank the current passages and locate the original Unicode text',t=>{
  const s=session(t,'Please review the RÉSUMÉ migration')
  const prefix='🧿\0\x01\x02\ud800 '
  const match='résumé migration migration résumé'
  const text=output('résumé in passing',padding,prefix+match)
  const reply=s.present(text,{...opts,source:'build.out',failed:true,truncated:true})
  const {id,focus,first,last,read,failed,truncated}=JSON.parse(reply)
  const lines=text.split('\n')
  assert.equal(s.focused,true)
  assert.equal(s.indexed,true)
  assert.equal(read,'inspect_result')
  assert.deepEqual(first,lines.slice(0,2).map(line=>line.trimEnd()))
  assert.deepEqual(last,lines.slice(-3,-1).map(line=>line.trimEnd()))
  assert.equal(focus.line,lines.findIndex(line=>line.startsWith(prefix))+1)
  assert.equal(focus.offset,prefix.length)
  assert.ok(focus.snippet.includes(match))
  assert.ok(failed && truncated)
  assert.ok(Buffer.byteLength(reply)<=1024)
  assert.deepEqual(s.snapshot(id),{text,source:'build.out',failed:true,truncated:true})
  assert.equal(s.stats().focused,1)
  assert.equal(s.stats().lookups,0)
  assert.equal(s.stats().lookupBytes,0)
  assert.equal(s.stats().ranked,0)
  assert.equal(JSON.parse(s.inspect({id,line:focus.line,offset:focus.offset})).lines[0].trimEnd(),match)
})

test('explicit focus replaces the task and focus only returns matches from the current snapshot',t=>{
  const s=session(t,'coral')
  const old=JSON.parse(s.present(output('coral coral coral coral reef',padding),opts))
  const current=JSON.parse(s.present(output('selenite deposit',padding,'coral fragment'),{...opts,focus:'selenite'}))
  assert.match(current.focus.snippet,/selenite deposit/)
  const another=JSON.parse(s.present(output('coral fragment'),opts))
  assert.match(another.focus.snippet,/coral fragment/)
  assert.notEqual(another.focus.snippet,old.focus.snippet)
  const unrelated=JSON.parse(s.present(output('agate crystal'),opts))
  assert.equal(unrelated.focus,undefined)
  assert.equal(s.stats().focused,3)
})

test('only focused sessions can retrieve private snapshots, and cancellation expires their IDs',t=>{
  const controller=new AbortController()
  const s=session(t,'opal',controller),other=session(t,'opal')
  const {id}=JSON.parse(s.present(output('opal'),opts))
  assert.throws(()=>other.snapshot(id),/No such result/)
  for(const invalid of [null,{},42,'','a'.repeat(37)])assert.throws(()=>s.snapshot(invalid),/No such result/)
  for(const mode of ['indexed','searchable','plain']) {
    const legacy=resultSession(controller.signal,mode,'opal')
    assert.equal(legacy.focused,false)
    assert.equal(legacy.snapshot,undefined)
    assert.equal(JSON.parse(legacy.present(output('opal'),opts)).focus,undefined)
    assert.equal(legacy.stats().focused,undefined)
  }
  const old=s.stats()
  controller.abort()
  assert.throws(()=>s.snapshot(id),/No such result/)
  assert.throws(()=>s.inspect({id}),/No such result/)
  assert.equal(s.present('opal',opts),'opal')
  assert.deepEqual(s.stats(),old)
  assert.throws(()=>session(t,'opal',controller).snapshot(id),/No such result/)
})

test('focused previews retain head and tail within the hard byte limit',t=>{
  const s=session(t,'quartz')
  const wide='🧿"\\\x07\ud800'.repeat(110)
  const longTerm='石'.repeat(32)
  for(const term of ['quartz',longTerm]) {
    const text=[wide,wide,wide+' '+term+' '+wide,wide,wide].join('\n')
    const reply=s.present(text,{...opts,focus:term})
    assert.ok(Buffer.byteLength(reply)<=(term===longTerm?1536:1024))
    if(term===longTerm)assert.ok(Buffer.byteLength(reply)>1024)
    assert.ok(reply.isWellFormed())
    const excerpt=JSON.parse(reply)
    assert.ok(excerpt.first.every(line=>line.endsWith('…')))
    assert.ok(excerpt.last.every(line=>line.startsWith('…')))
    assert.equal(excerpt.focus.line,3)
    assert.equal(excerpt.focus.offset,wide.length+1)
    assert.ok(excerpt.focus.snippet.includes(term))
    assert.equal(s.snapshot(excerpt.id).text,text)
  }
})

test('focus uses only bounded plain terms and leaves ineligible output unchanged',t=>{
  const s=session(t,'malachite')
  const text=output('ordinary NEAR OR NOT AND 200',padding,'malachite pendant')
  for(const focus of [null,{},12,'','\0\ud800 ###','NEAR(200) OR NOT AND','check the output',
    'the and a '.repeat(250)+'malachite','x'.repeat(400)+'malachite'])
    assert.match(JSON.parse(s.present(text,{...opts,focus})).focus.snippet,/malachite/)
  const overflow='aaaa bbbb cccc dddd eeee ffff gggg hhhh iiii jjjj kkkk llll malachite'
  assert.equal(JSON.parse(s.present(text,{...opts,focus:overflow})).focus,undefined)
  const previous=s.stats().focused
  assert.match(JSON.parse(s.present(text,{...opts,focus:'body: "MALACHITE"* OR (\n'})).focus.snippet,/malachite/)
  assert.equal(s.present(text,{remaining:0}),text)
  assert.equal(s.present(text,{...opts,inline:true}),text)
  assert.equal(s.present('malachite',opts),'malachite')
  assert.equal(s.stats().focused,previous+1)
})
