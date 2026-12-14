import assert from 'node:assert/strict'
import test from 'node:test'
import {resultSession} from '../tool-results.js'
import {batchOperations,checkFocus,commandReply,mcpReply} from '../focused-tools.js'

function context(t,mode='focused',remaining=2) {
  const results=resultSession(new AbortController().signal,mode,'uncommon')
  t.after(results.close)
  return {results,remaining:()=>remaining}
}

const server={tool:'documentation'}
const content=[{type:'text',text:'report\n'.repeat(3400)},{type:'text',text:'uncommon warning'}]

test('focused replies index only plain text from external MCP and preserve diagnostics',t=>{
  const ctx=context(t)
  for(const result of [{content,structuredContent:{ok:true}},{content,_meta:{source:'tool'}},
    {content:[...content,{type:'image',data:'media'}]},{content:[{...content[0],annotations:{}}]}]) {
    const capture={}
    const failure={...result,isError:true}
    assert.equal(mcpReply(ctx,{},server,failure,capture),JSON.stringify(failure).slice(0,16000))
    assert.equal(capture.remoteFailed,true)
  }
  assert.equal(ctx.results.stats().indexed,0)
  const capture={}
  const preview=JSON.parse(mcpReply(ctx,{},server,{content,isError:true},capture))
  assert.equal(capture.remoteFailed,true)
  assert.equal(preview.failed,true)
  assert.match(preview.focus.snippet,/uncommon warning/)
  assert.equal(ctx.results.snapshot(preview.id).text,content.map(c=>c.text).join('\n'))
  const small={content:[content[1]]}
  assert.equal(mcpReply(ctx,{},server,small),JSON.stringify(small))
  for(const mode of ['searchable','indexed']) {
    const older=context(t,mode)
    assert.equal(mcpReply(older,{},server,{content}),JSON.stringify({content}).slice(0,16000))
    assert.ok(!older.results.stats().indexed)
  }
})

test('focused commands retain the inline bound when a lookup is no longer possible',t=>{
  const ctx=context(t,'focused',0)
  const text='x'.repeat(38000)
  assert.equal(commandReply(ctx,text,'command',undefined,false,20000),'x'.repeat(20000)+'\n[output truncated]')
  const unicode='€'.repeat(12000)
  assert.equal(commandReply(ctx,unicode,'command',undefined,false,20000),'€'.repeat(6666)+'\n[output truncated]')
  assert.equal(ctx.results.stats().saved,0)
  assert.match(mcpReply(ctx,{},server,{content}),/\[truncated\]$/)
})

test('focus words and batch inputs are bounded before execution',()=>{
  for(const value of [false,'','  ','ab\ncd','\0','a'.repeat(161)])assert.throws(()=>checkFocus(value),/focus words/)
  checkFocus('😀'.repeat(160))
  const policy={environment:'docker',tests:[['node','-v']]}
  for(const tests of [[0],[0,0,0,0,0],[0,1],[0,-1],[0,'0'],[0,0.1]])
    assert.throws(()=>batchOperations(policy,{tests},5))
  assert.throws(()=>batchOperations(policy,{tests:[0,0]},1),/No commands ran/)
  assert.throws(()=>batchOperations(policy,{commands:['a','b']},2))
  assert.deepEqual(batchOperations(policy,{tests:[0,0],focus:'version'},2),
    Array(2).fill({name:'test',arguments:{index:0,focus:'version'}}))
})
