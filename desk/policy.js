import {requireThat, string} from './process.js'

export const baseImage='node:24.17.0-bookworm-slim'
export function defaultsFor(role) {
  const lead=role==='planner', write=role==='worker'
  return {
    environment:write?'clone':'native',codexShell:'off',tools:'strict', image:baseImage,cpus:2,memory:1024,
    access:{read:'allow',edit:write?'allow':'deny',test:role==='reader'?'deny':'allow',
      install:write?'ask':'deny',web:lead||write?'ask':'deny',spawn:lead?'allow':'deny',mcp:'deny',analyze:analyzePermission()},
    paths:[], exclude:[], tests:[], installs:[], urls:[], servers:[],
    context:{design:8000,code:24000,explore:40000,reserve:16000,window:128000,warn:75,compact:90,
      vision:lead?'full':'summary',architecture:lead?'full':'summary',related:lead?'open':'linked',
      discussion:lead?'recent':'decisions',resultMode:resultMode(),continuity:continuity(role),files:[]},
    budget:{minutes:12,calls:24,input:0,output:0,tokens:0,usd:0,parallel:3,repairs:2,featureTokens:0,featureUsd:0}
  }
}
export function defaultsByType(config,library) {
  return Object.fromEntries(library.types.map(t=>{
    const policy=config.profiles?.[t.id] || defaultsFor(t.role)
    const {context}=policy
    return [t.id, {...policy,tools:policy.tools??'strict',access:{...policy.access,analyze:analyzePermission(policy.access.analyze)},
      context:{...context,resultMode:resultMode(context.resultMode),continuity:continuity(t.role,context.continuity)}}]
  }))
}
function limit(n,min,max,label,integer=true) {
  requireThat(Number.isFinite(n) && n>=min && n<=max && (!integer || Number.isInteger(n)),
    `Choose ${label} between ${min} and ${max}${integer?' (whole numbers)':''}.`)
  return n
}
function pick(v,options,label) {
  requireThat(options.includes(v),'Invalid '+label+'.')
  return v
}
function resultMode(mode='focused') {
  return pick(mode,['inline','searchable','indexed','focused'],'tool reply mode')
}
function continuity(role,mode='session') {
  return pick(mode,role==='worker'?['off','session','request']:['off','session'],'session continuity for this role')
}
function analyzePermission(value='ask') {
  return pick(value,['deny','ask','allow'],'analyze permission for this role')
}
function list(values,fn,max=30) {
  requireThat(Array.isArray(values) && values.length<=max,'Supply a list with up to '+max+' entries.')
  return values.map(fn)
}
function argv(a) {
  const args=list(a,v=>string(v,512),40)
  requireThat(args.length && /^[a-zA-Z0-9_./+-]+$/.test(args[0]) && !args[0].startsWith('-'),'Provide the executable and its exact arguments.')
  return args
}
function relative(input) {
  const value=string(input,256).replace(/\/$/,'')
  requireThat(safeName(value),'Use a relative file or folder path, e.g. src or tests/unit.')
  return value
}
export function safeName(value) {
  return typeof value==='string' && value.length<=1024 && value.split('/').every(part=>
    !!part && !/[. ]$|[\\*:?"<>|~\u0000-\u001f]/.test(part) &&
    !/^(?:\.git|\.env(?:\..*)?|\.ssh|\.aws|\.npmrc|\.netrc|\.pypirc|credentials\.json|id_rsa|.*\.(?:key|pem|pfx)|(?:con|nul|aux|prn|com\d|lpt\d)(?:\..*)?)$/i.test(part))
}
export function permitted(policy,name) {
  if(!safeName(name))return false
  const matches=path=>name===path || name.startsWith(path+'/')
  const excluded=path=>name.toLowerCase()===path.toLowerCase() || name.toLowerCase().startsWith(path.toLowerCase()+'/')
  return (!policy.paths.length || policy.paths.some(matches)) && !policy.exclude.some(excluded)
}
export function policyFor(role,raw) {
  const policy=defaultsFor(role)
  policy.environment=pick(raw.environment,role==='worker'?['clone','docker']:['native','clone','docker'],'execution environment')
  policy.codexShell=pick(raw.codexShell??'off',['off','sandbox'],'Codex shell access')
  policy.tools=pick(raw.tools??'strict',['strict','full'],'tools mode')
  policy.image=string(raw.image,240)
  requireThat(/^[a-z0-9][a-z0-9_.:/@-]*$/.test(policy.image),'Enter a local Docker image name, tag or digest.')
  policy.cpus=limit(raw.cpus,0.25,16,'CPUs',false)
  policy.memory=limit(raw.memory,128,32768,'memory in MiB')
  for(const k of Object.keys(policy.access)) {
    const locked=(['edit','install'].includes(k) && role!=='worker') || (k==='spawn' && role!=='planner')
    policy.access[k]=k==='analyze'?analyzePermission(raw.access[k]):
      pick(raw.access[k],locked?['deny']:['deny','ask','allow'],k+' permission for this role')
  }
  for(const key of ['paths','exclude']) policy[key]=list(raw[key],relative)
  for(const key of ['tests','installs']) policy[key]=list(raw[key],argv)
  policy.urls=list(raw.urls,value=>{
    const url=new URL(string(value,1024))
    requireThat(url.protocol==='https:' && !url.port && !url.username && !url.password && !url.hash && !url.search,
      'Use a fixed HTTPS page without credentials, query or fragment.')
    return url.href
  })
  policy.servers=list(raw.servers,s=>{
    const tool=string(s.tool,120)
    requireThat(/^[\w.-]+$/.test(tool),'Use an exact MCP tool name.')
    return {tool,command:argv(s.command)}
  })
  const c=policy.context, b=policy.budget
  for(const k of ['vision','architecture']) c[k]=pick(raw.context[k],['none','summary','full'],k)
  c.related=pick(raw.context.related,['none','linked','open'],'related work')
  c.discussion=pick(raw.context.discussion,['none','decisions','recent'],'discussion')
  c.resultMode=resultMode(raw.context.resultMode)
  c.continuity=continuity(role,raw.context.continuity)
  c.files=list(raw.context.files,relative)
  for(const k of ['design','code','explore','reserve','window']) c[k]=limit(raw.context[k],k==='window'?1024:0,2000000,k+' tokens')
  requireThat(c.reserve>=128 && c.reserve<c.window,'Reserve at least 128 tokens and leave room for input.')
  c.warn=limit(raw.context.warn,1,99,'warning percentage')
  c.compact=limit(raw.context.compact,c.warn,100,'compaction percentage')
  for(const k of ['tokens','featureTokens','output','input']) b[k]=limit(raw.budget[k],0,1e9,k)
  for(const k of ['usd','featureUsd']) b[k]=limit(raw.budget[k],0,1e5,k,false)
  b.calls=limit(raw.budget.calls,0,200,'tool calls')
  b.minutes=limit(raw.budget.minutes,1,120,'minutes')
  b.parallel=limit(raw.budget.parallel,1,16,'concurrent agents')
  b.repairs=limit(raw.budget.repairs,0,2,'repairs')
  return policy
}

export function resolvePolicy(config,lib,type,overrides={}) {
  const of=id=>{
    const ref=lib.types.find(t=>t.id===id && t.role===type.role)
    requireThat(ref,'Select a policy for this role.')
    const policy=config.profiles?.[id] || defaultsFor(ref.role)
    return {...policy,context:{...policy.context,continuity:continuity(ref.role,policy.context.continuity)}}
  }
  const base=of(overrides.permissions || type.id)
  // Full tools travel with the environment. Profiles saved before the choice existed stay strict.
  const {environment,image,cpus,memory,codexShell='off',tools='strict'}=of(overrides.environment || type.id)
  const {context}=of(overrides.context || type.id)
  return structuredClone({...base,environment,image,cpus,memory,codexShell,tools,
    access:{...base.access,analyze:analyzePermission(base.access.analyze)},
    context:{...context,resultMode:resultMode(context.resultMode)},budget:of(overrides.budget || type.id).budget})
}
