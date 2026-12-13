import { randomUUID } from 'node:crypto'
import { requireThat, string } from './process.js'

const statuses = ['passed', 'failed', 'untested']
const rowId = test => test.rowId ?? test.id
const forSlice = (test, slice) => test.head === slice.shipped?.head &&
  (test.sliceId ?? null) === (slice.id ?? null)

function newRow(sliceId, head, criterion, updated) {
  const id = randomUUID()
  return { id, rowId: id, sliceId, head, criterion, status: 'untested', build: '', steps: '', observed: '', updated }
}

function summarize(item, updated) {
  const records = item.playtests.filter(test => item.slices.some(slice => forSlice(test, slice)))
  const latest = [...new Map(records.map(test => [rowId(test), test])).values()]
  const status = latest.some(test => test.status === 'failed') ? 'changes' :
    latest.every(test => test.status === 'passed') ? 'accepted' : 'pending'
  const prior = item.tryout
  if (prior && prior.source !== 'checklist' && (prior.status !== 'pending' || prior.note || prior.follow)) {
    item.legacyTryout ??= prior
  }
  item.tryout = { status, source: 'checklist', updated }
}

export function seedPlaytests(item, { queue = false } = {}) {
  const shipped = item.slices.filter(slice => slice.shipped?.head)
  if (!shipped.length) return
  const tests = item.playtests ??= []
  const updated = new Date().toISOString()
  let added = false
  for (const slice of shipped) {
    if (tests.some(test => forSlice(test, slice))) continue
    const criterion = slice.shipped.evidence?.intent?.criteria ?? slice.criteria ?? ''
    tests.push(newRow(slice.id ?? null, slice.shipped.head, criterion, updated))
    added = true
  }
  if (queue || (added && item.tryout?.source === 'checklist')) summarize(item, updated)
}

function recordValues(input) {
  requireThat(statuses.includes(input.status), 'Choose a playtest result.')
  const steps = string(input.steps ?? '', 5000, true)
  if (input.status === 'untested') return { status: input.status, build: '', steps, observed: '' }
  const build = string(input.build ?? '', 240, true)
  const observed = string(input.observed ?? '', 5000, true)
  requireThat(build && steps && observed, 'Enter the tested build or commit, the steps, and the observed result.')
  return { status: input.status, build, steps, observed }
}

function sameValues(test, values) {
  return test && Object.entries(values).every(([key, value]) => test[key] === value)
}

function recordFailure(p, item, test, history, capture) {
  const priorFailure = history.find(earlier => earlier.status === 'failed' && earlier.follow &&
    earlier.criterion === test.criterion && earlier.build === test.build)
  if (priorFailure) return priorFailure.follow
  const details = `Playtest for request #${item.id}\nMerged commit ${test.head}\nTested build ${test.build}` +
    `\n\nAcceptance criterion\n${test.criterion}\n\nSteps\n${test.steps}\n\nObserved result\n${test.observed}`
  const follow = capture(p, { kind: 'Feature', title: ('Follow up · '+item.title).slice(0, 180), details })
  follow.origin = { item: item.id, head: test.head, build: test.build, playtest: test.id, sliceId: test.sliceId }
  return follow.id
}

export function mutatePlaytest(p, item, input, capture) {
  requireThat(input.mode === 'record' || input.mode === 'split', 'Choose a playtest action.')
  const tests = item.playtests ?? []
  const target = tests.find(test => test.id === input.testId)
  requireThat(target && input.head === target.head && item.slices.some(slice => forSlice(target, slice)),
    'This playtest changed. Refresh and try again.')
  const history = tests.filter(test => rowId(test) === rowId(target))
  const current = history.at(-1)
  const updated = new Date().toISOString()

  let test, sibling
  if (input.mode === 'split') {
    const criterion = string(input.criterion, 5000)
    const additionalCriterion = string(input.additionalCriterion, 5000)
    requireThat(criterion !== additionalCriterion, 'Enter two distinct acceptance criteria.')
    const replay = history.find(prior => prior.replaces === target.id && prior.criterion === criterion &&
      prior.splitSibling && tests.some(other => other.id === prior.splitSibling && other.criterion === additionalCriterion))
    if (replay) return { changed: false, test: replay }
    requireThat(current === target, 'This playtest changed. Refresh and try again.')
    test = newRow(current.sliceId ?? null, current.head, criterion, updated)
    sibling = newRow(test.sliceId, test.head, additionalCriterion, updated)
    test.splitSibling = sibling.id
  } else {
    const values = recordValues(input)
    const replay = history.find(prior => prior.replaces === target.id && !prior.splitSibling && sameValues(prior, values))
    if (replay) return { changed: false, test: replay }
    requireThat(current === target, 'This playtest changed. Refresh and try again.')
    test = { ...newRow(current.sliceId ?? null, current.head, current.criterion, updated), ...values }
    if (test.status === 'failed' && !p.demo) test.follow = recordFailure(p, item, test, history, capture)
  }
  test.rowId = rowId(current)
  test.replaces = current.id
  tests.push(test)
  if (sibling) tests.push(sibling)
  summarize(item, updated)
  return { changed: true, test }
}
