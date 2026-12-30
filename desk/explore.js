import {randomUUID} from 'node:crypto'
import {requireThat,string} from './process.js'

const changed='This exploration changed. Reopen it before continuing.'

export function explorations(state,p) {
  return {project:p.id,records:p.demo?[]:(state.explorations??[]).filter(r=>r.project===p.id)}
}

function draft(input) {
  const title=string(input.title,180)
  const a=string(input.a,4000),b=string(input.b,4000)
  requireThat(a!==b,'Describe two different behaviors.')
  return {title,a,b,question:string(input.question,1000),notes:string(input.notes??'',4000,true)}
}

// Keep the owner's alternatives and observations outside the project data
// used for planning, queue decisions and reports.
export function changeExploration(desk,p,input,capture) {
  requireThat(!p.demo,'Connect a project to explore alternatives.')
  const all=desk.state.explorations??[]
  const {action,explorationId,version}=input
  const updated=new Date().toISOString()
  if(action==='createExploration') {
    const row={id:randomUUID(),project:p.id,version:1,updated,...draft(input),
      choice:null,reason:'',shelved:false}
    desk.save({...desk.state,explorations:[row,...all]})
    return row.id
  }

  const saved=all.find(r=>r.project===p.id && r.id===explorationId)
  requireThat(saved && saved.version===version && !saved.requestId,changed)
  requireThat(saved.shelved===(action==='resumeExploration'),changed)
  const row={...saved,updated,version:version+1}
  const next={...desk.state,explorations:[row,...all.filter(r=>r!==saved)]}
  switch(action) {
    case 'editExploration':
      Object.assign(row,draft(input))
      if(['title','a','b','question'].some(k=>saved[k]!==row[k])) {
        row.choice=null
        row.reason=''
      }
      break
    case 'chooseExploration':
      requireThat(input.choice==='a'||input.choice==='b','Choose a behavior.')
      row.choice=input.choice
      row.reason=string(input.reason??'',4000,true)
      break
    case 'shelveExploration':
    case 'resumeExploration':
      row.shelved=action==='shelveExploration'
      break
    case 'promoteExploration': {
      requireThat(row.choice,'Choose a behavior before creating a request.')
      // Use the normal inbox constructor. Save the link and the request in
      // one write, retaining the project object held by any running jobs.
      const start=p.next, length=p.items.length
      try {
        const item=capture(p,{kind:'Feature',title:row.title,details:row[row.choice]})
        item.explorationId=row.id
        row.requestId=item.id
        desk.save(next)
        return item.id
      } catch(error) {
        p.next=start
        p.items.length=length
        throw error
      }
    }
    default: throw Error('Unknown exploration action.')
  }
  desk.save(next)
  return row.id
}
