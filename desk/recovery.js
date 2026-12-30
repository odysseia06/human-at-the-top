import { createHash, randomUUID } from 'node:crypto'
import { readFileSync, realpathSync, statSync } from 'node:fs'
import path from 'node:path'
import { invoke, prompts } from './agents.js'
import { discussionContext, inspectPatch } from './context.js'
import { checkReviewBudget } from './meter.js'
import { branch, changes, checkout, executable, git, localSandbox, requireThat, revision } from './process.js'
import { dockerStatus } from './sandbox.js'

const roles = ['planner', 'worker', 'reviewer']
const reviewers = ['planner', 'reviewer']
const digest = value => createHash('sha256').update(JSON.stringify(value, (_, entry) =>
  entry && typeof entry === 'object' && !Array.isArray(entry) ?
    Object.fromEntries(Object.entries(entry).sort(([a], [b]) => a.localeCompare(b))) : entry)).digest('hex')
const harnessFiles = ['agents', 'context', 'continuity', 'desk', 'harness-tools', 'isolation', 'journal', 'meter', 'native', 'policy',
  'process', 'recovery', 'runner', 'sandbox', 'staging', 'test-results', 'workflow']
// The same run may be reopened by a different packaged build.
const harness = digest([process.version, process.platform, process.arch,
  ...harnessFiles.map(name => readFileSync(new URL('./' + name + '.js', import.meta.url), 'utf8'))])

function implementationSlice({ id, title, criteria }) {
  return { id, title, criteria }
}

export function reviewSettings(p) {
  const { check, minutes, repairs, decisions, planner, worker, reviewer, profiles } = p.config
  return digest({ check, minutes, repairs, decisions, planner, worker, reviewer, profiles })
}

export function reviewContext(item, slice, config) {
  return JSON.stringify({ request: item.title, details: item.details, design: item.design,
    slice: implementationSlice(slice), ownerGuidance: item.guidance, projectDecisions: config.decisions || undefined })
}

export function reviewPrompt(context, base, head, patch) {
  return `${prompts.review}\n${context}\nReview ${base}..${head}\n${patch}`
}

function resolvedConfig(item) {
  const config = structuredClone(item.config)
  Object.assign(config, structuredClone(item.run.selection?.picks))
  config.repairs = Math.min(config.repairs, ...roles.map(role => config[role].policy.budget.repairs))
  return config
}

function configDigest(config) {
  const { check, minutes, repairs, decisions } = config
  return digest({ check, minutes, repairs, decisions, roles: roles.map(role => {
    const { type, policy, ...connection } = config[role]
    const { policy: typePolicy, ...resolvedType } = type
    const { imageId, ...resolvedPolicy } = policy
    return { ...connection, type:resolvedType, policy: resolvedPolicy }
  }) })
}

function inputDigests(p, item, config) {
  return {
    plan: digest([item.approvedPlanRevision, item.planRevision, item.kind, item.title, item.details, item.design,
      item.slices.map(implementationSlice)]),
    config: configDigest(config),
    context: digest([item.guidance, ...reviewers.map(role => discussionContext(p, item, 'review', config[role].policy))])
  }
}

function binaryIdentity(name) {
  try {
    const file = realpathSync.native(executable(name))
    const { size, mtimeMs } = statSync(file)
    return [file, size, mtimeMs]
  } catch { return null }
}

function execution(desk,p,config) {
  if (p.demo) return ['sample']
  if (desk.agent !== invoke) return ['injected']
  if (desk.harnessProcess) return ['harness fixture']
  const reviewer = config.reviewer
  return ['managed', binaryIdentity('codex'), binaryIdentity(reviewer.tool === 'custom' ? reviewer.program : reviewer.tool),
    reviewer.tool === 'custom' && path.isAbsolute(reviewer.args?.[0] || '') ? binaryIdentity(reviewer.args[0]) : null]
}

export function startReviewRound(desk, p, item, task, slice, config, check, prompt) {
  return {
    id: randomUUID(), number: task.round, base: task.base, branch: task.branch, head: task.head, projectPath: p.path,
    sliceId: slice.id, planRevision: item.approvedPlanRevision ?? item.planRevision, workerId: task.workerId,
    checkId: check.id, check: digest(check), approvedSettings: task.approvedSettings,
    profiles: Object.fromEntries(roles.map(role => {
      const profile = config[role]
      return [role, { typeId: profile.type.id, typeVersion: profile.type.version,
        connectionId: profile.id, connectionVersion: profile.version }]
    })),
    images: { worker: config.worker.policy.imageId },
    inputs: { ...inputDigests(p, item, config), prompt: digest(prompt), harness, execution: digest(execution(desk,p,config)) },
    attempts: { planner: [], reviewer: [] }
  }
}

function unspentRetry(round) {
  if (round.retry?.status === 'refused' && !round.retry.spawnId) return round.retry.nextToken
}

function candidate(p, item, desk, dispatch) {
  const task = item.run, round = task?.reviewRounds?.at(-1)
  const slice = item.slices.find(s => !s.shipped)
  requireThat(task?.id && round?.id && slice?.id && task.head === round.head && task.round === round.number &&
    task.base === round.base && task.branch === round.branch && slice.id === round.sliceId && p.path === round.projectPath,
  'The interrupted review is no longer linked to this patch. Start a fresh run.')
  const first = round.attempts.planner[0], failed = round.attempts.reviewer[0]
  requireThat(failed?.status !== 'interrupted' && failed?.status !== 'running',
    'The previous independent session may still be running. Inspect the saved session before starting again.')
  requireThat(first?.status === 'completed' && first.verdict && first.spawnId && failed?.status === 'failed' && failed.spawnId &&
    round.attempts.reviewer.length === 1 && !task.rounds.some(result => result.number === round.number),
  'The independent session has no recorded failure to retry. Inspect the original session.')
  requireThat(dispatch ? item.status === 'running' && round.retry?.status === 'queued'
    : item.status === 'blocked' && (!round.retry || unspentRetry(round)),
    'This review changed. Reload the request.')
  const check = task.checks.at(-1)
  requireThat(check?.id === round.checkId && check.head === round.head && check.status === 'passed' && digest(check) === round.check,
    'A passed required check could not be confirmed for this exact commit. Start a fresh run.')
  requireThat(reviewSettings(p) === round.approvedSettings,
    'Project settings or scope changed since approval. Start a fresh run.')
  const config = resolvedConfig(item)
  const current = inputDigests(p, item, config)
  requireThat(current.plan === round.inputs.plan && current.context === round.inputs.context,
    'The approved plan, owner guidance or review context changed. Start a fresh run.')
  requireThat(current.config === round.inputs.config && digest(config.check) === digest(check.approvedCommand),
    'The approved profile, scope or check command changed. Start a fresh run.')
  requireThat(harness === round.inputs.harness, 'The review harness changed. Start a fresh run.')
  requireThat(['allow','ask'].includes(config.reviewer.policy.access.read),
    'The approved reviewer cannot read this patch. Start a fresh run with an approved read policy.')
  if (desk) {
    requireThat(digest(execution(desk,p,config)) === round.inputs.execution,
      'The reviewer executable or isolation setup changed. Start a fresh run.')
    for (const profile of Object.values(round.profiles)) {
      const { types, connections } = desk.state.library
      requireThat(types.some(t => t.id === profile.typeId && t.version === profile.typeVersion) &&
        connections.some(c => c.id === profile.connectionId && c.version === profile.connectionVersion),
      'A selected role or connection changed. Start a fresh run.')
    }
    const key = `${p.id}:${item.id}`
    requireThat(![...desk.jobs.keys()].some(job => job.startsWith(p.id + ':') && (!dispatch || job !== key)) &&
      ![...desk.pending.values()].some(request => request.info.project === p.id),
    'A session or permission is still pending for this project. Wait for it to finish.')
    const sessions = desk.log.list(p.id).filter(session => session.itemId === item.id)
    const worker = sessions.find(session => session.id === round.workerId)
    const planner = sessions.find(session => session.id === first.spawnId)
    const reviewer = sessions.find(session => session.id === failed.spawnId)
    requireThat(worker?.status === 'completed' && worker.patch === round.head &&
      planner?.status === 'completed' && planner.phase === 'review' && planner.role === 'planner' && planner.head === round.head &&
      planner.outcome === first.verdict.verdict &&
      reviewer?.status === 'failed' && reviewer.phase === 'review' && reviewer.role === 'reviewer' && reviewer.head === round.head &&
      !reviewer.outcome && !sessions.some(session => session.status === 'running' || session.pending),
    'The original check and session states cannot be verified. Inspect the saved run.')
    desk.checkRun(p,config)
    const mode = execution(desk,p,config)
    requireThat(mode[0] !== 'managed' || (localSandbox && mode[1] && mode[2]),
      'The approved isolation or reviewer executable is unavailable.')
    checkReviewBudget(desk,p,item,config,reviewer.context?.input)
  }
  return { task, round, slice, config, check, token: dispatch ? round.retry.token : unspentRetry(round) || failed.id }
}

export function retryReviewState(p,item,desk) {
  const round = item.run?.reviewRounds?.at(-1)
  if (round?.retry && round.head === item.run.head && (!unspentRetry(round) || item.status !== 'blocked')) return {
    status: round.retry.status, reason: round.retry.error || undefined
  }
  if (item.status !== 'blocked' || round?.head !== item.run?.head || round?.number !== item.run?.round ||
    !round?.attempts.planner[0]?.verdict || round.attempts.reviewer.some(attempt => attempt.verdict)) return null
  try {
    const { token } = candidate(p,item,desk,false)
    return { token, status: 'available' }
  } catch (error) { return { reason: error.message } }
}

async function preflight(desk,p,item,token,dispatch,signal) {
  const current = candidate(p,item,desk,dispatch)
  requireThat(token === current.token, 'The review retry is stale. Reload the request.')
  const { task, round, slice, config } = current
  const options = { signal }
  const status = dir => git(dir, ['status', '--porcelain', '--untracked-files=all', '--ignore-submodules=none'], options)
  requireThat(path.dirname(task.dir) === path.join(desk.home,'runs'), 'The isolated review checkout moved. Start a fresh run.')
  const [target, targetBranch, targetStatus, dir, head, workerBranch, workerStatus] = await Promise.all([
    revision(p.path), branch(p.path), status(p.path), checkout(task.dir), revision(task.dir),
    git(task.dir, ['rev-parse', '--abbrev-ref', 'HEAD'], options), status(task.dir)
  ])
  requireThat(target === round.base && targetBranch === round.branch,
    'The target branch or base moved. Start a fresh run.')
  requireThat(!targetStatus && !workerStatus, 'The target or isolated checkout is dirty. Preserve this run and inspect the changes.')
  requireThat(dir === task.dir && head === round.head && workerBranch === 'HEAD',
    'The isolated checkout or patch changed. Start a fresh run.')
  const patch = await changes(dir,round.base,round.head)
  const context = reviewContext(item,slice,config)
  const prompt = reviewPrompt(context,round.base,round.head,patch)
  requireThat(patch && !patch.endsWith('[output truncated]') &&
    digest(prompt) === round.inputs.prompt,
  'The patch or review prompt changed. Start a fresh run.')
  await Promise.all(roles.map(async role => {
    const policy = config[role].policy
    await inspectPatch({dir,base:round.base,head,signal},policy)
    if (policy.environment !== 'docker') return
    const status = await dockerStatus(policy.image)
    requireThat(round.images[role] && status.id === round.images[role],
      'The Docker environment changed or could not be verified. Start a fresh run.')
    policy.imageId = status.id
  }))
  signal?.throwIfAborted()
  const next = candidate(p,item,desk,dispatch)
  requireThat(current.task === next.task && current.round === next.round && token === next.token,
    'The review retry is stale. Reload the request.')
  return { ...current, patch, prompt, context }
}

export async function checkReviewRetry(desk,p,item,{ token }) {
  await preflight(desk,p,item,token,false)
  return { token, status: 'available' }
}

function existingClaim(item,token) {
  const round = item.run?.reviewRounds?.at(-1)
  const claim = round?.retry?.token === token ? round?.retry : round?.retryRefusals?.find(retry => retry.token === token)
  if (claim) return { token, status: claim.status, reason: claim.error || undefined }
}

export async function claimReviewRetry(desk,p,item,{ token }) {
  const duplicate = existingClaim(item,token)
  if (duplicate) return duplicate
  try { await preflight(desk,p,item,token,false) }
  catch (error) {
    const claimed = existingClaim(item,token)
    if (claimed) return claimed
    throw error
  }
  const claimed = existingClaim(item,token)
  if (claimed) return claimed
  const state = candidate(p,item,desk,false)
  requireThat(token === state.token, 'The review retry is stale. Reload the request.')
  const time = new Date().toISOString()
  if (state.round.retry) {
    state.round.retryRefusals ??= []
    state.round.retryRefusals.push(state.round.retry)
  }
  state.round.retry = { token, status: 'queued', time }
  Object.assign(item,{status:'queued',stage:'Independent review retry queued',error:'',updated:time})
  item.events.push({time,role:'system',decision:'retryReview',text:'Owner requested one new independent review.',head:state.round.head})
  desk.save()
  return { token, status: 'queued' }
}

export async function prepareReviewRetry(desk,p,item,signal) {
  const retry = item.run.reviewRounds.at(-1).retry
  return preflight(desk,p,item,retry.token,true,signal)
}

export function restoreReviewRetry(item) {
  const round = item.run?.reviewRounds?.at(-1)
  if (!round) return false
  const error = 'The server restarted before this session ended. Inspect the saved session.'
  for (const attempt of Object.values(round.attempts).flat()) {
    if (attempt.status === 'running') Object.assign(attempt,{status:'interrupted',error})
  }
  const retry = round.retry
  if (retry?.status === 'running') {
    Object.assign(retry,{status:'interrupted',error})
  }
  return retry?.status === 'queued'
}
