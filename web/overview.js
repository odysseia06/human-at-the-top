import {createWorkflowTrials} from './workflow-trials.js'
import {createCorrections} from './corrections.js'
import {createSessionImport} from './session-import.js'
import {icon} from './icons.js'
import {face} from './art.js'
import {sessionKind} from './controls.js'

export const revisionReasons={
  unspecified:'No reason selected', missed:'Missed requirement', regression:'Regression',
  explore:'Exploring an alternative', scope:'Changed requirement', mixed:'Multiple reasons'
}

const pretty=value=>Number(value.toFixed(1)).toLocaleString('en-US')
const date=ms=>new Date(ms).toLocaleString('en-GB',{day:'numeric',month:'short',hour:'2-digit',minute:'2-digit'})
const names={codex:'Codex',claude:'Claude Code'}
const statuses={blocked:'Resolve issue',ready:'Review merge',plan:'Approve plan',inbox:'Triage',shipped:'Try it'}
const tint={blocked:'red',ready:'green',plan:'amber',inbox:'blue',shipped:'blue'}
const phases={plan:'Planning',work:'Implementation',review:'Review',route:'Assignment',task:'Standalone',read:'Explanation',reconcile:'Reconciliation'}
const kinds={defect:'Defect',architecture:'Architecture',check:'Required check',product:'Product decision',dispute:'Technical dispute'}
const actions={approved:'Approved',owner:'Needs your decision',repair:'Repair',repeat:'Repeated finding',disputed:'Verification needed'}
const time=s=>s==null?'—':s<60?Math.round(s)+'s':Math.floor(s/60)+'m '+Math.floor(s%60)+'s'
const label=w=>(w.bucket?w.bucket+' · ':'')+(w.minutes===10080?'Weekly':w.minutes===300?'5 hours':w.minutes%60===0?w.minutes/60+' hours':w.minutes+' min')

export function createOverview({read,api,btn,nav,esc,when,modal,notice,section,heading,empty,warn,select,area,refresh,decisions}) {
  const sessions=createSessionImport({api,btn,esc,modal,section,select,names})
  let projects=[],learn,filter={},scope='',hideSample=false
  const jump=(id,route,body,cls)=>`<button class="${cls}" type="button" data-do="switch" data-id="${esc(id)}" data-route="${esc(route)}">${body}</button>`
  const trials=createWorkflowTrials({btn,esc,modal,section,select,jump})
  const links=createCorrections({api,btn,esc,modal,notice,section,select,jump,reasons:revisionReasons})
  function meter(provider,compact) {
    const s=read().state.usage[provider],r=s.current
    const short=provider==='claude'?'Waiting for Claude Code':'No current reading'
    const windows=(r?.windows||[]).map(w=>`<div class="usageWindow">
        <div class="spread"><span>${esc(label(w))}</span><strong>${pretty(w.used)}% used</strong></div>
        <progress max="100" value="${w.used}" aria-label="${names[provider]} ${esc(label(w))} usage" class="${w.used>=90?'high':w.used>=70?'mid':''}"></progress>
        <small>${w.resetsAt?'Resets '+date(w.resetsAt):'Reset time unknown'}${compact?'':' · '+pretty(100-w.used)+'% remaining'}</small>
        ${!compact && w.change?`<p>+${pretty(w.change.points)} percentage points since ${date(w.change.start)}</p>`:''}</div>`).join('')
    return `<div class="meter">
      <div class="spread"><b>${names[provider]}</b>${r?`<small>${r.stale?'Last known · ':''}${when(new Date(r.at).toISOString())}</small>`:''}</div>
      ${windows||`<div class="waitingMeter"><span>${short}</span><small>${s.last?'Last reading expired · '+date(s.last):provider==='claude'?'Updates after an interactive reply':'Use Refresh to check the account'}</small></div>`}
      ${s.error?warn(s.error):''}
      ${compact?'':`<div class="spread wrap"><small>${r?esc(r.source)+' · '+date(r.at):'No percentage reported'}</small>${btn('reading','Enter reading','edit','small',`data-provider="${provider}"`)}</div>`}
    </div>`
  }
  const meters=compact=>`<div id="quotaRows" class="panel quotaRows ${compact?'compact':''}">${meter('codex',compact)}${meter('claude',compact)}</div>`
  const refreshButton=()=>btn('refreshLimits','Refresh usage','clock','small')
  function usage() {
    return heading('Subscriptions',refreshButton())+
      `<p>Account-wide usage from each provider. Other sessions and devices can move these meters. All reset times are local.</p>${meters(false)}
      ${section('How readings work')}
      <div class="usageHelp"><h3>Codex</h3><p>Sign in under Agents → Connections. HATT checks that account when Board, All projects or Subscriptions is visible, up to once every five minutes. Refresh usage requests a new reading. No model prompt is sent.</p>
      <h3>Claude Code</h3><p>The local status line records the five-hour and weekly windows when Claude provides them. Open a new interactive Claude Code session and send your next normal request to update it. Headless runs may leave the last reading unchanged.</p>
      <h3>Coverage</h3><p>A reading older than 15 minutes is marked as last known. Expired windows disappear. Use Enter reading to copy a percentage from a provider manually. HATT keeps 31 days of local readings and never converts token counts to subscription percentages.</p></div>`
  }
  function overview() {
    const shown=projects.filter(p=>!p.demo||!hideSample)
    const owner=[],permissions=[],running=[],recent=[]
    for(const p of shown) {
      for(const req of p.permissions)permissions.push({p,req})
      for(const i of p.items) {
        if(['blocked','ready','plan','inbox'].includes(i.status)||i.tryout==='pending')owner.push({p,i})
        if(['running','planning','queued','merging'].includes(i.status))running.push({p,i})
        if(i.status==='shipped')recent.push({p,i})
      }
      for(const r of p.runs)if(!r.itemId)running.push({p,i:{title:r.task,stage:r.waiting?'Waiting for slot':r.type,route:'roles/log/'+r.id,agent:r.name}})
    }
    const priority=['blocked','ready','shipped','plan','inbox']
    owner.sort((a,b)=>priority.indexOf(a.i.status)-priority.indexOf(b.i.status)||(b.i.updated||'').localeCompare(a.i.updated||''))
    const count=x=>`<span class="count">${x}</span>`
    const work=({p,i})=>{
      const r=i.id?p.runs.find(x=>x.itemId===i.id):null
      const showState=!!i.decision&&['queued','running','planning','merging'].includes(i.status)
      const entry=jump(p.id,i.route||'item/'+i.id+'/activity',
        `<span class="spread"><strong>${esc(i.title)}</strong>${icon('next',16)}</span><small>${face(i.agent||r?.name)}${esc(p.name)}${i.agent||r?.name?' · '+esc(i.agent||r?.name):''} ${showState?'':esc(i.stage||i.status)}</small>`,'globalWork')
      return `<div class="globalDecisionRow">${entry}${showState ? decisions.summary(i.decision,p.id,i.id,{primary:i.status==='queued'||i.decision.action?.icon==='chip'}) : ''}</div>`
    }
    const observations=shown.flatMap(p=>p.providerLimits.map(value=>({...value,project:p.name,projectId:p.id})))
    return heading('All projects','<div class="actions">'+btn('vaultProjects','Browse vault','book','plain')+btn('connect','Connect project','add','primary')+'</div>')+
      `<div class="overviewLayout"><section>
      ${section('Waiting for you',count(owner.length))}
      <div class="panel">${owner.map(({p,i})=>`<div class="globalDecisionRow">${jump(p.id,i.decision?.action?.route||'item/'+i.id,
        `<span class="spread"><span class="meta"><span class="tag ${tint[i.status]}">${icon(({blocked:'alert',ready:'merge',inbox:'inbox',shipped:'running',plan:'plan'})[i.status],15)}${statuses[i.status]}</span>${esc(p.name)} #${i.id}</span>${i.updated?when(i.updated):''}</span>
        <span class="rowTitle"><strong>${esc(i.title)}</strong>${icon('next',18)}</span>`,'decision worldDecision')}
        ${decisions.summary(i.decision,p.id,i.id)}</div>`).join('')||empty('No pending decisions in these projects.')}</div>
      ${permissions.length ? section('Permission requests',count(permissions.length)) +
        '<div class="panel">'+permissions.map(({p,req})=>jump(p.id,'roles/log/'+req.spawn,
          `<span class="spread"><strong>${esc(decisions.permissionLabel(req))}</strong>${icon('chip',16)}</span>
          <small>${esc(p.name)} · ${esc(req.name)} · ${esc(req.task)}</small>`,'globalWork')).join('')+'</div>' : ''}
      ${section('In progress',count(running.length))}
      <div class="panel">${running.map(work).join('')||empty('No agents or queued work right now.')}</div>
      ${recent.length?section('Recently shipped')+'<div class="panel">'+recent.sort((a,b)=>b.i.updated.localeCompare(a.i.updated)).slice(0,5).map(x=>work({...x,i:{...x.i,stage:'Shipped',route:'item/'+x.i.id}})).join('')+'</div>':''}
      </section><section>
      ${section('Subscriptions',nav('usage','Details','next','subtle reverse'))}
      ${meters(true)}
      ${decisions.limits(observations)}
      ${section('Projects',projects.some(p=>p.demo)?btn('toggleSample',hideSample?'Show sample':'Hide sample','','small plain'):'')}
      <div class="panel">${shown.map(p=>`<div class="globalProject">
        ${jump(p.id,'desk',`<span class="spread"><b>${esc(p.name)}</b>${p.demo?'<small>Sample</small>':'<small>'+esc(p.mode)+'</small>'}</span>
        <small>${p.items.filter(i=>!['shipped','cancelled'].includes(i.status)).length} open · ${p.runs.length} active agents</small>`,'globalWork')}
        ${jump(p.id,'catch',`${icon('book',14)} ${p.questions==null?'Check history':p.questions+' open question'+(p.questions===1?'':'s')}${p.deferred?' · '+p.deferred+' deferred':''}`,'plain projectCatch')}</div>`).join('')||empty('Connect a checkout to see your projects here.')}</div>
      ${section('Workflow learning',nav('learning','Compare','next','subtle reverse'))}
      <p>Inspect repair rates, owner feedback and reviewer disagreements across similar tasks.</p>
      </section></div>`
  }
  function insight(g) {
    if(g.runs<3)return 'Collect at least three comparable sessions before using this result in routing.'
    if(g.regressions||g.complexity)return `Owner flagged ${g.regressions} regressions and ${g.complexity} cases of unnecessary complexity. Inspect the rated sessions.`
    if(g.failed>=2)return `${time(g.failedSeconds)} spent in failed sessions. Check the failure logs before assigning similar work.`
    if(g.helpful||g.noise)return `Owner confirmed ${g.helpful} useful catches and ${g.noise} false alarms.`
    if(g.first>=3)return g.accepted/g.first>=.8?'Often clears both reviews on the first patch. Check the sample before reusing this combination.':'Inspect requests for changes before increasing the repair budget.'
    if(g.reviews>=3 && g.conflicts/g.reviews>=.5)return 'Frequent disagreement. Check whether the reviewer found real defects before changing assignments.'
    return 'Rate results in the run log to distinguish useful work from unnecessary changes.'
  }
  function learningExpired(now=Date.now()) {
    const trial=learn?.trials?.active
    if(trial&&!trial.ready&&now>=trial.until)return true
    const review=learn?.revisions,oldest=review?.references.at(-1)
    return !!oldest && oldest.time+(review.until-review.from)<now
  }
  function ownerRevisions({decisions,requests,counts,references},names) {
    const title=section('Owner revisions in the last 7 days')
    const coverage='<small>Revisions from before tracking began are unclassified and excluded.</small>'
    if(!decisions)return title+'<div class="panel focus"><p>No owner revisions recorded in this period.</p>'+coverage+'</div>'
    const total=(n,unit)=>n+' '+unit+(n===1?'':'s')
    const groups=Map.groupBy(references,r=>JSON.stringify([r.project,r.itemId]))
    const rows=Array.from(groups.values(),refs=>{
      const {project,itemId,time}=refs[0]
      const reasons=Array.from(Map.groupBy(refs,r=>r.reason),([reason,list])=>
        revisionReasons[reason]+(list.length>1?' × '+list.length:'')).join(' · ')
      return jump(project,'item/'+itemId+'/activity',
        `<b>${esc(names.get(project))} #${itemId}</b><span>${esc(reasons)}</span>${when(new Date(time).toISOString())}${icon('next')}`,'revisionLink')
    }).join('')
    const breakdown=Object.entries(counts).filter(([,c])=>c.decisions)
      .sort((a,b)=>b[1].decisions-a[1].decisions)
      .map(([key,c])=>`<div><dt>${revisionReasons[key]}</dt><dd>${c.decisions} <small>across ${total(c.requests,'request')}</small></dd></div>`).join('')
    return title+`<div class="panel revisionPanel">
      <div class="spread wrap"><strong>${total(decisions,'revision')} across ${total(requests,'request')}</strong>
        <small>${counts.unspecified.decisions?counts.unspecified.decisions+' without a reason':'All revisions labeled'}</small></div>
      <dl class="stats">${breakdown}</dl>
      <div class="revisionLinks">${rows}</div></div>${coverage}`
  }
  function projectNames() {
    const names=new Map(),used=new Set(['All real projects'])
    for(const [name,group] of Map.groupBy(read().state.projects,p=>p.name)) {
      let index=1
      for(const p of group) {
        const suffix=p.demo?' · Sample':''
        let label=name+suffix
        if(group.length>1||used.has(label)) {
          do { label=name+' ('+(index++)+')'+suffix } while(used.has(label))
        }
        used.add(label)
        names.set(p.id,label)
      }
    }
    return names
  }
  function learning() {
    const names=projectNames()
    const records=learn.groups
    const choices=(key,caption)=>select(caption,'learn-'+key,{'':'All',...Object.fromEntries([...new Set(records.map(r=>r[key]))].map(v=>[v,key==='phase'?phases[v]||v:v]))},filter[key]||'')
    const rows=records.filter(g=>Object.entries(filter).every(([k,v])=>!v||g[k]===v))
    const pairs=learn.pairs.filter(g=>(!filter.stack||g.stack===filter.stack)&&(!filter.kind||g.kind===filter.kind))
    const comparisons=[]
    const matches=Map.groupBy(rows.filter(g=>g.first>=3),(g)=>JSON.stringify([g.stack,g.kind,g.typeId,g.typeVersion,g.environment]))
    for(const list of matches.values()){
      if(list.length<2)continue
      list.sort((a,b)=>b.accepted/b.first-a.accepted/a.first || (a.seconds??Infinity)-(b.seconds??Infinity))
      const [best,other]=list
      if(best.accepted/best.first===other.accepted/other.first)continue
      comparisons.push(`${best.stack} · ${best.kind} · ${best.type} — ${best.connection} cleared both reviews on ${best.accepted}/${best.first} first attempts. ${other.connection} cleared ${other.accepted}/${other.first}. Check the patches for differences in scope.`)
    }
    const tile=(title,data)=>`<div><dt>${title}</dt><dd>${data}</dd></div>`
    return heading('Workflow learning',nav('roles/log','Rate a run','chip','button'))+
      `<div class="learningScope">${select('Projects','learnScope',{'':'All real projects',...Object.fromEntries(names)},learn.scope)}
      ${learn.scope?'':btn('previewWorkflowExport','Export review','book')}
      ${learn.demo?'<p class="info">Daybook is simulated. Sample outcomes never influence real assignments.</p>':''}</div>
      ${learn.demo?'':trials.panel(learn.trials,names)}
      ${ownerRevisions(learn.revisions,names)}
      ${learn.demo?'':links.panel(learn.corrections,names,learn.scope,learn.trials.busy)}
      ${learn.scope?'':sessions.panel(learn.imports)}
      ${section('Agent combinations',`<span class="count">${rows.length}</span>`)}
      <p>Compare the same request type, technology, role and instructions. Three completed attempts make a group eligible to inform automatic selection. Your approved choices still apply.</p>
      <div class="logfilters agentFilters">${choices('stack','Technology')}${choices('kind','Request')}${choices('phase','Stage')}</div>
      ${comparisons.slice(0,3).map(v=>`<p class="info">${esc(v)}</p>`).join('')}
      <div class="panel comparison">${rows.map(g=>`<article><div class="spread wrap"><h3>${esc(g.type)} ${g.typeVersion?'v'+g.typeVersion:''} · ${esc(g.connection)} ${g.connectionVersion?'v'+g.connectionVersion:''}</h3><small>${g.runs} session${g.runs===1?'':'s'}</small></div>
      <p>${[g.stack,g.kind,phases[g.phase],g.model,g.effort,g.environment,sessionKind(g)].filter(Boolean).map(esc).join(' · ')}</p>
      <dl class="stats">${tile('Median time',time(g.seconds))}${tile('Failures',g.failed+'/'+g.runs)}
      ${g.phase==='work'?tile('First pass',g.first?g.accepted+'/'+g.first:'—')+tile('Repairs',g.fixes):''}
      ${g.phase==='review'?tile('Disagreements',g.reviews?g.conflicts+'/'+g.reviews:'—')+tile('Useful catches',g.helpful):''}
      ${tile('Owner rating',g.rated?g.rating.toFixed(1)+'/5 ('+g.rated+')':'—')}
      ${g.priced?tile('Median USD','$'+g.medianUsd.toFixed(4)+' ('+g.priced+'/'+g.runs+')'):''}
      ${tile('Median tokens',g.metered?pretty(g.tokens)+' ('+g.metered+'/'+g.runs+')':'—')}</dl>
      <p>${esc(insight(g))}</p><div class="actions">${g.references.map(r=>jump(r.project,'roles/log/'+r.id,esc(r.name),'small plain')).join('')}</div></article>`).join('')||
        empty(learn.total?'No matching sessions. Change the filters.':'No completed sessions yet. Results will appear here after the first run.')}</div>
      ${section('Review teams')}
      <div class="panel comparison">${pairs.map(g=>`<article><b>${esc(g.planner)} + ${esc(g.reviewer)}</b>
      <p>${esc(g.stack)} · ${esc(g.kind)} · Worker ${esc(g.worker)}</p>
      <p>${g.disagreements} disagreement${g.disagreements===1?'':'s'} in ${g.rounds} round${g.rounds===1?'':'s'} · ${g.stopped} disputes or interventions · ${time(g.seconds)} median agent time</p></article>`).join('')||empty('Paired review evidence appears after a new implementation run.')}</div>
      <p>Review teams use the technology and request filters. A disagreement can catch a real defect. Times exclude project checks. Only sessions with measured token counts contribute to token medians.</p>`
  }
  function rounds(i) {
    const r=i.run
    if(!r)return ''
    const compare=r.selection?`<details><summary>How agents were selected</summary><p>${esc(r.selection.reason)}</p>
      <p>${r.selection.evidence?.length||0} eligible historical combinations informed this selection.</p>
      ${r.selection.evidence?.length?`<pre>${esc(JSON.stringify(r.selection.evidence,null,2))}</pre>`:''}</details>`:''
    return compare+(r.rounds?.length?section('Review history')+r.rounds.toReversed().map(v=>`<article>
      <div class="spread wrap"><b>Round ${v.number+1} · ${esc(v.head.slice(0,8))}</b><span class="tag ${v.action==='approved'?'green':'amber'}">${actions[v.action]}</span></div>
      ${v.conflict?'<p>Reviewers reached different verdicts.</p>':''}
      ${v.blockers.map(b=>`<p><b>${kinds[b.kind]} · ${esc(b.reason)}</b><br>${esc(b.text)}${b.rule?'<br>Decision · '+esc(b.rule):''}</p>`).join('')}
      ${v.experiment?`<details><summary>Dispute check · ${esc(v.experiment.status)}</summary><pre>${esc(v.experiment.output)}</pre></details>`:''}
      ${v.reason?`<p>${esc(v.reason)}</p>`:''}${v.instruction?`<p>${esc(v.instruction)}</p>`:''}
      ${v.ownerDecision?`<p><b>Your decision</b> ${esc(v.ownerDecision)}</p>`:''}
      ${v.followupIds.map((id,index)=>nav('item/'+id,'Follow-up #'+id+' · '+v.followups[index],'next','subtle')).join('')}</article>`).join(''):'')
  }
  async function load(page) {
    if(page==='overview')projects=await api('portfolio')
    if(page==='learning') {
      const demo=!!read().state.projects.find(p=>p.id===scope)?.demo
      const options={scope,demo}
      const [results,revisions,imports,corrections,experiments]=await Promise.all([
        api('learning',options),api('workflowReview',options),scope?[]:api('importedSessions'),
        demo?null:api('corrections',options),demo?null:api('workflowTrials',options)
      ])
      if(options.scope===scope)learn={...results,revisions,imports,corrections,trials:experiments,demo,scope}
    }
  }
  async function update(force=false) {
    const state=read().state
    const result=await api('usage',{force})
    if(read().state!==state)return
    state.usage=result
    const box=document.querySelector('#quotaRows')
    if(box)box.outerHTML=meters(box.classList.contains('compact'))
  }
  async function previewExport() {
    const note=await api('previewWorkflowExport')
    if(note.quiet)return modal('A quiet week',
      `<p>${esc(note.period)}</p><p>No owner revisions, imported inputs or trial activity to export. No file was created.</p>`)
    return modal('Export workflow review',
      `<input type="hidden" name="token" value="${esc(note.token)}">
      <div><b>${esc(note.name)}</b><p>All real projects · Counts and verdicts only. Project names, prompts and draft text stay out.</p></div>
      <pre tabindex="0" aria-label="Markdown preview">${esc(note.markdown)}</pre>
      <label>Destination folder<input name="folder" placeholder="Full path to an existing notes folder" required autocomplete="off" spellcheck="false"></label>
      <small>Choose a folder outside Git repositories and HATT data. HATT never replaces an existing note.</small>`,
      'Save Markdown','exportWorkflowReview',true)
  }
  function action(el) {
    const {do:op,provider}=el.dataset
    if(op.endsWith('WorkflowTrial'))return trials.action(el,learn,projectNames(),read().state.library?.types)
    if(op==='editCorrection'||op==='deleteCorrection'||op==='copyCorrection')return links.action(el,learn,projectNames())
    if(op==='previewWorkflowExport')return previewExport()
    if(op==='importSessions')return sessions.open()
    if(op==='removeSessions')return sessions.remove(learn.imports[el.dataset.index])
    if(op==='toggleSample'){hideSample=!hideSample;return refresh()}
    if(op==='refreshLimits')return update(true).then(refresh)
    if(op==='reading')return modal('Enter '+names[provider]+' usage',
      `<input type="hidden" name="provider" value="${provider}"><p>Enter the percentage used and the next local reset time from your account. Leave an unavailable window blank.</p>`+
      [300,10080].map(m=>`<div class="pair"><label>${m===300?'5 hours':'Weekly'} · % used<input type="number" name="used${m}" min="0" max="100" step="any"></label><label>Resets at<input type="datetime-local" name="reset${m}"></label></div>`).join(''),'Save reading','reading')
  }
  async function saveReading(values) {
    const entries=[300,10080].filter(m=>values['used'+m]!==''||values['reset'+m]).map(minutes=>{
      const value=values['used'+minutes]
      if(!value||!values['reset'+minutes])throw Error('Enter both the percentage used and reset time for each window.')
      return {minutes,used:Number(value),reset:Date.parse(values['reset'+minutes])/1000}
    })
    await api('reading',{provider:values.provider,entries})
    notice('Account reading saved')
  }
  async function switchScope(el) {
    // Keep the control paired with the displayed results until all queries succeed.
    const next=el.value,previous=learn?.scope||'',previousFilter=filter
    el.value=previous
    el.disabled=true
    scope=next
    filter={}
    try { await refresh() }
    catch(error) {
      if(scope===next){scope=previous;filter=previousFilter}
      throw error
    } finally { el.disabled=false }
  }
  function change(el) {
    if(el.name==='trialInstruction')return trials.preview(el,read().state.library.types)
    if(el.name==='learnScope')return switchScope(el)
    if(el.name?.startsWith('learn-')){filter[el.name.slice(6)]=el.value;return refresh()}
  }
  return {load,overview,usage,learning,learningSample:()=>learn?.demo,previewSessions:sessions.preview,
    learningExpired,rounds,action,change,saveReading,update}
}
