import {icon} from './icons.js'
import {face} from './art.js'
import {turkishNames} from './names.js'
import {controls,sessionKind} from './controls.js'
import {modelPicker} from './models.js'

const phases={task:'Standalone',plan:'Planning',route:'Selection',work:'Implementation',review:'Review',reconcile:'Reconciliation',read:'Explanation'}
const slots={planner:'Orchestrator',worker:'Implementer',reviewer:'Reviewer',reader:'Analyst'}
const tabs={log:'Run log',performance:'Performance',types:'Agent types',connections:'Connections',controls:'Run controls',defaults:'Project defaults'}
const statusColor={completed:'green',failed:'red',cancelled:'gray',interrupted:'red',running:'blue',recorded:'gray'}
const number=n=>n==null?'—':n.toLocaleString('en-US')
const time=s=>s==null?'—':s<60?s.toFixed(1)+'s':Math.floor(s/60)+'m '+Math.floor(s%60)+'s'
const usd=c=>c==null?'—':c===0?'$0':'$'+c.toFixed(4)
const entries=(list,fn=r=>r.name)=>Object.fromEntries(list.map(r=>[r.id,fn(r)]))
const toolName=c=>({codex:'Codex',claude:'Claude Code',custom:'Custom CLI'})[c.tool]||c.tool
const profile=c=>[toolName(c),c.model || 'Default',c.effort].join(' · ')
const sum=(rows,key)=>rows.reduce((a,r)=>a+(r[key]??0),0)
const median=list=>{
  const sorted=list.filter(v=>v!=null).sort((a,b)=>a-b)
  const n=sorted.length
  return n?(sorted[Math.floor(n/2)]+sorted[Math.floor((n-1)/2)])/2:null
}
const count=(rows,key)=>rows.filter(r=>r[key]!=null).length
const chosen=(e,name)=>e.elements.namedItem(name).value
const idOf=record=>record.id?`<input type="hidden" name="id" value="${record.id}">`:''

export function createAgents({esc,nav,btn,section,field,area,select,when,empty,modal,notice,api,read,go,refresh,heading,warn}) {
  let list=[],detail,projectId,filter={}
  const control=controls({read,esc,btn,nav,section,field,area,select,modal,api,notice,go,refresh,warn})
  const picker=modelPicker({api,btn,esc,select,field,read})
  const project=()=>read().p
  const lib=()=>read().state.library
  const roleLabel=c=>c.type+' · '+(phases[c.phase]||c.phase)
  const status=r=>`<span class="tag ${statusColor[r.status]||'gray'}">${esc(r.status)}</span>`
  const connections=()=>entries(lib().connections,c=>c.name+'  ('+profile(c)+')')
  const types=role=>entries(lib().types.filter(t=>!role || t.role===role))
  const warning=()=>project().demo?`<p class="info">Daybook simulates agents. No CLI runs or model credits are used. Types and connections are shared with real projects.</p>`:
   `<p>Only run trusted tools. Project files and prompts may be sent to your chosen provider. Your subscription or API usage may be charged.</p>`
  const byId=(key,id)=>lib()[key].find(c=>c.id===id)
  const versions=()=>`<input type="hidden" name="version" value="${lib().version}">`
  const statuses=()=>`<p class="meta">${Object.entries(read().state.available).map(([k,v])=>k+(v?' installed':' missing')).join(' · ')}</p>`
  function sandboxStatus() {
    const {codex,signingIn,error}=read().state.isolation
    const status=signingIn?'Finish signing in through your browser.':codex?'Separate Codex login saved.':'Sign in for your Codex account list and usage readings.'
    return `<div class="spread wrap modelStatus"><div><p aria-live="polite">${esc(error||status)}</p>
      ${statuses()}</div>${signingIn?'':btn('codexLogin',codex?'Sign in again':'Sign in to Codex','','small')}</div>`
  }

  function summary(route) {
    if(route.pool.length) return 'Orchestrator picks · '+route.pool.length+' allowed'
    return byId('types',route.typeId).name+' · '+byId('connections',route.connectionId).name
  }
  function assignments(keys,config=project().config) {
    return keys.map(role=>{
      const r=config[role], automatic=!!r.pool.length
      const canPick=['worker','reviewer'].includes(role)
      return `<div class="assignment" data-role="${role}"><div class="spread wrap"><b>${slots[role]}</b>
      ${canPick?`<label class="accept"><input type="checkbox" name="${role}Auto" ${automatic?'checked':''}>Let orchestrator pick</label>`:''}</div>
      <div class="manual pair" ${automatic?'hidden':''}>${select('Agent type',role+'Type',types(role),r.typeId)}
      ${select('Connection',role+'Connection',connections(),r.connectionId)}</div>
      ${canPick?`<div class="auto" ${automatic?'':'hidden'}><p>One selection per slice. Any matching type can use one of these connections. The choice holds for repairs.</p>
      ${lib().connections.map(c=>`<label class="accept"><input type="checkbox" name="${role}Pool" value="${c.id}" ${(automatic?r.pool.includes(c.id):c.id===r.connectionId)?'checked':''}>${esc(c.name)} · ${esc(profile(c))}</label>`).join('')}</div>`:''}
      <div class="controlsPicker">${control.selectParts(role,r.typeId,role,r.overrides,automatic,automatic?undefined:byId('connections',r.connectionId)?.tool)}</div></div>`
    }).join('')
  }
  function routes(form) {
    const data=new FormData(form),values={}
    for(const el of form.querySelectorAll('.assignment')) {
      const role=el.dataset.role
      const pool=data.has(role+'Auto')?data.getAll(role+'Pool'):[]
      if(data.has(role+'Auto')&&!pool.length)throw Error('Select at least one allowed connection for '+slots[role]+'.')
      values[role]={typeId:data.get(role+'Type'),connectionId:data.get(role+'Connection'),pool,overrides:control.parts(data,role)}
    }
    return values
  }
  function consent(keys) {
    const c=project().config
    return versions()+assignments(keys)+warning()+`<p>${c.minutes} minutes per call. ${keys.includes('worker')?
      `Up to ${c.repairs} automatic fixes per slice. Check command <code>${esc(JSON.stringify(c.check))}</code> runs offline in Docker or the local sandbox. Each merge needs your approval.`:''}</p>`
  }
  function library(key) {
    const isType=key==='types', records=lib()[key]
    const catalog=isType?'':section('Harnesses and models',btn('refreshModels','Refresh models','','small'))+picker.render()+sandboxStatus()
    return catalog+section(isType?'Reusable instructions':'Saved connections',btn('record',isType?'New type':'Add connection','add','small',`data-key="${key}"`))+
      `<p>${isType?'Types define how an agent works. The base role determines which actions it can take.':'All agents run in the local sandbox. Custom programs run offline.'} Edits apply to future assignments across projects.</p>
      <div class="panel library">${records.map(r=>`<div class="librow"><div><b>${esc(r.name)}</b> <small>v${r.version}</small>
      ${isType?'':`<div data-connection="${esc(r.id)}">${picker.hint(r)}</div>`}
      <div class="meta">${isType?slots[r.role]:esc(profile(r))}</div><p>${esc(isType?r.instructions:r.notes || r.program || (r.tool==='codex'?'Uses HATT’s separate Codex login.':'Sessions get a copy of your Claude Code sign-in: an access token that expires, without the refresh token.'))}</p></div>
      <div class="actions">${isType?nav('roles/controls/'+r.id,'Run controls','','subtle'):''}${btn('record','Edit','edit','small',`data-key="${key}" data-id="${r.id}"`)}
      ${btn('copyRecord','Duplicate','','small',`data-key="${key}" data-id="${r.id}"`)}</div></div>`).join('')}</div>`
  }
  function editRecord(key,record={},before) {
    const type=key==='types'
    const title=(record.id?'Edit ':'New ')+(type?'agent type':'connection')
    const custom=record.tool==='custom'
    const body=versions()+idOf(record)+`<input type="hidden" name="key" value="${key}">`+
      field('Name','name',record.name,type?'Accessibility reviewer':'Local coding model')+
      (type? (record.id?`<input type="hidden" name="role" value="${record.role}"><b>Base role · ${slots[record.role]}</b>`:
        select('Base role','role',slots,record.role||'worker'))+
        area('Instructions','instructions',record.instructions,7,true,'What should the agent focus on?')+
        '<p>Task requirements and access limits still apply. An implementer can change files only inside a reviewed implementation run.</p>':
        select('Harness','tool',{codex:'Codex CLI',claude:'Claude Code',custom:'Custom CLI or local model runner'},record.tool)+
        (before?`<p class="info">Suggested by the harness · ${esc(before.model)} → ${esc(record.model)}. Check the effort and prices before saving. Approved runs keep their settings.</p>`:'')+
        picker.editor(record)+
        `<div id="customCli" ${custom?'':'hidden'}>${field('Executable on PATH or absolute path','program',record.program,'ollama',false)}
        ${field('Arguments as JSON','args',JSON.stringify(record.args||['run','{model}']),'',false)}
        ${select('Output','format',{text:'Plain text',json:'JSON with text, usage and cost'},record.format)}
        <p>Prompt arrives on stdin. Arguments support {model}, {role}, {phase}, {effort} and {mode}. Use a trusted, self-contained text program. It runs offline in the local sandbox with no provider login. HATT handles file and tool requests.</p></div>
        <div class="pair">${field('USD per million input tokens','inputRate',record.inputRate||'','Optional',false)}
        ${field('USD per million output tokens','outputRate',record.outputRate||'','Optional',false)}</div>`+
        area('Routing notes','notes',record.notes,3,false,'Strengths, relative cost and when to use this connection')+
        '<p>Keep credentials in your harness. Names, options and arguments are stored locally in plain text.</p>')+
      (record.id?btn('removeRecord','Remove','','plain',`data-key="${key}" data-id="${record.id}"`):'')
    modal(title,body,type?'Save type':'Save connection','record',true)
  }
  const elapsed=r=>r.status==='running'?`<span data-start="${esc(r.started)}">${time((Date.now()-Date.parse(r.started))/1000)}</span>`:time(r.seconds)
  setInterval(()=>{
    for(const el of document.querySelectorAll('[data-start]')) el.textContent=time((Date.now()-Date.parse(el.dataset.start))/1000)
  },1000)
  const filtered=()=>list.filter(r=>Object.entries(filter).every(([k,v])=>!v || r[k]===v))
  const menu=(key,label)=>select(label,'filter-'+key,{'':'All',...Object.fromEntries([...new Set(list.map(r=>r[key]))].sort().map(v=>[v,key==='phase'?phases[v]||v:v]))},filter[key])
  function history(performance) {
    return `<div class="logfilters">${menu('type','Type')}${menu('connection','Connection')}${menu('phase','Task')}${menu('status','Status')}</div>
      <div id="results">${results(performance)}</div>`
  }
  function total(rows,key,format) {
    const known=count(rows,key)
    if(!known)return '—'
    return format(sum(rows,key))+(known<rows.length?`<small> ${known}/${rows.length} reported</small>`:'')
  }
  function results(performance) {
    const rows=filtered()
    if(!rows.length) return empty(list.length?'No calls match these filters.':'No spawns yet. Choose Spawn agent or start a plan to see each session here.')
    const totals=`<p class="summaryLine"><b>${rows.length} spawn${rows.length===1?'':'s'}</b><span>${total(rows,'tokens',number)} tokens</span>
      <span>${total(rows,'seconds',time)} agent time</span><span>${total(rows,'cost',usd)} estimated cost</span></p>`
    const foot=`<p>Missing values appear as a dash. Partial sums count reported calls only. Cost uses harness estimates or your connection rates in USD and may differ from your bill. Historical calls keep their original totals.</p>`
    if(performance)return totals+comparison(rows)+foot
    return totals+`<div class="panel spawnList"><div class="spawnRow legend"><span>Agent / task</span><span>Connection</span><span>Status</span><span>Time</span><span>Tokens</span></div>
     ${rows.map(r=>`<a class="spawnRow" href="#roles/log/${r.id}">
       <div class="spawnAgent">${face(r.name)}<div><strong>${esc(r.name)}</strong> · ${esc(r.type)}<small>${esc(phases[r.phase])} · ${esc(r.task)}</small></div></div>
       <div>${esc(r.connection)}<small>${r.demo?'Scripted':esc(r.actualModel||r.model)}</small></div>
       <div>${status(r)}<small>${esc([r.pending?'Waiting for you':r.waiting?'Waiting for slot':r.outcome,r.context?.warning?'Context warning':'',r.rating?r.rating+'/5':''].filter(Boolean).join(' · '))}</small></div>
       <span data-label="Time">${elapsed(r)}</span><span data-label="Tokens">${number(r.tokens)}</span></a>`).join('')}</div>`+foot
  }
  function comparison(rows) {
    const groups=new Map()
    for(const r of rows) {
      const key=JSON.stringify([r.phase,r.typeId||r.type,r.typeVersion,r.connectionId||r.connection,r.connectionVersion,r.actualModel||r.model,r.effort,r.execution,r.shell])
      if(!groups.has(key))groups.set(key,[])
      groups.get(key).push(r)
    }
    return `<div class="panel comparison">${[...groups.values()].map(group=>{
      const r=group[0], complete=group.filter(x=>x.status==='completed'), finished=group.filter(x=>x.status!=='running' && !x.legacy)
      const patches=group.filter(x=>x.phase==='work' && x.round===0 && x.outcome)
      const accepted=patches.filter(x=>['accepted','merged'].includes(x.outcome))
      const checks=group.filter(x=>['failed','passed'].includes(x.check))
      const ratings=count(group,'rating')
      const avgTokens=count(group,'tokens')?number(Math.round(sum(group,'tokens')/count(group,'tokens'))):'—'
      return `<article><div class="spread wrap"><b>${esc(roleLabel(r))} ${r.typeVersion?'· v'+r.typeVersion:''}</b> <small>${group.length} call${group.length===1?'':'s'}</small></div>
        <p>${esc(r.connection)} ${r.connectionVersion?'v'+r.connectionVersion:''} · ${r.demo?'Scripted':esc(r.actualModel||r.model)} · ${esc(r.effort||'Unknown effort')}${r.execution==='harness'?' · '+sessionKind(r):''}</p>
        <dl class="stats">${metric('Completed',finished.length?complete.length+'/'+finished.length:'—')}
        ${metric('Median time',time(median(group.map(x=>x.seconds))))}
        ${metric('Avg tokens',avgTokens)}
        ${metric('Your rating',ratings?(sum(group,'rating')/ratings).toFixed(1)+' / 5 ('+ratings+')':'—')}
        ${r.phase==='work'?metric('First pass',patches.length?accepted.length+'/'+patches.length:'—')+metric('Checks passed',checks.length?checks.filter(x=>x.check==='passed').length+'/'+checks.length:'—'):''}
        ${r.phase==='review'?metric('Findings',count(group,'findings')?sum(group,'findings'):'—'):''}
        ${metric('Total cost',total(group,'cost',usd))}</dl></article>`
    }).join('')}</div>
    <p>Compare similar tasks. Completed means the call returned a usable reply. First pass counts initial patches that cleared review without a repair, among recorded outcomes. Judge quality with the diff and your ratings. Different versions are kept separate.</p>`
  }

  function metric(label,content) {
    return `<div><dt>${label}</dt><dd>${content}</dd></div>`
  }
  function details(r) {
    const link=r.itemId?nav('item/'+r.itemId+'/activity','Request #'+r.itemId,'chat','subtle'):r.brief?nav('brief/'+r.brief,'Change Brief','book','subtle'):''
    return `<div class="spread">${nav('roles/log','Run log','back','subtle')}${link}</div>
      <div class="itemHead"><h1 class="spawnAgent">${face(r.name)}${esc(r.name)}</h1><div class="meta">${status(r)} ${esc([roleLabel(r),r.typeVersion?'v'+r.typeVersion:'',r.outcome,r.automatic?'Orchestrator selection':''].filter(Boolean).join(' · '))}</div></div>
      <h3>${esc(r.task)}</h3>${r.slice?`<p>${esc(r.slice)} · Round ${r.round+1}</p>`:''}
      <p>${esc(r.connection)} ${r.connectionVersion?'v'+r.connectionVersion:''} · ${esc(profile(r))}${r.demo?' · Simulation':''}
      ${r.actualModel?` · Reported model ${esc(r.actualModel)}`:''}</p>
      <small>${esc(new Date(r.started).toLocaleString())}${r.ended?' → '+esc(new Date(r.ended).toLocaleString()):''}</small>
      <dl class="stats">${metric('Elapsed',elapsed(r))}${metric('Input',number(r.input))}${metric('Output',number(r.output))}
      ${metric('Total tokens',number(r.tokens))}${metric('Cache read',number(r.cacheRead))}${metric('Cache write',number(r.cacheWrite))}${metric(r.estimatedCost?'Estimated USD':'Reported USD',usd(r.cost))}</dl>
      ${control.logs(r)}
      ${r.head?`<p>Started at <code>${esc(r.head)}</code></p>`:''}
      ${r.patch?`<p>Patch <code>${esc(r.patch)}</code> · Check ${esc(r.check||'pending')}</p>`:''}
      ${r.legacy?'<p>Imported call. Original instructions, outcome and token breakdown were not recorded.</p>':''}
      ${warn(r.error)}${r.status==='running' && r.phase==='task'?btn('stopTask','Cancel task','close'):''}
      ${r.reply?section('Reply')+`<pre>${esc(r.reply)}</pre>`:''}
      ${r.prompt?`<details><summary>Instructions and task</summary><pre>${esc(r.prompt)}</pre></details>`:''}
      ${r.status!=='running'?`<form id="rating">${section('Your assessment')}${idOf(r)}
        ${select('Quality','rating',{0:'Unrated',1:'1 · Unusable',2:'2 · Major rework',3:'3 · Useful with edits',4:'4 · Minor edits',5:'5 · Ready as delivered'},String(r.rating||0))}
        ${select('Observed outcome','feedback',{'':'No label',useful:'Useful result',caught:'Caught a real defect',noise:'False alarm',complex:'Unnecessary complexity',regression:'Introduced a regression'},r.feedback||'')}
        ${area('Notes','note',r.note,3,false,'What did it catch or miss?')}<button class="primary">Save assessment</button></form>`:''}`
  }
  function render(defaults) {
    const {param}=read()
    const sub=Object.hasOwn(tabs,param)?param:'log'
    if(detail)return details(detail)
    return heading('Agents',btn('dispatch','Spawn agent','add','primary'))+
      `<div class="tabs agentTabs">${Object.entries(tabs).map(([k,v])=>nav('roles/'+k,v,'',sub===k?'on':'')).join('')}</div>
       ${project().demo?warning():''}
       ${sub==='controls'?control.render():sub==='defaults'?defaults():sub==='connections'||sub==='types'?library(sub):history(sub==='performance')}`
  }
  function dispatchInfo(typeId,connectionId,overrides={}) {
    const type=byId('types',typeId), c=byId('connections',connectionId), config=project().config
    return `<p>${esc(type.instructions)}</p>
    ${control.selectParts(type.role,type.id,'spawn',overrides,false,c.tool)}
    ${type.role==='worker'?`<p>This queues a single slice for implementation and review. The worker gets a separate clone. A merge requires your decision.</p>
    <p>Orchestrator · ${esc(summary(config.planner))}<br>Reviewer · ${esc(summary(config.reviewer))}<br>Check · <code>${esc(JSON.stringify(config.check))}</code><br>Automatic fixes · ${config.repairs}</p>`:
    '<p>One read-only task. Its reply will appear in the run log.</p>'}
    ${c.tool==='custom'?warn('Custom executable runs offline in the local sandbox. '+c.program):''}`
  }
  function namePicker() {
    const names=turkishNames.toSorted(new Intl.Collator('tr').compare)
    return `<label>Agent name<span class="namePicker"><select name="agentName">
      <option value="">Automatic</option>
      ${names.map(name=>`<option>${esc(name)}</option>`).join('')}
    </select></span></label>`
  }
  async function action(el) {
    const {do:op,key,id}=el.dataset
    if(op==='codexLogin') {await api(op);return refresh()}
    if(op==='refreshModels')return picker.refresh(true)
    if(op==='setupModel')return editRecord('connections',picker.setup(el.dataset.tool))
    if(op==='upgradeModel') {
      const record=byId('connections',id)
      return editRecord('connections',picker.upgrade(record,el.dataset.model),record)
    }
    if(['permission','control','verifyImage','sandboxTest','sandboxProbe'].includes(op))return control.action(el)
    if(op==='record'||op==='copyRecord') {
      const record={...byId(key,id)}
      if(op==='copyRecord') {delete record.id;record.name+=' copy'}
      return editRecord(key,record)
    }
    if(op==='removeRecord')return modal('Remove from library?',versions()+`<input type="hidden" name="key" value="${key}"><input type="hidden" name="id" value="${id}"><p>Remove ${esc(byId(key,id).name)} from future choices? Previous runs and approved work keep their original settings.</p>`,'Remove','removeRecord')
    if(op==='dispatch') {
      const p=project(),r=p.config.reader
      const allowed=lib().types.filter(t=>!p.demo || t.role!=='worker')
      return modal('Spawn agent',versions()+
        `<div class="pair">${select('Agent type','typeId',entries(allowed,t=>t.name+' · '+slots[t.role]),r.typeId)}
        ${select('Connection','connectionId',connections(),r.connectionId)}</div>
        <div class="pair">${namePicker()}${field('Task name','title','','Check date handling')}</div>
        <small>If the name is in use when work starts, HATT picks another.</small>
        ${area('Task and acceptance criteria','task','',4,true,'What should this agent investigate or deliver?')}
        <div id="dispatchInfo">${dispatchInfo(r.typeId,r.connectionId)}</div>${warning()}`,'Spawn agent','dispatch',true)
    }
    if(op==='stopTask'){await api(op,{id:detail.id});await refresh()}
  }
  async function submit(form) {
    const op=form.getAttribute('id'), record=Object.fromEntries(new FormData(form))
    if(op==='policy')await control.save(form)
    else if(op==='record'||op==='removeRecord') {
      if(record.modelChoice!=null && record.modelChoice!==':manual')record.model=record.modelChoice
      if(record.tool==='custom') {
        try { record.args=JSON.parse(record.args) } catch { throw Error('Arguments must be a JSON array of strings.') }
      }
      await api('library',{version:+record.version,key:record.key,record,remove:op==='removeRecord'})
      notice(op==='record'?'Library updated':'Removed from library')
    } else if(op==='dispatch') {
      const out=await api('dispatch',{...record,version:+record.version,overrides:control.parts(new FormData(form),'spawn')})
      document.querySelector('dialog').close()
      filter={}
      return go(out.item?'item/'+out.item+'/activity':'roles/log')
    } else if(op==='rating') {
      await api('rate',{id:+record.id,rating:+record.rating,note:record.note,feedback:record.feedback})
      notice('Assessment saved')
    }
    document.querySelector('dialog').close()
    await refresh()
  }
  function change(el) {
    control.change(el)
    if(el.name==='agentName') {
      el.parentElement.querySelector('.portrait')?.remove()
      el.insertAdjacentHTML('beforebegin',face(el.value))
    }
    const assignment=el.closest('.assignment')
    if(assignment && el.name) {
      const role=assignment.dataset.role
      const data=new FormData(el.form)
      const picker=assignment.querySelector('.controlsPicker')
      const open=picker.querySelector('details').open
      const auto=data.has(role+'Auto')
      picker.innerHTML=control.selectParts(role,data.get(role+'Type'),role,control.parts(data,role),auto,auto?undefined:byId('connections',data.get(role+'Connection'))?.tool)
      picker.querySelector('details').open=open
    }
    if(el.name.startsWith('filter-')) {
      filter[el.name.slice(7)]=el.value
      document.querySelector('#results').innerHTML=results(read().param==='performance')
    }
    if(el.name.endsWith('Auto')) {
      const row=el.closest('.assignment')
      row.querySelector('.manual').hidden=el.checked
      row.querySelector('.auto').hidden=!el.checked
    }
    picker.change(el)
    if(el.form?.id==='dispatch' && (['typeId','connectionId'].includes(el.name)||el.name.startsWith('spawn-'))) {
      const info=document.querySelector('#dispatchInfo')
      const open=info.querySelector('details').open
      const overrides=el.name==='typeId'?{}:control.parts(new FormData(el.form),'spawn')
      info.innerHTML=dispatchInfo(chosen(el.form,'typeId'),chosen(el.form,'connectionId'),overrides)
      info.querySelector('details').open=open
    }
  }
  async function load() {
    const {p,param,tab}=read()
    if(projectId!==p.id){filter={};projectId=p.id}
    detail=null
    if(param==='log' && tab)detail=await api('spawn',{id:Number(tab)})
    else if(!param || ['log','performance'].includes(param))list=await api('spawns')
  }
  return {assignments,summary,routes,consent,render,action,submit,change,load,models:picker.refresh,approvals:control.approvals}
}
