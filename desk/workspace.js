import { changes, git, requireThat } from './process.js'
import { projectDecisions } from './decisions.js'

// The board only needs references. Keep prompts, replies and permissions in their own views.
export function workspace(desk) {
  const usage=desk.usage.usage()
  return desk.state.projects.map(project => {
    const {id, name, demo, mode}=project
    const sessions=desk.log.list(id)
    const decisions=projectDecisions(desk,project,{sessions,usage})
    const runs=sessions.map(({id,name,role,type,model,phase,task,itemId,brief,round,started,ended,seconds,status,outcome,waiting,workerId,head,patch}) =>
      ({id,name,role,type,model,phase,task,itemId,brief,round,started,ended,seconds,status,outcome,waiting,workerId,head,patch}))
    const items=project.items.map(i=>({
      id:i.id, kind:i.kind, title:i.title, status:i.status, stage:i.stage, updated:i.updated,
      messages:i.events.length, slices:i.slices.length, checked:i.run?.checks.at(-1)?.status,
      head:i.run?.head, hasRun:!!i.run, decision:decisions.items.get(i.id)
    }))
    return {id,name,demo,mode,runs,items,permissions:decisions.permissions,providerLimits:decisions.providerLimits}
  })
}

export const testFile=/(?:^|[./_-])(?:specs?|tests?|__tests__|testing|testcases)(?:[./_-]|$)|(?:Test|Tests|Spec)\.\w+$/
const assertion=/\b(?:assert\w*|expect|should|require|verify|check)\b/i
const testName=/\b(?:it|test|describe|specify)\s*\(\s*['"`]([^'"`]+)|\b(?:fn|def|func|function|void)\s+((?:test|Test)\w*)/

export function inspectTests(patch) {
  const files=[]
  let file,number,inside=false
  for (const line of patch.split('\n')) {
    if (line.startsWith('diff --git ')) { file=null; inside=false;continue }
    if (!inside && line.startsWith('+++ b/')) {
      file={path:line.slice(6).trimEnd(),lines:[]}
      files.push(file)
      continue
    }
    if (!file) continue
    const hunk=line.match(/^@@ -[\d,]+ \+(\d+)/)
    if (hunk) { number=+hunk[1];inside=true;continue }
    if (!inside||!['+',' '].includes(line[0]))continue
    const text=line.slice(1)
    const name=text.match(testName)
    file.lines.push({number:number++,text,added:line[0]==='+',name:name?.[1]||name?.[2],assertion:assertion.test(text)})
  }
  return files.filter(f=>f.lines.some(l=>l.added) && (testFile.test(f.path)||f.lines.some(l=>l.name)))
}

// Only the fixed Daybook example supports a controlled counterexample. Recognize the exact
// committed fixture before showing the demonstration. Never execute code from a Git blob.
export async function testEvidence(p,item) {
  const r=item.run
  requireThat(r?.head,'No patch available yet.')
  const {id:run,head}=r
  const patch=await changes(r.dir,r.base,head,2**20)
  const result={project:p.id,item:item.id,run,head,files:inspectTests(patch),truncated:patch.endsWith('[output truncated]')}
  if (!p.demo || item.example!==0) return result
  const read=async file=>(await git(r.dir,['show',head+':'+file])).replaceAll('\r','')
  const source=await read('daybook.mjs')
  if (source.trim()!=='export const day = date => date.toISOString().slice(0, 10)') return result
  const lines=(await read('daybook.test.mjs')).split('\n')
  const found=lines.flatMap((text,n)=>{
    const m=text.match(/^test\('(pads month and day|UTC midnight)', \(\) => assert.equal\(day\(new Date\('([0-9T:+-]+Z?)'\)\), '(\d{4}-\d\d-\d\d)'\)\)$/)
    if(!m || !Number.isFinite(Date.parse(m[2])))return []
    const [_,name,stamp,expected]=m
    const added=result.files.some(f=>f.path==='daybook.test.mjs'&&f.lines.some(l=>l.number===n+1&&l.added))
    return [{name,stamp,expected,text,number:n+1,added}]
  })
  if(found.length===2 && new Set(found.map(x=>x.name)).size===2)result.daybook=found.reverse()
  return result
}
