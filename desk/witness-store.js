import {inflateRawSync} from 'node:zlib'
import {digest} from './witness-capture.js'
import {requireThat} from './process.js'

const missing='Captured evidence is missing or damaged. Discover tests again for a fresh snapshot.'
const summary=({id,snapshotId,head,created,kind,testId,name,path,status,detail})=>
  ({id,snapshotId,head,created,kind,testId,name,path,status,detail})

// Keep source bytes out of Desk.view and queue writes. Every source read is authorized
// through a project-owned manifest. Snapshots referenced by past runs remain replayable.
export class WitnessStore {
  constructor(db) {
    this.db=db
    db.exec('CREATE TABLE IF NOT EXISTS witness_current(project TEXT PRIMARY KEY, snapshot TEXT, created TEXT, scanning INTEGER DEFAULT 0, error TEXT);'+
      'CREATE TABLE IF NOT EXISTS witness_snapshots(project TEXT, id TEXT, manifest TEXT NOT NULL, PRIMARY KEY(project,id));'+
      'CREATE TABLE IF NOT EXISTS witness_blobs(hash TEXT PRIMARY KEY, bytes BLOB NOT NULL);'+
      'CREATE TABLE IF NOT EXISTS witness_scratch(project TEXT, name TEXT PRIMARY KEY, docker INTEGER);'+
      'CREATE TABLE IF NOT EXISTS witness_records(project TEXT, id TEXT, snapshot TEXT, active INTEGER, data TEXT, hash TEXT, PRIMARY KEY(project,id));'+
      'CREATE INDEX IF NOT EXISTS witness_by_snapshot ON witness_records(project,snapshot)')
    db.prepare('UPDATE witness_current SET scanning=0,error=? WHERE scanning=1').run('Discovery was interrupted. Discover tests again.')
  }
  current(project) {
    return this.db.prepare('SELECT * FROM witness_current WHERE project=?').get(project) || {}
  }
  state(project,error='',scanning=false) {
    this.db.prepare('INSERT INTO witness_current(project,scanning,error) VALUES(?,?,?) ON CONFLICT(project) DO UPDATE SET scanning=excluded.scanning,error=excluded.error')
      .run(project,Number(scanning),error)
  }
  install(project,{data,blobs}) {
    const id=digest(data)
    const db=this.db
    db.exec('BEGIN')
    try {
      const put=db.prepare('INSERT INTO witness_blobs(hash,bytes) VALUES(?,?) ON CONFLICT(hash) DO UPDATE SET bytes=excluded.bytes WHERE bytes<>excluded.bytes')
      for(const [hash,bytes] of blobs)put.run(hash,bytes)
      db.prepare('INSERT OR REPLACE INTO witness_snapshots VALUES(?,?,?)').run(project,id,data)
      db.prepare('INSERT OR REPLACE INTO witness_current(project,snapshot,created,error) VALUES(?,?,?,?)')
        .run(project,id,new Date().toISOString(),'')
      // Drop obsolete scans only. There is no expiry on a recorded experiment.
      const pruned=db.prepare('DELETE FROM witness_snapshots WHERE project=? AND id<>? AND NOT EXISTS '+
        '(SELECT 1 FROM witness_records r WHERE r.project=witness_snapshots.project AND r.snapshot=witness_snapshots.id)').run(project,id)
      if(pruned.changes && !db.prepare('SELECT 1 FROM witness_snapshots WHERE NOT json_valid(manifest)').get())
        db.exec("DELETE FROM witness_blobs WHERE hash NOT IN (SELECT json_extract(value,'$[1]') FROM witness_snapshots, json_each(manifest,'$.entries'))")
      db.exec('COMMIT')
    } catch(error) {
      db.exec('ROLLBACK')
      throw error
    }
  }
  snapshot(project,id) {
    requireThat(typeof id==='string',missing)
    const row=this.db.prepare('SELECT manifest FROM witness_snapshots WHERE project=? AND id=?').get(project,id)
    requireThat(row && digest(row.manifest)===id,missing)
    return JSON.parse(row.manifest)
  }
  bytes(hash) {
    try {
      const data=this.db.prepare('SELECT bytes FROM witness_blobs WHERE hash=?').get(hash)
      const bytes=inflateRawSync(data.bytes,{maxOutputLength:2**20})
      requireThat(digest(bytes)===hash,missing)
      return bytes
    } catch {throw Error(missing)}
  }
  source(project,id,path) {
    const {entries}=this.snapshot(project,id)
    const file=entries.find(([name])=>name===path)
    requireThat(file,'Select a file in this capture.')
    return {text:this.bytes(file[1]).toString('utf8')}
  }
  save(project,record) {
    const data=JSON.stringify(record)
    this.db.prepare('INSERT OR REPLACE INTO witness_records(project,id,snapshot,active,data,hash) VALUES(?,?,?,?,?,?)')
      .run(project,record.id,record.snapshotId,Number(record.status==='running'),data,digest(data))
  }
  decode(row) {
    requireThat(row && digest(row.data)===row.hash,missing)
    const rec=JSON.parse(row.data)
    requireThat(rec.id===row.id && rec.snapshotId===row.snapshot,missing)
    return rec
  }
  replay(project,id) {
    requireThat(typeof id==='string','Select a saved run.')
    const row=this.db.prepare('SELECT * FROM witness_records WHERE project=? AND id=?').get(project,id)
    const rec=this.decode(row)
    requireThat(!row.active,'The selected run has not finished.')
    const snap=this.snapshot(project,rec.snapshotId)
    for(const [,hash] of snap.entries)this.bytes(hash)
    return rec
  }
  history(project) {
    const rows=this.db.prepare('SELECT * FROM witness_records WHERE project=? AND active=0 ORDER BY rowid DESC')
    return Array.from(rows.iterate(project),row=>{
      try {return summary(this.decode(row))}
      catch {return {id:row.id,name:'Unavailable evidence',status:'error',detail:missing}}
    })
  }
  interrupt() {
    for(const row of this.db.prepare('SELECT * FROM witness_records WHERE active=1').all()) {
      try {
        const record=this.decode(row)
        record.status='interrupted'
        record.detail='HATT stopped before the run completed. Only finished phases were saved.'
        this.save(row.project,record)
      } catch {
        this.db.prepare('UPDATE witness_records SET active=0 WHERE project=? AND id=?').run(row.project,row.id)
      }
    }
    return this.db.prepare('SELECT * FROM witness_scratch').all()
  }
  reserve(project,name,docker) {
    this.db.prepare('INSERT INTO witness_scratch VALUES(?,?,?)').run(project,name,Number(docker))
  }
  release(name) {
    this.db.prepare('DELETE FROM witness_scratch WHERE name=?').run(name)
  }
}
