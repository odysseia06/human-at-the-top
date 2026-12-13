import {DatabaseSync} from 'node:sqlite'
import {resultChunks} from './result-chunks.js'

const MAX_BYTES=8*1024*1024
const MAX_PASSAGES=32768
const SEARCH_BYTES=3072
const HITS=6

export const indexTool={
  name:'index_file',
  description:'Save a snapshot of one listed UTF-8 file up to 1 MiB for search_results or inspect_result. Uses one call.',
  inputSchema:{type:'object',additionalProperties:false,required:['path'],properties:{
    path:{type:'string',minLength:1,maxLength:1024}
  }}
}
export const searchTool={
  name:'search_results',
  description:'Rank passages across this session’s indexed HATT replies and files. Use 1–12 plain words, all required, without operators. Pass next as start for more. Inspect a hit by id, line and optional offset. Uses one call.',
  inputSchema:{type:'object',additionalProperties:false,required:['query'],properties:{
    query:{type:'string',minLength:1,maxLength:160},
    start:{type:'integer',minimum:0,maximum:MAX_PASSAGES}
  }}
}

function expression(query) {
  if(typeof query!=='string' || query.length>320 || Array.from(query).length>160 || /[\r\n\0]/.test(query))
    throw Error('Use a single-line query up to 160 characters.')
  // Never accept the FTS query language or interpolate model input into SQL.
  const words=query.match(/[\p{L}\p{N}][\p{L}\p{N}\p{M}]*/gu)
  if(!words || words.length>12)throw Error('Search for 1 to 12 words.')
  return words.map(word=>'"'+word+'"').join(' AND ')
}

function shorten(text,limit) {
  const chars=Array.from(text)
  return chars.length>limit?chars.slice(0,limit-1).join('')+'…':text
}

function hit({id,source,failed,truncated,kind,label,line,col,marked}) {
  // Marker bytes are reserved in the index only. Original data is a BLOB.
  const pos=Math.max(0,marked.indexOf('\x01'))
  const before=marked.slice(0,pos)
  const rows=before.split('\n')
  const offset=(rows.length===1?col:0)+rows.at(-1).length
  const left=Array.from(before)
  const right=marked.slice(pos).replace(/[\x01\x02]/g,'')
  const snippet=(left.length>56?'…':'')+left.slice(-56).join('')+shorten(right,180)
  return {id,source:shorten(source,120),kind,label:shorten(label,100),line:line+rows.length-1,offset,
    snippet,failed:!!failed,truncated:!!truncated}
}

export function openResultIndex() {
  // An empty filename opens a private temporary database. SQLite can spill
  // pages out of the cache and deletes the file when this connection closes.
  const db=new DatabaseSync('')
  try {
    db.exec(
      'PRAGMA page_size=4096; PRAGMA max_page_count=16384; PRAGMA cache_size=-512;'+
      'CREATE TABLE snapshots(id TEXT PRIMARY KEY,source TEXT,encoding TEXT,failed INTEGER,truncated INTEGER,content BLOB);'+
      'CREATE VIRTUAL TABLE passages USING fts5(body,label,doc UNINDEXED,kind UNINDEXED,'+
      "line UNINDEXED,col UNINDEXED, tokenize='unicode61 remove_diacritics 2');")
    const save=db.prepare('INSERT INTO snapshots VALUES(?,?,?,?,?,?)')
    const insert=db.prepare('INSERT INTO passages VALUES(?,?,?,?,?,?)')
    const read=db.prepare('SELECT content,encoding,failed,truncated FROM snapshots WHERE id=?')
    const find=db.prepare(
      'SELECT id,source,failed,truncated,kind,label,line,col,highlight(passages,0,char(1),char(2)) AS marked '+
      'FROM passages JOIN snapshots ON snapshots.rowid=passages.doc WHERE passages MATCH ? '+
      'ORDER BY bm25(passages,1,2),passages.rowid LIMIT ? OFFSET ?')
    let used=0, passages=0
    function put(id,text,source,encoding,flags) {
      const size=Buffer.byteLength(text)
      if(used+size>MAX_BYTES)return false
      let added=0
      db.exec('BEGIN')
      try {
        const doc=save.run(id,source,encoding,+flags.failed,+flags.truncated,Buffer.from(text,encoding)).lastInsertRowid
        for(const part of resultChunks(text,source)) {
          if(passages+(++added)>MAX_PASSAGES) {
            db.exec('ROLLBACK')
            return false
          }
          insert.run(part.body.replace(/[\0\x01\x02]/g,' '),part.label,doc,part.kind,part.line,part.offset)
        }
        db.exec('COMMIT')
        passages+=added
        used+=size
        return true
      } catch(error) {
        if(db.isTransaction)db.exec('ROLLBACK')
        if(error.errcode===13)return false // SQLITE_FULL, including the page limit
        throw error
      }
    }
    function get(id) {
      const row=read.get(id)
      if(!row)return
      return {content:Buffer.from(row.content.buffer,row.content.byteOffset,row.content.byteLength),
        encoding:row.encoding,flags:{failed:!!row.failed,truncated:!!row.truncated}}
    }
    function search({query,start=0},skipped) {
      if(!Number.isSafeInteger(start) || start<0 || start>MAX_PASSAGES)throw Error('Invalid search position.')
      const rows=find.all(expression(query),HITS+1,start)
      const page={hits:[],next:null,skipped}
      for(const row of rows.slice(0,HITS)) {
        page.hits.push(hit(row))
        page.next=start+page.hits.length
        if(Buffer.byteLength(JSON.stringify(page))>SEARCH_BYTES) {
          page.hits.pop()
          break
        }
      }
      page.next=page.hits.length<rows.length?start+page.hits.length:null
      return JSON.stringify(page)
    }
    return {put,get,search,close:()=>db.close()}
  } catch(error) {
    db.close()
    throw error
  }
}
