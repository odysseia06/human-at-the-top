const MAX_BODY=1400
const TARGET_BODY=1120
const MIN_SECTION=600
const MAX_LABEL=100
const JSON_DEPTH=32
const CODE_SOURCE=/\.(?:[cm]?[jt]sx?|rs|py|rb|go|java|kt|kts|cs|fsx?|[ch](?:pp|xx)?|cc|hh|php|swift|lua|sh|ps1|gd|sql|vue|svelte)$/i
const MARKDOWN_SOURCE=/\.(?:md|mdx|markdown)$/i
const JSON_SOURCE=/\.(?:json|jsonc|jsonl|ndjson)$/i
const LOG_SOURCE=/\.(?:log|out|err)$/i
const HEADING=/^ {0,3}#{1,6}[ \t]+(.+)$/
const FENCE=/^ {0,3}(\x60{3,}|~{3,})/
const LOG_EVENT=/^\s*(?:\[\s*)?(?:(?:\d{4}-\d\d-\d\d(?:[T ]\d\d:\d\d:\d\d(?:[.,]\d+)?(?:Z|[+-]\d\d:?\d\d)?)?)|(?:\d\d:\d\d:\d\d(?:[.,]\d+)?)|(?:TRACE|DEBUG|INFO|NOTICE|WARN(?:ING)?|ERROR|FATAL|CRITICAL|PASS|FAIL|not ok|ok)(?=\b|\]))/i
const LOG_ERROR=/^(?:\s*(?:error(?:\[[A-Z0-9]+\])?|warning|failed|exception):|[A-Za-z_$][\w.$]*(?:Error|Exception):|Traceback \(most recent call last\):)/i
const CODE_DECLARATION=/^(?:(?:export|default|declare|pub(?:\([^)]*\))?|public|private|protected|async|static|abstract|final|unsafe|sealed|open|internal|partial|local)\s+)*(?:function\s*\*\s*|(?:function|fn|def|class|struct|trait|interface|enum|impl|mod|namespace|record|type|func(?:\s+\([^)]*\))?)\s+)([\p{ID_Start}_$][\p{ID_Continue}$]*)/u
const CODE_ASSIGNMENT=/^(?:(?:export|pub|public|private|protected|static)\s+)*(?:const|let|var)\s+([\p{ID_Start}_$][\p{ID_Continue}$]*)/u
const CODE_METHOD=/^(?:(?:public|private|protected|static|async|get|set|override|readonly)\s+)*(?!if\b|for\b|while\b|switch\b|catch\b|with\b|return\b)([#\p{ID_Start}_$][\p{ID_Continue}$]*)\s*\([^)]*\)\s*(?:[:{]|\{$)/u

function safeEnd(text,end) {
  const previous=text.charCodeAt(end-1)
  const next=text.charCodeAt(end)
  if((previous>=0xd800 && previous<=0xdbff && next>=0xdc00 && next<=0xdfff) ||
    (previous===13 && next===10))return end-1
  return end
}

function shortLabel(value,limit=MAX_LABEL) {
  const compact=value.trim().replace(/\s+/g,' ')
  return compact.slice(0,safeEnd(compact,limit))
}

function logEvent(line) {
  return LOG_EVENT.test(line) || LOG_ERROR.test(line)
}

function resultKind(text,source) {
  if(JSON_SOURCE.test(source))return 'json'
  if(MARKDOWN_SOURCE.test(source))return 'markdown'
  if(CODE_SOURCE.test(source))return 'code'
  if(LOG_SOURCE.test(source))return 'log'

  const sample=text.slice(0,4096).trimStart()
  if(/^(?:\{\s*(?:"|})|\[\s*(?:[\[{"\d\]-]|true\b|false\b|null\b))/.test(sample))return 'json'
  const lines=sample.split('\n').map(line=>line.slice(0,300).trimEnd())
  if(lines.some(logEvent))return 'log'
  if(lines.some(line=>HEADING.test(line) || FENCE.test(line)))return 'markdown'
  if(lines.some(line=>CODE_DECLARATION.test(line.trimStart())))return 'code'
  return 'text'
}

function* lineBoundaries(text,kind) {
  let fence=''
  let previous=''
  for(let start=0;start<text.length;) {
    const newline=text.indexOf('\n',start)
    const end=newline===-1?text.length:newline+1
    const line=text.slice(start,Math.min(end,start+300)).trimEnd()
    // Setext headings can retroactively label the previous line.
    yield [previous?previous[0]:start,'']
    if(kind==='markdown') {
      const marker=FENCE.exec(line)?.[1]
      if(marker) {
        if(!fence)fence=marker
        else if(marker[0]===fence[0] && marker.length>=fence.length &&
          line.trim()===marker)fence=''
      } else if(!fence) {
        const heading=HEADING.exec(line)?.[1]
        if(heading)yield [start,heading.replace(/[ \t]+#+$/,'')]
        else if(previous && /^ {0,3}(?:=+|-+)$/.test(line))yield previous
      }
      previous=!fence && line && !marker && !/^\s*(?:[#>|-]|\d+\.)/.test(line)?
        [start,line]:''
    } else if(kind==='code') {
      const code=line.trimStart()
      const symbol=(CODE_DECLARATION.exec(code) || CODE_ASSIGNMENT.exec(code) || CODE_METHOD.exec(code))?.[1]
      if(symbol)yield [start,symbol]
    } else if(kind==='log' && logEvent(line))yield [start,line]
    start=end
  }
}

function* jsonBoundaries(text) {
  const parents=[]
  let depth=0, key='', checkpoint=0
  for(let i=0;i<text.length;i++) {
    if(i-checkpoint>=MAX_BODY) {
      yield [i,'']
      checkpoint=i
    }
    const character=text[i]
    if(character==='{' || character==='[') {
      if(depth<JSON_DEPTH)parents.push(key || parents.at(-1) || '')
      depth++
      key=''
    } else if(character==='}' || character===']') {
      if(depth>0 && depth<=JSON_DEPTH)parents.pop()
      depth=Math.max(0,depth-1)
      key=''
    } else if(character===',')key=''
    else if(character==='"') {
      const start=i
      for(i++;i<text.length && text[i]!=='"';i++) {
        if(text[i]==='\\')i++
      }
      if(i>=text.length)return
      let next=i+1
      while(next<text.length && /\s/.test(text[next]))next++
      if(text[next]!==':')continue

      key=text.slice(start+1,safeEnd(text,Math.min(i,start+1+MAX_LABEL)))
      const parent=parents.at(-1)
      const label=parent && key?shortLabel(parent,40)+'.'+key:key || parent
      if(label)yield [start,label]
      i=next
    }
  }
}

function bodyEnd(text,start) {
  const limit=safeEnd(text,start+MAX_BODY)
  const newline=text.slice(start,start+TARGET_BODY).lastIndexOf('\n')
  if(newline>=MIN_SECTION)return start+newline+1
  // A fixed cut through a word loses the term in both FTS passages.
  const from=safeEnd(text,start+TARGET_BODY)
  let end=0
  for(const separator of text.slice(from,limit).matchAll(/[^\p{L}\p{M}\p{N}]/gu))
    end=from+separator.index+separator[0].length
  return end || limit
}

export function* resultChunks(text,source) {
  if(!text.length)return
  const kind=resultKind(text,source)
  const boundaries=kind==='json'?jsonBoundaries(text):lineBoundaries(text,kind)
  let start=0, line=1, lineStart=0, label='', context=''

  function take(end) {
    const chunk={line,offset:start-lineStart,kind,label,body:text.slice(start,end)}
    for(let position=chunk.body.indexOf('\n');position!==-1;position=chunk.body.indexOf('\n',position+1)) {
      line++
      lineStart=start+position+1
    }
    start=end
    label=context
    return chunk
  }

  for(const [position,description] of boundaries) {
    while(position-start>MAX_BODY)yield take(bodyEnd(text,start))
    if(!description)continue
    if(position-start>=MIN_SECTION)yield take(position)
    context=shortLabel(description)
    if(position===start || !label)label=context
  }
  while(text.length-start>MAX_BODY)yield take(bodyEnd(text,start))
  if(start<text.length)yield take(text.length)
}
