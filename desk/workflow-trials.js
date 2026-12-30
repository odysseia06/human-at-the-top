import {randomUUID} from 'node:crypto'
import {requireThat} from './process.js'
import {corrections} from './corrections.js'
import {addAssignments,pinInstruction,reviewKey} from './trial-instructions.js'

const week=7*86400000
const limit=3
const visible=(trial,{scope,demo})=>!demo&&(!scope||(!trial.crossProject&&scope===trial.target))
const changed='Trial or comparable requests changed. Reopen the review in Learning.'

// A request may ship in several slices. Its last merge fixes the observation
// time, even if a later playtest or comment changes the request's update time.
function shipped(project,kind,now) {
  const rows=[]
  for(const item of project.items) {
    if(item.kind!==kind||item.status!=='shipped'||!item.slices.length)continue
    const created=Date.parse(item.created)
    const times=item.slices.map(s=>Date.parse(s.shipped?.time))
    if(!Number.isFinite(created)||!times.every(t=>t>=created&&t<=now))continue
    rows.push({itemId:item.id,created,shipped:Math.max(...times),label:''})
  }
  return rows.sort((a,b)=>a.shipped-b.shipped||a.itemId-b.itemId)
}

export function collectionEnd({during,until}) {
  return during.length===limit?during.at(-1).shipped:until
}

function current(state,trial,now,log) {
  const project=state.projects.find(p=>p.id===trial.target&&!p.demo)
  const during=project?shipped(project,trial.kind,now).filter(r=>
    r.itemId>=trial.next&&r.created>=trial.started&&r.shipped<trial.until).slice(0,limit):[]
  for(const row of during)row.label=trial.during.find(r=>r.itemId===row.itemId)?.label||''
  addAssignments(during,project,trial.instruction,log)
  return {...trial,during,ready:now>=collectionEnd({during,until:trial.until})}
}

export function workflowTrials(state,input,log) {
  const trials=state.workflowTrials||[]
  const open=trials.find(t=>!t.verdict)
  const active=open&&visible(open,input)?current(state,open,Date.now(),log):null
  if(active?.instruction&&log)active.reviewKey=reviewKey(active)
  return {
    busy:!!open&&!input.demo,
    active,
    history:trials.filter(t=>t.verdict&&visible(t,input))
  }
}

function start(state,input,now,log) {
  const {target,kind,groupId,version}=input
  const group=corrections(state,input).groups.find(g=>g.id===groupId)
  requireThat(group?.draft&&group.version===version,'The draft changed. Refresh Learning and check the links.')
  const project=state.projects.find(p=>p.id===target&&!p.demo)
  requireThat(project&&group.targets.some(t=>t.project===target&&t.kind===kind),
    'Choose a project and request type represented in this draft.')
  const instruction=input.instruction===undefined?null:pinInstruction(state.library,input.instruction)
  const before=shipped(project,kind,now).slice(-limit)
  addAssignments(before,project,instruction,log)
  for(const row of before) {
    if(group.refs.some(r=>r.project===target&&r.itemId===row.itemId))row.label='affected'
  }
  // Preserve the wording and comparison even if the owner later edits the links.
  return {id:randomUUID(),version:1,groupId,draft:group.draft,target,kind,next:project.next,...(instruction?{instruction}:{}),
    crossProject:group.refs.some(r=>r.project!==target),started:now,until:now+week,before,during:[],verdict:''}
}

export function changeWorkflowTrial(state,input,log) {
  const {action,trialId,version,labels,verdict}=input
  const trials=state.workflowTrials||[],now=Date.now()
  if(action==='startWorkflowTrial') {
    requireThat(!trials.some(t=>!t.verdict),'Review the open trial before starting another.')
    state.workflowTrials=[start(state,input,now,log),...trials]
    return
  }
  const saved=trials.find(t=>t.id===trialId)
  requireThat(saved&&saved.version===version&&visible(saved,input),changed)
  if(action==='removeWorkflowTrial') {
    requireThat(saved.verdict,'Record a verdict before removing an open trial.')
    state.workflowTrials=trials.filter(t=>t!==saved)
    return
  }
  requireThat(!saved.verdict,changed)
  requireThat(['','tried','kept','dropped','dismissed'].includes(verdict),'Choose an available verdict.')
  const trial=current(state,saved,now,log)
  if(trial.instruction)requireThat(input.reviewKey===reviewKey(trial),changed)
  const rows=[...trial.before,...trial.during]
  requireThat(Array.isArray(labels)&&labels.length===rows.length&&rows.every((r,i)=>r.itemId===labels[i]?.itemId),changed)
  requireThat(labels.every(r=>['','affected','clear'].includes(r.label)),'Choose an available observation.')
  const apply=row=>({...row,label:labels.find(r=>r.itemId===row.itemId).label})
  const next={...trial,version:version+1,verdict,before:trial.before.map(apply),during:trial.during.map(apply)}
  if(verdict)next.closed=now
  state.workflowTrials=trials.map(t=>t===saved?next:t)
}
