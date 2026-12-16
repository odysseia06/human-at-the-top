import { requireThat } from './process.js'
import { usage } from './log.js'
import {harnesses} from './harnesses.js'

// Estimates describe the text sent by the desk. A harness may add its own system tokens.
export const estimate=s=>Math.ceil(Buffer.byteLength(s)/4)
const sum=(values,key)=>values.every(v=>v[key]!=null)?values.reduce((n,v)=>n+v[key],0):null
const minCap=(...values)=>Math.min(...values.filter(n=>n>0),Infinity)

function limits(desk,p,item,config,role,spawnId) {
  const profile=config[role]
  const b=profile.policy.budget
  const lead=config.planner.policy.budget
  const past=item.title && item.id ? desk.log.list(p.id).filter(s=>s.itemId===item.id && s.id!==spawnId && s.sent!==false) : []
  return {profile,b,previous:{tokens:sum(past,'tokens'),usd:sum(past,'cost')},
    featureTokens:minCap(lead.featureTokens,b.featureTokens),featureUsd:minCap(lead.featureUsd,b.featureUsd),demo:p.demo}
}

function checkBudget({profile,b,previous,featureTokens,featureUsd,demo},counts,extra) {
  const {tokens=0,cost=0,input=0,output=0}=counts
  const check=(cap,n,label,add=0)=>{
    if(!cap || cap===Infinity)return
    requireThat(n!=null,'Cannot enforce '+label+' because usage was not reported. Check the connection or adjust the limit.')
    requireThat(n+add<=cap && (!extra || n<cap),label+' limit reached. Review the run log and budget before retrying.')
  }
  check(b.input,input,'Input token',extra)
  check(b.output,output,'Output token')
  check(b.tokens,tokens,'Agent token',extra)
  check(b.usd,cost,'Agent cost')
  check(featureTokens,previous.tokens==null || tokens==null?null:previous.tokens+tokens,'Feature token',extra)
  check(featureUsd,previous.usd==null || cost==null?null:previous.usd+cost,'Feature cost')
  const budget=Math.min((b.usd||Infinity)-cost,featureUsd-previous.usd-cost)
  if(extra && Number.isFinite(budget) && !demo && !harnesses[profile.tool]?.enforcesBudget) {
    requireThat(profile.inputRate && profile.outputRate,
      'Set input and output rates on this connection to enforce a USD limit before sending.')
    requireThat(extra*profile.inputRate/1e6<budget,'The estimated input exceeds the remaining USD budget.')
  }
  return Number.isFinite(budget)?budget:0
}

export function checkReviewBudget(desk,p,item,config,input) {
  const caps=limits(desk,p,item,config,'reviewer')
  checkBudget(caps,{},input || 1)
  requireThat(input || !(caps.b.input || caps.b.tokens || caps.b.usd || Number.isFinite(caps.featureTokens) ||
    Number.isFinite(caps.featureUsd)), 'Cannot establish the review input size under the active budget. Inspect the failed session.')
}

export class Meter {
  constructor(desk,p,item,call,spawn) {
    this.desk=desk
    this.id=spawn.id
    Object.assign(this,limits(desk,p,item,call.config,call.role,spawn.id))
    this.rows=[]
    this.calls=[]
    this.counts={}
    this.publish({before:this.previous,sent:false})
  }
  publish(changes) {
    this.desk.log.change(this.id,changes)
    this.desk.save()
  }
  tool(name,detail,decision) {
    this.calls.push({name,detail,decision,time:new Date().toISOString()})
    this.publish({tools:this.calls})
  }
  check(extra=0) {
    return checkBudget(this,this.counts,extra)
  }
  record(report) {
    const row=usage(this.profile.tool,report)
    const {inputRate,outputRate}=this.profile
    if(row.cost==null && row.input!=null && row.output!=null && inputRate && outputRate) {
      row.cost=(row.input*inputRate+row.output*outputRate)/1e6
      this.estimated=true
    }
    this.rows.push(row)
    this.counts=Object.fromEntries(Object.keys(row).map(key=>[key,sum(this.rows,key)]))
    this.publish({...this.counts,estimatedCost:this.estimated,turns:this.rows.length})
  }
}
