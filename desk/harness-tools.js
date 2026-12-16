import {createServer} from 'node:http'
import {randomUUID} from 'node:crypto'
import {once} from 'node:events'
import {stagedFiles} from './staging.js'
import {localSandbox,localShell,requireThat,windows} from './process.js'
import {isolated,launcherFailure} from './isolation.js'
import {harnesses} from './harnesses.js'
import {recordOperation} from './continuity.js'
import {batchOperations,batchTool,canAnalyze,captureLimit,checkCommand,checkDataSource,checkFocus,
  commandReply,dataTool,focusField,shellInput} from './focused-tools.js'
import path from 'node:path'

// Full tools give a harness its own shell, edit and search tools inside the session
// sandbox. HATT's separate command tool is then not offered. Custom CLIs ignore both.
export const fullTools=policy=>policy.environment!=='docker' && policy.tools==='full' && policy.budget.calls>0
export const hasShell=policy=>policy.environment!=='docker' && policy.codexShell==='sandbox' && policy.tools!=='full' && policy.budget.calls>0
// The tools mode a session of this harness runs with: none without tool calls or while
// agents are selected. A Full request that this computer refuses fails the session instead.
export const toolsMode=(tool,policy,phase)=>!harnesses[tool] || !policy?null:
  !policy.budget?.calls || phase==='route'?'none':fullTools(policy)?'full':'strict'
// Only an adapter that opted in, on a backend verified as the boundary, runs Full.
// A saved Full setting elsewhere fails with the reason rather than running Strict.
const fullReady=(tool,backend,env)=>!!harnesses[tool]?.full && !!backend?.fullTools?.(env)
const fullMissing=backend=>backend?.fullUnavailable || 'Full tools mode needs the local sandbox.'
export function fullSession(tool,policy,backend=localSandbox,env=process.env) {
  if(!harnesses[tool] || !fullTools(policy))return false
  requireThat(harnesses[tool].full,harnesses[tool].name+' does not support Full tools mode. Choose Strict tools mode.')
  requireThat(fullReady(tool,backend,env),fullMissing(backend))
  return true
}
// For the owner's controls: whether this computer's sandbox runs Full, and the
// same reason a session would fail with when it does not.
export function fullToolsStatus(backend=localSandbox,env=process.env) {
  const available=!!backend?.fullTools?.(env)
  return {available,reason:available?null:fullMissing(backend)}
}
// What the controls show about sessions on this computer, from the adapters and the backend.
export const toolsView=(backend=localSandbox,env=process.env)=>({...fullToolsStatus(backend,env),network:backend?.network??null,
  harnesses:Object.values(harnesses).map(({id,name,full})=>({id,name,full:!!full}))})
// The shell a native session gets: the harness's own, HATT's command tool or none.
export const sessionShell=(tool,policy,backend=localSandbox,env=process.env)=>!harnesses[tool]?false:
  fullTools(policy)?fullReady(tool,backend,env) && 'native':!!harnesses[tool].shell && hasShell(policy)

// An aborted call, a denied permission and a launcher error are not diagnostic
// output from the requested tool. Keep those on the ordinary error path.
function failureReply(ctx,name,capture,fallback,focus) {
  if(!capture?.exitCode || ctx.signal.aborted)return fallback
  const {exitCode,stdout,stderr,truncated}=capture
  if(ctx.policy.environment==='docker' ? [125,126,127].includes(exitCode) : launcherFailure(stderr+stdout))return fallback
  const text='Exit code '+exitCode+'\n'+stderr+(stderr && stdout && !stderr.endsWith('\n')?'\n':'')+stdout
  const reply=ctx.results.present(text,{remaining:ctx.remaining(),failed:true,truncated,source:name,focus})
  return reply===text?fallback:reply
}

// Expose permitted operations as actual CLI tools. A bad argument becomes
// a recoverable tool result inside the same conversation.
export function harnessTools({config,role,phase,policy,results,journal}) {
  const tools=[]
  if(!policy.budget.calls || phase==='route')return tools
  const text={type:'string'}, write=phase==='work'
  function add(name,description,properties={},required=Object.keys(properties)) {
    if(results?.focused && ['list','read','search','command','test','install','web','mcp'].includes(name))
      properties.focus=focusField
    tools.push({name,description,inputSchema:{type:'object',properties,required,additionalProperties:false}})
  }
  const harness=harnesses[config[role].tool]
  // A live shell can swap folders for links at any time. HATT then only reads the
  // workspace, through checked descriptors, and leaves edits to the native tools.
  const full=fullSession(config[role].tool,policy)
  if(harness?.shell && hasShell(policy))add('command','Run a '+localShell+' command in a separate offline sandbox scoped to the project snapshot. Each command starts fresh.',{command:shellInput})
  if(harness?.fileTools || results?.focused) {
    add('list','List scoped files by relative prefix.',{prefix:text},[])
    add('read','Read a file, starting at line 1 by default.',{path:text,line:{type:'integer',minimum:1}},['path'])
    add('search','Find a literal in scoped files.',{text,prefix:text},['text'])
    if(write && harness?.fileTools && !full) {
      add('replace','Replace one unique target in a scoped file.',{path:text,find:text,text})
      add('create','Create a new scoped text file.',{path:text,text})
    }
  }
  if(write && !full)add('remove','Delete a scoped file from this proposal.',{path:text})
  const options={web:policy.urls}
  if(policy.environment==='docker')Object.assign(options,{test:policy.tests,install:policy.installs,mcp:policy.servers.map(s=>s.tool)})
  for(const [key,list] of Object.entries(options)) {
    if(policy.access[key]==='deny' || !list.length)continue
    const properties={index:{type:'integer',minimum:0,maximum:list.length-1}}
    if(key==='mcp')properties.arguments={type:'object'}
    add(key,'Run the approved '+key+' by zero-based index. '+JSON.stringify(list),properties,['index'])
  }
  if(results?.focused && tools.some(t=>t.name==='command' || t.name==='test'))tools.push(batchTool(policy))
  if(canAnalyze({policy,results}))tools.push(dataTool)
  if(results && (results.indexed || tools.some(t=>['list','search','command','web','test','install'].includes(t.name))))
    tools.push(...results.tools)
  if(journal)tools.push(...journal.tools)
  return tools
}

export async function openTools(ctx,tools,operate,count) {
  if(!tools.length)return
  const token='/'+randomUUID()
  const controller=new AbortController()
  const signal=AbortSignal.any([ctx.signal,controller.signal])
  // File approvals cover the resulting proposal during import. Command
  // approvals always precede execution, including when a session is cancelled.
  let sequence=Promise.resolve(), queued=0
  const base={...ctx,signal,dir:ctx.gateway,
    permission:(key,detail)=>key==='edit'?undefined:ctx.permission(key,detail,signal)}
  const batchSchema=tools.find(t=>t.name==='run_batch')?.inputSchema
  const listed=()=>stagedFiles(ctx.gateway,ctx.policy,{clone:ctx.dir,keep:ctx.staged,signal})
  function queuedCalls(params) {
    if(params?.name!=='run_batch' || !batchSchema)return 1
    const [key]=batchSchema.required
    const list=params.arguments?.[key]
    return Array.isArray(list)?Math.min(batchSchema.properties[key].maxItems,list.length):1
  }
  async function batch(args) {
    const operations=batchOperations(ctx.policy,args,ctx.remaining())
    const items=[]
    for(const op of operations) {
      signal.throwIfAborted()
      const reply=await call(op,operations.length-items.length-1)
      items.push({failed:!!reply.isError,result:reply.content[0].text})
      if(reply.isError)break
    }
    const text=JSON.stringify({items,skipped:operations.length-items.length})
    return {isError:items.at(-1).failed,content:[{type:'text',text}]}
  }
  async function call(params,reserved=0) {
    const name=params?.name
    const scoped={...base,remaining:()=>ctx.remaining()-queued-reserved}
    let capture,attempt
    try {
      signal.throwIfAborted()
      const args=params?.arguments??{}
      const tool=tools.find(t=>t.name===name)
      requireThat(tool,'Unknown or disabled tool.')
      if(ctx.journal?.tools.includes(tool)) {
        count(name,'')
        return {content:[{type:'text',text:ctx.journal.request(name,args)}]}
      }
      if(ctx.results?.tools.includes(tool)) {
        count(name,name==='index_file' && typeof args.path==='string'?args.path.slice(0,1024):'')
        attempt={op:name,path:args.path}
        if(name==='index_file')scoped.files=await listed()
        const text=ctx.results.request(name,args,scoped)
        recordOperation(ctx.journal,attempt)
        return {content:[{type:'text',text}]}
      }
      const schema=tool.inputSchema
      requireThat(args && typeof args==='object' && !Array.isArray(args) && Object.keys(args).every(k=>Object.hasOwn(schema.properties,k)) &&
        schema.required.every(k=>Object.hasOwn(args,k)),'Check the tool arguments.')
      if(ctx.results?.focused)checkFocus(args.focus)
      if(name==='process_data')checkDataSource(args)
      if(name==='run_batch')return await batch(args)
      const op={...args,op:name}
      count(name,op.path||op.prefix||'')
      attempt=op
      scoped.files=await listed()
      if((ctx.results && ['command','test','install','process_data','mcp'].includes(name)) ||
        (ctx.journal && name==='mcp'))capture={}
      if(name==='command') {
        requireThat(hasShell(ctx.policy),'Command access disabled.')
        checkCommand(op.command)
        const [shell,...flags]=windows?
          [path.join(process.env.SystemRoot,'System32','WindowsPowerShell','v1.0','powershell.exe'),'-NoProfile','-NonInteractive','-Command']:
          ['/bin/bash','--noprofile','--norc','-c']
        // Each call gets the project's toolchain profiles. Linked dependencies
        // leave the workspace again before HATT lists or imports its files.
        const output=await isolated(ctx.gateway,shell,[...flags,op.command],
          {signal,seconds:90,max:captureLimit(scoped,20000),clip:true,capture},
          {write:ctx.phase==='work',toolchain:{files:[...scoped.files],project:ctx.project,policy:ctx.policy}})
        const reply=commandReply(scoped,output||'Exit code 0',name,op.focus,capture?.truncated,20000)
        return {content:[{type:'text',text:reply}]}
      }
      const result=await operate(scoped,op,capture)
      recordOperation(ctx.journal,op,capture?.remoteFailed)
      return {content:[{type:'text',text:String(result)}],...(capture?.remoteFailed?{isError:true}:{})}
    } catch(error) {
      if(attempt)recordOperation(ctx.journal,attempt,true)
      let text=failureReply(scoped,name,capture,String(error?.message??error).slice(0,3000),params?.arguments?.focus)
      for(const note of [error?.toolchain,...(error?.notes||[])])if(note && !text.includes(note))text+='\n'+note
      return {isError:true,content:[{type:'text',text}]}
    }
  }
  // Ephemeral stateless MCP endpoint. Only the selected CLI receives the
  // capability URL. Never accept a browser origin or a non-loopback Host.
  const server=createServer(async(req,res)=>{
    const send=(status,value)=>{res.writeHead(status,{'Content-Type':'application/json'});res.end(JSON.stringify(value))}
    if(req.headers.origin || req.headers.host!==server.address()?.address+':'+server.address()?.port || req.url!==token)return send(404)
    if(req.method!=='POST')return send(405)
    try {
      let body=''
      req.setEncoding('utf8')
      for await(const chunk of req) {
        body+=chunk
        if(body.length>256000)return send(413)
      }
      const {method,params,id,jsonrpc}=JSON.parse(body)
      if(jsonrpc!=='2.0')return send(400)
      if(id==null)return send(202)
      const respond=result=>send(200,{jsonrpc,id,result})
      if(method==='initialize')return respond({protocolVersion:params?.protocolVersion||'2025-03-26',capabilities:{tools:{}},serverInfo:{name:'hatt',version:'1.0.0'}})
      if(method==='ping')return respond({})
      if(method==='tools/list')return respond({tools})
      if(method==='tools/call') {
        // Already queued requests may consume the last available lookup.
        const cost=queuedCalls(params)
        queued+=cost
        sequence=sequence.then(async()=>{
          queued-=cost
          const reply=await call(params)
          if(!reply.isError && !signal.aborted) {
            const reminder=ctx.afterCompact?.(params.name)
            if(reminder)reply.content.push({type:'text',text:reminder})
          }
          return reply
        })
        return respond(await sequence)
      }
      send(200,{jsonrpc,id,error:{code:-32601,message:'Unknown method'}})
    }catch {send(400)}
  })
  // The session may reach only this address (see backends.js), so other local
  // services on the usual loopback address stay out of its reach.
  for(let attempt=1;;attempt++) {
    server.listen(0,localSandbox?.endpointHost() || '127.0.0.1')
    try {
      await once(server,'listening')
      break
    } catch(error) {
      if(attempt===3)throw error
    }
  }
  return {url:'http://'+server.address().address+':'+server.address().port+token,async close(){
    controller.abort()
    server.close()
    server.closeAllConnections()
    await sequence
  }}
}
