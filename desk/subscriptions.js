import {readFileSync,existsSync} from 'node:fs'
import path from 'node:path'
import {requireThat} from './process.js'
import {hasLogin,loginNeeded} from './isolation.js'
import {codexAccount} from './codex-account.js'

function windowData(used,reset,minutes,bucket='') {
  if(!Number.isFinite(used) || used<0 || used>100 || !Number.isFinite(minutes) || minutes<1)return null
  const resetsAt=Number.isFinite(reset)&&reset>0&&reset<1e11?reset*1000:null
  return {used,minutes,bucket,resetsAt}
}
export function codexWindows(result) {
  const byId=result?.rateLimitsByLimitId
  const groups=byId&&Object.keys(byId).length?Object.entries(byId):[['codex',result?.rateLimits]]
  const windows=[]
  for(const [id,group] of groups) {
    if(!/^[\w. -]{1,64}$/.test(id))continue
    for(const w of [group?.primary,group?.secondary]) {
      if(w)windows.push(windowData(w.usedPercent,w.resetsAt,w.windowDurationMins,id==='codex'?'':id))
    }
  }
  return windows.filter(Boolean)
}
export function claudeWindows(data) {
  return [['five_hour',300],['seven_day',10080]].map(([key,length])=>{
    const w=data?.[key]
    return windowData(w?.used_percentage,w?.resets_at,length)
  }).filter(Boolean)
}
export async function readCodex(home) {
  requireThat(hasLogin(home),loginNeeded)
  const result=codexWindows(await codexAccount(home,'account/rateLimits/read'))
  requireThat(result?.length,'No subscription limits available from the local CLI.')
  return result
}

export function snapshot(record,now=Date.now()) {
  if(!record)return null
  const windows=record.windows.filter(w=>w.resetsAt==null||w.resetsAt>now)
  if(!windows.length)return null
  return {...record,windows,stale:now-record.at>15*60000}
}

export class Subscriptions {
  constructor(db,home,fetchCodex=readCodex) {
    this.db=db
    this.home=home
    this.fetchCodex=fetchCodex
    db.exec(`CREATE TABLE IF NOT EXISTS quota(
      provider TEXT, at INTEGER, source TEXT, windows TEXT, PRIMARY KEY(provider,at))`)
  }
  record(provider,windows,source,at=Date.now()) {
    if(!windows.length)return
    const data=JSON.stringify(windows)
    this.db.prepare('INSERT OR REPLACE INTO quota VALUES(?,?,?,?)').run(provider,at,source,data)
    this.db.prepare('DELETE FROM quota WHERE at<?').run(Date.now()-31*86400000)
  }
  latest(provider) {
    const row=this.db.prepare("SELECT * FROM quota WHERE provider=? AND source!='Codex account' ORDER BY at DESC LIMIT 1").get(provider)
    return row && {...row,windows:JSON.parse(row.windows)}
  }
  claude() {
    const file=path.join(this.home,'claude-usage.json')
    if(!existsSync(file))return
    try {
      const data=JSON.parse(readFileSync(file,'utf8'))
      if(Number.isSafeInteger(data.at) && data.at<=Date.now()+5000 && (this.latest('claude')?.at||0)<data.at)
        this.record('claude',claudeWindows(data.limits),'Claude Code status line',data.at)
    }catch { /* skip partial updates */ }
  }
  usage() {
    this.claude()
    const states={}
    for(const provider of ['codex','claude']) {
      const latest=this.latest(provider), current=snapshot(latest)
      const history=this.db.prepare("SELECT at,windows FROM quota WHERE provider=? AND source!='Codex account' AND at>=? ORDER BY at ASC").all(provider,Date.now()-7*86400000)
      if(current)for(const w of current.windows) {
        const points=history.flatMap(h=>JSON.parse(h.windows).filter(v=>v.resetsAt===w.resetsAt && v.minutes===w.minutes && v.bucket===w.bucket)
          .map(v=>({at:h.at,used:v.used})))
        const earlier=points.find(x=>x.at<current.at && x.at>=current.at-24*3600000)
        if(earlier && w.resetsAt && w.used>=earlier.used)w.change={start:earlier.at,points:w.used-earlier.used}
      }
      states[provider]={current,last:latest?.at,error:provider==='codex'?this.error:undefined}
    }
    return states
  }
  async refresh(force=false) {
    if(this.inflight)return this.inflight
    if(!force && Date.now()-(this.attempt||this.latest('codex')?.at||0)<300000)return this.usage()
    if(Date.now()-(this.attempt||0)<10000)return this.usage()
    this.attempt=Date.now()
    this.inflight=(async()=>{
      try {
        this.record('codex',await this.fetchCodex(this.home),'HATT Codex sign-in')
        this.error=null
      } catch(error) {
        this.error=error.message===loginNeeded?loginNeeded:'Refresh unavailable. Check the HATT sign-in and network.'
      }
      return this.usage()
    })().finally(()=>{this.inflight=null})
    return this.inflight
  }
  manual(provider,entries) {
    requireThat(['codex','claude'].includes(provider) && Array.isArray(entries) && entries.length>0 && entries.length<=2,'Select a subscription and enter usage.')
    const windows=entries.map(e=>windowData(e.used,e.reset,e.minutes))
    requireThat(windows.every(w=>w && [300,10080].includes(w.minutes) && w.resetsAt>Date.now() && w.resetsAt<Date.now()+8*86400000),'Enter used percentages from 0 to 100 and upcoming reset times.')
    this.record(provider,windows,'Manual reading')
    return this.usage()
  }
}
