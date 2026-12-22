import {localShell,requireThat} from './process.js'
import {textFile} from './sandbox.js'
import {runDataScript} from './data-script.js'

export const focusField={type:'string',minLength:1,maxLength:160,
  description:'Optional words to prioritize in this reply instead of the task.'}

export function checkFocus(value) {
  if(value!==undefined)requireThat(typeof value==='string' && value.length<=320 &&
    Array.from(value).length<=160 && value.trim() && !/[\0\r\n]/.test(value),
    'Use a single line of focus words up to 160 characters.')
}

export function canAnalyze({policy,results}) {
  return results?.focused && ['ask','allow'].includes(policy.access.analyze)
}

// A larger capture is useful only while a follow-up lookup is possible.
// Keep the usual inline bound if indexing fails or a concurrent call uses
// the last available lookup.
export function captureLimit(ctx,usual) {
  return ctx.results?.focused && ctx.remaining()>0?256*1024:usual
}

export function commandReply(ctx,text,source,focus,truncated,usual) {
  if(!ctx.results)return text
  const reply=ctx.results.present(text,{remaining:ctx.remaining(),truncated,source,focus})
  if(ctx.results.focused && reply===text && Buffer.byteLength(text)>usual) {
    // Leave a partial final code point in the decoder, outside the reply.
    const decoder=new TextDecoder('utf-8',{ignoreBOM:true})
    return decoder.decode(Buffer.from(text).subarray(0,usual),{stream:true})+'\n[output truncated]'
  }
  return reply
}

export const dataTool={
  name:'process_data',
  description:'Run offline JavaScript on one input. Supply a listed file path OR a saved result id. Read the input string as text and print only the answer with console.log. No project files are mounted. One call.',
  inputSchema:{type:'object',additionalProperties:false,required:['code'],properties:{
    path:{type:'string',minLength:1,maxLength:1024},id:{type:'string',minLength:1,maxLength:36},
    code:{type:'string',minLength:1,maxLength:6000},focus:focusField
  }}
}

export function checkDataSource(op) {
  requireThat(Object.hasOwn(op,'path')!==Object.hasOwn(op,'id'),'Supply one file path or one result ID.')
}

export async function processData(ctx,op,capture) {
  requireThat(canAnalyze(ctx),'Data scripts are disabled.')
  const {code,path,id,focus}=op
  const fields=dataTool.inputSchema.properties
  checkDataSource(op)
  requireThat(Object.keys(op).every(k=>k==='op' || Object.hasOwn(fields,k)),'Check the tool arguments.')
  requireThat(typeof code==='string' && code.trim() && !code.includes('\0') && code.length<=6000,
    'Use a JavaScript body up to 6,000 characters.')
  let input
  if(path!==undefined) {
    requireThat(typeof path==='string' && ctx.files.has(path),'Choose a listed file.')
    input={source:path,text:textFile(ctx.dir,path,ctx.policy)}
  } else {
    requireThat(typeof id==='string' && id.length===36,'Use the saved result ID.')
    input=ctx.results.snapshot(id)
  }
  const label=path!==undefined?'File '+path:'Saved '+input.source+' · '+id
  await ctx.permission('analyze',label+'\n\nJavaScript\n'+code)
  ctx.signal.throwIfAborted()
  const output=await runDataScript(ctx,code,input.text,capture)
  const warning=(input.failed?'Input came from a failed operation.\n':'')+
    (input.truncated?'Input was truncated.\n':'')
  return ctx.results.present(warning+(output || 'Exit code 0'),{remaining:ctx.remaining(),focus,source:'process_data',
    failed:!!input.failed,truncated:!!input.truncated || capture?.truncated})
}

// Only plain text from a successful or failed MCP response is eligible.
// Keep the original envelope for structured results, metadata and media.
export function mcpReply(ctx,op,server,result,capture) {
  const serialized=JSON.stringify(result)
  const original=serialized.slice(0,16000)
  if((ctx.results?.focused || ctx.journal) && capture)capture.remoteFailed=result.isError===true
  if(!ctx.results?.focused || !Array.isArray(result.content) ||
    !Object.keys(result).every(key=>key==='content' || key==='isError') ||
    (result.isError!==undefined && typeof result.isError!=='boolean') ||
    !result.content.every(part=>part?.type==='text' && typeof part.text==='string' &&
      Object.keys(part).every(key=>key==='type' || key==='text')))return original
  const text=result.content.map(part=>part.text).join('\n')
  const failed=result.isError===true
  const reply=ctx.results.present(text,{remaining:ctx.remaining(),source:'mcp '+server.tool,failed,focus:op.focus})
  if(reply!==text)return reply
  return serialized.length>original.length?original+'\n[truncated]':original
}

const BATCH_LIMIT=4
export const shellInput={type:'string',minLength:1,maxLength:16000}
export function checkCommand(command) {
  requireThat(typeof command==='string' && command.trim() && command.length<=shellInput.maxLength && !command.includes('\0'),
    'Use a short '+localShell+' command.')
}

export function batchTool(policy) {
  const docker=policy.environment==='docker'
  const key=docker?'tests':'commands'
  const items=docker?{type:'integer',minimum:0,maximum:policy.tests.length-1}:shellInput
  return {name:'run_batch',
    description:'Run 2–4 '+(docker?'approved Docker test indices':'offline '+localShell+' commands')+
      ' in order, each in its own sandbox. Costs one call per command. Stops on the first error. Leave a spare call to receive focused excerpts.',
    inputSchema:{type:'object',additionalProperties:false,required:[key],properties:{
      [key]:{type:'array',minItems:2,maxItems:BATCH_LIMIT,items},focus:focusField
    }}}
}

export function batchOperations(policy,args,remaining) {
  const docker=policy.environment==='docker'
  const list=docker?args.tests:args.commands
  requireThat(Array.isArray(list) && list.length>=2 && list.length<=BATCH_LIMIT,'Supply 2 to 4 operations.')
  requireThat(list.length<=remaining,'Not enough calls for this batch. No commands ran.')
  return list.map(value=>{
    if(docker) {
      requireThat(Number.isSafeInteger(value) && value>=0 && value<policy.tests.length,'Choose an approved test index.')
      return {name:'test',arguments:{index:value,focus:args.focus}}
    }
    checkCommand(value)
    return {name:'command',arguments:{command:value,focus:args.focus}}
  })
}
