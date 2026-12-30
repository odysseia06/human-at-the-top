function evidenceText(record,{esc,short},previous=false) {
  const commit=`<code title="${esc(record.head)}">${esc(short(record.head))}</code>`
  const result=record.status==='passed'?'passed':'failed'
  const source=record.kind==='test'?`Test ${result} · ${esc(record.name)}`:
    record.kind==='playtest'?`Playtest ${result} · ${esc(record.criterion)}`:
    record.kind==='manual'?'Manual observation':previous?'Previous gap':'Open gap'
  const detail=record.kind==='test'?`Report ${record.report}, result ${record.position}`:
    record.kind==='gap'?'':`Tested on <code>${esc(record.build)}</code>`
  return `<div class="criterionResult">
    <div><b>${source}</b> · ${commit}${detail?' · '+detail:''}</div>
    ${record.steps?`<div class="prose">Steps · ${esc(record.steps)}</div>`:''}
    ${record.note||record.observed?`<div class="prose">${esc(record.note||record.observed)}</div>`:''}
  </div>`
}

export function renderCriteria(section,ui) {
  if(!section?.rows.length)return ''
  const {esc,short,btn}=ui
  const {target,rows}=section
  return `<section class="criteria" aria-label="Criterion evidence">
    <div class="spread wrap"><h3>Criterion evidence</h3><code title="${esc(target.head)}">${esc(short(target.head))}</code></div>
    ${btn?'<small>Link a result, describe an observation or record a gap. This does not change approval.</small>':''}
    ${rows.map(row=>`<div class="criterion">
      <div class="spread wrap"><strong>${esc(row.text)}</strong>
        ${btn?btn('criterionLink',row.current?'Replace evidence':'Link evidence','edit','small',
          `data-slice="${esc(target.sliceId)}" data-line="${row.line}"`):''}</div>
      ${row.current?evidenceText(row.current,ui):'<small>No evidence linked for this commit.</small>'}
      ${row.earlier.length?`<details><summary>Earlier evidence (${row.earlier.length})</summary>
        ${row.earlier.map(r=>evidenceText(r,ui,true)).join('')}</details>`:''}
    </div>`).join('')}
  </section>`
}

export function archivedCriteria(records,ui) {
  if(!records?.length)return ''
  return `<details class="criteria"><summary>Earlier criterion evidence (${records.length})</summary>
    ${records.map(record=>`<div class="criterion"><strong>${ui.esc(record.text)}</strong>
      ${evidenceText(record,ui,true)}</div>`).join('')}</details>`
}

export function linkCriterion(el,item,{modal,select,field,area,esc,short}) {
  const view=item.criteriaView
  const section=[view.active,...view.shipped].find(s=>s?.target.sliceId===el.dataset.slice)
  const row=section?.rows.find(r=>r.line===Number(el.dataset.line))
  if(!row)throw Error('The criterion changed. Refresh the request.')
  const {target,choices}=section
  const labels={'':'Choose evidence'}
  for(const c of choices)labels[c.key]=c.kind==='test'?
    `Test ${c.status} · ${c.name} (report ${c.report}, result ${c.position})`:
    `Playtest ${c.status} · ${c.criterion} · ${c.build}`
  labels.manual='Describe a manual observation'
  labels.gap='Record a remaining gap'
  modal(row.current?'Replace evidence':'Link evidence',
    `<div><small>${esc(section.title)} · ${esc(short(target.head))}</small><p class="prose">${esc(row.text)}</p></div>`+
    select('Evidence','source',labels,'')+
    (choices.length?'':'<small>No individual test or playtest results are available for this commit.</small>')+
    '<div class="criterionFields"></div>'+
    (row.current?'<small>The current selection will stay in Earlier evidence.</small>':''),
    'Save evidence','criterionLink')
  const form=document.querySelector('dialog #criterionLink')
  form.criterion={target,line:row.line,text:row.text,previous:row.current?.id??null,route:location.hash}
  const source=form.elements.source
  source.required=true
  source.addEventListener('change',()=>{
    const option=choices.find(c=>c.key===source.value)
    form.querySelector('.criterionFields').innerHTML=source.value==='manual'?
      field('Tested build or commit','build')+area('What did you observe?','observed','',3):
      source.value==='gap'?area('What remains to check?','note','',3):
      option?evidenceText({...option,head:target.head},{esc,short}):''
  })
}

export function criterionInput(form,project,item) {
  const {target,line,text,previous,route}=form.criterion
  if(location.hash!==route || project!==target.project || item?.id!==target.request)
    throw Error('The request changed. Reopen the criterion.')
  return {...Object.fromEntries(new FormData(form)),project,id:item.id,target,line,text,previous}
}
