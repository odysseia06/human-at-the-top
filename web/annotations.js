const positions = ['base','head']
const lines = text => text.split(/\r?\n/)
const short = value => value?.slice(0,8) || ''
const lineLabel = ({start,end}) => start === end ? `line ${start}` : `lines ${start}–${end}`
const fieldLabel = ({field,slice}) => field === 'design' ? 'Design' : `Slice ${slice+1} ${field === 'title' ? 'title' : 'acceptance criteria'}`
const locationLabel = anchor => anchor.kind === 'plan' ? `${fieldLabel(anchor)}, ${lineLabel(anchor)}` :
  `${anchor.file}, ${anchor.side} ${short(anchor[anchor.side])}, ${lineLabel(anchor)}`
const sameField = (a,b) => a?.kind === b.kind && (b.kind === 'plan' ?
  a.version === b.version && a.field === b.field && a.slice === b.slice :
  a.run === b.run && a.head === b.head && a.file === b.file && a.side === b.side)
const intersects = (anchor,picked) => picked && sameField(picked,anchor) && picked.start <= anchor.start && picked.end >= anchor.start

export function createAnnotations({esc,btn,area,section,modal,api,refresh,notice,nav,read}) {
  let context, formScope
  const panes = new Map()
  const keyFor = (project,item,target) => `${project}/${item}/${target}`
  const identity = data => data.target === 'plan' ? data.plan.current : `${data.patch?.run}/${data.patch?.head}`
  function setContext(data) {
    if(!data) { context = null; return }
    context = data
    const key = keyFor(data.project,data.item,data.target)
    const existing = panes.get(key)
    if(!existing || existing.identity !== identity(data)) {
      panes.set(key,{identity:identity(data),compare:existing?.compare})
    }
    panes.get(key).data = data
  }
  const ui = (data=context) => panes.get(keyFor(data.project,data.item,data.target))
  const contextFor = (p,item,target) => panes.get(keyFor(p?.id,item?.id,target))?.data
  const find = (data,id) => data?.notes.find(note=>note.id === id && !note.archived)
  function noteLocation(data,anchor) {
    const number = data.plan?.versions.findIndex(version=>version.id === anchor.version)+1
    return (number ? `Version ${number} · ` : '') + locationLabel(anchor)
  }
  const noteButton = (action,label,note,cls='small') => btn(action,label,'',cls,`data-id="${esc(note.id)}"`)
  const rowData = anchor => `data-annotation-line="${esc(JSON.stringify(anchor))}"`

  function controls(data) {
    const view = ui(data)
    const note = find(data,view.reattach)
    const picked = view.pick
    const marked = picked && intersectingNote(data,picked)
    const available = data.target === 'plan' ? !!data.plan.current : !!data.patch?.rows.some(row=>row.base || row.head)
    if(!available && !note) return ''
    return `<div class="annotation-tools__copy" aria-live="polite">${note ? 'Choose a new location for this note.' : ''}
      ${picked ? `<strong>${esc(locationLabel(picked))}</strong>` : available ? '<span>Choose a line number to add a private note. Choose a second line to extend the range.</span>' : ''}</div>
      <div class="annotation-tools__actions">${picked ? btn('annotationCompose',note?'Review new location':'Add private note',note?'':'chat','small primary') : ''}
      ${marked ? noteButton('annotationViewNote','View saved note',marked) : ''}
      ${picked || note ? btn('annotationClear',note?'Cancel reattachment':'Clear selection','','small plain') : ''}</div>`
  }

  function intersectingNote(data,picked) {
    return data.notes.find(note=>note.current && !note.archived && sameField(note.anchor,picked) &&
      note.anchor.start <= picked.end && note.anchor.end >= picked.start)
  }

  function lineButton(data,anchor,picked,label=anchor.start) {
    const note = intersectingNote(data,anchor)
    const selected = intersects(anchor,picked) && (anchor.kind !== 'diff' || picked.hunk === anchor.hunk)
    const desc = locationLabel(anchor)+(note ? ', private note saved' : '')
    return `<button type="button" class="annotation-gutter${note?' has-note':''}" data-do="annotationLine" ${rowData(anchor)}
      aria-label="${esc(desc)}" title="${esc(desc)}" aria-pressed="${selected}">${label}</button>`
  }

  function labeledLines(data,version,text,field,slice) {
    return `<div class="annotation-plan-lines">${lines(text).map((line,index)=>{
      const start = index+1
      const anchor = {kind:'plan',version,field,slice,start,end:start}
      return `<div class="annotation-plan-line">${lineButton(data,anchor,ui(data).pick)}<span>${esc(line)}</span></div>`
    }).join('')}</div>`
  }

  function renderNotes(data) {
    const active = data.notes.filter(note=>!note.archived)
    const archived = data.notes.filter(note=>note.archived)
    const notes = active.map(note=>{
      const followup = note.uses.find(use=>use.kind === 'followup')
      const history = note.uses.filter(use=>use.kind==='plan' || use.kind==='revision')
      const anchor = note.anchor
      return `<article class="owner-note" id="annotation-${esc(note.id)}">
        <div class="owner-note__header"><strong>${esc(noteLocation(data,anchor))}</strong>
          <span class="owner-note__state${note.current?'':' is-stale'}">${note.current?'Current location':'Earlier revision'}</span></div>
        ${anchor.excerpt ? `<pre class="owner-note__excerpt">${esc(anchor.excerpt)}</pre>` : ''}
        <div class="prose">${esc(note.body)}</div>
        ${!note.current ? '<p class="annotation-hint">Reattach this note before including it in guidance for the current revision.</p>' : ''}
        ${note.previous.length ? `<details class="annotation-history"><summary>Earlier locations (${note.previous.length})</summary>
          ${note.previous.map((past,index)=>`<div><b>${index===0?'Original · ':''}${esc(noteLocation(data,past))}</b>${past.excerpt?`<pre>${esc(past.excerpt)}</pre>`:''}</div>`).join('')}</details>` : ''}
        ${history.length ? `<div class="annotation-hint">${history.map(use=>use.kind==='plan'?'Selected for plan discussion':'Selected for patch revision').join(' · ')}</div>` : ''}
        <div class="owner-note__actions">${note.current && visible(data,anchor) ? noteButton('annotationJump','Go to line',note) : ''}
          ${!note.current ? noteButton('annotationSuggest','Find matching lines',note)+noteButton('annotationPick','Choose location',note) : ''}
          ${noteButton('annotationEdit','Edit note',note)}${followup ? nav('item/'+followup.reference,'Follow-up #'+followup.reference,'branch','subtle') :
            !read().p?.demo ? noteButton('annotationFollowup','Create follow-up',note) : ''}
          ${noteButton('annotationRemove','Archive note',note,'small plain')}</div></article>`
    }).join('')
    return `${section('Private owner notes')}${notes || '<p class="annotation-hint">Saved notes on this request will appear here.</p>'}
      ${archived.length ? `<details class="annotation-history"><summary>Archived notes (${archived.length})</summary>${archived.map(note=>
        `<div class="owner-note"><b>${esc(noteLocation(data,note.anchor))}</b><div class="prose">${esc(note.body)}</div></div>`).join('')}</details>` : ''}`
  }

  function visible(data,anchor) {
    if(anchor.kind === 'plan') return true
    return data.patch?.rows.some(row=>row[anchor.side]?.file === anchor.file && row[anchor.side].line === anchor.start)
  }

  function wrap(data,content) {
    return `<section class="owner-annotations" data-annotation-surface="${data.target}">
      <div class="annotation-tools">${controls(data)}</div>${content}${renderNotes(data)}</section>`
  }

  function renderDiff(data=context) {
    if(data?.target !== 'diff') return ''
    setContext(data)
    const {patch} = data
    const picked = ui(data).pick
    const rows = patch?.rows || []
    const content = rows.length ? `<div class="annotation-diff" role="region" aria-label="Committed diff"><div class="annotation-diff__inner">${rows.map(row=>{
      const gutter = positions.map(side=>{
        if(!row[side]) return '<span class="annotation-gutter-spacer"></span>'
        const {file,line,hunk} = row[side]
        return lineButton(data,{kind:'diff',run:patch.run,base:patch.base,head:patch.head,hunk,file,side,start:line,end:line},picked,line)
      }).join('')
      return `<div class="annotation-diff__row ${row.tone || ''}">${gutter}<code>${esc(row.text)}</code></div>`
    }).join('')}</div></div>` : `<p class="annotation-hint">${esc(data.unavailable || 'No committed changes to annotate yet.')}</p>`
    return wrap(data,`${patch ? `<div class="meta annotation-range"><code>${short(patch.base)}..${short(patch.head)}</code><span>Base · Head</span></div>` : ''}
      ${content}${patch?.clipped ? '<p class="annotation-hint">Diff display limit reached. Locations beyond this excerpt are unavailable for selection.</p>' : ''}`)
  }

  function comparison(previous,current,priorNumber,number) {
    if(!previous) return ''
    const before = [[{field:'design'},previous.design]]
    const after = [[{field:'design'},current.design]]
    for(const [version,sections] of [[previous,before],[current,after]]) {
      version.slices.forEach((slice,index)=>{
        sections.push([{field:'title',slice:index},slice.title],[{field:'criteria',slice:index},slice.criteria])
      })
    }
    const difference = Array.from({length:Math.max(before.length,after.length)},(_,index)=>{
      const [field,old] = before[index] || [after[index][0],'']
      const changed = after[index]?.[1] || ''
      if(old === changed) return ''
      return `<article class="annotation-comparison"><h4>${esc(fieldLabel(field))}</h4><div>
        <div><b>Version ${priorNumber}</b><pre>${esc(old || '—')}</pre></div>
        <div><b>Version ${number}</b><pre>${esc(changed || '—')}</pre></div></div></article>`
    }).join('')
    return `<div class="annotation-comparisons"><h3>Version ${priorNumber} compared with version ${number}</h3>
      ${difference || '<p class="annotation-hint">The plan text matches.</p>'}</div>`
  }

  function renderPlan(data=context,{exportButton='',inspectSlice=()=>''}={}) {
    if(data?.target !== 'plan') return ''
    setContext(data)
    const {current,read:lastRead,versions} = data.plan
    const latest = versions.find(version=>version.id === current)
    if(!latest) return data.notes.length ? wrap(data,'') : ''
    const view = ui(data)
    const currentNo = versions.indexOf(latest)+1
    const lastReadNo = versions.findIndex(version=>version.id===lastRead)+1
    const prior = versions.find(version=>version.id === view.compare && version.id !== current)
    const compareId = lastRead && lastRead !== current && lastReadNo ? lastRead : versions.at(-2)?.id
    const controls = `<div class="annotation-versions"><span>Plan version ${currentNo}${lastReadNo?` · ${lastRead===current?'Read':'Last read version '+lastReadNo}`:''}</span>
      <div class="actions">${lastRead!==current ? btn('annotationRead','Mark version read','','small') : ''}
      ${prior ? btn('annotationCompare','Close comparison','','small') : compareId ?
        btn('annotationCompare',lastRead&&lastRead!==current?'Compare with last read':'Compare with previous','','small',`data-id="${esc(compareId)}"`) : ''}</div></div>`
    const history = versions.length > 1 ? `<details class="annotation-history"><summary>Plan version history</summary>
      ${versions.toReversed().map(version=>{
        const index = versions.indexOf(version)+1
        const date = version.created ? new Date(version.created).toLocaleString() : ''
        const label = `Version ${index}${lastRead===version.id?' · Last read':''}`
        return `<div class="annotation-version-row"><span>${label}${date ? ` · ${esc(date)}` : ''}</span>${version.id!==current ?
          btn('annotationCompare','Compare','','small',`data-id="${esc(version.id)}"`) : '<span>Current</span>'}</div>`
      }).join('')}</details>` : ''
    const plan = `${controls}${history}${comparison(prior,latest,versions.indexOf(prior)+1,currentNo)}
      ${latest.design ? section('Proposed design',exportButton)+labeledLines(data,current,latest.design,'design') : ''}
      ${latest.slices.length ? section('Implementation slices')+latest.slices.map((slice,index)=>`<article class="annotation-slice">
        <b>Slice ${index+1}</b>${labeledLines(data,current,slice.title,'title',index)}${labeledLines(data,current,slice.criteria,'criteria',index)}
        ${inspectSlice(index)}</article>`).join('') : ''}`
    return wrap(data,plan)
  }

  function updateSelection(data) {
    const panel = document.querySelector(`[data-annotation-surface="${data.target}"]`)
    if(!panel) return
    panel.querySelector('.annotation-tools').innerHTML = controls(data)
    const picked = ui(data).pick
    for(const button of panel.querySelectorAll('[data-annotation-line]')) {
      const anchor = JSON.parse(button.dataset.annotationLine)
      const selected = intersects(anchor,picked) && (anchor.kind !== 'diff' || anchor.hunk === picked.hunk)
      button.setAttribute('aria-pressed',String(!!selected))
    }
  }

  function pick(data,anchor) {
    const view = ui(data)
    const first = view.first
    const extend = first && sameField(first,anchor) && first.hunk === anchor.hunk
    if(extend && Math.abs(first.start-anchor.start) >= 100) throw Error('Select up to 100 consecutive lines.')
    if(!extend) view.first = anchor
    const start = extend ? Math.min(first.start,anchor.start) : anchor.start
    const end = extend ? Math.max(first.start,anchor.start) : anchor.start
    view.pick = {...anchor,start,end}
    updateSelection(data)
  }

  function clear(data) {
    Object.assign(ui(data),{first:null,pick:null,reattach:null})
    updateSelection(data)
  }

  function openForm(data,name,title,body,submit,note,extra={}) {
    formScope = {project:data.project,id:data.item,target:data.target,...(note?{annotationId:note.id,revision:note.revision}:{}),...extra}
    modal(title,body,submit,name)
  }

  function reattach(data,note,anchor,suggested) {
    openForm(data,'annotationReattach','Confirm new note location',`<p>From <strong>${esc(noteLocation(data,note.anchor))}</strong></p>
      <p>To <strong>${esc(noteLocation(data,anchor))}</strong></p>${suggested ? `<pre>${esc(anchor.excerpt)}</pre>` : ''}`,
      'Reattach note',note,{anchor,suggested})
  }

  function startReattach(data,note) {
    clear(data)
    ui(data).reattach = note.id
    updateSelection(data)
    document.querySelector('.annotation-tools')?.scrollIntoView({block:'center',behavior:'smooth'})
  }

  async function action(el) {
    const {p,item} = read()
    const target = el.closest('[data-annotation-surface]')?.dataset.annotationSurface
    const data = contextFor(p,item,target)
    if(!data || data.project !== p?.id || data.item !== item?.id) throw Error('Open the request again to manage its notes.')
    const {do:op,id} = el.dataset
    const note = find(data,id)
    switch(op) {
      case 'annotationLine':return pick(data,JSON.parse(el.dataset.annotationLine))
      case 'annotationClear':return clear(data)
      case 'annotationRead':
        await api('annotationMarkPlanRead',{project:data.project,id:data.item,version:data.plan.current})
        return refresh()
      case 'annotationCompare':
        ui(data).compare = id
        return refresh()
      case 'annotationCompose': {
        const {pick,reattach:move} = ui(data)
        if(!pick) return
        if(move) return reattach(data,find(data,move),pick,false)
        return openForm(data,'annotationSave','Add private note',`<p>${esc(locationLabel(pick))}</p>`+area('Note','body','',5)+
          '<p class="annotation-hint">Save it here and select it when you want to include it in a discussion or revision.</p>',
          'Save private note',null,{anchor:pick})
      }
    }
    if(!note) throw Error('This note changed. Open the request again.')
    switch(op) {
      case 'annotationViewNote':return document.getElementById(`annotation-${note.id}`)?.scrollIntoView({block:'center',behavior:'smooth'})
      case 'annotationJump': {
        const line = [...document.querySelectorAll('[data-annotation-line]')].find(button=>{
          const anchor = JSON.parse(button.dataset.annotationLine)
          return sameField(note.anchor,anchor) && anchor.start === note.anchor.start
        })
        line?.focus({preventScroll:true})
        return line?.scrollIntoView({block:'center',behavior:'smooth'})
      }
      case 'annotationSuggest': {
        const proposal = await api('annotationSuggestion',{project:data.project,id:data.item,annotationId:note.id,revision:note.revision})
        if(proposal) return reattach(data,note,proposal,true)
        notice('No unique exact match. Choose the new location on the current revision.')
        return startReattach(data,note)
      }
      case 'annotationPick':return startReattach(data,note)
      case 'annotationEdit':return openForm(data,'annotationSave','Edit private note',`<p>${esc(noteLocation(data,note.anchor))}</p>`+
        area('Note','body',note.body,5),'Save private note',note)
      case 'annotationFollowup':return openForm(data,'annotationFollowup','Create linked follow-up',`<p>${esc(noteLocation(data,note.anchor))}</p>
        <div class="prose">${esc(note.body)}</div><p>This creates an inbox request containing this note.</p>`,'Create follow-up',note)
      case 'annotationRemove':return openForm(data,'annotationRemove','Archive private note',`<div class="prose">${esc(note.body)}</div>`,
        'Archive note',note)
    }
  }

  async function submit(form) {
    const op = form.id
    const {p,item} = read()
    const scope = formScope
    if(!scope || scope.project !== p?.id || scope.id !== item?.id) throw Error('This request changed. Reopen the note.')
    const input = op === 'annotationSave' ? {...scope,body:new FormData(form).get('body')} : scope
    await api(op,input)
    const data = contextFor(p,item,scope.target)
    if(data) clear(data)
    form.closest('dialog').close()
    notice(({annotationSave:'Private note saved',annotationRemove:'Note archived',annotationReattach:'Note reattached',
      annotationFollowup:'Follow-up created'})[op])
    return refresh()
  }

  function handoff(target) {
    const {p,item} = read()
    const data = contextFor(p,item,target)
    if(!data) return ''
    const sendable = data.notes.filter(note=>note.current && !note.archived)
    if(!sendable.length) return ''
    const expected = target === 'plan' ? {version:data.plan.current} : {run:data.patch.run,head:data.patch.head}
    return `<fieldset class="annotation-handoff"><legend>Include private notes</legend>
      <input type="hidden" name="annotationScope" value="${esc(JSON.stringify(expected))}">
      ${sendable.map(note=>`<label><input type="checkbox" name="annotationIds" value="${esc(JSON.stringify([note.id,note.revision]))}">
        <span><strong>${esc(noteLocation(data,note.anchor))}</strong><span>${esc(note.body)}</span></span></label>`).join('')}</fieldset>`
  }

  function selection(form) {
    const values = new FormData(form)
    const checked = values.getAll('annotationIds').map(value=>JSON.parse(value))
    return checked.length ? {...JSON.parse(values.get('annotationScope')),annotationIds:checked.map(([id])=>id),
      annotationRevisions:checked.map(([,revision])=>revision)} : {}
  }

  return {setContext,renderPlan,renderDiff,action,submit,handoff,selection}
}
