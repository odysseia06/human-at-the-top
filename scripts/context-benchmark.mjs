// Replay the same evidence requests through the local worker and its real MCP
// bridge. The client below replaces the CLI, including its choice of lookups.
import assert from 'node:assert/strict'
import {mkdtempDisposableSync,realpathSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join,resolve} from 'node:path'
import {setTimeout as delay} from 'node:timers/promises'
import {pathToFileURL} from 'node:url'

const runtime=process.env.HATT_TEST_PACKAGE
  ? pathToFileURL(resolve(process.env.HATT_TEST_PACKAGE,'runtime','desk')+'/')
  : new URL('../desk/',import.meta.url)
const {Desk}=await import(new URL('desk.js',runtime))
const {git,commit}=await import(new URL('process.js',runtime))
const {estimate}=await import(new URL('meter.js',runtime))
const {defaultsFor}=await import(new URL('policy.js',runtime))
const {context,access}=defaultsFor('reader')
const samples=process.argv.includes('--samples')
const modes=[
  {name:'Inline',resultMode:'inline',continuity:'off',analyze:'deny'},
  {name:'Focused',resultMode:'focused',continuity:'off',analyze:'deny'},
  {name:'Default',resultMode:context.resultMode,continuity:context.continuity,analyze:access.analyze}
]

function report(entries) {
  return Array.from({length:240},(_,i)=>entries[i+1] ??
    'build step '+(i+1)+' completed with ordinary diagnostic output').join('\n')
}
const fixtures={
  'settings.txt':'cache_ttl=60\nregion=west',
  'build.txt':report({105:'renderer failure code=R405'}),
  'deploy.txt':report({48:'canary canary canary dry run, ignored',183:'production tag=v72'}),
  'before.txt':report({76:'locale fallback=tr-TR'}),
  'after.txt':report({171:'locale fallback=en-GB'}),
  'schema.txt':report({89:'old schema revision=12',111:'active schema revision=37'}),
  'short.txt':'release=7.3.1'
}
// Match only what the tool actually returned. A missing or ambiguous excerpt
// requires a second request. Never select a line by its expected position.
async function find(call,path,pattern,query) {
  const reply=await call('read',{path})
  if(!reply.startsWith('{"kind":"excerpt"'))return reply.match(pattern)?.[1]
  const {focus,id}=JSON.parse(reply)
  const match=focus?.snippet.match(pattern)
  if(match)return match[1]
  const {hits}=JSON.parse(await call('search_results',{query}))
  return hits.find(h=>h.id===id && pattern.test(h.snippet))?.snippet.match(pattern)[1]
}
const tasks=[
  ['Small config','Read cache_ttl','60',call=>find(call,'settings.txt',/cache_ttl=(\d+)/,'cache_ttl')],
  ['Short version','Read release','7.3.1',call=>find(call,'short.txt',/release=([\d.]+)/,'release')],
  ['Failed build','Find the renderer failure','R405',call=>find(call,'build.txt',/failure code=(\w+)/,'failure')],
  ['Competing matches','Check the production tag after canary','v72',call=>find(call,'deploy.txt',/production tag=(\w+)/,'production tag')],
  ['Two snapshots','Compare locale fallback values','tr-TR en-GB',async call=>{
    const read=file=>find(call,file,/fallback=([a-z-]+)/i,'locale fallback')
    return await read('before.txt')+' '+await read('after.txt')
  }],
  ['Different words','Identify the current database generation','37',call=>find(call,'schema.txt',/active schema revision=(\d+)/,'active schema')],
  ['Recall or re-read','Remember the renderer failure for a later step','R405',async (call,names)=>{
    const read=()=>find(call,'build.txt',/failure code=(\w+)/,'failure')
    const value=await read()
    if(names.has('save_note'))await call('save_note',{kind:'discovery',text:'Renderer failure code='+value})
    // Compare explicit recall and re-reading within a single invocation.
    if(!names.has('recall_notes'))return read()
    const {notes}=JSON.parse(await call('recall_notes',{query:'renderer'}))
    return notes.find(n=>n.source==='agent')?.text.match(/code=(\w+)/)?.[1]
  }]
]

const totals={path:'timings.txt',code:"console.log(text.split('\\n').reduce((sum,row)=>sum+Number(row.split('=')[1]),0))"}
if(process.argv.includes('--scripts')) {
  fixtures[totals.path]=Array.from({length:180},(_,i)=>'elapsed_ms='+(10000000+i)).join('\n')
  tasks.push(['Aggregate','Total the elapsed milliseconds','1800016110',async (call,names)=>{
    if(names.has('process_data'))return (await call('process_data',totals)).trim()
    const read=await call('read',{path:totals.path})
    let lines=read.split('\n')
    if(read.startsWith('{"kind":"excerpt"')) {
      const {id}=JSON.parse(read)
      lines=[]
      for(let line=1;line;) {
        const page=JSON.parse(await call('inspect_result',{id,line}))
        lines.push(...page.lines)
        line=page.next
      }
    }
    return String(lines.reduce((sum,row)=>sum+Number(row.split('=')[1]),0))
  }])
}

async function replay(desk,project,mode,[title,task,expected,answer]) {
  const policy=structuredClone(desk.view(project).policies.reader)
  Object.assign(policy.context,{resultMode:mode.resultMode,continuity:mode.continuity})
  policy.access.analyze=mode.analyze
  await desk.handle({action:'policy',project,version:desk.state.library.version,typeId:'reader',policy})
  const inputs=[]
  let calls=0,bytes=0,actual
  desk.harnessProcess=async (dir,tool,args,{input})=>{
    const url=args.find(arg=>arg.startsWith('mcp_servers.hatt=')).split('"')[1]
    async function rpc(method,params) {
      const res=await fetch(url,{method:'POST',headers:{'content-type':'application/json'},
        body:JSON.stringify({jsonrpc:'2.0',id:1,method,params})})
      assert.equal(res.status,200)
      return (await res.json()).result
    }
    const {tools}=await rpc('tools/list')
    inputs.push(input,JSON.stringify(tools))
    const names=new Set(tools.map(t=>t.name))
    assert.equal(names.has('process_data'),mode.analyze==='ask')
    actual=await answer(async(name,args)=>{
      const result=await rpc('tools/call',{name,arguments:args})
      assert.ok(!result.isError,result.content[0].text)
      const text=result.content[0].text
      bytes+=Buffer.byteLength(text)
      calls++
      inputs.push(JSON.stringify({name,arguments:args}),text)
      return text
    },names)
    return [{type:'item.completed',item:{type:'agent_message',text:actual||'Missing'}},
      {type:'turn.completed'}].map(row=>JSON.stringify(row)).join('\n')
  }
  const start=performance.now()
  await desk.handle({action:'dispatch',project,typeId:'reader',connectionId:'read',title,task})
  while(desk.jobs.size && performance.now()-start<30000) {
    for(const {info} of desk.pending.values()) {
      const allowed=title==='Aggregate' && info.key==='analyze' &&
        info.detail==='File '+totals.path+'\n\nJavaScript\n'+totals.code
      await desk.handle({action:'permission',project,ticket:info.id,allow:allowed})
      assert.ok(allowed,'Unexpected approval request')
    }
    await delay(1)
  }
  const ms=performance.now()-start
  assert.equal(desk.jobs.size,0,'Worker timed out')
  const [run]=await desk.handle({action:'spawns',project})
  assert.equal(run.status,'completed',run.error)
  assert.equal(run.operations,calls)
  return {mode:mode.name,title,correct:actual===expected,calls,bytes,estimated:inputs.reduce((n,s)=>n+estimate(s),0),
    ms:Math.round(ms),...(samples?{inputs}:{})}
}

const temp=mkdtempDisposableSync(join(tmpdir(),'hatt-context-'))
const root=realpathSync.native(temp.path)
process.env.HATT_HOME=join(root,'state')
const desk=new Desk(process.env.HATT_HOME)
try {
  const repo=join(root,'fixture')
  await git(root,['init','-q','-b','main',repo])
  await git(repo,['config','--local','user.name','HATT fixture'])
  await git(repo,['config','--local','user.email','fixture@example.invalid'])
  await git(repo,['config','--local','core.autocrlf','false'])
  for(const [path,text] of Object.entries(fixtures))writeFileSync(join(repo,path),text)
  await commit(repo,'Add reports')
  const project=await desk.handle({action:'connect',path:repo})
  const rows=[]
  // Rotate execution order so each profile runs first once per task.
  for(let round=0;round<modes.length;round++)for(const task of tasks) {
    for(let i=0;i<modes.length;i++)rows.push(await replay(desk,project,modes[(round+i)%modes.length],task))
  }
  if(samples)console.log(JSON.stringify(rows))
  else {
    const sum=(rows,key)=>rows.reduce((n,row)=>n+row[key],0)
    console.table(rows.slice(0,tasks.length*modes.length))
    console.table(modes.map(({name})=>{
      const group=rows.filter(r=>r.mode===name)
      const times=group.map(r=>r.ms).sort((a,b)=>a-b)
      const medianMs=(times[Math.floor((times.length-1)/2)]+times[Math.floor(times.length/2)])/2
      return {name,runs:group.length,correct:sum(group,'correct'),calls:sum(group,'calls'),replyBytes:sum(group,'bytes'),
        estimatedTokens:sum(group,'estimated'),medianMs}
    }))
  }
  if(rows.some(row=>!row.correct))process.exitCode=1
} finally {
  desk.db.close()
  temp.remove()
}
