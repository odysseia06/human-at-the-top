import { git } from './process.js'
import { shippedCriteria } from './criteria.js'

function savedCheck(check, command) {
  return {
    id: check.id, head: check.head, status: check.status, environment: check.environment,
    command: check.command ?? command, time: check.time, output: check.output,
    ...(check.testResults ? {testResults: check.testResults} : {}),
    outputTruncated: check.outputTruncated ?? (check.output?.endsWith('[output truncated]') || undefined)
  }
}

function savedRound(round, attempts, run, command) {
  return {
    id: round.id, number: round.number, head: round.head, checkId: round.checkId,
    workerId: round.workerId, reconcileId: round.reconcileId, action: round.action,
    reason: round.reason, conflict: round.conflict, ownerDecision: round.ownerDecision,
    experiment: round.experiment && savedCheck(round.experiment, command),
    blockers: (round.blockers ?? []).map(b => ({
      kind: b.kind, claim: b.claim || (b.kind === 'check' ? b.reason : b.text), by: b.by, reason: b.reason
    })),
    followupIds: round.followupIds ?? [],
    reviews: (run.reviews ?? []).filter(r => r.roundId && round.id ? r.roundId === round.id : r.head === round.head)
      .map(r => ({ role: r.role, spawnId: r.spawnId, verdict: r.verdict, summary: r.summary })),
    attempts: Object.entries(attempts ?? {}).flatMap(([role, list]) => list.map(a => ({
      role, id: a.id, spawnId: a.spawnId, status: a.status
    })))
  }
}

// Only the merge path reads the current run. Catch Up reads this saved snapshot.
export function captureShipment(p, item, slice) {
  const { shipped } = slice
  const { run } = item
  const command = item.config?.check
  const checks = (run.checks ?? []).map(check => savedCheck(check, command))
  const attemptsById = new Map((run.reviewRounds ?? []).map(round => [round.id, round.attempts]))
  const rounds = (run.rounds ?? []).map(round => savedRound(round, attemptsById.get(round.id), run, command))
  const finalCheck = checks.findLast(check => check.head === shipped.head)
  const finalRound = rounds.findLast(round => round.head === shipped.head)
  const ids = new Set(rounds.flatMap(r => [r.workerId, r.reconcileId,
    ...r.reviews.map(v => v.spawnId), ...r.attempts.map(a => a.spawnId)]))
  ids.delete(undefined)
  shipped.evidence = structuredClone({
    version: 1, projectId: p.id, itemId: item.id, sliceId: slice.id, runId: run.id,
    planRevisionId: item.approvedPlanRevision ?? item.planRevision,
    base: shipped.base, head: shipped.head,
    intent: { request: item.title, details: item.details, title: slice.title, criteria: slice.criteria },
    decision: { outcome: 'merged', time: shipped.time, branch: run.branch,
      checkId: finalCheck?.id, roundId: finalRound?.id, acceptedMissingCheck: shipped.check === 'missing' },
    checks, rounds,
    sessions: (item.events ?? []).filter(e => ids.has(e.spawnId)).map(e => ({ id: e.spawnId, name: e.agent }))
  })
}

const oid = value => typeof value === 'string' && /^[a-f0-9]{40}([a-f0-9]{24})?$/.test(value)
const maxCommits = 3000

async function rangeGraph(dir, base, head) {
  await git(dir, ['merge-base', '--is-ancestor', base, head])
  const raw = await git(dir, ['rev-list', '--reverse', '--topo-order', '--parents',
    `--max-count=${maxCommits + 1}`, `${base}..${head}`, '--'])
  const lines = raw ? raw.split('\n') : []
  if (lines.length > maxCommits) return null
  return new Map(lines.map(line => {
    const [commit, ...parents] = line.trim().split(' ')
    return [commit, parents]
  }))
}

// A shipped slice is a linear chain of worker and repair commits.
function sliceCommits(record, graph) {
  const commits = []
  let current = record.head
  while (current !== record.base) {
    const parents = graph?.get(current)
    if (parents?.length !== 1) return []
    commits.push(current)
    current = parents[0]
  }
  return commits.reverse()
}

function shipmentRecords(p) {
  return p.items.flatMap(item => item.slices.flatMap(slice => {
    const { shipped } = slice
    if (!oid(shipped?.base) || !oid(shipped?.head) || shipped.base === shipped.head) return []
    const evidence = shipped.evidence
    if (evidence && (evidence.projectId !== p.id || evidence.itemId !== item.id ||
      evidence.sliceId !== slice.id || evidence.base !== shipped.base || evidence.head !== shipped.head)) return []
    return [{ project: p.id, item, slice, base: shipped.base, head: shipped.head }]
  }))
}

function shipmentRow(record, allItems, { commits = [], fullCommits = [] } = {}) {
  const { item, slice, base, head } = record
  const { time, check, evidence } = slice.shipped
  const tests = (item.playtests ?? []).filter(test => (test.sliceId ?? null) === (slice.id ?? null) && test.head === head)
  const replaced = new Set(tests.map(test => test.replaces).filter(Boolean))
  const playtests = tests.filter(test => test.status !== 'untested' || !replaced.has(test.id))
  const latestShipped = item.slices.findLast(s => s.shipped)
  const legacyPlaytest = latestShipped === slice && item.slices.every(s => s.shipped)
    ? item.tryout?.source==='checklist' ? item.legacyTryout : item.tryout : undefined
  const rounds = evidence?.rounds ?? []
  const ids = new Set([...rounds.flatMap(r => r.followupIds),
    ...playtests.map(test => test.follow), legacyPlaytest?.follow].filter(id => id != null))
  const relatedHeads = new Set([head, ...fullCommits, ...rounds.map(r => r.head)].filter(oid))
  for (const followup of allItems.values()) {
    if (followup.origin?.item === item.id && relatedHeads.has(followup.origin.head)) ids.add(followup.id)
  }
  return {
    itemId: item.id, requestTitle: evidence?.intent?.request ?? item.title,
    sliceTitle: evidence?.intent?.title ?? slice.title, base, head, time, check, commits,
    criteria: evidence ? evidence.intent?.criteria : slice.criteria,
    criteriaView: shippedCriteria(record.project,item,slice),
    partial: commits.length < fullCommits.length, evidence, playtests, legacyPlaytest,
    followups: [...ids].map(id => {
      const followup = allItems.get(id)
      return { id, title: followup?.title, status: followup?.status }
    })
  }
}

export async function shipmentCoverage(p, { base, head }) {
  const result = { base, head, status: 'unavailable', slices: [], gaps: [] }
  if (!oid(base) || !oid(head)) {
    result.gaps.push({ reason: 'unavailable', commits: [] })
    return result
  }
  const records = shipmentRecords(p)
  const allItems = new Map(p.items.map(item => [item.id, item]))
  const graph = await rangeGraph(p.path, base, head).catch(() => null)
  if (!graph) {
    const exact = records.filter(record => record.base === base && record.head === head)
    if (exact.length === 1) result.slices.push(shipmentRow(exact[0], allItems))
    result.gaps.push({ reason: 'unavailable', commits: [] })
    if (exact.length > 1) result.gaps.push({ reason: 'ambiguous', commits: [] })
    return result
  }

  if (!graph.size) {
    result.status = 'empty'
    return result
  }

  const candidates = []
  for (const record of records) {
    const baseInBrief = record.base === base || graph.has(record.base)
    const headInBrief = graph.has(record.head)
    const roundInBrief = record.slice.shipped.evidence?.rounds?.some(round => graph.has(round.head))
    if (!(baseInBrief || headInBrief || roundInBrief)) continue
    // An endpoint or saved round only selects a candidate. Verify its full ancestry
    // before attributing any commits to a slice that extends beyond the brief.
    const contained = baseInBrief ? sliceCommits(record, graph) : []
    const fullCommits = contained.length ? contained : sliceCommits(record,
      await rangeGraph(p.path, record.base, record.head).catch(() => null))
    const commits = fullCommits.filter(commit => graph.has(commit))
    if (commits.length) candidates.push({ record, commits, fullCommits })
  }
  const claims = new Map()
  for (const candidate of candidates) {
    for (const commit of candidate.commits) claims.set(commit, (claims.get(commit) ?? 0) + 1)
  }
  const ambiguous = new Set()
  const matched = new Map()
  for (const candidate of candidates) {
    const { record, commits } = candidate
    if (commits.some(commit => claims.get(commit) > 1)) {
      for (const commit of commits) ambiguous.add(commit)
    } else {
      matched.set(commits[0], shipmentRow(record, allItems, candidate))
    }
  }
  result.slices = [...graph.keys()].flatMap(commit => matched.has(commit) ? [matched.get(commit)] : [])
  const gaps = { uncovered: [], ambiguous: [] }
  for (const commit of graph.keys()) {
    if (ambiguous.has(commit)) gaps.ambiguous.push(commit)
    else if (!claims.has(commit)) gaps.uncovered.push(commit)
  }
  result.gaps = Object.entries(gaps).filter(([, commits]) => commits.length).map(([reason, commits]) => ({ reason, commits }))
  result.status = !result.slices.length ? 'uncovered' : result.gaps.length ? 'partial' : 'matched'
  return result
}
