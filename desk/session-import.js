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
function unpack(id) {
  valid(typeof id==='string'&&id.length===44)
  const bytes=Buffer.from(id,'base64')
  valid(bytes.length===32&&bytes.toString('base64')===id)
  return bytes.toString('hex')
}
function validatedSessions(summary) {
  valid(exact(summary,['version','sessions']) && [1,2].includes(summary.version) &&
    Array.isArray(summary.sessions) && summary.sessions.length>0 && summary.sessions.length<=100)
  let total=0,ids=0
  const sessions=summary.sessions.map(s=>{
    valid(exact(s,['provider','origin','session','usage','inputs']) &&
      providers.includes(s.provider) && origins.includes(s.origin) && digest(s.session) &&
      typeof s.usage==='boolean' && Array.isArray(s.inputs) && s.inputs.length>0)
    total+=s.inputs.length
    valid(total<=8000)
    const inputs=s.inputs.map(pair=>{
      valid(Array.isArray(pair)&&pair.length>=2&&day(pair[1]))
      ids+=pair.length-1
      valid(ids<=16000)
      if(summary.version===2&&s.provider==='codex')
        return [unpack(pair[0]),pair[1],...pair.slice(2).map(unpack)]
      valid(pair.length===2&&digest(pair[0]))
      return pair
    })
    return {...s,inputs}
  })
  valid(summary.version===1||sessions.some(s=>s.provider==='codex'))
  return sessions
}

// A Codex UserMessage may appear under its item ID alone or under a turn
// with one or more item IDs. Resolve the entire batch before counting it,
// so file order cannot decide which input is saved.
function codexKeys(db,sessions) {
  const graph=new Map(),turns=new Set()
  for(const s of sessions)if(s.provider==='codex')for(const [id,,...items] of s.inputs) {
    if(!graph.has(id))graph.set(id,new Set())
    if(items.length)turns.add(id)
    for(const item of items) {
      if(!graph.has(item))graph.set(item,new Set())
      graph.get(item).add(id)
      graph.get(id).add(item)
    }
  }
  const lookup=db.prepare(`SELECT i.event,
    (SELECT turn FROM codex_input_aliases WHERE event=i.event LIMIT 1) AS turn
    FROM imported_inputs i WHERE i.provider='codex' AND i.event=?
    UNION ALL SELECT event,turn FROM codex_input_aliases WHERE alias=?`)
  const result=new Map()
  for(const id of graph.keys()) {
    if(result.has(id))continue
    const group=new Set([id]),saved=new Set(),primary=new Set(),fresh=[]
    for(const key of group) {
      for(const peer of graph.get(key))group.add(peer)
      if(turns.has(key))primary.add(key)
      const known=lookup.get(key,key)
      if(known) {
        saved.add(known.event)
        if(known.turn)primary.add(known.turn)
      } else fresh.push(key)
    }
    // Existing independent records always stay independent.
    const [turn]=primary,[existing]=saved
    const event=saved.size>1||primary.size>1?null:existing||turn||id
    const entry={event,turn,aliases:fresh.filter(key=>key!==event)}
    for(const key of group)result.set(key,entry)
  }
  return result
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
    // The desk has one writer. A restart or a change to this source invalidates
    // even a second window's confirmation with exactly the same input count.
    this.versions=new Map()
    db.exec(`CREATE TABLE IF NOT EXISTS imported_inputs(
      provider TEXT NOT NULL, event TEXT NOT NULL, session TEXT NOT NULL, day TEXT NOT NULL,
      origin TEXT NOT NULL, metered INTEGER NOT NULL, PRIMARY KEY(provider,event));
      CREATE INDEX IF NOT EXISTS imported_session ON imported_inputs(provider,session);
      CREATE TABLE IF NOT EXISTS codex_input_aliases(
        alias TEXT PRIMARY KEY, event TEXT NOT NULL, turn TEXT NOT NULL, provider TEXT NOT NULL DEFAULT 'codex',
        FOREIGN KEY(provider,event) REFERENCES imported_inputs(provider,event) ON DELETE CASCADE);
      CREATE INDEX IF NOT EXISTS codex_alias_event ON codex_input_aliases(event)`)
  }
  list(first='0000-01-01',last='9999-12-31') {
    return this.db.prepare(`SELECT provider, origin, count(*) AS inputs, count(DISTINCT session) AS sessions,
      count(DISTINCT CASE WHEN metered THEN session END) AS metered, min(day) AS first, max(day) AS last
      FROM imported_inputs WHERE day BETWEEN ? AND ?
      GROUP BY provider,origin ORDER BY provider,origin`).all(first,last).map(row=>{
        const source=row.provider+row.origin
        if(!this.versions.has(source))this.versions.set(source,randomUUID())
        return {...row,version:this.versions.get(source)}
      })
  }
  preview(summary) {
    const batch=validatedSessions(summary),keys=codexKeys(this.db,batch)
    for(const s of batch)if(s.provider==='codex')
      s.inputs=s.inputs.map(([id,day])=>[keys.get(id).event,day,keys.get(id)])
    const {origins,locations}=conflictsInBatch(batch)
    const lookup=this.db.prepare('SELECT session,day FROM imported_inputs WHERE provider=? AND event=?')
    const existing=this.db.prepare('SELECT origin,metered FROM imported_inputs WHERE provider=? AND session=? LIMIT 1')
    const sessions=new Map(),events=new Map(),rows=new Map(),aliases=new Map()
    for(const {provider,origin,session,usage,inputs} of batch) {
      const key=provider+session
      if(!sessions.has(key)){
        const saved=existing.get(provider,session)
        sessions.set(key,{provider,session,origin:saved?.origin??origin,usage:!!saved?.metered,saved:saved?.metered})
      }
      const current=sessions.get(key)
      const source=provider+origin
      if(!rows.has(source))rows.set(source,{provider,origin,added:0,known:0,conflicts:0,upgrades:0,links:0})
      const row=rows.get(source)
      if(origins.get(key)===null||current.origin!==origin){row.conflicts+=inputs.length;continue}
      for(const [event,day,entry] of inputs) {
        if(!event||locations.get(provider+event)===null){row.conflicts++;continue}
        const previous=events.get(provider+event)??lookup.get(provider,event)
        if(previous && (previous.session!==session||previous.day!==day)){row.conflicts++;continue}
        if(entry) {
          for(const alias of entry.aliases)aliases.set(alias,{event,turn:entry.turn})
          row.links+=entry.aliases.length
          entry.aliases=[]
        }
        if(usage&&!current.usage&&current.saved===0)row.upgrades++
        current.usage ||= usage
        if(previous){row.known++;continue}
        events.set(provider+event,{session,day,event,current})
        if(!row.added||day<row.first)row.first=day
        if(!row.added||day>row.last)row.last=day
        row.added++
      }
    }
    const result={rows:[...rows.values()],added:events.size,links:aliases.size,known:0,conflicts:0,upgrades:0}
    for(const row of result.rows)for(const key of ['known','conflicts','upgrades'])result[key]+=row[key]
    const token=randomUUID()
    clearTimeout(this.timer)
    this.timer=setTimeout(()=>{this.pending=null},10*60000).unref()
    // Confirmation can only commit this frozen selection, never replacement data.
    this.pending={token,result,events,sessions,aliases}
    return {...result,token}
  }
  apply({token}) {
    const pending=this.pending
    requireThat(pending && pending.token===token,
      'Preview these files again before importing.')
    this.pending=null
    const insert=this.db.prepare('INSERT INTO imported_inputs(provider,event,session,day,origin,metered) VALUES(?,?,?,?,?,?)')
    const update=this.db.prepare('UPDATE imported_inputs SET metered=1 WHERE provider=? AND session=?')
    for(const s of pending.sessions.values())if(s.usage&&s.saved===0)update.run(s.provider,s.session)
    for(const {event,day,current:s} of pending.events.values())
      insert.run(s.provider,event,s.session,day,s.origin,Number(s.usage))
    const link=this.db.prepare('INSERT INTO codex_input_aliases(alias,event,turn) VALUES(?,?,?)')
    for(const [alias,{event,turn}] of pending.aliases)link.run(alias,event,turn)
    return pending.result
  }
  committed(input,result) {
    const changed=result?result.rows.filter(row=>row.added||row.upgrades||row.links):[input]
    for(const row of changed)this.versions.delete(row.provider+row.origin)
  }
  remove({provider,origin,inputs,version}) {
    requireThat(providers.includes(provider)&&origins.includes(origin)&&Number.isSafeInteger(inputs)&&inputs>0,
      'Choose an imported source.')
    requireThat(version&&version===this.versions.get(provider+origin),'Imported activity changed. Refresh and review again.')
    const deleted=this.db.prepare(`DELETE FROM imported_inputs WHERE provider=? AND origin=?
      AND (SELECT count(*) FROM imported_inputs WHERE provider=? AND origin=?)=?`).run(provider,origin,provider,origin,inputs)
    requireThat(deleted.changes===inputs,'Imported activity changed. Refresh and review again.')
    this.pending=null
  }
}
