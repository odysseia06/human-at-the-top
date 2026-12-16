// Read-only evidence for people and agents checking on HATT. It never takes the
// workspace lock, so it also works while the app is running.
import { DatabaseSync } from 'node:sqlite'
import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import path from 'node:path'
import { parseArgs } from 'node:util'
import { pathToFileURL } from 'node:url'
import { logFolder } from './app-log.js'
import { buildInfo } from './build.js'
import { probeIsolation } from './isolation.js'
import { localSandbox, requireThat } from './process.js'
import { toolsMode } from './harness-tools.js'
import { firstLine, safeCommand, safeOutput } from './redact.js'

const day = 86400000
const round = n => Math.round(n * 10) / 10
const between = (start, end) => start && end ? round((Date.parse(end) - Date.parse(start)) / 1000) : null
const tally = values => values.reduce((counts, value) => ({ ...counts, [value]: (counts[value] || 0) + 1 }), {})

function open(file) {
  const db = new DatabaseSync(file, { readOnly: true, timeout: 3000 })
  db.exec('PRAGMA query_only=1')
  return db
}

// The app holds an exclusive lock on this database for as long as it runs.
function appRunning(home) {
  const file = path.join(home, 'instance.sqlite')
  if (!existsSync(file)) return false
  const db = new DatabaseSync(file, { readOnly: true, timeout: 0 })
  try { db.prepare('SELECT count(*) FROM sqlite_schema').get(); return false }
  catch (error) { if (/locked|busy/i.test(error.message)) return true; throw error }
  finally { db.close() }
}

export function readEntries(home, since = 0) {
  const entries = []
  let unreadable = 0
  for (const name of ['app.4.jsonl', 'app.3.jsonl', 'app.2.jsonl', 'app.1.jsonl', 'app.jsonl', 'desktop.1.jsonl', 'desktop.jsonl']) {
    let text
    try { text = readFileSync(path.join(logFolder(home), name), 'utf8') } catch { continue }
    for (const line of text.split('\n')) {
      if (!line) continue
      try {
        const entry = JSON.parse(line)
        // The desktop shell records milliseconds since the epoch.
        if (Number.isFinite(entry.time)) entry.time = new Date(entry.time).toISOString()
        if (!(Date.parse(entry.time) >= since)) continue
        entries.push(entry)
      } catch { unreadable++ }
    }
  }
  return { entries: entries.sort((a, b) => a.time.localeCompare(b.time)), unreadable }
}

function load(home) {
  const file = path.join(home, 'desk.sqlite')
  requireThat(existsSync(file), 'No HATT workspace at ' + home + '. Set HATT_HOME or pass --home.')
  const db = open(file)
  try {
    const row = db.prepare('SELECT data FROM desk WHERE id=1').get()
    requireThat(row, 'This workspace has no saved state yet.')
    // Prompts and replies stay in their own columns and are never read here.
    const sessions = db.prepare('SELECT id,project,data FROM spawns ORDER BY id').all()
      .map(({ id, project, data }) => ({ ...JSON.parse(data), id, project }))
    return { state: JSON.parse(row.data), sessions }
  } finally { db.close() }
}

function sessionView(s) {
  const calls = s.policy?.budget?.calls
  return { id: s.id, role: s.role, phase: s.phase, round: s.round ?? null, status: s.status, tool: s.tool,
    model: s.actualModel || s.model, effort: s.effort, tools: toolsMode(s.tool, s.policy, s.phase), isolation: s.isolation ?? null, seconds: s.seconds == null ? null : round(s.seconds),
    turns: s.turns ?? null, toolCalls: s.operations ?? null, toolLimit: calls ?? null,
    denied: (s.tools || []).filter(call => ['declined', 'deny', 'rejected', 'expired'].includes(call.decision)).length,
    tokens: s.tokens ?? null, costUsd: s.cost ?? null, contextPercent: s.context?.percent ?? null,
    contextClipped: s.context?.compacted ?? null, waitingForPermission: !!s.pending, outcome: s.outcome ?? null,
    error: s.error ? firstLine(s.error, 240) : null }
}

const checkView = c => c && { status: c.status, cause: c.cause ?? null, head: c.head, command: Array.isArray(c.command) ? safeCommand(c.command) : null, environment: c.environment ?? null,
  seconds: c.seconds ?? null, at: c.time, outputTruncated: !!c.outputTruncated,
  output: c.status === 'passed' ? null : safeOutput(c.output, { lines: 30, width: 240, length: 4000 }) }

// Signals point at evidence worth reading. They do not decide whether a patch is good.
function runSignals(item, run, sessions) {
  const signals = []
  const add = (code, detail, session) => signals.push({ code, detail, ...(session ? { session } : {}) })
  const check = run?.checks?.at(-1)
  if (check?.status === 'error') add({ timeout: 'check-timeout', stopped: 'check-stopped' }[check.cause] || 'check-environment',
    'The latest check produced no result. This says nothing about the patch.')
  if (check?.status === 'failed') add('check-failed', 'The check command ran and reported a failure.')
  if (check?.status === 'missing') add('check-missing', 'No check is configured.')
  for (const s of sessions) {
    const view = sessionView(s)
    if (s.status === 'failed') add('session-failed', view.error || 'The session ended without a usable answer.', s.id)
    if (s.status === 'interrupted') add('session-interrupted', 'HATT stopped while this session was running.', s.id)
    if (view.toolLimit && view.toolCalls >= view.toolLimit) add('tool-limit', 'The session used all ' + view.toolLimit + ' tool calls.', s.id)
    if (s.status === 'completed' && view.tokens == null && !s.demo && !s.legacy) add('usage-unknown', 'The provider reported no token usage.', s.id)
    if (view.denied) add('permission-denied', view.denied + ' tool requests were refused or expired.', s.id)
    if (view.contextClipped) add('context-clipped', 'Optional context was shortened or left out.', s.id)
  }
  const last = run?.rounds?.at(-1)
  if (last?.conflict) add('reviewers-disagree', 'The two reviewers returned different verdicts.')
  if (run?.limit && run.round >= run.limit && item.status === 'blocked') add('repair-limit', 'All ' + run.limit + ' repair rounds were used.')
  return signals
}

export function inspectRequest(home, { project, request }) {
  const { state, sessions } = load(home)
  const matches = state.projects.filter(p => !project || p.id === project || p.name === project)
    .flatMap(p => p.items.filter(i => i.id === request).map(item => ({ p, item })))
  requireThat(matches.length, 'No request #' + request + (project ? ' in that project.' : ' in this workspace.'))
  requireThat(matches.length === 1, 'Several projects have request #' + request + '. Add --project with a name or ID.')
  const [{ p, item }] = matches
  const run = item.run
  const own = sessions.filter(s => s.project === p.id && s.itemId === item.id)
  // Earlier runs keep their sessions in the list. Signals describe the current one.
  const started = run?.stages?.[0]?.at
  const current = started ? own.filter(s => s.started >= started) : own
  return { schema: 1, project: { id: p.id, name: p.name, demo: !!p.demo, queue: p.mode },
    request: { id: item.id, title: item.title, kind: item.kind, status: item.status, stage: item.stage || null,
      updated: item.updated, stopped: item.error ? safeOutput(item.error, { lines: 6, width: 240, length: 1200 }) : null },
    slices: item.slices.map(s => ({ title: s.title, shipped: s.shipped ? { head: s.shipped.head, at: s.shipped.time, check: s.shipped.check } : null })),
    run: run && { id: run.id, base: run.base, head: run.head, round: run.round, repairLimit: run.limit ?? null,
      stages: (run.stages || []).map(s => ({ stage: s.label, round: s.round ?? null, at: s.at, seconds: between(s.at, s.ended),
        ...(s.interrupted ? { interrupted: true } : {}) })),
      checks: (run.checks || []).map(checkView),
      rounds: (run.rounds || []).map(r => ({ number: r.number, head: r.head, action: r.action, disagreement: !!r.conflict,
        experiment: r.experiment ? checkView(r.experiment) : null,
        blockers: (r.blockers || []).map(b => ({ kind: b.kind, by: b.by, action: b.action, reason: b.reason })) })),
      verdicts: (run.reviews || []).map(r => ({ role: r.role, verdict: r.verdict, findings: r.findings.length, head: r.head, session: r.spawnId })) },
    sessions: own.map(sessionView), signals: runSignals(item, run, current) }
}

export async function inspectHealth(home, { days = 7, probe } = {}) {
  const { state, sessions } = load(home)
  const since = Date.now() - days * day
  const { entries, unreadable } = readEntries(home, since)
  const running = appRunning(home)
  const launch = entries.findLast(e => e.event === 'app.open')
  const recent = sessions.filter(s => Date.parse(s.started) >= since && !s.demo && !s.legacy)
  const crashes = entries.filter(e => e.event === 'worker.crash' || (e.event === 'worker.exit' && !e.expected) || e.event === 'shell.panic')
  const bugs = entries.filter(e => e.level === 'error' && !crashes.includes(e))
  const checks = entries.filter(e => e.event === 'check.finish')
  const projects = state.projects.map(p => ({ id: p.id, name: p.name, demo: !!p.demo, queue: p.mode,
    requests: tally(p.items.map(i => i.status)),
    attention: p.items.filter(i => i.status === 'blocked').map(i => ({ request: i.id, title: i.title,
      reason: firstLine(i.error, 200), check: i.run?.checks?.at(-1)?.status ?? null, updated: i.updated })) }))
  const isolation = probe ? await probe().then(() => ({ status: 'passed' }), error => ({ status: 'failed', error: firstLine(error.message, 300) }))
    : { status: 'not-tested' }
  const signals = []
  const add = (code, detail) => signals.push({ code, detail })
  if (isolation.status === 'failed') add('isolation-failed', 'Agents and checks cannot run until the sandbox works.')
  if (crashes.length) add('worker-crash', crashes.length + ' unexpected worker or window exits.')
  if (bugs.length) add('internal-error', bugs.length + ' unexpected internal errors. Read recentErrors for the stack.')
  const noResult = checks.filter(e => e.status === 'error').length
  if (noResult) add('check-environment', noResult + ' of ' + checks.length + ' checks produced no result.')
  const failed = recent.filter(s => ['failed', 'interrupted'].includes(s.status))
  if (failed.length) add('session-failures', failed.length + ' of ' + recent.length + ' agent sessions failed or were interrupted.')
  const blocked = projects.filter(p => !p.demo).reduce((n, p) => n + p.attention.length, 0)
  if (blocked) add('requests-blocked', blocked + ' requests are waiting for a decision.')
  if (!entries.length) add('no-log', 'No app log entries in this period. Nothing can be concluded about crashes or errors.')
  return { schema: 1, generated: new Date().toISOString(), periodDays: days,
    app: { running, lastStart: launch ? { at: launch.time, mode: launch.mode, packaged: launch.packaged, commit: launch.commit,
      dirty: launch.dirty, node: launch.node, platform: launch.platform, sandbox: launch.sandbox ?? null } : null,
      inspector: buildInfo() },
    isolation: { sandbox: localSandbox?.id ?? null, ...isolation },
    sessions: { total: recent.length, byStatus: tally(recent.map(s => s.status)) },
    checks: { total: checks.length, byStatus: tally(checks.map(e => e.cause ? e.status + ':' + e.cause : e.status)) },
    projects, recentErrors: [...crashes, ...bugs, ...entries.filter(e => e.level === 'warn')]
      .sort((a, b) => a.time.localeCompare(b.time)).slice(-20),
    log: { entries: entries.length, unreadableLines: unreadable }, signals }
}

const usage = `Inspect a HATT workspace without changing it. Prints JSON.

  npm run --silent inspect                        Health of the app and its projects
  npm run --silent inspect -- --probe             Also test the sandbox
  npm run --silent inspect -- --request 12        One request, its run, checks and sessions
  npm run --silent inspect -- --log               Recent app log entries

  --project NAME_OR_ID   Choose a project when request numbers overlap
  --days N               Period for health and log entries (1 to 365, default 7)
  --home DIR             Workspace folder (default HATT_HOME or ~/.hatt-desk)`

export async function main(argv) {
  const { values } = parseArgs({ args: argv, options: { request: { type: 'string' }, project: { type: 'string' }, days: { type: 'string' },
    home: { type: 'string' }, probe: { type: 'boolean' }, log: { type: 'boolean' }, help: { type: 'boolean' } } })
  if (values.help) return usage
  const home = path.resolve(values.home || process.env.HATT_HOME || path.join(homedir(), '.hatt-desk'))
  const days = Number(values.days ?? 7)
  requireThat(Number.isInteger(days) && days >= 1 && days <= 365, 'Choose 1 to 365 days.')
  let value
  if (values.request !== undefined) {
    const request = Number(values.request.replace(/^#/, ''))
    requireThat(Number.isSafeInteger(request) && request > 0, 'Choose a request number.')
    value = inspectRequest(home, { project: values.project, request })
  } else if (values.log) {
    requireThat(existsSync(home), 'No HATT workspace at ' + home + '. Set HATT_HOME or pass --home.')
    value = { schema: 1, ...readEntries(home, Date.now() - days * day) }
  } else value = await inspectHealth(home, { days, probe: values.probe ? probeIsolation : undefined })
  return JSON.stringify(value, null, 2)
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try { console.log(await main(process.argv.slice(2))) }
  catch (error) {
    console.error(error.message)
    process.exitCode = 1
  }
}
