import {createServer} from 'node:http'
import {randomUUID} from 'node:crypto'
import {once} from 'node:events'
import {stagedFiles} from './staging.js'
import {requireThat} from './process.js'
import {isolated} from './isolation.js'
import path from 'node:path'

export const hasShell=policy=>policy.environment!=='docker' && policy.codexShell==='sandbox' && policy.budget.calls>0

// Expose permitted operations as actual CLI tools. A bad argument becomes
// a recoverable tool result inside the same conversation.
export function harnessTools({config,role,phase,policy}) {
  const tools=[]
  if(!policy.budget.calls || phase==='route')return tools
  const text={type:'string'}, write=phase==='work'
  function add(name,description,properties={},required=Object.keys(properties)) {
    tools.push({name,description,inputSchema:{type:'object',properties,required,additionalProperties:false}})
  }
  if(config[role].tool==='codex') {
    if(hasShell(policy))add('command','Run a PowerShell command in a separate offline Windows sandbox scoped to the project snapshot. Each command starts fresh.',{command:text})
    add('list','List scoped files by relative prefix.',{prefix:text},[])
    add('read','Read a file, starting at line 1 by default.',{path:text,line:{type:'integer',minimum:1}},['path'])
    add('search','Find a literal in scoped files.',{text,prefix:text},['text'])
    if(write) {
      add('replace','Replace one unique target in a scoped file.',{path:text,find:text,text})
      add('create','Create a new scoped text file.',{path:text,text})
    }
  }
  if(write)add('remove','Delete a scoped file from this proposal.',{path:text})
  const options={web:policy.urls}
  if(policy.environment==='docker')Object.assign(options,{test:policy.tests,install:policy.installs,mcp:policy.servers.map(s=>s.tool)})
  for(const [key,list] of Object.entries(options)) {
    if(policy.access[key]==='deny' || !list.length)continue
    const properties={index:{type:'integer',minimum:0,maximum:list.length-1}}
    if(key==='mcp')properties.arguments={type:'object'}
    add(key,'Run the approved '+key+' by zero-based index. '+JSON.stringify(list),properties,['index'])
  }
  return tools
}

export async function openTools(ctx,tools,operate,count) {
  if(!tools.length)return
  const token='/'+randomUUID()
  const controller=new AbortController()
  const signal=AbortSignal.any([ctx.signal,controller.signal])
  // File approvals cover the resulting proposal during import. Command
  // approvals always precede execution, including when a session is cancelled.
  const scoped={...ctx,signal,dir:ctx.gateway,permission:(key,detail)=>key==='edit'?undefined:ctx.permission(key,detail,signal)}
  let sequence=Promise.resolve()
  async function call(params) {
    try {
      signal.throwIfAborted()
      const name=params?.name, args=params?.arguments??{}
      const tool=tools.find(t=>t.name===name)
      requireThat(tool,'Unknown or disabled tool.')
      const schema=tool.inputSchema
      requireThat(args && typeof args==='object' && !Array.isArray(args) && Object.keys(args).every(k=>Object.hasOwn(schema.properties,k)) &&
        schema.required.every(k=>Object.hasOwn(args,k)),'Check the tool arguments.')
      const op={...args,op:name}
      count(name,op.path||op.prefix||'')
      scoped.files=stagedFiles(ctx.gateway,ctx.policy)
      if(name==='command') {
        requireThat(hasShell(ctx.policy) && typeof op.command==='string' && op.command.length<=16000 && op.command.trim() && !op.command.includes('\0'),'Use a short PowerShell command.')
        const shell=path.join(process.env.SystemRoot,'System32','WindowsPowerShell','v1.0','powershell.exe')
        const output=await isolated(ctx.gateway,shell,['-NoProfile','-NonInteractive','-Command',op.command],
          {signal,seconds:90,max:20000,clip:true},{write:ctx.phase==='work'})
        return {content:[{type:'text',text:output||'Exit code 0'}]}
      }
      const result=await operate(scoped,op)
      return {content:[{type:'text',text:String(result)}]}
    } catch(error) {
      return {isError:true,content:[{type:'text',text:error.message.slice(0,3000)}]}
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
        sequence=sequence.then(()=>call(params))
        return respond(await sequence)
      }
      send(200,{jsonrpc,id,error:{code:-32601,message:'Unknown method'}})
    }catch {send(400)}
  })
  server.listen(0,'127.0.0.1')
  await once(server,'listening')
  return {url:'http://127.0.0.1:'+server.address().port+token,async close(){
    controller.abort()
    server.close()
    server.closeAllConnections()
    await sequence
  }}
}
