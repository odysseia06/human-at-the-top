import path from 'node:path'
import {mkdirSync,copyFileSync,readFileSync,writeFileSync,statSync,readdirSync,unlinkSync,existsSync} from 'node:fs'
import {createHash} from 'node:crypto'
import {requireThat} from './process.js'
import {resolveFile} from './sandbox.js'
import {permitted} from './policy.js'

// Harnesses receive regular, scoped files, never a Git repository or executable
// project settings. Treat generated tool configuration as out of scope too.
const allowed=(policy,file)=>permitted(policy,file) &&
  !/(^|\/)(\.codex|\.claude|\.agents|\.mcp\.json|\.claude\.json)(\/|$)/i.test(file)
const hash=bytes=>createHash('sha256').update(bytes).digest('hex')
const maximum=256*1024*1024
export function stageFiles(dir,gateway,policy,files,signal) {
  const baseline=new Map()
  let size=0
  for(const name of files) {
    signal.throwIfAborted()
    if(!allowed(policy,name))continue
    const file=resolveFile(dir,name,policy)
    const info=statSync(file)
    requireThat(info.isFile() && (size+=info.size)<=maximum,'Native workspace exceeds 256 MiB or contains a special file. Narrow the file scope.')
    const dest=path.join(gateway,name)
    mkdirSync(path.dirname(dest),{recursive:true})
    copyFileSync(file,dest)
    baseline.set(name,hash(readFileSync(dest)))
  }
  return baseline
}

export function stagedFiles(gateway,policy) {
  const files=new Set()
  let size=0
  function visit(rel) {
    for(const entry of readdirSync(path.join(gateway,rel),{withFileTypes:true})) {
      const name=rel?rel+'/'+entry.name:entry.name
      requireThat(!entry.isSymbolicLink(),'Links are not allowed in the native workspace.')
      if(entry.isDirectory()) {
        requireThat(allowed(policy,name) || policy.paths.some(prefix=>prefix.startsWith(name+'/')),'Directory outside the native scope: '+name)
        resolveFile(gateway,name,policy.paths.some(prefix=>prefix.startsWith(name+'/'))?{...policy,paths:[]}:policy)
        visit(name)
      } else {
        requireThat(entry.isFile() && allowed(policy,name),'File outside the native scope: '+name)
        const file=resolveFile(gateway,name,policy)
        requireThat((size+=statSync(file).size)<=maximum,'Native workspace exceeds 256 MiB.')
        files.add(name)
      }
    }
  }
  visit('')
  return files
}

// Run only after a successful terminal result and budget checks. Validate the
// entire proposal and collect every approval before touching the working clone.
export async function importEdits({dir,gateway,policy,phase,signal,permission,journal},baseline) {
  const files=stagedFiles(gateway,policy)
  const edits=[]
  let bytes=0
  for(const name of new Set([...baseline.keys(),...files])) {
    signal.throwIfAborted()
    const before=baseline.get(name)
    const content=files.has(name)?readFileSync(resolveFile(gateway,name,policy)):null
    if(content && hash(content)===before)continue
    requireThat(phase==='work' && policy.budget.calls>0 && policy.access.edit!=='deny','A read-only harness changed '+name+'. No changes imported.')
    const dest=resolveFile(dir,name,policy,!before)
    const previous=before?readFileSync(dest):null
    requireThat(previous?hash(previous)===before:!existsSync(dest),'Checkout changed during the session: '+name)
    for(const data of [content,previous])if(data) {
      requireThat(data.length<=1024*1024 && !data.includes(0) && !data.toString('utf8').includes('\ufffd'),'Only UTF-8 edits up to 1 MiB are allowed: '+name)
      bytes+=data.length
      requireThat(bytes<=16*1024*1024,'Split the change into smaller slices.')
    }
    const action=!content?'Delete':before?'Update':'Create'
    edits.push({name,dest,content,action,before})
  }
  for(const {name,action,content} of edits) {
    const detail=action+' '+name+(policy.access.edit==='ask' && content?'\n'+content.toString('utf8'):'')
    await permission('edit',detail)
  }
  signal.throwIfAborted()
  for(const {name,dest,before} of edits) {
    resolveFile(dir,name,policy,!before)
    requireThat(before?hash(readFileSync(dest))===before:!existsSync(dest),'Checkout changed while waiting for approval: '+name)
  }
  for(const {dest,content,before,action,name} of edits) {
    if(!content)unlinkSync(dest)
    else {
      mkdirSync(path.dirname(dest),{recursive:true})
      writeFileSync(dest,content,{flag:before?'w':'wx'})
    }
    journal?.record('edit',action+' · '+name)
  }
}
