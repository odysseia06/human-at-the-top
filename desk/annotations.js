import { createHash, randomUUID } from 'node:crypto'
import { git, requireThat, run, string } from './process.js'

const limit = 2000
const gitId = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/
const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex')
const now = () => new Date().toISOString()
const notesFor = item => item.annotations || []
const lines = text => text.split(/\r?\n/)
const planShape = item => ({ design:item.design || '', slices:(item.slices || []).map(({title,criteria})=>({title,criteria})) })
const hasPlan = plan => !!(plan.design || plan.slices.length)

function planSnapshot(item) {
  const plan = planShape(item)
  if(!hasPlan(plan)) return null
  const saved = item.planVersions?.at(-1)
  if(saved?.id === item.planRevision && saved && digest(planShape(saved)) === digest(plan)) return saved
  return {id:'legacy-plan-'+digest(plan),created:item.updated || item.created || null,...plan}
}

export const planRevision = item => planSnapshot(item)?.id || null

export function applyPlan(item, next) {
  const previous = planSnapshot(item)
  const replacement = planShape(next)
  Object.assign(item, next)
  const versions = item.planVersions ||= []
  if(previous && versions.at(-1)?.id !== previous.id) versions.push(previous)
  if(hasPlan(replacement) && (!previous || digest(planShape(previous)) !== digest(replacement)))
    versions.push({id:randomUUID(),created:now(),...replacement})
  item.planRevision = hasPlan(replacement) ? versions.at(-1).id : null
}

export function markPlanRead(item, expected) {
  requireThat(expected && expected === planRevision(item),'The plan changed. Open the latest version to mark it read.')
  item.planReadVersion = expected
}

function planVersions(item) {
  const current = planSnapshot(item)
  const versions = [...item.planVersions || []]
  if(current && versions.at(-1)?.id !== current.id) versions.push(current)
  return {current:current?.id || null, read:item.planReadVersion || null, versions}
}

function runKey(run) {
  return run.id || 'legacy-run-'+digest([run.dir,run.branch,run.base])
}

function diffSnapshot(item) {
  const {run} = item
  if(!run || !gitId.test(run.base) || !gitId.test(run.head)) return null
  return {run:runKey(run), base:run.base, head:run.head, dir:run.dir}
}

function isCurrent(item, anchor) {
  if(anchor.kind === 'plan') return anchor.version === planRevision(item)
  const diff = diffSnapshot(item)
  return !!diff && anchor.run === diff.run && anchor.base === diff.base && anchor.head === diff.head
}

// Git quotes non-ASCII bytes and C escapes in the ---/+++ file headers.
function patchPath(raw) {
  if(raw === '/dev/null') return null
  if(!raw.startsWith('"')) return raw.split('\t')[0].slice(2)
  const quoted = raw.match(/^"((?:[^"\\]|\\.)*)"/)?.[1]
  if(quoted === undefined) return null
  const escapes = {a:7,b:8,t:9,n:10,v:11,f:12,r:13,'"':34,'\\':92}
  const bytes = []
  for(const token of quoted.match(/\\[0-7]{3}|\\.|./g) || []) {
    if(token.length === 4 && token[0] === '\\') bytes.push(parseInt(token.slice(1),8))
    else if(token.length === 2 && token[0] === '\\') bytes.push(escapes[token[1]])
    else bytes.push(token.charCodeAt(0))
  }
  try { return new TextDecoder('utf-8',{fatal:true}).decode(Buffer.from(bytes)).slice(2) }
  catch { return null }
}

function patchRows(patch) {
  let baseFile, headFile, hunk, baseLine, headLine, baseLeft = 0, headLeft = 0, group = 0
  return lines(patch).filter((line,index,all)=>line || index < all.length-1).map(line=>{
    const row = {text:line}
    if(line.startsWith('diff --git ')) {
      baseFile = headFile = hunk = null
      baseLeft = headLeft = 0
      row.tone = 'file'
    }
    const range = line.match(/^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/)
    if(range) {
      hunk = ++group
      baseLine = Number(range[1])
      baseLeft = Number(range[2] ?? 1)
      headLine = Number(range[3])
      headLeft = Number(range[4] ?? 1)
      row.tone = 'hunk'
    } else if(baseLeft || headLeft) {
      const prefix = line[0]
      if(prefix === '-' || prefix === ' ') {
        if(baseFile && baseLeft) row.base = {file:baseFile,line:baseLine,hunk}
        baseLine++
        baseLeft--
      }
      if(prefix === '+' || prefix === ' ') {
        if(headFile && headLeft) row.head = {file:headFile,line:headLine,hunk}
        headLine++
        headLeft--
      }
      if(prefix === '-') row.tone = 'minus'
      if(prefix === '+') row.tone = 'plus'
    } else if(line.startsWith('--- ')) baseFile = patchPath(line.slice(4))
    else if(line.startsWith('+++ ')) headFile = patchPath(line.slice(4))
    return row
  })
}

async function readPatchText(p, view, checkAncestry=false) {
  const args = ['--no-pager','-c','core.quotePath=true','-c','diff.suppressBlankEmpty=false','diff','--no-color','--no-ext-diff',
    '--no-textconv','--src-prefix=a/','--dst-prefix=b/','--output-indicator-new=+',
    '--output-indicator-old=-','--output-indicator-context= ','--unified=3','--stat','-p',view.base,view.head,'--']
  for(const dir of new Set([view.dir,p.path].filter(Boolean))) {
    try {
      if(checkAncestry) await git(dir,['merge-base','--is-ancestor',view.base,view.head])
      const patch = await run(dir,'git',args,{max:2**20,clip:true})
      const clipped = patch.endsWith('\n[output truncated]')
      // Omit the potentially incomplete final line from the selectable portion.
      const visible = clipped ? patch.slice(0,patch.lastIndexOf('\n',patch.lastIndexOf('\n')-1)) : patch
      return {dir,patch:visible,clipped}
    } catch { /* a merged patch may still be in the target checkout */ }
  }
  throw Error('The original checkout or committed patch is unavailable.')
}

async function readPatch(p,view) {
  const {dir,patch,clipped}=await readPatchText(p,view)
  return {dir,rows:patchRows(patch),clipped}
}

// The last owner decision stays the baseline through subsequent automatic repairs.
// Never take a checkout or either endpoint from the caller.
export async function revisionComparison(p,item) {
  const task=item.run
  if(!task)return null
  const round=task.rounds?.findLast(r=>r.ownerDecision)
  const context={project:p.id,item:item.id,run:task.id,head:task.head}
  if(!round)return item.events?.some(e=>e.role==='owner' && e.revision)
    ? {...context,unavailable:'Your last revision was in an earlier run. Only changes within one run can be compared.'}
    : null
  const from=round.head, head=task.head
  if(!gitId.test(from)||!gitId.test(head))
    return {...context,unavailable:'The recorded revision is missing a commit ID.'}

  // A note can be edited, moved or archived after it was sent. Use its saved copy.
  const notes=[]
  const key=runKey(task)
  for(const note of notesFor(item)) {
    if(note.project!==p.id || note.request!==item.id)continue
    for(const {kind,reference,anchor,body} of note.uses) {
      if(kind==='revision' && reference===from && anchor.kind==='diff' &&
        anchor.run===key && anchor.base===task.base && anchor.head===from)
        notes.push({file:anchor.file,location:describeAnchor(anchor),excerpt:anchor.excerpt,body})
    }
  }
  const data={...context,from,guidance:round.ownerDecision,notes}
  if(from===head)return {...data,pending:true}
  let diff
  try {
    diff=await readPatchText(p,{dir:task.dir,base:from,head},true)
  } catch {
    return {...data,unavailable:'The revision commits are unavailable or no longer share the recorded history.'}
  }
  const result={...data,patch:diff.patch,clipped:diff.clipped}
  if(notes.length) {
    const named=new Set(notes.map(n=>n.file))
    try {
      const paths=await git(diff.dir,['diff','--no-ext-diff','--no-textconv','--no-renames','--name-only','-z',from,head,'--'])
      result.otherFiles=paths.split('\0').filter(file=>file&&!named.has(file))
    } catch { result.otherFiles=null }
  }
  return result
}

export async function annotationContext(p,item,{target}) {
  requireThat(target === 'plan' || target === 'diff','Choose the plan or committed changes.')
  const notes = notesFor(item).filter(note=>note.anchor.kind === target)
    .map(note=>({...structuredClone(note),current:isCurrent(item,note.anchor)}))
  const context = {project:p.id,item:item.id,target,notes}
  if(target === 'plan') return {...context,plan:planVersions(item)}
  const snapshot = diffSnapshot(item)
  if(!snapshot) return {...context,patch:null,unavailable:'There is no current committed patch.'}
  const {dir,...patch} = snapshot
  try {
    const {rows,clipped} = await readPatch(p,snapshot)
    return {...context,patch:{...patch,rows,clipped}}
  } catch(error) {
    return {...context,patch:{...patch,rows:[]},unavailable:error.message}
  }
}

const sideLabel = side => side === 'base' ? 'base' : 'head'
const rangeLabel = anchor => anchor.start === anchor.end ? String(anchor.start) : `${anchor.start}–${anchor.end}`

function describeAnchor(anchor) {
  if(anchor.kind === 'diff') return `${anchor.file}, ${sideLabel(anchor.side)} ${anchor[anchor.side].slice(0,12)}, lines ${rangeLabel(anchor)}`
  const field = anchor.field === 'design' ? 'Design' : `Slice ${anchor.slice+1} ${anchor.field === 'title' ? 'title' : 'acceptance criteria'}`
  return `${field}, lines ${rangeLabel(anchor)}`
}

function checkedRange({start,end}) {
  requireThat(Number.isSafeInteger(start) && Number.isSafeInteger(end) && start > 0 && end >= start && end-start < 100,
    'Select one to 100 consecutive lines.')
  return {start,end}
}

function exactExcerpt(source,range) {
  requireThat(range.end <= source.length, 'These lines are outside the saved revision.')
  const excerpt = source.slice(range.start-1,range.end).join('\n')
  requireThat(excerpt.length <= 12000, 'Select a shorter excerpt.')
  return excerpt
}

function planSource(snapshot,field,slice) {
  if(field === 'design' && snapshot?.design) return lines(snapshot.design)
  if((field === 'title' || field === 'criteria') && Number.isSafeInteger(slice) && snapshot?.slices[slice])
    return lines(snapshot.slices[slice][field])
  throw Error('Choose a line in the saved plan.')
}

async function blobLines(dir,commit,file) {
  try {
    const blob = await run(dir,'git',['--no-pager','cat-file','blob',`${commit}:${file}`],{max:2**21})
    requireThat(blob && !blob.includes('\0') && !blob.includes('\uFFFD'),'Not a UTF-8 text blob.')
    return lines(blob.endsWith('\n') ? blob.slice(0,-1) : blob)
  } catch {
    throw Error('The committed text for this location is unavailable.')
  }
}

function checkedFile(file) {
  requireThat(typeof file === 'string' && file.length > 0 && file.length <= 4096 && !file.includes('\0') &&
    file.split('/').every(part=>part && part !== '.' && part !== '..'),'Choose a file from the committed patch.')
  return file
}

function displayedRange(rows,anchor) {
  const locations = rows.map(row=>row[anchor.side]).filter(row=>row?.file === anchor.file && row.line >= anchor.start && row.line <= anchor.end)
  return locations.length === anchor.end-anchor.start+1 && locations.every((row,index)=>row.hunk === locations[0].hunk && row.line === anchor.start+index)
}

async function validateAnchor(p,item,input,{allowHidden=false}={}) {
  requireThat(input && ['plan','diff'].includes(input.kind),'Choose a line in the plan or diff.')
  const range = checkedRange(input)
  if(input.kind === 'plan') {
    const snapshot = planSnapshot(item)
    requireThat(snapshot && input.version === snapshot.id,'The plan changed. Choose a line on the current version.')
    const {field,slice} = input
    const excerpt = exactExcerpt(planSource(snapshot,field,slice),range)
    return {kind:'plan',version:snapshot.id,field,...(field === 'design' ? {} : {slice}),...range,excerpt}
  }
  const view = diffSnapshot(item)
  requireThat(view && isCurrent(item,input),'The patch changed. Open the latest diff and choose its location.')
  const file = checkedFile(input.file)
  requireThat(input.side === 'base' || input.side === 'head','Choose the base or head line number.')
  const {run,base,head} = view
  const anchor = {kind:'diff',project:p.id,run,base,head,file,side:input.side,...range}
  const {dir,rows} = await readPatch(p,view)
  requireThat(allowHidden || displayedRange(rows,anchor),'Select consecutive lines from a single side of the same diff hunk.')
  const excerpt = exactExcerpt(await blobLines(dir,anchor[anchor.side],file),range)
  requireThat(isCurrent(item,anchor),'The patch changed. Open the latest diff and choose its location.')
  return {...anchor,excerpt}
}

function findNote(item,input,checkRevision=false) {
  const note = notesFor(item).find(n=>n.id === input.annotationId && !n.archived)
  requireThat(note,'This owner note is unavailable.')
  if(checkRevision) requireThat(note.revision === input.revision,'This note changed. Reopen it before editing.')
  return note
}

function matches(source,excerpt) {
  const selected = lines(excerpt)
  return source.flatMap((line,index)=>line === selected[0] && selected.every((part,j)=>source[index+j] === part)
    ? [{start:index+1,end:index+selected.length}] : [])
}

export async function annotationSuggestion(p,item,input) {
  const note = findNote(item,input,true)
  const anchor = note.anchor
  if(isCurrent(item,anchor) || !anchor.excerpt.trim()) return null
  if(anchor.kind === 'plan') {
    const snapshot = planSnapshot(item)
    if(!snapshot || (anchor.field === 'design' && !snapshot.design)) return null
    const slices = anchor.field === 'design' ? [undefined] : snapshot.slices.map((_,index)=>index)
    const candidates = slices.flatMap(slice=>matches(planSource(snapshot,anchor.field,slice),anchor.excerpt)
      .map(range=>({kind:'plan',version:snapshot.id,field:anchor.field,slice,...range})))
    return candidates.length === 1 ? {...candidates[0],excerpt:anchor.excerpt} : null
  }
  const view = diffSnapshot(item)
  if(!view) return null
  let candidates
  try {
    const {dir} = await readPatch(p,view)
    candidates = matches(await blobLines(dir,view[anchor.side],anchor.file),anchor.excerpt)
  } catch { return null }
  const {run,base,head} = view
  const proposal = {...anchor,run,base,head,...candidates[0]}
  return candidates.length === 1 && isCurrent(item,proposal) ? proposal : null
}

export async function mutateAnnotation(p,item,input) {
  if(input.action === 'annotationMarkPlanRead') return markPlanRead(item,input.version)
  if(input.action === 'annotationSave' && !input.annotationId) {
    const body = string(input.body,limit)
    const anchor = await validateAnchor(p,item,input.anchor)
    const time = now()
    const note = {id:randomUUID(),project:p.id,request:item.id,anchor,body,revision:1,original:anchor,previous:[],uses:[],created:time,updated:time}
    ;(item.annotations ||= []).push(note)
    return note.id
  }
  const note = findNote(item,input,true)
  if(input.action === 'annotationSave') note.body = string(input.body,limit)
  else if(input.action === 'annotationReattach') {
    requireThat(input.anchor?.kind === note.anchor.kind,'Reattach to the same type of evidence.')
    requireThat(!isCurrent(item,note.anchor),'This note already points to the current revision.')
    if(input.suggested) {
      const proposed = await annotationSuggestion(p,item,input)
      requireThat(proposed && ['version','run','base','head','field','slice','file','side','start','end'].every(k=>proposed[k] === input.anchor[k]),
        'This suggested location changed. Search again or choose a location yourself.')
    }
    const anchor = await validateAnchor(p,item,input.anchor,{allowHidden:input.suggested === true})
    requireThat(input.suggested !== true || anchor.excerpt === note.anchor.excerpt,'The suggested excerpt changed. Search again.')
    note.previous.push(note.anchor)
    note.anchor = anchor
  } else if(input.action === 'annotationRemove') note.archived = now()
  else throw Error('Unknown owner note action.')
  note.revision++
  note.updated = now()
  return note.id
}

export function selectedAnnotations(p,item,{target,annotationIds,annotationRevisions,version,run,head}) {
  if(annotationIds === undefined) return {notes:[],text:''}
  requireThat(Array.isArray(annotationIds) && annotationIds.length <= 20 && new Set(annotationIds).size === annotationIds.length,
    'Choose up to 20 different owner notes.')
  if(!annotationIds.length) return {notes:[],text:''}
  requireThat(Array.isArray(annotationRevisions) && annotationRevisions.length === annotationIds.length &&
    annotationRevisions.every(Number.isSafeInteger),'Owner notes changed. Reopen the decision to select notes.')
  requireThat(target === 'plan' || target === 'diff','Choose notes from the plan or committed changes.')
  const diff = diffSnapshot(item)
  requireThat(target === 'plan' ? version === planRevision(item) : diff && run === diff.run && head === diff.head,
    'Owner notes refer to an older revision. Reopen the decision to select notes.')
  const notes = annotationIds.map((annotationId,index)=>{
    const note = findNote(item,{annotationId,revision:annotationRevisions[index]},true)
    requireThat(note.project === p.id && note.request === item.id && note.anchor.kind === target && isCurrent(item,note.anchor),
      'Reattach a note to this revision before sending it.')
    return note
  })
  const text = JSON.stringify(notes.map(({anchor,body})=>({location:describeAnchor(anchor),excerpt:anchor.excerpt,note:body})))
  requireThat(text.length <= 16000,'Selected notes and excerpts exceed 16,000 characters. Choose fewer notes.')
  return {notes,text}
}

export function recordAnnotationUse(notes,kind,reference) {
  for(const note of notes) note.uses.push({kind,reference,time:now(),body:note.body,anchor:note.anchor})
}

export function annotationFollowup(p,item,input) {
  const note = findNote(item,input,true)
  requireThat(note.project === p.id && note.request === item.id,'Choose a note from this request.')
  const anchor = note.anchor
  const location = describeAnchor(anchor)
  const text = `${note.body}\n\nOwner note on ${location}.`
  return {note,text,head:anchor.head,existing:note.uses.find(use=>use.kind === 'followup')?.reference}
}
