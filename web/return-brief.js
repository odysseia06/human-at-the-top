const briefText=value=>value?.length>240?value.slice(0,240)+'…':value

function linkedResult(result,esc) {
  if(!result)return 'No evidence linked for this criterion.'
  const source={test:'Named test',manual:'Manual observation',playtest:'Playtest',gap:'Open gap'}[result.kind]
  const label=result.status?source+' '+result.status:source
  return [label,result.build,briefText(result.name||result.observed||result.note)].filter(Boolean).map(esc).join(' · ')
}

function changes(data,{esc,short,nav}) {
  const {status,base,head,shipment,log,paths,code,test}=data
  if(status==='no-checkpoint')return '<p>No checkpoint yet. Mark the groups you understand in a Change Brief to set one.</p>'
  if(status==='empty')return '<p>No new commits since your checkpoint.</p>'
  if(status==='unavailable')return '<p>Could not verify the range. Check for missing or divergent history or more than 3,000 commits.</p>'
  const flags={deleted:'Deleted in this change',removed:'Missing at HEAD',changed:'Changed again since merge',unknown:'Could not check current path'}
  const flag=file=>file.state==='moved'?'Moved to '+esc(file.to):flags[file.state]
  const example=(file,label)=>file?`<details><summary>${label} · <code>${esc(file.path)}</code>
    ${flag(file)?`<span class="returnFlag"> · ${flag(file)}</span>`:''}</summary>
    ${file.patch?`<pre>${esc(file.patch)}</pre>`:'<p>Committed diff unavailable.</p>'}</details>`:
    `<p>No recognizable ${label.toLowerCase()} file changed.</p>`
  const criterion=shipment?.criterion
  return `${shipment?`<div class="spread wrap"><strong>${esc(briefText(shipment.sliceTitle))}</strong>
      ${nav('item/'+shipment.itemId+'/plan','Request #'+shipment.itemId,'next','subtle')}</div>
      ${criterion?`<div>Approved behavior · ${esc(briefText(criterion.text))}</div>
      <div class="returnResult">${linkedResult(criterion.current,esc)} · <code>${esc(short(shipment.head))}</code></div>`:
      '<p>Saved criterion evidence unavailable.</p>'}`:''}
    <div class="meta">${data.slices} matched slice${data.slices===1?'':'s'}${data.partial?' · Includes partial slices':''}
      ${data.unmatched?' · '+data.unmatched+' commit'+(data.unmatched===1?'':'s')+' without a unique shipment':''}
      ${data.brief?nav('brief/'+data.brief,'Saved Change Brief','book','subtle'):''}</div>
    ${log?`<div class="returnLog"><small>Latest commits</small>${log.split('\n').map(line=>`<div>${esc(briefText(line))}</div>`).join('')}</div>`:'<p>Commit subjects unavailable.</p>'}
    <div class="meta">${shipment?'Slice '+esc(short(shipment.base))+' → '+esc(short(shipment.head)):'Checkpoint → HEAD'}
      ${paths?' · '+paths+' changed path'+(paths===1?'':'s')+' · Source alone cannot show which tests ran.':''}</div>
    ${paths===null?'<p>Changed paths unavailable.</p>':paths===0?'<p>No net file changes.</p>':`
      ${example(code,'Code')}${example(test,'Test')}`}`
}

function openQuestion(q,{esc,short,nav}) {
  if(!q)return '<p>No open questions.</p>'
  const states={unchanged:'File unchanged',changed:'File changed · check original lines',removed:'Missing at HEAD',
    unavailable:'Original reference unavailable',unknown:'Could not check current path'}
  return `<strong>${esc(briefText(q.text))}</strong>
    <div class="meta">${esc(q.group)} · ${esc(short(q.head))}
      ${q.brief?nav('brief/'+q.brief,'Original brief','book','subtle'):'Original brief unavailable'}</div>
    ${q.anchors.map(a=>`<div><code>${esc(a.path)}${a.lines?':'+esc(a.lines.join('–')):''} @ ${esc(short(a.commit))}</code>
      <span class="${a.state==='unchanged'?'':'returnFlag'}"> · ${a.state==='moved'?'Moved to '+esc(a.to):states[a.state]}</span></div>`).join('')}
    ${q.omitted?`<small>${q.omitted} more references in Catch Up.</small>`:''}`
}

export function renderReturnBrief(data,ui) {
  const {esc,short,nav,when}=ui
  const {decision,base,head,question}=data
  return `<div class="reading returnBrief">
    <div class="meta">${base?'Checkpoint '+esc(short(base))+' → ':''}${head?'HEAD '+esc(short(head)):'HEAD unavailable'} · Committed changes only</div>
    <article><h2>Last recorded decision</h2>
      ${decision?`<div class="spread wrap"><strong>${esc(briefText(decision.text))}</strong>${when(decision.time)}</div>
        <div class="meta">${nav('item/'+decision.itemId+'/activity','#'+decision.itemId+' · '+briefText(decision.title),'next','subtle')}
          ${decision.head?'<code>'+esc(short(decision.head))+'</code>':''}</div>`:'<p>No recorded decision yet.</p>'}</article>
    <article><h2>Since your checkpoint</h2>${changes(data,ui)}</article>
    <article><h2>Oldest open question</h2>${openQuestion(question,ui)}</article>
    <small>Reading this brief leaves your checkpoint and merge approvals unchanged.</small>
  </div>`
}
