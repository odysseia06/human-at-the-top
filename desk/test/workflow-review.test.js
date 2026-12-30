import test from 'node:test'
import assert from 'node:assert/strict'
import {workflowReview} from '../workflow-review.js'
import {corrections} from '../corrections.js'
import {createOverview,revisionReasons} from '../../web/overview.js'

const now=Date.UTC(2026,3,8,12)
const start=now-7*86400000
const decision=(roundId,reason,time=now-1)=>({
  role:'owner',time:new Date(time).toISOString(),text:'private guidance',
  revision:{roundId,workerId:42,reason}
})
const item=(id,...events)=>({id,title:'private title',details:'private details',events})
const project=(id,...items)=>({id,items,demo:false})
const examples=()=>[
  project('alpha',item(1,decision('a','missed',start),decision('b','missed',now-2),decision('b','missed',now-2)),
    item(2,decision('c','explore')))
]

test('counts revisions by round and affected requests by project and request number',()=>{
  const result=workflowReview(examples(),{},now)
  assert.equal(result.decisions,3)
  assert.equal(result.requests,2)
  assert.deepEqual(result.counts.missed,{decisions:2,requests:1})
  assert.deepEqual(result.counts.explore,{decisions:1,requests:1})
  assert.deepEqual(result.references.map(r=>r.roundId),['c','b','a'])
  assert.deepEqual(result.references[0],{project:'alpha',itemId:2,roundId:'c',workerId:42,time:now-1,reason:'explore'})
  const more=[...examples(),project('beta',item(1,decision('a','missed'),decision('d','scope')))]
  const both=workflowReview(more,{},now)
  assert.equal(both.requests,3)
  assert.deepEqual(both.counts.missed,{decisions:3,requests:2})
  assert.deepEqual(both.counts.scope,{decisions:1,requests:1})
  assert.deepEqual(workflowReview(more,{scope:'alpha'},now),result)
})

test('uses a rolling seven-day window and counts only structured owner revisions',()=>{
  const projectData=project('alpha',item(1,
    decision('old','scope',start-1),decision('first','unspecified',start),
    decision('last','regression'),decision('future','scope',now),
    {...decision('bad','scope'),time:'invalid'},
    {...decision('auto','scope'),role:'worker'},
    {role:'owner',text:'Requested a revision of the reviewed patch.',time:new Date(now-1).toISOString()},
    decision('','missed')))
  const result=workflowReview([projectData],{},now)
  assert.equal(result.from,start)
  assert.equal(result.until,now)
  assert.equal(result.decisions,2)
  assert.equal(result.requests,1)
  assert.deepEqual(result.counts.unspecified,{decisions:1,requests:1})
  assert.deepEqual(result.counts.regression,{decisions:1,requests:1})
  assert.deepEqual(result.counts.mixed,{decisions:0,requests:0})
  assert.equal(workflowReview([projectData],{},now+7*86400000).decisions,1)
  assert.equal(workflowReview([projectData],{},now+7*86400000+1).decisions,0)
})

test('keeps samples separate and returns no data for an unknown or mismatched project',()=>{
  const sample={...project('sample',item(1,decision('a','mixed'))),demo:true}
  const all=[...examples(),sample]
  assert.deepEqual(workflowReview(all,{},now),workflowReview(examples(),{},now))
  assert.equal(workflowReview(all,{scope:'sample',demo:true},now).counts.mixed.decisions,1)
  for(const options of [{scope:'sample'},{scope:'missing'},{demo:true,scope:'alpha'}])
    assert.deepEqual(workflowReview(all,options,now),workflowReview([],{},now))
})

test('never reads discussion or returns guidance, notes or unrecognized reason text',()=>{
  const event=decision('id','private reason')
  event.revision.note='private note'
  Object.defineProperty(event,'text',{get(){throw Error('Read discussion')}})
  const result=workflowReview([project('alpha',item(1,event))],{},now)
  assert.equal(result.counts.unspecified.decisions,1)
  assert.doesNotMatch(JSON.stringify(result),/private/)
})

function learningView(projects,beforeReview=()=>{},imports=[]) {
  const api=async (action,options)=>{
    if(action==='learning')return {groups:[],pairs:[],total:0}
    if(action==='importedSessions')return imports
    if(action==='workflowTrials')return {history:[],active:null,busy:false}
    if(action==='corrections')return corrections({projects},options)
    assert.equal(action,'workflowReview')
    await beforeReview(options)
    return workflowReview(projects,options,now)
  }
  const view=createOverview({
    api,read:()=>({state:{projects:projects.map(p=>({name:p.id,...p}))}}),
    refresh:()=>view.load('learning'),heading:text=>text,nav:()=>'',btn:(_,text)=>text,
    section:(text,extra='')=>text+extra,empty:text=>text,
    select:(label,key,options,value)=>label+' '+options[value],
    esc:String,when:time=>new Date(Date.parse(time)).toISOString()
  })
  return view
}

test('Learning shows reason counts and links once to each affected request, independent of comparison filters',async ()=>{
  const view=learningView(examples())
  await view.load('learning')
  await view.change({name:'learn-phase',value:'review'})
  const html=view.learning()
  assert.match(html,/Owner revisions in the last 7 days/)
  assert.match(html,/3 revisions across 2 requests/)
  assert.match(html,/All revisions labeled/)
  assert.ok(html.includes(new Date(now-1).toISOString()))
  assert.match(html,/Missed requirement/)
  assert.match(html,/Exploring an alternative/)
  assert.deepEqual([...html.matchAll(/data-id="alpha" data-route="item\/(\d+)\/activity"/g)].map(m=>m[1]),['2','1'])
  assert.ok(html.indexOf('Owner revisions')<html.indexOf('Technology'))
  assert.doesNotMatch(html,/private/)
  assert.deepEqual(Object.keys(revisionReasons).sort(),Object.keys(workflowReview([],{},now).counts).sort())
})

test('Learning shows empty coverage, marks sample results and resets them on project change',async ()=>{
  const view=learningView([{...project('sample',item(1,decision('a','unspecified'))),demo:true},project('empty')])
  await view.load('learning')
  assert.match(view.learning(),/Export review/)
  assert.match(view.learning(),/No owner revisions recorded in this period/)
  assert.match(view.learning(),/unclassified/)
  await view.change({name:'learnScope',value:'sample'})
  assert.doesNotMatch(view.learning(),/Export review/)
  assert.match(view.learning(),/Daybook is simulated/)
  assert.match(view.learning(),/1 revision across 1 request\b/)
  assert.match(view.learning(),/1 without a reason/)
  assert.match(view.learning(),/data-id="sample" data-route="item\/1\/activity"/)
  await view.change({name:'learnScope',value:'empty'})
  assert.doesNotMatch(view.learning(),/Export review|Daybook is simulated|data-id="sample"/)
})

test('a failed scope change never displays sample counts under the real-project selection',async ()=>{
  const sample={...project('sample',item(1,decision('a','mixed'))),demo:true}
  const view=learningView([sample,...examples()],({scope})=>{
    if(!scope)throw Error('No response')
  })
  await view.change({name:'learnScope',value:'sample'})
  const control={name:'learnScope',value:''}
  const changing=view.change(control)
  assert.equal(control.value,'sample')
  await assert.rejects(changing,/No response/)
  assert.equal(control.disabled,false)
  assert.equal(control.value,'sample')
  assert.match(view.learning(),/Projects sample · Sample/)
  assert.doesNotMatch(view.learning(),/All real projects/)
  await view.change({name:'learnScope',value:'alpha'})
  assert.match(view.learning(),/Projects alpha/)
  assert.doesNotMatch(view.learning(),/Daybook is simulated/)
})

test('a late response cannot replace a more recent project selection',async ()=>{
  const pending=Promise.withResolvers()
  const view=learningView([...examples(),project('beta')],({scope})=>scope==='alpha'?pending.promise:null)
  await view.load('learning')
  const old=view.change({name:'learnScope',value:'alpha'})
  await view.change({name:'learnScope',value:'beta'})
  pending.resolve()
  await old
  assert.match(view.learning(),/Projects beta/)
  assert.doesNotMatch(view.learning(),/data-id="alpha"/)
})

test('Learning distinguishes projects with identical names and request numbers without showing paths',async ()=>{
  const projects=['alpha','beta'].map(id=>({
    ...project(id,item(1,decision('r','scope'))),name:'Calendar',path:'private/'+id
  }))
  const view=learningView(projects)
  await view.load('learning')
  const links=[...view.learning().matchAll(/<b>(Calendar[^<]+)<\/b>/g)].map(m=>m[1])
  assert.equal(new Set(links).size,2)
  for(const [i,p] of projects.entries()){
    await view.change({name:'learnScope',value:p.id})
    const html=view.learning()
    assert.ok(html.includes('Projects '+links[i].split(' #')[0]))
    assert.doesNotMatch(html,/private/)
  }
})

test('Learning expires a quiet week when the oldest included decision leaves the window',async ()=>{
  const view=learningView(examples())
  await view.load('learning')
  assert.equal(view.learningExpired(now),false)
  assert.equal(view.learningExpired(now+1),true)
  const empty=learningView([])
  await empty.load('learning')
  assert.equal(empty.learningExpired(now+1),false)
})

test('imported coverage stays separate from the week, project filters, comparisons and the sample',async ()=>{
  const sample={...project('daybook'),demo:true}
  const view=learningView([project('alpha'),sample],undefined,[
    {provider:'claude',origin:'unknown',inputs:5,sessions:2,metered:1,first:'2026-02-02',last:'2026-02-04'}])
  await view.load('learning')
  await view.change({name:'learn-phase',value:'review'})
  const html=view.learning()
  assert.match(html,/Imported sessions/)
  assert.match(html,/Claude Code · Unknown/)
  assert.match(html,/5 inputs/)
  assert.match(html,/1 of 2 sessions with usage/)
  assert.match(html,/2026-02-02.*2026-02-04/)
  assert.match(html,/No owner revisions/)
  assert.match(html,/No completed sessions/)
  for(const id of ['alpha','daybook']){
    await view.change({name:'learnScope',value:id})
    assert.equal(view.learningSample(),id==='daybook')
    assert.doesNotMatch(view.learning(),/Imported sessions|Import sessions|Claude Code · Unknown/)
  }
})

test('real project labels cannot collide with generated suffixes or All real projects',async()=>{
  const names=['Calendar','Calendar','Calendar (1)','All real projects','Calendar (2)','Calendar (2)']
  const view=learningView(names.map((name,i)=>({...project('project-'+i,item(1,decision('r','scope'))),name})))
  await view.load('learning')
  const labels=[...view.learning().matchAll(/<b>([^<]+) #1<\/b>/g)].map(m=>m[1])
  assert.equal(labels.length,names.length)
  assert.equal(new Set(['All real projects',...labels]).size,names.length+1)
})
