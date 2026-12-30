import {icon} from './icons.js'
import {renderTestResults} from './test-results.js'
import {renderCriteria} from './criteria.js'

// A check without a result says why: it timed out, was stopped or could not run.
export const checkStatus=check=>!check?'No result':check.status!=='error'?check.status:
  ({timeout:'timed out',stopped:'stopped'})[check.cause] || 'could not run'

export function currentReview(run) {
  const reviews=run.reviews.filter(v=>v.head===run.head)
  return {check:run.checks.findLast(c=>c.head===run.head),reviews,
    missing:['planner','reviewer'].filter(role=>!reviews.some(v=>v.role===role))}
}

// Check the target after fetching the full diff and again on submission.
export async function mergePreview(api,read) {
  const {project,item,route,version}=read()
  const {id:runId,base,head}=item.run
  const target={project,id:item.id,runId,base,head}
  function confirm() {
    const now=read(),run=now.item?.run
    if(now.version!==version || now.route!==route || now.project!==project ||
      now.item?.id!==target.id || !run || run.id!==runId || run.base!==base || run.head!==head)
      throw Error('The request changed. Open Review & merge again.')
    return target
  }
  const patch=await api('diff',target)
  confirm()
  return {patch,confirm}
}

export function matchesRun(project,item,data) {
  return project.id===data.project && item.id===data.item &&
    item.run.id===data.run && item.run.head===data.head
}

export function matchesRevision(project,item,data) {
  const run=item.run
  if(!run)return !data
  const decision=run.rounds?.findLast(r=>r.ownerDecision)
  if(!data)return !decision && !item.events?.some(e=>e.role==='owner'&&e.revision)
  return matchesRun(project,item,data) && (!data.from || data.from===decision?.head)
}

export function reviewEvent(events, review) {
  if(review.spawnId)return events.find(e=>e.spawnId===review.spawnId)
  // Older verdicts predate session IDs. Only link an unambiguous recorded reply.
  if(!review.head || !review.role || !review.summary)return
  const matches=events.filter(e=>{
    if(!e.spawnId || e.phase!=='review' || e.head!==review.head || e.role!==review.role)return false
    try {
      const reply=JSON.parse(e.text)
      return reply.verdict===review.verdict && reply.summary===review.summary
    } catch { return false }
  })
  if(matches.length===1)return matches[0]
}

export function trialRow(test,step) {
  const offset=step===1?3*3600000:0
  const value=new Date(Date.parse(test.stamp)+offset).toISOString().slice(0,10)
  return {value,pass:value===test.expected}
}

export function verdict(run) {
  if(run.cancelled)return 'Cancelled'
  if(run.rows.length!==3)return 'Running'
  if(!run.rows[0].pass || !run.rows[2].pass)return 'Inconclusive'
  return run.rows[1].pass?'Missed this change':'Caught this change'
}

export function createEvidence({esc,btn,nav,short}) {
  const patch = text => `<pre class="diff">${text.split('\n').map(line=>`<span class="${line.startsWith('+')?'plus':line.startsWith('-')?'minus':line.startsWith('@@')?'hunk':''}">${esc(line)}</span>`).join('\n')}</pre>`
  function revision(project,item,data) {
    const run=item.run
    if(!data || !matchesRevision(project,item,data))return ''
    const {from,head,notes=[],otherFiles}=data
    const {check,reviews,missing}=currentReview(run)
    const verdicts=reviews.some(v=>v.verdict==='changes')?'Changes requested':
      missing.length?`${2-missing.length} of 2 verdicts`:'Both reviewers approved'
    const range=from ? `<div class="meta"><code>${short(from)}${data.pending?'':' → '+short(head)}</code>
      ${data.pending?'Revision requested':`<span>${check?'Check ':''}${esc(checkStatus(check))}</span><span>${verdicts}</span>`}</div>` : ''
    const files=otherFiles===null ? '<p>Could not list files without a selected note.</p>'
      : otherFiles?.length ? `<details><summary>Changed files without a selected note (${otherFiles.length})</summary>
        <ul>${otherFiles.map(file=>`<li><code>${esc(file)}</code></li>`).join('')}</ul></details>` : ''
    const change=data.unavailable ? `<p class="warn">${esc(data.unavailable)}</p>`
      : data.pending ? '<p>No new commit since your request.</p>'
      : data.patch || data.clipped ? `${files}${data.clipped?'<p class="warn">The diff was truncated. Some changes may be missing.</p>':''}${patch(data.patch)}`
      : '<p>No net changes between these commits.</p>'
    return `<section class="revisionCompare">
      <div class="spread wrap"><h2>Since my revision</h2>${nav('item/'+item.id+'/diff','Full patch','code','button small')}</div>
      ${range}
      ${data.guidance?`<div class="revisionRequest"><b>Your request</b><div class="prose">${esc(data.guidance)}</div></div>`:''}
      ${notes.map(n=>`<article><code>${esc(n.location)}</code><div class="prose">${esc(n.body)}</div>
        <details><summary>Original lines</summary><pre>${esc(n.excerpt)}</pre></details></article>`).join('')}
      ${change}
    </section>`
  }
  const history=new Map()
  let active,selected,record,timer
  const lines=file=>file.lines.map(l=>`<div class="${l.added?'added':''}"><small>${l.number} ${l.added?'+':' '}</small><code>${esc(l.text)}</code></div>`).join('')
  function runPanel(test,run) {
    if(!run)return ''
    const status=verdict(run)
    return `<section class="trialResult" tabindex="-1" aria-live="polite"><h3>Trial #${run.id} · ${status}</h3>
      <p>Expected <code>${test.expected}</code> at line ${test.number}</p>
      ${['Control','Changed','Restored'].map((phase,n)=>{
        const row=run.rows[n]
        return `<div class="spread"><span>${phase}</span><code>${row?.value||'—'}</code><b class="${!row?'':row.pass?'green':'red'}">${row?row.pass?'Passed':'Failed':run.cancelled?'Skipped':'Waiting'}</b></div>`
      }).join('')}
      <p>${({'Caught this change':'The changed date fails the assertion. Restoring UTC makes it pass again.',
        'Missed this change':'This timestamp is noon in UTC. Both clocks land on the same day, so the test misses a midnight shift.',
        'Inconclusive':'The control or restoration failed.','Cancelled':'The trial stopped before all three observations.'})[status]||''}</p></section>`
  }
  function display(mode='') {
    const panel=document.querySelector('#witness')
    if(!panel||!active)return
    const {daybook,head}=active
    const test=daybook[selected],past=history.get(head)||[]
    const run=record?.test===selected?record:null
    const locked=timer?'disabled':''
    panel.innerHTML=`<div class="testPicker">${daybook.map((test,n)=>btn('testCase',(test.added?'Added':'Existing')+' · '+test.name,'check',n===selected?'selected':'',`data-index="${n}" ${locked}`)).join('')}</div>
      <h2>${test.name}</h2>
      <p>${selected===0?'A timestamp just after midnight in Istanbul belongs to the preceding day in UTC.':'This example checks a zero-padded month and day at noon UTC.'}</p>
      <small>daybook.test.mjs · Line ${test.number}</small><div class="testLines">${lines({lines:[test]})}</div>
      <h3>Would this test catch the old bug?</h3><p>Hold the assertion fixed. Switch from UTC to the local day at UTC+03, then restore UTC.</p>
      <div class="spread wrap">${timer?btn('stopTrial','Cancel trial','close'):btn('startTrial',run?'Run again':'Run sample trial','running','primary')}<small>Witness · Daybook simulation only</small></div>
      ${runPanel(test,run)}
      ${run&&!timer?btn('testCase','Compare the '+(selected?'midnight':'padding')+' test','next','plain',`data-index="${1-selected}"`):''}
      ${past.length?'<h3>Trial history</h3><small>Replay without rerunning · This window only</small>'+past.map(r=>btn('replay','#'+r.id+' · '+daybook[r.test].name+' · '+verdict(r),'clock','plain',`data-index="${r.id}" ${locked}`)).join(''):''}`
    if(mode==='result')panel.querySelector('.trialResult')?.focus()
    if(mode==='select')panel.scrollIntoView({block:'start'})
  }
  function stop(cancelled) {
    clearTimeout(timer)
    timer=null
    record.cancelled=cancelled
    const past=history.get(active.head)||[]
    history.set(active.head,[record,...past].slice(0,20))
    display('result')
  }
  function action(op,index) {
    if(!active)return
    const past=history.get(active.head)||[]
    if(op==='stopTrial'&&timer)return stop(true)
    if(timer)return
    if(op==='replay') {
      record=past.find(r=>r.id===Number(index))
      selected=record.test
      return display('result')
    }
    if(op==='testCase') {
      selected=Number(index)
      record=past.find(r=>r.test===selected)
      return display('select')
    }
    record={id:(past[0]?.id||0)+1,test:selected,rows:[]}
    function step() {
      record.rows.push(trialRow(active.daybook[selected],record.rows.length))
      if(record.rows.length===3)return stop(false)
      timer=setTimeout(step,550)
      display()
    }
    timer=setTimeout(step,450)
    display()
  }
  function render(i,data) {
    if(active?.head!==data.head) {
      if(timer)stop(true)
      active=data;selected=0;record=history.get(data.head)?.find(r=>r.test===0)
    }
    const check=i.run.checks.findLast(c=>c.head===data.head)
    return `<div class="testDetail"><div class="spread wrap"><h2>Tests in this patch</h2>${nav('item/'+i.id+'/diff','View changes','code','subtle')}</div>
      <p>Local check · ${esc(checkStatus(check))} · <code>${short(data.head)}</code></p>
      ${renderTestResults(check,esc)}
      ${renderCriteria(i.criteriaView?.active,{esc,short,btn})}
      ${check?`<details><summary>Check output</summary><pre>${esc(check.output)}</pre></details>`:''}
      ${data.truncated?'<p class="warn">The diff was truncated. Some tests may be missing.</p>':''}
      ${data.daybook?'<div id="witness"></div>':`<p>Likely tests from changed files and named test blocks. A passing command alone cannot establish which assertions ran.</p>${data.files.map(file=>`<article>
      <h3>${esc(file.path)}</h3>${file.lines.filter(l=>l.name).map(l=>`<p>${l.added?'Added':'Context'} · ${esc(l.name)}</p>`).join('')}
      <p>${file.lines.filter(l=>l.added&&l.assertion).length} added lines with assertion markers</p>
      <div class="testLines">${lines(file)}</div></article>`).join('')||'<p>No test additions recognized in the visible patch. Inspect the changes and the check output.</p>'}`}</div>`
  }
  return {render,display,action,revision,patch}
}
