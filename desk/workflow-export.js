import {randomUUID} from 'node:crypto'
import {closeSync,constants,fstatSync,fsyncSync,linkSync,lstatSync,openSync,readSync,realpathSync,unlinkSync,writeFileSync} from 'node:fs'
import path from 'node:path'
import {requireThat,root,windows} from './process.js'
import {workflowReview} from './workflow-review.js'
import {collectionEnd,workflowTrials} from './workflow-trials.js'

// Only fixed labels, UTC dates and counts go into the note. Never interpolate
// project, request, draft or session text, even for a single matching record.
const reasons={missed:'Missed requirement',regression:'Regression',explore:'Exploring an alternative',
  scope:'Changed requirement',mixed:'Multiple reasons',unspecified:'No reason selected'}
const providers={claude:'Claude Code',codex:'Codex'}
const origins={interactive:'Interactive',headless:'Headless',unknown:'Unknown',hatt:'HATT'}
const verdicts={tried:'Tried',kept:'Kept',dropped:'Dropped',dismissed:'Dismissed'}
const day=ms=>new Date(ms).toISOString().slice(0,10)
const count=(n,label)=>n+' '+label+(n===1?'':'s')
const heading='## Your verdict\n'

function recurring(groups,refs) {
  const key=r=>JSON.stringify([r.project,r.itemId,r.roundId])
  const current=new Set(refs.map(key))
  return groups.filter(group=>{
    const linked=group.refs.filter(r=>current.has(key(r)))
    return new Set(linked.map(r=>JSON.stringify([r.project,r.itemId]))).size>=2
  }).length
}

function sample(rows) {
  if(!rows.length)return 'No comparable requests'
  const affected=rows.filter(r=>r.label==='affected').length
  const missing=rows.length-affected-rows.filter(r=>r.label==='clear').length
  return missing===rows.length?count(rows.length,'request')+' · all unlabeled':
    `${affected} of ${rows.length} affected · ${missing} unlabeled`
}

function snapshot({state,imports},now) {
  // Imported inputs only have a UTC date. Include today through the preview.
  const last=day(now),from=Date.parse(last)-6*86400000,first=day(from)
  const review=workflowReview(state.projects,{},now+1,from)
  const sources=imports.list(first,last).filter(s=>Object.hasOwn(providers,s.provider)&&Object.hasOwn(origins,s.origin))
  const {active,history}=workflowTrials(state,{})
  const recent=time=>time>=from&&time<=now
  const trials=history.filter(t=>recent(t.closed)&&Object.hasOwn(verdicts,t.verdict))
  if(active&&(recent(active.started)||recent(collectionEnd(active))||active.during.some(r=>recent(r.shipped))))trials.unshift(active)
  const period=first+' through '+last+' UTC'
  if(!review.decisions&&!sources.length&&!trials.length)return {quiet:true,period}

  const lines=['---','tags: [ai-workflow-review]','date: '+last,'status: done','project: Human-at-the-Top',
    'summary: Owner revisions, imported activity and workflow trials for the week.',
    '---','','# HATT Workflow Review','',period+' · Today is partial.','','## Owner revisions','']
  if(review.decisions) {
    lines.push(count(review.decisions,'revision')+' across '+count(review.requests,'request')+'.',
      count(recurring(state.corrections||[],review.references),'recurring correction')+' linked across distinct requests this week.',
      '','| Reason | Revisions | Requests |','| --- | ---: | ---: |')
    for(const [key,label] of Object.entries(reasons)) {
      const {decisions,requests}=review.counts[key]
      if(decisions)lines.push(`| ${label} | ${decisions} | ${requests} |`)
    }
  } else lines.push('No structured owner revisions recorded.')
  lines.push('','## Imported activity','')
  if(sources.length) {
    lines.push('| Provider | Source | Inputs | Sessions | Sessions with usage |','| --- | --- | ---: | ---: | ---: |')
    for(const s of sources)
      lines.push(`| ${providers[s.provider]} | ${origins[s.origin]} | ${s.inputs} | ${s.sessions} | ${s.metered} |`)
    lines.push('','Only selected logs count. Missing usage is unknown.')
  } else lines.push('No imported inputs recorded.')
  lines.push('','## Workflow trials','')
  if(trials.length) {
    lines.push('| Status | Before | During trial |','| --- | --- | --- |')
    for(const t of trials) {
      const status=t===active?(t.ready?'Ready for review':'In progress'):verdicts[t.verdict]
      lines.push(`| ${status} | ${sample(t.before)} | ${sample(t.during)} |`)
    }
  } else lines.push('No trial activity recorded.')
  lines.push('',heading,'Optional notes here stay separate from trial verdicts in HATT.','',
    ...Object.values(verdicts).map(label=>'- [ ] '+label),'')
  return {name:last+' HATT Workflow Review.md',markdown:lines.join('\n'),period}
}

const destinationError='Choose an existing folder outside Git repositories, connected projects and HATT data.'
const stat=file=>lstatSync(file,{throwIfNoEntry:false})
function projectRoot(base) {
  try { return realpathSync.native(base) }
  catch(error) {
    // A saved project may have moved or been removed.
    if(error.code==='ENOENT'||error.code==='ENOTDIR')return base
    throw Error('Could not verify a connected project folder. Check project access and try again.')
  }
}
function destination(folder,{home,state}) {
  requireThat(typeof folder==='string'&&path.isAbsolute(folder)&&(!windows||/^[a-z]:[\\/]/i.test(folder)),destinationError)
  // Resolve both sides so Windows short names and directory links compare alike.
  const projects=state.projects.map(p=>p.path).filter(Boolean).map(projectRoot)
  try {
    const dir=realpathSync.native(folder)
    requireThat(stat(dir).isDirectory(),destinationError)
    const excluded=[realpathSync.native(home),realpathSync.native(root),...projects]
    for(let here=dir;;here=path.dirname(here)) {
      const marker=name=>stat(path.join(here,name))
      if(excluded.some(base=>!path.relative(base,here))||marker('.git')||
        (marker('HEAD')&&marker('objects')&&marker('refs')))break
      if(here===path.dirname(here))return dir
    }
  } catch { /* File system errors can include the private path. */ }
  throw Error(destinationError)
}

// Check only the generated prefix. Never load the owner's verdict or return
// any part of an existing note to the interface.
function matches(file,markdown) {
  const prefix=Buffer.from(markdown.slice(0,markdown.indexOf(heading)+heading.length))
  if(!stat(file)?.isFile())return false
  const fd=openSync(file,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK)
  try {
    const info=fstatSync(fd)
    if(!info.isFile()||info.nlink!==1)return false
    const buf=Buffer.alloc(prefix.length)
    return readSync(fd,buf)===buf.length&&buf.equals(prefix)
  } finally {closeSync(fd)}
}

// Publish only a complete snapshot. A hard link creates the final name
// atomically and refuses to replace a file created after the preview.
function publish(file,markdown) {
  if(stat(file))return false
  const temp=path.join(path.dirname(file),'.hatt-'+randomUUID()+'.tmp')
  const fd=openSync(temp,'wx',0o600)
  try {
    try {
      writeFileSync(fd,markdown)
      fsyncSync(fd)
    } finally {closeSync(fd)}
    try { linkSync(temp,file) }
    catch(error) {
      if(error.code==='EEXIST')return false
      throw error
    }
    return true
  } finally {unlinkSync(temp)}
}

export class WorkflowExport {
  preview(desk) {
    const now=Date.now(),note=snapshot(desk,now)
    this.pending=null
    if(note.quiet)return note
    const token=randomUUID()
    this.pending={token,markdown:note.markdown,expires:now+600000}
    return {...note,token}
  }
  write(desk,{token,folder}) {
    const now=Date.now(),pending=this.pending
    const stale='Open a fresh preview in Learning before exporting.'
    requireThat(pending&&pending.token===token&&now<pending.expires,stale)
    const note=snapshot(desk,now)
    requireThat(note.markdown===pending.markdown,stale)
    const file=path.join(destination(folder,desk),note.name)
    let created
    try { created=publish(file,note.markdown) }
    catch {
      throw Error('Could not create the file. Choose a writable folder on a drive that supports hard links.')
    }
    if(!created) {
      let same=false
      try { same=matches(file,note.markdown) }
      catch { /* Do not expose file names or contents in diagnostics. */ }
      requireThat(same,'A different file already exists. Choose another folder or move the existing note first.')
    }
    this.pending=null
    return {created}
  }
}
