import { randomUUID } from 'node:crypto'
import { statSync } from 'node:fs'
import { executable, requireThat, string } from './process.js'
import { resolvePolicy } from './policy.js'
import {validModel} from './models.js'
import {harnesses} from './harnesses.js'

export const roles = ['planner','worker','reviewer','reader']
const base = [
  ['planner','Orchestrator','Clarify assumptions and sequence small, independently testable changes. Prefer the simplest complete design. In review, check the patch against the approved scope. Escalate tradeoffs that require an owner decision.'],
  ['worker','Implementer','Make the smallest coherent change that satisfies the acceptance criteria. Follow local conventions. Include meaningful tests and summarize residual risks.'],
  ['reviewer','Reviewer','Look for wrong behavior, regressions, missing tests and data loss. Distinguish concrete defects from stylistic preferences. Cite evidence for every blocker.'],
  ['reader','Code analyst','Explain observable behavior in plain language. Connect entry points to implementation and tests. Distinguish what the code proves from inferred intent.'],
  ['worker','Bug fixer','Start with the failing case. Add a regression test, identify the root cause and make a narrow correction. Avoid unrelated cleanup.'],
  ['worker','Test engineer','Concentrate on boundary conditions, failure paths and deterministic regression tests. Preserve production behavior unless the request explicitly calls for a fix.'],
  ['reviewer','Reliability reviewer','Check state transitions, error handling, retry behavior and race conditions. Require a reproducible failure scenario before blocking.'],
  ['reader','Onboarding guide','Explain unfamiliar concepts and identify a short reading order with concrete files, symbols and example inputs.']
]

export function createLibrary() {
  return {version:1, types:base.map(([role,name,instructions],i)=>({
    id:i<4?role:'specialist-'+i,role,name,instructions,version:1
  })), connections:[
    ['lead','Codex · High','codex','','high'],
    ['build','Claude · Sonnet','claude','sonnet','medium'],
    ['audit','Claude · Opus','claude','opus','high'],
    ['read','Codex · Medium','codex','','medium']
  ].map(([id,name,tool,model,effort])=>({id,name,tool,model,effort,notes:'',version:1}))}
}

export const defaultRoutes = () => Object.fromEntries(roles.map((role,i)=>[role,{
  typeId:role,connectionId:['lead','build','audit','read'][i],pool:[]
}]))

export function migrate(config, library) {
  if (!config || config.planner?.typeId || config.planner?.type) return
  for (const role of roles) {
    const {tool,model,effort}=config[role]
    let connection=library.connections.find(c=>c.tool===tool && c.model===model && c.effort===effort)
    if(!connection) {
      connection={id:randomUUID(),version:1,tool,model,effort,notes:'',name:[tool,model||'Default',effort].join(' · ')}
      library.connections.push(connection)
    }
    config[role]={typeId:role,connectionId:connection.id,pool:[]}
  }
}

export function entry(library,key,id) {
  const record=library[key].find(r=>r.id===id)
  requireThat(record,'Selection no longer exists. Refresh the page.')
  return record
}
export function updateLibrary(state,{key,record,version,remove},models) {
  const lib=state.library
  requireThat(['types','connections'].includes(key) && version===lib.version,'Library changed. Refresh before editing.')
  const list=lib[key]
  const prev=record.id ? entry(lib,key,record.id) : null
  if(remove) {
    requireThat(prev, 'Select a record first.')
    const used = state.projects.some(p=>roles.some(r=>{
      const route=p.config[r]
      return key==='types' ? route.typeId===prev.id || Object.values(route.overrides||{}).includes(prev.id) : route.connectionId===prev.id || route.pool.includes(prev.id)
    }))
    requireThat(!used && !Object.values(defaultRoutes()).some(r=>[r.typeId,r.connectionId].includes(prev.id)),
      'Used in project defaults. Reassign this entry first. The four initial defaults are reserved.')
    list.splice(list.indexOf(prev),1)
    lib.version++
    return
  }
  const name=string(record.name,80)
  requireThat(!list.some(c=>c.id!==prev?.id && c.name.toLowerCase()===name.toLowerCase()),'That name is already in use.')
  const next={id:prev?.id || randomUUID(),name,version:(prev?.version||0)+1}
  if(key==='types') {
    requireThat(roles.includes(record.role) && (!prev || prev.role===record.role),'Choose a valid base role. Create a new type to change roles.')
    Object.assign(next,{role:record.role,instructions:string(record.instructions,8000)})
  } else {
    const {tool,effort}=record
    requireThat(tool==='custom' || Object.hasOwn(harnesses,tool),'Choose a valid harness.')
    const model=string(record.model || '',140,true)
    requireThat(!model || validModel(model),'Enter the model ID without spaces or flags.')
    models.validate({tool,model,effort},prev)
    Object.assign(next,{tool,model,effort,notes:string(record.notes||'',500,true)})
    for(const key of ['inputRate','outputRate']) {
      const rate=Number(record[key]||0)
      requireThat(Number.isFinite(rate) && rate>=0 && rate<=1e6,'Choose a valid price per million tokens.')
      next[key]=rate
    }
    if(tool==='custom') {
      const program=executable(string(record.program,1500))
      requireThat(statSync(program,{throwIfNoEntry:false})?.isFile(),'Choose an installed CLI executable.')
      const args=record.args
      requireThat(Array.isArray(args) && args.length<=40,'Use a JSON list of command arguments.')
      requireThat(['json','text'].includes(record.format),'Choose a response format.')
      Object.assign(next,{program,format:record.format,args:args.map(a=>string(a,1024,true))})
    }
  }
  if(prev) list[list.indexOf(prev)]=next
  else list.push(next)
  lib.version++
  return next.id
}

export function route(library,role,input) {
  const type=entry(library,'types',input.typeId)
  requireThat(type.role===role,'Agent type does not match this role.')
  const connection=entry(library,'connections',input.connectionId)
  const pool=input.pool || []
  requireThat(Array.isArray(pool) && pool.length<=32 && (!pool.length || ['worker','reviewer'].includes(role)),
    'Automatic selection is available for implementers and independent reviewers only.')
  for(const id of pool) entry(library,'connections',id)
  const overrides={}
  for(const key of ['environment','permissions','context','budget']) {
    const id=input.overrides?.[key]
    if(!id)continue
    requireThat(entry(library,'types',id).role===role,'Policy must match the role.')
    overrides[key]=id
  }
  return {typeId:type.id,connectionId:connection.id,pool:[...new Set(pool)],overrides}
}

export function freeze(config,lib,overrides={}) {
  const frozen=structuredClone(config)
  delete frozen.profiles
  for(const role of roles) {
    const {typeId,connectionId,pool,overrides:parts}=route(lib,role,overrides[role] || config[role])
    const type=entry(lib,'types',typeId)
    const connection=entry(lib,'connections',connectionId)
    const choices=pool.length ? {
      types:lib.types.filter(t=>t.role===role).map(t=>({...t,policy:resolvePolicy(config,lib,t,parts)})), connections:pool.map(id=>entry(lib,'connections',id))
    } : null
    frozen[role]=structuredClone({...connection,type,choices,policy:resolvePolicy(config,lib,type,parts)})
  }
  return frozen
}

export function routingPrompt(config,context) {
  const allowed={}
  for(const role of roles) {
    const options=config[role].choices
    if(!options)continue
    allowed[role]={
      types:options.types.map(({id,name,instructions,policy})=>({id,name,instructions:instructions.slice(0,600),environment:policy.environment,access:policy.access,budget:policy.budget})),
      connections:options.connections.map(({id,name,tool,model,effort,notes})=>({id,name,tool,model,effort,notes}))
    }
  }
  if(!Object.keys(allowed).length) return null
  return `Select a type and connection for each requested role for this slice. Match specialty and complexity. Use lower cost where appropriate. Use only the supplied IDs. No tools or code changes. Return one JSON object with "reason" and one property for each supplied role, e.g. {"reason":"...","worker":{"typeId":"...","connectionId":"..."}}.\nAllowed: ${JSON.stringify(allowed)}\nSlice: ${context}`
}

export function assign(config,data) {
  const reason=string(data.reason,2000)
  const picks={}
  for(const role of roles) {
    const options=config[role].choices
    if(!options)continue
    const type=options.types.find(t=>t.id===data[role]?.typeId)
    const provider=options.connections.find(c=>c.id===data[role]?.connectionId)
    requireThat(type && provider,'The orchestrator chose an unapproved type or connection. Review the routing log.')
    picks[role]={...provider,type,policy:type.policy,automatic:true}
  }
  return {picks,reason}
}
