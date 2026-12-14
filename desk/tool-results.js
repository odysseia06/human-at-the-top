import {randomUUID} from 'node:crypto'
import {textFile} from './sandbox.js'
import {focusExpression,indexTool,openResultIndex,searchTool} from './result-index.js'

const CAPACITY=128*1024
const ENTRY_OVERHEAD=256
const MIN_RESULT_BYTES=3001
const PAGE_BYTES=1536
const PAGE_LINES=24
const PREVIEW_BYTES=1024
const FOCUS_PREVIEW_BYTES=1536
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

function previewLine(text,tail,limit=PREVIEW_LINE_BYTES) {
  if(text.endsWith('\r'))text=text.slice(0,-1)
  if(bytes(JSON.stringify(text))<=limit)return text
  const characters=Array.from(text)
  if(tail)characters.reverse()
  const excerpt=[]
  let space=limit-bytes(JSON.stringify('…'))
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

function findPage(lines,start,find,flags,offset=0) {
  let hit=start, pos=lines[start].indexOf(find,offset)
  while(pos===-1 && ++hit<lines.length)pos=lines[hit].indexOf(find)
  if(hit===lines.length) return JSON.stringify({line:start+1,lines:[],match:null,next:null,...flags,
    message:'No match in the saved output from that line.'})

  // Context can contain another hit. Continue at the line after the match,
  // independently of how many surrounding lines fit into the response.
  const page={line:hit+1,lines:[lines[hit]],match:hit+1,next:hit+1<lines.length?hit+2:null,...flags}
  if(bytes(JSON.stringify(page))>PAGE_BYTES)return lineSlice(lines,hit,pos,flags,find)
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

// A minified file can have a single very long line. Page it without
// splitting a Unicode character or changing the underlying snapshot.
function validateOffset(text,offset) {
  if(!Number.isSafeInteger(offset) || offset<0 || offset>text.length ||
      (offset && /[\ud800-\udbff]/.test(text[offset-1]) && /[\udc00-\udfff]/.test(text[offset])))
    throw Error('Invalid offset for this line.')
}

function lineSlice(lines,start,offset,flags,find) {
  const text=lines[start]
  const page={line:start+1,offset,lines:[],next:start+1<lines.length?start+2:null,...flags}
  if(find) {
    page.match=start+1
    page.partial=true
  }
  let end=offset, space=PAGE_BYTES-bytes(JSON.stringify(page))-52
  while(end<text.length) {
    const char=String.fromCodePoint(text.codePointAt(end))
    space-=bytes(JSON.stringify(char))-2
    if(space<0)break
    end+=char.length
  }
  page.lines.push(text.slice(offset,end))
  // A literal may span the boundary between two slices. Resume at the
  // first occurrence that wasn't already shown in full.
  const next=find?text.indexOf(find,end-find.length+1):end
  if(next>=0 && next<text.length) {
    page.next=start+1
    page.nextOffset=next
  }
  return JSON.stringify(page)
}

const indexedInspect={...inspectTool,
  description:inspectTool.description+' For long lines, use the zero-based UTF-16 offset from a hit or nextOffset with next. Keep find when continuing a literal search.',
  inputSchema:{...inspectTool.inputSchema,properties:{...inspectTool.inputSchema.properties,
    offset:{type:'integer',minimum:0}}}}

export function resultSession(signal,mode='searchable',task='',onSaved) {
  const results=new Map()
  const counts={saved:0,lookups:0,storedBytes:0,previewBytes:0,lookupBytes:0}
  let used=0, closed=signal.aborted
  const focused=mode==='focused'
  const indexed=focused || mode==='indexed'
  const taskFocus=focused?focusExpression(task):''
  const tools=indexed?[indexedInspect,indexTool,searchTool]:[inspectTool]
  const index=indexed && !closed?openResultIndex():null
  if(indexed)Object.assign(counts,{indexed:0,indexedBytes:0,ranked:0,skipped:0})
  if(focused)counts.focused=0

  function close() {
    if(closed)return
    closed=true
    results.clear()
    index?.close()
    used=0
    signal.removeEventListener('abort',close)
  }
  if(!closed)signal.addEventListener('abort',close,{once:true})

  function store(id,text,source,encoding,flags) {
    if(!index.put(id,text,source,encoding,flags)) {
      counts.skipped++
      return false
    }
    counts.indexed++
    counts.indexedBytes+=bytes(text)
    return true
  }

  function present(text,{remaining,failed=false,truncated=false,source='tool',inline=false,focus}) {
    if(closed || !text)return text
    const size=bytes(text)
    const previewable=!inline && remaining>0 && size>=MIN_RESULT_BYTES
    if(!indexed && (!previewable || used+size+ENTRY_OVERHEAD>CAPACITY))return text
    // UTF-16 preserves isolated surrogates, which can occur at an upstream cut.
    const encoding=text.isWellFormed()?'utf8':'utf16le'
    const flags={failed:Boolean(failed),truncated:Boolean(truncated)}
    const id=randomUUID()
    if(indexed && (!store(id,text,source,encoding,flags) || !previewable))return text
    const lines=text.split('\n')
    if(!indexed) {
      const memory=bytes(text,encoding)
      if(used+memory+ENTRY_OVERHEAD>CAPACITY)return text
      const pageOverhead=bytes(JSON.stringify({line:lines.length,lines:[],match:lines.length,next:CAPACITY,...flags}))
      if(lines.some(line=>pageOverhead+bytes(JSON.stringify(line))>PAGE_BYTES))return text
    }

    // Skip the final newline only in the preview. Page numbers and the
    // snapshot include the empty line so the original text can be rebuilt.
    const end=text.endsWith('\n')?lines.length-1:lines.length
    const excerpt={kind:'excerpt',id,lines:lines.length,
      first:lines.slice(0,2).map(line=>previewLine(line,false)),
      last:lines.slice(Math.max(0,end-2),end).map(line=>previewLine(line,true)),read:inspectTool.name,...flags}
    let preview=JSON.stringify(excerpt)
    const query=focused && (focusExpression(focus) || taskFocus)
    if(query) {
      const selection=index.focus(id,query)
      if(selection) {
        const {line,offset,snippet,match,compact}=selection
        const metadataBytes=bytes(JSON.stringify({...excerpt,focus:{line,offset,snippet:''}}))-2
        const preferred=PREVIEW_BYTES-metadataBytes
        let snippetText=snippet
        if(bytes(JSON.stringify(snippet))>preferred) {
          // Drop leading context first so even a tight preview shows the whole match.
          snippetText=bytes(JSON.stringify(match+'…'))<=preferred?
            previewLine(compact,false,preferred):previewLine(snippet,false,FOCUS_PREVIEW_BYTES-metadataBytes)
        }
        excerpt.focus={line,offset,snippet:snippetText}
        preview=JSON.stringify(excerpt)
      }
    }
    const previewBytes=bytes(preview)
    if(previewBytes>(focused?FOCUS_PREVIEW_BYTES:PREVIEW_BYTES))return text
    if(!indexed) {
      const content=Buffer.from(text,encoding)
      results.set(id,{content,encoding,flags})
      used+=content.length+ENTRY_OVERHEAD
    }
    counts.saved++
    onSaved?.(id,source,flags)
    if(excerpt.focus)counts.focused++
    counts.storedBytes+=size
    counts.previewBytes+=previewBytes
    return preview
  }

  function lookup(result) {
    counts.lookups++
    counts.lookupBytes+=bytes(result)
    return result
  }

  function snapshot(id) {
    const saved=!closed && typeof id==='string' && id.length<=36 && index.get(id)
    if(!saved)throw Error('No such result in this session.')
    return {text:saved.content.toString(saved.encoding),...saved.flags,source:saved.source}
  }

  function inspect({id,line=1,find,offset}) {
    if(typeof id!=='string' || !id.length || id.length>36)throw Error('Use the saved result ID.')
    const saved=closed?null:indexed?index.get(id):results.get(id)
    if(!saved)throw Error('No such result in this session.')
    const lines=saved.content.toString(saved.encoding).split('\n')
    if(!Number.isSafeInteger(line) || line<1 || line>lines.length)throw Error('Invalid line for this result.')
    // JSON Schema counts code points. Bound the UTF-16 input before expanding it.
    if(find!==undefined && (typeof find!=='string' || !find.length || find.length>2*FIND_LENGTH ||
        Array.from(find).length>FIND_LENGTH || /[\r\n]/.test(find)))
      throw Error('Use a short, single-line literal.')
    if(offset!==undefined) {
      if(!indexed)throw Error('Use an offset only for an indexed result.')
      validateOffset(lines[line-1],offset)
      if(find===undefined)return lookup(lineSlice(lines,line-1,offset,saved.flags))
    }
    if(find===undefined)return lookup(readPage(lines,line-1,saved.flags) ?? lineSlice(lines,line-1,0,saved.flags))
    return lookup(findPage(lines,line-1,find,saved.flags,offset))
  }

  function request(name,args,scope) {
    if(closed)throw Error('Result session closed.')
    const schema=tools.find(tool=>tool.name===name)?.inputSchema
    if(!schema || !args || typeof args!=='object' || Array.isArray(args) ||
      !Object.keys(args).every(key=>Object.hasOwn(schema.properties,key)) ||
      !schema.required.every(key=>Object.hasOwn(args,key)))throw Error('Check the tool arguments.')
    if(name===inspectTool.name)return inspect(args)
    if(name===searchTool.name) {
      const reply=index.search(args,counts.skipped)
      counts.ranked++
      return lookup(reply)
    }
    const path=args.path
    if(typeof path!=='string' || !scope.files.has(path))throw Error('Choose a listed file.')
    const text=textFile(scope.dir,path,scope.policy)
    const id=randomUUID()
    if(!store(id,text,path,'utf8',{failed:false,truncated:false}))throw Error('Session index full. Use read or search instead.')
    onSaved?.(id,path,{failed:false,truncated:false})
    return JSON.stringify({kind:'indexed',id,source:path,lines:text.split('\n').length})
  }
  return {present,inspect,request,tools,indexed,focused,close,stats:()=>({...counts}),...(focused?{snapshot}:{})}
}
