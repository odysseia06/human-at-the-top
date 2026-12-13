// Scanning and parsing must not hold the worker's permission and cancellation pipe.
import {Worker,workerData,parentPort} from 'node:worker_threads'
import {createHash} from 'node:crypto'
import {openSync,closeSync,fstatSync,readFileSync,realpathSync} from 'node:fs'
import {deflateRawSync} from 'node:zlib'
import {requireThat,git} from './process.js'
import {manifest,resolveFile} from './sandbox.js'
import {rustEditable} from './witness-rust-source.js'

export const digest=data=>createHash('sha256').update(data).digest('hex')
const omitted=/(?:^|\/)(?:\.codex|\.claude|\.agents|\.mcp\.json|\.claude\.json|\.cargo\/credentials(?:\.toml)?|node_modules|\.venv|__pycache__|\.pytest_cache|\.next|\.nuxt|\.yarn\/cache|\.gradle)(?:\/|$)/i
const testPath=/(?:^|[./_-])(?:specs?|tests?|__tests__|testing|testcases|testdata|fixtures?|__mocks__|conftest)(?:[./_-]|$)/i
const changeable=path=>/\.(?:[cm]?[jt]sx?|py|go)$/i.test(path) && !testPath.test(path) &&
  !/(?:^|\/)(?:jest|vite|vitest|playwright|babel|webpack)\.config\.|\.d\.[cm]?ts$/i.test(path)

function read(dir,path,policy) {
  const name=resolveFile(dir,path,policy)
  const fd=openSync(name,'r')
  try {
    const stat=fstatSync(fd)
    if(!stat.isFile() || stat.nlink!==1 || stat.size>2**20 || realpathSync.native(name)!==name)return
    const bytes=readFileSync(fd)
    const text=bytes.toString('utf8')
    if(bytes.length!==stat.size || text.includes('\0') || !bytes.equals(Buffer.from(text)))return
    return text
  } finally {closeSync(fd)}
}

async function scan({dir,policy,mode}) {
  const canonical=realpathSync.native(dir)
  requireThat(canonical===dir || (process.platform==='win32' && canonical.toLowerCase()===dir.toLowerCase()),
    'The checkout path changed. Reconnect the project.')
  dir=canonical
  const head=()=>git(dir,['rev-parse','--verify','HEAD^{commit}'])
  const revision=await head()
  const names=[...new Set((await manifest(dir,policy)).filter(name=>!omitted.test(name)))].sort()
  const sources=new Map(), entries=[], warnings=[], blobs=new Map()
  let bytes=0, skipped=0
  requireThat(names.length<=30000,'Over 30,000 files. Narrow the implementer’s file scope before discovering tests.')
  for(const path of names) {
    let text
    try {text=read(dir,path,policy)} catch { /* Links, missing paths and special files are excluded. */ }
    if(text===undefined) {skipped++;continue}
    bytes+=Buffer.byteLength(text)
    requireThat(bytes<=64*2**20,'Over 64 MiB of text. Narrow the implementer’s file scope before discovering tests.')
    const hash=digest(text)
    entries.push([path,hash])
    if(mode==='discover') {
      sources.set(path,text)
      if(!blobs.has(hash))blobs.set(hash,deflateRawSync(text,{level:2}))
    }
  }
  requireThat(await head()===revision,'HEAD changed during capture. Discover tests again.')
  const fingerprint=digest(JSON.stringify([revision,entries]))
  if(mode!=='discover')return {fingerprint}
  if(skipped)warnings.push(skipped+' non-text, missing, linked or oversized files omitted. Only UTF-8 files up to 1 MiB are captured.')
  const {discoverTests}=await import('./witness-discovery.js')
  const result=discoverTests(sources)
  const tests=result.tests
  const testFiles=new Set(tests.map(t=>t.path))
  // A Rust source file can contain production code followed by its unit tests.
  const changeableFiles=[...sources.keys()].filter(name=>name.endsWith('.rs')
    ?!result.rustTestFiles.has(name)&&rustEditable(name,sources.get(name)):!testFiles.has(name)&&changeable(name))
  const details={version:1,head:revision,entries,fingerprint,tests,changeableFiles,warnings:[...warnings,...result.warnings]}
  const data=JSON.stringify(details)
  requireThat(Buffer.byteLength(data)<=12*2**20,'The test index is too large. Narrow the implementer’s file scope.')
  return {data,blobs}
}

if(workerData?.hattCapture) {
  scan(workerData).then(result=>parentPort.postMessage(result),error=>parentPort.postMessage({error:error.message}))
}

export function capture(dir,policy,mode,signal) {
  signal?.throwIfAborted()
  return new Promise((resolve,reject)=>{
    const worker=new Worker(new URL(import.meta.url),{
      workerData:{hattCapture:true,dir,policy:{paths:policy.paths,exclude:policy.exclude},mode},
      // Environment keys become case-sensitive in Windows worker threads.
      env:{...process.env,PATH:process.env.PATH},
      execArgv:[],resourceLimits:{maxOldGenerationSizeMb:512}
    })
    const stop=message=>{void worker.terminate();reject(Error(message))}
    const cancel=()=>stop('Discovery cancelled.')
    const timer=setTimeout(()=>stop('Timed out reading the checkout. Narrow the implementer’s file scope.'),90000)
    signal?.addEventListener('abort',cancel,{once:true})
    worker.once('message',value=>value.error?reject(Error(value.error)):resolve(value))
    worker.once('error',reject)
    worker.once('exit',()=>{
      clearTimeout(timer)
      signal?.removeEventListener('abort',cancel)
      reject(Error('The source reader stopped before capture completed.'))
    })
  })
}
