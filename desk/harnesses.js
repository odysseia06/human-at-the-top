import {existsSync,lstatSync,mkdirSync,mkdtempSync,realpathSync,renameSync,rmSync,writeFileSync} from 'node:fs'
import path from 'node:path'
import {homedir,tmpdir} from 'node:os'
import {isDeepStrictEqual} from 'node:util'
import {randomUUID} from 'node:crypto'
import {linux,localSandbox,requireThat,run} from './process.js'
import {systemEnv} from './backends.js'
import {readScoped} from './sandbox.js'

// One adapter per agent CLI. Everything CLI-specific lives here: arguments,
// output, native events and what its sandbox must allow. Custom CLIs keep
// their JSON protocol in agents.js.

// HATT keeps a separate Codex account that never borrows the regular CLI login.
// The folder holds only HATT's copy of the login and is never a Codex home: config,
// instructions, skills or hooks left there would reach every later run.
export const codexHome=home=>path.join(home,'codex-account')
export function hasLogin(home) {
  const dir=codexHome(home),file=path.join(dir,'auth.json')
  try {return lstatSync(dir).isDirectory() && lstatSync(file).isFile()}
  catch {return false}
}
export function accountDir(home) {
  const dir=codexHome(home)
  mkdirSync(dir,{recursive:true,mode:0o700})
  requireThat(realpathSync.native(dir)===dir,'HATT account storage must be a local directory without links.')
  return dir
}
export const loginNeeded='Sign in to HATT’s separate Codex account under Agents → Connections first.'

const anyFile={paths:[],exclude:[]}
const invalidLogin='HATT’s Codex login is not a regular, small JSON file. Sign in again under Agents → Connections.'
// One regular file, read through a checked descriptor. Never a link, folder or pipe.
export function readLogin(dir) {
  let bytes,login
  try {
    bytes=readScoped(dir,'auth.json',anyFile,64*1024)
    login=JSON.parse(bytes.toString('utf8'))
  } catch {}
  requireThat(login && typeof login==='object' && !Array.isArray(login),invalidLogin)
  return {bytes,login}
}
function saveLogin(dir,bytes) {
  const next=path.join(dir,'.auth-'+randomUUID())
  writeFileSync(next,bytes,{mode:0o600,flag:'wx'})
  try {renameSync(next,path.join(dir,'auth.json'))}
  catch(error) {rmSync(next,{force:true});throw error}
}
// Copy the login into a private Codex home that holds nothing else. A session's copy
// is discarded with its scratch folder: nothing a session writes returns to the shared login.
export function privateHome(home,dir) {
  const original=readLogin(accountDir(home))
  mkdirSync(dir,{recursive:true,mode:0o700})
  writeFileSync(path.join(dir,'auth.json'),original.bytes,{mode:0o600,flag:'wx'})
  return {dir,original}
}

// Seconds since the epoch at which a ChatGPT access token expires, if it says.
export function loginExpiry(login) {
  try {
    const exp=JSON.parse(Buffer.from(login.tokens.access_token.split('.')[1],'base64url').toString('utf8')).exp
    return Number.isFinite(exp)?exp:null
  } catch {return null}
}
// Codex 0.178 refreshes a ChatGPT login by itself once the access token expires within
// five minutes, and never by the age of last_refresh alone. Refresh on the host first if
// that could happen before a session of this length ends, so a session never needs to.
// API keys, and tokens without an expiry, are never refreshed ahead like this.
const codexWindow=5*60,margin=10*60
export const chatgptLogin=login=>!!login.tokens && typeof login.tokens==='object'
export function needsRefresh(login,seconds,now=Date.now()) {
  const exp=chatgptLogin(login) && loginExpiry(login)
  return exp!=null && exp!==false && exp*1000<now+1000*(seconds+codexWindow+margin)
}
export function usableLogin(login,now=Date.now()) {
  if(!chatgptLogin(login))return true
  const exp=loginExpiry(login)
  return exp==null || exp*1000>now+1000*codexWindow
}
// A login that host-side Codex refreshed. Only token strings and the refresh time may
// change, the time not past small clock skew, and the token must outlast the stored one.
// Stored re-serialized, so duplicate keys or other formatting never reach the shared file.
const skew=5*60*1000
const sameKeys=(a,b)=>isDeepStrictEqual(Object.keys(a).sort(),Object.keys(b).sort())
function refreshed(before,after,now=Date.now()) {
  const {tokens:a,last_refresh:_x,...rest}=before,{tokens:b,last_refresh:at,...other}=after
  if(!chatgptLogin(before) || !chatgptLogin(after) || !isDeepStrictEqual(rest,other))return false
  if(typeof at!=='string' || !Number.isFinite(Date.parse(at)) || Date.parse(at)>now+skew)return false
  if(!sameKeys(a,b) || a.account_id!==b.account_id)return false
  if(!['id_token','access_token','refresh_token'].every(name=>typeof b[name]==='string' && b[name].length && b[name].length<=16384))return false
  const exp=loginExpiry(after)
  return exp!=null && exp*1000>now && exp>(loginExpiry(before)??0)
}
export function storeRefresh(home,{dir,original},now=Date.now()) {
  let next,current
  try {
    next=readLogin(dir)
    current=readLogin(accountDir(home))
  } catch {return false}
  if(next.bytes.equals(original.bytes) || !refreshed(original.login,next.login,now))return false
  // Another host refresh may have stored a later token meanwhile.
  if(!current.bytes.equals(original.bytes) && !refreshed(current.login,next.login,now))return false
  saveLogin(accountDir(home),Buffer.from(JSON.stringify(next.login,null,2)))
  return true
}

const freshDir=()=>mkdtempSync(path.join(localSandbox?.scratchRoot() ?? tmpdir(),'hatt-codex-'))
const codexEnvironment=dir=>({...systemEnv(),CODEX_HOME:dir,NO_COLOR:'1'})
// Run host-side Codex in a fresh home with only the login, never project or account settings.
// No agent runs there, so a refresh it saved is kept. optional: without a login, an empty
// home, such as for the signed-out model preview.
export async function withLogin(home,task,{optional=false}={}) {
  const dir=freshDir()
  try {
    if(optional && !hasLogin(home))return await task(codexEnvironment(dir))
    const login=privateHome(home,dir)
    try {return await task(codexEnvironment(dir))}
    finally {storeRefresh(home,login)}
  } finally {rmSync(dir,{recursive:true,force:true,maxRetries:4})}
}

// Codex needs these to open the sign-in page in a Linux desktop session.
const session=/^(HOME|DISPLAY|WAYLAND_DISPLAY|XAUTHORITY|XDG_RUNTIME_DIR|XDG_CURRENT_DESKTOP|XDG_SESSION_TYPE|XDG_DATA_DIRS|DBUS_SESSION_BUS_ADDRESS|BROWSER)$/
// Only the official, user-triggered login and account reader run outside the sandbox.
// Neither receives a project path, agent prompt or user-supplied arguments.
export async function signIn(home,execute=run) {
  const dir=freshDir()
  try {
    const environment=codexEnvironment(dir)
    if(linux)Object.assign(environment,Object.fromEntries(Object.entries(process.env).filter(([k])=>session.test(k))))
    await execute(dir,'codex',['-c','cli_auth_credentials_store="file"','login'],{environment,seconds:360,max:64000})
    saveLogin(accountDir(home),readLogin(dir).bytes)
  } finally {rmSync(dir,{recursive:true,force:true,maxRetries:4})}
  requireThat(hasLogin(home),loginNeeded)
}

const options=({model,effort})=>({selected:model?['--model',model]:[],explicit:effort && effort!=='default'})

// Full tools: the CLI's own shell inside HATT's sandbox, which is then the boundary.
// Claude's helpers stop and follow background commands. PowerShell exists only on Windows.
const claudeShell=platform=>platform==='win32'?['Bash','PowerShell','TaskStop','Monitor']:['Bash','TaskStop','Monitor']
const claudeShellNames=['Bash','PowerShell','TaskStop','Monitor']
// Codex cannot start its own sandbox inside HATT's. It refuses this placeholder, so only
// isolated(), which swaps in Codex's mode for externally sandboxed runs, can start Full.
const externalSandbox='hatt-external'
const events=output=>output.split(/\r?\n/).filter(s=>s.trim()).map(line=>JSON.parse(line))

const claude={
  id:'claude',
  name:'Claude Code',
  domains:['api.anthropic.com','platform.claude.com','claude.ai'],
  // Reads, searches and edits natively. HATT's file tools only add focused replies.
  fileTools:false,
  shell:false,
  // Supports Full tools: named shell tools whose events observe() understands.
  full:true,
  // The CLI stops itself at the remaining USD budget.
  enforcesBudget:true,
  requireLogin() {},
  // --restricted keeps web, delegation, settings, hooks and plugins off. Named shell tools stay on.
  invocation(profile,writes,{url,usd=0,tools=true,full=false,platform=process.platform}={}) {
    const {selected,explicit}=options(profile)
    const files=tools?[writes?'Read,Glob,Grep,Write,Edit':'Read,Glob,Grep',...(full?claudeShell(platform):[])].join(','):''
    const mcpServers=url?{hatt:{type:'http',url}}:{}
    return ['-p','--output-format','stream-json','--verbose','--no-session-persistence',...(explicit?['--effort',profile.effort]:[]),
      '--restricted',...(full && tools?['--disable-slash-commands']:[]),'--strict-mcp-config','--mcp-config',JSON.stringify({mcpServers}),'--tools',files,
      ...(files?['--allowedTools',files+(url?',mcp__hatt__*':'')]:[]),'--permission-mode','dontAsk',
      ...(usd>0?['--max-budget-usd',String(usd)]:[]),...selected]
  },
  decode(output) {
    const result=events(output).findLast(m=>m.type==='result' || (!m.type && Object.hasOwn(m,'result')))
    requireThat(result,'Claude Code exited without a final result.')
    const models=Object.keys(result.modelUsage || {})
    const report={text:result.result,usage:result.usage,cost:result.total_cost_usd,turns:result.num_turns,
      actualModel:models.length?models.join(', '):result.model,rateLimits:result.rate_limits}
    if(result.is_error || result.subtype?.startsWith('error') || !result.result)
      throw Object.assign(Error(result.result || result.errors?.join(' ') || 'No answer from Claude Code.'),{report})
    return report
  },
  observe(event,native,record) {
    if(event.type==='system' && event.subtype==='compact_boundary')native.onCompact?.()
    if(event.type!=='assistant')return
    for(const block of event.message?.content||[]) {
      if(block.type!=='tool_use')continue
      if(block.name.startsWith('mcp__hatt__'))continue
      const read=['Read','Glob','Grep','ToolSearch'].includes(block.name)
      // A read-only Full session's edit fails in the CLI or its read-only workspace, and
      // import rejects any change. Count the attempt instead of ending the review.
      requireThat(native.tools && (read || ((native.writes || native.full) && ['Write','Edit'].includes(block.name)) ||
        (native.full && claudeShellNames.includes(block.name))),'Unexpected Claude Code tool: '+block.name)
      record(block.id,block.name,block.input?.file_path||block.input?.path||block.input?.command)
    }
  },
  // Host state for the sandbox. Runs outside it and never copies the sign-in.
  prepare({env=process.env}={}) {
    const config=path.resolve(env.CLAUDE_CONFIG_DIR||path.join(homedir(),'.claude'))
    const login=path.join(config,'.credentials.json')
    if(!existsSync(login))return {config}
    requireThat(lstatSync(login).isFile() && realpathSync.native(login)===login,'Use a regular Claude sign-in file.')
    return {config,login}
  },
  sandbox:({config,login},binary)=>({read:login?[binary,login]:[binary],write:[],environment:{CLAUDE_CONFIG_DIR:config,
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC:'1',CLAUDE_CODE_DISABLE_AUTO_MEMORY:'1',DISABLE_AUTOUPDATER:'1'}})
}

const codex={
  id:'codex',
  name:'Codex',
  domains:['chatgpt.com','auth.openai.com','api.openai.com','ws.chatgpt.com'],
  // Has no native reader, so HATT supplies list, read and search, plus an optional offline shell.
  fileTools:true,
  shell:true,
  // Supports Full tools: an externally sandboxed run, see contained().
  full:true,
  enforcesBudget:false,
  requireLogin(home) {requireThat(hasLogin(home),loginNeeded)},
  // The whole CLI runs in the local sandbox. A second one inside that process is unsupported.
  // Strict: commands only through the scoped MCP tool. Full: its own shell and patch tools,
  // whose commands keep the session's toolchain variables. Connectors and browsers stay off.
  invocation(profile,writes,{url,tools=true,full=false}={}) {
    const {selected,explicit}=options(profile)
    const native=full && tools
    return ['exec','--json','--ephemeral','--skip-git-repo-check','--ignore-user-config','--ignore-rules',
      '--sandbox',native?externalSandbox:writes && tools?'workspace-write':'read-only','-c','cli_auth_credentials_store="file"',
      '-c','shell_environment_policy.inherit='+(native?'"all"':'"core"'),'-c','web_search="disabled"','-c','approval_policy="never"',
      '--disable','multi_agent','--disable','multi_agent_v2','--disable','hooks',
      ...(native?['--disable','apps','--disable','browser_use','--disable','computer_use']:['--disable','shell_tool','--disable','unified_exec']),
      ...(url?['-c','mcp_servers.hatt={url='+JSON.stringify(url)+',required=true,default_tools_approval_mode="approve",tool_timeout_sec=7200}']:[]),
      ...(explicit?['-c','model_reasoning_effort='+JSON.stringify(profile.effort)]:[]),...selected,'-']
  },
  decode(output) {
    const messages=events(output)
    const completed=messages.findLast(m=>m.type==='turn.completed')
    const text=messages.findLast(m=>m.type==='item.completed' && m.item?.type==='agent_message')?.item.text
    const report={text,usage:completed?.usage,actualModel:messages.findLast(m=>typeof m.model==='string')?.model}
    const failure=messages.findLast(m=>m.type==='turn.failed')
    if(failure || !completed || !text)
      throw Object.assign(Error(failure?.error?.message || messages.findLast(m=>m.error)?.error?.message || 'Incomplete Codex turn.'),{report})
    return report
  },
  // The Full session sandbox, not Codex's, contains this run.
  contained:args=>args.map((arg,i)=>arg===externalSandbox && args[i-1]==='--sandbox'?'danger-full-access':arg),
  observe(event,native,record) {
    const item=event.item
    if(!item || !['item.started','item.completed'].includes(event.type))return
    requireThat(item.type!=='command_execution' || native.full,'Unexpected command outside the offline shell tool.')
    if(item.type==='command_execution')record(item.id,'command',item.command)
    // Other native tools, such as reading an image or finding a deferred tool.
    if(item.type==='tool_call')record(item.id,item.tool)
    if(item.type==='file_change') {
      requireThat(native.writes || native.full,'Unexpected edit in a read-only session.')
      record(item.id,'patch',item.changes?.map(c=>c.path).join(', '))
    }
    if(item.type==='mcp_tool_call')requireThat(item.server==='hatt' && native.url,'Unexpected MCP server.')
    requireThat(!['web_search','collab_tool_call'].includes(item.type),'Unexpected web or delegation tool.')
  },
  // A private home in the session's scratch with a copy of the login, discarded afterwards.
  // isolated() first refreshes an old login on the host, so the session need not.
  prepare({home,scratch}) {
    requireThat(hasLogin(home),loginNeeded)
    return {account:privateHome(home,path.join(scratch,'codex-home')).dir}
  },
  sandbox:({account},binary,paths=path)=>({read:[paths.dirname(binary)],write:[account],environment:{CODEX_HOME:account}})
}

export const harnesses=Object.freeze({__proto__:null,claude,codex})
