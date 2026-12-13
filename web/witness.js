import {icon} from './icons.js'

const outcomes = {
  passed: ['Passed', 'green', 'check'], failed: ['Failed', 'red', 'close'],
  detected: ['Change detected', 'green', 'check'], missed: ['Change missed', 'amber', 'alert'],
  inconclusive: ['Inconclusive', 'amber', 'alert'], cancelled: ['Cancelled', 'gray', 'close'],
  interrupted: ['Interrupted', 'amber', 'alert'], error: ['Could not run', 'red', 'alert'],
}
const stages = {control:'Control', changed:'With change', restored:'Restored'}
const kinds = {discover:'Discovering tests', run:'Running selected test', experiment:'Running experiment'}
const phaseLabels = {
  queued:'Preparing', capture:'Capturing files', capturing:'Capturing files', snapshot:'Capturing files',
  discover:'Finding tests', discovering:'Finding tests', scanning:'Finding tests',
  prepare:'Preparing isolated runner', preparing:'Preparing isolated runner',
  control:'Running control', changed:'Running with change', restored:'Running restored source',
  cancelling:'Cancelling', cancelled:'Cancelled',
}
const spans = 220
const splitLines = text => text.split(/\r\n|\n|\r/)
const basename = path => path?.split('/').at(-1) || ''
const asDate = time => time ? new Date(time).toLocaleString([], {dateStyle:'medium', timeStyle:'short'}) : ''
const labelFor = phase => Object.hasOwn(phaseLabels, phase) ? phaseLabels[phase] : String(phase || 'Preparing').replaceAll('-', ' ')

export function validateLiteral(source, find, text) {
  if (!find.trim()) return {error:'Enter the exact text to find.'}
  if ([find,text].some(value => value.length > 8000 || value.includes('\0') || !value.isWellFormed())) {
    return {error:'Use up to 8,000 valid text characters per field.'}
  }
  const normalize = value => value.replaceAll('\r\n', '\n')
  source = normalize(source)
  const literal = normalize(find), replacement = normalize(text)
  if (literal === replacement) return {error:'Enter a replacement that changes the selected text.'}
  const start = source.indexOf(literal)
  if (start < 0) return {error:'The captured file does not contain this text.'}
  if (source.lastIndexOf(literal) !== start) return {error:'Use a longer literal that occurs exactly once in the captured file.'}
  return {line:source.slice(0,start).split('\n').length}
}

export function createWitness({esc, api, isCurrent}) {
  let model, box
  const rendered = new WeakMap()
  const button = (action, label, glyph = '', cls = 'small', data = '') =>
    `<button type="button" class="${cls}" data-w="${action}" ${data}>${glyph ? icon(glyph,16) : ''}${esc(label)}</button>`
  const status = value => {
    const [name, color, glyph] = Object.hasOwn(outcomes, value) ? outcomes[value] : ['Result unavailable','gray','alert']
    return `<span class="tag ${color}">${icon(glyph,15)}${name}</span>`
  }
  const stamp = value => `<time datetime="${esc(value)}">${esc(asDate(value))}</time>`
  const revision = (value, label) => value ? `<span>${label} <code title="${esc(value)}">${esc(value.slice(0, 10))}</code></span>` : ''
  const part = name => box?.querySelector(`[data-w-part="${name}"]`)
  const active = c => c === model && box?.isConnected && isCurrent(c.project)

  function write(name, html) {
    const el = part(name)
    if (!el || rendered.get(el) === html) return
    const focused = el.contains(document.activeElement) && document.activeElement.dataset.wKey
    const open = [...el.querySelectorAll('details[open][data-w-key]')].map(d => d.dataset.wKey)
    el.innerHTML = html
    rendered.set(el, html)
    for (const detail of el.querySelectorAll('details[data-w-key]')) if (open.includes(detail.dataset.wKey)) detail.open = true
    if (focused) {
      const target = [...el.querySelectorAll('[data-w-key]')].find(node => node.dataset.wKey === focused)
      const fallback = el.closest('section')?.querySelector('h2[tabindex]') || box.querySelector('h1')
      ;(target && !target.disabled ? target : fallback)?.focus({preventScroll:true})
    }
  }

  function render() {
    return `<div id="witness">
      <div class="witness-heading"><div><h1 tabindex="-1">Tests</h1><p>Inspect test evidence and run selected tests in isolation.</p></div>
        ${button('discover', 'Discover tests', 'search', 'primary', 'data-w-key="discover"')}</div>
      <div class="witness-context panel" data-w-part="snapshot"></div>
      <div class="witness-feedback" data-w-part="feedback" role="status" aria-live="polite"></div>
      <div class="witness-sr" data-w-part="job-announcement" role="status"></div>
      <div class="witness-progress" data-w-part="progress"></div>
      <div data-w-part="empty"></div>
      <div class="witness-browser" hidden>
        <div class="witness-pane-switch" role="group" aria-label="Tests workspace panes">
          ${button('pane','Tests','work','small','data-pane="catalog" aria-controls="witness-catalog" aria-pressed="true"')}
          ${button('pane','Selection','branch','small','data-pane="selection" aria-controls="witness-selection" aria-pressed="false"')}
          ${button('pane','Source','code','small','data-pane="inspector" aria-controls="witness-inspector" aria-pressed="false"')}
        </div>
        <div class="witness-grid panel" data-pane="catalog">
          <section class="witness-catalog" id="witness-catalog" aria-labelledby="witness-catalog-title">
            <header class="witness-pane-header"><div><h2 id="witness-catalog-title" tabindex="-1">Discovered tests</h2><span class="count" data-w-part="count"></span></div>
            <label class="witness-search">${icon('search',16)}<span class="witness-sr">Filter tests</span><input type="search" data-w-input="query" placeholder="Filter tests" autocomplete="off"></label></header>
            <div class="witness-tree" data-w-part="catalog"></div>
          </section>
          <section class="witness-selection" id="witness-selection" aria-labelledby="witness-selection-title">
            <header class="witness-pane-header"><div><h2 id="witness-selection-title" tabindex="-1">Test selection</h2></div></header>
            <div data-w-part="selection"></div>
          </section>
          <section class="witness-inspector" id="witness-inspector" aria-labelledby="witness-inspector-title">
            <header class="witness-pane-header"><div><h2 id="witness-inspector-title" tabindex="-1">Captured source</h2></div></header>
            <div data-w-part="source"></div>
          </section>
        </div>
      </div>
      <section class="witness-editor panel" data-w-part="editor" aria-labelledby="witness-editor-title" hidden></section>
      <section class="witness-history" aria-labelledby="witness-history-title">
        <div class="witness-history-heading"><h2 id="witness-history-title" tabindex="-1">Run history</h2><span class="count" data-w-part="history-count"></span></div>
        <div class="witness-history-grid panel"><div data-w-part="history"></div>
          <div data-w-part="record"></div></div>
      </section>
    </div>`
  }

  function mount(element, project) {
    box = element
    if (model?.project !== project.id) model = {project:project.id, query:'', pane:'catalog', cache:new Map(), unavailable:new Set()}
    const c = model
    box.querySelector('[data-w-input=query]').value = c.query
    box.addEventListener('click', click)
    box.addEventListener('input', input)
    box.addEventListener('change', change)
    paint(c)
    paintEditor(c)
    void sync()
  }

  async function sync() {
    const c = model
    if (!c || !active(c) || c.pending) return
    if (c.syncing) { c.syncAgain = true; return }
    c.syncing = true
    c.syncAgain = false
    const generation = c.mutations
    try {
      const data = await api('witness', {project:c.project})
      if (!active(c) || generation !== c.mutations) return
      c.readError = ''
      const previous = c.data
      c.data = data
      if (!c.messageError) c.message = ''
      if (!previous || previous.snapshot?.id !== data.snapshot?.id) {
        const stillSelected = data.snapshot?.tests.find(test => test.id === c.testId)
        c.testId = stillSelected?.id
        c.assertionLine = undefined
        c.draft = undefined
        if (!c.replay) c.source = undefined
        paintEditor(c)
      }
      if (!data.job) {
        const completed = c.requested || previous?.job?.id
        if (completed && data.history.some(row => row.id === completed)) c.latest = completed
        c.requested = undefined
        c.cancelling = undefined
      }
      paint(c)
      if (!c.replay && target(c).test && !c.source) chooseTestSource(c)
    } catch (error) {
      if (!active(c) || generation !== c.mutations) return
      c.readError = error.message
      paint(c)
    } finally {
      c.syncing = false
      if (c.syncAgain && !c.pending && active(c)) void sync()
    }
  }

  function target(c) {
    if (c.replay) return {test:c.record?.test, snapshotId:c.replay.snapshotId, line:c.record?.assertion?.line, replay:true}
    return {
      test:c.data?.snapshot?.tests.find(test => test.id === c.testId),
      snapshotId:c.data?.snapshot?.id, line:c.assertionLine, replay:false,
    }
  }

  const running = c => Boolean(c.pending || c.requested || c.data?.job)
  const canStart = (c, t) => Boolean(t.test && !t.test.reason && !t.replay && !running(c) && !c.data.stale && !c.readError)
  const implementations = (c,test) => c.data?.snapshot?.implementations?.[test?.framework] || []

  function paint(c) {
    if (!active(c)) return
    const {data} = c, snapshot = data?.snapshot, t = target(c)
    const discover = box.querySelector('[data-w=discover]')
    discover.disabled = running(c)
    if (discover.dataset.ready !== String(Boolean(snapshot))) {
      discover.innerHTML = icon('search',16) + (snapshot ? 'Discover again' : 'Discover tests')
      discover.dataset.ready = String(Boolean(snapshot))
    }
    write('snapshot', `<div class="witness-context-main"><span class="witness-context-icon">${icon('folder',19)}</span><div>
      <strong>${snapshot ? 'Captured checkout' : 'Repository snapshot'}</strong>
      <div class="witness-context-meta">${snapshot ? `${revision(snapshot.head,'Commit')}${revision(snapshot.id,'Snapshot')}${stamp(snapshot.created)}` : 'Capture test and implementation files from this project.'}</div></div></div>
      ${data?.environment ? `<div class="witness-environment">${icon('chip',17)}<span>${esc(data.environment)}</span></div>` : ''}
      ${snapshot?.warnings?.length ? `<details data-w-key="snapshot-warnings"><summary>${snapshot.warnings.length} discovery ${snapshot.warnings.length === 1 ? 'notice' : 'notices'}</summary><ul>${snapshot.warnings.map(warning => `<li>${esc(warning)}</li>`).join('')}</ul></details>` : ''}`)
    const message = c.message || c.readError || data?.error
    write('feedback', `${data?.stale ? `<p class="witness-notice amber">${icon('alert',17)}<span><strong>Snapshot is stale.</strong> ${esc(data.staleReason || 'Discover tests again before running.')}</span></p>` : ''}
      ${message ? `<p class="witness-notice ${c.messageError || c.readError || (!c.message && data?.error) ? 'red' : 'blue'}">${icon(c.messageError || c.readError || (!c.message && data?.error) ? 'alert' : 'clock',17)}<span>${esc(message)}</span></p>` : ''}`)
    paintProgress(c)
    const hasContent = Boolean(snapshot || c.replay)
    box.querySelector('.witness-browser').hidden = !hasContent
    write('empty', hasContent ? '' : `<div class="witness-empty panel"><span>${icon('tests',32)}</span>
      <h2>${!data && !c.readError ? 'Opening Tests' : 'Discover the tests in this project'}</h2>
      <p>${!data && !c.readError ? 'Loading the saved snapshot and history.' : 'Discovery reads captured files. Test execution starts when you choose a test and run it.'}</p></div>`)
    choosePane(c, c.pane)
    paintCatalog(c)
    paintSelection(c, t)
    paintSource(c, t)
    paintHistory(c)
    updateEditor(c)
  }

  function paintProgress(c) {
    const job = c.data?.job
    const cancelling = Boolean(job && (c.cancelling === job.id || c.pending === 'witnessCancel'))
    const test = job && c.data?.snapshot?.tests.find(item => item.id === job.testId)
    const selectedLine = job?.assertion?.line || job?.assertionLine || (job?.id === c.requested ? c.requestedLine : undefined)
    const latest = c.data?.history.find(row => row.id === c.latest)
    const stage = cancelling ? 'Cancelling' : labelFor(job?.phase)
    const result = latest && (c.unavailable.has(latest.id) ? 'Evidence unavailable' : outcomes[latest.status]?.[0] || 'Result unavailable')
    write('job-announcement', job ? `${kinds[job.kind] || 'Working'}. ${esc(stage)}.` : latest ? `${esc(result)}. ${esc(latest.name)}.` : '')
    write('progress', job ? `<div class="witness-job panel"><div class="witness-job-head"><div class="witness-job-main"><span class="witness-live-dot"></span><strong>${kinds[job.kind] || 'Working'}</strong><span>${esc(stage)}</span></div>
      ${button('cancel', cancelling ? 'Cancelling…' : 'Cancel', 'close', 'small', `data-w-key="cancel" ${cancelling || c.pending ? 'disabled' : ''}`)}</div>
      ${test ? `<p class="witness-job-test">${esc(test.name)} · <code>${esc(test.path)}:${esc(selectedLine || test.line)}</code>${selectedLine ? ' · Exact assertion' : ''}</p>` : ''}
      ${job.kind === 'discover' ? '' : phaseStrip(job.phases || [], job.kind, job.phase)}
      ${phaseDetails(job.phases,selectedLine)}
      </div>` : latest ? `<div class="witness-job panel"><div class="witness-job-head"><div class="witness-job-main"><strong>Latest result</strong>${status(c.unavailable.has(latest.id) ? undefined : latest.status)}<span>${esc(latest.name)}</span></div>
      ${button('replay','View result','next','small',`data-id="${esc(latest.id)}" data-w-key="latest"`)}</div></div>` : '')
  }

  function choosePane(c, pane, focus = false) {
    c.pane = pane
    box.querySelector('.witness-grid').dataset.pane = pane
    for (const item of box.querySelectorAll('[data-w=pane]')) item.setAttribute('aria-pressed', String(item.dataset.pane === pane))
    if (focus && box.querySelector('.witness-pane-switch').offsetWidth) {
      box.querySelector(`#witness-${pane} h2`)?.focus({preventScroll:true})
    }
  }

  function paintCatalog(c) {
    const tests = c.data?.snapshot?.tests || []
    const query = c.query.trim().toLowerCase().split(/\s+/).filter(Boolean)
    const files = new Map()
    let count = 0
    for (const test of tests) {
      const haystack = `${test.path} ${test.suite} ${test.name} ${test.framework}`.toLowerCase()
      if (!query.every(term => haystack.includes(term))) continue
      count++
      if (!files.has(test.path)) files.set(test.path, new Map())
      const suites = files.get(test.path), suite = test.suite || ''
      if (!suites.has(suite)) suites.set(suite, [])
      suites.get(suite).push(test)
    }
    write('count', count === tests.length ? String(count) : `${count} of ${tests.length}`)
    write('catalog', files.size ? [...files].map(([path, suites]) => `<div class="witness-file">
      <h3 title="${esc(path)}">${icon('plan',15)}<code>${esc(path)}</code></h3>
      ${[...suites].map(([suite, rows]) => `${suite ? `<p class="witness-suite">${esc(suite)}</p>` : ''}
        ${rows.map(test => `<button type="button" class="witness-test-row" data-w="test" data-id="${esc(test.id)}" data-w-key="test-${esc(test.id)}" aria-pressed="${!c.replay && c.testId === test.id}">
          ${icon(test.reason ? 'alert' : 'tests',15)}<span>${esc(test.name)}</span><code>${esc(test.line)}</code></button>`).join('')}`).join('')}</div>`).join('') :
      `<p class="witness-pane-empty">${tests.length ? 'No tests match this filter.' : c.data?.snapshot ? 'No supported tests were found in this snapshot.' : 'Discover tests to browse this project.'}</p>`)
  }

  function paintSelection(c, t) {
    const {test, replay, line} = t
    if (!test) {
      write('selection', replay ? `<div class="witness-pane-empty"><p>${c.recordError ? 'The saved test selection is unavailable.' : 'Opening the saved test selection…'}</p>${button('current','Back to current tests','back')}</div>` :
        '<p class="witness-pane-empty">Choose a test to see its exact assertions and implementation links.</p>')
      return
    }
    const assertion = t.replay ? c.record?.assertion : test.assertions?.find(item => item.line === line)
    const assertions = replay ? (assertion ? [assertion] : []) : (test.assertions || [])
    const ambiguous = item => !replay && assertions.some(other => other !== item &&
      [item.line,item.matcherLine].filter(Boolean).some(n=>n===other.line || n===other.matcherLine))
    const observed = replay && c.record?.phases?.find(phase => phase.assertionHit)
    const previous = !replay && c.data?.history.find(row=>row.snapshotId===t.snapshotId && row.testId===test.id)
    const editable = implementations(c,test).length > 0
    const unsupported = test.framework === 'rust' && assertion && !assertion.attributable
    const sources = test.sources || []
    const file = c.source?.snapshotId === t.snapshotId ? c.source.path : ''
    const disabled = !canStart(c,t) ? 'disabled' : ''
    write('selection', `<div class="witness-selected-head">
      <div class="witness-selection-meta"><span class="witness-framework">${esc(test.framework)}</span>${replay ? '<span class="witness-framework">Saved replay</span>' : ''}</div>
      ${test.suite ? `<p class="witness-selected-suite">${esc(test.suite)}</p>` : ''}
      <h3>${esc(test.name)}</h3>
      <p class="witness-test-source">${button('test-source',`${test.path}:${test.line}`,'code','plain','data-w-key="test-source"')}</p>
      ${replay ? button('current','Back to current tests','back','small','data-w-key="current"') :
        `<div class="witness-actions">${button('run','Run selected','running','primary',`data-w-key="run" ${disabled}`)}
        ${button('edit','Experiment','tests','',`data-w-key="edit" ${disabled || (!line || !editable || unsupported ? 'disabled' : '')}`)}</div>
        ${test.reason ? `<p class="witness-run-hint amber">${esc(test.reason)}</p>` : !editable ? '<p class="witness-run-hint">No compatible implementation file was captured for an experiment.</p>' :
          unsupported ? '<p class="witness-run-hint">HATT can’t verify failures at this assertion. Choose a direct standard assertion. For <code>assert!</code>, use the default message or a fixed string.</p>' :
          !line && assertions.length ? '<p class="witness-run-hint">Select an exact assertion to set up an experiment.</p>' : ''}`}
      ${previous ? `<div class="witness-record-meta">${button('replay','Last result here','clock','plain',`data-id="${esc(previous.id)}" data-w-key="last-result"`)}${status(c.unavailable.has(previous.id) ? undefined : previous.status)}</div>` : ''}</div>
      <div class="witness-graph">
        <div class="witness-graph-group"><h4>${icon('target',16)}Exact assertion</h4>
          ${!replay && assertions.length ? button('assertion','Whole test','', 'witness-whole',`data-line="" data-w-key="whole" aria-pressed="${!line}"`) : ''}
          ${assertions.map((item,index) => `<button type="button" class="witness-node" aria-pressed="${line === item.line}" data-w="assertion" data-line="${esc(item.line)}" data-w-key="assertion-${index}" ${ambiguous(item) ? 'disabled' : ''}><span>Line ${esc(item.line)}${ambiguous(item) ? ' · multiple assertions on this line' : ''}</span><code>${esc(item.text)}</code></button>`).join('') ||
            `<p>${replay ? 'No exact assertion was recorded.' : 'No supported exact assertion was found in this test.'}</p>`}</div>
        <div class="witness-graph-group"><h4>${icon('link',16)}Implementation links <small>Static</small></h4>
          ${sources.map((ref, index) => `<button type="button" class="witness-node witness-reference" aria-pressed="${file === ref.path && c.source?.line === ref.line}" data-w="reference" data-ref="${index}" data-w-key="ref-${index}">
            <strong>${esc(ref.label)}</strong><code>${esc(ref.path)}:${esc(ref.line)}</code></button>`).join('') || '<p>No static implementation links were found for this test.</p>'}</div>
        ${observed ? `<div class="witness-graph-group"><h4>${icon('meter',16)}Observed evidence</h4>
          ${button('jump-output', `${stages[observed.phase] || observed.phase} · assertion failure`, 'next', 'small','data-w-key="jump-output"')}</div>` : ''}
      </div>`)
  }

  function paintSource(c, t) {
    const source = c.source
    if (!source || source.snapshotId !== t.snapshotId) {
      write('source', '<p class="witness-pane-empty">Choose a test or an implementation link to inspect captured lines.</p>')
      return
    }
    const {path, line, start, end, entry} = source
    const lines = entry.lines, total = lines?.length || 0
    const from = Math.max(1, source.from || 1), to = Math.min(total, from + spans - 1)
    write('source', `<div class="witness-source-label"><code title="${esc(path)}">${esc(path)}</code>
      ${t.replay ? '<span>Saved snapshot</span>' : ''}</div>
      ${entry.error ? `<p class="witness-pane-empty" role="status">Captured source unavailable. ${esc(entry.error)}</p>` : !lines ? '<p class="witness-pane-empty" role="status">Loading captured source…</p>' :
        `<div class="witness-code" tabindex="0" role="region" aria-label="Captured lines from ${esc(path)}" data-w-key="code"><pre>${lines.slice(from - 1, to).map((text,index) => {
          const number = from + index
          const cls = number === line ? 'chosen' : number >= start && number <= end ? 'selected-range' : ''
          return `<span class="witness-line ${cls}" data-line="${number}"><span class="witness-line-no">${number}</span><code>${esc(text) || ' '}</code></span>`
        }).join('')}</pre></div>
        <div class="witness-source-footer"><span>${from}–${to} of ${total} lines</span>${total > spans ? `<div class="witness-actions">
          ${button('source-prev','Earlier','back','small',`data-w-key="source-prev" ${from === 1 ? 'disabled' : ''}`)}
          ${button('source-next','Later','next','small',`data-w-key="source-next" ${to === total ? 'disabled' : ''}`)}</div>` : ''}</div>`}`)
    if (entry.lines && source.reveal) {
      const scroller = part('source').querySelector('.witness-code')
      const selected = scroller?.querySelector('.chosen')
      if (selected) scroller.scrollTop = Math.max(0,selected.offsetTop - scroller.offsetTop - scroller.clientHeight * .27)
      source.reveal = false
    }
  }

  function sourceEntry(c, snapshotId, path) {
    const key = JSON.stringify([snapshotId, path])
    if (c.cache.has(key)) return c.cache.get(key)
    const entry = {}
    c.cache.set(key, entry)
    if (c.cache.size > 18) c.cache.delete(c.cache.keys().next().value)
    entry.loading = api('witnessSource', {project:c.project,snapshotId,path}).then(value => {
      entry.text = value.text
      entry.lines = splitLines(value.text)
    }).catch(error => {
      entry.error = error.message
      c.cache.delete(key)
    }).finally(() => {
      if (active(c) && c.source?.entry === entry) paintSource(c,target(c))
      if (active(c) && c.draft?.entry === entry) updateEditor(c)
    })
    return entry
  }

  function inspect(c, snapshotId, path, line, start, end) {
    if (!snapshotId || !path) return
    const from = Math.max(1, (line || 1) - Math.floor(spans / 4))
    c.source = {snapshotId,path,line,start,end,from,entry:sourceEntry(c,snapshotId,path),reveal:true}
    paintSelection(c,target(c))
    paintSource(c,target(c))
  }

  function chooseTestSource(c) {
    const {test,snapshotId,line} = target(c)
    if (test) inspect(c,snapshotId,test.path,line || test.line,test.line,test.endLine)
  }

  function phaseStrip(phases, kind, current, ended = false) {
    const names = kind === 'experiment' ? ['control','changed','restored'] : ['control']
    return `<ol class="witness-phases" aria-label="${ended ? 'Recorded phases' : 'Run phases'}">${names.map(name => {
      const phase = phases.find(item => item.phase === name)
      const isActive = !phase && (current === name || current?.endsWith(`-${name}`) || current?.startsWith(`${name}-`))
      return `<li class="${isActive ? 'active' : phase ? 'complete' : ''}"><span class="witness-phase-mark">${icon(phase ? 'check' : isActive ? 'running' : 'clock',14)}</span><div><strong>${stages[name]}</strong>
        ${phase ? status(phase.status) : `<small>${isActive ? 'Running' : ended ? 'No recorded result' : 'Waiting'}</small>`}</div></li>`
    }).join('')}</ol>`
  }

  function phaseDetails(phases, line) {
    return phases?.map((phase,index) => `<details class="witness-phase-detail" data-w-key="phase-${index}"><summary>${esc(stages[phase.phase] || phase.phase)} output ${phase.truncated ? '· truncated' : ''}</summary>
      ${phase.detail ? `<p>${esc(phase.detail)}</p>` : ''}
      ${phase.assertionHit != null && line ? `<p>${phase.assertionHit ? 'Selected assertion failure observed' : 'No failure observed at the selected assertion'}</p>` : ''}
      ${phase.expected != null || phase.actual != null ? `<dl class="witness-observed"><div><dt>Expected</dt><dd><code>${esc(formatValue(phase.expected))}</code></dd></div><div><dt>Actual</dt><dd><code>${esc(formatValue(phase.actual))}</code></dd></div></dl>` : ''}
      ${phase.command?.length ? `<p class="witness-command"><code>${esc(JSON.stringify(phase.command))}</code></p>` : ''}
      <pre class="witness-output" tabindex="0">${esc(phase.output || 'No output was captured.')}</pre></details>`).join('') || ''
  }

  function paintHistory(c) {
    const history = c.data?.history || []
    write('history-count', String(history.length))
    write('history', history.length ? `<div class="witness-records">${history.map(row => `<button type="button" data-w="replay" data-id="${esc(row.id)}" data-w-key="record-${esc(row.id)}" class="witness-history-row" aria-pressed="${c.replay?.id === row.id}">
      <span><span class="witness-record-meta">${status(c.unavailable.has(row.id) ? undefined : row.status)}${row.created ? stamp(row.created) : ''}</span><strong>${esc(row.name)}</strong>
      <small>${row.kind === 'experiment' ? 'Experiment' : 'Selected run'}${row.path ? ` · ${esc(basename(row.path))}` : ''}</small></span>${icon('next',16)}</button>`).join('')}</div>` : '<p class="witness-pane-empty">No saved runs yet.</p>')
    if (!c.replay) {
      write('record', '<div class="witness-record-empty">' + icon('catch',24) + '<p>Select a run to replay its saved evidence.</p></div>')
      return
    }
    const row = c.replay, record = c.record
    const available = !c.unavailable.has(row.id)
    const stale = c.data?.snapshot?.id !== row.snapshotId || c.data?.stale
    write('record', `<div class="witness-record-detail"><div class="witness-record-head"><div>
      <div class="witness-record-meta">${status(available ? row.status : undefined)}${row.created ? stamp(row.created) : ''}</div><h3 tabindex="-1" data-w-key="record-title">${esc(row.name)}</h3>
      <div class="witness-context-meta">${revision(row.head,'Commit')}${revision(row.snapshotId,'Snapshot')}</div></div>
      ${button('current','Close replay','close','small','data-w-key="close-record"')}</div>
      ${stale ? `<p class="witness-notice amber">${icon('alert',16)}<span>${c.data?.snapshot?.id === row.snapshotId ? 'Saved snapshot is stale.' : 'This run used a different captured snapshot.'}</span></p>` : ''}
      ${available && row.detail ? `<p class="witness-result-detail">${esc(row.detail)}</p>` : ''}
      ${c.recordError ? `<p class="witness-notice red" role="status">${icon('alert',16)}<span>Saved evidence unavailable. ${esc(c.recordError)}</span></p>` : !record ? '<p role="status">Loading saved evidence…</p>' :
        `${record.environment ? `<p class="witness-record-environment">${icon('chip',16)}${esc(record.environment)}</p>` : ''}
        ${conditions(record.conditions)}
        <div class="witness-actions">${button('jump-source','Inspect saved test source','code','small','data-w-key="jump-source"')}</div>
        ${record.assertion ? `<div class="witness-replay-assertion"><strong>Exact assertion · line ${esc(record.assertion.line)}</strong><code>${esc(record.assertion.text)}</code></div>` : ''}
        ${record.change ? `<details class="witness-phase-detail" data-w-key="saved-change"><summary>Reviewed change · ${esc(record.change.path)}${record.change.line ? `:${esc(record.change.line)}` : ''}</summary>${diff(record.change.find,record.change.text)}</details>` : ''}
        ${phaseStrip(record.phases || [], row.kind, undefined, true)}
        ${phaseDetails(record.phases,record.assertion?.line)}`}</div>`)
  }

  function conditions(value) {
    if (!value) return ''
    const entries = [
      ['Time limit', value.seconds ? `${value.seconds} s` : ''],
      ['Captured files', value.fileCount], ['CPUs', value.cpus],
      ['Memory', value.memory ? `${value.memory} MiB` : ''],
      ['Included paths', value.paths?.length ? value.paths.join(', ') : 'All eligible paths'],
      ['Excluded paths', value.exclude?.join(', ')],
    ].filter(([,item]) => item || item === 0)
    return `<details class="witness-phase-detail" data-w-key="conditions"><summary>Run conditions</summary><dl class="witness-observed">
      ${entries.map(([name,item]) => `<div><dt>${name}</dt><dd>${esc(item)}</dd></div>`).join('')}</dl></details>`
  }

  const formatValue = value => value == null ? 'Unavailable' : typeof value === 'string' ? value : JSON.stringify(value)
  const diff = (find, text) => `<div class="witness-diff"><div><strong>Find</strong><pre><code>${esc(find)}</code></pre></div><div><strong>Replacement</strong>${text ? `<pre><code>${esc(text)}</code></pre>` : '<p>Delete the matched text</p>'}</div></div>`

  function paintEditor(c) {
    if (!active(c)) return
    const el = part('editor'), draft = c.draft, t = target(c)
    el.hidden = !draft || t.replay
    if (!draft || t.replay) { write('editor',''); return }
    if (draft.review) {
      write('editor', `<div class="witness-editor-heading"><div><h2 id="witness-editor-title" tabindex="-1">Review experiment</h2><p>${esc(t.test?.name)} · assertion line ${esc(draft.line)}</p></div>${button('close-editor','Cancel','close','small')}</div>
        <p class="witness-change-target">${icon('code',16)}<code>${esc(draft.path)}:${draft.review.line}</code></p>
        ${diff(draft.find,draft.text)}
        <p>The test stays unchanged. HATT runs it in three copies using the original source, your change and the original source again.</p>
        <div class="witness-actions">${button('edit-again','Edit change','edit','small')}${button('start-experiment','Run experiment','running','primary')}</div>`)
    } else {
      const files = implementations(c,t.test)
      const links = new Set(t.test.sources.map(ref=>ref.path))
      const choices = [...files.filter(path=>links.has(path)),...files.filter(path=>!links.has(path))]
      const options = choices.map(path => `<option value="${esc(path)}" ${draft.path === path ? 'selected' : ''}>${esc(path)}${links.has(path)?' · Linked':''}</option>`).join('')
      write('editor', `<div class="witness-editor-heading"><div><h2 id="witness-editor-title" tabindex="-1">Set up experiment</h2><p>${esc(t.test?.name)} · assertion line ${esc(draft.line)}</p></div>${button('close-editor','Cancel','close','small')}</div>
        <label class="witness-file-field">Implementation file<select data-w-input="file"><option value="">Choose a captured source file</option>${options}</select></label>
        ${t.test.framework === 'rust' ? '<p>If this file also contains tests, edit only the implementation before the tests. Keep the tests on their original lines.</p>' : ''}
        <div class="witness-editor-fields"><label>Exact text to find<textarea rows="4" maxlength="8000" data-w-input="find" spellcheck="false" placeholder="A literal that occurs once in the file">\n${esc(draft.find)}</textarea></label>
        <label>Replacement text<textarea rows="4" maxlength="8000" data-w-input="text" spellcheck="false" placeholder="Leave empty to delete the matched text">\n${esc(draft.text)}</textarea></label></div>
        <div class="witness-editor-status" role="status"></div>
        <div class="witness-actions">${button('review','Review change','next','primary')}${button('change-source','Inspect implementation file','code','small')}</div>`)
    }
    updateEditor(c)
  }

  function updateEditor(c) {
    const draft = c.draft, el = part('editor')
    if (!draft) return
    const start = el.querySelector('[data-w=start-experiment]')
    if (start) {
      const t = target(c)
      start.disabled = !canStart(c,t) || t.line !== draft.line || t.test?.id !== draft.testId
      return
    }
    const review = el.querySelector('[data-w=review]')
    if (!review) return
    review.disabled = !draft.entry?.lines
    el.querySelector('[data-w=change-source]').hidden = !draft.entry?.lines
    const message = el.querySelector('.witness-editor-status')
    const next = draft.error || draft.entry?.error || (draft.entry?.lines ? 'Captured file loaded. Enter one unique literal and its replacement.' : draft.path ? 'Loading captured file…' : '')
    if (message.textContent !== next) message.textContent = next
    message.classList.toggle('red',Boolean(draft.error || draft.entry?.error))
  }

  function showEditor(c) {
    const t = target(c)
    if (!canStart(c,t) || !t.line) return
    if (!c.draft || c.draft.testId !== t.test.id || c.draft.line !== t.line) c.draft = {testId:t.test.id,line:t.line,path:'',find:'',text:''}
    paintEditor(c)
    part('editor').querySelector('h2').focus()
  }

  function fileChange(c, path) {
    const draft = c.draft, t = target(c)
    if (!draft || !implementations(c,t.test).includes(path)) return
    draft.path = path
    draft.error = ''
    inspect(c,t.snapshotId,path,t.test.sources.find(ref=>ref.path===path)?.line || 1)
    draft.entry = c.source.entry
    updateEditor(c)
  }

  function reviewChange(c) {
    const draft = c.draft
    if (!draft?.entry?.lines) return
    const validation = validateLiteral(draft.entry.text,draft.find,draft.text)
    if (validation.error) {
      draft.error = validation.error
      updateEditor(c)
      return
    }
    draft.review = validation
    paintEditor(c)
    part('editor').querySelector('h2').focus()
    inspect(c,target(c).snapshotId,draft.path,validation.line)
  }

  async function replay(c, id) {
    const row = c.data?.history.find(item => item.id === id)
    if (!row) return
    c.replay = row
    c.record = undefined
    c.recordError = ''
    c.source = undefined
    paint(c)
    paintEditor(c)
    part('record').querySelector('h3')?.focus({preventScroll:true})
    part('record').scrollIntoView({block:'start'})
    try {
      const record = await api('witnessRecord',{project:c.project,id})
      if (!active(c) || c.replay !== row) return
      c.record = record
      c.unavailable.delete(id)
      paint(c)
      chooseTestSource(c)
    } catch (error) {
      if (!active(c) || c.replay !== row) return
      c.recordError = error.message
      c.unavailable.add(id)
      paint(c)
    }
  }

  function returnToTests(c) {
    c.replay = c.record = c.source = undefined
    paint(c)
    paintEditor(c)
    chooseTestSource(c)
    const selector = c.testId && [...part('catalog').querySelectorAll('[data-w=test]')].find(node => node.dataset.id === c.testId)
    choosePane(c,'catalog',true)
    ;(selector || box.querySelector('#witness-catalog-title')).focus({preventScroll:true})
  }

  async function mutate(c, action, data = {}) {
    if (c.pending || !active(c)) return
    c.mutations = (c.mutations || 0) + 1
    c.message = ''
    c.pending = action
    paint(c)
    try {
      const result = await api(action,{project:c.project,...data})
      if (!active(c)) return
      if (action === 'witnessStart') {
        c.requested = result?.id
        c.requestedLine = data.assertionLine
        c.draft = undefined
        c.message = data.change ? 'Experiment requested.' : 'Selected run requested.'
        paintEditor(c)
      }
      if (action === 'witnessDiscover') {
        c.requested = result?.id
        c.message = 'Discovery requested.'
      }
      if (action === 'witnessCancel') {
        c.cancelling = data.id
        c.message = 'Cancellation requested.'
      }
      c.messageError = false
      c.latest = undefined
    } catch (error) {
      if (!active(c)) return
      c.message = error.message
      c.messageError = true
    } finally {
      c.pending = undefined
      if (active(c)) {
        paint(c)
        await sync()
      }
    }
  }

  function run(c, experiment) {
    const t = target(c), draft = c.draft
    if (!canStart(c,t)) return
    const selection = {snapshotId:t.snapshotId,testId:t.test.id,assertionLine:t.line}
    if (!experiment) return mutate(c,'witnessStart',selection)
    if (!draft?.review || draft.testId !== t.test.id || draft.line !== t.line) return
    return mutate(c,'witnessStart',{...selection,change:{path:draft.path,find:draft.find,text:draft.text}})
  }

  function click(event) {
    const el = event.target.closest('button[data-w]'), c = model
    if (!el || !active(c)) return
    const t = target(c), {w:action,id,line,ref,pane} = el.dataset
    switch (action) {
      case 'pane': choosePane(c,pane); break
      case 'discover': if (!running(c)) void mutate(c,'witnessDiscover'); break
      case 'cancel': if (c.data?.job && !c.cancelling) void mutate(c,'witnessCancel',{id:c.data.job.id}); break
      case 'test':
        if (c.testId !== id) { c.draft = undefined; c.assertionLine = undefined }
        c.testId = id
        c.replay = c.record = undefined
        chooseTestSource(c)
        paint(c)
        paintEditor(c)
        choosePane(c,'selection',true)
        break
      case 'assertion':
        if (!t.replay) {
          const selected = line ? Number(line) : undefined
          if (c.assertionLine !== selected) c.draft = undefined
          c.assertionLine = selected
          paintEditor(c)
        }
        chooseTestSource(c)
        break
      case 'test-source': chooseTestSource(c); choosePane(c,'inspector',true); break
      case 'jump-source':
        chooseTestSource(c)
        choosePane(c,'inspector')
        box.querySelector('#witness-inspector-title').focus()
        break
      case 'jump-output': {
        const index = c.record?.phases?.findIndex(phase=>phase.assertionHit)
        const detail = part('record').querySelector(`details[data-w-key="phase-${index}"]`)
        if (detail) {
          detail.open = true
          detail.querySelector('summary').focus()
        }
        break
      }
      case 'reference': {
        const source = t.test?.sources?.[Number(ref)]
        if (source) inspect(c,t.snapshotId,source.path,source.line)
        choosePane(c,'inspector',true)
        break
      }
      case 'source-prev': case 'source-next':
        c.source.from = Math.max(1,c.source.from + (action === 'source-next' ? spans : -spans))
        paintSource(c,t)
        break
      case 'run': void run(c,false); break
      case 'edit': showEditor(c); break
      case 'close-editor': c.draft = undefined; paintEditor(c); part('selection').querySelector('[data-w=edit]')?.focus(); break
      case 'review': reviewChange(c); break
      case 'edit-again': c.draft.review = undefined; paintEditor(c); part('editor').querySelector('h2').focus(); break
      case 'start-experiment': void run(c,true); break
      case 'change-source':
        inspect(c,t.snapshotId,c.draft.path,c.draft.review?.line || 1)
        choosePane(c,'inspector')
        box.querySelector('#witness-inspector-title').focus()
        break
      case 'replay': void replay(c,id); break
      case 'current': returnToTests(c); break
    }
  }

  function input(event) {
    const c = model, field = event.target.dataset.wInput
    if (field === 'query') { c.query = event.target.value; paintCatalog(c) }
    if (c.draft && (field === 'find' || field === 'text')) {
      c.draft[field] = event.target.value
      c.draft.error = ''
      updateEditor(c)
    }
  }

  function change(event) {
    if (event.target.dataset.wInput !== 'file') return
    if (event.target.value) fileChange(model,event.target.value)
    else if (model.draft) {
      model.draft.path = ''
      model.draft.entry = undefined
      model.draft.error = ''
      updateEditor(model)
    }
  }

  // Progress changes often. Fetch the index and history only on transitions.
  async function poll() {
    const c=model
    if(!c || !active(c) || c.pending || c.syncing)return
    const generation=c.mutations
    const {job,pending}=await api('witnessActivity',{project:c.project})
    if(!active(c) || generation!==c.mutations || c.pending || c.syncing)return
    if(!c.data || c.readError || c.data.job?.id!==job?.id || c.requested && !job)await sync()
    else if(job) {
      c.data.job=job
      paintProgress(c)
    }
    return active(c)?pending:undefined
  }

  return {render,mount,sync,poll,pollDelay:()=>model && running(model) ? 900 : 4000}
}
