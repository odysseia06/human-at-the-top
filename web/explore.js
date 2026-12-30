const hidden=(name,value,esc)=>`<input type="hidden" name="${name}" value="${esc(value)}">`
const choiceName=key=>'Option '+key.toUpperCase()

export function createExplore({esc,btn,nav,heading,section,when,empty,area,field,modal}) {
  const back=()=>nav('explore','All explorations','back','subtle')
  function list(records) {
    const group=(name,rows)=>rows.length?section(name,`<span class="count">${rows.length}</span>`)+
      `<div class="panel">${rows.map(r=>`<a class="exploreRow" href="#explore/${esc(r.id)}">
        <div class="spread wrap"><strong>${esc(r.title)}</strong>${when(r.updated)}</div>
        <div class="spread wrap"><span>${esc(r.question)}</span><small class="blue">${r.requestId?'Request #'+r.requestId:
          r.choice?choiceName(r.choice)+' chosen':'Compare options'}</small></div></a>`).join('')}</div>`:''
    return heading('Explore',btn('createExploration','New exploration','add','primary'))+
      '<p>Compare two behaviors and decide what to playtest. Only a choice you turn into a request enters the inbox.</p>'+
      (records.length?group('Open',records.filter(r=>!r.shelved&&!r.requestId))+
        group('Set aside',records.filter(r=>r.shelved))+group('In requests',records.filter(r=>r.requestId)):
        empty('No explorations yet. Save two options and a question to compare them here.'))
  }

  function render(data,id) {
    if(!id)return list(data.records)
    const r=data.records.find(row=>row.id===id)
    if(!r)return back()+empty('This exploration is unavailable in this project.')
    const open=!r.shelved&&!r.requestId
    const option=key=>{
      const chosen=r.choice===key
      return `<section class="panel exploreOption${chosen?' picked':''}">
        <div class="spread wrap"><h3>${choiceName(key)}</h3>${chosen?'<b class="tag blue">Chosen</b>':''}</div>
        <div class="prose">${esc(r[key])}</div>
        ${open?btn('chooseExploration',chosen?'Edit reason':'Choose '+key.toUpperCase(),chosen?'edit':'check','small',`data-choice="${key}"`):''}
      </section>`
    }
    return `<div class="spread wrap">${back()}<div class="actions">
      ${open?btn('editExploration','Edit','edit','small')+btn('shelveExploration','Set aside','','small'):
        r.shelved?btn('resumeExploration','Resume','running','small'):''}</div></div>
      <h1>${esc(r.title)}</h1>
      <div class="meta">${r.shelved?'Set aside':r.requestId?'Request created':r.choice?'Choice recorded':'Comparing'} · Updated ${when(r.updated)}</div>
      <section class="exploreQuestion"><h2>Playtest question</h2><div class="prose">${esc(r.question)}</div></section>
      <div class="explorePair">${option('a')}${option('b')}</div>
      ${r.notes?section('Playtest notes')+`<div class="prose">${esc(r.notes)}</div>`:''}
      ${r.choice?`<section class="exploreDecision panel"><div class="spread wrap">
        <h2>You chose ${choiceName(r.choice)}</h2>
        ${r.requestId?nav('item/'+r.requestId+'/plan','Open request #'+r.requestId,'next','button'):
          open?btn('promoteExploration','Create request','next','primary'):''}</div>
        ${r.reason?`<div class="prose">${esc(r.reason)}</div>`:''}
        ${open?'<p>Review the title and chosen behavior before creating an inbox request.</p>':''}</section>`:
        '<p>Recording a choice leaves the queue unchanged.</p>'}`
  }

  function action(el,data,id) {
    const {do:op,choice}=el.dataset
    const r=data.records.find(row=>row.id===id)
    if(op!=='createExploration'&&!r)throw Error('Reopen the exploration.')
    const controls=hidden('project',data.project,esc)+(r?hidden('explorationId',r.id,esc)+hidden('version',r.version,esc):'')
    if(op==='createExploration'||op==='editExploration') {
      const behavior=k=>area(choiceName(k),k,r?.[k],4,true,k==='a'?'Describe the first behavior.':'How would the alternative work?')
      return modal(r?'Edit exploration':'New exploration',controls+
        field('Title','title',r?.title,'What are you deciding?')+
        area('Playtest question','question',r?.question,2,true,'What would help you tell the options apart?')+
        `<div class="explorePair">${behavior('a')}${behavior('b')}</div>`+
        area('Playtest notes (optional)','notes',r?.notes,3,false,'What did you observe?')+
        (r?.choice?'<p>Changing the title, question or either option clears your choice and reason.</p>':
          '<p>Stays in this project. Saving does not create work or call an agent.</p>'),'Save exploration',op,true)
    }
    if(op==='chooseExploration')return modal('Choose '+choiceName(choice)+'?',controls+hidden('choice',choice,esc)+
      `<div class="prose">${esc(r[choice])}</div>`+area('Reason (optional)','reason',choice===r.choice?r.reason:'',4,false)+
      '<p>This records your choice. You can create a request separately.</p>','Save choice',op)
    if(op==='promoteExploration')return modal('Create a feature request?',controls+
      `<div><small>Title</small><h3>${esc(r.title)}</h3></div>
      <div><small>Details · ${choiceName(r.choice)}</small><div class="prose">${esc(r[r.choice])}</div></div>
      <p>The exploration will stay linked and become read-only. Only the title and chosen behavior go into the inbox. Planning and approval come later.</p>`,
      'Create request',op)
    const shelve=op==='shelveExploration'
    return modal(shelve?'Set this exploration aside?':'Resume this exploration?',controls+
      `<strong>${esc(r.title)}</strong><p>Both options and any choice stay saved. This leaves the work queue unchanged.</p>`,
      shelve?'Set aside':'Resume',op)
  }
  return {render,action}
}
