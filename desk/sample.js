import { mkdirSync, writeFileSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { commit, git, revision } from './process.js'

export const examples = [
  ['Bug', 'Use UTC for daily entries', 'A late entry can land on different days depending on the laptop’s time zone.',
    'Use the UTC calendar day for each timestamp. Test a timestamp crossing midnight with a positive offset.'],
  ['Feature', 'Sort the Markdown export by date', 'I want to read a week of notes in chronological order.',
    'Export a Markdown list in ascending date order. Keep the input array unchanged and cover reversed input.'],
  ['Idea', 'Show the entry count', 'When looking back through a week, I want a quick summary of the number of entries.',
    'Return a singular or plural count label. Cover zero and one.']
]

export async function setupSample(dir) {
  mkdirSync(dir, { recursive: true })
  await git(dir, ['init', '-q', '-b', 'main'])
  try { return await revision(dir) } catch { /* first visit */ }
  writeFileSync(path.join(dir, 'daybook.mjs'), 'export const day = date => [date.getFullYear(), date.getMonth()+1, date.getDate()].join("-")\n')
  await commit(dir, 'Start the Daybook journal', true)
  writeFileSync(path.join(dir, 'daybook.mjs'), `const pad = n => String(n).padStart(2, '0')
export const day = date => [date.getFullYear(), pad(date.getMonth()+1), pad(date.getDate())].join('-')
`)
  writeFileSync(path.join(dir, 'daybook.test.mjs'), `import { test } from 'node:test'
import assert from 'node:assert/strict'
import { day } from './daybook.mjs'
test('pads month and day', () => assert.equal(day(new Date('2026-03-04T12:00:00Z')), '2026-03-04'))
`)
  return commit(dir, 'Pad month and day in journal dates (#12)', true)
}

export function samplePlan(index) {
  const [,title, description, criteria] = examples[index]
  return { design: description + '\n\n' + criteria + '\n\nKeep the public API small. Use the built-in Node test runner.',
    slices: [{ title, criteria }] }
}

// The sandbox uses fixed examples. It never passes a request to a model.
export async function sampleAgent({ item, role, phase, dir, round, signal, config }) {
  await new Promise(resolve => setTimeout(resolve, 350))
  signal.throwIfAborted()
  const index = item.example
  const answer = data => ({ text: JSON.stringify(data), usage: {}, cost: 0 })
  if (phase==='task') return {text:'Scripted Daybook exercise. Read daybook.mjs, then daybook.test.mjs. Check the UTC boundary before assuming the date is local. No model received your prompt.',cost:0}
  if (phase==='route') {
    const selection={reason:'Scripted selection for Daybook. Use the first approved connection and matching specialty.'}
    for(const role of ['worker','reviewer']) {
      const pool=config[role].choices
      if(pool)selection[role]={typeId:pool.types[0].id,connectionId:pool.connections[0].id}
    }
    return answer(selection)
  }
  if (phase === 'plan') return answer({ ...samplePlan(index), reply: 'This example has a preset plan and a regression test. Approve it to try the local run.' })
  if (phase === 'reconcile') return answer({ decision: 'fix', reason: 'A local date can differ from UTC near midnight.',
    instructions: 'Use ISO date formatting and add a midnight regression test.' })
  if (phase === 'review') {
    if (!index && !round && role === 'reviewer') return answer({ verdict: 'changes',
      summary: 'The first pass only adds documentation.',
      findings: ['daybook.mjs:2 still uses the local date. Use UTC and test an offset crossing midnight.'] })
    return answer({ verdict: 'approve', summary: 'The change meets the sample criteria.', findings: [] })
  }
  if (phase === 'read') return answer({ groups: [{ id: 'journal', title: 'Journal date formatting',
    before: 'Dates could contain single digits.', after: 'Month and day use two digits.',
    changed_paths: ['daybook.mjs','daybook.test.mjs'],
    anchors: [{ kind: 'code', side: 'head', path: 'daybook.mjs', start_line: 1, end_line: 2 },
      { kind: 'test', side: 'head', path: 'daybook.test.mjs', start_line: 4, end_line: 4 }] }] })
  const src = path.join(dir, 'daybook.mjs'), tests = path.join(dir, 'daybook.test.mjs')
  const append = (file, text) => writeFileSync(file, readFileSync(file, 'utf8') + text)
  if (index === 0 && round === 0) {
    append(src, '// Journal dates must agree across time zones.\n')
    return { text: 'Documented the expected date convention.', cost: 0 }
  }
  if (index === 0) {
    writeFileSync(src, "export const day = date => date.toISOString().slice(0, 10)\n")
    append(tests, "test('UTC midnight', () => assert.equal(day(new Date('2026-03-04T01:00:00+03:00')), '2026-03-03'))\n")
  } else if (index === 1) {
    append(src, `export const markdown = entries => [...entries].sort().map(s => '- ' + s).join('\\n')\n`)
    append(tests, `import { markdown } from './daybook.mjs'
test('sorts dates without mutation', () => {
  const entries = ['2026-05-02 B', '2026-05-01 A']
  assert.equal(markdown(entries), '- 2026-05-01 A\\n- 2026-05-02 B')
  assert.equal(entries[0], '2026-05-02 B')
})
`)
  } else {
    append(src, "export const count = n => n + (n === 1 ? ' entry' : ' entries')\n")
    append(tests, `import { count } from './daybook.mjs'
test('labels entries', () => {
  assert.equal(count(0), '0 entries')
  assert.equal(count(1), '1 entry')
})
`)
  }
  return { text: examples[index][3], cost: 0 }
}
