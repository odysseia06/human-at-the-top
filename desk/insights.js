import {existsSync,readdirSync,readFileSync,lstatSync,realpathSync} from 'node:fs'
import path from 'node:path'
import {root} from './process.js'
import {projectDecisions} from './decisions.js'
import {harnesses} from './harnesses.js'

const projectsDir=path.resolve(process.env.HATT_PROJECTS||path.join(root,'..'))
export const vaultRoot=process.env.HATT_VAULT||path.join(projectsDir,'obsidian/everything-vault')
export function vaultProjects(vault=vaultRoot,dev=projectsDir) {
  const result=[]
  for(const area of ['Software','Game-Dev']) {
    const folder=path.join(vault,'Projects',area)
    if(!existsSync(folder)||lstatSync(folder).isSymbolicLink())continue
    for(const d of readdirSync(folder,{withFileTypes:true})) {
      if(!d.isDirectory()||d.name.startsWith('.'))continue
      const notes=path.join(folder,d.name),file=path.join(notes,'00 Overview.md')
      try {
        const info=lstatSync(file)
        if(!info.isFile()||info.size>180000||info.nlink!==1)continue
        const raw=readFileSync(file,'utf8').replaceAll('\r','')
        const head=raw.match(/^\uFEFF?---\n([\s\S]*?)\n---/)?.[1]
        const field=k=>head?.match(new RegExp('^'+k+': *(.*)$','m'))?.[1].trim().replace(/^["']|["']$/g,'')||''
        const status=field('status')
        if(!['active','paused','planning','evaluating'].includes(status))continue
        const summary=field('summary').slice(0,450)
        const candidates=[...raw.matchAll(/(?:^repo:\s*|[\x60"])([a-z]:[\\/][^\x60"\n]+?)(?=[\x60"\n])/gim)].map(m=>m[1])
        candidates.push(path.join(dev,d.name),path.join(dev,'godot',d.name))
        const inside=value=>{const rel=path.relative(dev,value);return !!rel&&!rel.startsWith('..')&&!path.isAbsolute(rel)}
        const repo=candidates.find(v=>path.isAbsolute(v)&&inside(v)&&existsSync(path.join(v,'.git'))&&inside(realpathSync(v)))
        result.push({notes,area,name:d.name,summary,status,updated:field('updated')||field('date'),repo:repo?path.resolve(repo):''})
      }catch{/* One unreadable or missing note leaves other overviews available. */}
    }
  }
  return result.sort((a,b)=>b.updated.localeCompare(a.updated))
}

export function stack(dir) {
  const labels=[]
  for(const [file,label] of [['Cargo.toml','Rust'],['project.godot','Godot'],['package.json','JavaScript'],['pyproject.toml','Python'],['go.mod','Go']])
    if(existsSync(path.join(dir,file)))labels.push(label)
  try {
    if(readdirSync(dir).some(name=>name.endsWith('.uproject')))labels.push('Unreal')
  } catch {/* A disconnected repository still has work and history. */}
  return labels.join(' + ')||'Other'
}

export async function portfolio(desk) {
  const usage=desk.usage.usage()
  const active=desk.db.prepare("SELECT id,data,project FROM spawns WHERE json_extract(data,'$.status')='running'").all()
  const groups=[]
  for(const p of desk.state.projects) {
    const decisions=projectDecisions(desk,p,{usage})
    const items=p.items.map(i=>({
      id:i.id,kind:i.kind,title:i.title,stage:i.stage,status:i.status,updated:i.updated,
      origin:i.origin?.item,tryout:i.tryout?.status,decision:decisions.items.get(i.id),round:i.run?.round,
      done:i.slices.filter(s=>s.shipped).length,total:i.slices.length,review:i.run?.rounds?.at(-1)?.action
    })).sort((a,b)=>b.updated.localeCompare(a.updated))
    let questions=null
    const saved=desk.briefCounts.get(p.id)
    if(saved && Date.now()-saved.at<60000)questions=saved.count
    else {
      try {questions=(await desk.history.read(p)).questions.filter(q=>q.status==='open').length}catch{/* Other projects remain usable. */}
      desk.briefCounts.set(p.id,{at:Date.now(),count:questions})
    }
    const runs=active.filter(r=>r.project===p.id).map(r=>{
      const {id,name,type,phase,task,started,itemId,waiting}=desk.log.describe(r)
      return {id,name,type,phase,task,started,itemId,waiting}
    })
    groups.push({id:p.id,name:p.name,demo:p.demo,mode:p.mode,stack:p.stack,items,questions,
      deferred:p.deferred.length,runs,permissions:decisions.permissions,providerLimits:decisions.providerLimits})
  }
  return groups
}

const avg=arr=>arr.length?arr.reduce((a,b)=>a+b,0)/arr.length:null
const mid=arr=>{
  if(!arr.length)return null
  arr.sort((a,b)=>a-b)
  const half=Math.floor(arr.length/2)
  return arr.length%2?arr[half]:(arr[half-1]+arr[half])/2
}
const groupBy=(rows,key)=>{
  const result=new Map()
  for(const row of rows) {
    const id=JSON.stringify(key(row))
    if(!result.has(id))result.set(id,[])
    result.get(id).push(row)
  }
  return [...result.values()]
}

export function aggregate(rows) {
  return groupBy(rows,r=>[r.stack,r.kind,r.role,r.phase,r.typeId||r.type,r.typeVersion,r.connectionId||r.connection,
    r.connectionVersion,r.actualModel||r.model,r.effort,r.policy?.environment,r.execution,r.shell]).map(group=>{
    const first=group[0]
    const initial=group.filter(s=>s.phase==='work' && !s.round && s.outcome)
    const reviews=group.filter(s=>s.phase==='review' && s.reviewConflict!=null)
    const rated=group.filter(s=>s.rating)
    const tokens=group.map(s=>s.tokens).filter(Number.isFinite)
    const timed=group.map(s=>s.seconds).filter(Number.isFinite)
    const cost=group.map(s=>s.cost).filter(Number.isFinite)
    const failed=group.filter(s=>s.status==='failed'||s.status==='interrupted')
    return {stack:first.stack,kind:first.kind,role:first.role,phase:first.phase,type:first.type,typeId:first.typeId,typeVersion:first.typeVersion,
      connection:first.connection,connectionId:first.connectionId,connectionVersion:first.connectionVersion,
      model:first.actualModel||first.model,effort:first.effort,environment:first.policy?.environment,execution:first.execution,shell:first.shell,
      runs:group.length,failed:failed.length,failedSeconds:failed.reduce((n,s)=>n+(s.seconds||0),0),
      first:initial.length,accepted:initial.filter(s=>['accepted','merged'].includes(s.outcome)).length,
      fixes:group.filter(s=>s.phase==='work'&&s.round>0).length,
      reviews:reviews.length,conflicts:reviews.filter(s=>s.reviewConflict).length,
      helpful:group.filter(s=>s.feedback==='caught').length,noise:group.filter(s=>s.feedback==='noise').length,
      complexity:group.filter(s=>s.feedback==='complex').length,regressions:group.filter(s=>s.feedback==='regression').length,
      rated:rated.length,rating:avg(rated.map(s=>s.rating)),seconds:mid(timed),tokens:mid(tokens),metered:tokens.length,medianUsd:mid(cost),priced:cost.length,
      references:group.slice(0,10).map(r=>({project:r.project,id:r.id,name:r.name}))}
  })
}

export function learning(desk,options={}) {
  const rows=[]
  for(const p of desk.state.projects) {
    if(p.demo!==!!options.demo || (options.scope && p.id!==options.scope))continue
    for(const r of desk.log.list(p.id)){
      if(['cancelled','running'].includes(r.status)||r.sent===false)continue
      rows.push({...r,project:p.id,stack:r.stack||p.stack,kind:r.kind||p.items.find(i=>i.id===r.itemId)?.kind||'Other'})
    }
  }
  const byId=new Map(rows.map(r=>[r.id,r]))
  const pairs=groupBy(rows.filter(r=>r.reviewerId&&byId.has(r.reviewerId)&&byId.has(r.orchestratorId)),
    r=>[r.stack,r.kind,...[r.id,r.orchestratorId,r.reviewerId].map(id=>{
      const s=byId.get(id)
      return [s.typeId,s.typeVersion,s.connectionId,s.connectionVersion,s.actualModel||s.model]
    })]).map(g=>{
      const r=g[0],lead=byId.get(r.orchestratorId),reviewer=byId.get(r.reviewerId)
      return {stack:r.stack,kind:r.kind,worker:r.connection,planner:lead.connection,reviewer:reviewer.connection,
        rounds:g.length,disagreements:g.filter(s=>s.reviewConflict).length,stopped:g.filter(s=>['owner','repeat','disputed'].includes(s.reviewAction)).length,
        seconds:mid(g.map(s=>[s,byId.get(s.orchestratorId),byId.get(s.reviewerId)]).filter(set=>set.every(v=>v.seconds!=null)).map(set=>set.reduce((n,v)=>n+v.seconds,0)))}
    })
  return {groups:aggregate(rows),pairs,total:rows.length,projects:new Set(rows.map(r=>r.project)).size}
}

// Only measured aggregates for eligible, current profiles can enter a routing prompt.
// No notes, tasks, diffs, project names, demo results or owner text cross project boundaries.
export function hints(desk,p,item,config) {
  if(config.learn===false||p.demo||!(config.worker.choices||config.reviewer.choices))return []
  const groups=learning(desk).groups
  return groups.filter(g=>{
    const pool=config[g.role]?.choices
    if(!pool||g.stack!==p.stack||g.kind!==item.kind||g.runs<3)return false
    if(g.phase!==(g.role==='worker'?'work':'review'))return false
    const type=pool.types.find(t=>t.id===g.typeId && t.version===g.typeVersion)
    return type && type.policy.environment===g.environment && pool.connections.some(c=>
      c.id===g.connectionId && c.version===g.connectionVersion && (c.tool==='custom'? !g.execution :
        g.execution==='harness' && g.shell===(!!harnesses[c.tool]?.shell && type.policy.environment!=='docker' && type.policy.codexShell==='sandbox' && type.policy.budget.calls>0)))
  }).slice(0,30).map(({role,typeId,connectionId,runs,failed,accepted,first,helpful,noise,conflicts,reviews,rated,rating,seconds,complexity,regressions})=>
    ({role,typeId,connectionId,runs,failed,accepted,first,helpful,noise,conflicts,reviews,rated,rating,seconds,complexity,regressions}))
}
