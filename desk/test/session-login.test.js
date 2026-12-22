import test from 'node:test'
import assert from 'node:assert/strict'
import {createServer} from 'node:http'
import {once} from 'node:events'
import {lstatSync,mkdirSync,mkdtempSync,readFileSync,readdirSync,realpathSync,rmSync,symlinkSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import path from 'node:path'
import {backends} from '../backends.js'
import {claudeExpired,claudeLinked,claudeSessionLogin,claudeSignedOut,codexExpired,codexHome,harnesses,loginNeeded,noRefresh,sessionHome,sessionLogin} from '../harnesses.js'
import {decode,invoke,invocation} from '../agents.js'
import {isolated,launchPlan} from '../isolation.js'
import {executable,linux,run,windows} from '../process.js'

// A session never holds a refresh token. Fake logins only: never a real sign-in.
const folder=t=>{
  const dir=realpathSync.native(mkdtempSync(path.join(tmpdir(),'hatt-session-login-')))
  t.after(()=>rmSync(dir,{recursive:true,force:true,maxRetries:3}))
  return dir
}
const now=()=>Math.floor(Date.now()/1000)
const b64=value=>Buffer.from(JSON.stringify(value)).toString('base64url')
const jwt=(exp,claims={})=>b64({alg:'none'})+'.'+b64({exp,email:'fixture@example.invalid',
  'https://api.openai.com/auth':{chatgpt_account_id:'account-fixture',chatgpt_plan_type:'plus',chatgpt_user_id:'user-fixture'},...claims})+'.sig'
const codexLogin=(refresh,exp=now()+10*86400)=>({auth_mode:'chatgpt',OPENAI_API_KEY:null,
  tokens:{id_token:jwt(now()+3600),access_token:jwt(exp,{token:'access'}),refresh_token:refresh,account_id:'account-fixture'},
  last_refresh:new Date().toISOString()})
const claudeLogin=(refresh,expiresAt=Date.now()+8*3600000,extra={})=>({claudeAiOauth:{accessToken:'sk-ant-oat01-access-fixture',
  refreshToken:refresh,expiresAt,scopes:['user:inference'],subscriptionType:'max',rateLimitTier:'default',...extra},
  mcpOAuth:{server:{accessToken:'mcp-access-fixture',refreshToken:refresh+'-mcp'}}})
function signedIn(home,login) {
  mkdirSync(codexHome(home),{recursive:true})
  writeFileSync(path.join(codexHome(home),'auth.json'),typeof login==='string'?login:JSON.stringify(login))
}

test('a Codex session copy replaces only the refresh token, keeps an API key, and refuses an unknown format',t=>{
  const login=codexLogin('refresh-fixture')
  const copy=sessionLogin(login)
  assert.deepEqual(copy,{...login,tokens:{...login.tokens,refresh_token:noRefresh}})
  assert.equal(login.tokens.refresh_token,'refresh-fixture')
  // An API key has nothing shorter-lived to offer.
  const key={auth_mode:'apikey',OPENAI_API_KEY:'sk-fixture'}
  assert.deepEqual(sessionLogin(key),key)
  // A ChatGPT login signs in with its tokens, so a key stored beside them stays out.
  assert.deepEqual(sessionLogin({...login,OPENAI_API_KEY:'sk-beside'}),copy)
  // Signing in again writes the same format, so the message never suggests it.
  for(const unknown of [{...login,agent_identity:{secret:'x'}},{...login,tokens:{...login.tokens,extra:'x'}},
    {...login,tokens:{...login.tokens,refresh_token:null}},{...login,tokens:'refresh-fixture'},{...login,tokens:['refresh-fixture']},
    {...login,tokens:{...login.tokens,access_token:7}},{...login,auth_mode:'apikey'},{auth_mode:'apikey',OPENAI_API_KEY:''}])
    assert.throws(()=>sessionLogin(unknown),error=>/does not support the format of its Codex login.*Update HATT\.$/.test(error.message) &&
      !/Sign in again under/.test(error.message),JSON.stringify(unknown).slice(0,80))
  for(const signedOut of [{},{auth_mode:'apikey',OPENAI_API_KEY:null}])assert.throws(()=>sessionLogin(signedOut),error=>error.message===loginNeeded)
  // The shared login stays as it was. The session's home holds the copy alone.
  const home=folder(t),dir=path.join(folder(t),'codex-home')
  signedIn(home,login)
  const before=readFileSync(path.join(codexHome(home),'auth.json'))
  assert.equal(sessionHome(home,dir),dir)
  assert.deepEqual(readdirSync(dir),['auth.json'])
  const text=readFileSync(path.join(dir,'auth.json'),'utf8')
  assert.doesNotMatch(text,/refresh-fixture/)
  assert.equal(JSON.parse(text).tokens.access_token,login.tokens.access_token)
  assert.deepEqual(readFileSync(path.join(codexHome(home),'auth.json')),before)
  if(!windows)assert.equal((lstatSync(path.join(dir,'auth.json')).mode&0o777),0o600)
})

test('a Claude session copy holds only the access token and what describes it, and an expired or unknown sign-in stops',t=>{
  const at=Date.parse('2026-12-01T00:00:00Z')
  const login=claudeLogin('sk-ant-ort01-refresh-fixture',at+3600000,{future:'x'})
  assert.deepEqual(claudeSessionLogin(JSON.stringify(login),at),{claudeAiOauth:{accessToken:'sk-ant-oat01-access-fixture',
    expiresAt:at+3600000,scopes:['user:inference'],subscriptionType:'max',rateLimitTier:'default'}})
  // Without an expiry, the token is passed as it is.
  const {expiresAt:_,...open}=login.claudeAiOauth
  assert.deepEqual(claudeSessionLogin(JSON.stringify({claudeAiOauth:open}),at).claudeAiOauth.accessToken,'sk-ant-oat01-access-fixture')
  for(const expiresAt of [at-1,at+60000,at+5*60000])
    assert.throws(()=>claudeSessionLogin(JSON.stringify(claudeLogin('r',expiresAt)),at),error=>error.message===claudeExpired)
  for(const signedOut of ['{}','{"mcpOAuth":{}}','{"claudeAiOauth":null}'])
    assert.throws(()=>claudeSessionLogin(signedOut,at),error=>error.message===claudeSignedOut,signedOut)
  for(const unknown of ['not json','[]','null','{"claudeAiOauth":[]}','{"claudeAiOauth":{"accessToken":""}}',
    '{"claudeAiOauth":{"accessToken":7}}','{"claudeAiOauth":{"accessToken":"a","expiresAt":"soon"}}'])
    assert.throws(()=>claudeSessionLogin(unknown,at),/does not recognize the Claude Code sign-in file/,unknown)
  // Read from a custom CLAUDE_CONFIG_DIR, copied into the session's scratch, original untouched.
  const config=folder(t),scratch=folder(t)
  writeFileSync(path.join(config,'.credentials.json'),JSON.stringify(claudeLogin('sk-ant-ort01-refresh-fixture')))
  const before=lstatSync(path.join(config,'.credentials.json'),{bigint:true})
  const prepared=harnesses.claude.prepare({scratch,env:{CLAUDE_CONFIG_DIR:config}})
  assert.deepEqual(prepared,{config:path.join(scratch,'claude-config')})
  assert.deepEqual(readdirSync(prepared.config),['.credentials.json'])
  assert.doesNotMatch(readFileSync(path.join(prepared.config,'.credentials.json'),'utf8'),/refresh|mcp/)
  const after=lstatSync(path.join(config,'.credentials.json'),{bigint:true})
  assert.deepEqual([after.mtimeNs,after.size],[before.mtimeNs,before.size])
  // Expired: stop before launch with the reason. A link is never followed.
  writeFileSync(path.join(config,'.credentials.json'),JSON.stringify(claudeLogin('r',Date.now()-60000)))
  assert.throws(()=>harnesses.claude.prepare({scratch:folder(t),env:{CLAUDE_CONFIG_DIR:config}}),error=>error.message===claudeExpired)
  const prepare=env=>()=>harnesses.claude.prepare({scratch:folder(t),env})
  // A file named as the folder, or a file HATT cannot read, says what to change.
  assert.throws(prepare({CLAUDE_CONFIG_DIR:path.join(config,'.credentials.json')}),/^Error: CLAUDE_CONFIG_DIR names a file\./)
  writeFileSync(path.join(config,'.credentials.json'),'x'.repeat(1024*1024+1))
  assert.throws(prepare({CLAUDE_CONFIG_DIR:config}),/^Error: HATT cannot read the Claude Code sign-in file/)
  // The folder may be named through a link, standing in for a Windows short name or other
  // letter case. Junctions need no extra rights on Windows.
  writeFileSync(path.join(config,'.credentials.json'),JSON.stringify(claudeLogin('sk-ant-ort01-refresh-fixture')))
  const parent=folder(t)
  symlinkSync(config,path.join(parent,'claude'),windows?'junction':'dir')
  const through=harnesses.claude.prepare({scratch:folder(t),env:{CLAUDE_CONFIG_DIR:path.join(parent,'claude')}})
  assert.match(readFileSync(path.join(through.config,'.credentials.json'),'utf8'),/sk-ant-oat01-access-fixture/)
  // A link in place of the file itself is never followed. File links need extra rights on Windows.
  if(!windows) {
    const linked=folder(t)
    symlinkSync(path.join(config,'.credentials.json'),path.join(linked,'.credentials.json'))
    assert.throws(prepare({CLAUDE_CONFIG_DIR:linked}),error=>error.message===claudeLinked)
  }
})

test('Windows sessions get the same: Claude reads only its scratch config folder and Codex never reaches its token host',()=>{
  const paths=path.win32,root='C:\\Temp\\hatt-private-1'
  const base={backend:backends.mxc,paths,env:{Path:'C:\\Windows'},launcher:'C:\\Tools\\codex.exe',scratch:root,write:true}
  const claude=launchPlan({...base,kind:'claude',binary:'C:\\Tools\\claude.exe',args:['-p'],harness:{config:paths.join(root,'claude-config')}})
  assert.equal(claude.environment.CLAUDE_CONFIG_DIR,'C:\\Temp\\hatt-private-1\\claude-config')
  assert.match(claude.args.join(' '),/filesystem=\{":minimal"="read",":workspace_roots"="write","C:\\\\Temp\\\\hatt-private-1"="write","C:\\\\Tools\\\\claude.exe"="read"\}/)
  const codex=launchPlan({...base,kind:'codex',binary:'C:\\Tools\\codex.exe',args:['exec'],harness:{account:paths.join(root,'codex-home')}})
  assert.match(codex.args.join(' '),/"chatgpt.com"="allow","api.openai.com"="allow","ws.chatgpt.com"="allow","127.0.0.1"="allow"\}/)
  assert.doesNotMatch(codex.args.join(' '),/auth\.openai\.com|codex-account/)
})

test('no refresh token reaches what a session can read, and the stored logins stay as they were',{skip:!linux && 'Linux sandbox only'},async t=>{
  const root=folder(t),work=path.join(root,'work'),home=path.join(root,'hatt'),config=path.join(root,'claude')
  for(const dir of [work,home,config])mkdirSync(dir)
  const refresh={codex:'refresh-codex-'+process.pid,claude:'sk-ant-ort01-refresh-claude-'+process.pid}
  signedIn(home,codexLogin(refresh.codex))
  writeFileSync(path.join(config,'.credentials.json'),JSON.stringify(claudeLogin(refresh.claude)))
  const originals={codex:path.join(codexHome(home),'auth.json'),claude:path.join(config,'.credentials.json')}
  const stored=Object.fromEntries(Object.entries(originals).map(([k,file])=>[k,readFileSync(file)]))
  const previous=process.env.CLAUDE_CONFIG_DIR
  process.env.CLAUDE_CONFIG_DIR=config
  t.after(()=>previous===undefined?delete process.env.CLAUDE_CONFIG_DIR:process.env.CLAUDE_CONFIG_DIR=previous)
  // Node stands in for the CLI and reads everything it can reach that could hold a login.
  const source=`const fs=require('node:fs'),path=require('node:path'),os=require('node:os')
    const seen=[]
    const walk=dir=>{let names=[];try{names=fs.readdirSync(dir)}catch{return}
      for(const name of names){const file=path.join(dir,name);let info;try{info=fs.lstatSync(file)}catch{continue}
        if(info.isDirectory())walk(file);else if(info.isFile() && info.size<4e6)try{seen.push(file+'\\n'+fs.readFileSync(file,'utf8'))}catch{}}}
    const scratch=path.dirname(os.tmpdir())
    for(const dir of new Set([process.cwd(),scratch,os.homedir(),process.env.CODEX_HOME,process.env.CLAUDE_CONFIG_DIR].filter(Boolean)))walk(dir)
    const originals=${JSON.stringify(Object.values(originals))}.map(file=>{try{return fs.readFileSync(file,'utf8')}catch(error){return error.code}})
    console.log(JSON.stringify({environment:process.env,seen,originals,scratch}))`
  for(const kind of ['claude','codex']) {
    const out=await isolated(work,process.execPath,['-e',source],{seconds:30},{kind,home,write:true})
    const {seen,originals:reached,scratch}=JSON.parse(out)
    assert.match(scratch,/hatt-private-/,kind)
    // The scan finds the session's copy, so it would find a refresh token too.
    assert.ok(seen.some(text=>text.includes(kind==='codex'?'"access_token"':'sk-ant-oat01-access-fixture')),kind)
    // The stored logins themselves are out of reach.
    assert.ok(reached.every(result=>/^E[A-Z]+$/.test(result)),kind+' '+reached)
    for(const token of Object.values(refresh))assert.ok(!out.includes(token),kind+' session could read '+token)
  }
  for(const [k,file] of Object.entries(originals))assert.deepEqual(readFileSync(file),stored[k],k)
})

const failed=message=>JSON.stringify({type:'turn.failed',error:{message}})+'\n'
test('a Codex session whose token expired or was rejected says so instead of quoting its event stream',async()=>{
  for(const message of ['error sending request for url (https://auth.openai.com/oauth/token)',
    'Your access token could not be refreshed. Please log out and sign in again.']) {
    assert.throws(()=>decode('codex',failed(message)),error=>error.message===codexExpired && error.login)
    const config={worker:{tool:'codex',model:'',effort:'default',type:{instructions:''}},minutes:1}
    const execute=async()=>{throw Object.assign(Error('codex exited 1\n'+failed(message).trim()),{stdout:failed(message),exitCode:1})}
    await assert.rejects(invoke({role:'worker',phase:'work',config,gateway:'/unused',native:{tools:true},prompt:'x'},execute),
      error=>error.message===codexExpired)
  }
  assert.throws(()=>decode('codex',failed('stream disconnected')),error=>error.message==='stream disconnected' && !error.login)
})

// The installed Codex with a session copy, a mock model server and a proxy that refuses every
// destination and records it. That proxy stands in for the session sandbox's, which does not
// list Codex's token host.
let codex=null
try {codex=executable('codex')} catch {}
test('the installed Codex works with a session copy, and an expired or rejected token fails without reaching the token host',{skip:!codex && 'Codex is not installed'},async t=>{
  let access,accept=true
  const seen=[],proxied=[]
  const server=createServer((req,res)=>{
    let body=''
    req.on('data',chunk=>body+=chunk).on('end',()=>{
      seen.push(req.url+' '+JSON.stringify(req.headers)+' '+body)
      if(req.headers.authorization!=='Bearer '+access || !accept) {
        res.writeHead(401,{'content-type':'application/json'})
        return res.end('{"error":{"message":"Your authentication token has expired.","code":"token_expired"}}')
      }
      if(!req.url.endsWith('/responses')) {res.statusCode=404;return res.end('{}')}
      res.writeHead(200,{'content-type':'text/event-stream'})
      for(const event of [{type:'response.created',response:{id:'r1'}},
        {type:'response.output_item.done',output_index:0,item:{type:'message',id:'m1',role:'assistant',content:[{type:'output_text',text:'finished'}]}},
        {type:'response.completed',response:{id:'r1',usage:{input_tokens:5,input_tokens_details:null,output_tokens:2,output_tokens_details:null,total_tokens:7}}}])
        res.write('event: '+event.type+'\ndata: '+JSON.stringify(event)+'\n\n')
      res.end()
    })
  })
  const proxy=createServer((req,res)=>{proxied.push(req.url);res.statusCode=403;res.end()})
  proxy.on('connect',(req,socket)=>{proxied.push(req.url);socket.end('HTTP/1.1 403 Forbidden\r\n\r\n')})
  for(const s of [server,proxy])s.listen(0,'127.0.0.1')
  await Promise.all([once(server,'listening'),once(proxy,'listening')])
  t.after(()=>{server.close();proxy.close();server.closeAllConnections()})
  const url='http://127.0.0.1:'+server.address().port,via='http://127.0.0.1:'+proxy.address().port
  const home=folder(t),refresh='refresh-installed-'+process.pid
  const args=invocation({tool:'codex',model:'',effort:'default'},false,{})
  args.splice(-1,0,'-c',`chatgpt_base_url="${url}/backend-api"`,'-c','model_provider="mock"','-c',
    `model_providers.mock={name="mock",base_url="${url}/v1",wire_api="responses",requires_openai_auth=true,request_max_retries=0,stream_max_retries=0}`)
  const session=exp=>{
    access=jwt(exp,{token:'access-'+exp})
    const login=codexLogin(refresh)
    signedIn(home,{...login,tokens:{...login.tokens,access_token:access}})
    const dir=sessionHome(home,path.join(folder(t),'codex-home'))
    const environment={PATH:process.env.PATH,HOME:dir,CODEX_HOME:dir,NO_COLOR:'1',HTTPS_PROXY:via,HTTP_PROXY:via,ALL_PROXY:via,NO_PROXY:'127.0.0.1,localhost'}
    return run(dir,'codex',args,{environment,input:'Say finished.',seconds:60,captureFailure:true}).catch(error=>error.stdout)
  }
  assert.equal(decode('codex',await session(now()+3600)).text,'finished')
  assert.ok(seen.some(line=>line.startsWith('/v1/responses')))
  assert.ok(!proxied.some(host=>host.startsWith('auth.openai.com')),proxied.join(' '))
  // Expired or revoked: Codex tries to refresh, which the proxy refuses, as the session sandbox does.
  accept=false
  for(const exp of [now()-60,now()+3600]) {
    proxied.length=0
    const output=await session(exp)
    assert.throws(()=>decode('codex',output),error=>error.message===codexExpired)
    assert.ok(proxied.some(host=>host.startsWith('auth.openai.com')),proxied.join(' '))
  }
  assert.ok(!seen.some(line=>line.includes(refresh)))
  assert.ok(readFileSync(path.join(codexHome(home),'auth.json'),'utf8').includes(refresh))
})
