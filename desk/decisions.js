import { createHash, createHmac, randomBytes } from 'node:crypto'
import { requireThat } from './process.js'
import { retryReviewState } from './recovery.js'

const queueHolders = new Set(['ready', 'running', 'blocked', 'merging'])
const roles = ['planner', 'worker', 'reviewer']
const roleNames = { planner:'Orchestrator', reviewer:'Independent reviewer' }
const providers = ['codex', 'claude']
const sessionRoute = id => id ? 'roles/log/' + id : null
const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex')
const previewSecret = randomBytes(32)
const sensitiveAssignment = /\b[\w-]*(?:authorization|api[ _-]?key|token|password|passwd|secret|credentials?|cookie|private[ _-]?key|access[ _-]?key)[\w-]*\s*["']?\s*[:=]/i
const sensitiveValue = /\b(?:bearer|basic\s+[a-z0-9+/=]{8,}|sk-[a-z0-9]|gh[pousr]_|github_pat_|akia[0-9a-z])|(?:^|\s)--(?:token|password|secret|api-key)\b/i
const reviewRetry = item => item.run?.reviewRounds?.at(-1)?.retry
const currentSlice = item => item.slices.find(slice => !slice.shipped)
const commit = head => typeof head === 'string' && /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/i.test(head) ? head : null
const short = head => head?.slice(0, 8)

function queue(p) {
  const queued = p.items.filter(item => item.status === 'queued')
  const first = queued.find(item => reviewRetry(item)?.status === 'queued') || queued[0]
  const holder = p.items.find(item => queueHolders.has(item.status))
  return { first, holder, next:p.mode === 'active' && !holder ? first : undefined }
}

function redactedLines(value) {
  return String(value || '')
    .replace(/\x1b\][^\x07\r\n]*(?:\x07|\x1b\\)|\x1b\[[0-?]*[ -/]*[@-~]/g, '')
    .replace(/[\x00-\x09\x0b-\x0c\x0e-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g, '')
    .split(/\r?\n/)
    .map(line => {
      if (/-----BEGIN|-----END/.test(line) || sensitiveAssignment.test(line) || sensitiveValue.test(line)) return '[redacted]'
      return line.replace(/(?:https?|ssh|file):\/\/[^\s"'<>]+/gi, '[address]')
        .replace(/["'](?:[a-z]:[\\/]|\\\\|\/)[^"'\r\n]+["']/gi, '[local path]')
        .replace(/(?<!\w)(?:[a-z]:[\\/]|\\\\)[^\r\n"'<>]+/gi, '[local path]')
        .replace(/(?<![\w/])\/(?:[^\s"'<>/]+\/)+[^\s"'<>]*/g, '[local path]')
        .replace(/\b[\w.+-]+@[\w.-]+\.[a-z]{2,}\b/gi, '[email]')
        .replace(/[\w+/=-]{32,}/g, '[redacted]')
        .trim()
    })
    .filter(Boolean)
}

const firstLine = (value, length = 180) => redactedLines(value)[0]?.slice(0, length) || ''

function safeOutput(value) {
  let inKey = false
  const safe = String(value || '').split(/\r?\n/).flatMap(line => {
    if (/-----BEGIN /.test(line)) { inKey = true; return ['[redacted]'] }
    if (/-----END /.test(line)) { inKey = false; return [] }
    return inKey ? [] : [line]
  })
  return redactedLines(safe.join('\n')).slice(-5).map(line => line.slice(0, 140)).join('\n').slice(0, 650)
}

function safeCommand(command) {
  let hideNext = false
  return command.map(arg => {
    const hide = hideNext
    hideNext = /^--?(?:token|password|passwd|secret|api[-_]?key|credential|authorization)$/i.test(arg)
    return hide ? '[redacted]' : firstLine(arg, 150)
  })
}

function sliceName(item) {
  const slice = currentSlice(item)
  return slice ? '“' + slice.title + '”' : 'the current slice'
}

function patchState(item) {
  const run = item.run
  if (!run || item.slices.some(({shipped}) => shipped?.head === run.head &&
    (shipped.evidence?.runId ? shipped.evidence.runId === run.id : shipped.base === run.base))) return {}
  const check = run.checks?.at(-1)
  const round = run.reviewRounds?.at(-1)
  const result = run.rounds?.at(-1)
  return { run,
    head:commit(run.head),
    check:check?.head === run.head ? check : undefined,
    round:round?.head === run.head && round.number === run.round ? round : undefined,
    result:result?.head === run.head ? result : undefined }
}

const action = (label, route, icon = 'next') => ({ label, route, icon })
const requestRoute = (item, tab = 'activity') => 'item/' + item.id + '/' + tab

function blocked(desk, p, item, patch) {
  const { run, check, head, round, result } = patch
  if (item.interruptedMerge || (result?.action==='approved' && !result.ownerDecision &&
      item.error?.startsWith('Interrupted by restart.'))) {
    return {code:'merge-interrupted', title:'Merge interrupted',
      reason:'The branch may already contain the patch. Compare '+(run?.branch || 'the target branch')+
        ' with '+(short(run?.base) || 'the base')+' and '+(short(head) || 'the reviewed commit')+' before starting again.',
      action:action('Inspect checkout and branch',requestRoute(item,'review'),'branch')}
  }
  const approval = round?.attempts?.planner?.at(-1)
  const worker = run?.workerId
  const firstFailed = round?.attempts?.planner?.find(attempt => !attempt.verdict && ['failed','interrupted'].includes(attempt.status))
  const secondFailed = round?.attempts?.reviewer?.findLast(attempt => !attempt.verdict && ['failed','interrupted'].includes(attempt.status))
  const participant = secondFailed ? 'reviewer' : firstFailed ? 'planner' : null
  const failed = secondFailed || firstFailed
  const retry = participant === 'reviewer' ? retryReviewState(p,item,desk) : null
  const reviewAction = run && result && run.round < run.limit && !result.ownerDecision
  if (failed && !result && !round?.attempts?.[participant]?.some(attempt => attempt.verdict)) {
    const saved = approval?.verdict?.verdict
    const kept = [
      check?.status === 'passed' ? 'the passed required check' : undefined,
      participant === 'reviewer' && saved ? 'the orchestrator’s ' + (saved === 'approve' ? 'approval' : 'request for changes') : undefined
    ].filter(Boolean)
    return {
      code:'review-interrupted', cause:[round.id, failed.id], title:roleNames[participant] + ' stopped before a verdict',
      reason:(kept.length ? 'Saved ' + kept.join(' and ') + (head ? ' on ' + short(head) : '') + '. ' : '') +
        (retry?.token ? 'One independent review retry is available.' :
          firstLine(retry?.reason || round.retry?.error) || 'Inspect the stopped session before starting a fresh run.'),
      action:retry?.token ? action('Open independent review retry',requestRoute(item)) :
        action('Inspect stopped review',sessionRoute(failed.spawnId) || requestRoute(item, 'review')),
      attempt:failed.spawnId || worker,
      output:round.retry?.error || failed.error || item.error,
      diagnostic:true
    }
  }
  const stopped = firstLine(item.error)
  const repair = run?.round == null ? '' :
    ' Repair round ' + run.round + (run.limit == null ? '.' : ' of ' + run.limit + '.')
  if (check?.status === 'failed') {
    return { code:'check-failed', cause:[check.id || check.time, result?.action],
      title:'Required check failed' + (head ? ' on ' + short(head) : ''),
      reason:repair.trim() + (stopped && !stopped.startsWith('Required check failed') ? ' ' + stopped : ''),
      action:action(reviewAction ? 'Review check and give a decision' : 'Inspect check and consider a fresh run',requestRoute(item,'review')),
      attempt:worker, output:check.output, diagnostic:true }
  }
  const failure = item.events.findLast(event => event.spawnId && ['failed','interrupted'].includes(event.status) &&
    (!run || (event.head === run.head && event.phase !== 'plan')))
  return {
    code:result ? 'review-blocked' : 'run-stopped', cause:[result?.id, result?.action, failure?.spawnId, hash(stopped)],
    title:result ? 'Review needs your decision' : 'Run stopped', reason:stopped || 'Inspect the saved run before continuing.',
    action:action(reviewAction ? 'Open review decision' : 'Inspect run and consider a fresh start',
      requestRoute(item, result ? 'review' : 'activity')),
    attempt:result?.reconcileId || failure?.spawnId || worker, output:item.error, diagnostic:true
  }
}

function queued(p, item, selection, byId) {
  const other = selection.holder || (selection.first !== item ? selection.first : null)
  const patch = other ? patchState(other) : {}
  const reviewed = patch.result ? patch.head : null
  if (p.mode !== 'active') {
    const merge = other?.status === 'ready' ?
      ' Request #' + other.id + ' ' + sliceName(other) + (reviewed ? ' on '+short(reviewed) : '') + ' also awaits merge.' : ''
    return { code:'queue-' + p.mode, cause:[p.mode,other?.id,reviewed], title:p.mode === 'paused' ? 'Queue paused' : 'Queue is draining',
      reason:'New work waits for Resume.' + merge, prerequisiteHead:reviewed, action:action('Open queue controls','desk') }
  }
  if (!other) return { code:'next-in-queue', title:reviewRetry(item)?.status === 'queued' ? 'Independent review retry is next' : 'Next in the queue',
    reason:'Waiting for the dispatcher.', action:action('Open queue','desk') }
  const reason = 'Request #' + other.id + ' ' + sliceName(other) +
    (reviewed ? ' on ' + short(reviewed) : '') + '.'
  const records = byId.get(other.id)
  const queuedTitle = reviewRetry(other)?.status === 'queued' ?
    'Waiting behind a queued review retry' : 'Waiting behind the next queued slice'
  return { code:'queue-behind-' + other.status, cause:[other.id, currentSlice(other)?.id, reviewed], prerequisiteHead:reviewed,
    title:{ ready:'Waiting for an earlier merge', blocked:'Waiting for an earlier decision', running:'Waiting for the active slice',
      merging:'Waiting for the current merge', queued:queuedTitle }[other.status],
    reason, action:records?.action || action('Open prerequisite',requestRoute(other)) }
}

function itemDecision(desk, p, item, selection, permissions, byId) {
  const patch = patchState(item)
  const { run, head, check, result } = patch
  const route = requestRoute(item)
  const permission = permissions.find(req => req.itemId === item.id)
  let detail
  if (item.status === 'blocked') detail = blocked(desk,p,item,patch)
  else if (item.status === 'queued') detail = queued(p,item,selection,byId)
  else if (item.status === 'ready') {
    detail = { code:'merge-ready', title:item.error?'Merge needs attention':'Waiting for your merge',
      reason:item.error ? firstLine(item.error) : [
        head ? 'Both reviews approved ' + short(head) + '.' : 'Both reviews approved.',
        check?.status === 'passed' ? 'Required check passed.' : check?.status === 'missing' ?
          'No local check was configured. Acknowledge the missing check before merging.' :
          'A valid required check could not be confirmed for this commit.'
      ].join(' '), action:action('Review changes and merge',requestRoute(item,'review'),'merge'),
      cause:[result?.id], output:item.error }
  } else if (item.status === 'plan') {
    detail = { code:'plan-ready', title:'Plan needs approval', cause:[item.planRevision || hash([item.design,item.slices])],
      reason:item.slices.length + (item.slices.length === 1 ? ' proposed slice.' : ' proposed slices.'),
      action:action('Review plan',requestRoute(item,'plan'),'plan') }
  } else if (item.status === 'inbox') {
    detail = { code:'inbox', title:'Request needs triage', action:action('Review request',requestRoute(item,'plan'),'inbox') }
  } else if (['running','merging','planning'].includes(item.status)) {
    detail = { code:item.status, title:item.stage || {running:'Starting slice',merging:'Merging changes',planning:'Drafting plan'}[item.status],
      reason:item.status === 'running' && p.mode === 'paused' ? 'The next step waits for Resume.' : '',
      action:action('Open discussion',route,'chat') }
    if (permission) {
      detail.reason = 'Tool access is waiting in Permission requests.'
      detail.action = action('Inspect permission request',sessionRoute(permission.spawn) || 'desk','chip')
    }
  } else if (item.status === 'shipped') {
    const shipped = item.slices.filter(slice => slice.shipped).at(-1)?.shipped
    detail = { code:'shipped', title:item.tryout?.status === 'pending' ? 'Ready to playtest' : 'Merged locally',
      cause:[shipped?.head], action:action('Open playtest',requestRoute(item,'playtests'),'edit') }
  } else return null

  const slice = currentSlice(item)
  const cause = detail.cause || []
  const id = hash([p.id,item.id,detail.code,run?.id,head,...cause])
  const nextSlice = slice && item.slices[item.slices.indexOf(slice)+1]
  const dependency = nextSlice && ['running','queued','blocked','ready','merging'].includes(item.status) ?
    { title:nextSlice.title, prerequisite:slice.title, head:result ? head : null } : undefined
  const { output, diagnostic, cause:ignored, ...display } = detail
  const key = hash([id,item.status,detail.reason,detail.action,detail.attempt,check,output])
  return { view:{ ...display, id, key, head, dependency, diagnostic:!!diagnostic && !p.demo,
    check:check && {status:check.status, head:commit(check.head), command:check.command || item.config?.check || [],
      environment:check.environment, time:check.time},
    canResolveReview:!!(run && result && detail.code!=='merge-interrupted' && run.round < run.limit &&
      !result.ownerDecision && ['ready','blocked'].includes(item.status)) },
    output }
}

function providerLimits(p, desk, sessions, usage) {
  if (p.demo) return []
  const routed = new Map()
  const library = desk.state.library?.connections || []
  for (const role of roles) {
    for (const id of [p.config?.[role]?.connectionId, ...(p.config?.[role]?.pool || [])]) {
      const connection = library.find(connection => connection.id === id)
      if (connection) routed.set(id,connection)
    }
    for (const i of p.items) {
      if (['cancelled','shipped'].includes(i.status)) continue
      const pick = i.run?.selection?.picks?.[role] || i.config?.[role]
      for (const c of pick?.choices?.connections || (pick ? [pick] : [])) {
        if (c.id) routed.set(c.id,c)
      }
    }
  }
  const account = providers.flatMap(provider => {
    const reading = usage?.[provider]?.current
    const connections = [...new Set([...routed.values()].filter(connection => connection.tool === provider).map(connection => connection.name))]
    if (!connections.length) return []
    return (reading?.windows || []).filter(window => window.used >= 100).map(window => ({
      id:hash([p.id,provider,reading.source,window.bucket,window.minutes,window.resetsAt]),
      provider, source:reading.source, at:reading.at, stale:reading.stale, reset:window.resetsAt, connections,
      bucket:window.bucket, minutes:window.minutes
    }))
  })
  const latest = new Map()
  for (const s of sessions) {
    if (s.connectionId && providers.includes(s.tool) && s.id > (latest.get(s.connectionId)?.id ?? -1)) latest.set(s.connectionId,s)
  }
  const reports = [...latest.values()].filter(s => s.status === 'failed' &&
    /\b(?:rate_limit_exceeded|rate_limited|insufficient_quota)\b|\b(?:rate|usage) limit (?:reached|exceeded)\b|\bhit (?:your|the|a) (?:rate|usage) limit\b|\brate[- ]limited\b|\b(?:HTTP|status(?: code)?)\s+429\b/i.test(s.error || ''))
    .map(s => ({ id:hash([p.id,s.tool,s.id]), provider:s.tool, source:'Provider response in session #' + s.id,
      at:Date.parse(s.ended || s.started), reset:null, connections:[s.connection], attempt:s.id }))
  // Retain the session itself indefinitely. Limit the dashboard observation to one weekly window.
  return [...account, ...reports.filter(report=>{
    const reading=usage?.[report.provider]?.current
    const cleared=reading?.at>report.at && !reading.stale && reading.windows?.length &&
      reading.windows.every(window=>window.used<100)
    return report.at>=Date.now()-7*86400000 && !cleared
  })]
}

export function projectDecisions(desk, p, {queueOnly = false, sessions, usage, includeProviderLimits = true} = {}) {
  const selection = queue(p)
  if (queueOnly) return { next:selection.next }
  const activeSessions = sessions ?? desk.log.list(p.id)
  const permissions = [...desk.pending.values()].filter(request => request.info.project === p.id).map(({info}) => {
    const {detail, ...reference} = info
    const session = activeSessions.find(session => session.id === info.spawn)
    return { ...reference, itemId:session?.itemId, eventId:'permission/' + info.id }
  })
  const items = new Map()
  for (const item of p.items) {
    if (item.status === 'queued') continue
    items.set(item.id,itemDecision(desk,p,item,selection,permissions,items)?.view)
  }
  for (const item of p.items) {
    if (item.status === 'queued') items.set(item.id,itemDecision(desk,p,item,selection,permissions,items).view)
  }
  return { next:selection.next, items, permissions,
    providerLimits:includeProviderLimits ? providerLimits(p,desk,activeSessions,usage ?? desk.usage.usage()) : [] }
}

export function decisionNotices(desk) {
  const notices = new Map()
  for (const p of desk.state.projects) {
    const {items, permissions} = projectDecisions(desk,p,{includeProviderLimits:false})
    for (const item of p.items) {
      const view = items.get(item.id)
      const manualPlan=item.status==='plan' && item.events.at(-1)?.role==='owner'
      if (view && !manualPlan && ['plan','ready','blocked'].includes(item.status)) notices.set(view.id,view.title)
    }
    for (const request of permissions) notices.set(request.eventId,'Agent permission needed')
  }
  return notices
}

function diagnostic(desk,p,item,key) {
  const decision = itemDecision(desk,p,item,queue(p),[],new Map())
  const view = decision?.view
  requireThat(view?.diagnostic && view.key === key,'This issue changed. Reload the request and inspect the current diagnostic.')
  const check = view.check?.status === 'failed' ? view.check : null
  const command = check ? JSON.stringify(safeCommand(check.command)) : null
  const title = view.code === 'check-failed' ? 'Investigate the required check for request #' + item.id :
    'Investigate the stopped attempt for request #' + item.id
  const steps = check ? [
    'Open request #' + item.id + ' and inspect the saved check for this commit.',
    'Use the same approved check command and isolated environment on the recorded commit.',
    'Compare the saved output with the new result.'
  ] : [
    'Open request #' + item.id + ' and inspect the saved attempt.',
    'Compare the recorded commit, check and review state with the current request.'
  ]
  const output = safeOutput(decision.output)
  const text = [title, view.title, firstLine(view.reason,270),
    view.head && 'Commit ' + view.head, view.attempt && 'Original session #' + view.attempt,
    command && 'Command ' + command, check?.environment && 'Environment ' + firstLine(check.environment),
    'Reproduction\n' + steps.map((step,index) => (index+1) + '. ' + step).join('\n'),
    output && 'Redacted output excerpt\n' + output].filter(Boolean).join('\n\n')
  const existing = p.items.find(candidate => candidate.origin?.item === item.id && candidate.origin.diagnostic?.id === view.id)
  return { id:view.id, key, head:view.head, attempt:view.attempt, title, text,
    route:sessionRoute(view.attempt) || requestRoute(item,check ? 'review' : 'activity'), existing:existing?.id }
}

const confirmation = (project, item, preview) => createHmac('sha256',previewSecret)
  .update(JSON.stringify([project.id,item.id,preview.key,preview.text])).digest('hex')

export function inspectDecision(desk,p,item,input) {
  const preview = diagnostic(desk,p,item,input.key)
  return { ...preview, confirmation:confirmation(p,item,preview) }
}

export function createDecisionFollowup(desk,p,item,input,capture) {
  const preview = diagnostic(desk,p,item,input.key)
  requireThat(input.confirmation === confirmation(p,item,preview),'Inspect the current diagnostic before creating a follow-up.')
  if (preview.existing) return preview.existing
  const follow = capture(p,{ kind:'Bug', title:preview.title, details:preview.text })
  follow.origin = { item:item.id, head:preview.head, diagnostic:{id:preview.id, attempt:preview.attempt, route:preview.route} }
  desk.save()
  return follow.id
}
