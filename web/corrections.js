const count=(n,unit)=>n+' '+unit+(n===1?'':'s')
const total=(links,requests)=>count(links,'revision')+' across '+count(requests,'request')
const request=r=>JSON.stringify([r.project,r.itemId])
const identity=({project,itemId,roundId})=>JSON.stringify({project,itemId,roundId})
const kinds={instruction:'Instruction',check:'Regression check'}

export function createCorrections({api,btn,esc,modal,notice,section,select,jump,reasons}) {
  function evidence(refs,names) {
    return Array.from(Map.groupBy(refs,request).values(),list=>{
      const {project,itemId}=list[0]
      const label=Array.from(new Set(list.map(r=>reasons[r.reason]))).join(', ')
      return jump(project,'item/'+itemId+'/activity',
        `${esc(names.get(project))} #${itemId} · ${esc(label)}`,'small')
    }).join('')
  }
  function panel({groups,available},names,scope,busy) {
    const title=section('Recurring corrections',available?btn('editCorrection','Link revisions','add','small'):'')
    const help=scope?'Links spanning projects appear under All real projects.':'Include revisions from any date. Only you can apply a draft.'
    if(!groups.length)return title+`<p>Link the same requirement across two requests to draft an instruction or check.
      ${available?help:'Start with a revision labeled Missed requirement, Regression or Multiple reasons.'}</p>`
    return title+`<p>${help}</p><div class="panel correctionList">${groups.map(g=>{
      const data=`data-id="${esc(g.id)}"`
      return `<article>
        <div class="spread wrap"><b>${total(g.refs.length,g.requests)}</b>
          <div class="actions">${btn('editCorrection','Edit links','edit','small plain',data)}${btn('deleteCorrection','Remove','','small plain',data)}</div></div>
        <div class="correctionRefs">${evidence(g.refs,names)}</div>
        ${g.draft?`<div class="correctionDraft">
          <div class="spread wrap"><b>Draft ${kinds[g.kind].toLowerCase()}</b><div class="actions">${btn('copyCorrection','Copy draft','','small',data)}
            ${!busy&&g.targets.length?btn('startWorkflowTrial','Start trial','','small',data):''}</div></div>
          <div class="draftText">${esc(g.draft)}</div></div>`:
          `<div>${esc(g.requirement)}</div><small>${g.missing?count(g.missing,'revision')+' unavailable. Update the links to review a draft.':
            'Link a second request about this requirement to see a draft.'}</small>`}
      </article>`
    }).join('')}</div>`
  }
  function controls(group,scope) {
    const hidden=(name,value)=>`<input type="hidden" name="${name}" value="${esc(value)}">`
    return hidden('scope',scope)+(group?hidden('groupId',group.id)+hidden('version',group.version):'')
  }
  async function action(el,learn,names) {
    const {do:op,id}=el.dataset,{scope}=learn
    const group=learn.corrections.groups.find(g=>g.id===id)
    if(op==='copyCorrection') {
      try {
        await navigator.clipboard.writeText(group.draft)
        notice('Draft copied')
      } catch {
        const range=document.createRange()
        range.selectNodeContents(el.closest('.correctionDraft').querySelector('.draftText'))
        window.getSelection().removeAllRanges()
        window.getSelection().addRange(range)
        notice('Draft selected. Use the copy command on your device.')
      }
      return
    }
    if(op==='deleteCorrection')return modal('Remove these links?',controls(group,scope)+
      `<p>${esc(group.requirement)}</p><p>This removes the local group and its draft. Original revisions and saved trials stay in place.</p>`,
      'Remove','removeCorrection')
    const choices=await api('correctionChoices',{scope})
    if(el.isConnected===false)return
    const linked=new Set(group?.refs.map(identity))
    const rows=choices.map(r=>{
      const value=identity(r)
      return `<label class="correctionOption"><input type="checkbox" name="evidence" value="${esc(value)}"${linked.has(value)?' checked':''}>
        <span>${esc(names.get(r.project))} #${r.itemId} · ${esc(r.title)}
        <small>${esc(reasons[r.reason])} · ${esc(new Date(r.time).toLocaleString())}</small></span></label>`
    }).join('')
    modal(group?'Edit linked revisions':'Link revisions',controls(group,scope)+`
      <label>Expected behavior<textarea name="requirement" rows="2" required maxlength="240"
        placeholder="The selected filter survives a reload.">${esc(group?.requirement||'')}</textarea></label>
      ${select('Draft type','kind',kinds,group?.kind||'instruction')}
      <p>Choose revisions about this requirement from any date. Link a second request to see a draft. Files and agent settings stay unchanged.</p>
      ${group?.missing?'<p class="warn">Saving replaces any unavailable links with your current selection.</p>':''}
      <label>Find a revision<input type="search" name="findRevision" placeholder="Project, request, title or reason"></label>
      <fieldset class="correctionChoices"><legend aria-live="polite">${total(linked.size,group?.requests||0)} selected</legend>
        <div class="panel">${rows}<p class="empty" ${choices.length?'hidden':''}>No matching revisions.</p></div>
      </fieldset>`,'Save links','saveCorrection',true)
  }
  return {panel,action}
}

export function filterCorrections(form) {
  const filter=form.elements.findRevision.value.trim().toLowerCase()
  const rows=form.querySelectorAll('.correctionOption')
  let visible=0
  for(const row of rows) {
    row.hidden=!row.textContent.toLowerCase().includes(filter)
    if(!row.hidden)visible++
  }
  form.querySelector('.empty').hidden=!!visible
  const selected=new FormData(form).getAll('evidence').map(v=>JSON.parse(v))
  form.querySelector('legend').textContent=total(selected.length,new Set(selected.map(request)).size)+' selected'
}
