import {face} from './art.js'

const sandboxes={mxc:'Windows MXC',linux:'Linux sandbox'}
const environments={native:'Read-only snapshot',clone:'Git clone',docker:'Docker checks'}
const labels={environment:'Environment',permissions:'Permissions',context:'Context',budget:'Budget'}
const rights={read:'Read project files',edit:'Edit code',test:'Run tests',install:'Install dependencies',web:'Read web pages',spawn:'Select agents',mcp:'Use MCP tools',analyze:'Run data scripts'}
const choices={allow:'Allow',ask:'Ask me',deny:'Deny'}
const amounts={design:'Instructions & design',code:'Project files',explore:'Tool results',reserve:'Reserved output'}
const resultModes={inline:'Inline',searchable:'Searchable excerpts',indexed:'Ranked search',focused:'Focused replies'}
const sessionModes={off:'Off',session:'This session'}
const continuityModes={...sessionModes,request:'Implementation handoff'}
const sessionNotes='HATT can restore notes when it compacts a custom CLI’s history. Native agents can look up notes during their session.'
const handoffNotes='HATT keeps short notes and file activity in local run logs for the next eligible worker on a repair or the next slice of the same request after a merge. A handoff requires the same profile and starting commit. Excluding discussion or selecting private revision notes turns it off. Raw tool replies stay out of the journal.'
const journalScope='Independent reviews, reconciliation and routing run with the journal off.'
const dataScripts='Runs agent-written JavaScript on one scoped UTF-8 file or saved text in a fresh offline sandbox or Docker workspace containing just the script and input. No project mount or host fallback.'
const limits={minutes:'Minutes per agent',calls:'Tool calls',parallel:'Concurrent agents',repairs:'Repair rounds',input:'Input tokens',output:'Output tokens',tokens:'Total tokens',usd:'Cost in USD',featureTokens:'Feature tokens',featureUsd:'Feature cost in USD'}
const names={planner:'Orchestrator',worker:'Implementer',reviewer:'Reviewer',reader:'Analyst'}
const n=x=>x.toLocaleString('en-US')
const num=(label,key,value,step=1)=>`<label>${label}<input type="number" required name="${key}" step="${step}" min="0" value="${value}"></label>`
const pair=content=>'<div class="pair">'+content+'</div>'
const entries=(obj,fn)=>Object.entries(obj).map(([key,label])=>fn(key,label)).join('')
const lineList=x=>x.split(/\r?\n/).map(s=>s.trim()).filter(Boolean)
const options=x=>Object.fromEntries(x.map(t=>[t.id,t.name]))
const fullRisk='Commands in a Full session, tests and installs included, run without approval and can read the session’s copy of that harness’s login: an access token that expires, without the refresh token, or a Codex API key. Downloads are blocked, but the provider’s own domains are reachable. Custom CLIs and Docker always run Strict.'
// The profile default. Full sessions count every native command, search and edit as a call.
const strictCalls=24,fullCalls=200
const fullPermissions='Run tests and Install dependencies cover HATT’s Docker tools only. They do not limit commands in a Full session.'
// A session gets no tools with a zero call limit or while it selects agents.
const toolless=r=>!r.policy.budget.calls || r.phase==='route'
// A Full profile whose harness session never started, for example where Full is unavailable.
const requestedFull=r=>!r.demo && r.tool!=='custom' && r.policy.environment!=='docker' && r.policy.tools==='full' && !toolless(r)
const listed=names=>names.length>1?names.slice(0,-1).join(', ')+' and '+names.at(-1):names[0]||'supported CLIs'
// How a session started, from its record. Strict sessions without a shell stay plain native sessions.
export const sessionKind=r=>r.execution!=='harness'?'':r.shell==='native'?'Full tools':r.shell?'Sandboxed shell':'Native session'

export function controls({read,esc,btn,section,field,area,select,modal,api,notice,go,refresh,warn}) {
  const types=()=>read().state.library.types
  const get=id=>({codexShell:'off',...read().state.policies[id]})
  const chosen=()=>types().find(t=>t.id===(read().tab||read().p.config.worker.typeId)) || types()[1]
  const edit=key=>btn('control','Edit','edit','small',`data-key="${key}" aria-label="Edit ${labels[key].toLowerCase()}"`)
  const tag=v=>`<span class="tag ${{allow:'green',ask:'amber',deny:'gray'}[v]}">${choices[v]}</span>`
  const item=(text,value)=>`<div class="controlRow"><span>${text}</span><b>${value}</b></div>`
  const lines=(title,k,list,hint)=>area(title,k,list.join('\n'),2,false,hint)
  const json=(title,k,list,hint)=>lines(title,k,list.map(x=>JSON.stringify(x)),hint)
  // From the worker's view data: Full availability, the sandbox's network and the adapters.
  const fullStatus=()=>read().state.tools || {available:true,reason:null,network:null,harnesses:[]}
  const harnessName=id=>fullStatus().harnesses.find(h=>h.id===id)?.name
  const fullNames=()=>listed(fullStatus().harnesses.filter(h=>h.full).map(h=>h.name))
  const fullNote=()=>'Strict keeps the agent on HATT’s scoped tools. Full tools gives '+fullNames()+' their own shell, search and edit tools inside the session sandbox, and HATT does not approve each command. Edits are still checked before import, and nothing merges without you.'
  // The mode a profile gives a session: full, strict, or none without tool calls.
  const applied=(env,tool,calls)=>!calls?'none':env.environment==='docker' || tool==='custom' || env.tools!=='full'?'strict':'full'
  const appliedNames={full:'Full tools',strict:'Strict',none:'No tools'}
  // The tools mode in words, for one harness or any of them.
  function toolsMode(env,tool,calls) {
    const mode=applied(env,tool,calls)
    if(mode==='none')return 'No tools · The tool call limit is 0'
    if(env.environment==='docker')return 'Strict · Docker runs approved commands only'
    if(tool==='custom')return 'Strict · Custom CLIs use HATT’s tool protocol'
    if(mode==='strict')return 'Strict · HATT’s scoped tools'
    const who=harnessName(tool)?harnessName(tool)+' uses its':fullNames()+' use their'
    return 'Full tools · '+who+' own shell and edit tools'+(fullStatus().available?'':' · Unavailable on this computer')
  }
  const fullBlocked=(env,tool,calls)=>applied(env,tool,calls)==='full' && !fullStatus().available
  const raises=(p,tools,environment)=>tools==='full' && environment!=='docker' && p.tools!=='full' && p.budget.calls===strictCalls
  const raiseNote=on=>on?'Tool calls rise from '+strictCalls+' to '+fullCalls+' when you save. Change the limit under Run budget.':''
  let probe
  function render() {
    const type=chosen(),p=get(type.id),b=p.budget,c=p.context
    const total=Object.keys(amounts).reduce((x,k)=>x+c[k],0)
    let offset=0
    return `<div class="controlHead">${select('Agent type','controlType',options(types()),type.id)}
      <div><h2>${esc(read().p.name)} controls</h2><p>Changes apply to future runs in this project. Approved runs keep their settings.</p></div>
      <div class="actions">${btn('sandboxProbe','Test sandbox','running','small')}${btn('sandboxTest','Test Docker','running','small')}</div></div>
      <div id="probe" aria-live="polite">${probe||''}</div>
      <div class="controlGrid"><section>
      ${section('Environment',edit('environment'))}
      <div class="panel controlBox"><strong>Local sandbox · ${environments[p.environment]}</strong>
      <p>${p.environment==='docker'?esc(p.image)+' · '+p.cpus+' CPUs · '+n(p.memory)+' MiB · Offline commands':
        p.environment==='clone'?'Edits stay in a separate checkout. Project checks run in a fresh offline sandbox.':
        'Read-only sessions receive a scoped snapshot of the current checkout.'}</p>
      <p>Tools · ${toolsMode(p,undefined,b.calls)}</p>${fullBlocked(p,undefined,b.calls)?warn(fullStatus().reason):''}
      ${p.environment!=='docker' && p.tools==='full'?'':`<p>Codex shell · ${p.environment==='docker'?'Off for Docker':p.codexShell==='sandbox'?'Sandboxed local commands':'Off'}</p>`}</div>
      ${section('Tool permissions',edit('permissions'))}
      <div class="panel controlRows">${entries(rights,(k,v)=>item(v,tag(p.access[k])))}
      ${item('Commit, merge or push',tag('deny'))}</div>
      ${applied(p,undefined,b.calls)==='full'?`<p class="controlNote">${fullPermissions}</p>`:''}
      <p class="controlNote">${p.paths.length?'Included paths · '+esc(p.paths.join(', ')):'All eligible paths'} · ${p.exclude.length} exclusions · ${p.urls.length} web pages · ${p.servers.length} MCP tools</p>
      </section><section>
      ${section('Context window',edit('context'))}
      <div class="panel controlBox"><div class="spread"><strong>${n(total)} allocated</strong><small>${n(c.window)} tokens</small></div>
      <svg class="allocation" aria-hidden="true" viewBox="0 0 ${c.window} 1" preserveAspectRatio="none">${entries(amounts,k=>`<rect x="${(offset+=c[k])-c[k]}" width="${c[k]}" height="1"/>`)}</svg>
      <div class="allocationKey">${entries(amounts,(k,v)=>`<div><i></i>${v}<b>${n(c[k])}</b></div>`)}</div>
      <p>Warn at ${c.warn}% · Compact at ${c.compact}%</p>
      <p>Large tool replies · ${resultModes[c.resultMode]}</p>
      <p>Session continuity · ${continuityModes[c.continuity]}</p>
      ${total>c.window?warn('Optional content may be shortened to fit.'):''}</div>
      ${section('Run budget',edit('budget'))}
      <div class="panel controlRows">${item('Runtime',Math.min(b.minutes,read().p.config.minutes)+' min')}
      ${item('Tool calls',b.calls)}${item('Concurrent agents',b.parallel)}
      ${item('Repair rounds',Math.min(b.repairs,read().p.config.repairs))}
      ${item('Tokens per agent',b.tokens?n(b.tokens):'No cap')}
      ${item('Cost per agent',b.usd?'$'+n(b.usd):'No cap')}
      ${item('Feature budget',[b.featureTokens?n(b.featureTokens)+' tokens':'',b.featureUsd?'$'+n(b.featureUsd):''].filter(Boolean).join(' · ')||'No cap')}</div>
      <p class="controlNote">Native CLIs manage their own context after launch. Usage limits are checked when the CLI reports totals. One session can exceed the remaining budget.</p>
      </section></div>`
  }
  function editor(key,p,role) {
    if(key==='environment') {
      const opts={...environments}
      if(role==='worker')delete opts.native
      const docker=p.environment==='docker',full=p.tools==='full',{available,reason,network}=fullStatus()
      // A saved Full choice stays selectable where it cannot run, so the owner can see and change it.
      const fullOption=`<option value="full"${full?' selected':''}${available||full?'':' disabled'}>Full tools · own shell and edit tools${available?'':' · unavailable here'}</option>`
      return select('Workspace','environment',opts,p.environment)+
        '<p>The local sandbox isolates every agent with a temporary copy of approved files. '+(network?esc(network)+' ':'')+'Checks run offline in a separate sandbox or Docker.</p>'+
        `<div class="toolsChoice"${docker?' hidden':''}><label>Tools<select name="tools"${docker?' disabled':''}>
        <option value="strict"${full?'':' selected'}>Strict · HATT’s scoped tools</option>${fullOption}</select></label>
        <p>${esc(fullNote())}</p><p>${fullRisk}</p>${available?'':warn(reason)}
        <p class="info" id="fullCalls" aria-live="polite"${raises(p,p.tools,p.environment)?'':' hidden'}>${raiseNote(raises(p,p.tools,p.environment))}</p></div>`+
        `<div class="codexShell"${full && !docker?' hidden':''}>`+
        `<label>Codex shell outside Docker<select name="codexShell"${full && !docker?' disabled':''}>`+
        `<option value="off"${p.codexShell==='sandbox'?'':' selected'}>Off · scoped file tools</option><option value="sandbox"${p.codexShell==='sandbox'?' selected':''}>On · sandboxed local commands</option></select></label>`+
        '<p>In Strict, the shell can run local commands beyond the tool list. Each command runs in its own network-disabled sandbox with read-only files for non-workers. Commands run in PowerShell on Windows and Bash on Linux. Docker profiles always use approved commands only.</p></div>'+
        section('Docker settings')+field('Local Linux image','image',p.image)+
        pair(num('CPUs','cpus',p.cpus,0.25)+num('Memory in MiB','memory',p.memory))+
        '<p>Use an installed image with /bin/sh and cp. No automatic pull or fallback to host execution. Pin a digest to prevent tag changes.</p>'+
        btn('verifyImage','Check local image','','small')+'<div id="imageResult" aria-live="polite"></div>'
    }
    if(key==='permissions') {
      return '<p>Ask me pauses for approval. Native edits are reviewed per file before import. Tests and installs here control HATT tools. The optional Codex shell has separate permissions under Environment.</p>'+
        pair(entries(rights,(k,v)=>select(v,k,(['edit','install'].includes(k)&&role!=='worker')||(k==='spawn'&&role!=='planner')?{deny:'Deny · role limit'}:choices,p.access[k])))+
        '<p><b>Run data scripts</b> requires Focused replies. '+dataScripts+'</p>'+
        section('File access')+'<p>One relative path per line. A folder includes its descendants. Empty inclusion lists allow all eligible files. Common secret files, links and Git metadata are excluded.</p>'+
        pair(lines('Include only','paths',p.paths,'src\ntests')+lines('Exclude','exclude',p.exclude,'src/private'))+
        section('Approved tools')+'<p>Docker only. Enter one exact argument array per line. Empty lists disable these tools. Setup commands run offline and repeat before tests. The required project check is configured separately under Project defaults.</p>'+
        json('Test and build commands','tests',p.tests,'["node","--test"]')+
        json('Offline setup commands','installs',p.installs,'["npm","ci","--offline"]')+
        json('MCP tools in the image · one JSON object per line','servers',p.servers,'{"tool":"lookup","command":["node","/opt/docs.mjs"]}')+
        lines('Fixed HTTPS pages · one address per line','urls',p.urls,'https://example.org/docs')+
        '<p>Pages are fetched on the host without cookies or redirects. Use public pages only. The agent selects from this list and cannot change the URL.</p>'
    }
    if(key==='context') {
      const c=p.context, modes={full:'Full, within budget',summary:'Opening excerpt',none:'Exclude'}
      return pair(num('Model window in tokens','window',c.window)+num('Reserve for output','reserve',c.reserve))+
        pair(num('Design and notes','design',c.design)+num('Project files','code',c.code))+
        pair(num('Tool results','explore',c.explore)+select('Large tool replies','resultMode',resultModes,c.resultMode))+
        '<p>Choose Searchable excerpts to keep long HATT replies in memory. Ranked search finds matches across replies and files the agent chooses within its scope. The temporary index can use disk space and is deleted when the session ends. Each lookup or file added costs one tool call.</p>'+
        '<p>Choose Focused replies for automatic relevant snippets and the option to batch permitted commands. Data scripts require the separate Run data scripts permission.</p>'+
        select('Session continuity','continuity',role==='worker'?continuityModes:sessionModes,c.continuity)+
        '<p>The session journal is optional. '+sessionNotes+' '+journalScope+'</p>'+
        (role==='worker'?'<p><b>Implementation handoff</b> · '+handoffNotes+'</p>':'')+
        pair(num('Warn at %','warn',c.warn)+num('Compact at %','compact',c.compact))+
        '<p>Token counts are estimates. The current request, acceptance criteria and review patch stay intact. Optional content is shortened first.</p>'+
        pair(select('Product vision','vision',modes,c.vision)+select('Architecture','architecture',modes,c.architecture)+
          select('Other requests','related',{none:'Exclude',linked:'Linked by #number',open:'Open and linked'},c.related)+
          select('Discussion','discussion',{none:'Exclude',decisions:'Last 3 owner decisions',recent:'Last 12 messages'},c.discussion))+
        '<p>Vision uses PRODUCT.md or README.md. Architecture uses ARCHITECTURE.md or DESIGN.md. Reviewers get an independent first look. Previous findings are sent for reconciliation and repairs.</p>'+
        lines('Additional code or notes · one repository file per line','files',c.files,'docs/conventions.md')
    }
    const b=p.budget
    const group=keys=>pair(keys.map(k=>num(limits[k],k,b[k],k.endsWith('sd')?'any':1)).join(''))
    return group(['minutes','calls','parallel','repairs'])+
      '<p>Project time and repair limits can further reduce these values. Zero tool calls allows only a direct response.</p>'+
      section('Per agent')+group(['input','output','tokens','usd'])+
      section('Across the request')+group(['featureTokens','featureUsd'])+
      '<p>Zero tokens or USD means no cap. Orchestrator feature limits include planning, selection, workers, checks by reviewers, repairs and retries. Every model reply is counted. Unreported usage stops a capped run.</p>'+
      '<p>Native usage totals can arrive at session end. HATT checks them before importing changes. One session can exceed a limit. Claude also receives the remaining USD limit.</p>'
  }
  function parse(form) {
    const v=Object.fromEntries(new FormData(form)),p=structuredClone(get(v.typeId))
    const target=v.key==='context'?p.context:v.key==='budget'?p.budget:p
    const raised=v.key==='environment' && raises(p,v.tools,v.environment)
    for(const [key,value] of Object.entries(v)) {
      if(Object.hasOwn(p.access,key))p.access[key]=value
      else if(Array.isArray(target[key])) {
        const lines=lineList(value)
        if(['servers','tests','installs'].includes(key)) {
          try {target[key]=lines.map(s=>JSON.parse(s))} catch {throw Error('Enter one valid JSON value per line for '+key+'.')}
        } else target[key]=lines
      } else if(Object.hasOwn(target,key)) target[key]=typeof target[key]==='number'?Number(value):value
    }
    if(raised)p.budget.calls=fullCalls
    return {version:+v.version,policy:p,typeId:v.typeId,raised}
  }
  // Keep the environment editor in step with the choices that depend on each other.
  function toolsChoice(form) {
    const p=get(form.elements.typeId.value),environment=form.elements.environment.value
    const docker=environment==='docker',tools=form.elements.tools,full=tools.value==='full'
    form.querySelector('.toolsChoice').hidden=tools.disabled=docker
    form.querySelector('.codexShell').hidden=form.elements.codexShell.disabled=full && !docker
    const note=form.querySelector('#fullCalls'),on=raises(p,tools.value,environment)
    note.hidden=!on
    note.textContent=raiseNote(on)
  }
  async function action(el) {
    const {do:op,key,ticket}=el.dataset
    if(op==='permission') {
      await api(op,{ticket,allow:el.dataset.allow==='yes'})
      notice(el.dataset.allow==='yes'?'Approved once':'Request denied')
      return refresh()
    }
    if(op==='control') {
      const type=chosen()
      return modal(type.name+' · '+labels[key],
        `<input type="hidden" name="typeId" value="${type.id}"><input type="hidden" name="key" value="${key}"><input type="hidden" name="version" value="${read().state.library.version}">`+
        editor(key,get(type.id),type.role),'Save '+labels[key].toLowerCase(),'policy',true)
    }
    if(op==='verifyImage') {
      const out=document.querySelector('#imageResult')
      out.textContent='Checking…'
      const {raised,...input}=parse(el.form)
      const result=await api('docker',input)
      out.textContent=result.error || 'Docker '+result.engine+' · '+result.id
      return
    }
    const out=document.querySelector('#probe')
    out.textContent='Testing isolation with temporary fixtures…'
    try {
      const r=await api(op)
      probe=op==='sandboxProbe'?'<p class="info"><b>Sandbox test passed</b> · Read the assigned file. Blocked an outside read and a write to the read-only copy.</p>':
        `<p class="info"><b>Docker ${esc(r.engine)} passed</b> · ${esc(r.image)} · User ${esc(r.user)} · ${esc(r.network.join(', '))} · ${n(+r.memory/1048576)} MiB · ${esc(r.cpus.split(' ')[0]/r.cpus.split(' ')[1])} CPUs. No project files mounted.</p>`
    } catch(e){probe=warn(e.message)}
    out.innerHTML=probe
  }
  function approvals() {
    return read().state.pending.map(req=>`<div class="decision approval">
      <div class="spread"><a class="anchor" href="#roles/log/${req.spawn}">${face(req.name)}${esc(req.name)}</a>${tag('ask')}</div>
      <strong>${rights[req.key]} · ${esc(req.task)}</strong><pre>${esc(req.detail)}</pre>
      <div class="actions">${btn('permission','Allow once','','small primary',`data-ticket="${req.id}" data-allow="yes"`)}${btn('permission','Deny','','small',`data-ticket="${req.id}"`)}</div></div>`).join('')
  }
  const parts=(data,prefix)=>Object.fromEntries(Object.keys(labels).map(k=>[k,data.get(prefix+'-'+k)||'']))
  // tool: the harness of the chosen connection, if one is chosen.
  function selectParts(role,id,prefix,overrides={},auto=false,tool) {
    const records=types().filter(t=>t.role===role)
    const p=get(overrides.environment||id)
    const hint=auto && !overrides.environment?'Selected type’s environment':environments[p.environment]
    return `<details class="parts"><summary>${esc(hint)} · Run controls</summary>
      ${pair(entries(labels,(k,v)=>select(v+' from',prefix+'-'+k,{'':'Use agent type',...options(records)},overrides[k]||'')))}
      <p>${auto?'Each eligible type brings its project settings. Pin a component here to apply it to every choice.':'Use another '+names[role].toLowerCase()+' profile for any component.'}</p>
      ${(auto?records:records.filter(t=>t.id===id)).map(t=>{
        const a=get(overrides.permissions||t.id),env=get(overrides.environment||t.id),c=get(overrides.context||t.id).context,b=get(overrides.budget||t.id).budget
        const mode=applied(env,tool,b.calls),fullRun=mode==='full'
        return `<details><summary>${esc(t.name)} · ${environments[env.environment]} · ${appliedNames[mode]} · ${b.calls} tools · ${Math.min(b.minutes,read().p.config.minutes)} min</summary>
          <p>${entries(rights,(k,v)=>v+' '+choices[a.access[k]].toLowerCase()+' · ')}HATT controls Git</p>
          ${fullRun?`<p>${fullPermissions}</p>`:''}
          <p>Tools · ${toolsMode(env,tool,b.calls)}</p>
          ${fullRun?`<p>${fullRisk}</p>`:''}${fullBlocked(env,tool,b.calls)?warn(fullStatus().reason):''}
          ${fullRun?'':`<p>Codex shell · ${env.environment!=='docker' && env.codexShell==='sandbox'?'Sandboxed local commands beyond the allowlist':'Off'}</p>`}
          <p>${n(c.window)} context · ${b.tokens?n(b.tokens)+' tokens':'No token cap'} · ${b.usd?'$'+b.usd:'No USD cap'}</p>
          <p>Large tool replies · ${resultModes[c.resultMode]}</p>
          <p>Session continuity · ${continuityModes[c.continuity]}</p>
          ${c.continuity==='off'?'':`<p>${sessionNotes} ${journalScope}</p>`}
          ${c.continuity==='request'?`<p>${handoffNotes}</p>`:''}
          ${a.access.analyze==='deny'?'':c.resultMode==='focused'?'<p>'+dataScripts+'</p>':'<p>Run data scripts requires Focused replies.</p>'}
          <pre>${esc(JSON.stringify({...a,environment:env.environment,tools:env.tools,codexShell:env.codexShell,image:env.image,cpus:env.cpus,memory:env.memory,context:c,budget:b},null,2))}</pre></details>`
      }).join('')}</details>`
  }
  function logs(r) {
    if(!r.policy)return ''
    const c=r.context,b=r.policy.budget,results=r.resultStats,journal=r.journalStats
    const ranked=['indexed','focused'].includes(r.policy.context?.resultMode)
    return `${r.waiting?'<p>Waiting for a free agent slot.</p>':''}
      <h3>${environments[r.policy.environment]} · ${r.execution==='harness'?(r.shell==='native'?'Full tools':toolless(r)?'No tools':'Strict')+' · Native session':(r.turns||0)+' '+(r.demo?'scripted':'model')+' '+(r.turns===1?'reply':'replies')} · ${r.operations||0} of ${b.calls} tools</h3>
      ${sandboxes[r.isolation]?'<p>'+sandboxes[r.isolation]+' · Isolated process</p>':''}
      ${r.execution==='harness'?'<p>'+(r.shell==='native'?esc(harnessName(r.tool)||r.tool)+' shell, search and edit tools in the session sandbox · Commands not approved one by one':
        toolless(r)?'No tools in this session':r.shell?'Sandboxed Codex shell':r.tool==='claude'?'Claude Code file tools':'Scoped file tools')+' · Context estimate at launch</p>':
        requestedFull(r)?'<p>Full tools requested · '+(r.status==='running'?'The session has not started yet':'The session did not start')+'</p>':''}
      ${r.policy.environment==='docker'?`<p>${esc(r.policy.image)} · ${r.policy.cpus} CPUs · ${n(r.policy.memory)} MiB</p>`:''}
      ${c?`<p>Estimated input ${n(c.input)} + ${n(r.policy.context.reserve)} reserved for output · ${c.percent}% of ${n(r.policy.context.window)}${c.compacted?' · Optional context shortened':''}${c.warning?' · Near context limit':''}</p>
        <details><summary>Context sources</summary><p>Required task and instructions · ${n(c.core)}</p>${c.sources.map(s=>item(esc(s.label)+(s.clipped?' (excerpt)':''),n(s.tokens))).join('')}${c.omitted.length?'<p>Omitted · '+esc(c.omitted.join(', '))+'</p>':''}</details>`:''}
      ${r.itemId && r.before?`<p>Prior request usage · ${r.before.tokens==null?'Tokens unknown':n(r.before.tokens)+' tokens'} · ${r.before.usd==null?'Cost unknown':'$'+r.before.usd.toFixed(4)}</p>`:''}
      ${results?`<p>${ranked?resultModes[r.policy.context.resultMode]:'Searchable tool replies'} · Excerpted ${n(results.saved)} · Lookups ${n(results.lookups)}${results.ranked==null?'':` (${n(results.ranked)} ranked)`}${results.indexed==null?'':` · Indexed ${n(results.indexed)}`}${results.skipped==null?'':` · Skipped ${n(results.skipped)}`}${results.focused==null?'':` · Previews with relevant snippets ${n(results.focused)}`}<br>
        Bytes · ${ranked?'Excerpt originals':'Stored'} ${n(results.storedBytes)} · Previews ${n(results.previewBytes)} · Lookup replies ${n(results.lookupBytes)}${results.indexedBytes==null?'':` · Indexed ${n(results.indexedBytes)}`}</p>`:''}
      ${journal?`<p>Session journal · Entries ${esc(n(journal.entries))} · Inherited ${esc(n(journal.inherited))} · Restores ${esc(n(journal.restores))} · Lookups ${esc(n(journal.lookups))} · Dropped ${esc(n(journal.dropped))}</p>`:''}
      ${r.journal?.length?`<details><summary>Retained journal activity (${r.journal.length})</summary><p>Untrusted activity. Refer to the recorded checks and reviews for evidence.</p>
        ${r.journal.map(entry=>`<p><b>${esc(entry.kind)}</b>${entry.source?' · '+esc(entry.source):''}</p><pre>${esc(entry.text)}</pre>`).join('')}</details>`:''}
      ${r.tools?.length?`<details><summary>Tool and permission log (${r.tools.length})</summary>${r.tools.map(t=>`<p><b>${esc(t.name)} · ${esc(t.decision)}</b> ${esc(t.detail)}</p>`).join('')}</details>`:''}
      <details><summary>Frozen run settings</summary><pre>${esc(JSON.stringify(r.policy,null,2))}</pre></details>`
  }
  return {render,action,approvals,selectParts,parts,logs,
    async save(form) {
      const {raised,...input}=parse(form)
      await api('policy',input)
      notice(raised?'Controls saved · Tool calls raised to '+fullCalls+' for Full tools':'Controls saved for future runs')
    },
    change(el) {
      if(el.name==='controlType')go('roles/controls/'+el.value)
      if(el.form?.id==='policy' && ['environment','tools'].includes(el.name) && el.form.elements.tools)toolsChoice(el.form)
    }}
}
