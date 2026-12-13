import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { defaults } from '../agents.js'
import { Desk } from '../desk.js'
import { mutatePlaytest, seedPlaytests } from '../playtests.js'
import { createPlaytests } from '../../web/playtests.js'

const firstHead = '1'.repeat(40)
const secondHead = '2'.repeat(40)
const time = '2026-12-13T10:00:00.000Z'

function request() {
  const evidence = { intent: { title: 'Search view', criteria: 'Switch projects with an active search' },
    checks: [{ head: firstHead, status: 'passed' }], rounds: [{ action: 'approved' }] }
  return { id: 1, title: 'Search display', status: 'cancelled', events: [], slices: [
    { id: 'search-slice', title: 'Search updates', criteria: 'Current copy',
      shipped: { head: firstHead, time, check: 'passed', evidence } },
    { title: 'Date view', criteria: 'Update the date when crossing midnight' }
  ] }
}

function action(row, values = {}) {
  return { mode: 'record', testId: row.id, head: row.head, status: 'failed',
    build: 'Daybook 1.0.1', steps: 'Search, then switch projects.', observed: 'The count was stale.', ...values }
}

test('a merged slice seeds one checklist row from its approved criteria', () => {
  const item = request()
  const [first, second] = item.slices
  seedPlaytests(item)
  const [initial] = item.playtests
  assert.equal(initial.criterion, first.shipped.evidence.intent.criteria)
  assert.equal(initial.status, 'untested')
  assert.equal(initial.build, '')
  assert.equal(initial.sliceId, first.id)
  assert.equal(initial.head, firstHead)
  assert.equal(item.tryout, undefined)
  second.shipped = { head: secondHead }
  seedPlaytests(item, { queue: true })
  const legacy = item.playtests[1]
  assert.equal(legacy.sliceId, null)
  assert.equal(legacy.head, secondHead)
  assert.equal(legacy.criterion, second.criteria)
  assert.equal(item.tryout.status, 'pending')
  assert.equal(item.tryout.source, 'checklist')
  const expected = structuredClone(item)
  seedPlaytests(item)
  assert.deepEqual(item, expected)
})

test('a split starts two untested rows and preserves the result for the original criterion', () => {
  const item = request()
  const p = { demo: true }
  seedPlaytests(item)
  const [initial] = item.playtests
  const capture = () => assert.fail('Daybook keeps its included requests')
  const { test: failed } = mutatePlaytest(p, item, action(initial), capture)
  const split = action(failed, { mode: 'split', criterion: 'Compare the visible count', additionalCriterion: 'Compare the rows' })
  const { test: first } = mutatePlaytest(p, item, split, capture)
  const second = item.playtests.at(-1)
  assert.deepEqual(item.playtests.map(row => row.status), ['untested', 'failed', 'untested', 'untested'])
  assert.equal(first.rowId, failed.rowId)
  assert.equal(second.rowId, second.id)
  assert.equal(item.tryout.status, 'pending')
  assert.equal(mutatePlaytest(p, item, split, capture).changed, false)
  assert.throws(() => mutatePlaytest(p, item, { ...split, additionalCriterion: 'Other' }, capture), /changed/)
  assert.equal(item.playtests.length, 4)
  const playtests = createPlaytests({ esc: String, short: v => v.slice(0, 8), when: String,
    nav: () => '', btn: (_action, label) => label })
  const html = playtests.render(item)
  for (const text of ['Earlier results (1)', failed.build, failed.observed, first.criterion, second.criterion]) {
    assert.ok(html.includes(text), text)
  }
})

test('playtest preserves the tested build, follow-up, and check evidence across a Desk restart', async t => {
  const home = mkdtempSync(path.join(os.tmpdir(), 'hatt-playtest-'))
  let desk = new Desk(home, () => assert.fail('Playtesting must stay offline'))
  t.after(() => {
    desk.db.close()
    rmSync(home, { recursive: true, force: true })
  })
  const item = request()
  const evidence = structuredClone(item.slices[0].shipped.evidence)
  const legacy = { status: 'accepted', note: 'Earlier feedback', updated: time }
  item.tryout = legacy
  const p = { id: 'fixture', path: home, config: defaults(), mode: 'paused', items: [item], readings: [], next: 2 }
  desk.state.projects.push(p)
  desk.save()
  const restart = () => {
    desk.db.close()
    desk = new Desk(home, () => assert.fail('Playtesting must stay offline'))
    return desk.get(p.id)
  }
  const firstProject = restart()
  const initial = firstProject.items[0].playtests[0]
  const record = input => desk.handle({ action: 'playtestRow', project: p.id, id: item.id, ...input })
  await assert.rejects(record(action(initial, { head: secondHead })), /changed/)
  await assert.rejects(record(action(initial, { observed: '' })), /observed result/)
  const { test: failed } = await record(action(initial))
  const saved = restart()
  const [parent, inbox] = saved.items
  assert.equal(inbox.status, 'inbox')
  assert.equal(inbox.id, failed.follow)
  assert.deepEqual(inbox.origin, { item: item.id, head: firstHead, build: failed.build,
    playtest: failed.id, sliceId: failed.sliceId })
  assert.ok(inbox.details.includes(failed.build))
  assert.ok(inbox.details.includes(failed.observed))
  assert.equal(parent.tryout.status, 'changes')
  assert.deepEqual(parent.legacyTryout, legacy)
  assert.deepEqual(parent.slices[0].shipped.evidence, evidence)
  assert.equal((await record(action(initial))).changed, false)
  const { test: repeated } = await record(action(failed, { observed: 'The stale count persisted on a second attempt.' }))
  assert.equal(repeated.follow, failed.follow)
  assert.equal(saved.items.length, 2)
  const { test: passed } = await record(action(repeated, { status: 'passed', build: 'Daybook 1.0.2', observed: 'The count updated.' }))
  assert.equal(parent.tryout.status, 'accepted')
  assert.deepEqual(parent.playtests.slice(1), [failed, repeated, passed])
  const repeatPass=action(passed,{status:'passed',build:passed.build,observed:passed.observed})
  const again=await record(repeatPass)
  assert.notEqual(again.test.id,passed.id)
  assert.equal((await record(repeatPass)).changed,false)
  assert.equal(parent.playtests.length,5)
  assert.deepEqual(parent.slices[0].shipped.evidence, evidence)
})
