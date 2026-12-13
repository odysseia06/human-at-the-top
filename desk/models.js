import {mkdtempSync,realpathSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import path from 'node:path'
import {codexAccount} from './codex-account.js'
import {hasLogin,isolated} from './isolation.js'
import {requireThat} from './process.js'

export const validModel=id=>typeof id==='string' && id.length<=140 && /^[\w][\w./:@+-]*(?:\[\w+\])?$/.test(id)
const label=value=>typeof value==='string'?value.replace(/[\x00-\x1f\x7f]/g,' ').trim().slice(0,180):''
const validEffort=e=>typeof e==='string' && /^[a-z][a-z0-9_-]{0,31}$/.test(e) && e!=='default'
const levels=values=>Array.isArray(values)?[...new Set(values.filter(validEffort))]:null

// Only keep picker fields. Initialization can also contain user information,
// local commands, integration settings and other data unrelated to models.
export function normalizeModels(tool,rows) {
  const models=[],seen=new Set()
  let defaultId
  const codex=tool==='codex'
  for(const row of rows) {
    if(!row || row.hidden)continue
    const id=codex?row.model||row.id:row.resolvedModel||row.value
    if(!validModel(id))continue
    if(!codex && row.value==='default') {
      if(id!=='default')defaultId=id
      continue
    }
    if(codex && row.isDefault)defaultId=id
    if(seen.has(id))continue
    seen.add(id)
    const description=label(row.description)
    const name=label(row.displayName)||id
    const version=description.split('·')[0].trim()
    const alias=!codex && validModel(row.value) && row.value!==id?row.value:undefined
    const efforts=codex?levels(row.supportedReasoningEfforts?.map(e=>e?.reasoningEffort)):
      row.supportsEffort===false?[]:levels(row.supportedEffortLevels)
    models.push({id,alias,name:!codex && version.startsWith(name+' ')?version:name.replace(/^(GPT-\d+(?:\.\d+)?)-/,'$1 '),
      description,efforts,defaultEffort:efforts?.includes(row.defaultReasoningEffort)?row.defaultReasoningEffort:undefined,
      upgrade:codex && validModel(row.upgrade)?row.upgrade:undefined})
  }
  requireThat(models.length,'No models returned.')
  return {models,defaultId}
}

export async function claudeModels(dir,execute=isolated) {
  let rows
  const request={type:'control_request',request_id:'models',request:{subtype:'initialize',hooks:{}}}
  await execute(dir,'claude',['-p','--input-format','stream-json','--output-format','stream-json',
    '--verbose','--restricted','--strict-mcp-config','--mcp-config','{"mcpServers":{}}','--tools','','--no-session-persistence'],{
    seconds:20,input:JSON.stringify(request)+'\n',
    onLine(text,stdin) {
      if(!text.trim() || rows)return
      const event=JSON.parse(text)
      if(event.type!=='control_response' || event.response?.request_id!=='models')return
      rows=event.response.response?.models
      requireThat(Array.isArray(rows),'Claude Code could not list models.')
      stdin.end()
    }
  },{kind:'claude'})
  requireThat(rows,'Claude Code closed before responding.')
  return rows
}

async function discover(tool,home,signedIn) {
  if(tool==='codex' && signedIn)return codexAccount(home,'model/list')
  // Signed-out Codex can still report its bundled models. Never borrow the
  // regular CLI login or create an account inside HATT for this preview.
  const dir=realpathSync.native(mkdtempSync(path.join(tmpdir(),'hatt-models-')))
  try {
    return await (tool==='claude'?claudeModels(dir):codexAccount(dir,'model/list'))
  } finally {rmSync(dir,{recursive:true,force:true,maxRetries:4})}
}

export class ModelCatalog {
  constructor(home,query=discover) {
    this.home=home
    this.query=query
    this.cache=new Map()
  }
  read(tool,force=false) {
    requireThat(tool==='codex'||tool==='claude','Select a supported harness.')
    const preview=tool==='codex' && !hasLogin(this.home)
    let slot=this.cache.get(tool)
    if(!slot || slot.preview!==preview) {
      slot={preview}
      this.cache.set(tool,slot)
    }
    if(slot.pending)return slot.pending
    if(!force && Date.now()<slot.until)return slot.result
    slot.pending=(async()=>{
      try {
        const data=normalizeModels(tool,await this.query(tool,this.home,!preview))
        const previous=new Set(slot.result?.models.map(m=>m.id))
        const added=previous.size?data.models.filter(m=>!previous.has(m.id)).map(m=>m.id):[]
        slot.result={...data,added,preview,at:Date.now()}
        slot.until=Date.now()+3600000
      } catch {
        const name=tool==='codex'?'Codex':'Claude Code'
        slot.result={models:[],preview,...slot.result,error:name+' could not list models. Check the CLI installation and sign-in, then refresh.'}
        slot.until=Date.now()+60000
      }
      return slot.result
    })().finally(()=>{delete slot.pending})
    return slot.pending
  }
  validate(record,previous) {
    const {tool,model,effort}=record
    if(previous && previous.tool===tool && previous.model===model && previous.effort===effort)return
    const data=this.cache.get(tool)?.result
    const row=data?.models.find(m=>m.id===(model||data.defaultId) || m.alias===model)
    const supported=row?.efforts??['low','medium','high']
    requireThat((tool!=='custom' && effort==='default') || supported.includes(effort),'Choose a supported effort for this model.')
  }
}
