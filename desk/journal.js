const MAX_ENTRIES=32
const MAX_BYTES=16*1024
const RECALL_BYTES=3*1024
const NOTE_LENGTH=320
const QUERY_LENGTH=160
const PRIORITY={edit:0,discovery:1,failure:1,decision:2}
const AGENT_KINDS=['decision','discovery']
const CONTROLS=/[\p{Cc}\p{Bidi_Control}\p{Zl}\p{Zp}]/u
const XML_AND_FENCE_ESCAPES={'<':'\\u003c','>':'\\u003e','&':'\\u0026','`':'\\u0060'}
const TASK_NOISE=new Set('a an and are as at be by for from in is it of on or that the to with'.split(' '))

const TOOLS=[{
  name:'save_note',
  description:'Save a short decision or discovery that will help with the task. Use one line with no secrets.',
  inputSchema:{type:'object',additionalProperties:false,required:['kind','text'],properties:{
    kind:{type:'string',enum:AGENT_KINDS},text:{type:'string',minLength:1,maxLength:NOTE_LENGTH}
  }}
},{
  name:'recall_notes',
  description:'Find journal notes by plain words or omit the query for recent notes. Each note shows whether it came from this or the previous invocation.',
  inputSchema:{type:'object',additionalProperties:false,required:[],properties:{
    query:{type:'string',maxLength:QUERY_LENGTH}
  }}
}]

function singleLine(text,limit) {
  return typeof text==='string' && text.length<=2*limit && text.isWellFormed() &&
    !CONTROLS.test(text) && Array.from(text).length<=limit
}

function noteText(text) {
  return singleLine(text,NOTE_LENGTH)?text.trim():''
}

function toolText(text) {
  if(typeof text!=='string')return ''
  const sample=text.slice(0,4*NOTE_LENGTH).toWellFormed().normalize('NFC')
    .replace(/[\s\p{Cc}\p{Bidi_Control}]+/gu,' ').trim()
  const chars=Array.from(sample)
  return chars.length<=NOTE_LENGTH?sample:chars.slice(0,NOTE_LENGTH-1).join('').trimEnd()+'…'
}

function words(text) {
  const folded=text.normalize('NFD').replace(/(\p{Script=Latin})\p{M}+/gu,'$1').normalize('NFC').toLowerCase()
  return new Set(folded.match(/[\p{L}\p{N}][\p{L}\p{M}\p{N}]*/gu))
}

function promptJSON(value) {
  return JSON.stringify(value).replace(/[<>&`]/g,char=>XML_AND_FENCE_ESCAPES[char])
}

function priority(row) {
  return row.local?-1:PRIORITY[row.kind]
}

function boundedReply(rows,maxBytes) {
  const encoded=[]
  let bytes=Buffer.byteLength('{"notes":[]}')
  for(const row of rows) {
    const entry=promptJSON(row)
    const size=Buffer.byteLength(entry)+Number(encoded.length>0)
    if(bytes+size>maxBytes)continue
    encoded.push(entry)
    bytes+=size
  }
  return encoded.length?'{"notes":['+encoded.join(',')+']}':''
}

export function createJournal(signal,task='',inherited=[]) {
  const tools=structuredClone(TOOLS)
  const current=[], previous=[]
  const counts={entries:0,inherited:0,restores:0,lookups:0,dropped:0}
  const taskWords=words(typeof task==='string'?task.slice(0,4096):'')
  for(const word of TASK_NOISE)taskWords.delete(word)
  let closed=signal.aborted

  function add(rows,note) {
    if(rows.some(row=>row.kind===note.kind && row.text===note.text)) {
      counts.dropped++
      return false
    }
    const next=[...rows,note]
    let bytes=Buffer.byteLength(JSON.stringify(next))
    while(next.length>MAX_ENTRIES || bytes>MAX_BYTES) {
      // Evict the oldest note of the lowest priority first.
      let victim=0
      for(let i=1;i<next.length;i++) {
        if(priority(next[i])<priority(next[victim]))victim=i
      }
      if(next[victim]===note) {
        counts.dropped++
        return false
      }
      const [removed]=next.splice(victim,1)
      bytes-=Buffer.byteLength(JSON.stringify(removed))+1
    }
    counts.dropped+=rows.length+1-next.length
    rows.splice(0,rows.length,...next)
    counts.entries=current.length
    counts.inherited=previous.length
    return true
  }

  function close() {
    closed=true
    current.length=0
    previous.length=0
    taskWords.clear()
    signal.removeEventListener('abort',close)
  }

  if(closed)close()
  else {
    signal.addEventListener('abort',close,{once:true})
    if(Array.isArray(inherited)) {
      // The previous invocation supplies a bounded snapshot. Limit inspection
      // even if a malformed caller supplies a much larger array.
      const start=Math.max(0,inherited.length-4*MAX_ENTRIES)
      counts.dropped+=start
      for(let i=start;i<inherited.length;i++) {
        const {kind,text,source}=inherited[i]??{}
        const clean=noteText(text)
        if(clean && typeof kind==='string' && Object.hasOwn(PRIORITY,kind) &&
          (source==='tool' || (source==='agent' && AGENT_KINDS.includes(kind)))) {
          add(previous,{kind,text:clean,source})
        } else counts.dropped++
      }
    }
  }

  function record(kind,text,options) {
    if(closed || typeof kind!=='string' || !Object.hasOwn(PRIORITY,kind))return
    const clean=toolText(text)
    if(clean)add(current,{kind,text:clean,source:'tool',...(options?.local===true?{local:true}:{})})
  }

  function ranked(terms,requireMatch) {
    const candidates=[]
    for(const [rows,scope] of [[current,'current'],[previous,'previous']]) {
      for(let i=rows.length-1;i>=0;i--) {
        const {kind,text,source}=rows[i]
        let score=0
        for(const word of words(text))if(terms.has(word))score++
        if(score || !requireMatch)candidates.push({row:{kind,text,source,scope},score})
      }
    }
    // The stable sort keeps the newest current notes first among equal matches.
    candidates.sort((a,b)=>b.score-a.score)
    const seen=new Set()
    return candidates.flatMap(({row})=>{
      const key=row.kind+'\0'+row.text
      if(seen.has(key))return []
      seen.add(key)
      return [row]
    })
  }

  function request(name,args) {
    if(closed)throw Error('Journal closed.')
    const schema=TOOLS.find(tool=>tool.name===name)?.inputSchema
    if(!schema || !args || typeof args!=='object' || Array.isArray(args) ||
      !Object.keys(args).every(key=>Object.hasOwn(schema.properties,key)) ||
      !schema.required.every(key=>Object.hasOwn(args,key)))throw Error('Check the journal tool arguments.')
    if(name==='save_note') {
      const text=noteText(args.text)
      if(!AGENT_KINDS.includes(args.kind) || !text)throw Error('Use a decision or discovery on one line up to 320 characters.')
      return JSON.stringify({saved:add(current,{kind:args.kind,text,source:'agent'})})
    }
    const query=Object.hasOwn(args,'query')?args.query:''
    if(!singleLine(query,QUERY_LENGTH))throw Error('Use one line of plain query words up to 160 characters.')
    const terms=words(query)
    counts.lookups++
    return boundedReply(ranked(terms,terms.size>0),RECALL_BYTES)||'{"notes":[]}'
  }

  function restore(maxBytes) {
    if(closed || !Number.isSafeInteger(maxBytes) || maxBytes<=0)return ''
    const reply=boundedReply(ranked(taskWords,false),maxBytes)
    if(reply)counts.restores++
    return reply
  }

  function snapshot() {
    return current.filter(row=>!row.local).map(({kind,text,source})=>({kind,text,source}))
  }

  return {tools,request,record,snapshot,stats:()=>({...counts}),restore,close}
}
