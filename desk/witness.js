import path from 'node:path'
import {tmpdir} from 'node:os'
import {mkdir,realpath,rm,writeFile} from 'node:fs/promises'
import {randomUUID} from 'node:crypto'
import {localSandbox,root,requireThat,run} from './process.js'
import {dockerStatus} from './sandbox.js'
import {resolvePolicy,permitted} from './policy.js'
import {entry} from './roster.js'
import {capture,digest} from './witness-capture.js'
import {WitnessStore} from './witness-store.js'
import {runnerReason,runSelected} from './witness-runner.js'
import {goReason,runGo} from './witness-go.js'
import {rustReason,runRust} from './witness-rust.js'
import {validateRustEdit} from './witness-rust-source.js'

const now=()=>new Date().toISOString()
const key=p=>p.id+':witness'
const stale='The checkout or file scope has changed. Discover tests again before running.'
const failure=error=>String(error?.message||error).slice(-2000)
const runtime=policy=>policy.environment==='docker'?'docker':localSandbox?.id
const environment=policy=>runtime(policy)==='docker'?'Offline Docker · '+policy.image:(localSandbox?.name || 'No sandbox')+' · offline'
const policyFor=(desk,p)=>{
  const {typeId,overrides}=p.config.worker
  const library=desk.state.library
  return resolvePolicy(p.config,library,entry(library,'types',typeId),overrides)
}
const defaultRunner={reason:runnerReason,run:runSelected}
const runners=new Map([
  ['go',{reason:goReason,run:runGo}],
  ['rust',{reason:rustReason,run:runRust}]
])
const runner=test=>runners.get(test.framework) || defaultRunner
const reason=(test,policy)=>test.reason || (policy.access.read==='deny' || policy.access.test==='deny'
  ?'The implementer profile denies reading files or running tests.':
    runner(test).reason(test,runtime(policy)))

const extensions={node:/\.[cm]?[jt]s$/i,vitest:/\.(?:[cm]?[jt]s|[jt]sx)$/i,pytest:/\.py$/i,unittest:/\.py$/i,go:/\.go$/,rust:/\.rs$/}
function changeFiles(files,framework) {
  const pattern=extensions[framework]
  return pattern instanceof RegExp?files.filter(file=>pattern.test(file)):[]
}

function recipe(store,snapshot,test,change) {
  const {path,find,text}=change
  requireThat(changeFiles(snapshot.changeableFiles,test.framework).includes(path) && (path!==test.path || test.framework==='rust'),
    'Choose a supported implementation file.')
  requireThat([find,text].every(s=>typeof s==='string' && s.length<=8000 && !s.includes('\0') &&
    Buffer.from(s).toString()===s) && find.trim(),'Enter a literal to replace and up to 8,000 characters per field.')
  const source=store.bytes(snapshot.entries.find(([name])=>name===path)[1]).toString('utf8')
  // Textarea values use LF. Map only the matched span back to the original
  // byte representation, preserving mixed line endings everywhere else.
  const normalize=s=>s.replaceAll('\r\n','\n')
  const flat=normalize(source), literal=normalize(find)
  requireThat(literal!==normalize(text),'Choose a change that modifies the source.')
  const index=flat.indexOf(literal)
  requireThat(index!==-1 && index===flat.lastIndexOf(literal),'The original text must occur exactly once in the captured file.')
  const advance=(offset,length)=>{
    while(length-->0)offset+=source.startsWith('\r\n',offset)?2:1
    return offset
  }
  const start=advance(0,index)
  const target=source.slice(start,advance(start,literal.length))
  const replacement=normalize(text).replaceAll('\n',target.match(/\r?\n/)?.[0]||source.match(/\r?\n/)?.[0]||'\n')
  const changed=source.replace(target,()=>replacement)
  if(test.framework==='rust')validateRustEdit(path,source,changed)
  return {path,find:target,text:replacement,line:source.slice(0,start).split('\n').length,hash:digest(changed)}
}

function outcome(record) {
  const [control,changed,restored]=record.phases
  if(!record.change)return [control.status,control.detail]
  if(control.status!=='passed')return [control.status==='error'?'error':'inconclusive','Control did not pass. No change was tried. '+control.detail]
  if(changed.status==='error' || changed.status==='inconclusive')return [changed.status,changed.detail]
  if(restored.status!=='passed')return ['inconclusive','The restored test did not pass.']
  if(changed.status==='passed')return ['missed','The selected test passed in all three copies. Whether it reached the edited line is unknown.']
  if(changed.status==='failed' && changed.assertionHit===true)
    return ['detected','Only the changed copy failed, at the selected assertion.']
  return ['inconclusive','The changed run did not establish a failure at the selected assertion. '+changed.detail]
}

// Only runtime-created names with an exact matching ownership label are removable.
async function reconcile(name) {
  const inspect=await run(root,'docker',['container','ls','-aq','--no-trunc','--filter','label=hatt.witness='+name,'--filter','name=^/'+name+'$'],{seconds:8})
  const id=inspect.trim()
  if(!id)return
  requireThat(/^[0-9a-f]{64}$/.test(id),'Ambiguous test container identity.')
  await run(root,'docker',['rm','-f',id],{seconds:8})
}

export class Witness {
  constructor(desk) {
    this.desk=desk
    this.store=new WitnessStore(desk.db)
    this.jobs=new Map()
    this.readers=new Map()
    this.execute=options=>runner(options.test).run(options)
    for(const {project,name,docker} of this.store.interrupt()) {
      this.desk.job(project+':cleanup:'+name,async()=>{
        const dir=await this.scratch(name)
        if(docker)await reconcile(name)
        await rm(dir,{force:true,recursive:true,maxRetries:4})
        this.store.release(name)
      },error=>this.store.state(project,'Could not verify cleanup of '+name+'. '+failure(error)))
    }
  }

  async scratch(name) {
    // Cargo searches ancestors for a workspace, even with --manifest-path.
    // Keep Windows Rust copies out of any project containing the app state.
    if(/^hatt-witness-rust-[a-f0-9-]{36}$/.test(name))return path.join(await realpath(tmpdir()),name)
    requireThat(/^hatt-witness-[a-f0-9-]{36}$/.test(name),'Unknown test copy identity.')
    const parent=path.join(await realpath(this.desk.home),'test-copies')
    await mkdir(parent,{recursive:true})
    requireThat(await realpath(parent)===parent,'Test storage must be a local folder without links.')
    return path.join(parent,name)
  }

  handle(p,input) {
    const {action,snapshotId,id}=input
    if(action==='witnessActivity')return {
      job:this.jobs.get(p.id)||null,
      pending:[...this.desk.pending.values()].map(req=>req.info).filter(req=>req.project===p.id)
    }
    if(action==='witnessRecord')return this.store.replay(p.id,id)
    if(action==='witnessSource')return this.store.source(p.id,snapshotId,input.path)
    if(action==='witnessCancel') {
      const job=this.jobs.get(p.id)
      requireThat(job && (!id || job.id===id),'This test job has already finished.')
      this.desk.jobs.get(key(p)).abort()
      return
    }
    const policy=policyFor(this.desk,p)
    if(action==='witness')return this.view(p,policy)
    requireThat(!this.jobs.has(p.id),'A test job is already running in this project.')
    requireThat(policy.access.read!=='deny','The implementer profile denies reading files.')
    if(action==='witnessDiscover') {
      this.store.state(p.id,'',true)
      return this.launch(p,{id:randomUUID(),kind:'discover',phase:'Reading source',started:now()},async signal=>{
        const scan=await capture(p.path,policy,'discover',signal)
        signal.throwIfAborted()
        this.store.install(p.id,scan)
      })
    }
    requireThat(action==='witnessStart','Unknown test action.')
    requireThat(snapshotId && this.store.current(p.id).snapshot===snapshotId,stale)
    const snapshot=this.store.snapshot(p.id,snapshotId)
    const test=snapshot.tests.find(t=>t.id===input.testId)
    requireThat(test,'Select a test in the current capture.')
    const blocked=reason(test,policy)
    requireThat(!blocked,blocked)
    const assertion=test.assertions.find(a=>a.line===input.assertionLine)
    requireThat((input.assertionLine==null && !input.change) || assertion,'Choose a captured assertion first.')
    if(test.framework==='rust' && input.change)requireThat(assertion.attributable===true,
      'Choose a direct Rust assertion with a supported panic location.')
    if(assertion) {
      const locations=[assertion.line,assertion.matcherLine].filter(Boolean)
      requireThat(!test.assertions.some(a=>a!==assertion && (locations.includes(a.line) || locations.includes(a.matcherLine))),
        'Choose a line with one assertion.')
    }
    const change=input.change?recipe(this.store,snapshot,test,input.change):undefined
    const seconds=Math.floor(Math.min(p.config.minutes,policy.budget.minutes,5)*60/(change?3:1))
    const conditions={seconds,fileCount:snapshot.entries.length,paths:policy.paths,exclude:policy.exclude,
      ...(runtime(policy)==='docker'?{cpus:policy.cpus,memory:policy.memory}:{})}
    const record={id:randomUUID(),snapshotId,head:snapshot.head,created:now(),kind:change?'experiment':'run',conditions,
      testId:test.id,name:test.name,path:test.path,status:'running',detail:'',test,assertion,change,
      environment:environment(policy),phases:[]}
    const job={id:record.id,snapshotId,kind:record.kind,phase:'Checking capture',started:record.created,testId:test.id,phases:record.phases}
    this.store.save(p.id,record)
    this.store.state(p.id)
    return this.launch(p,job,signal=>this.perform(p,policy,snapshot,record,job,signal),record)
  }

  async view(p,policy) {
    const current=this.store.current(p.id)
    const view={snapshot:null,stale:false,staleReason:'',job:this.jobs.get(p.id)||null,error:current.error||'',
      history:this.store.history(p.id),environment:environment(policy)}
    if(!current.snapshot)return view
    try {
      const {tests,head,entries,warnings,changeableFiles,fingerprint}=this.store.snapshot(p.id,current.snapshot)
      const frameworks=new Set(tests.map(t=>t.framework))
      const implementations=Object.fromEntries([...frameworks].map(f=>[f,changeFiles(changeableFiles,f)]))
      view.snapshot={id:current.snapshot,head,created:current.created,files:entries.map(([file])=>file),changeableFiles,implementations,
        tests:tests.map(t=>({...t,reason:reason(t,policy)})),warnings}
      if(!view.job) {
        requireThat(policy.access.read!=='deny','The implementer profile denies scanning files.')
        const live=await this.verify(p,policy,current.snapshot)
        requireThat(live.fingerprint===fingerprint,stale)
      }
    } catch(error) {
      view.stale=true
      view.staleReason=failure(error)
      if(!view.snapshot)view.error=view.staleReason
    }
    return view
  }

  verify(p,policy,snapshot) {
    const scope=JSON.stringify([snapshot,policy.paths,policy.exclude])
    const previous=this.readers.get(p.id)
    if(previous?.scope===scope)return previous.promise
    previous?.controller.abort()
    const controller=new AbortController()
    const promise=capture(p.path,policy,'verify',controller.signal).finally(()=>{
      if(this.readers.get(p.id)?.controller===controller)this.readers.delete(p.id)
    })
    this.readers.set(p.id,{scope,controller,promise})
    return promise
  }

  launch(p,job,task,record) {
    this.readers.get(p.id)?.controller.abort()
    this.jobs.set(p.id,job)
    this.desk.job(key(p),task,(error,aborted)=>{
      const message=aborted?'Cancelled by operator.':failure(error)
      if(record) {
        record.status=aborted?'cancelled':'error'
        record.detail=message
        this.store.save(p.id,record)
      }
      this.store.state(p.id,message)
    },()=>this.jobs.delete(p.id))
    return {id:job.id}
  }

  async perform(p,policy,snapshot,record,job,signal) {
    const live=await capture(p.path,policy,'verify',signal)
    requireThat(live.fingerprint===snapshot.fingerprint,stale)
    if(runtime(policy)==='docker') {
      const status=await dockerStatus(policy.image)
      requireThat(status.id,status.error)
      policy.imageId=status.id
      record.environment+=' · '+status.id+' · Engine '+status.engine
    }
    for(const phase of (record.change?['control','changed','restored']:['control'])) {
      signal.throwIfAborted()
      job.phase=phase
      this.store.save(p.id,record)
      this.desk.save()
      const result=await this.phase(snapshot,record,policy,phase,p.id,signal)
      signal.throwIfAborted()
      record.phases.push({...result,phase})
      this.store.save(p.id,record)
      if(phase==='control' && result.status!=='passed' || ['error','inconclusive'].includes(result.status))break
    }
    const [status,detail]=outcome(record)
    record.status=status
    record.detail=detail
    this.store.save(p.id,record)
  }

  async phase(snapshot,record,policy,phase,project,signal) {
    // Each phase starts from the same verified bytes, including restoration. The
    // runner never receives a path to the checkout or to the evidence database.
    const docker=runtime(policy)==='docker'
    const tempRust=record.test.framework==='rust' && !docker
    const name=(tempRust?'hatt-witness-rust-':'hatt-witness-')+randomUUID()
    const parent=await this.scratch(name)
    const dir=path.join(parent,'source')
    this.store.reserve(project,name,docker)
    try {await mkdir(parent,{mode:0o700})}
    catch(error) {this.store.release(name);throw error}
    const change=phase==='changed'?record.change:null
    try {
      await mkdir(dir)
      const files=[]
      for(const [name,hash] of snapshot.entries) {
        signal.throwIfAborted()
        requireThat(permitted(policy,name),'A captured file is outside the allowed scope.')
        let bytes=this.store.bytes(hash)
        if(change?.path===name) {
          bytes=Buffer.from(bytes.toString('utf8').replace(change.find,()=>change.text))
          requireThat(digest(bytes)===change.hash,'The reviewed change could not be reproduced.')
        }
        const file=path.join(dir,name)
        await mkdir(path.dirname(file),{recursive:true})
        await writeFile(file,bytes,{flag:'wx'})
        files.push(name)
      }
      const {seconds}=record.conditions
      return await this.execute({dir,files,policy,test:record.test,assertion:record.assertion,signal,seconds,
        runtime:runtime(policy),containerName:docker?name:undefined,changedPath:change?.path})
    } finally {
      await rm(parent,{force:true,recursive:true,maxRetries:4})
      this.store.release(name)
    }
  }
}
