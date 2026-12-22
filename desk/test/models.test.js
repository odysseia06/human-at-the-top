import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdirSync,mkdtempSync,writeFileSync,rmSync,realpathSync} from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {ModelCatalog,normalizeModels,claudeModels} from '../models.js'
import {codexAccount} from '../codex-account.js'
import {codexHome} from '../isolation.js'
import {Desk} from '../desk.js'
import {invocation,defaults} from '../agents.js'
import {freeze} from '../roster.js'
import {matchModel,modelChoices,effortChoices} from '../../web/models.js'

function temp(t) {
  const dir=realpathSync.native(mkdtempSync(path.join(os.tmpdir(),'hatt-list-')))
  t.after(()=>rmSync(dir,{recursive:true,force:true,maxRetries:4}))
  return dir
}
const astra={model:'gpt-6.3-astra',displayName:'GPT-6.3-Astra',isDefault:true,defaultReasoningEffort:'low',
  supportedReasoningEfforts:['low','xhigh','persistent'].map(reasoningEffort=>({reasoningEffort}))}
const sol={model:'gpt-6.2-sol',displayName:'GPT-6.2-Sol',upgrade:astra.model}
const fable={value:'fable',resolvedModel:'claude-fable-5-2',description:'Fable 5.2 · Example',displayName:'Fable',
  supportsEffort:true,supportedEffortLevels:['low','medium','high','max']}

test('Codex account queries initialize once and follow model cursors without a thread or prompt',async t=>{
  const home=temp(t)
  const execute=async(dir,file,args,{environment,input,onLine})=>{
    assert.notEqual(dir,codexHome(home))
    assert.equal(environment.CODEX_HOME,dir)
    assert.equal(file,'codex')
    assert.ok(args.includes('app-server'))
    assert.equal(JSON.parse(input).method,'initialize')
    const queue=[]
    let ended=false
    const send=response=>onLine(JSON.stringify(response),{write:s=>queue.push(JSON.parse(s)),end:()=>ended=true})
    send({id:1,result:{}})
    assert.equal(queue.shift().method,'initialized')
    send({method:'account/updated'})
    const first=queue.shift()
    assert.equal(first.method,'model/list')
    assert.equal(first.params.includeHidden,false)
    send({id:first.id,result:{data:[astra],nextCursor:'next'}})
    const second=queue.shift()
    assert.equal(second.params.cursor,'next')
    send({id:second.id,result:{data:[sol],nextCursor:null}})
    assert.ok(ended)
    assert.deepEqual(queue,[])
  }
  assert.deepEqual(await codexAccount(home,'model/list',execute),[astra,sol])
  await assert.rejects(codexAccount(home,'thread/start',execute),/Unknown account/)
  await assert.rejects(codexAccount(home,'model/list',async(dir,file,args,opts)=>{
    const stdin={write:()=>{}}
    for(const id of [1,2,3])opts.onLine(JSON.stringify({id,result:{data:[astra],nextCursor:'same'}}),stdin)
  }),/cursor/)
  await assert.rejects(codexAccount(home,'account/rateLimits/read',async()=>assert.fail('Codex started')),/Sign in again/)
  writeFileSync(path.join(codexHome(home),'auth.json'),'{}')
  const quota=await codexAccount(home,'account/rateLimits/read',async(dir,file,args,opts)=>{
    const stdin={write:s=>assert.ok(['initialized','account/rateLimits/read'].includes(JSON.parse(s).method)),end:()=>{}}
    opts.onLine('{"id":1,"result":{}}',stdin)
    opts.onLine('{"id":2,"result":{"rateLimits":{}}}',stdin)
  })
  assert.deepEqual(quota,{rateLimits:{}})
})

test('Claude discovery uses one isolated control message, keeps resolved names and omits private fields',async t=>{
  const rows=await claudeModels(temp(t),async(dir,file,args,options,sandbox)=>{
    assert.equal(sandbox.kind,'claude')
    assert.equal(file,'claude')
    assert.ok(args.includes('--restricted') && args.includes('--no-session-persistence'))
    assert.equal(args[args.indexOf('--tools')+1],'')
    const request=JSON.parse(options.input)
    assert.equal(request.type,'control_request')
    assert.equal(request.request.subtype,'initialize')
    let ended=false
    const stdin={end:()=>ended=true}
    options.onLine('{"type":"control_response","response":{"request_id":"other"}}',stdin)
    assert.equal(ended,false)
    const models=[{value:'default',resolvedModel:fable.resolvedModel},{...fable,secret:'private'},fable,{value:'--flag'}]
    options.onLine(JSON.stringify({type:'control_response',response:{request_id:request.request_id,response:{models,account:'private'}}}),stdin)
    assert.ok(ended)
  })
  const data=normalizeModels('claude',rows)
  assert.equal(data.models.length,1)
  assert.equal(matchModel(data,'').name,'Fable 5.2')
  assert.doesNotMatch(JSON.stringify(data),/private/)
  const choices=modelChoices(data)
  assert.match(choices.fable,/follow latest/i)
  assert.match(choices[fable.resolvedModel],/pinned/)
  assert.equal(matchModel(data,'fable'),matchModel(data,fable.resolvedModel))
  const unavailable=modelChoices(data,'old-id')
  assert.match(unavailable['old-id'],/saved ID/)
  assert.ok(unavailable[':manual'])
  assert.deepEqual(Object.keys(effortChoices({efforts:[]})),['default'])
})

test('models and effort presets are dynamic, hidden and unsafe values never enter the picker',()=>{
  const data=normalizeModels('codex',[astra,{...sol,hidden:true},astra,{model:'--fake'},{model:'ok',supportedReasoningEfforts:[{reasoningEffort:'bad"config'}]}])
  assert.equal(data.models.length,2)
  assert.equal(matchModel(data,'').name,'GPT-6.3 Astra')
  assert.deepEqual(Object.keys(effortChoices(data.models[0])),['default','low','xhigh','persistent'])
  assert.deepEqual(data.models[1].efforts,[])
  assert.throws(()=>normalizeModels('codex',[]))
})

test('refresh coalesces requests, keeps a failed list separate and drops previews on sign-in',async t=>{
  const home=temp(t)
  let calls=0,fail=false
  const catalog=new ModelCatalog(home,async(tool,dir,signedIn)=>{
    calls++
    if(tool==='claude')return [fable]
    if(fail)throw Error('secret diagnostic')
    return signedIn?[sol]:[astra]
  })
  const [a,b]=await Promise.all([catalog.read('codex'),catalog.read('codex',true)])
  assert.equal(a,b)
  assert.ok(a.preview)
  await catalog.read('codex')
  assert.equal(calls,1)
  fail=true
  const failed=await catalog.read('codex',true)
  assert.deepEqual(failed.models,a.models)
  assert.ok(failed.error)
  assert.doesNotMatch(failed.error,/secret/)
  assert.equal((await catalog.read('claude')).models[0].alias,'fable')
  mkdirSync(codexHome(home))
  writeFileSync(path.join(codexHome(home),'auth.json'),'fixture')
  assert.deepEqual((await catalog.read('codex')).models,[])
  fail=false
  const fresh=await catalog.read('codex',true)
  assert.equal(fresh.preview,false)
  assert.deepEqual(fresh.added,[])
  assert.equal(fresh.models[0].upgrade,astra.model)
  assert.equal(fresh.error,undefined)
  catalog.query=async()=>[astra,sol]
  const updated=await catalog.read('codex',true)
  assert.deepEqual(updated.added,[astra.model])
  assert.match(modelChoices(updated)[astra.model],/New/)
  assert.doesNotMatch(modelChoices(updated)[sol.model],/New/)
  assert.throws(()=>catalog.read('custom'),/supported harness/)
})

test('saving a discovered connection changes future assignments only and uses the selected ID and effort',async t=>{
  let desk
  t.after(()=>desk.db.close())
  desk=new Desk(temp(t))
  let current=[sol,astra]
  desk.models.query=async tool=>tool==='claude'?[fable]:current
  const config=defaults(),lib=desk.state.library
  const before=freeze(config,lib)
  const save=record=>desk.handle({action:'library',project:'p',key:'connections',version:lib.version,record})
  desk.state.projects.push({id:'p',config})
  await desk.handle({action:'models',tool:'codex'})
  const record={...lib.connections[0],model:astra.model,effort:'persistent'}
  await assert.rejects(save({...record,effort:'medium'}),/supported effort/)
  await assert.rejects(save({...record,model:'--model'}),/without spaces or flags/)
  await save(record)
  const approved=freeze(config,lib)
  assert.equal(before.planner.model,'')
  const args=invocation(approved.planner,false)
  assert.equal(args[args.indexOf('--model')+1],astra.model)
  assert.ok(args.includes('model_reasoning_effort="persistent"'))
  current=[sol]
  await desk.handle({action:'models',tool:'codex',force:true})
  assert.equal(lib.connections[0].model,astra.model)
  await save({...record,model:sol.model,effort:'default'})
  assert.equal(approved.planner.model,astra.model)
  assert.equal(freeze(config,lib).planner.model,sol.model)
  assert.ok(!invocation(lib.connections[0],false).join(' ').includes('model_reasoning_effort'))
  await desk.handle({action:'models',tool:'claude'})
  for(const model of [fable.resolvedModel,'fable']) {
    const id=await save({name:model,model,tool:'claude',effort:'max'})
    const c=lib.connections.find(r=>r.id===id)
    const flags=invocation(c,true)
    assert.equal(flags[flags.indexOf('--model')+1],model)
    assert.equal(flags[flags.indexOf('--effort')+1],'max')
  }
  assert.ok(!invocation({tool:'claude',model:'',effort:'default'},true).includes('--effort'))
})
