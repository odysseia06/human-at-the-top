function pullRequest(data,esc) {
  const {pr,number}=data
  if(!number)return ''
  if(!pr)return `<p class="warn">PR #${number} and CI unavailable. Check the number and GitHub access.</p>`
  return `<div class="handoffPR">
    <div class="spread wrap"><b>PR #${number} · ${pr.state}${pr.draft?' · Draft':''}</b>
      <strong class="${pr.match?'':'red'}">${pr.match?'Head matches review':'PR head changed'}</strong></div>
    <small>Head <code>${pr.head}</code> · Base ${esc(pr.branch)} <code>${pr.base.slice(0,10)}</code></small>
    ${pr.baseMatch?'':'<p class="warn">The PR base differs from the selected target or could not be verified.</p>'}
    ${!pr.match?'<p>CI for the reviewed head is unavailable on this PR.</p>':
      !pr.checks.length?'<p>CI unavailable for this commit.</p>':
      `<b>GitHub checks · ${pr.checks.length} of ${pr.total} shown</b>
        ${pr.checks.map(c=>`<div class="spread wrap"><span>${esc(c.name)}</span><code>${esc(c.result)}</code></div>`).join('')}`}
  </div>`
}

function outgoing(data,esc) {
  const {commits,paths,source,target,extra}=data
  if(source==='unavailable')return '<p class="warn">History unavailable. Check the local objects, ancestry and size limits before sharing.</p>'
  const addresses=new Set(commits.flatMap(c=>[c.author,c.committer]))
  const personal=[...addresses].some(a=>!/^.+@users\.noreply\.github\.com$/i.test(a))
  const heading=source==='review'?'Reviewed range only':source==='live'?'Outgoing to live base':'Outgoing to cached base'
  return `<div class="handoffRange">
    <div class="spread wrap"><b>${heading}</b><small>${commits.length} commit${commits.length===1?'':'s'} · ${paths.length} touched path${paths.length===1?'':'s'}</small></div>
    ${source==='review'?'<p class="warn">Outgoing history unknown. The target is missing, divergent or too large to compare locally.</p>':
      `<small>Base <code>${target}</code>${source==='cached'?' · May be stale':''}</small>`}
    ${extra?`<p class="warn">${extra} commit${extra===1?' is':'s are'} outside the selected review. Inspect the full range.</p>`:''}
    ${personal?'<strong class="red">Check the addresses below. Some are outside GitHub’s noreply domain.</strong>':''}
    ${commits.length?`<details open><summary>Commits and addresses</summary>
      ${commits.map(c=>`<div class="handoffCommit"><code title="${c.oid}">${c.oid.slice(0,10)}</code> <span>${esc(c.subject)}</span>
        <small>Author ${esc(c.author || 'unknown')} · Committer ${esc(c.committer || 'unknown')}</small></div>`).join('')}
    </details>`:''}
    ${paths.length?`<details><summary>Touched paths (${paths.length})</summary>${paths.map(p=>`<code class="handoffPath">${esc(JSON.stringify(p))}</code>`).join('')}</details>`:''}
  </div>`
}

export function renderPreview(data,esc) {
  const {visibility,repo,branch,base,head,checkout,shipped,lookedUp,target}=data
  return `<div class="spread wrap"><b>${repo?'github.com/'+esc(repo):'Origin unavailable'} → ${esc(branch)}</b>
      <strong class="${visibility==='PUBLIC'?'red':''}">Visibility · ${visibility}</strong></div>
    <small>${shipped?'Merged locally':'Awaiting local merge'} · Reviewed <code>${base.slice(0,10)}..${head}</code></small>
    ${checkout!==(shipped?head:base)?`<p class="warn">Your local HEAD is ${checkout || 'unknown'}. This preview ends at the reviewed commit.</p>`:''}
    ${!repo?'<p class="warn">A single GitHub.com origin push URL without embedded credentials is required for lookup.</p>':
      !lookedUp?'<small>Offline preview · GitHub has not been contacted.</small>':
      visibility==='UNKNOWN'?'<p class="warn">GitHub unavailable. Check your GitHub CLI installation, login and repository access.</p>':
      `<small>GitHub snapshot · ${esc(new Date().toLocaleString())}${target && target!==base?' · Live base differs from review base':''}</small>`}
    ${pullRequest(data,esc)}
    ${outgoing(data,esc)}`
}

export function createHandoff({api,btn,modal,area,esc,dialog,read}) {
  const previews=new WeakMap()
  async function open(index) {
    const {project,item,route,version}=read()
    const slice=index===undefined?null:item.slices[index]
    const record=slice?slice.shipped?.evidence:item.run
    if(!record)throw Error('No saved review for this commit.')
    const {base,head}=record
    const target={project,id:item.id,base,head,runId:slice?record.runId:record.id,
      branch:slice?record.decision?.branch:record.branch,...(slice?{sliceId:slice.id}:{})}
    const valid=()=>{
      const now=read()
      return now.project===project && now.item===item && now.route===route && now.version===version
    }
    const data=await api('githubHandoff',target)
    if(!valid())return
    modal('GitHub handoff',`<div class="handoffPreview" aria-live="polite">${renderPreview(data,esc)}</div>
      ${data.repo?`<div class="handoffLookup">
        <label>PR number (optional)<input name="pr" inputmode="numeric" pattern="[1-9][0-9]{0,9}" placeholder="e.g. 42" autocomplete="off"></label>
        ${btn('checkGithub','Check GitHub')}
        <small>Send the origin repository, target branch and optional PR number to GitHub.com through the GitHub CLI. Nothing is published.</small>
      </div>`:''}
      ${area('PR description','draft',data.draft,8,false)}
      <div class="spread wrap">${btn('copyHandoff','Copy description','','primary')}<small class="handoffCopy" role="status">Edit before copying. Closing discards your draft.</small></div>`,
      '','githubHandoff',true)
    previews.set(dialog.querySelector('form'),{target,repo:data.repo,valid})
  }
  async function action(el) {
    const form=el.form
    const {target,repo,valid}=previews.get(form)
    const current=()=>dialog.open && form.isConnected && valid()
    const alert=form.querySelector('[role=alert]')
    if(!current()) {
      alert.textContent='Reopen the handoff for the selected request.'
      alert.hidden=false
      return
    }
    if(el.dataset.do==='copyHandoff') {
      const draft=form.elements.draft
      const status=form.querySelector('.handoffCopy')
      try {
        el.disabled=true
        await navigator.clipboard.writeText(draft.value)
        status.textContent='Description copied.'
      } catch {
        if(!current())return
        draft.select()
        status.textContent='Description selected. Copy it with your device’s copy command.'
      } finally {el.disabled=false}
      return
    }
    if(!form.reportValidity())return
    const pr=form.elements.pr
    const preview=form.querySelector('.handoffPreview')
    alert.hidden=true
    el.disabled=true
    pr.readOnly=true
    preview.textContent='Checking GitHub…'
    try {
      const data=await api('githubHandoff',{...target,lookup:{repo,number:pr.value?Number(pr.value):undefined}})
      if(!current())return
      preview.innerHTML=renderPreview(data,esc)
      form.querySelector('.fields').scrollTop=0
      dialog.scrollTop=0
    } catch(error) {
      if(!current())return
      alert.textContent=error.message
      alert.hidden=false
      alert.scrollIntoView({block:'nearest'})
    } finally {
      el.disabled=false
      pr.readOnly=false
      if(!preview.children.length)preview.textContent='Lookup unavailable. Reopen the preview.'
    }
  }
  return {open,action}
}
