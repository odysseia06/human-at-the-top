import { requireThat, string } from './process.js'
import { instructions } from './agents.js'
import { turkishNames } from '../web/names.js'

// Sessions predating stored names used the database ID to select a portrait.
// Honor that order for old logs and their saved discussion events.
const legacySeats=[0,1,3,4,5,6,2,7,8,9,15,10,11,12,13,14,16,19,17,21,18,20,22,23]
const crewName=name=>typeof name==='string' && name.split(' ').every(part=>turkishNames.includes(part))
function sessionName(id,name) {
  if(crewName(name))return name
  const seat=legacySeats[(id-1)%legacySeats.length]
  const cycle=Math.floor((id-1)/legacySeats.length)
  const choices=Math.ceil((turkishNames.length-seat)/legacySeats.length)
  return turkishNames[seat+(cycle%choices)*legacySeats.length]
}
const iso=()=>new Date().toISOString()
const valid=n=>Number.isFinite(n) && n>=0 ? n : null
const count=n=>Number.isSafeInteger(n)?valid(n):null

export function usage(tool,report={}) {
  const u=report.usage || {}
  let input=count(u.input_tokens)
  const output=count(u.output_tokens)
  const read=count(u.cache_read_input_tokens ?? u.cached_input_tokens)
  const write=count(u.cache_creation_input_tokens)
  // Claude reports its cache separately. In the other protocols cached input is a subset.
  if(tool==='claude' && input!=null) input+=(read??0)+(write??0)
  const total=input!=null && output!=null ? input+output : count(u.total_tokens)
  return {input,output,cacheRead:read,cacheWrite:write,tokens:total,cost:valid(report.cost)}
}

export class SpawnLog {
  constructor(db) {
    this.db=db
    db.exec(`CREATE TABLE IF NOT EXISTS spawns (
      id INTEGER PRIMARY KEY AUTOINCREMENT, project TEXT NOT NULL, data TEXT NOT NULL,
      prompt TEXT, reply TEXT);
      CREATE INDEX IF NOT EXISTS spawn_project ON spawns(project,id)`)
    this.rotation=new Set(turkishNames)
    this.activeNames=new Set()
    // Rebuild least-recently-used order without reading any prompts or replies.
    const history=db.prepare("SELECT id,json_extract(data,'$.name') AS name,json_extract(data,'$.status') AS status FROM spawns ORDER BY id")
    for(const row of history.all()) {
      this.remember(sessionName(row.id,row.name))
      if(row.status==='running')this.change(row.id,{status:'interrupted',error:'The server restarted before this call finished.',seconds:null,pending:null,waiting:false,ended:iso()})
    }
  }
  remember(name) {
    if(this.rotation.delete(name))this.rotation.add(name)
  }
  pick(preferred) {
    if(crewName(preferred) && !this.activeNames.has(preferred))return preferred
    for(const name of this.rotation)if(!this.activeNames.has(name))return name
    // Even if every single name is running, keep concurrent sessions distinct.
    for(const first of this.rotation)for(const second of this.rotation) {
      const pair=first+' '+second
      if(first!==second && !this.activeNames.has(pair))return pair
    }
    return this.rotation.values().next().value
  }
  insert(project,record,prompt=null,reply=null) {
    const name=this.pick(record.name)
    const data=JSON.stringify({...record,name})
    const id=this.db.prepare('INSERT INTO spawns(project,data,prompt,reply) VALUES(?,?,?,?)')
      .run(project,data,prompt,reply).lastInsertRowid
    this.remember(name)
    if(record.status==='running')this.activeNames.add(name)
    return this.describe({id,data})
  }
  describe(row) {
    const {id,data,...rest}=row
    const record=JSON.parse(data)
    return {...record,...rest,id,name:sessionName(id,record.name)}
  }
  list(project) {
    return this.db.prepare('SELECT id,data FROM spawns WHERE project=? ORDER BY id DESC').all(project).map(r=>this.describe(r))
  }
  metadata(project,id) {
    const row=this.db.prepare('SELECT id,data FROM spawns WHERE project=? AND id=?').get(project,id)
    return row && this.describe(row)
  }
  get(project,id) {
    const row=this.db.prepare('SELECT id,data,prompt,reply FROM spawns WHERE project=? AND id=?').get(project,id)
    requireThat(row,'No such agent in this project.')
    return this.describe(row)
  }
  change(id,fields,reply=null) {
    const row=this.db.prepare('SELECT data FROM spawns WHERE id=?').get(id)
    const previous=JSON.parse(row.data)
    const next={...previous,...fields}
    this.db.prepare('UPDATE spawns SET data=?,reply=coalesce(?,reply) WHERE id=?').run(JSON.stringify(next),reply,id)
    if(previous.status==='running' && next.status!=='running')this.activeNames.delete(previous.name)
    return next
  }
  rate(project,id,rating,note,feedback='') {
    const record=this.get(project,id)
    requireThat(record.status!=='running' && Number.isInteger(rating) && rating>=0 && rating<=5,'Choose a completed agent and a rating from 1 to 5.')
    requireThat(['','caught','noise','complex','regression','useful'].includes(feedback),'Unknown result.')
    this.change(id,{rating:rating||null,note:string(note||'',2000,true),feedback})
  }
  importEvents(p) {
    for (const item of [...p.items,...p.readings]) {
      for (const e of item.events) {
        if(e.spawnId) {
          e.agent=sessionName(e.spawnId,e.agent)
          continue
        }
        if(!e.model)continue
        const role=e.role
        const old=item.config?.[role]
        const record=this.insert(p.id,{
          legacy:true,demo:p.demo,role,phase:e.phase,connection:e.model,
          type:['Orchestrator','Implementer','Reviewer','Code analyst'][['planner','worker','reviewer','reader'].indexOf(role)] || role,
          tool:p.demo?'sample':old?.tool || e.model.split(' / ')[0],model:p.demo?'Scripted':e.model.split(' / ')[1],
          started:new Date(Date.parse(e.time)-e.seconds*1000).toISOString(),ended:e.time,seconds:e.seconds,
          status:'recorded',head:e.head,task:item.title || 'Brief '+item.id, itemId:item.title?item.id:null,
          brief:item.title?null:item.id,tokens:e.tokens,cost:e.cost
        },null,e.text)
        Object.assign(e,{spawnId:record.id,agent:record.name})
      }
    }
  }
  start(p,item,call) {
    const {phase,role,head,round,config}=call
    const c=config[role]
    // A request has one lead. The other seats belong to the current slice's
    // implementation and review cycle, including owner-requested revisions.
    let name=call.agentName
    if(role==='planner' && phase!=='task') {
      name=item.events.find(e=>e.role==='planner' && e.spawnId)?.agent
    } else if(call.returningId && !name) {
      const previous=this.get(p.id,call.returningId)
      if(previous.itemId===item.id && previous.role===role && previous.typeId===c.type.id && previous.connectionId===c.id)
        name=previous.name
    }
    return this.insert(p.id,{
      name,
      role,phase,head,round,demo:p.demo,stack:p.stack,kind:item.kind||'Other',jobKey:call.jobKey,started:iso(),status:'running',
      task:item.title || item.question || 'Brief '+item.id, itemId:item.title && item.id?item.id:null,
      brief:!item.title?item.id:null,slice:call.slice,type:c.type.name,typeId:c.type.id,typeVersion:c.type.version,
      connection:c.name,connectionId:c.id,connectionVersion:c.version,tool:c.tool,model:c.model||'Default',
      effort:c.effort,automatic:!!c.automatic,program:c.program,policy:c.policy
    },instructions(call))
  }
  finish(spawn,report,status,error) {
    const ended=iso()
    const metrics=spawn.policy?{}:usage(spawn.tool,report)
    const seconds=(Date.parse(ended)-Date.parse(spawn.started))/1000
    return this.change(spawn.id,{
      ended,seconds,status,error,...metrics,
      actualModel:typeof report?.actualModel==='string'?report.actualModel.slice(0,160):null
    },typeof report?.text==='string'?report.text.slice(0,60000):null)
  }
}
