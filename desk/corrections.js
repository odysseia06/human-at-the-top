import {randomUUID} from 'node:crypto'
import {requireThat,string} from './process.js'
import {revisionRefs} from './workflow-review.js'

const key=r=>JSON.stringify([r?.project,r?.itemId,r?.roundId])
const inScope=(group,scope)=>!scope||group.refs.every(r=>r.project===scope)

// A correction can recur months later. Use the same reviewed rounds as the
// weekly view, over all dates. Request titles are only for the owner's picker.
function candidates(state,{scope,demo},titles=false) {
  const index=new Map(),until=Date.now()+1
  if(demo)return index
  for(const p of state.projects) {
    if(p.demo||scope&&scope!==p.id)continue
    for(const item of p.items) {
      for(const {project,itemId,roundId,reason,time} of revisionRefs(p,item,-Infinity,until)) {
        if(!['missed','regression','mixed'].includes(reason))continue
        const ref={project,itemId,roundId,reason,time,kind:item.kind}
        if(titles)ref.title=item.title
        index.set(key(ref),ref)
      }
    }
  }
  return index
}
export function correctionChoices(state,input) {
  return [...candidates(state,input,true).values()].sort((a,b)=>b.time-a.time)
}

function draft(group) {
  const next=group.kind==='check'?'Add a regression test for this behavior. Run it and report the result.':
    'Before handoff, verify this requirement and report the evidence.'
  return group.requirement+'\n'+next
}

export function corrections(state,input) {
  const index=candidates(state,input)
  const groups=[]
  if(!input.demo)for(const group of state.corrections||[]) {
    if(!inScope(group,input.scope))continue
    const refs=group.refs.map(r=>index.get(key(r))).filter(Boolean)
    const requests=new Set(refs.map(r=>JSON.stringify([r.project,r.itemId]))).size
    const missing=group.refs.length-refs.length
    const targets=[]
    for(const {project,kind} of refs) {
      if(kind&&!targets.some(t=>t.project===project&&t.kind===kind))targets.push({project,kind})
    }
    groups.push({...group,refs,requests,missing,targets,draft:requests>=2&&!missing?draft(group):null})
  }
  return {available:index.size,groups}
}

export function changeCorrection(state,input) {
  const groups=state.corrections||[]
  const {action,groupId,version,kind,scope}=input
  const previous=groups.find(g=>g.id===groupId)
  const creating=action==='saveCorrection'&&groupId===undefined&&version===undefined
  requireThat(!input.demo&&(creating||previous&&previous.version===version&&inScope(previous,scope)),
    'These links changed. Refresh Learning and try again.')
  const other=groups.filter(g=>g!==previous)
  if(action==='removeCorrection'){
    state.corrections=other
    return
  }
  const requirement=string(input.requirement,240)
  requireThat(['instruction','check'].includes(kind),'Choose an instruction or a check.')
  requireThat(Array.isArray(input.refs)&&input.refs.length,'Select at least one revision to link.')
  const index=candidates(state,input),seen=new Set()
  const refs=input.refs.map(ref=>{
    const id=key(ref),found=index.get(id)
    requireThat(found&&!seen.has(id),'Choose distinct, available owner revisions. Reopen the list if it changed.')
    seen.add(id)
    return {project:found.project,itemId:found.itemId,roundId:found.roundId}
  })
  requireThat(!other.some(g=>g.requirement===requirement&&g.refs.length===refs.length&&g.refs.every(r=>seen.has(key(r)))),
    'These revisions are already linked for this requirement.')
  // Keep owner-authored text outside the project, run and agent configuration.
  state.corrections=[{id:previous?.id??randomUUID(),version:(previous?.version??0)+1,requirement,kind,refs},...other]
}
