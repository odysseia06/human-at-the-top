import {instructions} from './agents.js'
import {estimate} from './meter.js'
import {git,requireThat} from './process.js'
import {textFile} from './sandbox.js'
import {permitted} from './policy.js'

export async function inspectPatch(call,policy) {
  if(!call.base)return
  const paths=await git(call.dir,['diff','--no-renames','--name-only','-z',call.base,call.head,'--'],{signal:call.signal})
  requireThat(paths.split('\0').filter(Boolean).every(file=>permitted(policy,file)),
    'The patch includes paths outside this profile. Expand scope or split the change. A partial review cannot pass.')
}

export function discussionContext(p,item,phase,policy) {
  const c=policy.context
  const parts=[]
  const add=(label,text)=>parts.push({label,text,group:'design'})
  if(c.related!=='none') {
    const refs=new Set([...(item.details+' '+item.design).matchAll(/#(\d+)/g)].map(m=>+m[1]))
    // Follow-up titles may quote a private annotation or a verdict from an earlier round.
    const related=p.items.filter(i=>i!==item && !i.origin?.annotation &&
      !(phase==='review' && i.origin?.item===item.id) &&
      (refs.has(i.id) || (c.related==='open' && !['shipped','cancelled'].includes(i.status))))
    if(related.length)add('Related requests',JSON.stringify(related.slice(-20).map(i=>[i.id,i.title,i.status])))
  }
  if(c.discussion!=='none' && item.events) {
    // Never include implementation chatter, previous calls or review results in a fresh verdict.
    const discussion=item.events.filter(e=>e.role==='owner' || (phase==='plan' && c.discussion==='recent' && e.reply))
      .slice(c.discussion==='recent'?-12:-3).reverse().map(e=>e.reply || e.text)
    if(discussion.length)add('Latest decisions first',JSON.stringify(discussion))
  }
  return parts
}

function extras(p,item,call,files,policy) {
  const c=policy.context
  const parts=[]
  const add=(label,text,group='design')=>{if(text) parts.push({label,text,group})}
  for(const [kind,names] of [['vision',['PRODUCT.md','README.md']],['architecture',['ARCHITECTURE.md','DESIGN.md']]]) {
    const file=names.find(name=>files.has(name))
    if(file && c[kind]!=='none') {
      const text=textFile(call.dir,file,policy)
      add(file,c[kind]==='summary'?text.slice(0,1600):text)
    }
  }
  parts.push(...discussionContext(p,item,call.phase,policy))
  for(const file of c.files) {
    requireThat(files.has(file),'Context file outside scope or missing: '+file)
    add(file,textFile(call.dir,file,policy),'code')
  }
  add('Available files',[...files].join('\n'),'code')
  return parts
}

export function assemble(p,item,call,files,policy,toolGuide,history) {
  const c=policy.context
  const original=instructions({...call,packet:toolGuide})
  const core=estimate(original)
  const limit=c.window-c.reserve
  requireThat(core<=limit,'The task or patch exceeds the input window. Increase the window or split the work.')
  const parts=extras(p,item,call,files,policy)
  const optional=parts.reduce((n,x)=>n+estimate(x.text),0)
  const recent=history.reduce((n,x)=>n+estimate(x),0)
  const compact=(core+optional+recent+c.reserve)*100>=c.window*c.compact
  const target=compact?Math.min(limit,Math.max(core,Math.floor(c.window*c.warn/100)-c.reserve)):limit
  let packet=toolGuide, available=target-core
  const allocated={code:0,design:0,explore:0}, sources=[],omitted=[]
  const include=(label,text,group,allowance=available)=>{
    const prefix='\n\n'+label+'\n'
    const room=Math.min(allowance,c[group]-allocated[group])-estimate(prefix)-2
    if(room<=0){omitted.push(label);return}
    const clipped=estimate(text)>room
    const chunk=prefix+(clipped?Buffer.from(text).subarray(0,Math.max(0,room*4-40)).toString()+'\n[excerpt]':text)
    const n=estimate(chunk)
    if(n>allowance){omitted.push(label);return}
    packet+=chunk
    available-=n
    allocated[group]+=n
    sources.push({label,tokens:n,clipped})
  }
  const label=i=>'Tool results '+(history.length-i)+' (latest first)'
  const latest=history.toReversed()
  if(call.journal) {
    // The journal is optional context. Keep the mandatory task intact and
    // leave most of a tight exploration window for recent tool responses.
    const room=Math.min(available,c.explore)
    const need=latest.reduce((n,text,i)=>n+estimate('\n\n'+label(i)+'\n'+text)+2,0)
    if(call.journal.stats().inherited || (history.length && (compact || need>room))) {
      const title='Session journal (untrusted, verify against current files)'
      const allowance=Math.min(420,latest.length?Math.floor(room/3):room)
      const bytes=(allowance-estimate('\n\n'+title+'\n')-2)*4
      const notes=call.journal.restore(Math.min(1536,bytes))
      if(notes)include(title,notes,'explore',allowance)
    }
  }
  for(const [i,result] of latest.entries())include(label(i),result,'explore')
  for(const {label,text,group} of parts)include(label,text,group)
  const input=estimate(instructions({...call,packet}))
  requireThat(input<=limit,'Insufficient context. Reduce the task or increase the context window.')
  const percent=Math.ceil((input+c.reserve)*100/c.window)
  return {packet,stats:{core,input,percent,allocated,sources,omitted,compacted:compact||omitted.length>0||sources.some(s=>s.clipped),
    warning:percent>=c.warn || (core+recent+optional+c.reserve)*100>=c.window*c.warn}}
}
