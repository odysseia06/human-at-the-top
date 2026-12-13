const harnesses={codex:'Codex',claude:'Claude Code'}
const title=value=>value==='xhigh'?'Extra high':value[0].toUpperCase()+value.slice(1)
const common=['low','medium','high']
const manual=':manual'
const display=(data,m)=>m.name+(data.added?.includes(m.id)?' · New':'')

export function matchModel(data,id) {
  if(!data)return
  return data.models.find(m=>m.id===(id||data.defaultId) || (id && m.alias===id))
}
export function modelChoices(data,current='') {
  const list=new Map([['','Harness default'+(matchModel(data,'')?' · '+matchModel(data,'').name:'')]])
  for(const m of data?.models||[]) {
    list.set(m.id,display(data,m)+(m.alias?' · pinned':''))
    if(m.alias)list.set(m.alias,title(m.alias)+' · follow latest ('+m.name+')')
  }
  if(current!==manual && !list.has(current))list.set(current,current+' · saved ID')
  list.set(manual,'Enter a model ID…')
  return Object.fromEntries(list)
}
export function effortChoices(model,custom=false) {
  const choices=custom?{}:{default:'Harness default'+(model?.defaultEffort?' · '+title(model.defaultEffort):'')}
  for(const level of model?.efforts??common)choices[level]=title(level)
  return choices
}

export function modelPicker({api,btn,esc,select,field,read}) {
  const catalogs={},chosen={}
  let generation=0
  function row(tool) {
    const data=catalogs[tool],models=data?.models||[]
    const selected=matchModel(data,chosen[tool])?.id || models[0]?.id
    const label=harnesses[tool]
    const added=data?.added?.length?' · '+data.added.length+' new':''
    const availability=!data?'Reading models…':!models.length?'No list available':
      models.length+(models.length===1?' model':' models')+added+' · '+(data.error?'Last good list at ':'Checked at ')+
        esc(new Date(data.at).toLocaleTimeString())
    const options=models.map(m=>`<option value="${esc(m.id)}" ${m.id===selected?'selected':''}>${esc(display(data,m))}</option>`).join('')
    const preview=data?.preview?' · CLI preview until you sign in':''
    return `<div><b>${label}</b><div class="meta" aria-live="polite">${availability}${preview}</div>
      ${data?.error?'<small class="amber">'+esc(data.error)+' Manual IDs still work.</small>':''}</div>
      ${models.length?`<select aria-label="${label} models" data-catalog="${tool}">${options}</select>
        ${btn('setupModel','Set up','add','small','data-tool="'+tool+'"')}`:''}`
  }
  function render() {
    return `<div class="panel catalog">${Object.keys(harnesses).map(tool=>
      `<div class="catalogRow" id="models-${tool}">${row(tool)}</div>`).join('')}</div>`
  }
  function hint(c) {
    const data=catalogs[c.tool]
    if(!data?.models.length)return ''
    const model=matchModel(data,c.model)
    if(!model)return '<small class="amber">Saved ID outside the list. Edit to change models.</small>'
    const upgrade=model.upgrade && matchModel(data,model.upgrade)
    if(upgrade)return btn('upgradeModel','Review upgrade to '+upgrade.name,'arrow','small',`data-id="${esc(c.id)}" data-model="${esc(upgrade.id)}"`)
    if(!c.model || model.alias===c.model)return '<small>Currently '+esc(model.name)+' · Follows '+(c.model?'family updates':'the harness default')+'</small>'
    return ''
  }
  async function refresh(force=false) {
    const request=++generation
    const button=document.querySelector('[data-do="refreshModels"]')
    if(button && force)button.textContent='Refreshing…'
    await Promise.all(Object.keys(harnesses).map(async tool=>{
      let data
      try {data=await api('models',{tool,force})}
      catch {data={models:[],...catalogs[tool],error:'Could not reach HATT.'}}
      if(request!==generation)return
      catalogs[tool]=data
      const target=document.querySelector('#models-'+tool)
      if(!target)return
      target.innerHTML=row(tool)
      for(const el of document.querySelectorAll('[data-connection]')) {
        const c=read().state.library.connections.find(c=>c.id===el.dataset.connection)
        if(c?.tool===tool)el.innerHTML=hint(c)
      }
      const form=document.querySelector('dialog[open] form#record')
      if(form?.elements.tool?.value===tool)redraw(form,'loaded')
    }))
    if(button && force)button.textContent='Refresh models'
  }
  function fields(tool,id,effort,typed='',preserve=false) {
    const custom=tool==='custom',data=catalogs[tool]
    const model=matchModel(data,id)
    const choices=effortChoices(model,custom)
    if(preserve && effort && !Object.hasOwn(choices,effort))choices[effort]=title(effort)+' · saved'
    if(!Object.hasOwn(choices,effort))effort=custom?'medium':'default'
    const input=custom?field('Model ID','model',id,'Harness default',false):
      select('Model','modelChoice',modelChoices(data,id),id)
    const live=model?.alias===id || !id
    const detail=model?(live?'Currently ':'Pinned to ')+model.id+(model.description?' · '+model.description:''):
      id && id!==manual?'The saved ID is missing from this list. Keeping it will still pass it to the CLI.':''
    return `<div class="pair">${input}${select('Effort','effort',choices,effort)}</div>`+
      (id===manual?field('Model ID','model',typed,'Exact ID from the harness'):'')+
      (custom?'':`<small>${esc(detail)}${data?.error?' '+esc(data.error):''}${data?.preview?' Sign in to check the account list.':''}</small>`)
  }
  function suggested(tool,id,effort) {
    const model=matchModel(catalogs[tool],id)
    const name=!id?harnesses[tool]+' default':model?.alias===id?title(id)+' latest':model?.name||id
    return (name+(effort==='default'?'':' · '+title(effort))).slice(0,80)
  }
  function setup(tool) {
    const id=document.querySelector('#models-'+tool+' select').value
    return {tool,model:id,effort:'default',name:suggested(tool,id,'default')}
  }
  function upgrade(record,id) {
    const {tool,model,effort,name}=record
    const choices=effortChoices(matchModel(catalogs[tool],id))
    const next=Object.hasOwn(choices,effort)?effort:'default'
    return {...record,model:id,effort:next,name:name===suggested(tool,model,effort)?suggested(tool,id,next):name}
  }
  function editor(record) {
    const {tool='codex',model='',effort=tool==='custom'?'medium':'default'}=record
    const auto=tool!=='custom' && record.name===suggested(tool,model,effort)
    return `<div id="modelFields" data-auto="${auto?esc(record.name):''}">${fields(tool,model,effort,'',true)}</div>`
  }
  function redraw(form,reason) {
    const box=form.querySelector('#modelFields'),controls=form.elements,tool=controls.tool.value
    const changed=reason==='tool',custom=tool==='custom'
    const id=changed?'':controls.modelChoice?.value??controls.model?.value??''
    const effort=changed?(custom?'medium':'default'):controls.effort.value
    if(reason!=='effort') {
      box.innerHTML=fields(tool,id,effort,controls.model?.value,reason==='loaded')
      if(reason==='modelChoice') (id===manual?controls.model:controls.modelChoice).focus()
    }
    const name=controls.namedItem('name')
    if(reason!=='loaded' && (!name.value || name.value===box.dataset.auto)) {
      box.dataset.auto=custom || id===manual?'':suggested(tool,id,controls.effort.value)
      name.value=box.dataset.auto
    }
    form.querySelector('#customCli').hidden=!custom
  }
  function change(el) {
    if(el.dataset.catalog)chosen[el.dataset.catalog]=el.value
    if(el.form?.getAttribute('id')==='record' && ['tool','modelChoice','effort'].includes(el.name))redraw(el.form,el.name)
  }
  return {render,hint,refresh,editor,setup,upgrade,change}
}
