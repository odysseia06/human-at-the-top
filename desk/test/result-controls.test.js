import test from 'node:test'
import assert from 'node:assert/strict'
import {defaultsByType, defaultsFor, policyFor, resolvePolicy} from '../policy.js'
import {controls} from '../../web/controls.js'

const reader={id:'reader',name:'Analyst',role:'reader'}
const scanning={id:'scanning',name:'Scanning analyst',role:'reader'}
const ranking={id:'ranking',name:'Ranking analyst',role:'reader'}
const library={version:1,types:[reader,scanning,ranking]}

function profiles() {
  const legacy=defaultsFor('reader'), searchable=defaultsFor('reader'), indexed=defaultsFor('reader')
  delete legacy.context.resultMode
  searchable.context.resultMode='searchable'
  indexed.context.resultMode='indexed'
  return {reader:legacy,scanning:searchable,ranking:indexed}
}

test('tool reply mode validates strictly and follows the context profile',()=>{
  const config={profiles:profiles()}
  const legacy=config.profiles.reader
  assert.equal(defaultsFor('reader').context.resultMode,'inline')
  assert.equal(policyFor('reader',legacy).context.resultMode,'inline')
  assert.equal(policyFor('reader',config.profiles.ranking).context.resultMode,'indexed')
  assert.equal(defaultsByType(config,library).reader.context.resultMode,'inline')
  assert.equal(defaultsByType(config,library).ranking.context.resultMode,'indexed')
  assert.equal(resolvePolicy(config,library,reader).context.resultMode,'inline')
  assert.equal(resolvePolicy(config,library,reader,{context:scanning.id}).context.resultMode,'searchable')
  assert.equal(resolvePolicy(config,library,reader,{permissions:scanning.id}).context.resultMode,'inline')
  assert.equal(resolvePolicy(config,library,scanning).context.resultMode,'searchable')
  assert.equal(resolvePolicy(config,library,scanning,{context:reader.id}).context.resultMode,'inline')
  assert.equal(resolvePolicy(config,library,reader,{context:ranking.id}).context.resultMode,'indexed')
  assert.equal(resolvePolicy(config,library,reader,{permissions:ranking.id}).context.resultMode,'inline')
  assert.equal(Object.hasOwn(legacy.context,'resultMode'),false)
  for(const resultMode of [null,'','Searchable',true,0,[]]) {
    assert.throws(()=>policyFor('reader',{...legacy,context:{...legacy.context,resultMode}}),/Invalid tool reply mode/)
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

test('context editor saves its selection from a legacy profile and confirmation shows the override',async t=>{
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
  assert.match(editor,/Searchable excerpts to keep long HATT replies in memory/)
  assert.match(editor,/Ranked search finds matches across replies and files the agent chooses within its scope/)
  assert.match(editor,/temporary index can use disk space and is deleted when the session ends/)
  assert.match(control.selectParts(reader.role,reader.id,'spawn',{context:scanning.id}),/Large tool replies · Searchable excerpts/)
  assert.match(control.selectParts(reader.role,reader.id,'spawn',{context:ranking.id}),/Large tool replies · Ranked search/)

  t.mock.method(globalThis,'FormData',function(entries){return entries})
  await control.save([['typeId',reader.id],['version',String(library.version)],['key','context'],['resultMode','indexed']])
  assert.equal(policies.reader.context.resultMode,'indexed')
  assert.match(control.render(),/Large tool replies · Ranked search/)
  await control.action({dataset:{do:'control',key:'context'}})
  assert.match(editor,/<option value="indexed" selected>Ranked search<\/option>/)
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
})
