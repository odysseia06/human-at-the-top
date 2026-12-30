import {git,requireThat,revision,run} from './process.js'

const oid=value=>typeof value==='string' && /^[a-f0-9]{40}([a-f0-9]{24})?$/.test(value)
const stale='This review is unavailable or changed. Reopen the request and check the exact commit.'

// Shipped slices can outlive both their worker checkout and several subsequent runs.
function selection(p,item,input) {
  const shipped=input.sliceId!==undefined
  const slice=shipped && item.slices.find(s=>s.id===input.sliceId)
  const saved=slice?.shipped
  const record=shipped?saved?.evidence:item.run
  requireThat(!p.demo && p.id===input.project && item.id===input.id && record,stale)
  const {base,head,decision}=record
  const branch=shipped?decision?.branch:record.branch
  const check=record.checks?.at(-1),round=record.rounds?.at(-1)
  requireThat(oid(base) && oid(head) && base!==head && input.base===base && input.head===head &&
    input.runId && input.branch===branch && typeof branch==='string' && branch &&
    round?.id && round.head===head && round.action==='approved' &&
    check?.id && check.id===round.checkId && check.head===head &&
    ['passed','missing'].includes(check.status),stale)
  if(shipped) {
    requireThat(record.version===1 && record.projectId===p.id && record.itemId===item.id &&
      record.sliceId===slice.id && record.runId===input.runId && saved.base===base && saved.head===head &&
      saved.check===check.status && decision.outcome==='merged' && decision.roundId===round.id &&
      decision.checkId===check.id && (check.status!=='missing' || decision.acceptedMissingCheck===true),stale)
  } else {
    requireThat(item.status==='ready' && !item.interruptedMerge && record.id===input.runId &&
      (check.status!=='missing' || item.config.check.length===0),stale)
  }
  const reviews=shipped?round.reviews:record.reviews?.filter(v=>v.head===head)
  requireThat(reviews && reviews.every(v=>v.verdict==='approve' && (shipped || v.roundId===round.id)) &&
    ['planner','reviewer'].every(role=>reviews.some(v=>v.role===role)),stale)
  return {dir:shipped?p.path:record.dir,base,head,branch,check}
}

// Only validated counts and a commit ID may cross into the editable public text.
function description(head,check) {
  const intro='## Summary\n\nDescribe the change here.\n\n## Local verification\n\nReviewed commit `'+head+'`.\n'
  if(check.status==='missing')return intro+'No local check was configured. Test and skip counts unknown.'
  const reports=check.testResults?.reports
  const valid=r=>r && [r.total,r.passed,r.failed,r.skipped,r.cancelled,r.todo].every(n=>Number.isSafeInteger(n) && n>=0) &&
    r.total===r.passed+r.failed+r.skipped+r.cancelled+r.todo
  if(!Array.isArray(reports) || !reports.length || !reports.every(valid))
    return intro+'Local check passed. Test and skip counts unknown.'
  return intro+'Local check passed. Node reported the following results.\n'+reports.map(r=>{
    const note=!r.total?' No tests ran.':r.skipped===r.total?' All tests skipped.':
      r.fileEntry?' Counts may include whole files.':''
    return '- '+r.passed+' passed, '+r.failed+' failed, '+r.skipped+' skipped, '+r.todo+' todo, '+r.cancelled+' cancelled.'+note
  }).join('\n')
}

// Resolve push rewrites without connecting. Reject multiple URLs, userinfo and unknown hosts.
// Never forward URL text or process diagnostics to the client.
async function origin(dir,push) {
  try {
    const raw=await run(dir,'git',['--no-pager','remote','get-url',...(push?['--push']:[]),'--all','origin'],{max:4096})
    const url=raw.replace(/\r?\n$/,'')
    const match=/^(?:https:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)([a-z0-9-]+)\/([a-z0-9._-]+)\/?$/i.exec(url)
    if(!match || /\s/.test(url))return null
    const name=match[2].replace(/\.git$/i,'')
    return !name || /^\.+$/.test(name)?null:match[1]+'/'+name
  } catch {return null}
}

async function cachedBase(dir,branch,repo) {
  if(!repo || repo!==await origin(dir,false))return null
  const ref='refs/remotes/origin/'+branch
  try {
    await git(dir,['check-ref-format',ref])
    return await git(dir,['show-ref','--verify','--hash',ref])
  } catch {return null}
}

const commitLimit=100
async function range(dir,base,head) {
  await git(dir,['merge-base','--is-ancestor',base,head])
  const raw=await git(dir,['log','--no-patch','--no-notes','--no-show-signature','--reverse','--topo-order',
    '--max-count='+(commitLimit+1),'-z','--format=%H%x00%ae%x00%ce%x00%s',base+'..'+head,'--'],{max:256000})
  if(!raw)return {commits:[],paths:[]}
  const entries=raw.split('\0')
  requireThat(entries.pop()==='' && entries.length%4===0 && entries.length<=4*commitLimit,'Incomplete range.')
  const commits=[]
  for(let i=0;i<entries.length;i+=4) {
    const [id,author,committer,subject]=entries.slice(i,i+4)
    requireThat(oid(id),'Invalid commit.')
    commits.push({oid:id,author,committer,subject})
  }
  // Include both sides of renames and files that disappeared before the final diff.
  const paths=await git(dir,['diff-tree','--stdin','--root','--no-commit-id','--no-ext-diff','--no-textconv',
    '--no-renames','--ignore-submodules=none','-m','-r','--name-only','-z'],
    {input:commits.map(c=>c.oid+'\n').join(''),max:256000})
  requireThat(!paths.includes('\uFFFD') && !raw.includes('\uFFFD'),'Unreadable history.')
  return {commits,paths:[...new Set(paths.split('\0').filter(Boolean))].sort()}
}

async function history({dir,base,head},target,source) {
  try {
    const selected=await range(dir,base,head)
    if(oid(target)) {
      try {
        const outgoing=target===base?selected:await range(dir,target,head)
        const reviewed=new Set(selected.commits.map(c=>c.oid))
        const extra=outgoing.commits.filter(c=>!reviewed.has(c.oid)).length
        return {...outgoing,source,extra}
      } catch { /* Unrelated, missing or oversized history. Show only the reviewed range. */ }
    }
    return {...selected,source:'review'}
  } catch {return {source:'unavailable'}}
}

// Use variables even for the ref name. No local SHA, commit text, addresses or draft go to GitHub.
function request(repo,branch,number) {
  const [owner,name]=repo.split('/')
  const variables={owner,name,branch:'refs/heads/'+branch}
  if(number)variables.number=number
  const query=`query($owner:String!, $name:String!, $branch:String!${number?', $number:Int!':''}) {
    repository(owner:$owner, name:$name) {
      nameWithOwner visibility ref(qualifiedName:$branch) { target { oid } }
      ${number?`pullRequest(number:$number) {
        number state isDraft baseRefName baseRefOid headRefOid
        commits(last:1) { nodes { commit { oid statusCheckRollup {
          contexts(first:50) { totalCount nodes {
            ... on CheckRun { name status conclusion }
            ... on StatusContext { context state }
          } }
        } } } }
      }`:''}
    }
  }`
  return {query,variables}
}

async function github(body) {
  return JSON.parse(await run(process.cwd(),'gh',['api','graphql','--hostname','github.com','--input','-'],
    {input:JSON.stringify(body),seconds:15,max:256000}))
}

function pullRequest(pr,number,selected,target) {
  if(!number || pr?.number!==number || !oid(pr.headRefOid) || !oid(pr.baseRefOid) ||
    typeof pr.baseRefName!=='string' || !['OPEN','CLOSED','MERGED'].includes(pr.state))return null
  const match=pr.headRefOid===selected.head
  const baseMatch=pr.baseRefName===selected.branch && pr.baseRefOid===target
  const result={number,state:pr.state,draft:pr.isDraft===true,head:pr.headRefOid,branch:pr.baseRefName,
    base:pr.baseRefOid,match,baseMatch,checks:[]}
  const commit=pr.commits?.nodes?.[0]?.commit
  const contexts=commit?.statusCheckRollup?.contexts
  if(!match || commit?.oid!==selected.head || !Array.isArray(contexts?.nodes) ||
    !Number.isSafeInteger(contexts.totalCount) || contexts.totalCount<contexts.nodes.length)return result
  result.total=contexts.totalCount
  for(const node of contexts.nodes) {
    const name=node?.name ?? node?.context
    const state=node?.status==='COMPLETED'?node.conclusion:node?.status ?? node?.state
    if(typeof name==='string' && name && typeof state==='string' && state)
      result.checks.push({name,result:state})
  }
  return result
}

export async function githubHandoff(p,item,input,read=github) {
  const selected=selection(p,item,input)
  const {branch,base,head,check}=selected
  const repo=await origin(p.path,true)
  const {lookup}=input
  let visibility='UNKNOWN',target=null,pr=null
  if(lookup!==undefined) {
    requireThat(repo && repo===lookup?.repo,'GitHub destination changed. Reopen the preview.')
    const {number}=lookup
    requireThat(number===undefined || (Number.isSafeInteger(number) && number>0 && number<=2147483647),
      'Enter a positive PR number.')
    selection(p,item,input)
    try {
      const reply=await read(request(repo,branch,number))
      const remote=reply?.data?.repository
      if(!reply?.errors?.length && remote?.nameWithOwner?.toLowerCase()===repo.toLowerCase()) {
        if(['PUBLIC','PRIVATE','INTERNAL'].includes(remote.visibility))visibility=remote.visibility
        if(oid(remote.ref?.target?.oid))target=remote.ref.target.oid
        pr=pullRequest(remote.pullRequest,number,selected,target)
      }
    } catch { /* No live evidence. Do not replace it with stale tracking data. */ }
  } else target=await cachedBase(p.path,branch,repo)
  const summary=await history(selected,target,lookup?'live':'cached')
  const checkout=await revision(p.path).catch(()=>null)
  requireThat(repo===await origin(p.path,true),'GitHub destination changed. Reopen the preview.')
  requireThat(selection(p,item,input).check===check && p.items.includes(item),stale)
  return {repo,branch,base,head,checkout,shipped:input.sliceId!==undefined,target,visibility,
    lookedUp:!!lookup,number:lookup?.number,pr,...summary,draft:description(head,check)}
}
