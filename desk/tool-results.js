import {randomUUID} from 'node:crypto'

const CAPACITY=128*1024
const ENTRY_OVERHEAD=256
const MIN_RESULT_BYTES=3001
const PAGE_BYTES=1536
const PAGE_LINES=24
const PREVIEW_BYTES=1024
const PREVIEW_LINE_BYTES=200
const FIND_LENGTH=160
const bytes=(text,encoding)=>Buffer.byteLength(text,encoding)

export const inspectTool={
  name:'inspect_result',
  description:'Read a saved HATT result by ID. Start at line 1 by default. Search a case-sensitive literal with find. To continue, pass the returned next as line and keep the same find if searching. Costs one call.',
  inputSchema:{type:'object',additionalProperties:false,required:['id'],properties:{
    id:{type:'string',minLength:1,maxLength:36},
    line:{type:'integer',minimum:1},
    find:{type:'string',minLength:1,maxLength:FIND_LENGTH}
  }}
}

function previewLine(text,tail) {
  if(text.endsWith('\r'))text=text.slice(0,-1)
  if(bytes(JSON.stringify(text))<=PREVIEW_LINE_BYTES)return text
  const characters=Array.from(text)
  if(tail)characters.reverse()
  const excerpt=[]
  let space=PREVIEW_LINE_BYTES-bytes(JSON.stringify('…'))
  for(const character of characters) {
    space-=bytes(JSON.stringify(character))-2
    if(space<0)break
    excerpt.push(character)
  }
  return tail?'…'+excerpt.reverse().join(''):excerpt.join('')+'…'
}

function readPage(lines,start,flags) {
  const page={line:start+1,lines:[],next:null,...flags}
  let result
  for(let i=start;i<lines.length && i<start+PAGE_LINES;i++) {
    page.lines.push(lines[i])
    page.next=i+1<lines.length?i+2:null
    const candidate=JSON.stringify(page)
    if(bytes(candidate)>PAGE_BYTES)break
    result=candidate
  }
  return result
}

function findPage(lines,start,find,flags) {
  let hit=start
  while(hit<lines.length && !lines[hit].includes(find))hit++
  if(hit===lines.length) return JSON.stringify({line:start+1,lines:[],match:null,next:null,...flags,
    message:'No match in the saved output from that line.'})

  // Context can contain another hit. Continue at the line after the match,
  // independently of how many surrounding lines fit into the response.
  const page={line:hit+1,lines:[lines[hit]],match:hit+1,next:hit+1<lines.length?hit+2:null,...flags}
  if(hit+1<lines.length) {
    page.lines.push(lines[hit+1])
    if(bytes(JSON.stringify(page))>PAGE_BYTES)page.lines.pop()
  }
  if(hit>0) {
    page.line=hit
    page.lines.unshift(lines[hit-1])
    if(bytes(JSON.stringify(page))>PAGE_BYTES) {
      page.lines.shift()
      page.line=hit+1
    }
  }
  return JSON.stringify(page)
}

export function resultSession(signal) {
  const results=new Map()
  const counts={saved:0,lookups:0,storedBytes:0,previewBytes:0,lookupBytes:0}
  let used=0, closed=signal.aborted

  function close() {
    closed=true
    results.clear()
    used=0
    signal.removeEventListener('abort',close)
  }
  if(!closed)signal.addEventListener('abort',close,{once:true})

  function present(text,{remaining,failed=false,truncated=false}) {
    if(closed || !(remaining>0))return text
    const size=bytes(text)
    if(size<MIN_RESULT_BYTES || used+size+ENTRY_OVERHEAD>CAPACITY)return text
    // UTF-16 preserves isolated surrogates, which can occur at an upstream cut.
    const encoding=text.isWellFormed()?'utf8':'utf16le'
    const memory=bytes(text,encoding)
    if(used+memory+ENTRY_OVERHEAD>CAPACITY)return text

    const lines=text.split('\n')
    const flags={failed:Boolean(failed),truncated:Boolean(truncated)}
    const id=randomUUID()
    const biggestLineNumber=lines.length
    const pageOverhead=bytes(JSON.stringify({line:biggestLineNumber,lines:[],match:biggestLineNumber,
      next:CAPACITY,...flags}))
    // Save only results whose individual lines always fit in a lookup page.
    if(lines.some(line=>pageOverhead+bytes(JSON.stringify(line))>PAGE_BYTES))return text

    // Skip the final newline only in the preview. Page numbers and the
    // snapshot include the empty line so the original text can be rebuilt.
    const end=text.endsWith('\n')?lines.length-1:lines.length
    const preview=JSON.stringify({kind:'excerpt',id,lines:lines.length,
      first:lines.slice(0,2).map(line=>previewLine(line,false)),
      last:lines.slice(Math.max(0,end-2),end).map(line=>previewLine(line,true)),read:inspectTool.name,...flags})
    const previewBytes=bytes(preview)
    if(previewBytes>PREVIEW_BYTES)return text
    const content=Buffer.alloc(memory)
    content.write(text,encoding)
    results.set(id,{content,encoding,flags})
    used+=memory+ENTRY_OVERHEAD
    counts.saved++
    counts.storedBytes+=size
    counts.previewBytes+=previewBytes
    return preview
  }

  function inspect({id,line=1,find}) {
    if(typeof id!=='string' || !id.length || id.length>36)throw Error('Use the saved result ID.')
    const saved=results.get(id)
    if(!saved)throw Error('No such result in this session.')
    const lines=saved.content.toString(saved.encoding).split('\n')
    if(!Number.isSafeInteger(line) || line<1 || line>lines.length)throw Error('Invalid line for this result.')
    // JSON Schema counts code points. Bound the UTF-16 input before expanding it.
    if(find!==undefined && (typeof find!=='string' || !find.length || find.length>2*FIND_LENGTH ||
        Array.from(find).length>FIND_LENGTH || /[\r\n]/.test(find)))
      throw Error('Use a short, single-line literal.')
    const result=find===undefined?readPage(lines,line-1,saved.flags):findPage(lines,line-1,find,saved.flags)
    counts.lookups++
    counts.lookupBytes+=bytes(result)
    return result
  }

  return {present,inspect,close,stats:()=>({...counts})}
}
