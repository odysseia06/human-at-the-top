import {randomUUID} from 'node:crypto'
import {requireThat,string} from './process.js'
import {planRevision} from './annotations.js'
import {fileResult} from './test-results.js'

const stale='The criterion or its evidence changed. Reopen the request and try again.'

function choicesFor(item,target,check) {
  const choices=[]
  if(check?.id && ['passed','failed'].includes(check.status)) {
    for(const [r,report] of (check.testResults?.reports??[]).entries()) {
      for(const [n,{name,status,file,duplicate}] of report.names.entries()) {
        if(!['passed','failed'].includes(status) || !name.trim() || name.endsWith('…'))continue
        // Older saved results have no file or duplicate flags.
        if(file || fileResult(name,check.command) || duplicate || report.names.some((other,i)=>i!==n && other.name===name))continue
        choices.push({key:`test:${r}:${n}`,kind:'test',name,status,report:r+1,position:n+1})
      }
    }
  }
  if(target.shipped) {
    const latest=new Map()
    for(const test of item.playtests??[]) {
      if(test.head===target.head && test.sliceId===target.sliceId)latest.set(test.rowId??test.id,test)
    }
    for(const {id,criterion,status,build,steps,observed} of latest.values()) {
      if(id && build && observed && ['passed','failed'].includes(status))
        choices.push({key:'playtest:'+id,kind:'playtest',playtestId:id,criterion,status,build,steps,observed})
    }
  }
  return choices
}

function section(item,slice,project,plan,run,check,criteria) {
  const target={project,request:item.id,sliceId:slice.id,plan,runId:run.id,base:run.base,
    head:run.head,checkId:check?.id??null,shipped:!!slice.shipped}
  const choices=choicesFor(item,target,check)
  const history=new Map()
  for(const record of item.criterionEvidence??[]) {
    if(record.sliceId!==target.sliceId || record.plan!==plan || record.project!==project || record.request!==item.id)continue
    if(!history.has(record.line))history.set(record.line,[])
    history.get(record.line).push(record)
  }
  const rows=[]
  for(const [index,text] of criteria.split(/\r?\n/).entries()) {
    if(!text.trim())continue
    const line=index+1
    const earlier=(history.get(line)??[]).filter(r=>r.text===text).reverse()
    const last=earlier[0]
    // Never resurrect an older link if a retest or a new patch superseded the latest one.
    const current=last && last.runId===target.runId && last.head===target.head && last.base===target.base &&
      last.checkId===target.checkId && (last.kind!=='playtest' || choices.some(c=>c.playtestId===last.playtestId))
      ? earlier.shift():null
    rows.push({line,text,current,earlier})
  }
  return {target,choices,rows,title:slice.shipped?.evidence?.intent.title??slice.title}
}

export function shippedCriteria(project,item,slice) {
  const {evidence,head,base}=slice.shipped
  if(!evidence?.runId || !slice.id || !evidence.planRevisionId || !evidence.intent?.criteria ||
    evidence.projectId!==project || evidence.itemId!==item.id || evidence.sliceId!==slice.id ||
    evidence.head!==head || evidence.base!==base)return null
  const check=evidence.checks.findLast(c=>c.head===head && c.id===evidence.decision.checkId)
  return section(item,slice,project,evidence.planRevisionId,{id:evidence.runId,base,head},check,evidence.intent.criteria)
}

function activeCriteria(project,item) {
  const {run,approvedPlanRevision:plan}=item
  const slice=item.slices.find(s=>!s.shipped)
  if(!slice?.id || !plan || plan!==planRevision(item) || !run?.id || !run.head || run.head===run.base ||
    !['ready','blocked'].includes(item.status) || item.interruptedMerge ||
    item.slices.some(s=>s.shipped && (s.shipped.evidence?.runId===run.id || s.shipped.head===run.head)))return null
  const round=run.reviewRounds?.at(-1)
  if(round && round.sliceId!==slice.id)return null
  const check=run.checks.findLast(c=>c.head===run.head)
  return section(item,slice,project,plan,run,check,slice.criteria)
}

export function criterionView(p,item) {
  const active=activeCriteria(p.id,item)
  const shipped=item.slices.filter(s=>s.shipped).map(s=>shippedCriteria(p.id,item,s)).filter(Boolean)
  const displayed=new Set()
  for(const section of [...shipped,active])for(const row of section?.rows??[]) {
    if(row.current)displayed.add(row.current.id)
    for(const record of row.earlier)displayed.add(record.id)
  }
  const archived=(item.criterionEvidence??[]).filter(r=>!displayed.has(r.id)).reverse()
  return {active,shipped,archived}
}

// Recreate the choices from the saved check or playtest. Only the lookup key
// comes from the form. The owner never supplies a test name or verdict.
export function criterionRecord(p,item,input) {
  const {active,shipped}=criterionView(p,item)
  const section=[active,...shipped].find(s=>s && s.target.sliceId===input.target?.sliceId)
  requireThat(section && Object.entries(section.target).every(([key,value])=>input.target[key]===value),stale)
  const row=section.rows.find(r=>r.line===input.line)
  requireThat(row && row.text===input.text && (row.current?.id??null)===input.previous,stale)
  const record={...section.target,id:randomUUID(),line:row.line,text:row.text,created:new Date().toISOString()}
  if(input.source==='gap')return {...record,kind:'gap',note:string(input.note,2000)}
  if(input.source==='manual')return {...record,kind:'manual',build:string(input.build,240),observed:string(input.observed,2000)}
  const choice=section.choices.find(c=>c.key===input.source)
  requireThat(choice,'This test or playtest is no longer available. Reopen the request.')
  return {...record,...choice}
}
