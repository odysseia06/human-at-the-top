import {randomUUID} from 'node:crypto'
import {requireThat} from './process.js'

const providers=['claude','codex']
const origins=['interactive','headless','unknown','hatt']
const exact=(record,fields)=>record && typeof record==='object' && !Array.isArray(record) &&
  Object.keys(record).length===fields.length && fields.every(key=>Object.hasOwn(record,key))
const digest=s=>typeof s==='string' && /^[0-9a-f]{64}$/.test(s)
const day=s=>typeof s==='string' && /^\d{4}-\d\d-\d\d$/.test(s) && Number.isFinite(Date.parse(s)) &&
  new Date(s).toISOString().slice(0,10)===s
const valid=condition=>requireThat(condition,'Invalid session summary. Preview the selected logs again.')
function validate(summary) {
  valid(exact(summary,['version','sessions']) && summary.version===1 &&
    Array.isArray(summary.sessions) && summary.sessions.length>0 && summary.sessions.length<=100)
  let total=0
  for(const s of summary.sessions) {
    valid(exact(s,['provider','origin','session','usage','inputs']) &&
      providers.includes(s.provider) && origins.includes(s.origin) && digest(s.session) &&
      typeof s.usage==='boolean' && Array.isArray(s.inputs) && s.inputs.length>0)
    total+=s.inputs.length
    valid(total<=8000 && s.inputs.every(pair=>Array.isArray(pair) && pair.length===2 && digest(pair[0]) && day(pair[1])))
  }
}

// Reject both sides of inconsistent input, even when one file comes first.
function conflictsInBatch(sessions) {
  const origins=new Map(),locations=new Map()
  function remember(map,key,value) {
    map.set(key,map.has(key)&&map.get(key)!==value?null:value)
  }
  for(const {provider,origin,session,inputs} of sessions) {
    remember(origins,provider+session,origin)
    for(const [event,day] of inputs)remember(locations,provider+event,session+day)
  }
  return {origins,locations}
}

// Imported activity has no project, spawn or routing identity. Store only
// opaque keys and day-level evidence, separate from native agent history.
export class SessionImports {
  constructor(db) {
    this.db=db
    db.exec(`CREATE TABLE IF NOT EXISTS imported_inputs(
      provider TEXT NOT NULL, event TEXT NOT NULL, session TEXT NOT NULL, day TEXT NOT NULL,
      origin TEXT NOT NULL, metered INTEGER NOT NULL, PRIMARY KEY(provider,event));
      CREATE INDEX IF NOT EXISTS imported_session ON imported_inputs(provider,session)`)
  }
  list(first='0000-01-01',last='9999-12-31') {
    return this.db.prepare(`SELECT provider, origin, count(*) AS inputs, count(DISTINCT session) AS sessions,
      count(DISTINCT CASE WHEN metered THEN session END) AS metered, min(day) AS first, max(day) AS last
      FROM imported_inputs WHERE day BETWEEN ? AND ?
      GROUP BY provider,origin ORDER BY provider,origin`).all(first,last).map(row=>({...row}))
  }
  preview(summary) {
    validate(summary)
    const {origins,locations}=conflictsInBatch(summary.sessions)
    const lookup=this.db.prepare('SELECT session,day FROM imported_inputs WHERE provider=? AND event=?')
    const existing=this.db.prepare('SELECT origin,metered FROM imported_inputs WHERE provider=? AND session=? LIMIT 1')
    const sessions=new Map(),events=new Map(),rows=new Map()
    for(const {provider,origin,session,usage,inputs} of summary.sessions) {
      const key=provider+session
      if(!sessions.has(key)){
        const saved=existing.get(provider,session)
        sessions.set(key,{provider,session,origin:saved?.origin??origin,usage:!!saved?.metered,saved:saved?.metered})
      }
      const current=sessions.get(key)
      const source=provider+origin
      if(!rows.has(source))rows.set(source,{provider,origin,added:0,known:0,conflicts:0,upgrades:0})
      const row=rows.get(source)
      if(origins.get(key)===null||current.origin!==origin){row.conflicts+=inputs.length;continue}
      for(const [event,day] of inputs) {
        if(locations.get(provider+event)===null){row.conflicts++;continue}
        const previous=events.get(provider+event)??lookup.get(provider,event)
        if(previous && (previous.session!==session||previous.day!==day)){row.conflicts++;continue}
        if(usage&&!current.usage&&current.saved===0)row.upgrades++
        current.usage ||= usage
        if(previous){row.known++;continue}
        events.set(provider+event,{session,day,event,current})
        if(!row.added||day<row.first)row.first=day
        if(!row.added||day>row.last)row.last=day
        row.added++
      }
    }
    const result={rows:[...rows.values()],added:events.size,known:0,conflicts:0,upgrades:0}
    for(const row of result.rows)for(const key of ['known','conflicts','upgrades'])result[key]+=row[key]
    const token=randomUUID()
    clearTimeout(this.timer)
    this.timer=setTimeout(()=>{this.pending=null},10*60000).unref()
    // Confirmation can only commit this frozen selection, never replacement data.
    this.pending={token,result,events,sessions}
    return {...result,token}
  }
  apply({token}) {
    const pending=this.pending
    requireThat(pending && pending.token===token,
      'Preview these files again before importing.')
    this.pending=null
    const insert=this.db.prepare('INSERT INTO imported_inputs(provider,event,session,day,origin,metered) VALUES(?,?,?,?,?,?)')
    const update=this.db.prepare('UPDATE imported_inputs SET metered=1 WHERE provider=? AND session=?')
    this.db.exec('BEGIN')
    try {
      for(const s of pending.sessions.values())if(s.usage&&s.saved===0)update.run(s.provider,s.session)
      for(const {event,day,current:s} of pending.events.values())
        insert.run(s.provider,event,s.session,day,s.origin,Number(s.usage))
      this.db.exec('COMMIT')
    } catch(error) {
      this.db.exec('ROLLBACK')
      throw error
    }
    return pending.result
  }
  remove({provider,origin,inputs}) {
    requireThat(providers.includes(provider)&&origins.includes(origin)&&Number.isSafeInteger(inputs)&&inputs>0,
      'Choose an imported source.')
    const deleted=this.db.prepare(`DELETE FROM imported_inputs WHERE provider=? AND origin=?
      AND (SELECT count(*) FROM imported_inputs WHERE provider=? AND origin=?)=?`).run(provider,origin,provider,origin,inputs)
    requireThat(deleted.changes===inputs,'Imported activity changed. Refresh and review again.')
    this.pending=null
  }
}
