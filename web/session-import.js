// Parse only files chosen in the dialog. No filenames, original IDs, text or
// token totals cross the boundary to the local worker.
const invalid=()=>{throw Error('Select complete Claude Code or Codex session logs with dated input IDs.')}
// A zone-less timestamp would move the same input to a different day on another machine.
function utcDay(timestamp) {
  if(typeof timestamp!=='string'||!/^\d{4}-\d\d-\d\dT(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)$/.test(timestamp))invalid()
  const time=Date.parse(timestamp),date=timestamp.slice(0,10)
  if(!Number.isFinite(time)||new Date(date).toISOString().slice(0,10)!==date)invalid()
  return new Date(time).toISOString().slice(0,10)
}
const hasUsage=u=>['input_tokens','output_tokens','total_tokens'].some(k=>Number.isSafeInteger(u?.[k])&&u[k]>=0)
async function digest(provider,kind,id) {
  const bytes=new TextEncoder().encode(JSON.stringify([provider,kind,id]))
  const hash=await crypto.subtle.digest('SHA-256',bytes)
  // Version 2 packs Codex input keys so 8,000 turn/item pairs still fit
  // through the desktop and browser's 1 MiB request limit.
  if(provider==='codex'&&kind==='input')return btoa(String.fromCharCode(...new Uint8Array(hash)))
  return Array.from(new Uint8Array(hash),v=>v.toString(16).padStart(2,'0')).join('')
}

function claudeInput(row) {
  if(row.isMeta||row.isCompactSummary||row.message?.role!=='user')return false
  const content=row.message.content
  if(typeof content==='string')return !!content.trim()
  return Array.isArray(content)&&!content.some(c=>c?.type==='tool_result')&&
    content.some(c=>['text','image','document'].includes(c?.type))
}
function claudeOrigin(row) {
  if(row.isSidechain||row.entrypoint?.startsWith?.('sdk')||row.promptSource==='sdk')return 'headless'
  return row.entrypoint==='cli'?'interactive':'unknown'
}
function codexOrigin(source) {
  if(source==='exec'||source?.subagent)return 'headless'
  return source==='cli'?'interactive':'unknown'
}

async function readSession(file,originOverride) {
  let provider,session,origin,turn,usage=false
  const inputs=new Map(),aliases=new Map()
  function identify(tool,id,mode) {
    if(typeof id!=='string'||!id||id.length>512)invalid()
    if(provider&&(provider!==tool||session!==id))invalid()
    provider=tool
    session=id
    if(mode)origin=origin&&origin!==mode?'unknown':mode
  }
  function record(id,timestamp,item) {
    if(typeof id!=='string'||!id||id.length>512)invalid()
    const day=utcDay(timestamp)
    if(inputs.has(id)&&inputs.get(id)!==day)invalid()
    inputs.set(id,day)
    if(item!=null&&item!==id) {
      if(typeof item!=='string'||!item||item.length>512)invalid()
      if(!aliases.has(id))aliases.set(id,new Set())
      aliases.get(id).add(item)
    }
    if(inputs.size>8000)throw Error('Select a smaller session. The limit is 8,000 input turns per import.')
  }
  function line(text) {
    if(!text.trim())return
    let row
    try { row=JSON.parse(text) } catch { invalid() }
    if(!row||typeof row.type!=='string')invalid()
    const p=row.payload
    if(row.type==='user'&&claudeInput(row)) {
      identify('claude',row.sessionId,claudeOrigin(row))
      record(row.uuid,row.timestamp)
    } else if(row.type==='assistant'&&hasUsage(row.message?.usage)) {
      identify('claude',row.sessionId)
      usage=true
    } else if(row.type==='session_meta') {
      identify('codex',p?.id,codexOrigin(p?.source))
    } else if(provider==='codex') {
      if(row.type==='token_usage_record')usage ||= hasUsage(p?.usage)
      if(row.type==='turn_context')turn=p?.turn_id
      if(row.type!=='event_msg')return
      if(p?.type==='task_started')turn=p.turn_id
      if(p?.type==='task_complete'||p?.type==='turn_aborted')turn=null
      if(p?.type==='token_count')usage ||= hasUsage(p.info?.total_token_usage)
      if(p?.type==='user_message'||(p?.type==='item_completed'&&p.item?.type==='UserMessage'))
        record(p.turn_id||turn||p.item?.id,row.timestamp,p.item?.id)
    }
  }
  const reader=file.stream().getReader(),decoder=new TextDecoder()
  let rest=''
  try {
    for(;;) {
      const {value,done}=await reader.read()
      const parts=(rest+decoder.decode(value,{stream:!done})).split('\n')
      rest=parts.pop()
      for(const part of parts)line(part)
      if(done){line(rest);break}
      if(rest.length>8*1024*1024)throw Error('A record is too large to preview.')
    }
  } finally { await reader.cancel() }
  if(!inputs.size)invalid()
  const keys=Array.from(inputs,([id,day])=>({day,ids:[id,...(aliases.get(id)||[])]}))
  if(keys.reduce((n,r)=>n+r.ids.length,0)>16000)throw Error('Select a smaller session with fewer input IDs.')
  const pairs=await Promise.all(keys.map(async ({day,ids})=>{
    const [key,...other]=await Promise.all(ids.map(id=>digest(provider,'input',id)))
    return [key,day,...other]
  }))
  return {provider,origin:originOverride||origin,usage,session:await digest(provider,'session',session),inputs:pairs}
}

export async function sessionSummary(files,originOverride='') {
  if(!files.length||files.length>100||Array.from(files).reduce((n,f)=>n+f.size,0)>256*1024*1024)
    throw Error('Select 1–100 JSONL files totaling at most 256 MB.')
  const sessions=[]
  let size=0,ids=0
  for(const file of files) {
    const session=await readSession(file,originOverride)
    size+=session.inputs.length
    ids+=session.inputs.reduce((n,pair)=>n+pair.length-1,0)
    if(ids>16000)throw Error('Select fewer files with fewer input IDs.')
    if(size>8000)throw Error('Select fewer files. The limit is 8,000 input turns per import.')
    sessions.push(session)
  }
  return {version:sessions.some(s=>s.provider==='codex')?2:1,sessions}
}

const origins={interactive:'Interactive',headless:'Headless',unknown:'Unknown',hatt:'HATT'}
const count=(n,what)=>n+' '+what+(n===1?'':'s')
export function createSessionImport({api,btn,esc,modal,section,select,names}) {
  const source=r=>esc(names[r.provider]+' · '+origins[r.origin])
  const dates=r=>esc(r.first)+(r.first===r.last?'':' – '+esc(r.last))
  const hidden=(name,value)=>`<input type="hidden" name="${name}" value="${esc(value)}">`
  function panel(rows) {
    const heading=section('Imported sessions',btn('importSessions','Import sessions','add','small'))
    if(!rows.length)return heading+'<p>Preview local Claude Code or Codex logs. Only the files you choose are read.</p>'
    return heading+`<p>All imported dates in UTC. Interactive describes the client mode. Usage means the session reports token counts.</p>
      <div class="panel importRows">${rows.map((row,i)=>`<div class="spread wrap">
        <div><b>${source(row)}</b><small>${dates(row)}</small></div>
        <div><b>${count(row.inputs,'input')}</b><small>${row.metered} of ${count(row.sessions,'session')} with usage</small></div>
        ${btn('removeSessions','Remove','','small',`data-index="${i}" aria-label="Remove ${source(row)}"`)}</div>`).join('')}</div>`
  }
  function open() {
    modal('Import sessions',`<p>Choose session logs from Claude Code (.claude/projects) or Codex (.codex/sessions). HATT reads them here and sends only a summary to its local worker.</p>
      <label>JSONL files<input name="logs" type="file" accept=".jsonl" multiple required></label>
      ${select('Source for these files','origin',{'':'Detect from logs',hatt:'Known HATT runs'},'')}
      <small>Choose HATT for logs from its agents. Import those separately. Client mode alone cannot identify who sent an input.</small>`,
      'Preview','sessionPick')
  }
  async function preview(form) {
    const files=Array.from(form.elements.logs.files)
    const summary=await sessionSummary(files,form.elements.origin.value)
    const dialog=form.closest('dialog')
    if(!dialog?.open)return
    const result=await api('sessionPreview',{summary})
    if(!dialog.open||!form.isConnected)return
    const {token,rows,added,known,conflicts,upgrades,links}=result
    const submit=added?'Import '+count(added,'input'):links?'Link input IDs':upgrades?'Update coverage':''
    modal('Review import',`${hidden('token',token)}
      <div class="panel importRows">${rows.map(r=>`<div><b>${source(r)}</b>
        <small>${r.added} new · ${r.known} repeated · ${r.conflicts} conflicting</small>
        ${r.added?`<small>New inputs · ${dates(r)} UTC</small>`:''}</div>`).join('')}</div>
      ${known?'<p>Repeated inputs are counted once.</p>':''}
      ${conflicts?'<p class="warn">Conflicting dates, session IDs or sources will be skipped.</p>':''}
      ${links?'<p>Link matching Codex item and turn IDs locally to prevent duplicate counts.</p>':''}
      ${upgrades?`<p>Usage coverage will update for ${count(upgrades,'saved session')}.</p>`:''}
      ${submit?'<p>HATT saves hashed IDs, UTC dates, source and usage availability locally. Prompts, replies, filenames and token totals stay out of the summary.</p>':
        '<p>No changes to save.</p>'+btn('close','Close')}`,submit,'sessionImport')
  }
  function remove(row) {
    modal('Remove imported sessions?',`${hidden('provider',row.provider)}${hidden('origin',row.origin)}${hidden('inputs',row.inputs)}${hidden('version',row.version)}
      <p>Remove all ${count(row.inputs,'input')} from <b>${source(row)}</b> across all dates? The original files and HATT run history stay in place.</p>`,
      'Remove','sessionRemove')
  }
  return {panel,open,preview,remove}
}
