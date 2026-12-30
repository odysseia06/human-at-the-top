import { DatabaseSync } from 'node:sqlite'
import { mkdirSync, readdirSync, realpathSync, statSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { checkout, changes, requireThat, revision, string, executable, git } from './process.js'
import { defaults, invoke, object, plan, prompts, settings } from './agents.js'
import { History, commits, pullRequest } from './history.js'
import {githubHandoff} from './github-handoff.js'
import { examples, samplePlan, setupSample } from './sample.js'
import { event, interruptedRepair, merge, now, runSlice, verifyRevision } from './workflow.js'
import { createLibrary, entry, freeze, migrate, updateLibrary } from './roster.js'
import { SpawnLog } from './log.js'
import { turkishNames } from '../web/names.js'
import {defaultsByType,defaultsFor,policyFor} from './policy.js'
import {dockerStatus,container} from './sandbox.js'
import {runAgent} from './runner.js'
import {Subscriptions} from './subscriptions.js'
import {ModelCatalog} from './models.js'
import {hasLogin,probeIsolation,signIn} from './isolation.js'
import {harnesses} from './harnesses.js'
import {toolsMode,toolsView} from './harness-tools.js'
import {AppLog} from './app-log.js'
import {learning,portfolio,stack,vaultProjects} from './insights.js'
import {corrections,correctionChoices,changeCorrection} from './corrections.js'
import {WorkflowExport} from './workflow-export.js'
import {SessionImports} from './session-import.js'
import {workflowTrials,changeWorkflowTrial} from './workflow-trials.js'
import {revisionReasons,workflowReview} from './workflow-review.js'
import {workspace,testEvidence} from './workspace.js'
import {retryReviewState,claimReviewRetry,checkReviewRetry,reviewSettings,restoreReviewRetry} from './recovery.js'
import {shipmentCoverage} from './shipment.js'
import {returnBrief} from './return-brief.js'
import {changeExploration,explorations} from './explore.js'
import {criterionRecord,criterionView} from './criteria.js'
import {projectDecisions,inspectDecision,createDecisionFollowup} from './decisions.js'
import {seedPlaytests,mutatePlaytest} from './playtests.js'
import {applyPlan,markPlanRead,planRevision,annotationContext,mutateAnnotation,annotationSuggestion,selectedAnnotations,
  recordAnnotationUse,annotationFollowup,revisionComparison} from './annotations.js'
import {followUp} from './convergence.js'
import { Witness } from './witness.js'

function project(dir, demo = false) {
  const config = defaults()
  if (demo) config.check = [process.execPath, '--test', 'daybook.test.mjs']
  return { id: randomUUID(), name: path.basename(dir), path: dir, demo, config, stack:demo?'Daybook':stack(dir),
    mode: 'active', items: [], readings: [], deferred: [], next: 1 }
}
function capture(p, { kind, title, details = '' }) {
  requireThat(['Feature','Bug','Idea'].includes(kind), 'Choose a request type.')
  const item = { id: p.next++, kind, title: string(title, 180), details: string(details, 24000, true),
    status: 'inbox', stage: '', design: '', slices: [], events: [], created: now(), updated: now() }
  p.items.push(item)
  return item
}

function vaultFolder(p) {
  requireThat(path.isAbsolute(p.config.vault), 'Set a project notes folder in Agents first.')
  requireThat(statSync(p.config.vault).isDirectory(), 'Choose a folder for project notes.')
  return realpathSync(p.config.vault)
}
function newFolder(value) {
  const dir = string(value, 2048)
  requireThat(path.isAbsolute(dir) && !['.','..',''].includes(path.basename(dir)), 'Enter an absolute path for a new folder.')
  const parent = realpathSync(path.dirname(dir))
  return path.join(parent, path.basename(dir))
}
function separate(a,b) {
  const outside = rel => rel === '..' || rel.startsWith('..' + path.sep) || path.isAbsolute(rel)
  return outside(path.relative(a,b)) && outside(path.relative(b,a))
}
function exportPlan(p, item) {
  const folder = vaultFolder(p)
  const date = new Intl.DateTimeFormat('sv-SE').format(new Date())
  const name = item.title.replace(/[^\p{L}\p{N} -]/gu, '').trim().slice(0, 85) || 'Plan'
  const plans = path.join(folder,'Plans')
  mkdirSync(plans,{ recursive:true })
  requireThat(realpathSync(plans)===plans,'Choose a notes folder without a redirected Plans directory.')
  const file = path.join(plans, date + ' ' + name + ' ' + item.id + '.md')
  const summary = `Proposed ${item.kind.toLowerCase()} and ${item.slices.length} implementation steps for review.`
  const text = `---
tags: [project/software]
date: ${date}
status: draft
project: ${JSON.stringify(path.basename(folder))}
summary: ${JSON.stringify(summary)}
---

# ${item.title}

${item.details}

## Design

${item.design}

## Implementation

${item.slices.map(s => '- [ ] ' + s.title + '\n  ' + s.criteria.replaceAll('\n','\n  ')).join('\n')}
`
  writeFileSync(file, text, { flag: 'wx' })
  return file
}
function notes(p) {
  const folder = vaultFolder(p)
  return readdirSync(folder, { recursive: true, withFileTypes: true })
    .filter(d => d.isFile() && d.name.toLowerCase().endsWith('.md'))
    .map(d => path.relative(folder, path.join(d.parentPath, d.name)))
    .filter(name => !name.split(path.sep).some(bit => bit.startsWith('.') || bit === 'Reviews')).sort()
}
function readNote(p, name) {
  const folder = vaultFolder(p)
  requireThat(notes(p).includes(name), 'Select an existing Markdown note.')
  const file = realpathSync(path.join(folder, name))
  requireThat(!path.relative(folder, file).startsWith('..') && statSync(file).size <= 96000,
    'Select a smaller note inside this project.')
  return readFileSync(file,'utf8').slice(0, 24000)
}

export class Desk {
  constructor(home, agent = invoke, appLog = new AppLog(home)) {
    mkdirSync(path.join(home, 'runs'), { recursive: true })
    this.home = realpathSync(home)
    this.appLog = appLog
    this.history = new History(home)
    this.agent = agent
    this.jobs = new Map()
    this.pending = new Map()
    this.slots = new Map()
    this.locks = new Set()
    this.db = new DatabaseSync(path.join(home, 'desk.sqlite'))
    this.db.exec('CREATE TABLE IF NOT EXISTS desk(id INTEGER PRIMARY KEY, data TEXT NOT NULL)')
    const row = this.db.prepare('SELECT data FROM desk WHERE id=1').get()
    this.state = row ? JSON.parse(row.data) : { projects: [], seq: 0 }
    this.imports=new SessionImports(this.db)
    this.workflowExport=new WorkflowExport()
    this.log=new SpawnLog(this.db)
    this.usage=new Subscriptions(this.db,this.home)
    this.models=new ModelCatalog(this.home)
    this.briefCounts=new Map()
    this.state.library??=createLibrary()
    this.available = Object.fromEntries(['codex','claude','gh','docker'].map(tool => {
      try { return [tool, Boolean(executable(tool))] } catch { return [tool, false] }
    }))
    this.db.exec('BEGIN')
    for (const p of this.state.projects) {
      p.stack=p.demo?'Daybook':stack(p.path)
      this.log.importEvents(p)
      migrate(p.config,this.state.library)
      for (const item of p.items) {
        if(item.slices.some(s=>s.shipped))seedPlaytests(item)
        if(item.config && !item.config.planner?.type) {
          migrate(item.config,this.state.library)
          item.config=freeze(item.config,this.state.library)
        }
        if(item.config)for(const role of ['planner','worker','reviewer','reader']) {
          const r=item.config[role]
          r.policy??=defaultsFor(role)
          for(const t of r.choices?.types||[])t.policy??=defaultsFor(role)
        }
        if (['running','merging','planning'].includes(item.status)) {
          if(item.status==='merging')item.interruptedMerge=true
          item.error = 'Interrupted by restart. Inspect the checkout and history before starting again.'
          item.status = item.status === 'planning' ? (item.slices.length ? 'plan' : 'inbox')
            : item.status==='running' && restoreReviewRetry(item) ? 'queued' : 'blocked'
          item.stage = ''
          event(item, 'system', item.error)
        }
      }
      if (p.items.some(i => ['queued','blocked'].includes(i.status))) p.mode = 'paused'
      for (const r of p.readings) if (r.pending) Object.assign(r, { pending: false, error: 'Interrupted. Try again.' })
    }
    this.save()
    this.db.exec('COMMIT')
    this.witness = new Witness(this)
  }
  writeState(next) {
    this.db.prepare('INSERT OR REPLACE INTO desk VALUES(1,?)').run(JSON.stringify(next))
  }
  save(state=this.state) {
    const next={...state,seq:this.state.seq+1}
    this.writeState(next)
    Object.assign(this.state,next)
  }
  changeImports(input) {
    // The summary rows and the sequence seen by other windows commit together.
    const seq=this.state.seq+1
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const result=input.action==='sessionImport'?this.imports.apply(input):this.imports.remove(input)
      this.writeState({...this.state,seq})
      this.db.exec('COMMIT')
      this.state.seq=seq
      this.imports.committed(input,result)
      return result
    } catch(error) {
      if(this.db.isTransaction)this.db.exec('ROLLBACK')
      throw error
    }
  }
  async init() {
    if (this.state.projects.length) return
    const dir = path.join(this.home, 'Daybook')
    await setupSample(dir)
    const p = project(dir, true)
    const first = await this.history.create(p, { base: 'HEAD~1' })
    await this.history.record(p, 'question', { brief: first, group: 'file-1',
      text: 'Which time zone decides the date?', anchor: 'head:daybook.mjs:2-2' })
    examples.forEach(([kind,title,details], example) => {
      const item = capture(p, {kind,title,details})
      item.example = example
      if (example !== 2) {
        applyPlan(item,samplePlan(example))
        item.status='plan'
      }
    })
    Object.assign(p.items[0], { status: 'queued', config: freeze(p.config,this.state.library),
      approvedPlanRevision:p.items[0].planRevision,approvedProjectSettings:reviewSettings(p) })
    this.state.projects.push(p)
    this.save()
    this.pump(p)
  }
  get(id) {
    const p = this.state.projects.find(p => p.id === id)
    requireThat(p, 'Select a connected project.')
    return p
  }
  view(id,criteriaFor) {
    const p = id ? this.get(id) : this.state.projects[0]
    const projects = this.state.projects.map(({ id, name, path, demo, items }) => ({
      id, name, path, demo, waiting: items.filter(i => ['plan','blocked','ready','inbox'].includes(i.status) ||
        (i.status==='shipped' && i.tryout?.status==='pending')).length,
      running: items.some(i => i.status === 'running')
    }))
    const pending=[...this.pending.values()].map(request=>request.info)
    for(const project of projects)project.waiting+=pending.filter(req=>req.project===project.id).length
    const usage=this.usage.usage()
    const decisions=projectDecisions(this,p,{usage})
    const items=p.items.map(item=>{
      const {criterionEvidence,...visible}=item
      if(item.id===criteriaFor)visible.criteriaView=criterionView(p,item)
      return {...visible,reviewRetryView:retryReviewState(p,item,this),decision:decisions.items.get(item.id)}
    })
    return { project: {...p,items}, projects, library:this.state.library, available: this.available, seq: this.state.seq,
      isolation:{codex:hasLogin(this.home),signingIn:!!this.signingIn,error:this.signInError},tools:toolsView(),
      globalBusy:this.jobs.size,usage,providerLimits:decisions.providerLimits.map(o=>({...o,projectId:p.id})),
      policies:defaultsByType(p.config,this.state.library),pending:pending.filter(req=>req.project===p.id),
      busy: [...this.jobs.keys()].filter(k => k.startsWith(p.id)) }
  }
  async createProject(input) {
    const dir = newFolder(input.path)
    const vault = input.vault ? newFolder(input.vault) : null
    requireThat(separate(dir,this.home) && (!vault || (separate(vault,dir) && separate(vault,this.home))),
      'Use separate folders for code, notes and app data.')
    requireThat(this.state.projects.every(p => separate(p.path,dir)), 'Choose a location outside existing projects.')
    if (vault) requireThat(!readdirSync(path.dirname(vault)).includes(path.basename(vault)), 'Choose a new folder for project notes.')
    // Non-recursive mkdir rejects existing directories, including existing Git checkouts.
    mkdirSync(dir)
    await git(dir,['init','--quiet','-b','main'])
    await git(dir,['commit','--quiet','--allow-empty','-m','Start project'])
    if (vault) mkdirSync(vault)
    return this.connect({path:dir,vault})
  }
  async connect(input) {
    const dir = await checkout(input.path)
    await revision(dir)
    requireThat(!this.state.projects.some(p => p.path === dir), 'This checkout is already connected.')
    requireThat(separate(dir,this.home), 'Keep the app state and checkouts in separate folders.')
    const p = project(dir)
    if (input.vault) {
      p.config.vault = string(input.vault, 2048)
      vaultFolder(p)
    }
    this.state.projects.push(p)
    this.save()
    return p.id
  }
  assignment(p,input) {
    requireThat(input.version===undefined || input.version===this.state.library.version,
      'Agent settings changed. Reload and check the selection.')
    const config=freeze(p.config,this.state.library,input.routes)
    if(['approve','retry'].includes(input.action))this.checkRun(p,config)
    return config
  }
  checkRun(p,config) {
    if(p.demo || this.agent!==invoke || this.harnessProcess)return
    const agents=['worker','planner','reviewer'].flatMap(role=>config[role].choices?.connections||[config[role]])
    for(const c of agents)harnesses[c.tool]?.requireLogin(this.home)
  }
  async ask(p,item,call) {
    call.signal.throwIfAborted()
    if(call.phase==='work')call.agentName=item.preferredWorker
    const spawn=this.log.start(p,item,call)
    if(call.phase==='work')delete item.preferredWorker
    call.onStart?.(spawn.id)
    this.save()
    const session={project:p.id,request:spawn.itemId,session:spawn.id,role:spawn.role,phase:spawn.phase}
    this.appLog.info('session.start',{...session,tool:spawn.tool,model:spawn.model,effort:spawn.effort,round:spawn.round,
      tools:toolsMode(spawn.tool,spawn.policy,spawn.phase)})
    let answer, failure, validated
    try {
      answer=await runAgent(this,p,item,call,spawn)
      call.signal.throwIfAborted()
      const text=string(answer.text,60000)
      validated=call.validate ? await call.validate(text,spawn.id) : text
      return validated
    } catch(error) {
      failure=error
      throw error
    } finally {
      const status=call.signal.aborted?'cancelled':failure?'failed':'completed'
      // A finished review and the verdict linked to this attempt must survive a restart together.
      this.db.exec('BEGIN')
      try {
        const result=this.log.finish(spawn,answer || failure?.report,status,failure?.message)
        event(item,call.role,failure?.message || answer?.text || 'No reply',{
          agent:spawn.name,spawnId:spawn.id,phase:call.phase,head:call.head,status,seconds:result.seconds,
          model:p.demo?'Scripted sample':spawn.connection+' / '+(result.actualModel||spawn.model),
          cost:result.cost,tokens:result.tokens
        })
        call.onFinish?.({id:spawn.id,status,value:validated,error:failure?.message})
        this.save()
        this.db.exec('COMMIT')
        this.appLog.write(failure && status==='failed'?'warn':'info','session.finish',{...session,status,seconds:result.seconds,
          tokens:result.tokens,operations:result.operations,turns:result.turns,...(failure?{error:failure}:{})})
      } catch(error) {
        this.db.exec('ROLLBACK')
        throw error
      }
    }
  }
  dispatch(p,input) {
    const agentName=input.agentName??''
    requireThat(agentName===''||turkishNames.includes(agentName),'Choose an agent name from the crew or use Automatic.')
    const role=entry(this.state.library,'types',input.typeId).role
    const config=this.assignment(p,{...input,routes:{[role]:{typeId:input.typeId,connectionId:input.connectionId,overrides:input.overrides}}})
    const task=string(input.task,8000)
    const title=string(input.title,180)
    if(role==='worker') {
      requireThat(!p.demo,'Use a real project for an implementation task.')
      this.checkRun(p,config)
      const item=capture(p,{kind:'Feature',title,details:task})
      if(agentName)item.preferredWorker=agentName
      applyPlan(item,{design:task,slices:[{title,criteria:task}]})
      item.slices[0].id=randomUUID()
      Object.assign(item,{status:'queued',config,implementationId:randomUUID(),approvedProjectSettings:reviewSettings(p),approvedPlanRevision:item.planRevision})
      event(item,'owner','Approved a single implementation task with independent review.',{decision:'approve'})
      this.save()
      this.pump(p)
      return {item:item.id}
    }
    const key=p.id+':manual:'+randomUUID()
    const item={title,events:[]}
    this.job(key,signal=>this.ask(p,item,{dir:p.path,role,phase:'task',signal,config,jobKey:key,agentName,focus:task,
      prompt:'Inspect this project for the operator. Return a concise report with evidence. No edits.\n'+title+'\n'+task
    }),()=>{}) // The log owns the reply and any failure for a standalone task.
    return {log:true}
  }
  job(key, fn, fail, done) {
    requireThat(!this.jobs.has(key), 'Already running.')
    const controller = new AbortController()
    this.save()
    this.jobs.set(key, controller)
    Promise.resolve().then(() => fn(controller.signal)).catch(error => {
      const {aborted} = controller.signal
      const fields = {job:key.split(':').slice(0,2).join(':'),cancelled:aborted,error}
      if(aborted)this.appLog.info('job.cancelled',fields)
      else this.appLog.failure('job.failed',fields)
      fail(error.message, aborted)
    })
      .finally(() => {
        this.jobs.delete(key)
        this.save()
        done?.()
      })
  }
  pump(p) {
    const item=projectDecisions(this,p,{queueOnly:true}).next
    if (!item) return
    try { this.startQueued(p,item) }
    catch(error) {
      // The queued decision is already on disk. Reopening also pauses queued
      // projects, so recovery does not depend on another write succeeding.
      p.mode='paused'
      Object.assign(item,{status:'queued',stage:'',
        error:'The request is queued. HATT could not save the run start. Check local storage, then resume the queue.'})
      this.appLog.failure('run.start-failed',{project:p.id,request:item.id,error})
    }
  }
  startQueued(p,item) {
    Object.assign(item, { status:'running', error:'', stage:'Starting' })
    this.job(p.id + ':' + item.id, signal => runSlice(this, p, item, signal), (message, aborted) => {
      item.status = aborted ? 'cancelled' : 'blocked'
      item.stage = ''
      this.appLog.info('run.stop',{project:p.id,request:item.id,run:item.run?.id,round:item.run?.round,status:item.status,
        action:item.run?.rounds?.at(-1)?.action,check:item.run?.checks?.at(-1)?.status})
      item.error = aborted ? 'Cancelled by operator.' : message
      if(!item.events.at(-1)?.reviewRetryRefusal || item.events.at(-1).text!==item.error)
        event(item, 'system', item.error)
    }, () => {
      const last = item.run?.stages?.at(-1)
      if(last && !last.ended && !last.interrupted) {
        last.ended = now()
        this.save()
      }
      this.pump(p)
    })
  }
  discuss(p, item, comment, config, selectedText='') {
    const before = item.status
    if (comment) event(item, 'owner', string(comment))
    item.status = 'planning'
    item.stage = 'Drafting plan'
    item.error = ''
    this.job(p.id + ':' + item.id, async signal => {
      const context = { request: item.title, kind: item.kind, details: item.details, design: item.design,
        slices: item.slices, latestComment:comment, selectedComments:selectedText||undefined }
      const {next,reply}=await this.ask(p, item, { dir: p.path, config, role: 'planner', phase: 'plan',focus:comment,
        prompt: prompts.plan + '\n' + JSON.stringify(context), signal,validate:text=>{
          const data=object(text)
          return {next:plan(data),reply:string(data.reply,6000)}
        }})
      item.events.at(-1).reply = reply
      applyPlan(item,next)
      Object.assign(item,{ status:'plan', stage:'' })
    }, message => Object.assign(item,{ status:before, stage:'', error:message }))
  }
  async explain(p, id, question = '', config) {
    const b = await this.history.brief(p, id)
    requireThat(!p.demo || b.head === (await this.history.read(p)).briefs[0].head,
      'The scripted explanation covers the first Daybook commit pair only.')
    const reading = { id, events: [], pending: true, question: string(question,2000,true) }
    const key = p.id + ':reader'
    requireThat(!this.jobs.has(key), 'Already explaining a change.')
    p.readings.push(reading)
    this.job(key, async signal => {
      const patch = await changes(p.path,b.base,b.head)
      requireThat(!patch.endsWith('[output truncated]'), 'Choose a smaller range for an assisted brief.')
      const focus = reading.question ? 'Also include an "answer" string at the top level addressing this question. Cite locations in the groups. Say what the patch does not establish. Question: ' + JSON.stringify(reading.question) : ''
      await this.ask(p, reading, { dir: p.path, role: 'reader', phase:'read', head:b.head, base:b.base, config,
        prompt: prompts.read + '\n' + focus + '\n' + b.base + '..' + b.head + '\n' + patch, signal,
        validate:async text=>{
          const data=object(text)
          const answer = focus ? string(data.answer,8000) : ''
          requireThat(Array.isArray(data.groups) && data.groups.length, 'No evidence groups were supplied. The factual brief is still available.')
          const groups = data.groups.map(({ id,title,before,after,changed_paths,anchors }) =>
            ({ id,title,before,after,changed_paths,anchors,certainty:'inferred' }))
          reading.result = await this.history.create(p, b, { schema_version:1, base_sha:b.base, head_sha:b.head, groups })
          reading.answer = answer
        }})
      reading.pending = false
    }, error => Object.assign(reading,{ pending:false,error }))
  }
  // One place sees every failed request before it is reduced to a message for the interface.
  async handle(input) {
    const started = performance.now()
    const action = /^[A-Za-z]{1,40}$/.test(input?.action) ? input.action : 'unknown'
    const context = {action,...(this.state.projects.some(p=>p.id===input?.project)?{project:input.project}:{}),
      ...(Number.isSafeInteger(input?.id)?{request:input.id}:{})}
    try {
      const value = await this.dispatchAction(input)
      const ms = Math.round(performance.now()-started)
      if(ms>=2000)this.appLog.info('request.slow',{...context,ms})
      return value
    } catch(error) {
      this.appLog.failure('request.failed',{...context,ms:Math.round(performance.now()-started),error})
      throw error
    }
  }
  async dispatchAction(input) {
    const { action } = input
    if (action === 'view') return this.view(input.project,input.criteriaFor)
    if (action === 'workspace') return workspace(this)
    if(action==='portfolio')return portfolio(this)
    if(action==='vaultProjects')return vaultProjects()
    if(action==='learning')return learning(this,input)
    if(action==='importedSessions')return this.imports.list()
    if(action==='sessionPreview')return this.imports.preview(input.summary)
    if(action==='sessionImport'||action==='sessionRemove')return this.changeImports(input)
    if(action==='corrections')return corrections(this.state,input)
    if(action==='correctionChoices')return correctionChoices(this.state,input)
    if(action==='saveCorrection'||action==='removeCorrection'){
      const next={...this.state}
      changeCorrection(next,input)
      this.save(next)
      return
    }
    if(action==='workflowTrials')return workflowTrials(this.state,input,this.log)
    if(['startWorkflowTrial','reviewWorkflowTrial','removeWorkflowTrial'].includes(action)){
      const next={...this.state}
      changeWorkflowTrial(next,input,this.log)
      this.save(next)
      return
    }
    if(action==='previewWorkflowExport')return this.workflowExport.preview(this)
    if(action==='exportWorkflowReview')return this.workflowExport.write(this,input)
    if(action==='workflowReview')return workflowReview(this.state.projects,input)
    if(action==='usage')return this.usage.refresh(input.force===true)
    if(action==='models')return this.models.read(input.tool,input.force===true)
    if(action==='sandboxProbe')return probeIsolation()
    if(action==='codexLogin') {
      requireThat(!this.signingIn,'Finish signing in through your browser.')
      this.signInError=''
      this.signingIn=signIn(this.home).then(()=>{
        this.models.cache.delete('codex')
        this.usage.attempt=0
        this.usage.error=null
      })
        .catch(()=>{this.signInError='Sign-in did not finish. Check that Codex is installed and try again.'})
        .finally(()=>{this.signingIn=null;this.save()})
      this.save()
      return
    }
    if(action==='reading'){
      const snapshot=this.usage.manual(input.provider,input.entries)
      this.save()
      return snapshot
    }
    if (action === 'connect') return this.connect(input)
    if (action === 'createProject') return this.createProject(input)
    const p = this.get(input.project)
    if(action==='explorations')return explorations(this.state,p)
    if(['createExploration','editExploration','chooseExploration','promoteExploration',
      'shelveExploration','resumeExploration'].includes(action))return changeExploration(this,p,input,capture)
    if (action?.startsWith('witness')) return this.witness.handle(p,input)
    if(action==='permission') {
      const req=this.pending.get(input.ticket)
      requireThat(req && req.info.project===p.id && typeof input.allow==='boolean','This decision has expired.')
      this.pending.delete(input.ticket)
      req.resolve(input.allow)
      return
    }
    if(action==='policy') {
      const lib=this.state.library
      requireThat(input.version===lib.version,'Settings changed. Refresh before editing.')
      const type=entry(lib,'types',input.typeId)
      const policy=policyFor(type.role,input.policy)
      p.config.profiles??={}
      p.config.profiles[type.id]=policy
      lib.version++
      this.save()
      return
    }
    if(action==='docker') {
      const role=entry(this.state.library,'types',input.typeId).role
      const policy=policyFor(role,input.policy)
      return dockerStatus(policy.image)
    }
    if(action==='sandboxTest') {
      const policy=defaultsFor('worker')
      const status=await dockerStatus(policy.image)
      requireThat(status.id,status.error)
      policy.imageId=status.id
      const output=await container(this.home,policy,[],['node','-p',`JSON.stringify({user:process.getuid(),network:Object.keys(require('node:os').networkInterfaces()),memory:require('node:fs').readFileSync('/sys/fs/cgroup/memory.max','utf8').trim(),cpus:require('node:fs').readFileSync('/sys/fs/cgroup/cpu.max','utf8').trim()})`])
      return {...status,...JSON.parse(output)}
    }
    if(action==='library') {
      const id=updateLibrary(this.state,input,this.models)
      this.save()
      return id
    }
    if(action==='dispatch') return this.dispatch(p,input)
    if(action==='stopTask') {
      const record=this.log.get(p.id,input.id)
      requireThat(record.phase==='task' && record.status==='running' && this.jobs.has(record.jobKey),
        'This standalone task has already ended.')
      this.jobs.get(record.jobKey).abort()
      return
    }
    if(action==='spawns') return this.log.list(p.id)
    if(action==='spawn') return this.log.get(p.id,input.id)
    if(action==='rate') {
      this.log.rate(p.id,input.id,input.rating,input.note,input.feedback)
      this.save()
      return
    }
    if (action === 'history') return this.history.read(p)
    if (action === 'returnBrief') return returnBrief(p,await this.history.read(p))
    if (action === 'shipmentCoverage') return shipmentCoverage(p,await this.history.brief(p,input.brief))
    if (action === 'commits') return commits(p, input.query)
    if (action === 'pr') return pullRequest(p, input.number)
    if (action === 'brief') return this.history.create(p, input)
    if (['mark','question','resolve'].includes(action)) {
      const result=await this.history.record(p,action,input)
      this.briefCounts.delete(p.id)
      this.save()
      return result
    }
    if (action === 'notes') return notes(p)
    if (action === 'note') return readNote(p, input.name)
    if (action === 'explain') return this.explain(p, input.brief, input.focus,this.assignment(p,input))
    if (action === 'stopReader') return this.jobs.get(p.id + ':reader')?.abort()
    if (action === 'defer') {
      await this.history.brief(p,input.brief)
      p.deferred = p.deferred.includes(input.brief) ? p.deferred.filter(b => b !== input.brief) : [...p.deferred,input.brief]
      this.save()
      return
    }
    if (action === 'settings') {
      const next = settings(input.config,this.state.library)
      next.profiles=p.config.profiles
      if(p.demo) Object.assign(next,{check:p.config.check,vault:''})
      if (next.vault) vaultFolder({ config: next })
      p.config = next
      this.save()
      return
    }
    if (action === 'mode') {
      requireThat(['paused','active','draining'].includes(input.mode), 'Unknown queue mode.')
      const previous=p.mode
      p.mode=input.mode
      try { this.save() }
      catch(error) {
        p.mode=previous
        throw error
      }
      this.pump(p)
      return
    }
    if (action === 'capture') {
      requireThat(!p.demo, 'Daybook only runs the three included examples. Connect a checkout to add your own work.')
      const item = capture(p, input)
      this.save()
      return item.id
    }
    const item = p.items.find(i => i.id === input.id)
    requireThat(item, 'Choose an existing request.')
    const key = p.id + ':' + item.id
    if(action==='decisionDiagnostic')return inspectDecision(this,p,item,input)
    if(action==='decisionFollowup')return createDecisionFollowup(this,p,item,input,capture)
    if (action==='annotationContext') return annotationContext(p,item,input)
    if (action==='revisionComparison') return revisionComparison(p,item)
    if (action==='annotationSuggestion') return annotationSuggestion(p,item,input)
    if (action==='checkReviewRetry') return checkReviewRetry(this,p,item,input)
    if (action === 'testEvidence') return testEvidence(p,item)
    if (action === 'githubHandoff') return githubHandoff(p,item,input)
    if ((action==='diff' || action==='merge') && input.base!==undefined) {
      const run=item.run
      requireThat(run && run.id===input.runId && run.base===input.base && run.head===input.head,
        'The merge preview is stale. Open Review & merge again.')
    }
    if (action === 'diff') {
      requireThat(item.run, 'No worker checkout yet.')
      return changes(item.run.dir,item.run.base,item.run.head,2 ** 20)
    }
    requireThat(!this.locks.has(key), 'This decision is in progress.')
    if(action==='criterionLink') {
      const record=criterionRecord(p,item,input)
      const previous=item.criterionEvidence
      item.criterionEvidence=[...(previous??[]),record]
      try { this.save() }
      catch(error) {
        if(previous)item.criterionEvidence=previous
        else delete item.criterionEvidence
        throw error
      }
      return record.id
    }
    if (action === 'cancel' && this.jobs.has(key)) {
      const job=this.jobs.get(key)
      // Worker shutdown can abort the same job without an owner decision.
      if(!job.signal.aborted && ['running','planning'].includes(item.status))
        event(item,'system',item.status==='planning'?'Requested to stop planning.':'Requested to stop the run.',{decision:'stop'})
      job.abort()
      return
    }
    this.locks.add(key)
    let beforeRevision
    try {
      const editable = ['inbox','plan'].includes(item.status)
      if (['annotationSave','annotationReattach','annotationRemove','annotationMarkPlanRead'].includes(action)) {
        return await mutateAnnotation(p,item,input)
      } else if (action==='annotationFollowup') {
        requireThat(!p.demo,'Follow-ups need a connected project.')
        const {note,text,head,existing}=annotationFollowup(p,item,input)
        if(existing)return existing
        const annotation={id:note.id,kind:note.anchor.kind,version:note.anchor.version}
        const id=followUp(this,p,item,head,text,annotation)
        recordAnnotationUse([note],'followup',id)
        return id
      } else if (action==='retryReview') {
        return await claimReviewRetry(this,p,item,input)
      } else if (action === 'plan' && editable) {
        const selected=input.selection?.annotationIds?.length
          ? selectedAnnotations(p,item,{...input.selection,target:'plan'}) : null
        this.discuss(p,item,input.comment,this.assignment(p,input),selected?.text)
        if(selected)recordAnnotationUse(selected.notes,'plan',planRevision(item))
      } else if (action === 'edit' && editable && !p.demo) {
        applyPlan(item,plan(input))
        Object.assign(item,{ status:'plan', error:'' })
        event(item, 'owner', 'Edited the design and acceptance criteria.')
      } else if (action === 'export' && item.slices.length && !p.demo) {
        const file = exportPlan(p,item)
        event(item,'owner','Saved draft to ' + file)
        return file
      } else if (action === 'approve' && item.status === 'plan') {
        requireThat(input.snapshot === JSON.stringify([item.design,item.slices,p.config]), 'Plan or settings changed. Review again.')
        const config=this.assignment(p,input)
        const approvedPlanRevision=planRevision(item)
        markPlanRead(item,approvedPlanRevision)
        Object.assign(item,{status:'queued',config,error:'',implementationId:randomUUID(),approvedProjectSettings:reviewSettings(p),approvedPlanRevision})
        for(const slice of item.slices)slice.id??=randomUUID()
        event(item,'owner','Approved the plan and run settings.',{decision:'approve'})
      } else if(action==='resolveReview' && ['blocked','ready'].includes(item.status)) {
        const r=item.run,round=r?.rounds?.at(-1)
        const decision=projectDecisions(this,p,{includeProviderLimits:false}).items.get(item.id)
        requireThat(round && r.head===input.head && round.head===input.head && decision?.canResolveReview &&
          (!input.key || input.key===decision.key),'This review changed or the repair limit was reached. Start a fresh run.')
        const {revisionReason:reason='unspecified'}=input
        requireThat(revisionReasons.includes(reason),'Unknown revision reason.')
        const selected=input.selection?.annotationIds?.length
          ? selectedAnnotations(p,item,{...input.selection,target:'diff'}) : null
        const guidance=string(input.guidance||'',5000,!!selected)
        this.checkRun(p,item.config)
        await verifyRevision(p,r,input.head)
        beforeRevision=structuredClone(item)
        round.ownerDecision=guidance || 'Revision requested with selected owner notes.'
        item.revisionNotes=selected?.text||''
        if(selected)recordAnnotationUse(selected.notes,'revision',r.head)
        Object.assign(item,{status:'queued',stage:'',guidance,error:'',resume:{head:r.head,guidance}})
        const revision=round.id?{roundId:round.id,workerId:round.workerId,reason}:undefined
        event(item,'owner','Requested a revision of the reviewed patch.'+(guidance?' '+guidance:''),{revision,decision:'revision'})
      } else if (action === 'retry' && item.slices.length && ['cancelled','blocked','ready'].includes(item.status)) {
        const config=this.assignment(p,input)
        item.guidance = string(input.guidance || '', 5000, true)
        delete item.interruptedMerge
        delete item.revisionNotes
        item.retryAdvice=interruptedRepair(item)
        if (item.run) event(item,'system','Prior checkout retained at ' + item.run.dir, {head:item.run.head})
        Object.assign(item, { status:'queued', stage:'', run:null, resume:null,config, error:'',implementationId:randomUUID(),
          approvedProjectSettings:reviewSettings(p) })
        event(item,'owner','Approved a new run. ' + item.guidance,{decision:'retry'})
      } else if (action === 'cancel' && ['plan','inbox','ready','queued','blocked'].includes(item.status)) {
        const retry=item.run?.reviewRounds?.at(-1)?.retry
        if(retry?.status==='queued')retry.status='cancelled'
        item.status = 'cancelled'
        item.stage = ''
        event(item,'owner','Closed without merging further changes.',{decision:'close'})
      } else if (action === 'reopen' && item.status === 'cancelled' && !item.slices.some(s => s.shipped)) {
        delete item.interruptedMerge
        if(item.run)event(item,'system','Prior checkout retained at '+item.run.dir,{head:item.run.head})
        delete item.revisionNotes
        Object.assign(item, { status:item.slices.length ? 'plan' : 'inbox', error:'', run:null, resume:null, guidance:'' })
        event(item,'owner','Reopened the request.',{decision:'reopen'})
      } else if(action==='playtestRow' && item.slices.some(s=>s.shipped)) {
        const {changed,test}=mutatePlaytest(p,item,input,capture)
        if(changed)event(item,'owner',input.mode==='split'?'Split playtest criterion':'Playtest · '+test.status,{head:test.head})
        return {changed,test}
      } else if(action==='playtest' && item.status==='shipped') {
        requireThat(!item.legacyTryout && !item.playtests?.some(test=>test.replaces) &&
          (!item.tryout || (item.tryout.status==='pending' && !item.tryout.note)),
        'Use the playtest checklist to record another result.')
        requireThat(['pending','accepted','changes'].includes(input.outcome),'Choose a playtest result.')
        const note=string(input.note||'',2000,input.outcome!=='changes')
        const outcome={status:input.outcome,note,updated:now()}
        if(input.outcome==='changes' && !p.demo) {
          const follow=capture(p,{kind:'Feature',title:('Follow up · '+item.title).slice(0,180),details:note})
          follow.origin={item:item.id,head:item.run?.head}
          outcome.follow=follow.id
        }
        item.tryout=outcome
        event(item,'owner','Playtest · '+input.outcome+' '+note)
      } else if (action === 'merge' && item.status === 'ready') {
        item.status = 'merging'
        this.save()
        try { await merge(p,item,input.head,input.acceptMissing) }
        catch (error) {
          item.status = 'ready'
          item.error = error.message
          throw error
        }
        item.error = ''
        seedPlaytests(item,{queue:!!input.tryout})
        if(item.run.workerId) this.log.change(item.run.workerId,{outcome:'merged',outcomeAt:now()})
        this.appLog.info('request.merged',{project:p.id,request:item.id,run:item.run.id,head:item.run.head})
      } else throw new Error('The item changed. Refresh before taking this action.')
    } finally {
      this.locks.delete(key)
      try { this.save() }
      catch(error) {
        // A later refresh or queue resume must never publish a rejected decision.
        if(beforeRevision) {
          for(const field of Object.keys(item))if(!Object.hasOwn(beforeRevision,field))delete item[field]
          Object.assign(item,beforeRevision)
        }
        throw error
      }
      this.pump(p)
    }
  }
}
