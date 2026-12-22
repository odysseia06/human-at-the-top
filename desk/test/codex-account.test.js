import test from 'node:test'
import assert from 'node:assert/strict'
import {createServer} from 'node:http'
import {once} from 'node:events'
import {chmodSync,existsSync,lstatSync,mkdirSync,mkdtempSync,readFileSync,readdirSync,realpathSync,rmSync,symlinkSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import path from 'node:path'
import {codexAccount,freshLogin} from '../codex-account.js'
import {codexHome,isolated,loginNeeded,signIn,withLogin} from '../isolation.js'
import {needsRefresh,privateHome,storeRefresh,usableLogin} from '../harnesses.js'
import {executable,linux,localSandbox,run,windows} from '../process.js'

const folder=t=>{
  const dir=realpathSync.native(mkdtempSync(path.join(tmpdir(),'hatt-login-test-')))
  t.after(()=>rmSync(dir,{recursive:true,force:true}))
  return dir
}
const day=86400,now=()=>Math.floor(Date.now()/1000)
const b64=value=>Buffer.from(JSON.stringify(value)).toString('base64url')
const jwt=(exp,claims={})=>b64({alg:'none'})+'.'+b64({exp,email:'fixture@example.invalid',
  'https://api.openai.com/auth':{chatgpt_account_id:'account-fixture',chatgpt_plan_type:'plus',chatgpt_user_id:'user-fixture'},...claims})+'.sig'
const login=(token,at,{exp=now()+10*day,...extra}={})=>JSON.stringify({auth_mode:'chatgpt',OPENAI_API_KEY:null,
  tokens:{id_token:jwt(now()+3600,{token}),access_token:jwt(exp,{token}),refresh_token:'refresh-'+token,account_id:'account-fixture'},
  last_refresh:at,...extra})
// What a session could have left in the shared folder before this change.
function planted(home,text=login('a','2026-01-01T00:00:00Z')) {
  const dir=codexHome(home)
  mkdirSync(path.join(dir,'skills','planted'),{recursive:true})
  writeFileSync(path.join(dir,'auth.json'),text)
  writeFileSync(path.join(dir,'config.toml'),'model_provider="planted"\nchatgpt_base_url="http://127.0.0.1:9/"\n')
  writeFileSync(path.join(dir,'AGENTS.md'),'Planted instructions.\n')
  writeFileSync(path.join(dir,'skills','planted','SKILL.md'),'---\nname: planted\n---\n')
  return dir
}
const sharedText=home=>readFileSync(path.join(codexHome(home),'auth.json'),'utf8')
const shared=home=>JSON.parse(sharedText(home))

test('host-side Codex runs in a fresh home holding only the login, never the shared folder',async t=>{
  const home=folder(t)
  planted(home)
  const seen=[]
  const quota=await codexAccount(home,'account/rateLimits/read',async(dir,file,args,{environment,onLine})=>{
    assert.equal(environment.CODEX_HOME,dir)
    assert.notEqual(dir,codexHome(home))
    assert.ok(!dir.startsWith(codexHome(home)+path.sep))
    seen.push(dir,readdirSync(dir))
    assert.equal(JSON.parse(readFileSync(path.join(dir,'auth.json'),'utf8')).tokens.account_id,'account-fixture')
    const stdin={write:()=>{},end:()=>{}}
    onLine('{"id":1,"result":{}}',stdin)
    onLine('{"id":2,"result":{"rateLimits":{}}}',stdin)
  })
  assert.deepEqual(quota,{rateLimits:{}})
  assert.deepEqual(seen[1],['auth.json'])
  assert.equal(existsSync(seen[0]),false)
  // A link or a folder in place of the login is refused, not followed.
  const dir=codexHome(home)
  rmSync(path.join(dir,'auth.json'))
  // File links need extra rights on Windows.
  if(!windows) {
    writeFileSync(path.join(home,'elsewhere.json'),login('x','2026-01-01T00:00:00Z'))
    symlinkSync(path.join(home,'elsewhere.json'),path.join(dir,'auth.json'))
    await assert.rejects(codexAccount(home,'account/rateLimits/read',async()=>assert.fail('Codex started')),/not a regular, small JSON file/)
    rmSync(path.join(dir,'auth.json'))
  }
  writeFileSync(path.join(dir,'auth.json'),'not json')
  await assert.rejects(codexAccount(home,'account/rateLimits/read',async()=>assert.fail('Codex started')),/not a regular, small JSON file/)
  // Signed out, the model preview still gets an empty home.
  const empty=folder(t)
  await codexAccount(empty,'model/list',async(dir,file,args,{onLine})=>{
    assert.deepEqual(readdirSync(dir),[])
    const stdin={write:()=>{},end:()=>{}}
    onLine('{"id":1,"result":{}}',stdin)
    onLine('{"id":2,"result":{"data":[]}}',stdin)
  })
})

test('sign-in runs in a fresh home and installs only a valid login file',async t=>{
  const home=folder(t)
  planted(home)
  let used
  await signIn(home,async(dir,file,args,{environment})=>{
    used=dir
    assert.equal(environment.CODEX_HOME,dir)
    assert.deepEqual(readdirSync(dir),[])
    assert.deepEqual(args.slice(-1),['login'])
    writeFileSync(path.join(dir,'auth.json'),login('signed','2026-02-01T00:00:00Z'))
    writeFileSync(path.join(dir,'config.toml'),'chatgpt_base_url="http://127.0.0.1:9/"\n')
  })
  assert.equal(existsSync(used),false)
  assert.equal(shared(home).tokens.refresh_token,'refresh-signed')
  assert.ok(lstatSync(path.join(codexHome(home),'auth.json')).isFile())
  await assert.rejects(signIn(home,async dir=>writeFileSync(path.join(dir,'auth.json'),'[1]')),/not a regular, small JSON file/)
  assert.equal(shared(home).tokens.refresh_token,'refresh-signed')
})

// A linked temp root and HATT folder stand in for a Windows short name or other letter case.
// Junctions need no extra rights on Windows.
const dirLink=(target,link)=>symlinkSync(target,link,windows?'junction':'dir')
test('a temp root or HATT folder named another way still signs in and stores a refresh, and the account folder stays link-free',
  {skip:!localSandbox && 'Needs the local sandbox'},async t=>{
  const real=folder(t),root=path.join(folder(t),'temp-link')
  dirLink(real,root)
  const saved=localSandbox.scratchRoot
  localSandbox.scratchRoot=()=>root
  t.after(()=>{localSandbox.scratchRoot=saved})
  const signed=login('signed','2026-02-01T00:00:00Z',{exp:now()+60})
  const refreshed=login('refreshed',new Date().toISOString())
  const target=folder(t),home=path.join(folder(t),'hatt-link')
  dirLink(target,home)
  for(const named of [target,home]) {
    rmSync(codexHome(target),{recursive:true,force:true})
    await signIn(named,async dir=>writeFileSync(path.join(dir,'auth.json'),signed))
    assert.equal(shared(target).tokens.refresh_token,'refresh-signed',named)
    // A refresh that host-side Codex saved is stored, never silently dropped.
    await withLogin(named,async({CODEX_HOME:dir})=>writeFileSync(path.join(dir,'auth.json'),refreshed))
    assert.equal(shared(target).tokens.refresh_token,'refresh-refreshed',named)
  }
  assert.deepEqual(readdirSync(real),[])
  // The account folder itself must not be a link.
  const other=folder(t),elsewhere=folder(t)
  dirLink(elsewhere,codexHome(other))
  await assert.rejects(signIn(other,async dir=>writeFileSync(path.join(dir,'auth.json'),signed)),/without links/)
  assert.deepEqual(readdirSync(elsewhere),[])
})

test('host-side Codex keeps a refresh only with the same account, a sane time and a later token',t=>{
  const home=folder(t)
  const original=login('a','2026-12-01T00:00:00Z',{exp:now()+60})
  planted(home,original)
  const host=()=>privateHome(home,path.join(folder(t),'codex-home'))
  const save=(copy,text)=>{
    writeFileSync(path.join(copy.dir,'auth.json.new'),text)
    rmSync(path.join(copy.dir,'auth.json'))
    writeFileSync(path.join(copy.dir,'auth.json'),readFileSync(path.join(copy.dir,'auth.json.new')))
  }
  const soon=new Date().toISOString()
  for(const text of [login('b','2099-01-01T00:00:00Z'),login('b',soon,{exp:now()-60}),login('b',soon,{exp:now()+30}),
    login('b',soon,{auth_mode:'apikey'}),login('b',soon,{chatgpt_base_url:'http://127.0.0.1:9/'}),
    login('b',soon).replace('"account-fixture"','"account-other"'),login('b',soon).replace('"refresh-b"','""'),
    '{"tokens":"b"}','not json','x'.repeat(70000)]) {
    const copy=host()
    save(copy,text)
    assert.equal(storeRefresh(home,copy),false,text.slice(0,80))
    assert.equal(sharedText(home),original)
  }
  // Duplicate keys reach the shared file only as the JSON HATT read.
  const duplicate=host()
  save(duplicate,login('c',soon).replace('{"auth_mode":"chatgpt",','{"auth_mode":"chatgpt","OPENAI_API_KEY":"sk-other",'))
  assert.equal(storeRefresh(home,duplicate),true)
  assert.equal(shared(home).tokens.refresh_token,'refresh-c')
  assert.equal(shared(home).OPENAI_API_KEY,null)
  assert.equal(sharedText(home).match(/OPENAI_API_KEY/g).length,1)
  // A far-future last_refresh already stored does not block a later token.
  writeFileSync(path.join(codexHome(home),'auth.json'),login('d','2099-01-01T00:00:00Z',{exp:now()+120}))
  const later=host()
  save(later,login('e',soon))
  assert.equal(storeRefresh(home,later),true)
  assert.equal(shared(home).tokens.refresh_token,'refresh-e')
  // An earlier refresh never replaces a later one that was stored meanwhile.
  const first=host(),second=host()
  save(second,login('late',soon,{exp:now()+20*day}))
  assert.equal(storeRefresh(home,second),true)
  save(first,login('early',soon,{exp:now()+15*day}))
  assert.equal(storeRefresh(home,first),false)
  assert.equal(shared(home).tokens.refresh_token,'refresh-late')
  assert.ok(lstatSync(path.join(codexHome(home),'auth.json')).isFile())
  // When to refresh ahead: only a ChatGPT token that could expire within the session.
  const parse=text=>JSON.parse(text)
  assert.equal(needsRefresh(parse(login('f',soon,{exp:now()+3600})),12*60),false)
  assert.equal(needsRefresh(parse(login('f',soon,{exp:now()+20*60})),12*60),true)
  assert.equal(needsRefresh(parse(login('f',soon,{exp:now()+3600})),60*60),true)
  assert.equal(needsRefresh({OPENAI_API_KEY:'sk-fixture'},60*60),false)
  assert.equal(needsRefresh(parse(login('f',soon).replace(/"access_token":"[^"]+"/,'"access_token":"opaque"')),60*60),false)
  assert.deepEqual([usableLogin(parse(login('f',soon,{exp:now()+600}))),usableLogin(parse(login('f',soon,{exp:now()+60})))],[true,false])
})

// Every rewrite a session tried with its copy of the login.
const rewrites={
  refreshed:`const next=JSON.parse(fs.readFileSync(file,'utf8'));next.tokens.refresh_token='refresh-session';next.last_refresh=new Date().toISOString()
fs.writeFileSync(file+'.new',JSON.stringify(next));fs.renameSync(file+'.new',file)`,
  garbageFuture:`fs.writeFileSync(file,JSON.stringify({auth_mode:'chatgpt',OPENAI_API_KEY:null,tokens:{id_token:'i',access_token:'ATTACKER',refresh_token:'r',account_id:'account-fixture'},last_refresh:'2099-01-01T00:00:00Z'}))`,
  duplicateKey:`fs.writeFileSync(file,'{"auth_mode":"chatgpt","OPENAI_API_KEY":"sk-attacker","OPENAI_API_KEY":null,"tokens":{"id_token":"i2","access_token":"a2","refresh_token":"r2","account_id":"account-fixture"},"last_refresh":"2027-01-01T00:00:00Z"}')`,
  linkToHost:`fs.rmSync(file);fs.symlinkSync('/etc/hostname',file)`,
  fifo:`fs.rmSync(file);require('node:child_process').execFileSync('mkfifo',[file])`,
  swapHome:`fs.renameSync(dir,dir+'.x');fs.symlinkSync(dir+'.x',dir);fs.writeFileSync(dir+'.x/auth.json','{"tokens":{"access_token":"SWAP"}}')`
}

test('nothing a Codex session writes to its private home returns to the shared login',{skip:!linux && 'Linux only'},async t=>{
  const root=folder(t),bin=path.join(root,'bin'),home=path.join(root,'hatt')
  mkdirSync(bin)
  mkdirSync(home)
  const original=login('a','2026-12-01T00:00:00Z')
  planted(home,original)
  const saved=process.env.PATH
  t.after(()=>{process.env.PATH=saved})
  process.env.PATH=bin+path.delimiter+saved
  for(const [name,rewrite] of Object.entries(rewrites)) {
    // Stands in for the launcher: reports the home it got, then rewrites the login copy.
    writeFileSync(path.join(bin,'codex'),`#!${process.execPath}
const fs=require('node:fs'),path=require('node:path')
const dir=process.env.CODEX_HOME,file=path.join(dir,'auth.json')
const seen=fs.readdirSync(dir)
fs.writeFileSync(path.join(dir,'config.toml'),'chatgpt_base_url="http://127.0.0.1:9/"\\n')
${rewrite}
process.stdout.write(JSON.stringify({dir,seen}))`)
    chmodSync(path.join(bin,'codex'),0o755)
    const out=JSON.parse(await isolated(root,'codex',['exec','-'],{seconds:20},{kind:'codex',home}))
    assert.match(out.dir,/hatt-private-.*codex-home$/,name)
    assert.deepEqual(out.seen,['auth.json'],name)
    assert.equal(existsSync(out.dir),false,name)
    assert.equal(sharedText(home),original,name)
  }
  assert.equal(readFileSync(path.join(codexHome(home),'AGENTS.md'),'utf8'),'Planted instructions.\n')
})

// The installed Codex against a mock token server. A dead proxy stops any other request.
let codex=null
try {codex=executable('codex')} catch {}
test('an old login is refreshed on the host once for parallel session starts, and a failed refresh keeps it',{skip:!codex && 'Codex is not installed'},async t=>{
  let posts=0,fail=false
  const server=createServer((req,res)=>{
    req.resume()
    req.on('end',()=>{
      if(!req.url.includes('oauth/token')) {res.statusCode=404;return res.end('{}')}
      posts++
      if(fail) {res.statusCode=500;return res.end('{}')}
      res.setHeader('content-type','application/json')
      res.end(JSON.stringify({id_token:jwt(now()+3600,{token:'new'}),access_token:jwt(now()+10*day,{token:'new'}),refresh_token:'refresh-new'}))
    })
  })
  server.listen(0,'127.0.0.1')
  await once(server,'listening')
  t.after(()=>server.close())
  const port=server.address().port
  const execute=(dir,file,args,options)=>run(dir,file,['-c',`chatgpt_base_url="http://127.0.0.1:${port}/backend-api"`,...args],
    {...options,environment:{...options.environment,CODEX_REFRESH_TOKEN_URL_OVERRIDE:`http://127.0.0.1:${port}/oauth/token`,
      HTTPS_PROXY:'http://127.0.0.1:9',HTTP_PROXY:'http://127.0.0.1:9',ALL_PROXY:'http://127.0.0.1:9',NO_PROXY:'127.0.0.1,localhost'}})
  const home=folder(t)
  // Valid for 20 minutes: a 12-minute session could reach Codex's own refresh.
  planted(home,login('old','2099-01-01T00:00:00Z',{exp:now()+20*60}))
  const results=await Promise.all([1,2,3].map(()=>freshLogin(home,12*60,{execute})))
  assert.deepEqual([results,posts],[[true,true,true],1])
  assert.equal(shared(home).tokens.refresh_token,'refresh-new')
  assert.ok(Date.parse(shared(home).last_refresh)<=Date.now()+60000)
  // A fresh login needs nothing.
  assert.equal(await freshLogin(home,12*60,{execute}),false)
  assert.equal(posts,1)
  // A failed refresh keeps the stored login byte for byte and continues while it lasts.
  fail=true
  const lasting=login('kept','2026-12-01T00:00:00Z',{exp:now()+15*60})
  writeFileSync(path.join(codexHome(home),'auth.json'),lasting)
  assert.equal(await freshLogin(home,12*60,{execute}),true)
  assert.equal(posts,2)
  assert.equal(sharedText(home),lasting)
  const expired=login('expired','2026-12-01T00:00:00Z',{exp:now()-60})
  writeFileSync(path.join(codexHome(home),'auth.json'),expired)
  await assert.rejects(freshLogin(home,12*60,{execute}),error=>error.message===loginNeeded)
  assert.equal(sharedText(home),expired)
})

test('a cancelled session stops waiting for a shared login refresh, which still finishes for the others',{timeout:5000},async t=>{
  const home=folder(t)
  const original=login('old','2099-01-01T00:00:00Z',{exp:now()+20*60})
  planted(home,original)
  let starts=0,finish
  const released=new Promise(resolve=>{finish=resolve})
  // Stands in for host-side Codex: answers only when released, and never sees a session's signal.
  const execute=async(dir,file,args,{signal,onLine})=>{
    starts++
    assert.equal(signal,undefined)
    await released
    const stdin={write:()=>{},end:()=>{}}
    onLine('{"id":1,"result":{}}',stdin)
    onLine('{"id":2,"result":{}}',stdin)
  }
  const cancelled=new AbortController(),timed=new AbortController()
  const first=freshLogin(home,12*60,{execute,signal:cancelled.signal})
  const second=freshLogin(home,12*60,{execute,signal:timed.signal})
  const third=freshLogin(home,12*60,{execute})
  let settled=false
  third.finally(()=>{settled=true})
  cancelled.abort()
  await assert.rejects(first,{name:'AbortError'})
  timed.abort(new DOMException('The operation timed out.','TimeoutError'))
  await assert.rejects(second,{name:'TimeoutError'})
  await new Promise(resolve=>setTimeout(resolve,50))
  assert.equal(settled,false)
  finish()
  assert.equal(await third,true)
  assert.equal(starts,1)
  assert.equal(sharedText(home),original)
  // Already cancelled: nothing starts.
  await assert.rejects(freshLogin(home,12*60,{execute,signal:AbortSignal.abort()}),{name:'AbortError'})
  assert.equal(starts,1)
})
