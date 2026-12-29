export const revisionReasons=['unspecified','missed','regression','explore','scope','mixed']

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
      const rounds=new Set(),reasons=new Set()
      for(const event of item.events) {
        if(event.role!=='owner'||!event.revision)continue
        const {roundId,workerId,reason:label}=event.revision
        if(typeof roundId!=='string'||!roundId||rounds.has(roundId))continue
        const time=Date.parse(event.time)
        if(!Number.isFinite(time)||time<from||time>=nowMs)continue
        const reason=revisionReasons.includes(label)?label:'unspecified'
        rounds.add(roundId)
        reasons.add(reason)
        counts[reason].decisions++
        references.push({project:project.id,itemId:item.id,roundId,workerId,time,reason})
      }
      if(rounds.size)requests++
      for(const reason of reasons)counts[reason].requests++
    }
  }
  references.sort((a,b)=>b.time-a.time)
  return {from,until:nowMs,decisions:references.length,requests,counts,references}
}
