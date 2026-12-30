import {renderCriteria} from './criteria.js'

const labels = { passed: 'Passed', failed: 'Failed', untested: 'Untested' }
const colors = { passed: 'green', failed: 'red', untested: 'gray' }
const rowId = test => test.rowId ?? test.id

export function createPlaytests({ esc, short, when, nav, btn, field, area, select, modal, api, notice }) {
  const sha = value => `<code title="${esc(value)}">${esc(short(value))}</code>`
  const result = test => `<div class="meta"><span class="tag ${colors[test.status] ?? 'gray'}">${esc(labels[test.status] ?? test.status)}</span>
    ${test.build ? `<span>Tested build <code>${esc(test.build)}</code></span>` : ''}
    ${test.updated && test.status !== 'untested' ? when(test.updated) : ''}
    ${test.follow ? nav('item/'+encodeURIComponent(test.follow), 'Follow-up #'+test.follow, 'next', 'subtle') : ''}</div>`
  const observations = test => `${test.steps ? `<small>Steps</small><p class="prose">${esc(test.steps)}</p>` : ''}
    ${test.observed ? `<small>Observed result</small><p class="prose">${esc(test.observed)}</p>` : ''}`

  function render(item) {
    const slices = item.slices.filter(slice => slice.shipped?.head)
    if (!slices.length) return ''
    const records = item.playtests ?? []
    return `<section aria-label="Playtest checklist"><h2>Playtest checklist</h2>${slices.map(slice => {
      const { shipped } = slice
      const histories = new Map()
      for (const test of records) {
        if (test.head !== shipped.head || (test.sliceId ?? null) !== (slice.id ?? null)) continue
        const id = rowId(test)
        if (!histories.has(id)) histories.set(id, [])
        histories.get(id).push(test)
      }
      const rows = [...histories.values()].map(history => {
        const test = history.at(-1)
        const earlier = history.slice(0, -1).filter(row => row.status !== 'untested').reverse()
        const target = `data-id="${esc(test.id)}"`
        return `<article aria-label="Playtest result">${result(test)}<p class="prose">${esc(test.criterion || 'Acceptance criteria unavailable.')}</p>
          ${observations(test)}
          <div class="actions">${btn('recordPlaytest', test.status === 'untested' ? 'Record result' : 'Record another result', 'edit', 'small', target)}
            ${btn('splitPlaytest', 'Split criterion', 'branch', 'small', target)}</div>
          ${earlier.length ? `<details><summary>Earlier results (${earlier.length})</summary>${earlier.map(row =>
            `<article>${result(row)}${row.criterion !== test.criterion ? `<p class="prose">${esc(row.criterion)}</p>` : ''}${observations(row)}</article>`).join('')}</details>` : ''}</article>`
      }).join('')
      return `<section class="slice"><h3>${esc(shipped.evidence?.intent?.title ?? slice.title)}</h3>
        <div class="meta">Merged commit ${sha(shipped.head)}</div>
        ${renderCriteria(item.criteriaView?.shipped.find(s=>s.target.sliceId===slice.id),{esc,short,btn})}
        ${rows || '<p>No playtests saved for this slice yet.</p>'}</section>`
    }).join('')}</section>`
  }

  function action(el, item, { demo = false } = {}) {
    const test = item?.playtests?.find(test => test.id === el.dataset.id)
    if (!test) throw Error('This playtest changed. Refresh and try again.')
    const mode = el.dataset.do === 'splitPlaytest' ? 'split' : 'record'
    const target = `<input type="hidden" name="mode" value="${mode}">
      <input type="hidden" name="testId" value="${esc(test.id)}">
      <input type="hidden" name="head" value="${esc(test.head)}">`
    if (mode === 'split') return modal('Split criterion', target +
      `<p>Merged commit ${sha(test.head)}</p>` + area('First criterion', 'criterion', test.criterion, 3) +
      area('Second criterion', 'additionalCriterion', '', 3), 'Split criterion', 'playtestRow')
    return modal('Record playtest result', target + `<p>Merged commit ${sha(test.head)}</p>` +
      `<p class="prose">${esc(test.criterion || 'Acceptance criteria unavailable.')}</p>` +
      field('Tested build or commit', 'build', test.build || test.head, '', false) +
      select('Result', 'status', { '': 'Choose a result', ...labels }, '') +
      area('Steps', 'steps', test.steps, 3, false) + area('Observed result', 'observed', '', 3, false) +
      (demo ? '' : '<p>A failure opens an inbox follow-up for this criterion and build.</p>'), 'Save result', 'playtestRow')
  }

  async function save(form, item) {
    const values = Object.fromEntries(new FormData(form))
    const { changed, test } = await api('playtestRow', { id: item.id, ...values })
    if (changed) notice(values.mode === 'split' ? 'Criterion split' : test.follow ? 'Result saved with follow-up' : 'Playtest result saved')
  }

  return { render, action, save }
}
