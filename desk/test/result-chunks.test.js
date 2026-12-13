import {test} from 'node:test'
import assert from 'node:assert/strict'
import {resultChunks} from '../result-chunks.js'

function covered(text,source) {
  const chunks=[...resultChunks(text,source)]
  const starts=[0]
  for(let i=0;i<text.length;i++) {
    if(text[i]==='\n')starts.push(i+1)
  }
  let cursor=0
  for(const chunk of chunks) {
    assert.ok(chunk.body.length>0 && chunk.body.length<=1400)
    assert.ok(chunk.label.length<=100)
    assert.equal(starts[chunk.line-1]+chunk.offset,cursor)
    assert.equal(chunk.body,text.slice(cursor,cursor+chunk.body.length))
    cursor+=chunk.body.length
  }
  assert.equal(cursor,text.length)
  return chunks
}

const prose='The namespace uses the configuration from the current workspace.\n'.repeat(12)

test('preserves CRLF, UTF-16 offsets, and an incomplete final line',()=>{
  const text='starting\r\nx'+'🧪'.repeat(1100)+'\r\nlast line'
  const chunks=covered(text,'read')
  assert.ok(chunks.some(chunk=>chunk.line===2 && chunk.offset>0))
  assert.ok(chunks.every(chunk=>chunk.body.isWellFormed()))
  assert.ok(chunks.every(chunk=>!chunk.body.endsWith('\r')))
  assert.deepEqual(covered('','command'),[])
  covered('\ud800 incomplete input','read')
})

test('starts Markdown chunks at headings and skips headings inside fences',()=>{
  const text='# Setup\n'+prose+'Results\n=======\n'+prose+
    '\x60\x60\x60text\n# fence content\n\x60\x60\x60\n## Cleanup\n'+prose
  const chunks=covered(text,'notes.md')
  assert.deepEqual(chunks.map(chunk=>[chunk.kind,chunk.label]),[
    ['markdown','Setup'],['markdown','Results'],['markdown','Cleanup'],
  ])
  assert.match(chunks[1].body,/^Results\n=======/)
  assert.match(chunks[2].body,/^## Cleanup/)
})

test('spaced Markdown headings retain their title and drop closing hashes',()=>{
  const heading='# Title'+' '.repeat(270)+'end ###\n'
  const chunks=covered(heading.repeat(100),'notes.md')
  assert.ok(chunks.length>1)
  assert.ok(chunks.every(chunk=>chunk.label==='Title end'))
})

test('starts code chunks at named declarations',()=>{
  const body='  console.log("Checking workspace state");\n'.repeat(18)
  const text='export async function loadWorkspace() {\n'+body+'}\n'+
    'export class WatchQueue {\n'+body+'}\n'
  const chunks=covered(text,'src/workspace.ts')
  assert.deepEqual(chunks.map(chunk=>[chunk.kind,chunk.label,chunk.offset]),[
    ['code','loadWorkspace',0],['code','WatchQueue',0],
  ])
  assert.match(chunks[1].body,/^export class WatchQueue/)
})

test('separates log events and keeps their stack frames with them',()=>{
  const frames='    at Workspace.open (src/workspace.js:12:7)\n'.repeat(15)
  const text='2026-12-13T13:10:00Z ERROR open failed\n'+frames+
    '2026-12-13T13:10:01Z INFO retrying\n'+frames
  const chunks=covered(text,'command')
  assert.equal(chunks.length,2)
  assert.match(chunks[0].label,/ERROR open failed/)
  assert.match(chunks[0].body,/Workspace.open/)
  assert.match(chunks[1].label,/INFO retrying/)
  assert.equal(chunks[1].line,17)
  assert.ok(chunks.every(chunk=>chunk.kind==='log'))
})

test('labels keys in minified JSON without splitting at quotes inside a value',()=>{
  const detail='escaped "fakeKey": detail '.repeat(28)
  const text=JSON.stringify({outer:{first:detail,second:detail},tail:'incomplete'})
  const chunks=covered(text,'data.json')
  assert.equal(chunks[0].label,'outer')
  assert.equal(chunks[1].label,'outer.second')
  assert.equal(chunks[1].line,1)
  assert.equal(chunks[1].offset,text.indexOf('"second"'))
  assert.ok(chunks.every(chunk=>chunk.kind==='json'))
  assert.ok(chunks.every(chunk=>!chunk.label.includes('fakeKey')))
  covered(text.slice(0,-4),'data.json')
})

test('groups dense declarations, deeply nested JSON, and ordinary text',()=>{
  const code=Array.from({length:1000},(_,i)=>'def task_'+i+'():\n    pass\n').join('')
  const sections=covered(code,'fixture.py')
  assert.ok(sections.length<code.length/500)
  const deep='['.repeat(10000)+'{"entry":0}'+']'.repeat(10000)
  assert.ok(covered(deep,'').every(chunk=>chunk.kind==='json'))
  const chunks=covered(prose.repeat(40),'command')
  assert.ok(chunks.slice(0,-1).every(chunk=>chunk.kind==='text' && chunk.body.length>=700))
})
