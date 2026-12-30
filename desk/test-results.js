import {stripVTControlCharacters} from 'node:util'

const fields=['tests','suites','pass','fail','cancelled','skipped','todo','duration_ms']
const outcomes=['passed','failed','skipped','cancelled','todo']

function summary(lines,index,tap) {
  const values={}
  for(const [offset,field] of fields.entries()) {
    const label=(tap?'# ':'ℹ ')+field+' '
    const line=lines[index+offset]
    if(!line?.startsWith(label))return
    const value=line.slice(label.length)
    if(field==='duration_ms') {
      if(!/^\d+(?:\.\d+)?$/.test(value))return
    } else {
      if(!/^\d+$/.test(value) || !Number.isSafeInteger(+value))return
      values[field]=+value
    }
  }
  const {tests:total,suites,pass:passed,fail:failed,cancelled,skipped,todo}=values
  if(total!==passed+failed+cancelled+skipped+todo)return
  if(tap) {
    const planned=Number(lines[index-1].slice(3))
    if(planned>total+suites || (!planned && total))return
  }
  return {total,suites,passed,failed,cancelled,skipped,todo}
}

function tapEntry(lines,index) {
  const match=/^ *(not ok|ok) \d+ - (.+)$/.exec(lines[index])
  if(!match || lines[index+3]?.trim()!=="type: 'test'")return
  const [name,directive]=match[2].split(' # ',2)
  const status=directive?.startsWith('SKIP')?'skipped':directive?.startsWith('TODO')?'todo':
    match[1]==='ok'?'passed':'failed'
  return {name:name.replaceAll('\\#','#'),status}
}

function specEntry(line) {
  const match=/^ *([✔✖﹣]) (.+) \(\d+(?:\.\d+)?ms\)(?: # (.*))?$/.exec(line)
  if(!match)return
  const [,mark,name,reason]=match
  const status=mark==='﹣'?'skipped':reason!==undefined?'todo':mark==='✔'?'passed':'failed'
  return {name,status}
}

// Read only the bounded stdout of a completed command, before shortening its saved log.
export function nodeResults({stdout,truncated}) {
  if(truncated || stdout?.trimEnd().endsWith('[output truncated]'))return {unknown:'truncated'}
  if(!stdout)return {unknown:'unrecognized'}
  const lines=stripVTControlCharacters(stdout).split(/\r?\n/)
  const reports=[]
  const incomplete={unknown:'incomplete'}
  let entries=[],remaining=40,tap=false,recap=false
  for(let index=0;index<lines.length;index++) {
    const line=lines[index]
    if(line==='TAP version 13') {
      if(tap || entries.length)return incomplete
      tap=true
      continue
    }
    // TAP diagnostics can begin with "# tests". Only the plan introduces totals.
    const footer=tap ? /^1\.\.\d+$/.test(lines[index-1]) && line.startsWith('# tests '):
      /^ℹ (?:tests|suites|pass|fail|cancelled|skipped|todo|duration_ms)\b/.test(line)
    if(!footer) {
      // Spec repeats failures after the summary, each with its source location.
      if(!tap && line==='✖ failing tests:')recap=true
      const entry=tap?tapEntry(lines,index):specEntry(line)
      if(!entry)continue
      if(recap && entry.status==='failed' && /^(test|suite) at /.test(lines[index-1]))continue
      recap=false
      entries.push(entry)
      continue
    }
    const counts=summary(lines,index,tap)
    if(!counts || entries.length>counts.total+counts.suites)return incomplete
    // In spec, even matching totals cannot distinguish an empty suite from a
    // parent test. TAP labels each entry's type explicitly.
    const ambiguous=!tap && counts.suites>0
    const matched=!ambiguous && outcomes.every(key=>entries.filter(n=>n.status===key).length===counts[key])
    const fileEntry=entries.some(n=>/\.[cm]?[jt]sx?$/i.test(n.name))
    if(entries.length>remaining)entries.sort((a,b)=>Number(b.status==='failed')-Number(a.status==='failed'))
    const names=matched?entries.slice(0,remaining).map(({name,status})=>({
      status,name:name.length>160?name.slice(0,159)+'…':name
    })):[]
    remaining-=names.length
    reports.push({...counts,names,fileEntry,ambiguous})
    index+=fields.length-1
    entries=[]
    tap=false
    recap=false
  }
  if(tap || entries.length)return incomplete
  return reports.length?{reports}:{unknown:'unrecognized'}
}
