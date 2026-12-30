import {git, revision} from './process.js'
import {shipmentCoverage} from './shipment.js'
import {testFile} from './workspace.js'

const sourceFile=/\.(?:[cm]?[jt]sx?|rs|py|go|java|kt|swift|[ch](?:pp|xx)?|cc|cs|fs|rb|php|lua|gd|dart|scala|vue|svelte|html|css|sql|sh|ps1)$/i
const diff=['diff','--no-color','--no-ext-diff','--no-textconv','--ignore-submodules=none','--find-renames','-l500']
const oid=value=>/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(value)

// Older owner events include free-form comments. Only use structured decisions.
function lastDecision(items) {
  let last=null
  for(const item of items) {
    const remember=({time,text,head})=>{
      if(time && (!last || time>=last.time))last={itemId:item.id,title:item.title,time,text,head}
    }
    for(const slice of item.slices) {
      const saved=slice.shipped
      if(saved)remember({time:saved.time,head:saved.head,
        text:'Merged “'+(saved.evidence?.intent?.title??slice.title)+'”.'})
    }
    for(const event of item.events) {
      if(event.role==='owner' && (event.decision || event.revision?.roundId))remember(event)
      if(event.role==='system' && ['retryReview','stop'].includes(event.decision))remember(event)
    }
  }
  return last
}

// One name comparison per original commit, even when several pins share it.
// Never interpret partial output as proof that a path stayed unchanged.
function comparisons(dir,head) {
  const cache=new Map()
  async function list(base,end) {
    if(!end)return null
    if(base===end)return []
    const raw=await git(dir,[...diff,'--name-status','-z',base,end,'--'])
    if(raw.includes('\ufffd'))return null
    const fields=raw.split('\0'), files=[]
    for(let i=0;i<fields.length-1;) {
      const kind=fields[i++][0]
      const from=kind==='R'?fields[i++]:null
      const path=fields[i++]
      if(!path)return null
      files.push({kind,from,path})
    }
    return files
  }
  return (base,end=head)=>{
    const key=base+'..'+end
    if(!cache.has(key))cache.set(key,list(base,end).catch(()=>null))
    return cache.get(key)
  }
}

async function reference(dir,anchor,compare) {
  const {commit,path}=anchor
  if(!oid(commit))return {state:'unavailable'}
  const original=await git(dir,['cat-file','-t',commit+':'+path]).catch(()=>null)
  if(original!=='blob')return {state:'unavailable'}
  return location(path,await compare(commit))
}

function location(path,files) {
  if(!files)return {state:'unknown'}
  const move=files.find(f=>f.from===path)
  if(move)return {state:'moved',to:move.path}
  const file=files.find(f=>f.path===path)
  return {state:!file?'unchanged':file.kind==='D'?'removed':'changed'}
}

async function oldestQuestion(dir,history,compare) {
  // The reader exports in insertion order, including resolved questions.
  const q=history.questions.find(q=>q.status==='open')
  if(!q)return null
  const original=history.briefs.find(b=>b.id===q.brief)
  const group=original?.groups.find(g=>g.id===q.group)
  const anchors=[]
  for(const anchor of q.anchors.slice(0,12)) {
    anchors.push({...anchor,...await reference(dir,anchor,compare)})
  }
  return {text:q.text,brief:original?.id,group:group?.title??q.group,head:q.origin_head,
    anchors,omitted:q.anchors.length-anchors.length}
}

function exampleShipment(slices) {
  const slice=slices.findLast(s=>!s.partial)
  if(!slice)return null
  const {itemId,base,head,sliceTitle,criteriaView}=slice
  const rows=criteriaView?.rows??[]
  const row=rows.find(r=>r.current)??rows[0]
  return {itemId,base,head,sliceTitle,criterion:row?{text:row.text,current:row.current}:null}
}

async function excerpt(dir,{base,head},file,compare) {
  if(!file)return null
  const {path,from}=file
  const patch=await git(dir,['--literal-pathspecs',...diff,base,head,'--',...(from?[from]:[]),path],
    {clip:true,max:16000}).catch(()=>null)
  const current=file.kind==='D'?{state:'deleted'}:location(path,await compare(head))
  return {path,patch,...current}
}

export async function returnBrief(p,history) {
  const base=history.checkout.checkpoint
  const head=await revision(p.path).catch(()=>null)
  const compare=comparisons(p.path,head)
  const result={project:p.id,base,head,decision:lastDecision(p.items),
    question:await oldestQuestion(p.path,history,compare)}
  if(!base)return {...result,status:'no-checkpoint'}
  const {status,slices,gaps}=await shipmentCoverage(p,{base,head})
  // Saved exact endpoints alone cannot establish which commits are in the range.
  if(status==='empty' || status==='unavailable')return {...result,status}
  const log=await git(p.path,['log','-2','--no-color','--format=%h %s',base+'..'+head,'--'],
    {max:4096,clip:true}).catch(()=>null)
  // Keep file examples on the same commits as the displayed intent and result.
  const shipment=exampleShipment(slices)
  const range=shipment??{base,head}
  const files=await compare(range.base,range.head)
  const code=files?.find(f=>sourceFile.test(f.path) && !testFile.test(f.path))
  const test=files?.find(f=>testFile.test(f.path) && sourceFile.test(f.path))
  return {...result,status,log,shipment,slices:slices.length,
    partial:slices.some(s=>s.partial),unmatched:gaps.reduce((n,g)=>n+g.commits.length,0),
    brief:history.briefs.findLast(b=>b.base===base && b.head===head)?.id,
    paths:files?.length??null,code:await excerpt(p.path,range,code,compare),test:await excerpt(p.path,range,test,compare)}
}
