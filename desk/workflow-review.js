export const revisionReasons=['unspecified','missed','regression','explore','scope','mixed']

export function revisionRefs(project,item,from,until) {
  const rounds=new Set(),refs=[]
  for(const event of item.events) {
    if(event.role!=='owner'||!event.revision)continue
    const {roundId,workerId,reason:label}=event.revision
    if(typeof roundId!=='string'||!roundId||rounds.has(roundId))continue
    const time=Date.parse(event.time)
    if(!Number.isFinite(time)||time<from||time>=until)continue
    const reason=revisionReasons.includes(label)?label:'unspecified'
    rounds.add(roundId)
    refs.push({project:project.id,itemId:item.id,roundId,workerId,time,reason})
  }
  return refs
}

// Each reviewed round belongs to one request. Only explicit owner events count,
// even when a later run replaces the patch or the request has already shipped.
export function workflowReview(projects,{scope,demo=false}={},nowMs=Date.now()) {
  const from=nowMs-7*86400000
  const counts=Object.fromEntries(revisionReasons.map(reason=>[reason,{decisions:0,requests:0}]))
  const references=[]
  let requests=0
  for(const project of projects) {
    if(project.demo!==demo || (scope && project.id!==scope))continue
    for(const item of project.items) {
      const refs=revisionRefs(project,item,from,nowMs)
      if(!refs.length)continue
      requests++
      const reasons=new Set()
      for(const ref of refs) {
        reasons.add(ref.reason)
        counts[ref.reason].decisions++
        references.push(ref)
      }
      for(const reason of reasons)counts[reason].requests++
    }
  }
  references.sort((a,b)=>b.time-a.time)
  return {from,until:nowMs,decisions:references.length,requests,counts,references}
}
