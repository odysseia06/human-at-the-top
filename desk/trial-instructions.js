import {createHash} from 'node:crypto'
import {requireThat} from './process.js'

const positive=n=>Number.isSafeInteger(n)&&n>0

export function pinInstruction(library,choice) {
  const type=library.types.find(t=>t.id===choice?.typeId)
  requireThat(type && ['worker','reviewer','planner'].includes(type.role) &&
    positive(type.version) && type.version===choice.version,
    'Choose a current instruction version. Refresh Learning if the agent type changed.')
  return {typeId:type.id,version:type.version,role:type.role,name:type.name}
}

// The original approval can include a pool of choices. Use the delivered
// rounds, not current defaults, discarded runs or a request-wide log search.
function assignment(log,project,item,instruction) {
  const {role}=instruction
  const sessions=[],seen=new Set()
  let incomplete=false
  function record(id,phase,round,shipped) {
    const s=positive(id)&&shipped.has(id)&&log.metadata(project.id,id)
    if(!s || seen.has(id) || s.legacy || s.demo || s.itemId!==item.id ||
      s.status!=='completed' || s.sent!==true || s.role!==role || s.phase!==phase ||
      s.round!==round.number || (phase==='work'?s.patch:s.head)!==round.head ||
      typeof s.typeId!=='string' || !s.typeId || !positive(s.typeVersion)) {
      incomplete=true
      return
    }
    seen.add(id)
    sessions.push({id,typeId:s.typeId,version:s.typeVersion,name:s.type||'Agent type'})
  }
  for(const slice of item.slices) {
    const {base,head,evidence:e}=slice.shipped
    if(e?.version!==1 || e.projectId!==project.id || e.itemId!==item.id ||
      !slice.id || e.sliceId!==slice.id || e.base!==base || e.head!==head ||
      !e.rounds?.length || e.rounds.at(-1).head!==head) {
      incomplete=true
      continue
    }
    const shipped=new Set(e.sessions?.map(s=>s.id))
    for(const [number,round] of e.rounds.entries()) {
      if(round.number!==number || !round.head) {
        incomplete=true
        continue
      }
      if(role==='worker')record(round.workerId,'work',round,shipped)
      else {
        const reviews=round.reviews?.filter(r=>r.role===role)
        if(reviews?.length===1)record(reviews[0].spawnId,'review',round,shipped)
        else incomplete=true
        if(role==='planner' && round.reconcileId!=null)record(round.reconcileId,'reconcile',round,shipped)
      }
    }
  }
  const first=sessions[0]
  const mixed=sessions.some(s=>s.typeId!==first.typeId||s.version!==first.version)
  const status=incomplete||!first?'unknown':mixed?'mixed':first.typeId!==instruction.typeId?'other':
    first.version===instruction.version?'used':'different'
  return {status,sessions}
}

export function addAssignments(rows,project,instruction,log) {
  if(!instruction||!log)return
  for(const row of rows) {
    const item=project.items.find(i=>i.id===row.itemId)
    row.assignment=assignment(log,project,item,instruction)
  }
}

// The owner should see any change in the underlying evidence before saving.
export function reviewKey(trial) {
  return createHash('sha256').update(JSON.stringify([trial.before,trial.during])).digest('hex')
}
