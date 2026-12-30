import { randomUUID } from 'node:crypto'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { closeSync, constants, fstatSync, lstatSync, openSync, readlinkSync, readSync, realpathSync, readFileSync, writeFileSync, unlinkSync, mkdtempSync, mkdirSync, rmSync, copyFileSync } from 'node:fs'
import { git, linux, root, requireThat, run } from './process.js'
import { permitted } from './policy.js'

export async function manifest(dir,policy,signal) {
  const files=await git(dir,['ls-files','-z','--cached','--others','--exclude-standard'],{signal,max:16*1024*1024})
  return files.split('\0').filter(file=>permitted(policy,file))
}
export function resolveFile(dir,name,policy,create=false) {
  requireThat(permitted(policy,name),'Path is outside the allowed files.')
  let current=dir
  for(const part of name.split('/')) {
    current=path.join(current,part)
    const info=lstatSync(current,{throwIfNoEntry:false})
    if(!info && create)continue
    requireThat(info && !info.isSymbolicLink() && (info.isDirectory() || (info.isFile() && info.nlink===1)) &&
      realpathSync.native(current)===current,'Missing file, link, alias or special file. Use the path exactly as listed.')
  }
  return current
}
// Read one scoped file through a single descriptor. An agent with a shell can swap
// a folder for a link between the path check and the open, so confirm afterwards
// that the descriptor is the regular file still found at the checked path. A
// pipe swapped in must not block the open, and nothing is read before the check.
const readFlags=constants.O_RDONLY|(constants.O_NOFOLLOW??0)|(constants.O_NONBLOCK??0)|(constants.O_NOCTTY??0)
export function readScoped(dir,name,policy,max=Infinity,tooLarge='Choose a smaller file.') {
  const file=resolveFile(dir,name,policy)
  const fd=openSync(file,readFlags)
  try {
    const opened=fstatSync(fd,{bigint:true})
    resolveFile(dir,name,policy)
    const current=lstatSync(file,{bigint:true})
    // A second pathname lookup can race too. On Linux also check the path
    // reported for the open descriptor itself, without following it again.
    const atPath=!linux || readlinkSync('/proc/self/fd/'+fd,{encoding:'buffer'}).equals(Buffer.from(file))
    requireThat(atPath && opened.isFile() && opened.nlink===1n && opened.ino===current.ino && opened.dev===current.dev,
      'Missing file, link, alias or special file. Use the path exactly as listed.')
    requireThat(opened.size<=max,tooLarge)
    // Read only the checked size, even if the file grows meanwhile.
    const data=Buffer.alloc(Number(opened.size))
    let read=0
    for(let n=1;n && read<data.length;read+=n)n=readSync(fd,data,read,data.length-read,read)
    return data.subarray(0,read)
  } finally {closeSync(fd)}
}
export function textFile(dir,name,policy) {
  const text=readScoped(dir,name,policy,1024*1024,'Choose a text file of at most 1 MiB.').toString('utf8')
  requireThat(!text.includes('\0') && !text.includes('\ufffd'),'Choose a UTF-8 text file.')
  return text
}
export const editOps=['create','replace','patch','remove']
const validText=text=>typeof text==='string' && !text.includes('\0') && text.length<=60000
export function applyEdit(dir,policy,files,edit) {
  const {path:name,op,text}=edit
  const file=resolveFile(dir,name,policy,op==='create')
  if(op==='remove') {
    requireThat(files.has(name),'Only listed files can be removed.')
    unlinkSync(file)
    files.delete(name)
    return
  }
  if(op==='create') {
    requireThat(validText(text),'Provide UTF-8 replacement text.')
    mkdirSync(path.dirname(file),{recursive:true})
    writeFileSync(file,text,{flag:'wx'})
    files.add(name)
    return
  }
  requireThat(files.has(name) && (op==='replace' || op==='patch'),'Choose a listed file.')
  const edits=op==='patch'?edit.edits:[edit]
  requireThat(Array.isArray(edits) && edits.length>=1 && edits.length<=16,'Supply 1–16 replacements for one file.')
  let next=textFile(dir,name,policy), size=0
  const crlf=next.includes('\r\n')
  const norm=s=>crlf?s.replace(/\r?\n/g,'\r\n'):s
  // Check all targets in order before writing anything to the checkout.
  for(const change of edits) {
    requireThat(typeof change?.find==='string' && change.find.length,'Provide a unique replacement target.')
    requireThat(validText(change.text),'Provide UTF-8 replacement text.')
    size+=change.text.length
    requireThat(size<=60000,'Limit replacement text to 60,000 characters per file operation.')
    const match=norm(change.find)
    requireThat(next.includes(match) && next.indexOf(match)===next.lastIndexOf(match),'Replacement must match exactly once in '+name+'.')
    next=next.replace(match,()=>norm(change.text))
  }
  writeFileSync(file,next)
}
export async function dockerStatus(image) {
  try {
    const engine=(await run(root,'docker',['version','--format','{{.Server.Version}}'],{seconds:8})).trim()
    const inspect=async ref=>(await run(root,'docker',['image','inspect','--format','{{.Id}}',ref],{seconds:8})).trim()
    let id
    try {id=await inspect(image)}
    catch(error) {
      // Docker Desktop can briefly lose the tag lookup while still listing an exact local reference.
      if(!/no such image/i.test(error.message)||image.includes('@'))throw error
      const listed=await run(root,'docker',['image','ls','--no-trunc','--format','{{.Repository}}:{{.Tag}} {{.ID}}','--filter','reference='+image],{seconds:8})
      const matches=listed.split(/\r?\n/).map(line=>line.split(' ')).filter(([tag,hash])=>tag===image && /^sha256:[a-f0-9]{64}$/.test(hash))
      if(matches.length!==1)throw error
      id=await inspect(matches[0][1])
      requireThat(id===matches[0][1],'Inconsistent local image ID. Check the Docker image.')
    }
    requireThat(/^sha256:[a-f0-9]{64}$/.test(id),'Choose one installed image.')
    return {engine,image,id}
  } catch(error) {
    return {image,error:'Docker or the local image is unavailable. Start Docker and check the image. '+error.message.slice(0,300)}
  }
}

export const witnessGoBuild=Symbol('Witness Go build')
export const witnessRustBuild=Symbol('Witness Rust build')

export function dockerArgs(policy,name,snapshot,args,options={}) {
  requireThat(!snapshot.includes(','),'Use a temporary directory without commas.')
  return ['run','--rm','--name',name,'--pull=never','-i','--network=none','--read-only',
    ...(name.startsWith('hatt-witness-')?['--label','hatt.witness='+name]:[]),
    '--cap-drop=ALL','--security-opt=no-new-privileges','--user=1000:1000','--pids-limit=128',
    '--cpus='+policy.cpus,'--memory='+policy.memory+'m','--memory-swap='+policy.memory+'m',
    '--mount','type=bind,source='+snapshot+',target=/input,readonly',
    '--tmpfs','/tmp:rw,nosuid,nodev,size=64m,mode=1777','--tmpfs','/work:rw,nosuid,nodev,size='+Math.floor(policy.memory/2)+'m,mode=1777',
    ...(options[witnessGoBuild]===true?['--tmpfs','/witness-go:rw,nosuid,nodev,exec,size='+Math.floor(policy.memory/3)+'m,mode=0700,uid=1000,gid=1000']:[]),
    ...(options[witnessRustBuild]===true?['--tmpfs','/witness-rust:rw,nosuid,nodev,exec,size='+Math.floor(policy.memory/2)+'m,mode=0700,uid=1000,gid=1000']:[]),
    '--env','HOME=/tmp','--workdir=/work','--entrypoint=/bin/sh',policy.imageId,
    '-ec','cp -R /input/. /work/ && exec "$@"','hatt',...args]
}

export async function container(dir,policy,files,command,options={}) {
  requireThat(/^sha256:[a-f0-9]{64}$/.test(policy.imageId),'Verify the Docker image first.')
  requireThat(!options.containerName || /^hatt-witness-[a-f0-9-]{36}$/.test(options.containerName),'Invalid test container.')
  const parent=options.containerName && path.basename(path.dirname(dir))===options.containerName?path.dirname(dir):tmpdir()
  const snapshot=mkdtempSync(path.join(parent,'hatt-input-'))
  const name=options.containerName || 'hatt-'+randomUUID()
  try {
    let size=0
    for(const file of files) {
      options.signal?.throwIfAborted()
      const src=resolveFile(dir,file,policy)
      const info=lstatSync(src)
      requireThat(info.isFile() && (size+=info.size)<=Math.min(256,policy.memory/3)*1024*1024,
        'Container input too large or unsupported. Narrow the allowed paths.')
      const dest=path.join(snapshot,file)
      mkdirSync(path.dirname(dest),{recursive:true})
      copyFileSync(src,dest)
    }
    try {return await run(root,'docker',dockerArgs(policy,name,snapshot,command,options),options)}
    catch(error) {
      await run(root,'docker',['rm','-f',name],{seconds:8}).catch(()=>{})
      throw error
    }
  } finally {
    rmSync(snapshot,{force:true,recursive:true,maxRetries:3})
  }
}

// A fresh stdio session exposes only the one configured tool. No host MCP config is used.
export async function mcp(dir,policy,files,entry,data,signal) {
  const rpc=(method,params,id)=>JSON.stringify({jsonrpc:'2.0',method,params,id})+'\n'
  const protocolVersion='2025-06-18'
  let result, initialized=false
  await container(dir,policy,files,entry.command,{
    signal,max:256000,input:rpc('initialize',{protocolVersion,capabilities:{},clientInfo:{name:'hatt',version:'1'}},1),
    onLine(line,stdin) {
      const response=JSON.parse(line)
      if(response.error) throw Error('MCP server rejected the request.')
      if(!initialized && response.id===1 && response.result?.protocolVersion===protocolVersion) {
        initialized=true
        stdin.write(rpc('notifications/initialized',{}))
        stdin.write(rpc('tools/call',{name:entry.tool,arguments:data},2))
      } else if(initialized && response.id===2 && !result) {
        result=response.result
        stdin.end()
      }
    }
  })
  requireThat(result,'MCP tool did not return a result.')
  return result
}
