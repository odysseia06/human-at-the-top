import path from 'node:path'
import {mkdirSync,mkdtempSync,copyFileSync,readFileSync,realpathSync,rmSync,writeFileSync,statSync,lstatSync,readdirSync,unlinkSync,existsSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {createHash} from 'node:crypto'
import {git,requireThat} from './process.js'
import {readScoped,resolveFile} from './sandbox.js'
import {permitted} from './policy.js'
import {attached} from './toolchains.js'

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

// The proposal's own ignore rules decide what stays out, as git add -A will when HATT
// commits it: a .gitignore in the workspace where it is in scope, none where the agent
// deleted a staged one, otherwise the clone's. Git asks them in an empty scratch
// repository, so no project hook, filter, attribute or setting runs, and the owner's
// global excludes do not count. Names the clone tracks are never ignored.
const anyFile={paths:[],exclude:[]}
const ignoresCase=(clone,signal)=>git(clone,['config','--bool','core.ignorecase'],{signal,captureFailure:true})
  .then(value=>value.trim()==='true',()=>false)
async function ignoreRules(clone,gateway,policy,kept,signal) {
  const ask=(args,input)=>git(clone,args,{signal,input,captureFailure:true,max:64*1024*1024})
  const [caseless,tracked,exclude]=await Promise.all([ignoresCase(clone,signal),
    ask(['ls-files','-z']).then(v=>v.split('\0').filter(Boolean)),
    ask(['rev-parse','--path-format=absolute','--git-path','info/exclude']).then(file=>readFileSync(file.trim()),()=>null)])
  // Tracked files and their folders, compared as the clone compares names.
  const key=name=>caseless?name.toLowerCase():name
  const known=new Set()
  for(const name of tracked) {
    known.add(key(name))
    for(let at=name.indexOf('/');at>0;at=name.indexOf('/',at+1))known.add(key(name.slice(0,at)))
  }
  const scratch=realpathSync.native(mkdtempSync(path.join(tmpdir(),'hatt-ignore-')))
  try {
    await git(scratch,['init','-q','--template='],{signal})
    if(exclude) {
      mkdirSync(path.join(scratch,'.git','info'),{recursive:true})
      writeFileSync(path.join(scratch,'.git','info','exclude'),exclude)
    }
  } catch(error) {
    rmSync(scratch,{recursive:true,force:true})
    throw error
  }
  const read=(dir,name)=>{try {return readScoped(dir,name,anyFile,1024*1024)} catch {return null}}
  return {
    // Rules of one folder, before asking about its entries.
    folder(rel) {
      const name=rel?rel+'/.gitignore':'.gitignore'
      const here=allowed(policy,name) && lstatSync(path.join(gateway,name),{throwIfNoEntry:false})
      const text=here?read(gateway,name):kept.has(name)?null:read(clone,name)
      if(!text)return
      mkdirSync(path.join(scratch,rel),{recursive:true})
      writeFileSync(path.join(scratch,name),text)
    },
    async ignored(names) {
      names=names.filter(name=>!known.has(key(name.replace(/\/$/,''))))
      if(!names.length)return new Set()
      // A ./ prefix keeps a name such as :(exclude)x from reading as pathspec magic.
      const listed=await git(scratch,['-c','core.excludesFile=','-c','core.ignorecase='+caseless,'check-ignore','--no-index','-z','--stdin'],
        {signal,input:names.map(name=>'./'+name).join('\0'),captureFailure:true,max:64*1024*1024}).catch(error=>{
        if(error.exitCode===1)return ''
        throw error
      })
      return new Set(listed.split('\0').filter(Boolean).map(name=>name.replace(/^\.\//,'')))
    },
    close:()=>rmSync(scratch,{recursive:true,force:true,maxRetries:4})
  }
}

// The scoped files in a native workspace. With a clone, skip untracked build
// output the proposal's ignore rules exclude, and the dependency links HATT
// attached, without entering or following them. keep names the staged files,
// whose folders are always checked. A live agent can change the workspace during
// the walk, so this only ever reads names, sizes and .gitignore files, and its
// errors name no file it found.
export async function stagedFiles(gateway,policy,{clone,keep=[],signal}={}) {
  const files=new Set(),kept=new Set(keep)
  for(const name of keep)for(let at=name.indexOf('/');at>0;at=name.indexOf('/',at+1))kept.add(name.slice(0,at))
  const rules=clone && await ignoreRules(clone,gateway,policy,new Set(keep),signal)
  try {
    let size=0,level=['']
    while(level.length) {
      const entries=[]
      for(const rel of level) {
        rules?.folder(rel)
        for(const entry of readdirSync(path.join(gateway,rel),{withFileTypes:true}))
          entries.push({entry,name:rel?rel+'/'+entry.name:entry.name})
      }
      // A folder rule such as target/ matches only a folder. Ask about a link both ways.
      const forms=({entry,name})=>entry.isDirectory()?[name+'/']:entry.isSymbolicLink()?[name,name+'/']:[name]
      const ignored=rules?await rules.ignored(entries.filter(e=>!kept.has(e.name)).flatMap(forms)):new Set()
      level=[]
      for(const item of entries) {
        const {entry,name}=item
        if(forms(item).some(form=>ignored.has(form)))continue
        if(entry.isSymbolicLink() && attached.has(path.join(gateway,name)))continue
        requireThat(!entry.isSymbolicLink(),'Links are not allowed in the native workspace.')
        if(entry.isDirectory()) {
          const above=policy.paths.some(prefix=>prefix.startsWith(name+'/'))
          // The launcher mounts empty folders over protected names while a session runs.
          if(!allowed(policy,name) && !above && !readdirSync(path.join(gateway,name)).length)continue
          requireThat(allowed(policy,name) || above,'A folder outside the native scope is in the workspace.')
          resolveFile(gateway,name,above?{...policy,paths:[]}:policy)
          level.push(name)
        } else {
          requireThat(entry.isFile() && allowed(policy,name),'A file outside the native scope or a special file is in the workspace.')
          const file=resolveFile(gateway,name,policy)
          requireThat((size+=lstatSync(file).size)<=maximum,'Native workspace exceeds 256 MiB.')
          files.add(name)
        }
      }
    }
    return files
  } finally {rules?.close()}
}

// Run only after a successful terminal result and budget checks. Validate the
// entire proposal and collect every approval before touching the working clone.
export async function importEdits({dir,gateway,policy,phase,signal,permission,journal},baseline) {
  const listed=await stagedFiles(gateway,policy,{clone:dir,keep:[...baseline.keys()],signal})
  // Workspace name of each imported name. A clone that ignores case keeps a tracked
  // file's name through a case-only rename, so that is an edit, not a delete.
  const files=new Map([...listed].map(name=>[name,name]))
  if(await ignoresCase(dir,signal)) {
    const tracked=new Map([...baseline.keys()].map(name=>[name.toLowerCase(),name]))
    for(const name of listed) {
      const original=tracked.get(name.toLowerCase())
      if(original && original!==name && !listed.has(original)) {
        files.delete(name)
        files.set(original,name)
      }
    }
  }
  const edits=[]
  let bytes=0
  for(const name of new Set([...baseline.keys(),...files.keys()])) {
    signal.throwIfAborted()
    const before=baseline.get(name)
    const content=files.has(name)?readScoped(gateway,files.get(name),policy):null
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
