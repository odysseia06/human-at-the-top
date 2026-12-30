import {icon} from './icons.js'
import {face} from './art.js'

const columns=[
  ['Needs you','alert',['ready','blocked','plan']],
  ['In progress','running',['planning','running','merging','queued']],
  ['Backlog','inbox',['inbox']],
  ['Shipped','check',['shipped']]
]
const phases={work:'Implement',route:'Assign',plan:'Plan',review:'Review',reconcile:'Reconcile',read:'Analyze',task:'Task'}
const phase=run=>phases[run.phase]||'Session'
const date=stamp=>new Date(stamp).toLocaleString(undefined,{month:'short',day:'numeric',hour:'2-digit',minute:'2-digit',second:'2-digit'})
const duration=run=>run.seconds==null?run.status:run.seconds<60?run.seconds.toFixed(1)+'s':Math.floor(run.seconds/60)+'m '+Math.round(run.seconds%60)+'s'
const key=(project,item)=>project.id+'/'+item.id
const count=(n,s)=>n+' '+s+(n===1?'':'s')
export const stagesFor=status=>columns.findIndex(c=>c[2].includes(status))

export function createWorkspace({esc,nav,btn,tag,api,read,refresh,empty,decisions}) {
  let groups=[],filter='',selection=null,zoom=0,instant=null
  let order=JSON.parse(localStorage.getItem('hatt-order')||'[]')
  const jump=(id,route,body,cls='',label='')=>`<button class="${cls}" data-do="switch" data-id="${id}" data-route="${route}" ${label?`aria-label="${esc(label)}" title="${esc(label)}"`:''}>${body}</button>`
  const load=async()=>{groups=await api('workspace')}
  function meters(usage) {
    return `<a class="capacity" href="#usage" aria-label="Subscriptions">${['codex','claude'].map(provider=>{
      const r=usage[provider].current
      const w=r?.windows.find(v=>v.minutes===10080&&!v.bucket)||r?.windows.find(v=>v.minutes===10080)
      const used=w?.used
      return `<span title="${r?.stale?'Last known weekly usage':'Weekly usage'}">${provider==='codex'?'Codex':'Claude'} <b>${used==null?'—':(r.stale?'~':'')+Number(used.toFixed(1))+'%'}</b>${used==null?'':`<progress max="100" value="${used}"></progress>`}</span>`
    }).join('')}</a>`
  }
  function scope() {
    const {page,p,param}=read()
    return (page==='board'&&param!=='project')||(['routes','time'].includes(page)&&!param)
      ? groups.filter(g=>!g.demo||groups.length===1||localStorage.getItem('hatt-hide-demo')!=='yes')
      : groups.filter(g=>g.id===p.id)
  }
  function card({group:g,item:i}) {
    const participants=g.runs.filter(r=>r.itemId===i.id)
    const agents=participants.filter((r,n)=>n===participants.findIndex(o=>o.role===r.role)).slice(0,3)
    const label=`<span class="spread"><span>${icon('folder',14)} ${esc(g.name)}${g.demo&&groups.length>1?' (sample)':''} <small>#${i.id}</small></span><span>${icon(i.kind.toLowerCase(),14)} ${i.kind}</span></span>`
    return `<div class="ticket" draggable="true" data-key="${key(g,i)}">
      ${jump(g.id,'item/'+i.id+'/activity',`
      <span class="cardBody">${label}<strong>${esc(i.title)}</strong>${tag(i.status)}</span>`,'ticketOpen')}
      ${decisions.summary(i.decision,g.id,i.id,{primary:!['running','planning','merging'].includes(i.status)||i.decision?.action?.icon==='chip'})}
      <div class="spread ticketFoot">${agents.length?jump(g.id,'routes/'+i.id,agents.map(a=>face(a.name)).join('')+`<span>${esc(agents.map(a=>a.name).join(', '))}</span>`,'faces','Agent routes · '+agents.map(a=>a.name).join(', ')):'<small>Unassigned</small>'}
      <div>${i.hasRun&&i.head?jump(g.id,'item/'+i.id+'/tests',icon('meter',15)+' Tests','testLink'):''}
      ${jump(g.id,'item/'+i.id+'/activity',icon('chat',15)+' '+i.messages,'comments',count(i.messages,'message')+' · '+i.title)}</div></div></div>`
  }
  function studio(visible, permissions, dest) {
    const owner=visible.filter(r=>stagesFor(r.item.status)===0)
    const inbox=visible.filter(r=>r.item.status==='inbox')
    const current=owner.find(r=>!r.group.demo)||inbox.find(r=>!r.group.demo)||owner[0]||inbox[0]
    if(current) {
      const {group:g,item:i}=current
      const title=i.status==='inbox'?count(inbox.length,'request')+' to triage':count(owner.length,'decision')+' waiting'
      return `<h2>${title}</h2><p>${esc(g.name)}${g.demo?' (sample)':''} #${i.id} · ${esc(i.title)}</p>
        ${i.decision?.action ? jump(g.id,i.decision.action.route,esc(i.decision.action.label)+icon('arrow'),'studioLink') : ''}`
    }
    if(permissions>0)return `<h2>${count(permissions,'permission request')} waiting</h2><p>Check the requested access before allowing a tool to run.</p>`
    const active=visible.filter(r=>stagesFor(r.item.status)===1)
    if(active.length)return `<h2>${count(active.length,'request')} in progress</h2>${nav('time'+dest,'Open timeline','arrow','studioLink reverse')}`
    return `<h2>${filter&&!visible.length?'No matching work':'No decisions waiting'}</h2>
      <p>${filter?'Showing '+filter.toLowerCase()+'s only.':visible.length?'All requests on this board have shipped.':'New requests will appear here.'}</p>`
  }
  function board() {
    const {param,p}=read()
    const projects=scope()
    const list=projects.flatMap(group=>group.items.filter(i=>stagesFor(i.status)>=0).map(item=>({group,item})))
    const visible=list.filter(({item})=>!filter||item.kind===filter)
    const rank=({group,item})=>{const n=order.indexOf(key(group,item));return n<0?Infinity:n}
    visible.sort((a,b)=>rank(a)-rank(b)||b.item.updated.localeCompare(a.item.updated))
    const running=projects.flatMap(g=>g.runs).filter(r=>r.status==='running').length
    const dest=param?'/project':''
    const real=projects.find(g=>!g.demo && g.id===p.id)||projects.find(g=>!g.demo)
    const permissions=projects.reduce((sum,g)=>sum+g.permissions.length,0)
    const observations=projects.flatMap(g=>g.providerLimits.map(value=>({...value,project:g.name,projectId:g.id})))
    const handoff=permissions>0||visible.some(({item})=>stagesFor(item.status)===0||item.status==='inbox')
    const expanded=localStorage.getItem('hatt-studio')!=='hidden'
    const toggle=expanded?'Hide Ferry Office':'Show Ferry Office'
    return `<div class="boardHead"><div class="heading"><div class="actions"><h1>Work board</h1>
      ${btn('studio','','down','plain studioToggle',`aria-expanded="${expanded}" aria-controls="studio" title="${toggle}" aria-label="${toggle}"`)}</div><div class="actions">
      ${!param&&groups.length>1&&groups.some(g=>g.demo)?btn('showDemo',projects.some(g=>g.demo)?'Hide sample':'Show sample','','plain'):''}
      ${nav('work','List','work','subtle')}
      ${real?btn('switch','Explore','idea','plain',`data-id="${real.id}" data-route="explore"`):''}
      ${real?btn('captureOn','New request','add','primary',`data-id="${real.id}"`):btn('connect','Connect project','add','primary')}</div></div>
      <div id="studio" ${expanded?'':'hidden'}>
        <div>${studio(visible,permissions,dest)}</div>
        <img width="2172" height="724" alt="" draggable="false" src="/ferry/${handoff?'handoff':'crossing'}.png">
      </div></div>
      ${permissions>0?nav('overview',count(permissions,'permission request')+' waiting','alert','subtle urgent'):''}
      ${decisions.limits(observations)}
      <div class="spread wrap boardBar"><div class="segments">${['','Feature','Bug','Idea'].map(k=>btn('kind',(k?k+'s':'All work')+'  '+list.filter(r=>!k||r.item.kind===k).length,null,k===filter?'selected':'',`data-kind="${k}"`)).join('')}</div>
      <div class="actions">${nav('time'+dest,count(running,'active agent'),'running','subtle')}${nav('routes'+dest,'View routes','branch','subtle')}</div></div>
      <div class="kanban">${columns.map(([name,ic],stage)=>{
        const rows=visible.filter(r=>stagesFor(r.item.status)===stage)
        return `<section data-stage="${stage}"><h3>${icon(ic,16)}${name}<small>${rows.length}</small></h3>
          ${rows.map(card).join('')||`<div class="noWork">${filter?'No matching work':(['No decisions waiting','No work running','No open requests','No merges yet'])[stage]}</div>`}</section>`
      }).join('')}</div>`
  }
  function threadList(i) {
    const rows=[...read().p.items].sort((a,b)=>b.updated.localeCompare(a.updated))
    return `<div class="threadList"><h2>Conversations</h2>${rows.map(r=>`<a href="#item/${r.id}/activity" class="${r===i?'selected':''}">
      ${face(r.events.findLast(e=>e.spawnId)?.agent)||icon('chat')}
      <span>${esc(r.title)}<small>#${r.id} · ${count(r.events.length,'message')}</small></span></a>`).join('')}</div>`
  }
  function chats() {
    const {p}=read()
    return `<h1>Conversations</h1>${p.items.length?threadList(null):empty('No requests in this project yet.')}`
  }
  function node(r) {
    const status=esc(r.outcome||r.status)
    return `<button class="runNode ${r.id===selection?'chosen':''}" data-do="pickRun" data-id="${r.id}" title="${phase(r)} · ${status}">${face(r.name)}
    <span><b>${esc(r.name)}</b><small>${phase(r)}${zoom?' · '+status:''}</small></span></button>`
  }
  function map(rows) {
    const lanes=Map.groupBy(rows, r=>r.group.id+'/'+(r.itemId||'run'+r.id))
    return `<div class="routeMap" data-zoom="${zoom}">${[...lanes.values()].map(lane=>{
      const steps=[]
      for(const r of [...lane].reverse()) {
        const prev=steps.at(-1)
        if(r.phase==='review' && prev?.[0].phase==='review' && r.head===prev[0].head && prev.length===1 && r.role!==prev[0].role)prev.push(r)
        else steps.push([r])
      }
      const r=lane[0],g=r.group,item=g.items.find(i=>i.id===r.itemId)
      return `<div class="routeLane"><div class="laneTitle">${icon('folder',18)} ${esc(g.name)}${item?' #'+item.id:''}<small>${esc(item?.title||r.task)}</small></div>
        ${steps.map(step=>`<div class="routeStep ${step.length===2?'parallel':''}">${step.map(node).join('')}</div>`).join('')}
        ${item?jump(g.id,'item/'+item.id+'/activity',tag(item.status),'endNode'):''}</div>`
    }).join('')}</div>`
  }
  function bounds(rows) {
    const start=Math.min(...rows.map(r=>Date.parse(r.started)))
    const end=Math.max(...rows.map(r=>Date.parse(r.ended)||Date.now()),start+1000)
    return {start,end}
  }
  function report(rows) {
    const {start,end}=bounds(rows)
    const time=instant==null?end:Math.max(start,Math.min(end,instant))
    const active=rows.filter(r=>Date.parse(r.started)<=time&&(!r.ended||time<Date.parse(r.ended)))
    return `<b>${date(time)}</b> · ${active.length?active.map(a=>esc(a.name)).join(', '):'No active sessions'}`
  }
  function timeline(rows) {
    const {start,end}=bounds(rows)
    const position=t=>100*(t-start)/(end-start)
    return `<div class="timeGrid"><div class="timeHeader"><span>Agent / Project</span><div class="spread"><small>${date(start)}</small><small>${date(end)}</small></div></div>
      ${[...rows].reverse().map(r=>{
        const x=position(Date.parse(r.started)), width=Math.max(.1,position(Date.parse(r.ended)||end)-x)
        return `<button class="laneRow ${r.id===selection?'picked':''}" data-do="pickRun" data-id="${r.id}">
          <span class="who">${face(r.name)}${esc(r.name)}<small>${esc(r.group.name)}</small></span>
          <svg viewBox="0 0 1000 36" preserveAspectRatio="none" aria-hidden="true"><rect x="${x*10}" y="5" width="${width*10}" height="26" rx="4" fill="currentColor"/></svg>
          <small>${phase(r)} · ${duration(r)}</small></button>`
      }).join('')}
      <label>Inspect time<input type="range" min="${start}" max="${end}" value="${instant??end}" id="timeSlider"></label>
      <div id="activeAt">${report(rows)}</div></div>`
  }
  function runs() {
    const {param}=read()
    return scope().flatMap(group=>group.runs.filter(r=>!Number(param)||r.itemId===+param).map(r=>({...r,group}))).sort((a,b)=>b.id-a.id)
  }
  function activity() {
    const {page,param}=read(),graph=page==='routes'
    const rows=runs(),r=rows.find(row=>row.id===selection)||rows[0]
    selection=r?.id
    const route=param?'/'+param:''
    const title=graph?'Agent routes':'Timeline'
    const controls=`<div class="heading"><h1>${title}</h1><div class="actions">${param?nav(page,'All projects','folder','subtle'):''}
      ${nav((graph?'time':'routes')+route,graph?'Timeline':'Routes',graph?'time':'branch','subtle')}
      ${graph&&r?btn('zoom',zoom===1?'Compact':'Expand','panel','small'):''}</div></div>`
    if(!r)return controls+empty('No agent sessions recorded for this selection.')+(Number(param)?nav('item/'+param+'/activity','Conversation','chat','subtle'):'')
    const item=r.group.items.find(i=>i.id===r.itemId)
    return controls+(graph?map(rows):timeline(rows))+`<div class="runDetail"><div>
      <h2>${esc(r.group.name)} ${item?'#'+item.id:''} · ${esc(item?.title||r.task)}</h2>
      <p>${esc(r.name)} · ${esc(r.type)} · ${phase(r)} · ${esc(r.outcome||r.status)}</p>
      <small>${esc(r.demo||r.group.demo?'Scripted':r.model)} · ${date(r.started)} · ${duration(r)}</small></div>
      <div class="actions">${item?jump(r.group.id,'item/'+item.id+'/activity',icon('chat')+' Conversation'):''}
        ${item?.head?jump(r.group.id,'item/'+item.id+'/tests',icon('meter')+' Tests'):''}
        ${jump(r.group.id,'roles/log/'+r.id,icon('chip')+' Agent log','primary')}</div></div>`
  }
  function position() {
    const el=document.querySelector('.runNode.chosen')
    const map=el?.closest('.routeMap')
    if(map)map.scrollLeft=el.offsetLeft-map.clientWidth/2+el.offsetWidth/2
  }
  async function action(el) {
    switch(el.dataset.do) {
      case 'studio': {
        const scene=document.getElementById('studio')
        scene.hidden=!scene.hidden
        localStorage.setItem('hatt-studio',scene.hidden?'hidden':'shown')
        el.setAttribute('aria-expanded',String(!scene.hidden))
        el.title=scene.hidden?'Show Ferry Office':'Hide Ferry Office'
        el.setAttribute('aria-label',el.title)
        return
      }
      case 'kind':filter=el.dataset.kind;break
      case 'pickRun':selection=Number(el.dataset.id);break
      case 'zoom':zoom=zoom===1?0:1;break
      case 'showDemo':localStorage.setItem('hatt-hide-demo',localStorage.getItem('hatt-hide-demo')==='yes'?'no':'yes');break
    }
    await refresh()
  }
  function scrub(t) {
    instant=Number(t.value)
    document.querySelector('#activeAt').innerHTML=report(runs())
  }
  let dragged=null
  document.addEventListener('dragstart',e=>{
    dragged=e.target.closest('[data-key]')
    if(dragged)e.dataTransfer.setData('text/plain',dragged.dataset.key)
  })
  document.addEventListener('dragover',e=>{
    if(dragged&&e.target.closest('[data-stage]')===dragged.parentNode)e.preventDefault()
  })
  document.addEventListener('drop',e=>{
    const card=e.target.closest('[data-key]')
    if(!dragged||!card||dragged===card||dragged.parentNode!==card.parentNode)return
    e.preventDefault()
    card.before(dragged)
    const keys=[...document.querySelectorAll('[data-key]')].map(el=>el.dataset.key)
    order=[...keys,...order.filter(k=>!keys.includes(k))]
    localStorage.setItem('hatt-order',JSON.stringify(order))
  })
  document.addEventListener('dragend',()=>{dragged=null})
  return {load,board,threadList,chats,activity,meters,action,position,scrub,reset(){filter='';instant=null;selection=null}}
}
