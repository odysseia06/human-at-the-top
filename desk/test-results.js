import {stripVTControlCharacters} from 'node:util'
import {posix} from 'node:path'

const fields=['tests','suites','pass','fail','cancelled','skipped','todo','duration_ms']
const outcomes=['passed','failed','skipped','cancelled','todo']

const pathKey=value=>posix.normalize(value.replaceAll('\\','/')).toLowerCase()
const nodeValues=new Set(['--test-name-pattern','--test-skip-pattern','--test-reporter','--test-reporter-destination',
  '--test-isolation','--test-concurrency','--test-timeout','--test-shard','--import','--require','-r'])

// A filtered Node invocation may report a passing file instead of a test,
// including a file without a JavaScript extension. Never open a reported path.
export function fileResult(name,command=[],files) {
  const key=pathKey(name)
  if(/\.[cm]?[jt]sx?$/.test(key) || files?.has(key))return true
  if(!command.includes('--test'))return false
  let options=true
  for(let i=1;i<command.length;i++) {
    const arg=command[i]
    if(options && arg==='--') {options=false;continue}
    if(options && nodeValues.has(arg)) {i++;continue}
    if(options && arg.startsWith('-'))continue
    const operand=pathKey(arg)
    if(operand===key || operand.endsWith('/'+key) || key.endsWith('/'+operand))return true
  }
  return false
}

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
  return {name:name.replaceAll('\\#','#'),status,file:lines[index-2]==='1..0'}
}

function specEntry(line) {
  const match=/^ *([✔✖﹣]) (.+) \(\d+(?:\.\d+)?ms\)(?: # (.*))?$/.exec(line)
  if(!match)return
  const [,mark,name,reason]=match
  const status=mark==='﹣'?'skipped':reason!==undefined?'todo':mark==='✔'?'passed':'failed'
  return {name,status}
}

// Read only the bounded stdout of a completed command, before shortening its saved log.
export function nodeResults({stdout,truncated,files=[]},command) {
  if(truncated || stdout?.trimEnd().endsWith('[output truncated]'))return {unknown:'truncated'}
  if(!stdout)return {unknown:'unrecognized'}
  const lines=stripVTControlCharacters(stdout).split(/\r?\n/)
  const paths=new Set(files.map(pathKey))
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
    // Resolve ambiguity before the 40-name limit can hide a duplicate.
    const seen=new Set(),duplicates=new Set()
    for(const entry of entries) {
      entry.file ||= fileResult(entry.name,command,paths)
      if(seen.has(entry.name))duplicates.add(entry.name)
      seen.add(entry.name)
    }
    const fileEntry=entries.some(n=>n.file)
    if(entries.length>remaining)entries.sort((a,b)=>Number(b.status==='failed')-Number(a.status==='failed'))
    const names=matched?entries.slice(0,remaining).map(({name,status,file})=>({
      status,name:name.length>160?name.slice(0,159)+'…':name,
      ...(file?{file:true}:{}),...(duplicates.has(name)?{duplicate:true}:{})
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
