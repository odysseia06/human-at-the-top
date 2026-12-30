import {stripVTControlCharacters} from 'node:util'

const fields=['tests','suites','pass','fail','cancelled','skipped','todo','duration_ms']
const outcomes=['passed','failed','skipped','cancelled','todo']

// A result line can be a suite, a file or a test. Only attach names when the
// reporter's individual outcomes reconcile with its summary.
function namedResults(lines,tap,counts,suites) {
  const names=[]
  const groups=[]
  for(const [index,line] of lines.entries()) {
    if(tap) {
      const match=/^ *(not ok|ok) \d+ - (.+)$/.exec(line)
      if(!match || lines[index+3]?.trim()!=="type: 'test'")continue
      const [name,directive]=match[2].split(' # ',2)
      const status=directive?.startsWith('SKIP')?'skipped':directive?.startsWith('TODO')?'todo':
        match[1]==='ok'?'passed':'failed'
      names.push({name:name.replaceAll('\\#','#'),status})
    } else {
      const group=/^ *▶ (.+)$/.exec(line)
      if(group)groups.push(group[1])
      const match=/^ *([✔✖﹣]) (.+) \(\d+(?:\.\d+)?ms\)(?: # (.*))?$/.exec(line)
      if(!match)continue
      const [,mark,name,reason]=match
      if(suites && groups.at(-1)===name) {
        groups.pop()
        continue
      }
      const status=mark==='﹣'?'skipped':reason!==undefined?'todo':mark==='✔'?'passed':'failed'
      names.push({name,status})
    }
  }
  if(!outcomes.every(key=>names.filter(n=>n.status===key).length===counts[key]))return null
  return names
}

// Read only the bounded stdout captured for this command. Never parse a tail
// from the saved log, a diagnostic on stderr or an interrupted command.
export function nodeResults({stdout,truncated}) {
  if(truncated || stdout?.trimEnd().endsWith('[output truncated]'))return {unknown:'truncated'}
  if(!stdout)return {unknown:'unrecognized'}
  const lines=stripVTControlCharacters(stdout).split(/\r?\n/)
  const reports=[]
  let start=0,remaining=40
  for(let i=0;i<lines.length;i++) {
    if(!/^[ℹ#] (?:tests|suites|pass|fail|cancelled|skipped|todo|duration_ms)\b/.test(lines[i]))continue
    const prefix=lines[i][0],tap=prefix==='#'
    const body=lines.slice(start,i)
    const headers=body.filter(line=>line==='TAP version 13')
    if(headers.length!==(tap?1:0))return {unknown:'incomplete'}
    const values={}
    for(const [offset,field] of fields.entries()) {
      const label=prefix+' '+field+' '
      const line=lines[i+offset]
      if(!line?.startsWith(label))return {unknown:'incomplete'}
      const value=line.slice(label.length)
      if(field==='duration_ms') {
        if(!/^\d+(?:\.\d+)?$/.test(value))return {unknown:'incomplete'}
      } else {
        if(!/^\d+$/.test(value) || !Number.isSafeInteger(+value))return {unknown:'incomplete'}
        values[field]=+value
      }
    }
    const {tests,suites,pass:passed,fail:failed,cancelled,skipped,todo}=values
    if(tests!==passed+failed+cancelled+skipped+todo)return {unknown:'incomplete'}
    if(tap) {
      const plan=/^1\.\.(\d+)$/.exec(body.at(-1))
      if(!plan || +plan[1]>tests+suites || (+plan[1]===0 && tests>0))return {unknown:'incomplete'}
    }
    const counts={passed,failed,cancelled,skipped,todo}
    const entries=namedResults(body,tap,counts,suites)
    if(!entries && !tests && !suites)return {unknown:'incomplete'}
    const names=entries??[]
    // Node can report a whole file as passing even if a filter matched no tests.
    const fileEntry=names.some(n=>/\.[cm]?[jt]sx?$/i.test(n.name))
    if(names.length>remaining)names.sort((a,b)=>Number(b.status==='failed')-Number(a.status==='failed'))
    const kept=names.slice(0,remaining).map(({name,status})=>({status,name:name.length>160?name.slice(0,159)+'…':name}))
    remaining-=kept.length
    reports.push({...counts,total:tests,names:kept,fileEntry})
    i+=fields.length-1
    start=i+1
  }
  if(lines.includes('TAP version 13',start))return {unknown:'incomplete'}
  return reports.length?{reports}:{unknown:'unrecognized'}
}
