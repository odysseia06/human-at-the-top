import test from 'node:test'
import assert from 'node:assert/strict'
import {defaultsByType, defaultsFor, policyFor, resolvePolicy} from '../policy.js'
import {controls} from '../../web/controls.js'

const reader={id:'reader',name:'Analyst',role:'reader'}
const scanning={id:'scanning',name:'Scanning analyst',role:'reader'}
const ranking={id:'ranking',name:'Ranking analyst',role:'reader'}
const focusing={id:'focusing',name:'Focusing analyst',role:'reader'}
const library={version:1,types:[reader,scanning,ranking,focusing]}

function profiles() {
  const inline=defaultsFor('reader'), searchable=defaultsFor('reader'), indexed=defaultsFor('reader'), focused=defaultsFor('reader')
  inline.context.resultMode='inline'
  inline.access.analyze='deny'
  searchable.context.resultMode='searchable'
  indexed.context.resultMode='indexed'
  focused.context.resultMode='focused'
  focused.access.analyze='ask'
  return {reader:inline,scanning:searchable,ranking:indexed,focusing:focused}
}

test('new profiles and omitted options resolve to the same context and permissions',()=>{
  for(const role of ['reader','worker','reviewer','planner']) {
    const type={id:role,role},lib={types:[type]}
    const fresh=defaultsFor(role)
    assert.equal(fresh.context.resultMode,'focused')
    assert.equal(fresh.context.continuity,'session')
    assert.equal(fresh.access.analyze,'ask')
    const partial=structuredClone(fresh)
    delete partial.context.resultMode
    delete partial.context.continuity
    delete partial.access.analyze
    assert.deepEqual(policyFor(role,partial),fresh)
    for(const config of [{},{profiles:{[role]:partial}}]) {
      assert.deepEqual(defaultsByType(config,lib)[role],fresh)
      assert.deepEqual(resolvePolicy(config,lib,type),fresh)
    }
  }
})

test('tool reply mode validates strictly and follows the context profile',()=>{
  const config={profiles:profiles()}
  const explicit=config.profiles.reader
  assert.equal(policyFor('reader',explicit).context.resultMode,'inline')
  assert.equal(policyFor('reader',config.profiles.ranking).context.resultMode,'indexed')
  assert.equal(policyFor('reader',config.profiles.focusing).context.resultMode,'focused')
  assert.equal(defaultsByType(config,library).reader.context.resultMode,'inline')
  assert.equal(defaultsByType(config,library).ranking.context.resultMode,'indexed')
  assert.equal(resolvePolicy(config,library,reader).context.resultMode,'inline')
  assert.equal(resolvePolicy(config,library,reader,{context:scanning.id}).context.resultMode,'searchable')
  assert.equal(resolvePolicy(config,library,reader,{permissions:scanning.id}).context.resultMode,'inline')
  assert.equal(resolvePolicy(config,library,scanning).context.resultMode,'searchable')
  assert.equal(resolvePolicy(config,library,scanning,{context:reader.id}).context.resultMode,'inline')
  assert.equal(resolvePolicy(config,library,reader,{context:ranking.id}).context.resultMode,'indexed')
  assert.equal(resolvePolicy(config,library,reader,{permissions:ranking.id}).context.resultMode,'inline')
  assert.equal(resolvePolicy(config,library,reader,{context:focusing.id}).context.resultMode,'focused')
  assert.equal(explicit.context.resultMode,'inline')
  for(const resultMode of [null,'','Searchable',true,0,[]]) {
    assert.throws(()=>policyFor('reader',{...explicit,context:{...explicit.context,resultMode}}),/Invalid tool reply mode/)
  }
})

test('data script permission is independent of the context mode and preserves explicit denial',()=>{
  const config={profiles:profiles()}
  const explicit=config.profiles.reader
  assert.equal(policyFor('reader',explicit).access.analyze,'deny')
  assert.equal(defaultsByType(config,library).reader.access.analyze,'deny')
  assert.equal(defaultsByType(config,library).focusing.access.analyze,'ask')
  assert.equal(resolvePolicy(config,library,reader).access.analyze,'deny')
  assert.equal(resolvePolicy(config,library,reader,{context:focusing.id}).access.analyze,'deny')
  const run=resolvePolicy(config,library,reader,{permissions:focusing.id})
  assert.equal(run.access.analyze,'ask')
  assert.equal(run.context.resultMode,'inline')
  assert.equal(resolvePolicy(config,library,focusing,{permissions:reader.id}).access.analyze,'deny')
  assert.equal(explicit.access.analyze,'deny')

  for(const role of ['reader','planner','worker','reviewer']) {
    const policy=defaultsFor(role)
    assert.equal(policy.access.analyze,'ask')
    for(const permission of ['ask','allow']) {
      policy.access.analyze=permission
      assert.equal(policyFor(role,policy).access.analyze,permission)
    }
  }
  for(const analyze of [null,'','Allow',true,0,[]]) {
    assert.throws(()=>policyFor('reader',{...explicit,access:{...explicit.access,analyze}}),/Invalid analyze permission/)
  }
})

function view(policies,callbacks={}) {
  const p={name:'Fixture',config:{worker:{typeId:reader.id},minutes:12,repairs:2}}
  return controls({
    read:()=>({p,state:{policies,library}}),
    esc:String,btn:()=>'',section:()=>'',area:()=>'',notice:()=>{},
    select:(label,key,values,selected)=>`<label>${label}<select name="${key}">${Object.entries(values).map(([value,text])=>
      `<option value="${value}"${value===selected?' selected':''}>${text}</option>`).join('')}</select></label>`,
    ...callbacks
  })
}

test('context editor saves its selection from an inline profile and confirmation shows the override',async t=>{
  const policies=profiles()
  let editor
  const control=view(policies,{
    modal:(_title,html)=>{editor=html},
    api:(op,input)=>{
      assert.equal(op,'policy')
      assert.equal(input.version,library.version)
      assert.equal(input.typeId,reader.id)
      policies.reader=policyFor(reader.role,input.policy)
    }
  })
  assert.match(control.render(),/Large tool replies · Inline/)
  await control.action({dataset:{do:'control',key:'context'}})
  assert.match(editor,/<select name="resultMode"><option value="inline" selected>Inline/)
  assert.match(editor,/<option value="indexed">Ranked search<\/option>/)
  assert.match(editor,/<option value="focused">Focused replies<\/option>/)
  assert.match(editor,/Searchable excerpts to keep long HATT replies in memory/)
  assert.match(editor,/Ranked search finds matches across replies and files the agent chooses within its scope/)
  assert.match(editor,/temporary index can use disk space and is deleted when the session ends/)
  assert.match(editor,/automatic relevant snippets.*batch permitted commands/)
  assert.match(control.selectParts(reader.role,reader.id,'spawn',{context:scanning.id}),/Large tool replies · Searchable excerpts/)
  assert.match(control.selectParts(reader.role,reader.id,'spawn',{context:ranking.id}),/Large tool replies · Ranked search/)

  t.mock.method(globalThis,'FormData',function(entries){return entries})
  await control.save([['typeId',reader.id],['version',String(library.version)],['key','context'],['resultMode','focused']])
  assert.equal(policies.reader.context.resultMode,'focused')
  assert.equal(policies.reader.access.analyze,'deny')
  assert.match(control.render(),/Large tool replies · Focused replies/)
  await control.action({dataset:{do:'control',key:'context'}})
  assert.match(editor,/<option value="focused" selected>Focused replies<\/option>/)
})

test('permission editor and run confirmation explain when data scripts are available',async t=>{
  const policies=profiles()
  let editor
  const control=view(policies,{
    modal:(_title,html)=>{editor=html},
    api:(op,input)=>{
      assert.equal(op,'policy')
      policies.reader=policyFor(reader.role,input.policy)
    }
  })
  await control.action({dataset:{do:'control',key:'permissions'}})
  assert.match(editor,/Run data scripts<select name="analyze">.*<option value="deny" selected>Deny/)
  assert.match(editor,/requires Focused replies.*one scoped UTF-8 file or saved text.*fresh offline sandbox or Docker workspace.*No project mount or host fallback/)
  t.mock.method(globalThis,'FormData',function(entries){return entries})
  await control.save([['typeId',reader.id],['version',String(library.version)],['key','permissions'],['analyze','allow']])
  assert.equal(policies.reader.access.analyze,'allow')
  assert.equal(policies.reader.context.resultMode,'inline')
  const confirmation=control.selectParts(reader.role,reader.id,'spawn')
  assert.match(confirmation,/Run data scripts allow/)
  assert.match(confirmation,/Run data scripts requires Focused replies/)
  const enabled=control.selectParts(reader.role,reader.id,'spawn',{context:focusing.id,permissions:focusing.id})
  assert.match(enabled,/Run data scripts ask me/)
  assert.match(enabled,/Large tool replies · Focused replies/)
  assert.match(enabled,/fresh offline sandbox or Docker workspace.*No project mount or host fallback/)
})

test('run log shows measured bytes for excerpted replies and their lookups',()=>{
  const policies=profiles(), control=view(policies)
  const run={policy:policies.scanning}
  assert.doesNotMatch(control.logs(run),/Searchable tool replies/)
  const resultStats={saved:2,lookups:0,storedBytes:10000,previewBytes:800,lookupBytes:0}
  const html=control.logs({...run,resultStats})
  assert.match(html,/Excerpted 2 · Lookups 0/)
  assert.match(html,/Bytes · Stored 10,000 · Previews 800 · Lookup replies 0/)
  assert.doesNotMatch(html,/ranked|Indexed|Skipped/)
})

test('run log includes ranked lookups within the total and counts indexed content separately from excerpts',()=>{
  const policies=profiles(), control=view(policies)
  const resultStats={saved:2,lookups:5,storedBytes:10000,previewBytes:800,lookupBytes:400,ranked:3,indexed:6,indexedBytes:12000,skipped:0}
  const html=control.logs({policy:policies.ranking,resultStats})
  assert.match(html,/Ranked search · Excerpted 2 · Lookups 5 \(3 ranked\) · Indexed 6 · Skipped 0/)
  assert.match(html,/Bytes · Excerpt originals 10,000 · Previews 800 · Lookup replies 400 · Indexed 12,000/)
  assert.doesNotMatch(html,/Previews with relevant snippets/)
  const focused=control.logs({policy:policies.focusing,resultStats:{...resultStats,focused:1}})
  assert.match(focused,/Focused replies · Excerpted 2 · Lookups 5 \(3 ranked\) · Indexed 6 · Skipped 0 · Previews with relevant snippets 1/)
  assert.match(focused,/Bytes · Excerpt originals 10,000/)
})
