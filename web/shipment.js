import {renderTestResults} from './test-results.js'
import {renderCriteria} from './criteria.js'

const checkLabels = { passed: 'Check passed', failed: 'Check failed', missing: 'No local check configured', error: 'Check could not run' }
const roleLabels = { planner: 'Orchestrator', reviewer: 'Reviewer', worker: 'Implementer' }
const verdictLabels = { approve: 'approved', changes: 'requested changes' }
const attemptLabels = { failed: 'Failed', interrupted: 'Interrupted', cancelled: 'Cancelled' }
const roundLabels = { approved: 'Approved', repair: 'Repair requested', owner: 'Owner decision required',
  disputed: 'Disputed finding', repeat: 'Repeated finding' }
const playtestLabels = { passed: 'Playtest passed', failed: 'Playtest failed', untested: 'Untested' }
const feedbackLabels = { accepted: 'Worked as intended', changes: 'Needed a change', pending: 'Playtest pending' }
const followupLabels = { inbox: 'In triage', plan: 'Awaiting plan approval', queued: 'Queued', running: 'In progress',
  ready: 'Awaiting merge', shipped: 'Shipped', cancelled: 'Closed', blocked: 'Blocked', planning: 'Planning', merging: 'Merging' }

export function renderShipmentEvidence(coverage, { esc, short, nav, when }) {
  if (!coverage || coverage.status === 'empty') return ''
  const sha = value => `<code title="${esc(value)}">${esc(short(value))}</code>`
  const prose = text => text ? `<p class="prose">${esc(text)}</p>` : ''
  const checkLabel = status => checkLabels[status] || 'Check result unavailable'
  const stamp = time => time ? when(time) : ''
  const session = (evidence, id) => id ? nav('roles/log/'+encodeURIComponent(id),
    evidence.sessions?.find(s => s.id === id)?.name || `Session #${id}`, null, 'subtle') : ''

  function checkView(check, summary) {
    if (!check) return ''
    return `<details><summary>${summary} · ${checkLabel(check.status)} · ${sha(check.head)}</summary>
      <div class="meta">${check.command?.length ? `<code>${esc(JSON.stringify(check.command))}</code>` : ''}
        ${esc(check.environment)} ${stamp(check.time)}</div>
      ${renderTestResults(check,esc)}
      ${check.outputTruncated ? '<p>Only part of the command output was retained.</p>' : ''}
      ${check.output ? `<pre>${esc(check.output)}</pre>` : '<p>Check output unavailable.</p>'}
    </details>`
  }

  function roundView(round, evidence, mergeCheck) {
    const check = evidence.checks.find(c => round.checkId ? c.id === round.checkId : c.head === round.head)
    const reviews = round.reviews.map(v => `<div class="meta">
      <b>${roleLabels[v.role] || esc(v.role)} ${verdictLabels[v.verdict] || esc(v.verdict)}</b>
      ${session(evidence, v.spawnId)}</div>${prose(v.summary)}`).join('')
    const otherAttempts = round.attempts.filter(a => !round.reviews.some(v => v.spawnId && v.spawnId === a.spawnId))
    return `<details><summary>Round ${Number.isSafeInteger(round.number) ? round.number + 1 : ''} · ${sha(round.head)}
      ${roundLabels[round.action] ? ' · '+roundLabels[round.action] : ''}</summary>
      ${round.workerId ? `<div class="meta">Implementer ${session(evidence, round.workerId)}</div>` : ''}
      ${check === mergeCheck ? '' : checkView(check, 'Required check')}
      ${reviews || '<p>No reviewer verdicts retained for this round.</p>'}
      ${otherAttempts.map(a => `<div class="meta">${roleLabels[a.role] || esc(a.role)} review session · ${attemptLabels[a.status] || esc(a.status)} ${session(evidence, a.spawnId)}</div>`).join('')}
      ${round.conflict ? '<p>The reviewers disagreed in this round.</p>' : ''}
      ${round.blockers.length ? `<ul>${round.blockers.map(b => `<li>${esc(b.claim || b.reason)}</li>`).join('')}</ul>` : ''}
      ${checkView(round.experiment, 'Dispute check')}
      ${round.reconcileId ? `<div class="meta">Reconciliation ${session(evidence, round.reconcileId)}</div>` : ''}
      ${prose(round.reason)}
      ${round.ownerDecision ? '<b>Owner direction</b>'+prose(round.ownerDecision) : ''}
    </details>`
  }

  function playtestView(test) {
    return `<b>${playtestLabels[test.status] || esc(test.status)}</b>
      <div class="meta">${test.build ? `Build <code>${esc(test.build)}</code>` : ''} ${stamp(test.updated)}</div>
      ${prose(test.criterion)}${test.steps ? '<small>Steps</small>'+prose(test.steps) : ''}
      ${test.observed ? '<small>Observed result</small>'+prose(test.observed) : ''}`
  }

  function sliceView(slice) {
    const { evidence } = slice
    const check = evidence?.checks.findLast(c => c.head === slice.head)
    const finalRound = evidence?.rounds.findLast(r => r.head === slice.head)
    const rows = Map.groupBy(slice.playtests, test => test.rowId ?? test.id ?? test)
    const playtests = Array.from(rows.values(), tests => {
      const earlier = tests.slice(0, -1).reverse()
      return `<li>${playtestView(tests.at(-1))}${earlier.length ?
        `<details><summary>${earlier.length === 1 ? 'Previous result' : 'Previous results'}</summary>
          <ul>${earlier.map(test => `<li>${playtestView(test)}</li>`).join('')}</ul></details>` : ''}</li>`
    })
    const feedback = slice.legacyPlaytest
    const legacyFeedback = feedback ? `<h4>Request feedback</h4><div class="meta">
      <b>${feedbackLabels[feedback.status] || esc(feedback.status)}</b> ${stamp(feedback.updated)}
      ${feedback.status !== 'pending' ? 'Tested build unavailable' : ''}</div>${prose(feedback.note)}` : ''
    return `<article><h3>${esc(slice.sliceTitle)}</h3>
      <div class="meta">${sha(slice.base)} → ${sha(slice.head)} <b>Merged</b> ${stamp(slice.time)}
        ${evidence?.decision?.branch ? `<code>${esc(evidence.decision.branch)}</code>` : ''}</div>
      ${slice.partial ? '<p>This brief covers part of the slice. The evidence below is for the full shipped slice.</p>' : ''}
      ${nav(`item/${encodeURIComponent(slice.itemId)}/plan`, `#${slice.itemId} · ${slice.requestTitle}`, 'plan', 'subtle')}
      ${prose(evidence?.intent?.details)}<b>${evidence ? 'Approved acceptance criteria' : 'Acceptance criteria'}</b>
      ${renderCriteria(slice.criteriaView,{esc,short}) || prose(slice.criteria) || '<p>Criteria unavailable.</p>'}
      ${evidence ? '' : '<p>Check output and reviewer verdicts are unavailable for this older shipment.</p>'}
      <div class="meta"><b>${checkLabel(slice.check)}</b> ${evidence?.decision.acceptedMissingCheck ? 'Owner accepted the missing check.' : ''}</div>
      ${checkView(check, 'Merge check')}
      ${finalRound?.reviews.length ? `<div class="meta">${finalRound.reviews.map(v =>
        `<span>${roleLabels[v.role] || esc(v.role)} ${verdictLabels[v.verdict] || esc(v.verdict)}</span>`).join('')}</div>` : ''}
      ${evidence?.rounds.map(r => roundView(r, evidence, check)).join('') || ''}
      ${playtests.length ? '<h4>Playtests</h4><ul>'+playtests.join('')+'</ul>' : ''}
      ${legacyFeedback}
      ${slice.followups.length ? `<h4>Follow-ups</h4><ul>${slice.followups.map(f =>
        `<li>${f.title ? nav(`item/${encodeURIComponent(f.id)}/plan`, f.title, null, 'subtle') : `#${esc(f.id)}`}
          <small>${followupLabels[f.status] || esc(f.status) || 'Unavailable'}</small></li>`).join('')}</ul>` : ''}
    </article>`
  }

  const messages = {
    unavailable: 'Git coverage could not be verified for this range.',
    uncovered: 'No matching shipment records for these commits.',
    ambiguous: 'Saved shipment records overlap. Evidence could not be assigned to these commits.'
  }
  return `<section aria-label="Shipped evidence"><h2>Shipped evidence</h2>
    ${coverage.gaps.map(({ reason, commits }) => `<div class="warn"><p>${messages[reason]}</p>
      ${commits.length ? `<details><summary>${commits.length} ${commits.length === 1 ? 'commit' : 'commits'}</summary>
        <div class="meta">${commits.map(sha).join(' ')}</div></details>` : ''}</div>`).join('')}
    ${coverage.status === 'unavailable' && coverage.slices.length ? '<p>A saved record has the exact endpoints of this brief.</p>' : ''}
    ${coverage.slices.map(sliceView).join('')}
  </section>`
}
