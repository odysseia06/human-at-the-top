import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync,rmSync,writeFileSync,unlinkSync} from 'node:fs'
import {tmpdir} from 'node:os'
import path from 'node:path'
import {git,revision} from '../process.js'
import {captureShipment} from '../shipment.js'
import {githubHandoff} from '../github-handoff.js'
import {renderPreview} from '../../web/github-handoff.js'

const repo='owner/project', remote='git@github.com:owner/project.git'
const lookup={repo,number:42}
async function fixture(t) {
  const dir=mkdtempSync(path.join(tmpdir(),'hatt-handoff-'))
  t.after(()=>rmSync(dir,{recursive:true,force:true}))
  const command=(...args)=>git(dir,args)
  await command('init','-q','-b','main')
  await command('remote','add','origin',remote)
  async function commit(subject) {
    await command('add','-A')
    await command('-c','user.name=Fixture','-c','user.email=writer@example.invalid','commit','--allow-empty',
      '--author=Author <author@example.invalid>','-qm',subject)
    return revision(dir)
  }
  const start=await commit('Initial')
  await command('update-ref','refs/remotes/origin/main',start)
  writeFileSync(path.join(dir,'removed name'),'private')
  const base=await commit('Earlier')
  unlinkSync(path.join(dir,'removed name'))
  writeFileSync(path.join(dir,'now'),'content')
  const head=await commit('<private-subject>')
  const report={passed:5,failed:0,skipped:2,todo:1,cancelled:0,total:8,names:[{name:'private test'}]}
  const check={id:'check',status:'passed',head,output:'private log',testResults:{reports:[report]}}
  const round={id:'round',head,checkId:check.id,action:'approved'}
  const reviews=['planner','reviewer'].map(role=>({head,roundId:round.id,role,verdict:'approve'}))
  const run={dir,id:'run',base,head,branch:'main',rounds:[round],checks:[check],reviews}
  const slice={id:'slice',title:'private slice'}
  const item={id:1,status:'ready',run,title:'private title',slices:[slice],config:{check:['node']}}
  const project={id:'project',items:[item],path:dir}
  const input={project:project.id,id:item.id,runId:run.id,base,head,branch:run.branch}
  const view=(data={},read=()=>{assert.fail('Unexpected GitHub call')})=>
    githubHandoff(project,item,{...input,...data},read)
  const ship=()=>{
    slice.shipped={head,base,check:check.status,time:'2026-12-30'}
    captureShipment(project,item,slice)
    item.status='shipped'
    item.run=null
    input.sliceId=slice.id
    return slice.shipped.evidence
  }
  const pr={number:42,state:'OPEN',headRefOid:head,baseRefOid:base,baseRefName:'main',commits:{nodes:[{
    commit:{oid:head,statusCheckRollup:{contexts:{totalCount:2,nodes:[
      {name:'<build>',status:'COMPLETED',conclusion:'FAILURE'},{context:'external',state:'PENDING'}
    ]}}}
  }]}}
  const response=()=>({data:{repository:{nameWithOwner:repo,visibility:'PUBLIC',ref:{target:{oid:base}},pullRequest:pr}}})
  return {dir,base,head,start,view,command,check,ship,item,run,pr,response,commit}
}

test('offline preview includes earlier history, both addresses and paths removed before the reviewed head',async t=>{
  const {view,head,base,dir}=await fixture(t)
  const before=await revision(dir)
  const data=await view()
  assert.equal(data.repo,repo)
  assert.equal(data.visibility,'UNKNOWN')
  assert.equal(data.source,'cached')
  assert.equal(data.extra,1)
  assert.deepEqual(data.commits.map(c=>c.oid),[base,head])
  assert.equal(data.commits[0].author,'author@example.invalid')
  assert.equal(data.commits[0].committer,'writer@example.invalid')
  assert.deepEqual(data.paths,['now','removed name'])
  assert.match(data.draft,new RegExp(head))
  assert.match(data.draft,/5 passed.*2 skipped.*1 todo/)
  assert.doesNotMatch(data.draft,/private|@|removed name|owner\/project/)
  assert.equal(await revision(dir),before)
})

test('archived slice uses immutable evidence after the project and request move on',async t=>{
  const {ship,check,commit,view,head}=await fixture(t)
  const evidence=ship()
  check.testResults.reports[0].passed=600
  await commit('Later')
  const data=await view()
  assert.equal(data.head,head)
  assert.notEqual(data.checkout,head)
  assert.match(data.draft,/5 passed/)
  assert.equal(data.commits.at(-1).oid,head)
  evidence.decision.checkId='wrong'
  await assert.rejects(view(),/review/i)
})

test('stale identity, check, review and branch cannot start a lookup',async t=>{
  const {view,run,check}=await fixture(t)
  let calls=0
  const read=()=>calls++
  for(const changed of [{runId:'other'},{base:run.head},{branch:'other'},{head:run.base},{sliceId:'unknown'}])
    await assert.rejects(view({...changed,lookup},read))
  check.head=run.base
  await assert.rejects(view({lookup},read))
  check.head=run.head
  run.reviews.pop()
  await assert.rejects(view({lookup},read))
  assert.equal(calls,0)
})

test('missing, clipped and malformed reports cannot invent tests or leak output',async t=>{
  const {check,item,view}=await fixture(t)
  const saved=check.testResults
  check.testResults={unknown:'truncated'}
  assert.match((await view()).draft,/unknown/)
  check.testResults=saved
  check.testResults.reports[0].passed='private'
  assert.match((await view()).draft,/unknown/)
  check.status='missing'
  item.config.check=[]
  assert.match((await view()).draft,/No local check/)
})

test('ambiguous and credential-bearing destinations are withheld, including diagnostics',async t=>{
  const {view,command}=await fixture(t)
  for(const url of ['https://private@github.com/owner/project','https://github.com.evil/owner/project',
    'https://github.com/owner/../project','ssh://git@github.com/owner/project?private','/private']){
    await command('remote','set-url','origin',url)
    const data=await view()
    assert.equal(data.repo,null)
    assert.equal(data.source,'review')
    assert.doesNotMatch(JSON.stringify(data),/private@|\.evil|\/private/)
  }
  await command('remote','set-url','origin','ssh://git@github.com/owner/project.git')
  assert.equal((await view()).repo,repo)
  await command('remote','set-url','--add','--push','origin',remote)
  await command('remote','set-url','--add','--push','origin','https://github.com/test/other')
  assert.equal((await view()).repo,null)
})

test('a push-only override never borrows a fetch base or sends an old selection',async t=>{
  const {view,command}=await fixture(t)
  await command('remote','set-url','--push','origin','https://github.com/owner/other.git')
  const data=await view()
  assert.equal(data.repo,'owner/other')
  assert.equal(data.source,'review')
  await assert.rejects(view({lookup}),/destination/i)
})

test('explicit lookup sends only the selected GitHub coordinates and checks the PR commit',async t=>{
  const {view,response,head}=await fixture(t)
  let calls=0
  const data=await view({lookup},request=>{
    calls++
    assert.match(request.query,/^query/)
    assert.deepEqual(request.variables,{owner:'owner',name:'project',branch:'refs/heads/main',number:42})
    return response()
  })
  assert.equal(calls,1)
  assert.equal(data.source,'live')
  assert.equal(data.visibility,'PUBLIC')
  assert.equal(data.extra,0)
  assert.deepEqual(data.commits.map(c=>c.oid),[head])
  assert.equal(data.pr.match,true)
  assert.deepEqual(data.pr.checks,[{name:'<build>',result:'FAILURE'},{name:'external',result:'PENDING'}])
  const html=renderPreview(data,s=>String(s).replaceAll('<','&lt;'))
  assert.match(html,/FAILURE/)
  assert.doesNotMatch(html,/<build>|<private-subject>/)
})

test('a changed head, wrong base or incomplete CI cannot stand in for the reviewed checks',async t=>{
  const {view,response,pr,base,head}=await fixture(t)
  pr.headRefOid=base
  let data=await view({lookup},response)
  assert.equal(data.pr.match,false)
  assert.deepEqual(data.pr.checks,[])
  assert.match(renderPreview(data,String),/head changed/i)
  pr.headRefOid=head
  pr.baseRefName='release'
  pr.commits.nodes[0].commit.statusCheckRollup.contexts.totalCount=100
  data=await view({lookup},response)
  assert.equal(data.pr.baseMatch,false)
  assert.match(renderPreview(data,String),/2 of 100/)
  pr.commits.nodes[0].commit.statusCheckRollup=null
  assert.match(renderPreview(await view({lookup},response),String),/CI unavailable/)
})

test('GitHub failure, wrong repository or number, and unknown live base remain explicit',async t=>{
  const {view,response,pr}=await fixture(t)
  for(const number of ['--help',-1,0,1.5,2**32])await assert.rejects(view({lookup:{repo,number}}))
  const bad=response()
  bad.data.repository.nameWithOwner='other/repo'
  for(const read of [()=>bad,()=>{throw Error('private diagnostic')}]){
    const data=await view({lookup},read)
    assert.equal(data.visibility,'UNKNOWN')
    assert.equal(data.source,'review')
    assert.equal(data.pr,null)
    assert.doesNotMatch(JSON.stringify(data),/private diagnostic/)
  }
  pr.number=45
  assert.equal((await view({lookup},response)).pr,null)
  const moved=response()
  moved.data.repository.ref.target.oid='1'.repeat(40)
  const data=await view({lookup:{repo}},()=>moved)
  assert.equal(data.source,'review')
  assert.equal(data.visibility,'PUBLIC')
  assert.equal(data.pr,null)
})

test('discard delayed reads when the selected run or destination changed',async t=>{
  const {view,item,response,command}=await fixture(t)
  await assert.rejects(view({lookup},()=>{item.status='blocked';return response()}),/review/i)
  item.status='ready'
  await assert.rejects(view({lookup},async()=>{
    await command('remote','remove','origin')
    return response()
  }),/destination/i)
})

test('a visibility-only refresh omits PR fields and cannot treat an earlier commit’s CI as current',async t=>{
  const {view,response,pr,base,head}=await fixture(t)
  let sent
  const result=await view({lookup:{repo}},request=>{
    sent=request
    const data=response()
    data.data.repository.ref.target.oid=head
    return data
  })
  assert.doesNotMatch(JSON.stringify(sent),/pullRequest|number|private|@/)
  assert.equal(result.pr,null)
  assert.equal(result.source,'live')
  assert.deepEqual(result.commits,[])
  pr.commits.nodes[0].commit.oid=base
  const different=await view({lookup},response)
  assert.equal(different.pr.match,true)
  assert.deepEqual(different.pr.checks,[])
  assert.match(renderPreview(different,String),/CI unavailable/)
})

test('missing local history leaves review evidence intact and a failed check blocks preview',async t=>{
  const {run,check,view}=await fixture(t)
  run.dir=path.join(run.dir,'missing-worker')
  const data=await view()
  assert.equal(data.source,'unavailable')
  assert.equal(data.commits,undefined)
  assert.match(data.draft,/2 skipped/)
  check.status='failed'
  await assert.rejects(view(),/review/i)
})

test('shortened logs retain complete reports, including zero, all-skipped and file-level counts',async t=>{
  const {check,view}=await fixture(t)
  const empty={total:0,passed:0,failed:0,cancelled:0,skipped:0,todo:0}
  check.outputTruncated=true
  check.testResults.reports=[empty,{...empty,total:2,skipped:2},{...empty,total:1,passed:1,fileEntry:true}]
  const {draft}=await view()
  assert.match(draft,/No tests ran/)
  assert.match(draft,/2 skipped.*All tests skipped/)
  assert.match(draft,/whole files/)
  assert.doesNotMatch(draft,/private/)
})
