import {icon} from './icons.js'
import {face} from './art.js'
import {createAgents} from './roster.js'
import {trialInput} from './workflow-trials.js'
import {filterCorrections} from './corrections.js'
import {createOverview,revisionReasons} from './overview.js'
import {createWorkspace} from './workspace.js'
import {checkStatus,createEvidence,currentReview,matchesRevision,matchesRun,mergePreview,reviewEvent} from './evidence.js'
import {renderTestResults} from './test-results.js'
import {archivedCriteria,criterionInput,linkCriterion,renderCriteria} from './criteria.js'
import {createAnnotations} from './annotations.js'
import {renderShipmentEvidence} from './shipment.js'
import {renderReturnBrief} from './return-brief.js'
import {createExplore} from './explore.js'
import {createHandoff} from './github-handoff.js'
import {createPlaytests} from './playtests.js'
import {createDecisions} from './decisions.js'
import {createWitness} from './witness.js'

const $ = selector => document.querySelector(selector)
const app = $('#app'), dialog = $('dialog')
const esc = value => String(value ?? '').replace(/[&<>"']/g, c => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
})[c]).replace(/[\u202a-\u202e\u2066-\u2069]/gi, c => '[U+' + c.charCodeAt(0).toString(16) + ']')
const short = sha => sha?.slice(0,8) || ''
const age = time => {
  const s = Math.max(0, (Date.now()-Date.parse(time))/1000)
  return s < 60 ? 'Just now' : s < 3600 ? Math.floor(s/60)+'m ago' : s < 86400 ? Math.floor(s/3600)+'h ago' : new Date(time).toLocaleDateString()
}
const when = t => `<time title="${esc(new Date(t).toLocaleString())}">${age(t)}</time>`
const labels = {board:'Board',chat:'Conversations',routes:'Routes',time:'Timeline',tests:'Tests',overview:'All projects',desk:'Decisions',work:'All work',explore:'Explore',catch:'Catch Up',roles:'Agents',learning:'Learning',usage:'Subscriptions'}
const desktop=window.__TAURI__?.core
let testData, annotationData, shipmentData, revisionData, returnData, exploreData
app.classList.toggle('compact',localStorage.getItem('hatt-compact')==='yes')
const roles = {planner:'Orchestrator',worker:'Implementer',reviewer:'Reviewer',reader:'Analyst',check:'Local check',owner:'You',system:'Run queue'}
const states = {
  inbox:['Triage','inbox','blue'],plan:['Approve plan','plan','amber'],blocked:['Resolve issue','alert','red'],
  ready:['Review merge','merge','green'],running:['In progress','running','blue'],planning:['Planning','running','blue'],
  queued:['Queued','queued','gray'],merging:['Merging','merge','blue'],shipped:['Shipped','check','green'],cancelled:['Closed','close','gray']
}
const deciding = ['blocked','ready','plan','inbox']
const active = ['planning','running','merging','queued']
const tag = status => `<span class="tag ${states[status][2]}">${icon(states[status][1],15)}${states[status][0]}</span>`
const btn = (action, text, glyph, cls = '', data = '') => `<button type="button" class="${cls}" data-do="${action}" ${data}>${glyph ? icon(glyph) : ''}${esc(text)}</button>`
const nav = (dest, text, glyph, cls='') => `<a href="#${dest}" class="${cls}">${glyph ? icon(glyph) : ''}${esc(text)}</a>`
const field = (caption, name, value='', placeholder='', required=true) =>
  `<label>${esc(caption)}<input name="${name}" value="${esc(value)}" placeholder="${esc(placeholder)}" ${required?'required':''}></label>`
const area = (caption,name,value='',rows=4,required=true,placeholder='') =>
  `<label>${esc(caption)}<textarea rows="${rows}" name="${name}" placeholder="${esc(placeholder)}" ${required?'required':''}>${esc(value)}</textarea></label>`
const options = (values, current) => Object.entries(values).map(([value,label]) =>
  `<option value="${esc(value)}" ${current===value?'selected':''}>${esc(label)}</option>`).join('')
const select = (label,name,values,selected) => `<label>${esc(label)}<select name="${name}">${options(values,selected)}</select></label>`
const section = (title, extra='') => `<div class="section"><h2>${esc(title)}</h2>${extra}</div>`
const empty = text => `<p class="empty">${esc(text)}</p>`
const warn = message => message ? `<p class="warn">${esc(message)}</p>` : ''
const repoId = () => localStorage.getItem('hatt-project') || undefined
let state, p, page, param, hist, log = [], query = '', filter = 'open', workQuery = '', tab = ''
let toastTimer, busy=false, loading=0, pollTimer
const api = async (action, data={}) => {
  if(desktop) {
    try { return await desktop.invoke('desk',{input:{action,project:p?.id||repoId(),...data}}) }
    catch(error) { throw Error(String(error)) }
  }
  const response = await fetch('/api', {method:'POST', headers:{'Content-Type':'application/json','X-Hatt':$('meta[name=hatt]').content},
    body:JSON.stringify({action, project:p?.id || repoId(), ...data})})
  const value = await response.json()
  if (!response.ok) throw Error(value.error)
  return value
}

function notice(message, error=false) {
  clearTimeout(toastTimer)
  const el = $('#toast')
  el.textContent = message
  el.hidden=false
  el.className = error?'failure':''
  toastTimer=setTimeout(()=>el.hidden=true,error?10000:4200)
}
function modal(title, body, submit='', name='', large=false) {
  dialog.innerHTML = `<form id="${name}"><header><h2 id="dialog-title">${esc(title)}</h2>${btn('close','','close','plain','aria-label="Close"')}</header>
    <div class="fields">${body}<p class="warn" role="alert" hidden></p></div>
    ${submit ? `<footer>${btn('close','Cancel')}<button class="primary">${esc(submit)}</button></footer>` : ''}</form>`
  dialog.className = large?'large':''
  dialog.showModal()
}
const roster=createAgents({esc,nav,btn,section,field,area,select,when,empty,modal,notice,api,read:()=>({p,state,param,tab}),go,refresh,heading,warn})
const decisions=createDecisions({esc,btn,modal,api,notice,go,nav})
const handoff=createHandoff({api,btn,modal,area,esc,dialog,
  read:()=>({project:p.id,item:current(),route:location.hash,version:loading})})
const globalView=createOverview({esc,nav,btn,section,area,select,when,empty,modal,notice,api,read:()=>({p,state}),go,refresh,heading,warn,decisions})
function go(route) {
  if (location.hash !== '#'+route) location.hash=route
  else return refresh()
}
function newAction() {
  return p.demo ? btn('connect','Connect project','add','primary') : btn('new','New request','add','primary')
}
const workspace=createWorkspace({esc,btn,nav,tag,api,empty,refresh,read:()=>({state,p,page,param}),decisions})
const explore=createExplore({esc,btn,nav,heading,section,when,empty,area,field,modal})
const evidence=createEvidence({esc,btn,nav,short})
const playtests=createPlaytests({esc,short,when,nav,btn,field,area,select,modal,api,notice})
const annotations=createAnnotations({esc,btn,area,section,modal,api,refresh,notice,nav,
  read:()=>({p,item:current(),tab})})
const witness=createWitness({esc,api,isCurrent:id=>location.hash.split('/')[0]==='#tests'&&p?.id===id&&(!repoId()||repoId()===id)})
function shell(body) {
  const selected=page==='item'?'chat':page==='brief'?'catch':page
  const all=['overview','learning','usage'].includes(page)||(['board','routes','time'].includes(page)&&!param)
  const sample=page==='learning'?globalView.learningSample():all?state.projects.every(g=>g.demo):p.demo
  const routeFor=id=>['routes','time'].includes(id)?id+(page==='item'||(['time','routes'].includes(page)&&param)?'/'+param:all?'':'/project'):id
  const links=[['board','board'],['chat','chat'],['routes','branch'],['time','time'],['tests','tests'],['roles','roles'],['catch','book'],
    ['overview','overview'],['desk','desk'],['learning','learning'],['usage','usage']]
  const total=state.projects.reduce((n,g)=>n+g.waiting,0)
  app.innerHTML=`<aside>
    <div class="brand"><a href="#board"><img src="/logo.svg" width="105" height="27" alt="HATT"></a><button data-do="collapse" class="plain" aria-label="Toggle sidebar">${icon('panel')}</button></div>
    <nav>${links.map(([id,glyph])=>`<a ${selected===id?'class="selected" aria-current="page"':''} href="#${routeFor(id)}" title="${labels[id]}">${icon(glyph,19)}<span>${labels[id]}</span>${id==='board'&&total?`<small>${total}</small>`:''}</a>`).join('')}</nav>
    <div class="projectShortcuts"><b>Projects</b>${state.projects.map(g=>btn('switch',g.name,'folder',!all&&g.id===p.id?'selected':'',`data-route="${page==='tests'?'tests':'board/project'}" data-id="${g.id}" title="${esc(g.name)}"`)).join('')}</div>
    <div class="sideFoot">${btn('connect','Connect project','add','plain','title="Connect project"')}${desktop?btn('quit','Quit HATT','quit','plain','title="Quit HATT"'):''}
    <div><span class="dot"></span>${desktop?'Local desktop':'Local workspace'}</div></div>
    </aside>
    <main>
    <header class="top">${btn('menu','','menu','plain mobile','aria-label="Navigation"')}
    <button class="plain selector" data-do="projects">${icon('folder')}<b>${all?'All projects':esc(p.name)}</b>${icon('down',14)}</button>
    ${icon('next',14)}<span>${labels[selected]}</span>
    ${sample?'<span class="sample">Sample</span>':''}
    <div class="spacer"></div>${btn('search','','search','plain','aria-label="Search work and commits"')}${workspace.meters(state.usage)}</header>
    <div class="content page-${page}">${!['desk','overview'].includes(page)?`<div id="approvals" class="panel" ${state.pending.length?'':'hidden'}>${roster.approvals()}</div>`:''}${body}</div></main>`
  workspace.position()
  if(page==='tests')witness.mount($('#witness'),p)
  if(page==='item'&&tab==='tests')evidence.display()
  document.title=`${labels[selected]} · ${all?'HATT':p.name+' · HATT'}`
}
function heading(title, action = newAction()) {
  return `<div class="heading"><h1>${esc(title)}</h1>${action}</div>`
}
function decision(item) {
  const {status, title, id, kind} = item
  return `<article class="decision"><a href="#item/${id}"><div class="spread"><span class="meta">${tag(status)}<span>#${id} · ${kind}</span></span>${when(item.updated)}</div>
  <div class="rowTitle"><strong>${esc(title)}</strong>${icon('next',20)}</div></a>
  ${decisions.summary(item.decision,p.id,id)}</article>`
}
function queue() {
  const jobs = p.items.filter(i=>active.includes(i.status))
  const focus = jobs.find(i=>i.status!=='queued') || p.items.find(i=>i.status==='ready' || i.status==='blocked')
  const mode = p.mode
  const stage = focus?.stage
  const step = !focus ? -1 : focus.status==='ready' ? 4 : focus.status==='blocked' ? -1 :
    stage.includes('review') || stage.includes('findings') ? 3 : stage.includes('check') ? 2 : focus.status==='planning'?0:1
  const trailing = jobs.filter(i=>i!==focus)
  return `<div class="queue">${section('Run queue', `<span class="mode ${mode}"><i></i>${{active:'Active',paused:'Paused',draining:'Draining'}[mode]}</span>`)}
    <div class="panel">
    ${focus?`<a href="#item/${focus.id}" class="focus"><div class="meta">${icon('branch',15)} #${focus.id} · ${esc(focus.kind)}</div><strong>${esc(focus.title)}</strong></a>
    ${step<0 ? warn(focus.decision?.title || 'Run stopped. Resolve the issue to continue.') : `<ol class="steps">${['Plan','Implementation','Local checks','Independent reviews','Your merge'].map((s,i)=>{
      const missing = i===2 && focus.run?.checks.at(-1)?.status==='missing'
      return `<li class="${missing?'missing':i<step?'done':i===step?'current':''}"><i>${missing?'!':i<step?icon('check',12):''}</i>${s}${i===3 && focus.run?.round ? `<small>${focus.run.round} fix${focus.run.round===1?'':'es'}</small>`:''}</li>`
    }).join('')}</ol>`}
    ${focus.status==='running'?`<p class="live">${esc(stage)}</p>`:''}`:empty('No active run. Approve a plan to start a worker.')}
    ${trailing.map(i=>nav('item/'+i.id,'#'+i.id+'  '+i.title,'queued','queued')+
      decisions.summary(i.decision,p.id,i.id,{primary:false})).join('')}
    <div class="controls">${mode==='active'?btn('paused','Pause','pause','small')+btn('draining','Drain','queued','small'):btn('active','Resume','running','small')}${btn('guide','','book','plain','aria-label="How the queue works" title="How the queue works"')}</div>
    </div>
    ${mode!=='active'?`<p>${mode==='paused'?'Running calls finish. The next step waits for Resume.':'Current slice can finish. New slices wait for Resume.'}</p>`:''}
    ${p.demo?`<div class="demo"><b>${icon('code',18)} Sample workspace</b><p>Daybook uses scripted agents, real Git commits and local tests. Try a merge here without using model credits.</p>${btn('connect','Use your repository','folder','plain')}</div>`: team()}
  </div>`
}
function team() {
  return section('Agents',nav('roles/log','Run log','','subtle')) + Object.keys(p.config).filter(k=>roles[k]).map(k=>
    `<div class="spread role"><span>${roles[k]}</span><b>${esc(roster.summary(p.config[k]))}</b></div>`).join('')
}
function activity() {
  const events = p.items.flatMap(i=>i.events.map(e=>({...e,item:i}))).sort((a,b)=>b.time.localeCompare(a.time)).slice(0,5)
  return `${section('Recent activity',nav('work','All work','next','subtle reverse'))}
  ${events.map(e=>`<a class="activity" href="#item/${e.item.id}/activity">${face(e.agent)||icon(e.role==='check'?'check':e.role==='owner'?'chat':'chip',16)}
    <span><b>${esc(e.agent || roles[e.role])}</b> ${esc(['failed','cancelled'].includes(e.status)?e.status:e.phase==='route'?'selected agents':e.phase==='review'? 'submitted a review' : e.phase==='work'?'finished a patch':e.phase==='reconcile'?'assessed findings':e.phase==='plan'?'drafted a plan':e.role==='check'?e.status:e.text)}</span>
    <small>#${e.item.id}</small>${when(e.time)}</a>`).join('') || empty('Activity will appear here when you plan your first request.')}`
}
function dashboard() {
  const list=deciding.flatMap(s=>p.items.filter(i=>i.status===s))
    .concat(p.items.filter(i=>i.status==='shipped' && i.tryout?.status==='pending'))
  return `${heading('Decisions')}${decisions.limits(state.providerLimits)}
    <div class="columns"><section>${state.pending.length?section('Permission requests',`<span class="count">${state.pending.length}</span>`)+
      '<div class="panel">'+roster.approvals()+'</div>':''}
    ${section('Waiting for you',`<span class="count">${list.length}</span>`)}
    <div class="panel">${list.map(decision).join('') || empty(p.items.length?'All caught up. Check the run queue or review committed changes in Catch Up.':'Capture your first idea, feature or bug with New request.')}</div>
    </section>${queue()}<section class="recent">${activity()}</section></div>`
}
function workRows() {
  const items = [...p.items].reverse().filter(i=>(filter==='all' || (filter==='open'?!['shipped','cancelled'].includes(i.status):i.status===filter))
    && [i.title,i.details,i.design,i.kind,'#'+i.id,...i.slices.map(s=>s.title)].join(' ').toLowerCase().includes(workQuery.toLowerCase()))
  return items.map(i=>`<a class="workrow" href="#item/${i.id}"><small>#${i.id}</small><strong>${esc(i.title)}</strong><small>${i.kind}</small>${tag(i.status)}${when(i.updated)}</a>`).join('') || empty('No work matches this view.')
}
function work() {
  const actions=`<div class="actions">${p.demo?'':nav('explore','Explore','idea','subtle')}${newAction()}</div>`
  return `${heading('All work',actions)}<div class="filters">${['open','shipped','cancelled','all'].map(f=>
    btn('filter',f==='cancelled'?'Closed':f[0].toUpperCase()+f.slice(1),null,f===filter?'selected':'plain',`data-filter="${f}"`)).join('')}
    <input id="filter" type="search" aria-label="Filter work" value="${esc(workQuery)}" placeholder="Filter work"></div>
    <div id="rows" class="panel">${workRows()}</div>`
}
function agents() {
  return roster.render(()=>`<form id="settings"><fieldset>${section('Assignments for '+p.name)}
  <p>Use these defaults or override them when starting work. Approved runs keep their original settings.</p>
  ${roster.assignments(['planner','worker','reviewer','reader'])}
  ${section('Review and routing')}
  <label class="accept"><input name="learn" type="checkbox" ${p.config.learn!==false?'checked':''}>Use outcomes from comparable real tasks to inform automatic selection</label>
  <p>Only aggregate outcomes, including average ratings, for approved types and connections enter selection. At least three comparable sessions are required. Your written feedback stays local.</p>
  ${area('Project decisions · one approved rule per line','decisions',p.config.decisions,4,false,'Keep all persistence behind the existing repository interface.')}
  <p>Reviewers must cite a matching rule to request an automatic architecture repair. Unresolved architecture or product choices return to you.</p>
  ${section('Run limits')}<div class="pair">${select('Maximum automatic fixes','repairs',['0','1','2'],String(p.config.repairs))}
  <label>Minutes per call or check<input name="minutes" type="number" min="1" max="60" required value="${p.config.minutes}"></label></div>
  <fieldset ${p.demo?'disabled':''}>${section('Local verification')}${field('Required check as a JSON argument list','check',JSON.stringify(p.config.check),'["cargo","test","--locked"]')}
  <p>Use an executable and arguments, for example <code>["cargo","test"]</code>. Checks run offline in the chosen Docker image or a disposable local sandbox. Use [] to require a manual acknowledgment. Remote CI is unknown.</p>
  ${section('Obsidian')}${field('Project notes folder','vault',p.config.vault,'Absolute folder path',false)}
  <p>Import a Markdown note when creating a request or save a plan as a new draft. Existing notes are never replaced.</p>
  </fieldset><button class="primary">Save settings</button></fieldset></form>`)
}

const current = () => p.items.find(i=>i.id===Number(param))
const currentBrief = () => hist?.briefs.find(b=>b.id===param)
function author(event) {
  if (!event?.spawnId || !event.agent) return ''
  return `<a class="author" href="#roles/log/${event.spawnId}">${face(event.agent)}${esc(event.agent)}</a>`
}
function formatEvent(e) {
  let text = e.reply || e.text
  try {
    const obj = JSON.parse(e.text)
    if (obj.summary) text = [obj.verdict.toUpperCase(),obj.summary,...obj.findings.map(f=>typeof f==='string'?f:[f.kind,f.path,f.claim,f.evidence,f.remedy].join(' · ')),...(obj.followups||[]).map(v=>'Follow-up · '+v)].join('\n')
    if (obj.decision) text = [obj.reason,obj.instructions].join('\n')
  } catch { /* plain text */ }
  return `<article class="message"><div class="meta">${author(e)}<b>${esc(roles[e.role])}</b> ${esc(e.phase)} ${e.head?`<code>${short(e.head)}</code>`:''} ${when(e.time)}</div>
    <div class="prose">${esc(text)}</div>
    ${e.model?`<small>${esc(e.model)} · ${e.seconds.toFixed(1)}s · ${e.tokens==null?'Tokens unknown':e.tokens+' tokens'} · ${e.cost==null?'Cost unknown':'$'+Number(e.cost).toFixed(3)}</small>`:''}</article>`
}
function runEvidence(i) {
  const r=i.run
  if (!r) return ''
  const {check:latest,reviews,missing}=currentReview(r)
  return `${evidence.revision(p,i,revisionData)}
    ${section('Review evidence')}<div class="meta"><code>${short(r.base)}..${short(r.head)}</code> into ${esc(r.branch)} · ${r.round} of ${r.limit??i.config.repairs} fixes</div>
    ${reviews.map(v=>`<article class="message"><div class="meta">
      ${author(reviewEvent(i.events,v))}<b>${roles[v.role]}</b>
      <span class="tag ${v.verdict==='approve'?'green':'red'}">${v.verdict==='approve'?'Approved':'Changes requested'}</span></div>
      <p>${esc(v.summary)}</p>${v.findings.map(f=>warn(f)).join('')}</article>`).join('')}
    ${missing.map(role=>`<p>${roles[role]} · No verdict for this commit</p>`).join('')}
    ${latest ? `<details><summary>Local check · ${esc(checkStatus(latest))}${latest.seconds==null?'':' · '+latest.seconds.toFixed(1)+'s'} · ${short(latest.head)}</summary><pre>${esc(latest.output)}</pre></details>`:'<p>Local check · No result for this commit</p>'}
    <p>Remote CI unknown. ${i.config.check.length?'Required command on this run':'No local check configured.'}</p>
    ${i.config.check.length?`<code>${esc(JSON.stringify(i.config.check))}</code>`:''}
    <p class="path">Worker clone<br>${esc(r.dir)}</p>${globalView.rounds(i)}`
}
function itemPage(i) {
  const editable = ['plan','inbox'].includes(i.status)
  const calls = i.events.filter(e=>e.model)
  const actions = [
    i.status==='inbox' && btn('plan','Draft plan','plan','primary'),
    i.status==='plan' && btn('approve','Approve & queue','running','primary'),
    editable && !p.demo && btn('edit',i.design?'Edit plan':'Plan manually','edit'),
    i.status==='ready' && btn('merge','Review & merge','merge','primary'),
    i.status==='ready' && !p.demo && btn('githubHandoff','GitHub handoff'),
    i.reviewRetryView?.token && btn('retryReview','Retry independent review','running','primary'),
    i.decision?.canResolveReview &&
      btn('resolveReview',i.status==='ready'?'Request revision':'Give a decision','chat',i.status==='ready'?'':'primary'),
    i.status==='shipped' && nav('item/'+i.id+'/playtests',i.tryout?.status==='pending'?'Record playtest':'Playtest checklist','edit','button'),
    ['ready','blocked'].includes(i.status) && btn('retry','Start fresh run','running'),
    i.status==='cancelled' && (i.slices.some(s=>s.shipped)?btn('retry','Resume remaining slices','running'):btn('reopen','Reopen')),
    !['merging','shipped','cancelled'].includes(i.status) && btn('cancel',active.includes(i.status)?'Cancel':'Close request',null,'plain')
  ].filter(Boolean).join('')
  const panes={activity:'Discussion',plan:'Request & plan',...(i.run?{review:'Reviews',diff:'Changes',tests:'Tests'}:{})}
  if(i.slices.some(s=>s.shipped))panes.playtests='Playtests'
  if(i.annotations?.some(n=>n.anchor.kind==='diff')) panes.diff='Changes'
  if (!Object.hasOwn(panes,tab))tab=editable?'plan':'activity'
  const discussion=`${calls.length?`<p class="threadCost">${calls.length} agent calls · ${calls.some(e=>e.tokens==null)?'Incomplete token data':calls.reduce((n,e)=>n+e.tokens,0)+' reported tokens'} · ${calls.some(e=>e.cost==null)?'Cost unknown':'$'+calls.reduce((n,e)=>n+e.cost,0).toFixed(3)}</p>`:''}
    ${i.events.map(formatEvent).join('')||empty('No discussion yet. Start from Request & plan.')}
    <div class="actions">${editable&&!p.demo?btn('discuss','Discuss & revise','chat'):''}
    ${i.run?.head?nav('item/'+i.id+'/tests','Inspect tests','meter','button'):''}
    ${calls.length?nav('routes/'+i.id,'Routes','branch','button')+nav('time/'+i.id,'Timeline','time','button'):''}</div>`
  const plan = tab!=='plan'?'':`<div class="prose">${esc(i.details || i.title)}</div>
    ${i.explorationId?nav('explore/'+i.explorationId,'View exploration','idea','subtle'):''}
    ${annotations.renderPlan(annotationData,{
      exportButton:!p.demo && p.config.vault && i.slices.length ? btn('export','Save to Obsidian','book','small'):'',
      inspectSlice:index=>{
        const saved=i.slices[index]?.shipped
        if(!saved)return ''
        const data=`data-index="${index}"`
        return `<div class="actions">${btn('inspect','Inspect '+short(saved.head),'catch','small',data)}
          ${!p.demo && saved.evidence?btn('githubHandoff','GitHub handoff','','small',data):''}</div>`
      }
    })}
    ${archivedCriteria(i.criteriaView?.archived,{esc,short})}
    ${editable && !p.demo?section('Discuss with the orchestrator')+i.events.filter(e=>e.reply||e.role==='owner').map(formatEvent).join('')+btn('discuss','Discuss & revise','chat'):''}`
  return `<div class="threadLayout">${workspace.threadList(i)}<div class="threadBody">
    <div class="itemHead">${nav('board','Board','back','subtle')}<h1>${esc(i.title)}</h1>
    <div class="meta">${tag(i.status)} #${i.id} · ${i.kind} ${i.status==='running'?'· '+esc(i.stage):''}</div>
    <div class="actions">${actions}</div></div>${warn(i.error)}
    ${['blocked','queued'].includes(i.status)?decisions.summary(i.decision,p.id,i.id,{primary:!i.reviewRetryView?.token}):''}
    ${i.reviewRetryView?.reason && !i.decision?.reason?.includes(i.reviewRetryView.reason)?`<p class="info">${esc(i.reviewRetryView.reason)}</p>`:''}
    ${i.origin?nav('item/'+i.origin.item+'/'+(i.origin.playtest?'playtests':i.origin.annotation?.kind||(i.origin.head?'review':'plan')),'Follow-up from #'+i.origin.item+(i.origin.head?' · '+short(i.origin.head):''),'branch','subtle'):''}
    ${i.origin?.diagnostic?.route?nav(i.origin.diagnostic.route,i.origin.diagnostic.attempt?'Open original attempt':'Open original request','next','small'):''}
    ${i.tryout?`<p class="info">${nav('item/'+i.id+'/playtests','Playtest · '+i.tryout.status,'','subtle')} ${esc(i.tryout.note)} ${i.tryout.follow?nav('item/'+i.tryout.follow,'Follow-up #'+i.tryout.follow,'next','subtle'):''}</p>`:''}
    ${p.mode!=='active'?`<p class="info">Queue ${p.mode}. ${btn('active','Resume','running','small')}</p>`:''}
    <div class="tabs">${Object.entries(panes).map(([k,v])=>nav('item/'+i.id+'/'+k,v,'',tab===k?'on':'')).join('')}</div>
    <div class="reading">${tab==='review'?runEvidence(i):tab==='activity'?discussion:tab==='diff'?annotations.renderDiff(annotationData)+(i.run?nav('item/'+i.id+'/tests','Inspect tests','meter','subtle'):''):tab==='tests'?evidence.render(i,testData):tab==='playtests'?playtests.render(i):plan}</div></div></div>`
}

function questions() {
  const open = hist.questions.filter(q=>q.status==='open')
  return open.length ? section('Open questions',`<span class="count">${open.length}</span>`) + open.map(q=>
    `<article><b>${esc(q.text)}</b><p>${q.anchors.map(a=>`<code>${esc(a.path)}${a.lines?':'+a.lines.join('-'):''} @ ${short(a.commit)}</code>`).join(' · ')}</p>
    ${warn(q.unavailable?.join('\n'))}<div class="actions">${nav('brief/'+q.brief,'Original brief','book','subtle')}
    ${btn('resolve','Resolve','check','small',`data-id="${q.id}"`)}</div></article>`).join('') : ''
}
function briefLink(b) {
  return `<a href="#brief/${b.id}" class="commit"><code>${short(b.head)}</code><b>${esc(b.groups[0]?.title || 'No changes')}</b><small>${b.groups.filter(g=>g.understood).length}/${b.groups.length} understood${b.mode==='factual'?'':' · Assisted'}</small>${icon('next',15)}</a>`
}
function history() {
  if(param==='return')return heading('Return brief',nav('catch','Catch Up','back','subtle'))+
    renderReturnBrief(returnData,{esc,short,when,nav})
  const cp=hist.checkout.checkpoint
  const deferred=hist.briefs.filter(b=>p.deferred.includes(b.id))
  return `${heading('Catch Up',btn('compare','Compare revisions','branch','primary'))}
    <div class="spread wrap"><div class="meta">${icon('check')} ${cp?'Understood through '+short(cp):'No checkpoint yet'}</div>
      <div class="actions">${nav('catch/return','Return brief','book','button')}${cp?btn('latest','Since checkpoint','catch'):''}</div></div>
    ${questions()}${deferred.length?section('Deferred')+deferred.map(briefLink).join(''):''}
    ${hist.briefs.length?section('Change Briefs')+`<div class="scroll">${hist.briefs.slice().reverse().map(briefLink).join('')}</div>`:''}
    ${section('Committed changes',p.demo?'':btn('pr','Merged PR','merge','small'))}
    <form id="commitSearch" class="actions"><input name="query" type="search" placeholder="Search commit messages or #PR" aria-label="Search commits" value="${esc(query)}"><button>Search</button></form>
    ${log.map(c=>`<button class="commit" data-do="commit" data-head="${c.head}" ${!c.base?'disabled':''}><code>${short(c.head)}</code><b>${esc(c.title)}</b><small>${c.base?esc(c.date):'Root commit'}</small>${icon('next',15)}</button>`).join('')||empty('No matching commits.') }
    <p>Up to 60 local commits on HEAD. Select one to compare with its first parent.</p>`
}
function briefPage(b) {
  const reading=p.readings.findLast(r=>r.id===b.id)
  const answers=p.readings.filter(r=>r.answer && (r.id===b.id || r.result===b.id))
  return `${nav('catch','Catch Up','back','subtle')}${heading('Change Brief',btn('defer',p.deferred.includes(b.id)?'Remove deferral':'Defer','clock'))}
    <div class="meta"><code>${short(b.base)}..${short(b.head)}</code> ${b.mode==='factual'?'Factual':'Model interpretation'} · ${b.coverage} · ${b.total_paths} paths</div>
    ${renderShipmentEvidence(shipmentData,{esc,short,btn,nav,when})}
    <p>${b.advance.eligible?'Mark each group when you understand it. This never approves a merge.':esc(b.advance.reason)} ${hist.checkout.checkpoint?'Checkpoint '+short(hist.checkout.checkpoint):''}</p>
    ${warn(b.omitted_paths?b.omitted_paths+' paths omitted.':'')}
    <div class="actions"><a href="/brief/${b.id}" class="button" target="_blank" rel="noopener">${icon('link')}Full evidence</a>
    ${reading?.result?nav('brief/'+reading.result,'View assisted brief','book','button'):''}
    ${reading?.pending?btn('stopReader','Stop analysis','close'):
      b.groups.length && (!p.demo || (b.mode==='factual' && !reading?.result && b.head===hist.briefs[0].head))?btn('explain',p.demo?'Sample explanation':'Ask the analyst','chip'):''}</div>
    ${warn(reading?.error)}${reading?.pending?'<p>Checking the analyst’s explanation against committed lines…</p>':''}
    ${answers.map(a=>`<article><b>${esc(a.question)}</b><p class="prose">${esc(a.answer)}</p>
      ${a.result!==b.id?nav('brief/'+a.result,'Inspect the cited groups','book','subtle'):''}</article>`).join('')}
    <p>Anchors locate code and tests. Test outcomes require separate evidence.</p>
    ${b.groups.map((g,index)=>`<article><h3>${esc(g.title)}</h3>
      ${g.claims?`<p><b>Before</b> ${esc(g.claims.before)}</p><p><b>After</b> ${esc(g.claims.after)}</p>`:''}
      ${g.anchors.map((a,j)=>`<a class="anchor" href="/brief/${b.id}#g${index+1}-a${j+1}" target="_blank" rel="noopener">${icon('code')} ${a.kind} · ${esc(a.path)}:${a.start_line}–${a.end_line}</a>`).join('')}
      ${g.evidence.map(e=>`<p><code>${esc((e.head||e.base).path)}</code> · ${e.content==='text'?`+${e.added_lines} −${e.removed_lines}`:esc(e.content)}</p>`).join('')}
      <div class="actions"><a class="button" href="/brief/${b.id}#g${index+1}" target="_blank" rel="noopener">${icon('link')}View lines</a>
      ${btn('question','Ask later','chat','',`data-index="${index}"`)}${g.understood?'<b class="green">Understood</b>':btn('mark','Understood','check','',`data-index="${index}"`)}</div></article>`).join('')}
    ${questions()}`
}

async function refresh() {
  const version=++loading,route=location.hash
  const criteriaFor=route.startsWith('#item/')?Number(route.split('/')[1]):undefined
  let next
  try { next=await api('view',{project:repoId(),criteriaFor}) }
  catch(e) {
    if (!repoId() || !e.message.includes('connected project')) throw e
    localStorage.removeItem('hatt-project')
    next=await api('view',{project:undefined,criteriaFor})
  }
  if(version!==loading || route!==location.hash)return
  const details=[...document.querySelectorAll('details[open]')].map(d=>d.querySelector('summary').textContent)
  // Remove the previous request's controls before changing the action target.
  const previous=$('.page-item, .page-explore')
  if(previous)previous.innerHTML='<p role="status">Loading…</p>'
  state=next
  p=state.project
  ;[page,param,tab]=location.hash.slice(1).split('/')
  if (!Object.hasOwn(labels,page) && !['item','brief'].includes(page)) page='board'
  if(page==='explore') {
    const data=await api('explorations')
    if(version!==loading || route!==location.hash || data.project!==p.id)return
    exploreData=data
  }
  if(['board','routes','time'].includes(page)) {
    if(param!=='project'&&!/^[1-9]\d*$/.test(param||''))param=''
    await workspace.load()
  }
  if(page==='overview'||page==='learning')await globalView.load(page)
  const i=current()
  if(page==='item' && !i) page='work'
  if(page==='roles')await roster.load()
  if(page==='item') {
    if(!['activity','plan',...(i.run?['review','diff','tests']:[]),...(i.slices.some(s=>s.shipped)?['playtests']:[]),...(i.annotations?.some(n=>n.anchor.kind==='diff')?['diff']:[])].includes(tab))
      tab=['inbox','plan'].includes(i.status)?'plan':'activity'
    const context=['plan','diff'].includes(tab)?await api('annotationContext',{id:i.id,target:tab}):null
    if(version!==loading)return
    const comparison=tab==='review'?await api('revisionComparison',{id:i.id}):null
    if(version!==loading || route!==location.hash)return
    if(tab==='review' && !matchesRevision(p,i,comparison))return refresh()
    revisionData=comparison
    annotationData=context
    annotations.setContext(context)
  }
  if(page==='item'&&tab==='tests'&&i.run) {
    const data=await api('testEvidence',{id:i.id})
    if(version!==loading || route!==location.hash)return
    if(!matchesRun(p,i,data))return refresh()
    testData=data
  }
  if(page==='catch' && param==='return') {
    const data=await api('returnBrief')
    if(version!==loading || route!==location.hash || data.project!==p.id)return
    returnData=data
  } else if(page==='catch'||page==='brief') {
    const historyData=await api('history')
    if(version!==loading)return
    hist=historyData
    if(page==='brief' && !currentBrief()) { page='catch';param='' }
    if(page==='brief') {
      const data=await api('shipmentCoverage',{brief:param})
      if(version!==loading)return
      shipmentData=data
    }
    if(page==='catch') log=await api('commits',{query})
  }
  if(version!==loading) return
  shell(({board:workspace.board,chat:workspace.chats,routes:workspace.activity,time:workspace.activity,tests:witness.render,overview:globalView.overview,learning:globalView.learning,usage:globalView.usage,desk:dashboard,work,explore:()=>p.demo?empty('Connect a project to explore alternatives.'):explore.render(exploreData,param),roles:agents,item:()=>itemPage(i),catch:history,brief:()=>briefPage(currentBrief())})[page]())
  if(['board','usage','overview'].includes(page))updateUsage().catch(()=>{})
  if(page==='roles' && param==='connections')roster.models().catch(e=>notice(e.message,true))
  for(const d of document.querySelectorAll('details')) if(details.includes(d.querySelector('summary').textContent)) d.open=true
  clearTimeout(pollTimer)
  pollTimer=setTimeout(poll,pollDelay())
}
async function updateUsage() {
  await globalView.update()
  const link=$('.capacity')
  if(link)link.outerHTML=workspace.meters(state.usage)
}
async function poll() {
  clearTimeout(pollTimer)
  if(page==='tests' && !document.hidden) {
    try {
      const project=p.id
      const pending=await witness.poll()
      if(pending && page==='tests' && p.id===project && JSON.stringify(pending)!==JSON.stringify(state.pending)) {
        state.pending=pending
        const panel=$('#approvals')
        panel.hidden=!pending.length
        panel.innerHTML=roster.approvals()
      }
    } catch(e) { notice(e.message,true) }
  } else if(!busy && !dialog.open && !document.hidden && !document.activeElement.matches('input,select,textarea') &&
    !(page==='roles' && (param==='defaults' || $('#rating')))) {
    try {
      const next=await api('view')
      if(state.seq!==next.seq || (page==='learning' && globalView.learningExpired())) return await refresh()
      if(['board','usage','overview'].includes(page))await updateUsage()
    } catch(e) { notice(e.message,true) }
  }
  clearTimeout(pollTimer)
  pollTimer=setTimeout(poll,pollDelay())
}
const pollDelay=()=>page==='tests'?witness.pollDelay():state.globalBusy?1400:6500

function sliceForm(s={}) {
  return `<div class="slice">${field('Slice title','title',s.title)}${area('Acceptance criteria','criteria',s.criteria,3)}${btn('removeSlice','Remove slice','close','plain')}</div>`
}
const consent=roster.consent
function createBrief(data) {
  return api('brief',data).then(id=>go('brief/'+id))
}
function compare(data={}) {
  modal('Compare committed revisions', (data.title?`<b>${esc(data.title)}</b>`:'')+
    (data.ambiguous?warn('This PR has several commits and a linear landing. Verify the parent before the first landed change and enter it below.'):'')+
    field('Base revision','base',data.base,'HEAD~1',!!data.ambiguous||!hist.checkout.checkpoint)+
    field('Head revision','head',data.head||'HEAD')+
    '<p>Use local refs or full commit IDs. A blank base uses your last checkpoint.</p>','Create brief','compare')
}
async function action(el) {
  const {do:op,index,id,head}=el.dataset
  const i=current(), b=currentBrief(), g=b?.groups[index]
  if(op.startsWith('annotation'))return annotations.action(el)
  if(op.endsWith('Exploration'))return explore.action(el,exploreData,param)
  if(op==='decisionDiagnostic')return decisions.inspect(el)
  switch(op) {
    case 'quit':
      try { await desktop.invoke('quit') } catch(error) { throw Error(String(error)) }
      return
    case 'collapse':localStorage.setItem('hatt-compact',app.classList.toggle('compact')?'yes':'no');return
    case 'kind':case 'pickRun':case 'zoom':case 'showDemo':case 'studio':return workspace.action(el)
    case 'testCase':case 'startTrial':case 'stopTrial':case 'replay':return evidence.action(op,index)
    case 'captureOn':
      if(p.id!==id) {
        localStorage.setItem('hatt-project',id)
        await refresh()
      }
      return action({dataset:{do:'new'}})
    case 'close': return dialog.close()
    case 'githubHandoff':return handoff.open(index)
    case 'criterionLink':return linkCriterion(el,i,{modal,select,field,area,esc,short})
    case 'startWorkflowTrial':case 'reviewWorkflowTrial':case 'removeWorkflowTrial':
    case 'editCorrection':case 'deleteCorrection':case 'copyCorrection':
    case 'previewWorkflowExport':case 'importSessions':case 'removeSessions':
    case 'toggleSample': case 'refreshLimits': case 'reading':return globalView.action(el)
    case 'retryReview': {
      const {token}=i.reviewRetryView
      const checked=await api('checkReviewRetry',{id:i.id,token})
      if(!checked?.token)throw Error(checked?.reason || 'This review can no longer be retried.')
      return modal('Retry independent review?',`<input type="hidden" name="token" value="${esc(token)}">
        <p>Keep the check and first verdict on <code>${short(i.run.head)}</code>. Start one fresh, read-only review with the original settings. This uses your remaining budget. A valid request for changes can still lead to a repair.</p>`+
        (p.mode==='active'?'':'<p>Resume the queue when you are ready to run it.</p>'),'Retry review','retryReview')
    }
    case 'resolveReview': {
      annotations.setContext(await api('annotationContext',{id:i.id,target:'diff'}))
      return modal('Request a revision',`<input type="hidden" name="head" value="${esc(i.run.head)}"><input type="hidden" name="key" value="${esc(i.decision.key)}">
        <p>Revise ${short(i.run.head)} with the approved team. This uses a repair round and requires fresh checks and both reviews.</p>`+
        select('Revision reason (optional)','revisionReason',revisionReasons,'unspecified')+
        area('Your decision and required changes','guidance','',5,false,'Describe a change or select a comment below')+annotations.handoff('diff'),'Revise this patch','resolveReview')
    }
    case 'recordPlaytest':case 'splitPlaytest':return playtests.action(el,i,{demo:p.demo})
    case 'permission':case 'control':case 'verifyImage':case 'sandboxTest':case 'sandboxProbe':case 'codexLogin':
    case 'refreshModels':case 'setupModel':case 'upgradeModel':
    case 'record':case 'copyRecord':case 'removeRecord':case 'dispatch':case 'stopTask': return roster.action(el)
    case 'menu': return app.classList.toggle('expanded')
    case 'projects': return modal('Projects',btn('allProjects','All projects','board')+state.projects.map(project=>`<button type="button" data-do="switch" data-id="${project.id}" data-route="${page==='tests'?'tests':'board/project'}" class="choice">${icon('folder')}<span>${esc(project.name)}${project.demo?' · Sample':''}<small>${esc(project.path)}</small></span><small>${project.waiting} waiting</small></button>`).join('')+btn('connect','Connect project','add'))
    case 'allProjects':dialog.close();workspace.reset();return go('board')
    case 'switch':
      workspace.reset()
      dialog.close()
      localStorage.setItem('hatt-project',id)
      workQuery=query=''
      filter='open'
      return go(el.dataset.route||'desk')
    case 'vaultProjects': {
      const notes=await api('vaultProjects')
      return modal('Projects in Obsidian',`<p>Local overview notes from Software and Game-Dev. Check the suggested checkout before connecting. Nothing here starts an agent.</p>
        ${notes.map(n=>{
          const match=state.projects.find(pr=>pr.path===n.repo)
          return `<article><div class="spread wrap"><b>${esc(n.name)}</b><small>${esc(n.area)} · ${esc(n.status)} · ${esc(n.updated)}</small></div>
          <p>${esc(n.summary)}</p>${match?btn('switch','Open project','next','small',`data-id="${match.id}"`):btn('connect',n.repo?'Review checkout':'Choose checkout','folder','small',`data-repo="${esc(n.repo)}" data-notes="${esc(n.notes)}"`)}</article>`
        }).join('')||empty('No local project overviews found. Configure HATT_VAULT or connect a checkout directly.')}`,'','vaultList',true)
    }
    case 'connect': {
      const folders=await api('folders')
      if(dialog.open)dialog.close()
      modal('Connect a local project',`<p>Choose a trusted Git checkout with at least one commit. Connecting reads local history. Agents only start when you request a plan, analysis or run.</p>
      <label>Repository path<input name="path" list="folders" required placeholder="C:/dev/my-project" value="${esc(el.dataset.repo)}" autocomplete="off"></label>
      <datalist id="folders">${folders.map(f=>`<option value="${esc(f)}"></option>`).join('')}</datalist>
      ${field('Obsidian project folder (optional)','vault',el.dataset.notes||'','Absolute path to existing notes',false)}
      ${btn('createProject','Start a new project instead','add','plain')}`,'Connect project','connect')
      return
    }
    case 'createProject': return modal('Start a new project',
      '<p>Create a new Git repository on main with one empty commit. Choose new folders under existing parent directories.</p>'+
      field('New repository folder','path','','C:/dev/my-project')+
      field('New Obsidian project folder (optional)','vault','','Absolute path to a new folder',false),
      'Create project','createProject')
    case 'search': return modal('Search this project',field('Words or issue number','query','','Search by title, feature or #PR')+select('Search in','where',{work:'Requests and plans',catch:'Commit messages'}),'Search','search')
    case 'filter':
      filter=el.dataset.filter
      return shell(work())
    case 'new': {
      const notes=p.config.vault?await api('notes'):[]
      return modal('New request',select('Type','kind',{Idea:'Idea',Feature:'Feature',Bug:'Bug'})+
        field('Title','title','','What would you like to change?')+
        (notes.length?select('Import a project note','note',{'':'Choose a Markdown note',...Object.fromEntries(notes.map(n=>[n,n]))}):'')+
        area('Details','details','',6,false,'Describe the idea, expected behavior or steps to reproduce.')+
        '<p>Save it for triage. You can discuss or plan it next.</p>','Save request','capture')
    }
    case 'guide': return modal('How the queue works','<p>Each project works on one slice at a time, starting from the current branch. You review each merge before the next slice starts.</p><p><b>Pause</b> lets a running call finish and holds the next step. <b>Drain</b> allows this slice to finish but holds queued work. <b>Resume</b> allows new steps and slices.</p><p>Cancel a run from its request. The isolated checkout stays on disk for inspection.</p>')
    case 'edit': return modal('Edit plan',area('Design','design',i.design||i.details,6)+`<div id="slices">${(i.slices.length?i.slices:[{title:i.title}]).map(sliceForm).join('')}</div>`+btn('addSlice','Add slice','add'),'Save plan','edit',true)
    case 'addSlice': return $('#slices').insertAdjacentHTML('beforeend',sliceForm())
    case 'removeSlice': return el.closest('.slice').remove()
    case 'plan': case 'discuss': {
      annotations.setContext(await api('annotationContext',{id:i.id,target:'plan'}))
      return modal('Plan with the orchestrator',consent(['planner'])+
        (p.demo?'':area('Message to the orchestrator','comment','',4,false,'Constraints, questions or changes to the previous draft')+annotations.handoff('plan')),'Draft plan','plan')
    }
    case 'approve': case 'retry': return modal(op==='approve'?'Approve this plan?':'Start a new run?',
      `<b>${esc(i.title)}</b><p>${i.slices.filter(s=>!s.shipped).length} remaining slices. A fresh worker will use an isolated checkout. Each merge requires your decision.</p>`+
      (op==='retry'?area('Guidance for the new worker','guidance','',4,false,'Resolve the disagreement or narrow the scope')+'<p>Previous reviews expire. A new run uses the current branch and starts a new repair budget.</p>':'')+
        consent(['planner','worker','reviewer']),'Approve & queue',op,true)
    case 'cancel': return modal('Stop this request?', '<p>Stop pending work and cancel any current agent call. Existing commits and isolated checkouts stay on disk.</p>','Stop request','cancel')
    case 'merge': {
      const r=i.run
      const preview=await mergePreview(api,()=>({project:p.id,item:current(),route:location.hash,version:loading}))
      modal('Review local merge',`<b>${esc(i.title)}</b><p>Fast-forward <b>${esc(r.branch)}</b> in ${esc(p.path)} from <code>${short(r.base)}</code> to <code>${short(r.head)}</code>. Nothing will be pushed.</p>
      ${r.checks.at(-1).status==='missing'?'<label class="accept"><input type="checkbox" name="acceptMissing" required>I accept that no local check was configured.</label>':'<span class="green">Local check passed</span>'}
      ${renderTestResults(currentReview(r).check,esc)}
      ${renderCriteria(i.criteriaView?.active,{esc,short})}
      <p>Both reviewers approved this commit. Remote CI unknown.</p>
      ${i.slices.filter(s=>!s.shipped).length===1?'<label class="accept"><input type="checkbox" name="tryout">Add a playtest to All projects after merging</label>':''}${evidence.patch(preview.patch)}`,'Merge locally','merge',true)
      dialog.querySelector('form').mergePreview=preview
      return
    }
    case 'inspect': {
      const {base,head}=i.slices[index].shipped
      return createBrief({base,head})
    }
    case 'export': return notice('Saved '+await api('export',{id:i.id}))
    case 'compare': return compare()
    case 'pr': return modal('Look up a merged pull request',field('GitHub PR number','number','','42')+'<p>Uses gh to read PR metadata from GitHub. The merge commit must be available locally.</p>','Look up PR','pr')
    case 'latest': return createBrief({})
    case 'commit': return createBrief(log.find(c=>c.head===head))
    case 'defer': await api('defer',{brief:b.id}); break
    case 'explain': return modal('Explain this change?',consent(['reader'])+
      (p.demo?'':area('Question (optional)','focus','',3,false,'What changed, which tests cover it and where should I look first?'))+
      '<p>The original brief stays available. The app checks cited locations against committed files. The interpretation is the analyst’s.</p>','Explain change','explain')
    case 'question': case 'resolve': case 'mark':
      return modal(({question:'Save an open question',resolve:'Resolve question',mark:'Mark understood?'})[op],
        `<input name="group" type="hidden" value="${esc(g?.id)}"><input name="question" type="hidden" value="${esc(id)}">`+
        (op==='mark'?`<p>${esc(g.title)}</p>${g.content_not_shown?'<label class="accept"><input name="accept" type="checkbox" required>I accept that some content could not be shown.</label>':''}${b.advance.rebaseline?warn('Completing this brief establishes a new baseline.'):''}`:
        area(op==='question'?'Your question':'Resolution note','text')+(op==='question'?field('Optional code anchor','anchor','','head:src/file.rs:12-19',false):'')),'Save',op)
    case 'active': case 'draining': case 'paused': await api('mode',{mode:op}); break
    default: await api(op,{id:i?.id})
  }
  await refresh()
}

async function submit(form) {
  if(form.id==='githubHandoff')return
  const data=new FormData(form), values=Object.fromEntries(data), op=form.getAttribute('id')
  const i=current()
  let dest, result
  if(op.startsWith('annotation'))return annotations.submit(form)
  if(op.endsWith('Exploration')) {
    const {project,explorationId,version}=values
    const route=explorationId?'#explore/'+explorationId:'#explore'
    const currentProject=()=>location.hash===route && p.id===project && (!repoId()||repoId()===project)
    if(!currentProject())throw Error('Reopen Explore in the original project.')
    const id=await api(op,{...values,version:Number(version)})
    if(!currentProject() || !dialog.open || !form.isConnected)return
    dialog.close()
    return go(op==='promoteExploration'?'item/'+id+'/plan':'explore/'+id)
  }
  switch(op) {
    case 'policy':case 'record':case 'removeRecord':case 'dispatch':case 'rating':return roster.submit(form)
    case 'startWorkflowTrial':case 'reviewWorkflowTrial':case 'removeWorkflowTrial':
      await api(op,trialInput(data));break
    case 'saveCorrection':case 'removeCorrection': {
      const {scope,groupId,version,requirement,kind}=values
      const refs=data.getAll('evidence').map(value=>JSON.parse(value))
      await api(op,{scope,groupId,version:version?Number(version):undefined,requirement,kind,refs})
      break
    }
    case 'exportWorkflowReview':
      result=await api(op,{token:values.token,folder:values.folder})
      dialog.close()
      return notice(result.created?'Workflow review saved.':'This review is already saved. Your notes are unchanged.')
    case 'sessionPick':return globalView.previewSessions(form)
    case 'sessionImport':await api(op,{token:values.token});break
    case 'sessionRemove':await api(op,{...values,inputs:Number(values.inputs)});break
    case 'reading':await globalView.saveReading(values);break
    case 'playtestRow':await playtests.save(form,i);break
    case 'criterionLink':
      await api(op,criterionInput(form,p.id,i))
      notice('Criterion evidence saved')
      break
    case 'retryReview':await api(op,{id:i.id,token:values.token});dest='item/'+i.id+'/activity';break
    case 'decisionFollowup':dest=await decisions.followup(values);break
    case 'resolveReview':await api(op,{id:i.id,head:values.head,key:values.key,guidance:values.guidance,revisionReason:values.revisionReason,selection:annotations.selection(form)});dest='item/'+i.id+'/activity';break
    case 'connect':case 'createProject':
      localStorage.setItem('hatt-project',await api(op,values))
        workspace.reset()
        dest='board/project'
      query=workQuery=''
      break
    case 'settings': {
      const config={...roster.routes(form),vault:values.vault||'', minutes:+values.minutes,repairs:+values.repairs,decisions:values.decisions,learn:data.has('learn')}
      try { config.check=JSON.parse(values.check||'[]') } catch { throw Error('Enter the check as a JSON array, for example ["cargo","test"].') }
      await api('settings',{config})
      notice('Settings saved')
      break
    }
    case 'capture': dest='item/'+await api('capture',values); break
    case 'edit': await api('edit',{id:i.id,design:values.design,slices:data.getAll('title').map((title,j)=>({title,criteria:data.getAll('criteria')[j]}))}); break
    case 'merge': {
      const target=form.mergePreview.confirm()
      await api('merge',{...target,acceptMissing:data.has('acceptMissing'),tryout:data.has('tryout')})
      dest='item/'+target.id+'/plan'
      notice('Merged locally into '+i.run.branch)
      break
    }
    case 'approve':case 'retry':case 'plan':case 'cancel':
      await api(op,{id:i.id,...values,selection:op==='plan'?annotations.selection(form):undefined,routes:roster.routes(form),version:+values.version||undefined,acceptMissing:data.has('acceptMissing'),head:i.run?.head,snapshot:JSON.stringify([i.design,i.slices,p.config])})
      dest='item/'+i.id+(op==='plan'||op==='cancel'?'':'/activity')
      break
    case 'pr': result=await api('pr',values);dialog.close();return compare(result)
    case 'compare': dest='brief/'+await api('brief',values);break
    case 'question':case 'resolve':case 'mark':case 'explain':
      result=await api(op,{...values,routes:roster.routes(form),version:+values.version||undefined,brief:currentBrief()?.id,accept:data.has('accept')})
      if(op==='mark') notice(result.split('\n').slice(0,3).join('\n'))
      break
    case 'search':case 'commitSearch':
      dest=values.where||'catch'
      if(dest==='work') {workQuery=values.query;filter='all'}
      else query=values.query
      break
  }
  dialog.close()
  if(dest) return go(dest)
  await refresh()
}
async function guard(fn,el) {
  if(busy) return
  busy=true
  if(el)el.disabled=true
  try { await fn() }
  catch(e) {
    if(dialog.open) {
      const alert=$('dialog [role=alert]')
      alert.textContent=e.message
      alert.hidden=false
      alert.scrollIntoView({block:'nearest'})
    } else notice(e.message,true)
  } finally {
    busy=false
    if(el)el.disabled=false
  }
}
document.addEventListener('click',e=>{
  const link=e.target.closest('a[href^="/brief/"]')
  if(desktop&&link) {
    e.preventDefault()
    return guard(async()=>{
      const html=await api('evidence',{brief:link.pathname.split('/').pop()})
      const doc=new DOMParser().parseFromString(html,'text/html')
      const focus=doc.getElementById(link.hash.slice(1))
      const text=(focus||doc.body).innerText|| (focus||doc.body).textContent
      modal('Change evidence','<pre class="briefEvidence">'+esc(text)+'</pre>','','evidence',true)
    })
  }
  const el=e.target.closest('[data-do]')
  // A read-only lookup belongs to its dialog. Keep Close and navigation available.
  if(el?.form?.id==='githubHandoff' && el.dataset.do!=='close')return handoff.action(el)
  if(el) guard(()=>action(el),el)
  if(e.target.closest('a') || (e.target.closest('main') && !e.target.closest('[data-do=menu]'))) app.classList.remove('expanded')
})
dialog.addEventListener('close',()=>{
  if(!dialog.open&&dialog.querySelector('#sessionPick, #exportWorkflowReview, #githubHandoff'))dialog.replaceChildren()
})
document.addEventListener('submit',e=>{e.preventDefault();guard(()=>submit(e.target),e.submitter)})
document.addEventListener('input',e=>{
  if(e.target.form?.id==='saveCorrection'&&['evidence','findRevision'].includes(e.target.name))filterCorrections(e.target.form)
  if(e.target.id==='timeSlider')workspace.scrub(e.target)
  if(e.target.id==='filter') { workQuery=e.target.value; $('#rows').innerHTML=workRows() }
})
document.addEventListener('change',e=>{
  roster.change(e.target)
  globalView.change(e.target)?.catch(error=>notice(error.message,true))
  if(e.target.matches('#capture select[name=note]') && e.target.value) guard(async()=>{
    const note=await api('note',{name:e.target.value})
    const box=$('[name=details]')
    box.value=[box.value,note].filter(Boolean).join('\n\n')
  })
})
document.addEventListener('keydown',e=>{
  if(e.key==='Escape') app.classList.remove('expanded')
  if(e.key==='/'&&!dialog.open&&!e.target.matches('input,textarea,select')) {
    e.preventDefault()
    action({dataset:{do:'search'}})
  }
})
window.addEventListener('hashchange',()=>{if(dialog.open)dialog.close();window.scrollTo(0,0);refresh().catch(e=>notice(e.message,true))})
window.addEventListener('hatt-busy',()=>notice('Finish or cancel active runs and merges before quitting.',true))
document.addEventListener('visibilitychange',()=>{
  if(!document.hidden&&state&&!dialog.open&&!busy) {
    if(page==='tests')void witness.sync()
    poll()
  }
})
refresh().catch(e=>{ app.innerHTML=`<main>${warn(e.message)}<a href="/">Try again</a></main>` })
