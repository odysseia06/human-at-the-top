import {posix,win32} from 'node:path'
import {permitted,safeName} from './policy.js'
import {windows} from './process.js'
import {textFile} from './sandbox.js'
import {rustTargetSelector} from './witness-discovery.js'
import {rustCommand} from './witness-rust-runtime.js'

const displayLimit=16_000
const libraries=new Set(['lib','rlib','dylib','cdylib','staticlib'])
const identifier=/^[_\p{XID_Start}][_\p{XID_Continue}]*$/u
const cargoName=/^[A-Za-z0-9_][A-Za-z0-9_-]*$/
const missingCrate=/no matching package named [^\r\n]+ found|attempting to make an HTTP request, but --offline was specified|can't checkout from [^\r\n]+: you are in the offline mode/i
const offlineFetch=/(?:failed to download|unable to update) [^\r\n]+[\s\S]*offline/i
const missingDependency=message=>missingCrate.test(message) || offlineFetch.test(message)
const validLine=value=>Number.isSafeInteger(value) && value>0
const rustFile=value=>safeName(value) && value.endsWith('.rs')

export function rustReason(test,runtime) {
  if(test?.reason)return test.reason
  if(runtime!=='docker' && (runtime!=='mxc' || !windows))return runtime==='linux'?
    'On Linux, choose Docker for the implementer environment to run Rust tests.':'Select an available offline Witness runtime.'
  if(test?.framework!=='rust' || !rustFile(test.path) || !validLine(test.line) ||
      !validLine(test.endLine) || test.endLine<test.line)
    return 'The test has no exact Rust source declaration.'
  if(!rustFile(test.rustTargetPath))return 'Discover tests again to capture this Rust test’s Cargo target.'
  if(test.rustManifest==='')return 'Include the package Cargo.toml in the file scope and discover tests again.'
  if(!Array.isArray(test.ancestors) || test.ancestors.length>30 || ![...test.ancestors,test.name].every(name=>
    typeof name==='string' && name.length<=512 && identifier.test(name)) ||
    test.selector!==[...test.ancestors,test.name].join('::') || test.selector.length>4096)
    return 'The Rust runner requires the literal name of one libtest case.'
  return ''
}

function report(command,status,detail,output='',overLimit=false,assertionHit=false) {
  const clean=output.replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g,'').trim()
  return {status,detail,command,output:clean.slice(0,displayLimit),truncated:overLimit || clean.length>displayLimit,assertionHit}
}

const nativePath=(path,value)=>path===win32 && value.startsWith('\\\\?\\')?value.slice(4):value

function stagedPath(path,stage,cwd,value) {
  if(typeof value!=='string' || !value || /[\u0000-\u001f]/.test(value))return ''
  const name=nativePath(path,value)
  // Drive-relative paths on Windows do not resolve against the workspace.
  if(path===win32 && !path.isAbsolute(name) && /^[A-Za-z]:/.test(name))return ''
  const full=path.isAbsolute(name)?name:path.join(cwd,name)
  const relative=path.relative(stage,full).split(path.sep).join('/')
  return safeName(relative)?relative:''
}

function scopedManifest(files,sourcePath) {
  for(let dir=posix.dirname(sourcePath);;dir=posix.dirname(dir)) {
    const manifest=posix.join(dir,'Cargo.toml')
    if(files.has(manifest))return manifest
    if(dir==='.')return ''
  }
}

function targetKind(target) {
  if(!Array.isArray(target?.kind) || !target.kind.length)return ''
  if(target.kind.every(kind=>libraries.has(kind)))return 'lib'
  return target.kind.length===1 && ['bin','test'].includes(target.kind[0])?target.kind[0]:''
}

function resolveTarget(metadata,{path,stage,manifest,test,sources,files,changedPath}) {
  const absolute=value=>typeof value==='string' && path.isAbsolute(nativePath(path,value))
  const within=value=>absolute(value)?stagedPath(path,stage,stage,value):''
  if(metadata?.version!==1 || !absolute(metadata.workspace_root) || !Array.isArray(metadata.packages) ||
      !Array.isArray(metadata.workspace_members))return null
  const workspace=nativePath(path,metadata.workspace_root)
  const workspaceManifest=within(path.join(workspace,'Cargo.toml'))
  if(!files.has(workspaceManifest))return null
  const packages=metadata.packages.filter(pkg=>within(pkg?.manifest_path)===manifest)
  if(packages.length!==1)return null
  const pkg=packages[0]
  if(typeof pkg.id!=='string' || !metadata.workspace_members.includes(pkg.id) ||
      typeof pkg.name!=='string' || !cargoName.test(pkg.name) || !Array.isArray(pkg.targets))return null
  const reachable=[]
  for(const target of pkg.targets) {
    const targetPath=within(target?.src_path)
    if(!files.has(targetPath) || target.test===false || !targetKind(target))continue
    const selector=rustTargetSelector({test,targetPath,sources})
    if(selector)reachable.push({target,targetPath,selector})
  }
  if(reachable.length!==1)return null
  const [{target,targetPath,selector}]=reachable
  if(targetPath!==test.rustTargetPath || selector!==test.selector || target.test!==true ||
      typeof target.name!=='string' || !cargoName.test(target.name) || target['required-features']?.length)return null
  const kind=targetKind(target)
  // The dependency report is bounded. Don't spend it on vendored packages
  // before reaching the selected target. Keep the full scan for an external
  // path dependency whose manifest is absent from --no-deps metadata.
  const depTargets=[target.name]
  if(changedPath) {
    const edited=scopedManifest(files,changedPath)
    const member=metadata.packages.find(p=>edited && within(p.manifest_path)===edited)
    if(member) {
      for(const item of member.targets)if(targetKind(item)==='lib' || item.kind?.includes('proc-macro'))
        depTargets.push(item.name)
    } else depTargets.length=0
  }
  return {path,stage,workspace,workspaceManifest,pkg,target,kind,targetPath,within,depTargets}
}

// Cargo exposes the target's test flag in metadata but omits its harness flag.
// Refuse harness overrides, including TOML quoted or escaped keys.
function customHarness(source) {
  const keys=source.replace(/\\(?:u([0-9A-Fa-f]{4})|U([0-9A-Fa-f]{8}))/g,(match,short,long)=>{
    const number=parseInt(short||long,16)
    return number<128?String.fromCharCode(number):match
  })
  return /(?:^|[,{.])[ \t]*(?:harness|"harness"|'harness')[ \t]*=[ \t]*false\b/m.test(keys)
}

function artifactDepFiles(path,artifact) {
  const filenames=Array.isArray(artifact.filenames)?artifact.filenames:[]
  const executable=typeof artifact.executable==='string'?artifact.executable:''
  const result=new Set()
  for(const filename of [executable,...filenames]) {
    if(typeof filename!=='string' || !path.isAbsolute(nativePath(path,filename)))continue
    const absolute=nativePath(path,filename)
    const parent=path.dirname(absolute)
    const basename=path.basename(absolute)
    const [profile,kind,,hash,output]=path.normalize(parent).split(path.sep).slice(-5)
    const artifactDirectory=profile==='debug' && kind==='build' && /^[a-f0-9]+$/.test(hash) && output==='out'
    if(path.basename(parent)!=='deps' && !artifactDirectory)continue
    const stem=basename.replace(/\.(?:exe|dll(?:\.lib)?|lib|dylib|so|a|rlib|rmeta)$/,'')
    if(/\.(?:dylib|so|a|rlib|rmeta)$/.test(basename) && stem.startsWith('lib'))result.add(path.join(parent,stem.slice(3)+'.d'))
    else if(filename===executable || stem!==basename)result.add(path.join(parent,stem+'.d'))
  }
  return result
}

function depSources(content,{path,stage,workspace}) {
  const sources=new Set()
  // rustc writes a phony target for every input. Read single-path records
  // rather than splitting the list in the first rule on whitespace.
  for(const line of content.split(/\r?\n/)) {
    if(!line || line.startsWith('#') || !line.endsWith(':'))continue
    const raw=line.slice(0,-1).replace(/\\([ #])/g,'$1').replaceAll('$$','$')
    const name=stagedPath(path,stage,workspace,raw)
    if(name)sources.add(name)
  }
  return sources
}

function completedCase(lines,selector) {
  const starts=lines.filter(line=>/^running \d+ tests?$/.test(line))
  const completed=lines.filter(line=>/^test .+ \.\.\. (?:ok|FAILED|ignored(?:,.*)?|bench:.*)$/.test(line))
  const totals=lines.filter(line=>line.startsWith('test result: '))
  const count=/^test result: (ok|FAILED)\. (\d+) passed; (\d+) failed; 0 ignored; 0 measured; \d+ filtered out(?:; finished in \d+(?:\.\d+)?s)?$/.exec(totals[0]||'')
  const outcome=completed[0]?.slice(`test ${selector} ... `.length)
  if(starts.length!==1 || starts[0]!=='running 1 test' || completed.length!==1 || totals.length!==1 ||
      !completed[0].startsWith(`test ${selector} ... `) || lines.indexOf(starts[0])>=lines.indexOf(completed[0]) ||
      lines.indexOf(completed[0])>=lines.indexOf(totals[0]) || totals[0]!==lines.at(-1))return ''
  if(outcome==='ok' && count?.[1]==='ok' && count[2]==='1' && count[3]==='0')return outcome
  if(outcome==='FAILED' && count?.[1]==='FAILED' && count[2]==='0' && count[3]==='1')return outcome
  return ''
}

function assertionFailed(lines,scope,test,assertion) {
  if(assertion?.attributable!==true || !validLine(assertion.column))return false
  const macro=/^(?:(?:::)?(?:std|core)::)?(?:debug_)?(assert(?:_eq|_ne)?)\s*!/.exec(assertion.text||'')?.[1]
  if(!macro)return false
  const headers=lines.map((line,i)=>/^thread '[^']+'(?: \(\d+\))? panicked at /.test(line)?i:-1).filter(i=>i>=0)
  const header=`---- ${test.selector} stdout ----`
  if(headers.length!==1 || lines.filter(line=>line===header).length!==1 || headers[0]<=lines.indexOf(header))return false
  const at=headers[0]
  const failureHeading=lines.indexOf('failures:')
  const failureList=lines.lastIndexOf('failures:')
  if(failureHeading<0 || failureHeading>=lines.indexOf(header) || failureList<=at || lines[failureList+1]!==`    ${test.selector}`)return false
  const panic=/^thread '([^']+)'(?: \(\d+\))? panicked at (.+):(\d+):(\d+):$/.exec(lines[at])
  if(!panic || panic[1]!==test.selector || Number(panic[3])!==assertion.line || Number(panic[4])!==assertion.column ||
      stagedPath(scope.path,scope.stage,scope.workspace,panic[2])!==test.path)return false
  const message=lines[at+1]||''
  const expected=macro==='assert_eq'?'==':macro==='assert_ne'?'!=':''
  if(!expected)return typeof assertion.panicMessage==='string'?message===assertion.panicMessage:message.startsWith('assertion failed: ')
  const prefix=`assertion \`left ${expected} right\` failed`
  return message===prefix || message.startsWith(prefix+': ')
}

export function rustReport(command,raw,exitCode,scope,test,assertion,changedPath,dependencies=[]) {
  const {path}=scope
  const artifacts=[]
  const depInfo=new Map()
  const lines=[]
  const diagnostics=[]
  let built
  for(const line of raw.split(/\r?\n/)) {
    if(!line.trim())continue
    if(line.startsWith('{')) {
      let event
      try {event=JSON.parse(line)}catch{}
      if(built===undefined) {
        if(event?.reason==='compiler-artifact') {artifacts.push(event);continue}
        if(event?.reason==='build-script-executed')continue
        if(event?.reason==='compiler-message') {if(typeof event.message?.rendered==='string')diagnostics.push(event.message.rendered);continue}
        if(event?.reason==='build-finished' && typeof event.success==='boolean') {built=event.success;continue}
      } else if(event?.reason==='build-finished' || event?.reason==='compiler-artifact') {
        return report(command,'inconclusive','Cargo reported more than one build result.')
      }
    }
    lines.push(line)
  }
  const display=(built===true?[...lines,...diagnostics]:[...diagnostics,...lines]).join('\n')
  if(built!==true)return report(command,'inconclusive',built===false?'Cargo reported a build error.':'Cargo did not report a completed build.',display)
  const tests=artifacts.filter(artifact=>artifact.profile?.test===true)
  const artifact=tests[0]
  if(tests.length!==1 || artifact.package_id!==scope.pkg.id || artifact.target?.name!==scope.target.name ||
      targetKind(artifact.target)!==scope.kind || scope.within(artifact.target.src_path)!==scope.targetPath ||
      typeof artifact.executable!=='string')
    return report(command,'inconclusive','Cargo did not build exactly the selected test target.',display)
  for(const entry of dependencies) {
    if(typeof entry?.path!=='string' || typeof entry.content!=='string' || !path.isAbsolute(nativePath(path,entry.path)))
      return report(command,'inconclusive','Cargo returned an invalid Rust dependency record.',display)
    const name=path.normalize(nativePath(path,entry.path))
    if(depInfo.has(name))return report(command,'inconclusive','Cargo reported contradictory Rust dependency records.',display)
    depInfo.set(name,entry.content)
  }
  const sourcesFor=item=>new Set([...artifactDepFiles(path,item)].flatMap(file=>
    depInfo.has(file)?[...depSources(depInfo.get(file),scope)]:[]))
  if(!sourcesFor(artifact).has(test.path))
    return report(command,'inconclusive','Cargo did not verify the captured test file in the selected build.',display)
  // Cargo may build other executables for an integration test. Those
  // executables and the package build script do not establish participation.
  const relevant=item=>item===artifact || targetKind(item.target)==='lib' ||
    Array.isArray(item.target?.kind) && item.target.kind.includes('proc-macro')
  if(changedPath && !artifacts.some(item=>relevant(item) && sourcesFor(item).has(changedPath)))
    return report(command,'inconclusive','Cargo did not verify the changed file in the selected test’s build.',display)
  const completed=completedCase(lines,test.selector)
  if(!completed)return report(command,'inconclusive','Libtest did not complete exactly the selected test.',display)
  const failed=completed==='FAILED'
  if(exitCode!==(failed?101:0))return report(command,'inconclusive','The libtest result disagreed with the Cargo process result.',display)
  return report(command,failed?'failed':'passed',`The selected Rust test ${failed?'failed':'passed'}.`,display,false,
    failed && assertionFailed(lines,scope,test,assertion))
}

export async function runRust(context) {
  const {dir,files,policy,test,assertion,signal,seconds=45,runtime,changedPath}=context
  signal?.throwIfAborted()
  const reason=rustReason(test,runtime)
  if(reason)return report([],'inconclusive',reason)
  const staged=new Set(files)
  const inScope=name=>staged.has(name) && permitted(policy,name)
  if(![test.path,test.rustTargetPath].every(inScope))
    return report([],'error','The selected Rust test or target is outside the staged files.')
  if(assertion && (!validLine(assertion.line) || assertion.line<test.line || assertion.line>test.endLine))
    return report([],'inconclusive','The selected assertion is outside the Rust test declaration.')
  if(changedPath && (!rustFile(changedPath) || !inScope(changedPath) || posix.basename(changedPath)==='build.rs'))
    return report([],'inconclusive','The Rust runner needs a staged implementation file for the change.')
  if(!Number.isFinite(seconds) || seconds<=0)throw Error('Witness needs a positive runtime budget.')
  const manifest=scopedManifest(staged,test.rustTargetPath)
  if(!manifest || !permitted(policy,manifest))return report([],'inconclusive','The selected Rust test requires a captured Cargo.toml.')
  const deadline=Date.now()+seconds*1000
  const execute=(args,options,workspaceManifest)=>{
    const remaining=(deadline-Date.now())/1000
    if(remaining<=0)throw Error('Timed out after '+seconds+'s.')
    return rustCommand({...context,seconds:remaining,workspaceManifest},args,options)
  }
  const selectors=['--offline','--color','never','--manifest-path',manifest]
  const metadata=['metadata',...selectors,'--format-version','1','--no-deps']
  let command=['cargo',...metadata]
  const errorReport=error=>{
    signal?.throwIfAborted()
    if(runtime==='docker' && error.exitCode===137)
      return report(command,'error','Docker stopped Cargo with exit 137. Increase the implementer’s Docker memory limit.',error.message)
    if(missingDependency(error.message)) {
      const source=runtime==='docker'?'Use a captured Cargo vendor directory and its source configuration.':
        'Use captured vendored dependencies or an available local Cargo cache.'
      return report(command,'inconclusive','Cargo could not resolve a dependency offline. '+source,error.message)
    }
    const overLimit=error.message.startsWith('Output too large.')
    const timedOut=error.message.startsWith('Timed out after ')
    return report(command,'error',overLimit?'The Cargo runner exceeded its output limit.':
      timedOut?'The Cargo runner exceeded its time budget.':'The isolated Cargo runner could not complete.',error.message,overLimit)
  }
  let scope
  try {
    if(customHarness(textFile(dir,manifest,policy)))
      return report(command,'inconclusive','Cargo targets with custom test harnesses are unsupported.')
    const cached=new Map()
    const sources={has:inScope,get:name=>{
      if(!inScope(name))return undefined
      if(!cached.has(name))cached.set(name,textFile(dir,name,policy))
      return cached.get(name)
    }}
    const raw=await execute(metadata)
    signal?.throwIfAborted()
    const path=runtime==='mxc'?win32:posix
    const stage=runtime==='mxc'?nativePath(path,dir):'/work'
    scope=resolveTarget(JSON.parse(raw),{path,stage,manifest,test,sources,files:staged,changedPath})
  }catch(error){return errorReport(error)}
  if(!scope)return report(command,'inconclusive','Cargo did not verify one standard target and module path for the selected Rust test.')
  const targetArgs=scope.kind==='lib'?['--lib']:[`--${scope.kind}`,scope.target.name]
  const args=['test',...selectors,'--package',scope.pkg.name,...targetArgs,'--message-format=json','--','--color','never','--exact',test.selector]
  command=['cargo',...args]
  try {
    const {stdout,depInfo}=await execute(args,{includeDepInfo:true,depTargets:scope.depTargets},scope.workspaceManifest)
    signal?.throwIfAborted()
    return rustReport(command,stdout,0,scope,test,assertion,changedPath,depInfo)
  }catch(error) {
    signal?.throwIfAborted()
    if(typeof error.stdout!=='string' || !error.stdout || !Number.isInteger(error.exitCode) ||
        (runtime==='docker' && error.exitCode===137) ||
        (!/"reason":"build-finished","success":true/.test(error.stdout) && missingDependency(error.message)) ||
        /^(?:Output too large\.|Timed out after )/.test(error.message))return errorReport(error)
    return rustReport(command,error.stdout,error.exitCode,scope,test,assertion,changedPath,error.depInfo)
  }
}
