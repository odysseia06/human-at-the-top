const verdicts={tried:'Tried',kept:'Kept',dropped:'Dropped',dismissed:'Dismissed'}
const labels={'':'Unlabeled',affected:'Affected',clear:'Unaffected'}
const date=time=>new Date(time).toLocaleDateString(undefined,{day:'numeric',month:'short',year:'numeric'})
const timestamp=time=>new Date(time).toLocaleString()
const roles={worker:'Implementation',reviewer:'Independent review',planner:'Orchestrator review and reconciliation'}
const statuses={used:'Used',different:'Different version',other:'Different agent type',mixed:'Mixed assignments',unknown:'Unknown'}
const typeLabel=t=>t.name+' v'+t.version
const choice=t=>JSON.stringify([t.id,t.version])

function collection(trial) {
  if(trial.ready)return trial.during.length===3?'Three new requests shipped':'Seven days elapsed'
  if(trial.verdict)return 'Ended early'
  return 'First three new requests shipped by '+timestamp(trial.until)
}

export function createWorkflowTrials({btn,esc,modal,section,select,jump}) {
  const hidden=(name,value)=>`<input type="hidden" name="${name}" value="${esc(value)}">`
  const target=(trial,names)=>esc(names.get(trial.target))+' · '+esc(trial.kind)
  const draft=text=>`<div class="trialDraft">${esc(text)}</div>`
  function tracking({instruction}) {
    return instruction?`<div class="trialTracking"><b>${esc(typeLabel(instruction))}</b> · ${roles[instruction.role]}
      <small>Small sample · Up to three requests per group. Usage shows which version HATT sent. It cannot tell whether the agent followed it.</small></div>`:''
  }
  function counts(rows) {
    if(!rows.length||!rows[0].assignment)return ''
    const used=rows.filter(r=>r.assignment.status==='used').length
    const unknown=rows.filter(r=>r.assignment.status==='unknown').length
    const variants=new Set(rows.flatMap(r=>r.assignment.sessions.map(s=>JSON.stringify([s.typeId,s.version]))))
    const notes=[]
    if(unknown<rows.length)notes.push(used+' of '+rows.length+' used only this version')
    if(unknown)notes.push(unknown+' unknown')
    if(variants.size>1)notes.push('Mixed assignments')
    return `<small>${notes.join(' · ')}</small>`
  }
  function usage({status,sessions},project) {
    const label=statuses[status]
    if(!sessions.length)return `<small>${label} · No verified sessions</small>`
    const list=sessions.map(s=>jump(project,'roles/log/'+s.id,
      'Run #'+s.id+' · '+esc(typeLabel(s)),'small plain')).join('')
    return `<details class="trialSessions"><summary>${label} · ${sessions.length} session${sessions.length===1?'':'s'}</summary>
      ${status==='unknown'?'<small>Incomplete records. Only verified sessions are listed.</small>':''}${list}</details>`
  }
  function sample(title,rows,project) {
    const heading=`<b>${title}</b>`
    if(!rows.length)return `<div>${heading}<p>No comparable requests.</p></div>`
    const missing=rows.filter(r=>!r.label).length
    const affected=rows.filter(r=>r.label==='affected').length
    const summary=missing===rows.length?
      (missing===1?'1 request · unlabeled':missing+' requests · all unlabeled'):
      `${affected} of ${rows.length} affected · ${missing} unlabeled`
    const link=r=>jump(project,'item/'+r.itemId+'/activity','#'+r.itemId+' · '+labels[r.label],'small')
    return `<div>${heading}<p>${summary}</p>${counts(rows)}
      ${rows[0].assignment?rows.map(r=>`<div class="trialAssignment">${link(r)}${usage(r.assignment,project)}</div>`).join(''):
        `<div class="correctionRefs">${rows.map(link).join('')}</div>`}</div>`
  }
  function comparison(trial) {
    return draft(trial.draft)+tracking(trial)+`<div class="trialCounts">
      ${sample('Before',trial.before,trial.target)}${sample('During trial',trial.during,trial.target)}</div>`
  }
  function panel({active,history,busy},names) {
    if(!busy&&!history.length)return ''
    const open=active?`<div class="panel trialCard">
      <div class="spread wrap"><h3>${target(active,names)}</h3>
        <span class="tag blue">${active.ready?'Ready for verdict':'In progress'}</span></div>
      <small>Started ${esc(date(active.started))} · ${esc(collection(active))}</small>
      ${comparison(active)}
      <div class="spread wrap"><small>Mark whether the same correction was needed. Unlabeled requests remain unknown.</small>
        ${btn('reviewWorkflowTrial','Review trial','edit','small','data-id="'+esc(active.id)+'"')}</div>
      </div>`:busy?'<p>Choose All real projects to review the open trial.</p>':''
    return section('Workflow trials')+open+history.map(t=>`<details class="panel trialCard">
      <summary>${verdicts[t.verdict]} · ${target(t,names)} · ${esc(date(t.closed))}</summary>
      <small>Started ${esc(timestamp(t.started))} · ${esc(collection(t))} · Verdict recorded ${esc(timestamp(t.closed))}</small>
      ${comparison(t)}
      ${btn('removeWorkflowTrial','Remove record','','small','data-id="'+esc(t.id)+'"')}</details>`).join('')
  }
  function preview(el,types) {
    const type=types.find(t=>choice(t)===el.value)
    const box=el.form.querySelector('.trialPreview')
    box.hidden=!el.value
    box.querySelector('pre').textContent=type?.instructions??'Version unavailable. Reopen the trial form.'
  }
  function action(el,learn,names,types=[]) {
    const {do:op,id}=el.dataset
    const scope=hidden('scope',learn.scope)
    if(op==='startWorkflowTrial') {
      const group=learn.corrections.groups.find(g=>g.id===id)
      const choices=Object.fromEntries(group.targets.map(({project,kind})=>
        [JSON.stringify([project,kind]),names.get(project)+' · '+kind]))
      const versions=Object.fromEntries(types.filter(t=>Object.hasOwn(roles,t.role))
        .map(t=>[choice(t),typeLabel(t)+' · '+roles[t.role]]))
      return modal('Start a workflow trial',scope+hidden('groupId',id)+hidden('version',group.version)+
        draft(group.draft)+select('Project and request type','comparison',choices,Object.keys(choices)[0])+
        select('Instruction version to track (optional)','trialInstruction',{'':'Manual trial',...versions},'')+
        `<details hidden class="trialPreview"><summary>Review saved instructions</summary><pre></pre></details>
        <p>Apply the draft yourself before starting. Choosing a saved version tracks its use in shipped work and leaves files and agent settings unchanged.</p>
        <p>Compare the last three shipped requests with the next three created and shipped after you start. Collection ends after seven days or three new shipments, whichever comes first.</p>`,
        'Start trial',op)
    }
    const trial=op==='reviewWorkflowTrial'?learn.trials.active:learn.trials.history.find(t=>t.id===id)
    const controls=scope+hidden('trialId',id)+hidden('version',trial.version)
    if(op==='removeWorkflowTrial')return modal('Remove trial record?',controls+draft(trial.draft)+
      `<p>Delete the saved draft, comparison and ${verdicts[trial.verdict]} verdict for this trial? The original requests and correction links stay in place.</p>`,
      'Remove record',op)
    const fields=(title,rows)=>`<fieldset class="trialLabels"><legend>${title}</legend>${counts(rows)}
      ${rows.map(r=>select('Request #'+r.itemId+' · '+date(r.shipped)+(r.assignment?' · '+statuses[r.assignment.status]:''),
        'label-'+r.itemId,labels,r.label)).join('')||
        '<p>No comparable requests.</p>'}</fieldset>`
    return modal('Review trial',controls+`<b>${target(trial,names)}</b>`+draft(trial.draft)+
      (trial.reviewKey?hidden('reviewKey',trial.reviewKey):'')+tracking(trial)+
      '<p>Did the same correction come up? Linked examples start as affected. Leave uncertain requests unlabeled.</p>'+
      `<div class="trialCounts">${fields('Before',trial.before)}${fields('During trial',trial.during)}</div>`+
      select('Verdict','verdict',{'':'Save progress only',...verdicts},'')+
      '<small>Choosing a verdict ends the trial and saves these results, even if collection is still in progress.</small>',
      'Save review',op,true)
  }
  return {panel,action,preview}
}

export function trialInput(data) {
  const input={scope:data.get('scope'),version:Number(data.get('version'))}
  if(data.has('comparison')) {
    const [target,kind]=JSON.parse(data.get('comparison'))
    if(data.get('trialInstruction')) {
      const [typeId,version]=JSON.parse(data.get('trialInstruction'))
      input.instruction={typeId,version}
    }
    return {...input,groupId:data.get('groupId'),target,kind}
  }
  input.trialId=data.get('trialId')
  if(data.has('verdict')) {
    if(data.has('reviewKey'))input.reviewKey=data.get('reviewKey')
    input.verdict=data.get('verdict')
    input.labels=[]
    for(const [name,label] of data)if(name.startsWith('label-'))
      input.labels.push({itemId:Number(name.slice(6)),label})
  }
  return input
}
