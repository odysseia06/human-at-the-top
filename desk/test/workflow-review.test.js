import test from 'node:test'
import assert from 'node:assert/strict'
import {workflowReview} from '../workflow-review.js'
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

function learningView(projects) {
  const api=async (action,options)=>{
    if(action==='learning')return {groups:[],pairs:[],total:0}
    assert.equal(action,'workflowReview')
    return workflowReview(projects,options,now)
  }
  const view=createOverview({
    api,read:()=>({state:{projects:projects.map(p=>({...p,name:p.id}))}}),
    refresh:()=>view.load('learning'),heading:text=>text,nav:()=>'',
    section:(text,extra='')=>text+extra,select:label=>label,empty:text=>text,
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
  assert.match(view.learning(),/No owner revisions recorded in this period/)
  assert.match(view.learning(),/unclassified/)
  await view.change({name:'learnScope',value:'sample'})
  assert.match(view.learning(),/Daybook is simulated/)
  assert.match(view.learning(),/1 revision across 1 request\b/)
  assert.match(view.learning(),/1 without a reason/)
  assert.match(view.learning(),/data-id="sample" data-route="item\/1\/activity"/)
  await view.change({name:'learnScope',value:'empty'})
  assert.doesNotMatch(view.learning(),/Daybook is simulated|data-id="sample"/)
})
