const providerNames = { codex:'Codex', claude:'Claude Code' }
const access = {read:'Read project files',edit:'Edit code',test:'Run tests',install:'Install dependencies',
  web:'Read web pages',spawn:'Select agents',mcp:'Use MCP tools',analyze:'Run data scripts'}
const date = value => new Date(value).toLocaleString()
const short = value => value?.slice(0,8)

export function createDecisions({esc, btn, modal, api, notice, nav}) {
  const link = (project, action, cls = 'small') => btn('switch',action.label,action.icon,cls,
    `data-id="${esc(project)}" data-route="${esc(action.route)}"`)
  const permissionLabel = req => access[req.key] || 'Tool access'
  function summary(view, project, item, {title = true, primary = true} = {}) {
    if (!view) return ''
    const { dependency, check } = view
    const failed = view.code === 'check-failed' && check?.command?.length
    const diagnostics = view.diagnostic ? btn('decisionDiagnostic','Inspect diagnostic','book','small',
      `data-project="${esc(project)}" data-id="${esc(item)}" data-decision-key="${esc(view.key)}"`) : ''
    return `<div class="decisionSummary">
      ${title ? `<strong>${esc(view.title)}</strong>` : ''}
      ${view.reason ? `<p>${esc(view.reason)}</p>` : ''}
      ${failed ? `<p><code>${esc(JSON.stringify(check.command))}</code>${check.environment ? ' · '+esc(check.environment) : ''}</p>` : ''}
      ${dependency ? `<p>“${esc(dependency.title)}” waits for “${esc(dependency.prerequisite)}” to merge${dependency.head ? ' · '+esc(short(dependency.head)) : ''}.</p>` : ''}
      ${(primary && view.action) || diagnostics ?
        `<div class="actions">${primary && view.action ? link(project,view.action) : ''}${diagnostics}</div>` : ''}
    </div>`
  }

  function limits(observations) {
    if (!observations?.length) return ''
    return `<details class="providerObservations">
      <summary>Provider limit observations <small>${observations.length}</small></summary>
      ${observations.map(o => `<article>
        <strong>${esc(providerNames[o.provider])}${o.bucket ? ' · '+esc(o.bucket) : ''}${o.minutes?' · '+esc(o.minutes===10080?'Weekly':o.minutes===300?'5 hours':o.minutes+' min')+' at 100%':''}</strong>
        <p>${o.project ? esc(o.project)+' · ' : ''}${esc(o.connections.join(', '))}</p>
        <small>${esc(o.source)}${o.stale ? ' · Last known' : ''}${o.at ? ' · '+esc(date(o.at)) : ''} · ${o.reset ? 'Resets '+esc(date(o.reset)) : 'Reset time unknown'}</small>
        ${o.attempt && o.projectId ? link(o.projectId,{label:'Open session',icon:'chip',route:'roles/log/'+o.attempt},'small plain') : ''}
      </article>`).join('')}
      ${nav('usage','Open subscription readings','clock','small')}
    </details>`
  }

  async function inspect(el) {
    const {project,id,decisionKey} = el.dataset
    const report = await api('decisionDiagnostic',{project,id:Number(id),key:decisionKey})
    const existing = report.existing
    modal('Local diagnostic',`
      <input type="hidden" name="project" value="${esc(project)}">
      <input type="hidden" name="item" value="${esc(id)}">
      <input type="hidden" name="key" value="${esc(report.key)}">
      <input type="hidden" name="confirmation" value="${esc(report.confirmation)}">
      <pre class="diagnosticText">${esc(report.text)}</pre>
      <div class="actions">${link(project,{label:report.attempt ? 'Open original session' : 'Open original request',route:report.route,icon:'next'})}
      ${existing ? link(project,{label:'Open follow-up #'+existing,route:'item/'+existing,icon:'inbox'}) : ''}</div>`,
      existing ? '' : 'Create inbox follow-up','decisionFollowup',true)
  }

  async function followup({project,item,key,confirmation}) {
    const id = await api('decisionFollowup',{project,id:Number(item),key,confirmation})
    localStorage.setItem('hatt-project',project)
    notice('Follow-up #' + id + ' in the inbox')
    return 'item/' + id + '/plan'
  }

  return {summary, limits, inspect, followup, link, permissionLabel}
}
