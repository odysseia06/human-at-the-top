import {test} from 'node:test'
import assert from 'node:assert/strict'
import {inspectTool,resultSession} from '../tool-results.js'

const lines=Array.from({length:240},(_,i)=>'Module '+(i+1)+' verified against the fixture schema')
const report=lines.join('\n')
const options={remaining:3}
const session=()=>resultSession(new AbortController().signal)
const bytes=text=>Buffer.byteLength(text)

test('compacts large results and accounts only for saved and served text',()=>{
  const results=session()
  const output=['Exit code 1',...lines,'İstanbul 🧿','[output truncated]'].join('\n')
  const text=results.present(output,{...options,failed:true,truncated:true})
  const excerpt=JSON.parse(text)
  assert.match(excerpt.id,/^[0-9a-f-]{36}$/)
  assert.deepEqual(excerpt,{kind:'excerpt',id:excerpt.id,lines:243,first:['Exit code 1',lines[0]],
    last:['İstanbul 🧿','[output truncated]'],read:inspectTool.name,failed:true,truncated:true})
  const lookup=results.inspect({id:excerpt.id,line:242})
  assert.deepEqual(JSON.parse(lookup),{line:242,lines:excerpt.last,next:null,failed:true,truncated:true})
  assert.deepEqual(results.stats(),{saved:1,lookups:1,storedBytes:bytes(output),previewBytes:bytes(text),
    lookupBytes:bytes(lookup)})
})

test('a final newline leaves room for two preview lines without renumbering the snapshot',()=>{
  const results=session()
  const output=lines.join('\r\n')+'\r\n'
  const preview=JSON.parse(results.present(output,options))
  assert.deepEqual(preview.first,lines.slice(0,2))
  assert.deepEqual(preview.last,lines.slice(-2))
  assert.equal(preview.lines,lines.length+1)
  const page=JSON.parse(results.inspect({id:preview.id,line:lines.length}))
  assert.deepEqual(page.lines,[lines.at(-1)+'\r',''])
  assert.equal(page.next,null)
})

test('line pages reconstruct exact text and respect serialized byte limits',()=>{
  const results=session()
  const wide='🧿"\u0001\\'.repeat(90)
  const unusual=['\ud800',wide,'',...lines,wide,wide]
  const output=unusual.join('\r\n')
  const text=results.present(output,options)
  const excerpt=JSON.parse(text)
  assert.ok(bytes(text)<=1024)
  assert.ok(text.isWellFormed())
  assert.ok(excerpt.first[1].endsWith('…'))
  assert.ok(excerpt.last[1].startsWith('…'))
  let line=1, lookups=0, lookupBytes=0
  const restored=[]
  while(line) {
    const body=results.inspect({id:excerpt.id,line})
    const page=JSON.parse(body)
    assert.equal(page.line,line)
    assert.ok(body.isWellFormed())
    assert.ok(bytes(body)<=1536)
    assert.ok(page.lines.length>0 && page.lines.length<=24)
    restored.push(...page.lines)
    lookups++
    lookupBytes+=bytes(body)
    if(page.next!==null)assert.equal(page.next,line+page.lines.length)
    line=page.next
  }
  assert.equal(restored.join('\n'),output)
  assert.deepEqual(results.stats(),{saved:1,lookups,storedBytes:bytes(output),previewBytes:bytes(text),lookupBytes})

  const withTrailingNewline=JSON.parse(results.present(output+'\n',options))
  assert.deepEqual(JSON.parse(results.inspect({id:withTrailingNewline.id,line:withTrailingNewline.lines})).lines,[''])
})

test('literal search shows adjacent context and continues from every matching line',()=>{
  const results=session()
  const find='[a+b] 🧿'
  const output=[...lines.slice(0,20),'optional locale '+find,'affected file '+find,
    'using fallback locale',...lines.slice(20)].join('\n')
  const {id}=JSON.parse(results.present(output,options))
  const first=JSON.parse(results.inspect({id,find}))
  assert.deepEqual(first,{line:20,lines:[lines[19],'optional locale '+find,'affected file '+find],
    match:21,next:22,failed:false,truncated:false})
  const second=JSON.parse(results.inspect({id,find,line:first.next}))
  assert.deepEqual(second,{line:21,lines:['optional locale '+find,'affected file '+find,'using fallback locale'],
    match:22,next:23,failed:false,truncated:false})
  for(const literal of [find,'.*','Optional locale']) {
    const body=results.inspect({id,find:literal,line:literal===find?second.next:1})
    const miss=JSON.parse(body)
    assert.match(miss.message,/No match/)
    assert.deepEqual(miss.lines,[])
    assert.equal(miss.match,null)
    assert.equal(miss.next,null)
  }
  assert.equal(results.stats().lookups,5)
})

test('the literal length limit counts Unicode code points as advertised',()=>{
  const results=session()
  const find='🧿'.repeat(inspectTool.inputSchema.properties.find.maxLength)
  const {id}=JSON.parse(results.present(find+'\n'+report,options))
  assert.equal(JSON.parse(results.inspect({id,find})).match,1)
  assert.throws(()=>results.inspect({id,find:find+'a'}),/single-line literal/)
})

test('search context gives way to a long matching line at the byte limit',()=>{
  const results=session()
  const wide='x'+'\u0001'.repeat(240)
  const output=[...lines,wide,wide,wide].join('\n')
  const {id}=JSON.parse(results.present(output,options))
  const first=JSON.parse(results.inspect({id,find:'x',line:241}))
  assert.deepEqual(first,{line:241,lines:[wide],match:241,next:242,failed:false,truncated:false})
  const final=results.inspect({id,find:'x',line:243})
  assert.ok(bytes(final)<=1536)
  assert.deepEqual(JSON.parse(final),{line:243,lines:[wide],match:243,next:null,failed:false,truncated:false})
})

test('short or unretrievable results and the final call stay inline',()=>{
  const results=session()
  const justOverCutoff='Exit code 1\n'+'x'.repeat(995)+'\n'+'y'.repeat(995)+'\n'+'z'.repeat(997)
  assert.equal(bytes(justOverCutoff),3001)
  const cases=[
    ['ok',options],
    [justOverCutoff.slice(0,-1),{...options,failed:true}],
    [report,{remaining:0}],
    [lines.join('\n').repeat(15),options],
    ['x'.repeat(8000),options],
    [report+'\n'+'\u0000'.repeat(250),options]
  ]
  for(const [output,settings] of cases)assert.equal(results.present(output,settings),output)
  assert.deepEqual(results.stats(),{saved:0,lookups:0,storedBytes:0,previewBytes:0,lookupBytes:0})
  const excerpt=JSON.parse(results.present(justOverCutoff,{...options,failed:true}))
  assert.equal(excerpt.failed,true)
  assert.equal(excerpt.first[0],'Exit code 1')
})

test('saturation preserves all earlier handles with a bounded byte total',()=>{
  const results=session()
  const ids=[]
  for(let i=0;i<20;i++) {
    const text=results.present(report,options)
    if(text===report)break
    ids.push(JSON.parse(text).id)
  }
  assert.ok(ids.length>1 && ids.length<20)
  assert.equal(results.present(report,options),report)
  assert.equal(results.stats().storedBytes,ids.length*bytes(report))
  assert.ok(results.stats().storedBytes<=128*1024)
  assert.equal(new Set(ids).size,ids.length)
  for(const id of ids)assert.equal(JSON.parse(results.inspect({id})).lines[0],lines[0])
})

test('handles belong to one session and close or abort permanently releases them',()=>{
  const controller=new AbortController()
  const results=resultSession(controller.signal)
  const {id}=JSON.parse(results.present(report,options))
  const other=session()
  assert.throws(()=>other.inspect({id}),/No such result/)
  const own=JSON.parse(other.present(report,options)).id
  other.close()
  other.close()
  assert.throws(()=>other.inspect({id:own}),/No such result/)
  assert.equal(other.present(report,options),report)
  const counters=results.stats()
  controller.abort()
  assert.throws(()=>results.inspect({id}),/No such result/)
  assert.equal(results.present(report,options),report)
  assert.deepEqual(results.stats(),counters)
  assert.equal(resultSession(controller.signal).present(report,options),report)
})

test('invalid arguments and unknown handles fail without counting a returned lookup',()=>{
  const results=session()
  const {id}=JSON.parse(results.present(report,options))
  for(const args of [{line:0},{line:'2'},{line:lines.length+1},{line:1.5},{find:''},
    {find:null},{find:'\n'},{find:'a'.repeat(161)},{id:123},{id:'unknown'}]) {
    assert.throws(()=>results.inspect({id,...args}))
  }
  assert.equal(results.stats().lookups,0)
  assert.equal(results.stats().lookupBytes,0)
})
