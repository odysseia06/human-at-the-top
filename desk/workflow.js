import { randomUUID } from 'node:crypto'
import path from 'node:path'
import { branch, changes, clone, commit, git, localSandbox, requireThat, revision, string } from './process.js'
import {checkCopy,launcherFailure,probeIsolation} from './isolation.js'
import { object, prompts, verdict } from './agents.js'
import { assign, routingPrompt } from './roster.js'
import {container,manifest} from './sandbox.js'
import {authorize} from './runner.js'
import {classify,followUp} from './convergence.js'
import {hints} from './insights.js'
import {prepareReviewRetry,reviewContext,reviewPrompt,reviewSettings,startReviewRound} from './recovery.js'
import {captureShipment} from './shipment.js'
import {nodeResults} from './test-results.js'

export const now = () => new Date().toISOString()
export function event(item, role, text, extra = {}) {
  item.events.push({ time: now(), role, text, ...extra })
  item.updated = now()
}

export function uniqueFindings(reviews) {
  const unique = new Map()
  for (const finding of reviews.flatMap(r => r.findings)) {
    const key = finding.toLowerCase().replace(/[^\p{L}\p{N}]/gu, '')
    if (!unique.has(key)) unique.set(key, finding)
  }
  return [...unique.values()]
}

// When an automatic repair is interrupted, the owner shouldn't need to
// transcribe its brief. Keep it out of independent reviews and new scopes.
function workerScope(worker,check) {
  return JSON.stringify([worker.type.id,worker.id,worker.version,worker.policy.paths,worker.policy.exclude,check])
}
function originalCrew(run) {
  return {worker:run.rounds[0]?.workerId,reviewer:run.reviews.find(r=>r.role==='reviewer')?.spawnId}
}
export function interruptedRepair(item) {
  const run=item.run, last=run?.rounds?.at(-1)
  if(item.status!=='blocked' || last?.action!=='repair' || !last.instruction ||
    last.head!==run.head || run.round<=last.number)return
  const worker=run.selection?.picks.worker || item.config.worker
  return {scope:workerScope(worker,item.config.check),instruction:last.instruction,crew:originalCrew(run)}
}

async function verify(dir, head) {
  requireThat(await revision(dir) === head && !(await git(dir, ['status', '--porcelain'])),
    'The working copy changed. Discard this approval and start a fresh run.')
}

// Validate at submission and again after any wait in the queue.
export async function verifyRevision(p,task,head) {
  requireThat(task.head===head && task.base===await revision(p.path) && task.branch===await branch(p.path),
    'Target or reviewed commit changed. Start a fresh run.')
  await verify(task.dir,head)
}

// A check only counts against the patch when the command ran and returned its
// own exit code. Otherwise report why there is no result.
async function checkProblem(error,docker,timedOut,seconds,probe) {
  if(timedOut || /^Timed out after /.test(error.message))
    return {cause:'timeout',reason:'The check did not finish within '+Math.round(seconds)+' seconds.'}
  if(error.signal)return {cause:'stopped',reason:'The check was stopped by '+error.signal+' after it started.'}
  if(!Number.isInteger(error.exitCode))return {cause:'environment',reason:'The check could not start.'}
  if(error.toolchain)return {cause:'environment',reason:error.toolchain}
  if(docker) {
    if([125,126,127].includes(error.exitCode))return {cause:'environment',reason:'Docker could not run the check command.'}
    return null
  }
  if(launcherFailure(error.message))return {cause:'environment',reason:'The sandbox could not run the check.'}
  // The launcher can also fail with an ordinary exit code. A quick probe tells the two apart.
  try {await probe()}
  catch(problem) {return {cause:'environment',reason:'The sandbox is unavailable. '+problem.message}}
  return null
}

export async function checkSlice(dir, head, config, signal,desk,p,workerId,{execute=checkCopy,probe=probeIsolation}={}) {
  const id=randomUUID()
  const capture={}
  let started
  const result=(status,output,command,environment,extra={})=>({id,head,status,command,approvedCommand:config.check,
    environment,time:now(),...(started===undefined?{}:{seconds:Math.round(performance.now()-started)/1000}),
    ...(status==='passed'||status==='failed'?{testResults:nodeResults(capture,command)}:{}),
    output:output.slice(-5000),outputTruncated:capture.truncated===true || output.length>5000 ||
    (status==='failed' && output.length===5000) || output.endsWith('[output truncated]'),...extra})
  if (!config.check.length) return result('missing','No local check configured. Remote CI unknown.',[])
  const [, ...args] = config.check
  const policy=config.worker.policy
  const docker=policy.environment==='docker'
  const seconds=Math.min(config.minutes,policy.budget.minutes)*60
  const checkSignal=AbortSignal.any([signal,AbortSignal.timeout(seconds*1000)])
  const command=docker && p.demo?['node',...args]:config.check
  await authorize(desk,p,desk.log.get(p.id,workerId),policy,'test',
    (docker?'Docker':'Offline '+(localSandbox?.name || 'sandbox'))+' · '+JSON.stringify(command),checkSignal)
  started=performance.now()
  try {
    const opts={signal:checkSignal,seconds,max:64000,clip:true,captureFailure:true,capture}
    if(docker)capture.files=await manifest(dir,policy,checkSignal)
    const output=docker ? await container(dir,policy,capture.files,command,opts)
      : await execute(dir,policy,command,opts,p.path)
    return result('passed',output || 'Exit code 0',command,policy.environment)
  } catch (error) {
    signal.throwIfAborted()
    const problem=await checkProblem(error,docker,checkSignal.aborted,seconds,()=>probe({signal}))
    signal.throwIfAborted()
    if(!problem)return result('failed',error.message,command,policy.environment)
    desk.appLog.failure('check.error',{project:p.id,session:workerId,head,cause:problem.cause,environment:policy.environment,error})
    const detail=problem.cause==='timeout'?error.stdout:error.message
    return result('error',[problem.reason,detail?.trim()].filter(Boolean).join('\n'),command,policy.environment,{cause:problem.cause})
  }
}

const noResult=check=>({timeout:'The required check timed out.',stopped:'The required check was stopped before it finished.'}[check.cause] ||
  'The required check could not run.')+
  ' The patch has no check result, so no repair was requested.\n'+check.output

// Stage times for the run log and inspection. A stage still open when a run starts was
// left by a crash. Its end is unknown, so the downtime never counts as stage time.
export function stageClock(task, log) {
  const open = task.stages.at(-1)
  if (open && !open.ended) open.interrupted = true
  return label => {
    const at = now(), last = task.stages.at(-1), running = last && !last.ended && !last.interrupted
    log({ round:task.round, stage:label, ...(running ? { previous:last.label, seconds:(Date.parse(at) - Date.parse(last.at)) / 1000 } : {}) })
    if (running) last.ended = at
    task.stages.push({ label, at, round:task.round })
  }
}

export async function runSlice(desk, p, item, signal) {
  let config = structuredClone(item.config)
  const slice = item.slices.find(s => !s.shipped)
  slice.id ??= randomUUID()
  const resume=item.resume
  let retry=item.run?.reviewRounds?.at(-1)?.retry
  if(retry?.status!=='queued')retry=null
  const advice=item.retryAdvice
  delete item.retryAdvice
  delete item.resume
  const base = resume || retry ? item.run.base : await revision(p.path)
  const id = (resume || retry) && item.run.id || randomUUID()
  const dir = resume || retry ? item.run.dir : path.join(desk.home, 'runs', id)
  const task = resume || retry ? item.run : {id,dir,base,branch:await branch(p.path),head:base,round:0,
    checks:[],reviews:[],rounds:[],reviewRounds:[],approvedSettings:item.approvedProjectSettings || reviewSettings(p)}
  if(resume){
    // Older desks queued an accepted decision without marking the round.
    // Consume it even if the checkout changed while the queue was paused.
    task.rounds.at(-1).ownerDecision ??= resume.guidance || 'Revision requested with selected owner notes.'
    await verifyRevision(p,task,resume.head)
    if(task.selection)Object.assign(config,structuredClone(task.selection.picks))
    task.round++
  }
  task.id ??= id
  task.reviewRounds ??= []
  task.approvedSettings ??= item.approvedProjectSettings || reviewSettings(p)
  item.run = task
  task.stages ??= []
  const enter = stageClock(task, fields => desk.appLog.info('run.stage', { project:p.id, request:item.id, run:task.id, ...fields }))
  const stage = async label => {
    signal.throwIfAborted()
    enter(label)
    item.stage = label
    desk.save()
    if (p.mode !== 'paused') return
    enter('Paused')
    while (p.mode === 'paused') {
      await new Promise(resolve => setTimeout(resolve, 200))
      signal.throwIfAborted()
    }
    enter(label)
  }
  let context = reviewContext(item, slice, config)
  const ask = (role, phase, prompt, validate, lifecycle = {}) => desk.ask(p, item, { dir, role, phase, prompt, signal,
    head: task.head, base:['review','reconcile'].includes(phase)?base:null, round: task.round, config, slice:slice.title, validate,
    returningId:task.round?originalCrew(task)[role]:task.returning?.[role],
    onStart:id=>{if(role==='worker') task.workerId=id}, ...lifecycle })
  if(!resume && !retry){
    await stage('Preparing isolated checkout')
    await clone(p.path, dir, base, signal)
  }
  const routing=resume || retry?null:routingPrompt(config,context)
  if(routing) {
    await stage('Selecting agents')
    const evidence=hints(desk,p,item,config)
    const prompt=evidence.length?routing+'\nPast comparable sessions for these approved options. Prefer useful outcomes and fewer regressions, then speed. Small samples and disagreement alone do not prove quality. Only use scores as a tie-breaker. '+JSON.stringify(evidence):routing
    const selection=await ask('planner','route',prompt,text=>assign(config,object(text)))
    selection.evidence=evidence
    Object.assign(config,structuredClone(selection.picks))
    task.selection=selection
    event(item,'system',Object.values(selection.picks).map(c=>c.type.name+' via '+c.name).join(' · ')+'\n'+selection.reason)
  }
  config.repairs=Math.min(config.repairs,...['planner','worker','reviewer'].map(r=>config[r].policy.budget.repairs))
  if(!retry)task.limit=config.repairs
  let repairs = resume?JSON.stringify({issues:task.rounds.at(-1).blockers.map(b=>b.text),owner:resume.guidance}):''
  let ownerNotes = resume?item.revisionNotes:''
  if(!resume && !retry && advice && advice.scope===workerScope(config.worker,config.check)) {
    task.returning=advice.crew
    if(config.worker.policy.context.discussion!=='none')
      repairs='A prior attempt stopped during revision. This is a clean checkout. Recheck these suggestions against the current code and owner guidance.\n'+JSON.stringify({priorRevision:advice.instruction})
  }
  const implement = async () => {
    await stage(task.round ? `Applying fix ${task.round} of ${config.repairs}` : 'Implementing')
    await verify(dir, task.head)
    const notes=ownerNotes?'\nSelected owner notes for this revision:\n'+ownerNotes:''
    await ask('worker','work', `${prompts.work}\n${context}\n${repairs}${notes}`)
    ownerNotes=''
    signal.throwIfAborted()
    try {
      requireThat(await revision(dir) === task.head, 'Worker changed Git history. Inspect the isolated checkout.')
      requireThat(await git(dir, ['status','--porcelain']), 'Worker produced no changes. Inspect the reply and revise the scope.')
    } catch(error) {
      desk.log.change(task.workerId,{outcome:'invalid patch'})
      throw error
    }
    const head = await commit(dir, (task.round ? 'Fix review findings for ' : '') + slice.title, p.demo)
    task.head = head
    desk.log.change(task.workerId,{patch:head})
    await stage('Running checks')
    const check = await checkSlice(dir, head, config, signal,desk,p,task.workerId)
    task.checks.push(check)
    desk.log.change(task.workerId,{check:check.status})
    desk.appLog.info('check.finish',{project:p.id,request:item.id,run:task.id,round:task.round,head,status:check.status,
      cause:check.cause,environment:check.environment,seconds:check.seconds})
    await verify(dir, head)
    event(item, 'check', check.output, { head, status: check.status })
    // Without a result there is nothing for the reviewers or a repair to act on.
    requireThat(check.status!=='error',noResult(check))
    await stage('Independent reviews')
    const patch = await changes(dir, base, head)
    requireThat(patch && !patch.endsWith('[output truncated]'), 'Patch is empty or exceeds the 90 KB review limit. Split this slice.')
    const prompt=reviewPrompt(context,base,head,patch)
    const reviewRound=startReviewRound(desk,p,item,task,slice,config,check,prompt)
    task.reviewRounds.push(reviewRound)
    return {reviewRound,check,patch,prompt}
  }
  // The review prompt is shared. Each role starts a separate session.
  const review = async (role, round, prompt) => {
    let attempt
    await ask(role,'review',prompt,(text,id)=>({...verdict(object(text)),role,head:round.head,spawnId:id,roundId:round.id}),{
      onStart:spawnId=>{
        attempt={id:randomUUID(),spawnId,status:'running',time:now()}
        round.attempts[role].push(attempt)
      },
      onFinish:({id,status,value,error})=>{
        if(item.run!==task || task.head!==round.head || task.round!==round.number || task.reviewRounds.at(-1)!==round ||
          round.attempts[role].at(-1)!==attempt || attempt?.spawnId!==id || attempt.status!=='running')return
        Object.assign(attempt,{status,error,ended:now()})
        round.images[role]=config[role].policy.imageId
        if(value && status==='completed') {
          attempt.verdict=value
          task.reviews.push(value)
          desk.log.change(id,{outcome:value.verdict,findings:value.findings.length})
        }
        if(retry)Object.assign(retry,{status,error,ended:now(),spawnId:id})
      }
    })
    requireThat(attempt?.verdict,'The review result belongs to an obsolete attempt. Inspect the saved session.')
  }
  const collectReviews=async () => {
    if(retry) {
      try {
        let prepared
        do {
          await stage('Retrying independent review')
          prepared=await prepareReviewRetry(desk,p,item,signal)
        } while (p.mode==='paused')
        config=prepared.config
        context=prepared.context
        const {round:reviewRound,check,patch,prompt}=prepared
        retry.status='running'
        desk.save()
        await review('reviewer',reviewRound,prompt)
        return {reviewRound,check,patch}
      } catch(error) {
        if(['queued','running'].includes(retry.status)) {
          const status=signal.aborted?'cancelled':retry.status==='queued'?'refused':'failed'
          Object.assign(retry,{status,error:error.message,ended:now()})
          if(status==='refused') {
            retry.nextToken=randomUUID()
            event(item,'system',error.message,{head:task.head,reviewRetryRefusal:retry.token})
          }
          desk.save()
        }
        throw error
      } finally { retry=null }
    }
    const prepared=await implement()
    for(const role of ['planner','reviewer']) {
      await stage(role==='planner'?'Orchestrator review':'Independent review')
      await verify(dir,task.head)
      await review(role,prepared.reviewRound,prepared.prompt)
    }
    return prepared
  }
  for (;;) {
    const {reviewRound,check,patch}=await collectReviews()
    const head=task.head
    const pair=['planner','reviewer'].map(role=>reviewRound.attempts[role].at(-1).verdict)
    await verify(dir, head)
    signal.throwIfAborted()
    const round=classify(pair,check,task.rounds,config.decisions)
    Object.assign(round,{id:reviewRound.id,checkId:check.id,head,number:task.round,workerId:task.workerId,
      followupIds:p.demo?[]:round.followups.map(text=>followUp(desk,p,item,head,text))})
    task.rounds.push(round)
    const issues=round.blockers.map(b=>b.text)
    for(const v of pair)desk.log.change(v.spawnId,{reviewConflict:round.conflict,workerId:task.workerId})
    const record=()=>desk.log.change(task.workerId,{outcome:issues.length?'changes needed':'accepted',reviewAction:round.action,
      reviewConflict:round.conflict,reviewerId:pair[1].spawnId,orchestratorId:pair[0].spawnId,outcomeAt:now()})
    record()
    if (!issues.length) {
      requireThat(await revision(p.path) === base && await branch(p.path) === task.branch,
        'The target moved during review. Start again on the current branch.')
      item.status = 'ready'
      item.stage = 'Awaiting your merge'
      event(item, 'system', 'Both reviewers approved this commit. Review the diff before merging.', { head })
      return
    }
    const stop=reason=>{
      round.reason=reason
      record()
      throw new Error(reason+'\n'+issues.join('\n'))
    }
    if(round.action==='owner')stop('Your decision is needed. '+round.blockers.find(b=>b.action==='owner').reason+'.')
    if(round.action==='repeat')stop('Repeated findings. No new evidence was supplied.')
    if(task.round>=config.repairs)stop('Repair limit reached.')
    if(round.action==='disputed') {
      if(!config.check.length)stop('The technical dispute needs a check. No approved check is configured.')
      await stage('Verifying a disputed claim')
      await verify(dir,head)
      const experiment=await checkSlice(dir,head,config,signal,desk,p,task.workerId)
      round.experiment=experiment
      await verify(dir,head)
      event(item,'check','Dispute check · '+experiment.output,{head,status:experiment.status})
      if(experiment.status==='error')stop(noResult(experiment).split('\n')[0])
      if(experiment.status!==check.status)stop('The same check gave conflicting results. Inspect the evidence.')
      if(experiment.status==='failed')issues.push('Reproduced check failure. '+experiment.output)
      else stop('The approved check passed twice and did not reproduce the disputed defect. Decide whether a more specific check is needed.')
    }
    await stage('Reconciling findings')
    const result = await ask('planner','reconcile',
      `${prompts.reconcile}\n${context}\n${JSON.stringify({ reviews: pair, issues })}\n${patch}`,(text,id)=>{
        const data=object(text)
        requireThat(['fix','escalate'].includes(data.decision),'Invalid reconciliation decision.')
        const reason=string(data.reason,5000),instruction=string(data.instructions,8000)
        desk.log.change(id,{outcome:data.decision})
        return {decision:data.decision,reason,instruction}
      },{onStart:id=>{round.reconcileId=id}})
    const {reason,instruction}=result
    Object.assign(round,{reason,instruction})
    if(result.decision==='escalate'){round.action='owner';record()}
    requireThat(result.decision === 'fix', reason + '\n' + instruction)
    repairs = JSON.stringify({ issues, reason, instruction })
    task.round++
  }
}

// Re-read both repositories and every gate at the moment of human approval.
export async function merge(p, item, expected, acceptMissing) {
  const { dir, branch: target, base, head, checks, reviews } = item.run
  requireThat(expected === head, 'Approval is stale. Reload the diff.')
  const pair = reviews.filter(r => r.head === head)
  requireThat(['planner', 'reviewer'].every(role => pair.some(r => r.role === role && r.verdict === 'approve')) &&
    pair.every(r => r.verdict === 'approve'), 'Both reviewers must approve this exact commit.')
  const check = checks.at(-1)
  requireThat(check?.head === head && (check.status === 'passed' ||
    (check.status === 'missing' && !item.config.check.length && acceptMissing === true)),
  'A required check failed, is stale, or the absence of checks has not been acknowledged.')
  async function targetUnchanged() {
    requireThat(await revision(p.path) === base && await branch(p.path) === target,
      'Target branch or commit changed. Run a fresh review.')
    requireThat(!(await git(p.path, ['status', '--porcelain'])), 'Commit or stash work in the target checkout first.')
  }
  await targetUnchanged()
  await verify(dir, head)
  await git(p.path, ['fetch','--no-tags','--no-write-fetch-head','--no-recurse-submodules', dir, head])
  await targetUnchanged()
  await git(p.path, ['merge', '--ff-only', head])
  requireThat(await revision(p.path) === head, 'Verify the resulting commit manually before continuing.')
  const slice = item.slices.find(s => !s.shipped)
  slice.shipped = { base, head, time: now(), check: check.status }
  captureShipment(p,item,slice)
  event(item, 'owner', `Merged “${slice.title}” into ${target}.`, { head })
  item.guidance = ''
  delete item.revisionNotes
  item.status = item.slices.every(s => s.shipped) ? 'shipped' : 'queued'
  item.stage = ''
}
