import {existsSync,lstatSync,mkdirSync,realpathSync} from 'node:fs'
import path from 'node:path'
import {homedir} from 'node:os'
import {linux,requireThat,run} from './process.js'
import {systemEnv} from './backends.js'

// One adapter per agent CLI. Everything CLI-specific lives here: arguments,
// output, native events and what its sandbox must allow. Custom CLIs keep
// their JSON protocol in agents.js.

// HATT keeps a separate Codex account that never borrows the regular CLI login.
export const codexHome=home=>path.join(home,'codex-account')
export function hasLogin(home) {
  const dir=codexHome(home),file=path.join(dir,'auth.json')
  try {return lstatSync(dir).isDirectory() && lstatSync(file).isFile()}
  catch {return false}
}
export function accountEnvironment(home) {
  const dir=codexHome(home)
  mkdirSync(dir,{recursive:true})
  requireThat(realpathSync.native(dir)===dir,'HATT account storage must be a local directory without links.')
  return {...systemEnv(),CODEX_HOME:dir,NO_COLOR:'1'}
}
export const loginNeeded='Sign in to HATT’s separate Codex account under Agents → Connections first.'

// Codex needs these to open the sign-in page in a Linux desktop session.
const session=/^(HOME|DISPLAY|WAYLAND_DISPLAY|XAUTHORITY|XDG_RUNTIME_DIR|XDG_CURRENT_DESKTOP|XDG_SESSION_TYPE|XDG_DATA_DIRS|DBUS_SESSION_BUS_ADDRESS|BROWSER)$/
// Only the official, user-triggered login and account reader run outside the sandbox.
// Neither receives a project path, agent prompt or user-supplied arguments.
export async function signIn(home) {
  const environment=accountEnvironment(home)
  if(linux)Object.assign(environment,Object.fromEntries(Object.entries(process.env).filter(([k])=>session.test(k))))
  await run(environment.CODEX_HOME,'codex',['-c','cli_auth_credentials_store="file"','login'],
    {environment,seconds:360,max:64000})
  requireThat(hasLogin(home),loginNeeded)
}

const options=({model,effort})=>({selected:model?['--model',model]:[],explicit:effort && effort!=='default'})
const events=output=>output.split(/\r?\n/).filter(s=>s.trim()).map(line=>JSON.parse(line))

const claude={
  id:'claude',
  name:'Claude Code',
  domains:['api.anthropic.com','platform.claude.com','claude.ai'],
  // Reads, searches and edits natively. HATT's file tools only add focused replies.
  fileTools:false,
  shell:false,
  // The CLI stops itself at the remaining USD budget.
  enforcesBudget:true,
  requireLogin() {},
  invocation(profile,writes,{url,usd=0,tools=true}={}) {
    const {selected,explicit}=options(profile)
    const files=tools?(writes?'Read,Glob,Grep,Write,Edit':'Read,Glob,Grep'):''
    const mcpServers=url?{hatt:{type:'http',url}}:{}
    return ['-p','--output-format','stream-json','--verbose','--no-session-persistence',...(explicit?['--effort',profile.effort]:[]),
      '--restricted','--strict-mcp-config','--mcp-config',JSON.stringify({mcpServers}),'--tools',files,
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
      requireThat(native.tools && (read || (native.writes && ['Write','Edit'].includes(block.name))),'Unexpected Claude Code tool: '+block.name)
      record(block.id,block.name,block.input?.file_path||block.input?.path)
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
  enforcesBudget:false,
  requireLogin(home) {requireThat(hasLogin(home),loginNeeded)},
  // The whole CLI runs in the local sandbox. A second one inside that process is unsupported.
  // The separate command sandbox is available only through the scoped MCP tool.
  invocation(profile,writes,{url,tools=true}={}) {
    const {selected,explicit}=options(profile)
    return ['exec','--json','--ephemeral','--skip-git-repo-check','--ignore-user-config','--ignore-rules',
      '--sandbox',writes && tools?'workspace-write':'read-only','-c','cli_auth_credentials_store="file"',
      '-c','shell_environment_policy.inherit="core"','-c','web_search="disabled"','-c','approval_policy="never"',
      '--disable','multi_agent','--disable','multi_agent_v2','--disable','hooks',
      '--disable','shell_tool','--disable','unified_exec',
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
  observe(event,native,record) {
    const item=event.item
    if(!item || !['item.started','item.completed'].includes(event.type))return
    requireThat(item.type!=='command_execution','Unexpected command outside the offline shell tool.')
    if(item.type==='file_change') {
      requireThat(native.writes,'Unexpected edit in a read-only session.')
      record(item.id,'patch',item.changes?.map(c=>c.path).join(', '))
    }
    if(item.type==='mcp_tool_call')requireThat(item.server==='hatt' && native.url,'Unexpected MCP server.')
    requireThat(!['web_search','collab_tool_call'].includes(item.type),'Unexpected web or delegation tool.')
  },
  prepare({home}) {
    requireThat(hasLogin(home),loginNeeded)
    return {account:accountEnvironment(home).CODEX_HOME}
  },
  // Codex is also the launcher, so both use HATT's account folder.
  sandbox:({account},binary,paths=path)=>({read:[paths.dirname(binary)],write:[account],environment:{CODEX_HOME:account}})
}

export const harnesses=Object.freeze({__proto__:null,claude,codex})
