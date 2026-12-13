import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, mkdirSync, rmdirSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { git, revision } from '../process.js'
import { captureShipment, shipmentCoverage } from '../shipment.js'
import { renderShipmentEvidence } from '../../web/shipment.js'

const time = '2026-12-13T10:00:00.000Z'

async function repository(t) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'hatt-shipment-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  await git(dir, ['init', '-q'])
  const commit = async title => {
    await git(dir, ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid',
      'commit', '-q', '--allow-empty', '-m', title])
    return revision(dir)
  }
  const base = await commit('Initial')
  return { dir, base, commit }
}

function record(p, item, base, head, { status, output, workerId, previous, failureId }) {
  const slice = { id: randomUUID(), title: 'Slice '+workerId, criteria: 'Criterion '+workerId,
    shipped: { base, head, time, check: status } }
  const id = randomUUID(), checkId = randomUUID(), runId = randomUUID()
  const check = { id: checkId, head, time, status, environment: 'docker', command: ['node', 'test-'+workerId],
    output, outputTruncated: workerId === 10 }
  const round = { id, number: previous ? 1 : 0, head, checkId, workerId, action: 'approved', followupIds: [] }
  const reviews = ['planner', 'reviewer'].map((role, i) => ({ role, verdict: 'approve', head, roundId: id,
    spawnId: workerId + 1 + i, summary: 'Approved fixture' }))
  const earlier = previous && { id: randomUUID(), number: 0, head: previous, workerId: workerId-1,
    action: 'repair', conflict: true, blockers: [{ kind: 'product', claim: 'Different result' }], followupIds: [70] }
  const reviewRounds = [{ id, attempts: { reviewer: failureId ? [
    { id: randomUUID(), spawnId: failureId, status: 'failed' }
  ] : [] } }]
  item.slices.push(slice)
  item.run = { id: runId, branch: 'fixture', checks: previous ? [
    { head: previous, status: 'failed', output: 'Earlier check failed' }, check
  ] : [check], rounds: previous ? [earlier, round] : [round], reviews, reviewRounds }
  captureShipment(p, item, slice)
  return slice
}

const rendering = {
  esc: s => String(s ?? '').replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;'),
  short: s => s?.slice(0, 8), when: s => s,
  nav: (dest, title) => `<a href="#${dest}">${title}</a>`
}

test('each shipped slice retains its own evidence after newer runs replace it', async t => {
  const { dir, base, commit } = await repository(t)
  const initial = await commit('First slice, initial implementation')
  const fix = await commit('First slice, first review')
  const first = await commit('First slice, review repair')
  const second = await commit('Second slice')
  const p = { id: 'fixture', path: dir, items: [] }
  const item = { id: 1, title: 'Old request', details: 'Original request details', slices: [], planRevision: 'approved-v1',
    events: [{ spawnId: 10, agent: 'Mehmet', text: 'Raw session reply' }, { spawnId: 13, agent: 'Deniz' }] }
  p.items.push(item)
  const checkout = path.join(dir, 'discarded-checkout')
  mkdirSync(checkout)
  const slice1 = record(p, item, base, first, { status: 'passed', output: '<first output>', workerId: 10,
    previous: fix, failureId: 13 })
  item.run.dir = checkout
  item.run.checks.at(-1).output = 'Changed mutable output'
  item.run.checks.at(-1).command[1] = 'Changed mutable command'
  const runId = item.run.id
  item.planRevision = 'approved-v2'
  item.title = 'Updated request'
  const slice2 = record(p, item, first, second, { status: 'missing', output: 'No local check', workerId: 20 })
  rmdirSync(checkout)

  item.playtests = [{ id: 'seed', sliceId: slice1.id, head: first, status: 'untested', criterion: 'Initial criterion' },
  { id: 'failed', rowId: 'seed', replaces: 'seed', sliceId: slice1.id, head: first, status: 'failed', build: 'Fixture build 1',
    criterion: 'Criterion 10', steps: 'Switch tabs', observed: 'Wrong item', follow: 71 },
  { id: 'passed', rowId: 'seed', replaces: 'failed', sliceId: slice1.id, head: first, status: 'passed', build: 'Fixture build 2' },
  { id: 'pending', sliceId: slice1.id, head: first, status: 'untested', criterion: 'Current criterion' },
  { sliceId: slice2.id, head: first, status: 'passed' }]
  item.tryout = { source: 'checklist', status: 'changes' }
  item.legacyTryout = { status: 'accepted', note: 'Legacy request feedback' }
  p.items.push({ id: 70, title: 'Earlier review follow-up', slices: [], status: 'shipped' },
    { id: 71, title: 'Playtest follow-up', slices: [], status: 'inbox', origin: { item: item.id, head: first } },
    { id: 72, title: 'Review note follow-up', slices: [], status: 'inbox', origin: { item: item.id, head: fix } },
    { id: 73, title: 'Early diff follow-up', slices: [], status: 'plan', origin: { item: item.id, head: initial } },
    { id: 74, title: 'Unrelated follow-up', slices: [], status: 'plan', origin: { item: item.id, head: base } })

  const short = await shipmentCoverage(p, { base: first, head: second })
  assert.equal(short.status, 'matched')
  assert.deepEqual(short.slices.map(s => s.evidence.sliceId), [slice2.id])
  assert.equal(short.slices[0].evidence.decision.acceptedMissingCheck, true)
  assert.deepEqual(short.slices[0].playtests, [])

  const whole = await shipmentCoverage(p, { base, head: second })
  assert.equal(whole.status, 'matched')
  const [a, b] = whole.slices
  assert.deepEqual([a.commits, b.commits], [[initial, fix, first], [second]])
  assert.equal(a.partial, false)
  assert.equal(a.evidence.runId, runId)
  assert.equal(a.evidence.intent.request, 'Old request')
  assert.equal(a.evidence.planRevisionId, 'approved-v1')
  assert.equal(a.evidence.checks[0].output, 'Earlier check failed')
  assert.equal(a.evidence.checks[1].output, '<first output>')
  assert.equal(a.evidence.checks[1].outputTruncated, true)
  assert.deepEqual(a.evidence.checks[1].command, ['node', 'test-10'])
  assert.equal(a.evidence.rounds[1].attempts[0].spawnId, 13)
  assert.equal(a.evidence.rounds[1].reviews[1].spawnId, 12)
  assert.deepEqual(a.followups.map(f => [f.id, f.status]), [[70, 'shipped'], [71, 'inbox'], [72, 'inbox'], [73, 'plan']])
  assert.deepEqual(a.playtests.map(test => test.id), ['failed', 'passed', 'pending'])
  assert.equal(a.playtests[0].observed, 'Wrong item')
  assert.equal(b.evidence.checks[0].output, 'No local check')
  const html = renderShipmentEvidence(whole, rendering)
  for (const content of ['Fixture build 1', 'Playtest failed', 'Reviewer approved', 'Only part of the command output',
    '&lt;first output&gt;', 'Owner accepted the missing check', 'roles/log/13', 'Original request details',
    'Legacy request feedback', 'Tested build unavailable', 'Review note follow-up']) {
    assert.ok(html.includes(content), content)
  }
  assert.doesNotMatch(html, /Raw session reply|Changed mutable output/)
  assert.match(html, /Playtest passed[\s\S]*Previous result[\s\S]*Playtest failed/)
  assert.doesNotMatch(html, /Initial criterion/)

  const middle = await shipmentCoverage(p, { base: initial, head: fix })
  assert.equal(middle.status, 'matched')
  assert.equal(middle.slices[0].partial, true)
  assert.deepEqual(middle.slices[0].commits, [fix])
  assert.equal(middle.slices[0].head, first)
  assert.match(renderShipmentEvidence(middle, rendering), /evidence below is for the full shipped slice/)
})

test('range coverage exposes uncovered commits and rejects overlapping shipment claims', async t => {
  const { dir, base, commit } = await repository(t)
  const inside = await commit('Part of older slice')
  const first = await commit('End of older slice')
  const outside = await commit('Manual commit')
  const last = await commit('Newer slice')
  const old = { id: 1, title: 'Old', slices: [{ title: 'Old slice', criteria: 'Original legacy criterion',
    shipped: { base, head: first, time, check: 'passed' } }],
    run: { checks: [{ head: first, output: 'Current run is unrelated' }] } }
  const newer = { id: 2, title: 'New', slices: [{ title: 'New slice',
    shipped: { base: outside, head: last, time, check: 'passed' } }] }
  const p = { id: 'fixture', path: dir, items: [newer, old] }

  const whole = await shipmentCoverage(p, { base, head: last })
  assert.equal(whole.status, 'partial')
  assert.deepEqual(whole.slices.map(s => s.head), [first, last])
  assert.deepEqual(whole.gaps, [{ reason: 'uncovered', commits: [outside] }])
  assert.equal(whole.slices[0].check, 'passed')
  assert.equal(whole.slices[0].evidence, undefined)
  assert.doesNotMatch(JSON.stringify(whole), /Current run is unrelated/)
  const html = renderShipmentEvidence(whole, rendering)
  assert.match(html, /Original legacy criterion/)
  assert.match(html, /Check output and reviewer verdicts are unavailable/)

  const suffix = await shipmentCoverage(p, { base: inside, head: first })
  assert.equal(suffix.slices[0].partial, true)
  assert.deepEqual(suffix.slices[0].commits, [first])
  assert.deepEqual(suffix.gaps, [])

  const prefix = await shipmentCoverage(p, { base, head: inside })
  assert.equal(prefix.slices[0].partial, true)
  assert.deepEqual(prefix.slices[0].commits, [inside])
  assert.deepEqual(prefix.gaps, [])

  p.items.push({ ...old, id: 3 })
  const ambiguous = await shipmentCoverage(p, { base, head: inside })
  assert.deepEqual(ambiguous.slices, [])
  assert.deepEqual(ambiguous.gaps, [{ reason: 'ambiguous', commits: [inside] }])
})

test('missing Git objects leave an explicit gap with only exact saved references', async t => {
  const source = await repository(t)
  const replacement = await repository(t)
  const head = await source.commit('Missing in replacement')
  const item = { id: 1, title: 'Old', slices: [], events: [] }
  const p = { id: 'fixture', path: replacement.dir, items: [item] }
  record(p, item, source.base, head, { status: 'passed', output: 'Saved before removal', workerId: 10 })

  const unavailable = await shipmentCoverage(p, { base: source.base, head })
  assert.equal(unavailable.status, 'unavailable')
  assert.deepEqual(unavailable.gaps, [{ reason: 'unavailable', commits: [] }])
  assert.equal(unavailable.slices[0].evidence.checks[0].output, 'Saved before removal')
  assert.deepEqual(unavailable.slices[0].commits, [])

  const otherProject = await shipmentCoverage({ ...p, id: 'other' }, { base: source.base, head })
  assert.deepEqual(otherProject.slices, [])
})
