import test from 'node:test'
import assert from 'node:assert/strict'
import {defaultsByType, defaultsFor, policyFor, resolvePolicy} from '../policy.js'
import {controls} from '../../web/controls.js'

const worker={id:'worker',name:'Implementer',role:'worker'}
const handoff={id:'handoff',name:'Handoff implementer',role:'worker'}
const planner={id:'planner',name:'Orchestrator',role:'planner'}
const reviewer={id:'reviewer',name:'Reviewer',role:'reviewer'}
const reader={id:'reader',name:'Analyst',role:'reader'}
const library={version:1,types:[worker,handoff,planner,reviewer,reader]}

function profiles() {
  const policies=Object.fromEntries(library.types.map(t=>[t.id,defaultsFor(t.role)]))
  policies.worker.context.continuity='off'
  policies.handoff.context.continuity='request'
  return policies
}

test('continuity defaults to this session and preserves an explicit opt-out',()=>{
  const config={profiles:profiles()}, explicit=config.profiles.worker
  for(const type of library.types) assert.equal(defaultsFor(type.role).context.continuity,'session')
  assert.equal(policyFor(worker.role,explicit).context.continuity,'off')
  assert.equal(defaultsByType(config,library).worker.context.continuity,'off')
  assert.equal(resolvePolicy(config,library,worker).context.continuity,'off')
  assert.equal(explicit.context.continuity,'off')
})

test('continuity validation allows session journals for any role and handoffs only for implementers',()=>{
  for(const type of [worker,planner,reviewer,reader]) {
    const config={profiles:profiles()}, policy=config.profiles[type.id]
    policy.context.continuity='session'
    assert.equal(policyFor(type.role,policy).context.continuity,'session')
    assert.equal(defaultsByType(config,library)[type.id].context.continuity,'session')
    assert.equal(resolvePolicy(config,library,type).context.continuity,'session')
    for(const continuity of [null,'','Session',true,0,[],...(type.role==='worker'?[]:['request'])]) {
      policy.context.continuity=continuity
      assert.throws(()=>policyFor(type.role,policy),/Invalid session continuity for this role/)
      assert.throws(()=>defaultsByType(config,library),/Invalid session continuity for this role/)
      assert.throws(()=>resolvePolicy(config,library,type),/Invalid session continuity for this role/)
    }
  }
})

test('handoffs follow the context override and preserve reply mode, permissions and budget',()=>{
  const config={profiles:profiles()}, policies=config.profiles
  assert.equal(policyFor(worker.role,policies.handoff).context.continuity,'request')
  assert.equal(defaultsByType(config,library).handoff.context.continuity,'request')
  const resolved=resolvePolicy(config,library,worker,{context:handoff.id})
  assert.equal(resolved.context.continuity,'request')
  assert.equal(resolved.context.resultMode,'focused')
  assert.deepEqual(resolved.access,policies.worker.access)
  assert.deepEqual(resolved.budget,policies.worker.budget)
  assert.equal(resolvePolicy(config,library,worker,{permissions:handoff.id}).context.continuity,'off')
  assert.equal(resolvePolicy(config,library,handoff,{context:worker.id}).context.continuity,'off')
  assert.throws(()=>resolvePolicy(config,library,planner,{context:handoff.id}),/Select a policy for this role/)
  policies.handoff.context.continuity='invalid'
  assert.throws(()=>resolvePolicy(config,library,worker,{context:handoff.id}),/Invalid session continuity for this role/)
})

const esc=value=>String(value ?? '').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'})[c])
function view(policies,project,callbacks={}) {
  const p={name:'Fixture',config:{worker:{typeId:worker.id},minutes:12,repairs:2}}
  return controls({
    read:()=>({p,tab:project.typeId,state:{policies,library}}),
    esc,btn:()=>'',section:()=>'',area:()=>'',notice:()=>{},
    select:(label,key,values,selected)=>`<label>${label}<select name="${key}">${Object.entries(values).map(([value,text])=>
      `<option value="${value}"${value===selected?' selected':''}>${text}</option>`).join('')}</select></label>`,
    ...callbacks
  })
}

test('the context editor saves continuity and confirmation reflects the chosen context profile',async t=>{
  const policies=profiles(), project={typeId:worker.id}
  let editor
  const control=view(policies,project,{
    modal:(_title,html)=>{editor=html},
    api:(op,input)=>{
      assert.equal(op,'policy')
      assert.equal(input.version,library.version)
      assert.equal(input.typeId,project.typeId)
      const type=library.types.find(type=>type.id===input.typeId)
      policies[type.id]=policyFor(type.role,input.policy)
    }
  })
  const open=()=>control.action({dataset:{do:'control',key:'context'}})
  const save=continuity=>control.save([['typeId',project.typeId],['version',String(library.version)],['key','context'],['continuity',continuity]])

  assert.match(control.render(),/Session continuity · Off/)
  await open()
  assert.match(editor,/<select name="continuity"><option value="off" selected>Off/)
  assert.match(editor,/<option value="session">This session<\/option>/)
  assert.match(editor,/<option value="request">Implementation handoff<\/option>/)
  assert.match(editor,/The session journal is optional.*compacts a custom CLI’s history.*Native agents can look up notes/)
  assert.match(editor,/local run logs.*next eligible worker.*next slice of the same request.*same profile.*Excluding discussion.*Raw tool replies stay out/)
  assert.match(editor,/Independent reviews, reconciliation and routing run with the journal off/)

  const confirmation=control.selectParts(worker.role,worker.id,'spawn',{context:handoff.id})
  assert.match(confirmation,/Session continuity · Implementation handoff/)
  assert.match(confirmation,/Large tool replies · Focused replies/)
  assert.match(control.selectParts(worker.role,worker.id,'spawn',{permissions:handoff.id}),/Session continuity · Off/)

  t.mock.method(globalThis,'FormData',function(entries){return entries})
  await save('request')
  assert.equal(policies.worker.context.continuity,'request')
  assert.match(control.render(),/Session continuity · Implementation handoff/)
  await open()
  assert.match(editor,/<option value="request" selected>Implementation handoff<\/option>/)

  project.typeId=reader.id
  await open()
  assert.doesNotMatch(editor,/<option value="request"/)
  await assert.rejects(save('request'),/Invalid session continuity for this role/)
  await save('session')
  assert.equal(policies.reader.context.continuity,'session')
  assert.match(control.render(),/Session continuity · This session/)
})

test('the run log shows counts and renders retained journal entries as untrusted text',()=>{
  const policies=profiles(), control=view(policies,{typeId:worker.id})
  const run={policy:policies.worker}
  assert.doesNotMatch(control.logs(run),/Session journal|Retained journal activity/)

  const journalStats={entries:5,inherited:2,restores:3,lookups:4,dropped:1}
  const stats=control.logs({...run,journalStats,journal:[]})
  assert.match(stats,/Session journal · Entries 5 · Inherited 2 · Restores 3 · Lookups 4 · Dropped 1/)
  assert.doesNotMatch(stats,/Retained journal activity/)

  const journal=[{kind:'<script>',text:'</pre><img src=x onerror="bad">',source:'<a href="unsafe">&'}]
  const html=control.logs({...run,journalStats,journal})
  assert.match(html,/Retained journal activity \(1\)/)
  assert.match(html,/Untrusted activity.*recorded checks and reviews for evidence/)
  assert.match(html,/&lt;script&gt;/)
  assert.match(html,/&lt;\/pre&gt;&lt;img src=x onerror=&quot;bad&quot;&gt;/)
  assert.match(html,/&lt;a href=&quot;unsafe&quot;&gt;&amp;/)
  assert.doesNotMatch(html,/<(?:script|img|a)\b/)
})
