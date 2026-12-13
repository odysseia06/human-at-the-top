import {requireThat,string} from './process.js'

export const normalize=value=>value.toLowerCase().replace(/[^\p{L}\p{N}]/gu,'')
const kinds=['defect','dispute','architecture','product']
export function parseFinding(raw) {
  if(typeof raw==='string') {
    const text=string(raw,1500)
    return {kind:'defect',text,claim:text.replace(/:\d+(?::\d+)?/g,''),evidence:'',legacy:true}
  }
  requireThat(raw && kinds.includes(raw.kind),'Choose a finding type and provide evidence.')
  const path=string(raw.path,350)
  const claim=string(raw.claim,700), evidence=string(raw.evidence,950), remedy=string(raw.remedy,700)
  const rule=string(raw.rule||'',1000,true)
  return {kind:raw.kind,path,claim,evidence,remedy,rule,text:`${path} · ${claim}\n${evidence}\n${remedy}`}
}

export function classify(reviews,check,previous,decisions='') {
  const blockers=[], followups=[]
  const keys=new Set()
  const rules=decisions.split('\n').map(v=>v.trim()).filter(Boolean)
  for(const report of reviews) {
    for(const suggestion of report.followups||[]) {
      if(!followups.some(s=>normalize(s)===normalize(suggestion)))followups.push(suggestion)
    }
    for(const detail of report.details || report.findings.map(parseFinding)) {
      const key=normalize((detail.path||'').replace(/:\d+(?::\d+)?$/,'')+' '+detail.claim)
      requireThat(key,'Empty review finding.')
      let action='repair',reason='Concrete defect'
      if(detail.kind==='architecture') {
        const supported=!!detail.rule && rules.includes(detail.rule)
        action=supported?'repair':'owner'
        reason=supported?'Conflicts with a recorded decision':'No matching project decision'
      }
      if(detail.kind==='product'){action='owner';reason='Product choice'}
      if(detail.kind==='dispute'){action='disputed';reason='Technical claim needs verification'}
      const repeat=previous.some(round=>round.blockers.some(old=>old.key===key && normalize(old.evidence)===normalize(detail.evidence)))
      if(repeat){action='repeat';reason='Already raised without new evidence'}
      const match=blockers.find(b=>b.key===key && b.kind===detail.kind && b.evidence===detail.evidence)
      if(match) {if(!match.by.includes(report.role))match.by.push(report.role);continue}
      blockers.push({...detail,key,by:[report.role],reason,action})
      keys.add(key)
    }
  }
  if(check.status==='failed') {
    const key='check:'+normalize(check.output)
    const repeat=previous.some(r=>r.blockers.some(old=>old.key===key))
    blockers.push({kind:'check',by:['check'],key,action:repeat?'repeat':'repair',reason:'Required check failed',
      text:'Required check failed. '+check.output,evidence:check.output})
  }
  const action=['owner','repeat','disputed','repair'].find(a=>blockers.some(b=>b.action===a)) || 'approved'
  return {action,blockers,followups,conflict:reviews[0].verdict!==reviews[1].verdict,distinct:keys.size}
}

export function followUp(desk,p,item,head,summary,annotation) {
  const match=p.items.find(i=>i.origin?.item===item.id && (annotation
    ? i.origin.annotation?.id===annotation.id
    : !i.origin.annotation && normalize(i.details)===normalize(summary)))
  if(match)return match.id
  const created=new Date().toISOString()
  const next={id:p.next++,kind:'Idea',title:summary.split('\n')[0].slice(0,180),details:summary,
    status:'inbox',stage:'',design:'',slices:[],events:[],created,updated:created,origin:{item:item.id,head}}
  if(annotation)next.origin.annotation=annotation
  p.items.push(next)
  desk.save()
  return next.id
}
