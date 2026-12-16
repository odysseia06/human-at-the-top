import {posix,win32} from 'node:path'
import {isolated} from './isolation.js'
import {container,textFile,witnessGoBuild} from './sandbox.js'
import {permitted,safeName} from './policy.js'
import {windows} from './process.js'

const displayLimit=16_000
const transportLimit=96_000
const testFile=/_test\.go$/
const validLine=line=>Number.isSafeInteger(line) && line>0
const goTestName=/^Test(?:[^\p{Ll}][\p{L}\p{Nd}_]*)?$/u
const directFailure=/^([\p{L}_][\p{L}\p{Nd}_]*)\.(?:Errorf?|Fatalf?)\s*\(/u
const dependencyFormat=String.raw`{{if not .Standard}}{{$dir := .Dir}}{{range .GoFiles}}{{printf "%x\t%x\n" $dir .}}{{end}}{{end}}`
const offlineGo=`scratch=$(mktemp -d /witness-go/build.XXXXXXXX)
export HOME="$scratch" TMPDIR="$scratch" GOENV=off GOFLAGS= GOTOOLCHAIN=local GOWORK=off GOPROXY=off GOSUMDB=off CGO_ENABLED=0
export GOPATH="$scratch/go" GOCACHE="$scratch/cache" GOMODCACHE="$scratch/modules" GOTELEMETRYDIR="$scratch/telemetry"
exec go "$@"`

export function goReason(test,runtime) {
  if(test?.reason)return test.reason
  if(runtime!=='docker' && (runtime!=='mxc' || !windows))return runtime==='linux'?
    'On Linux, choose Docker for the implementer environment to run Go tests.':'Select an available offline Witness runtime.'
  if(test?.framework!=='go' || !safeName(test.path) || !testFile.test(test.path) || !validLine(test.line))
    return 'The test has no exact Go source declaration.'
  if(typeof test.name!=='string' || test.name.length>512 || !goTestName.test(test.name) ||
      /[^\p{L}\p{Nd}_]/u.test(test.name) || test.selector!==test.name || (test.ancestors?.length ?? 0)!==0 || test.suite)
    return 'The Go runner requires the literal name of one top-level test.'
  return ''
}

function report(command,status,detail,output='',overLimit=false,assertionHit=false) {
  const clean=output.replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g,'').trim()
  return {status,detail,command,output:clean.slice(0,displayLimit),truncated:overLimit || clean.length>displayLimit,assertionHit}
}

function runScope(files,testPath) {
  const directory=posix.dirname(testPath)
  for(let dir=directory;;dir=posix.dirname(dir)) {
    if(files.includes(posix.join(dir,'go.mod'))) {
      const mode=files.includes(posix.join(dir,'vendor/modules.txt'))?'vendor':'readonly'
      return {directory,mode}
    }
    if(dir==='.')return null
  }
}

function compiledSource(list,packageDir,scope,changedPath,path) {
  const target=path.join(packageDir,...posix.relative(scope,changedPath).split('/'))
  let compiled=false
  for(const line of list.split(/\r?\n/)) {
    if(!line)continue
    const row=/^((?:[a-f0-9]{2})+)\t((?:[a-f0-9]{2})+)$/.exec(line)
    if(!row)throw Error('Invalid Go dependency file record.')
    const [dir,file]=row.slice(1).map(value=>Buffer.from(value,'hex').toString('utf8'))
    if(!path.isAbsolute(dir) || path.isAbsolute(file))continue
    if(path.relative(target,path.join(dir,file))==='')compiled=true
  }
  return compiled
}

function standaloneLogLines(source,test,assertion) {
  const receiver=directFailure.exec(assertion?.text||'')?.[1]
  const lines=new Set()
  if(!receiver || !validLine(test.endLine) || /(?:\/\/|\/\*)line[ \t]/.test(source))return lines
  // Keep line offsets while masking comments and literals, including raw
  // strings that can contain a line which looks like a standalone log call.
  const masked=source.replace(/\/\/[^\r\n]*|\/\*[\s\S]*?\*\/|`[^`]*`|"(?:[^\r\n"\\]|\\.)*"|'(?:[^\r\n'\\]|\\.)*'/g,
    token=>token.replace(/[^\r\n]/g,' '))
  const declaration=masked.split(/\r?\n/).slice(test.line-1,test.endLine).join('\n')
  const header=/^\s*func\s+([\p{L}_][\p{L}\p{Nd}_]*)\s*\(\s*([\p{L}_][\p{L}\p{Nd}_]*)\s*\*\s*[\p{L}_][\p{L}\p{Nd}_]*\.T\s*,?\s*\)\s*\{/u.exec(declaration)
  if(header?.[1]!==test.name || header[2]!==receiver)return lines
  const body=declaration.slice(header[0].length)
  // A bare receiver use can shadow, replace or pass the receiver to another
  // function. In that case the source cannot establish any log-only location.
  for(const word of body.matchAll(/[\p{L}_][\p{L}\p{Nd}_]*/gu)) {
    const end=word.index+word[0].length
    if(word[0]===receiver && !/^\s*\./.test(body.slice(end,end+64)))return lines
  }
  for(const [i,line] of declaration.split('\n').entries()) {
    const log=/^[ \t]*([\p{L}_][\p{L}\p{Nd}_]*)[ \t]*\.[ \t]*Logf?[ \t]*\([\p{L}\p{Nd}_ ,\t+-]*\)[ \t]*;?[ \t]*$/u.exec(line)
    if(log?.[1]===receiver)lines.add(test.line+i)
  }
  return lines
}

// go test wraps ordinary process output in JSON output events. Only the
// package's ordered start, run and terminal events count as execution evidence.
export function goReport(command,raw,failed,packageName,test,assertion,testSource='') {
  const output=[]
  const events=[]
  try {
    for(const line of raw.split(/\r?\n/)) {
      if(!line)continue
      const event=JSON.parse(line)
      if(typeof event?.Action!=='string')throw Error('Missing Go event action.')
      events.push(event)
      if(typeof event.Output==='string')output.push(event.Output)
      if(events.length>1200)throw Error('Too many Go events.')
    }
  }catch{
    return report(command,'error','Go did not produce a complete test report.',raw)
  }
  const display=output.join('')
  if(events.some(event=>['build-fail','build-output'].includes(event.Action)))
    return report(command,'inconclusive','Go reported a build error.',display)
  if(!events.length || events.some(event=>event.Package!==packageName ||
      !['start','run','output','pause','cont','pass','fail','skip'].includes(event.Action)))
    return report(command,'error','Go reported an unexpected package or an incomplete result.',display)
  const packageEvents=events.filter(event=>event.Test===undefined && event.Action!=='output')
  const testEvents=events.filter(event=>event.Test!==undefined)
  if(testEvents.some(event=>event.Test!==test.name))
    return report(command,'inconclusive','Go reported an additional test or subtest.',display)
  if(packageEvents.length!==2 || packageEvents[0]!==events[0] || packageEvents[0].Action!=='start' ||
      packageEvents[1]!==events.at(-1) || !['pass','fail','skip'].includes(packageEvents[1].Action))
    return report(command,'error','Go did not complete one package result.',display)
  const runs=testEvents.filter(event=>event.Action==='run')
  const outcomes=testEvents.filter(event=>['pass','fail','skip'].includes(event.Action))
  if(runs.length!==1 || outcomes.length!==1 || runs[0]!==testEvents[0] || outcomes[0]!==testEvents.at(-1))
    return report(command,'inconclusive','The Go selector did not complete exactly one test.',display)
  const transitions=testEvents.slice(1,-1).map(event=>event.Action).filter(action=>action!=='output')
  if(transitions.length && transitions.join(',')!=='pause,cont')
    return report(command,'inconclusive','The Go test reported contradictory state transitions.',display)
  const result=outcomes[0].Action
  if(result==='skip' || packageEvents[1].Action==='skip')
    return report(command,'inconclusive','The selected Go test was skipped.',display)
  if(result!==packageEvents[1].Action || failed!==(result==='fail'))
    return report(command,'inconclusive','The Go test result disagreed with the package or process result.',display)
  const failedTest=result==='fail'
  // Only a directly located testing.T failure can establish attribution. Go
  // provides no structured caller location for failures reported by helpers.
  const logLines=failedTest?standaloneLogLines(testSource,test,assertion):new Set()
  const basename=posix.basename(test.path)
  const located=testEvents.filter(event=>event.Action==='output').flatMap(event=>{
    const match=/^\s+([^\s:/\\]+\.go):([1-9][0-9]*): /.exec(event.Output||'')
    if(!match || match[1]===basename && logLines.has(Number(match[2])))return []
    return [{file:match[1],line:Number(match[2])}]
  })
  if(/(?:^|\n)(?:panic:|fatal error:|unexpected fault address )/.test(display))
    return report(command,'inconclusive','The Go process reported a panic or runtime error.',display)
  const assertionHit=failedTest && located.length===1 && located[0].file===basename &&
    located[0].line===assertion?.line && directFailure.test(assertion?.text||'')
  return report(command,failedTest?'failed':'passed',`The selected Go test ${failedTest?'failed':'passed'}.`,display,false,assertionHit)
}

export async function runGo({dir,files,policy,test,assertion,signal,seconds=45,runtime,containerName,changedPath}) {
  signal?.throwIfAborted()
  const reason=goReason(test,runtime)
  if(reason)return report([],'inconclusive',reason)
  if(!files.includes(test.path) || !permitted(policy,test.path))
    return report([],'error','The selected Go test is outside the staged files.')
  if(assertion && (!validLine(assertion.line) || assertion.line<test.line ||
      (validLine(test.endLine) && assertion.line>test.endLine)))
    return report([],'inconclusive','The selected assertion is outside the Go test declaration.')
  if(!Number.isFinite(seconds) || seconds<=0)throw Error('Witness needs a positive runtime budget.')
  if(changedPath && (!files.includes(changedPath) || !permitted(policy,changedPath) || !/\.go$/.test(changedPath) || testFile.test(changedPath)))
    return report([],'inconclusive','The Go runner needs a staged implementation file for the change.')
  const scope=runScope(files,test.path)
  if(!scope)return report([],'inconclusive','The selected Go test requires a captured go.mod.')
  const {directory,mode}=scope
  const prefix=['-C',directory==='.'?'.':'./'+directory]
  const settings=['-mod='+mode,'-p=2']
  const selector='^'+test.name+'$'
  const args=[...prefix,'test','-json','-count=1','-run',selector,...settings,'.']
  const command=['go',...args]
  const deadline=Date.now()+seconds*1000
  const execute=args=>{
    const remaining=(deadline-Date.now())/1000
    if(remaining<=0)throw Error('Timed out after '+seconds+'s.')
    const options={signal,seconds:remaining,max:transportLimit,captureFailure:true,containerName}
    return runtime==='mxc'?isolated(dir,'go',args,options,{kind:'go',write:true}):
      container(dir,policy,files,['/bin/sh','-ec',offlineGo,'hatt-go',...args],{...options,[witnessGoBuild]:true})
  }
  const failed=error=>{
    signal?.throwIfAborted()
    const overLimit=error.message.startsWith('Output too large.')
    const timedOut=error.message.startsWith('Timed out after ')
    return report(command,'error',overLimit?'The Go runner exceeded its output limit.':
      timedOut?'The Go runner exceeded its time budget.':'The isolated Go runner could not complete.',
    error.stdout?.trim()||error.message,overLimit)
  }
  let packageInfo
  try {
    const list=await execute([...prefix,'list','-json=Dir,ImportPath,TestGoFiles,XTestGoFiles',...settings,'.'])
    signal?.throwIfAborted()
    packageInfo=JSON.parse(list)
  }catch(error){return failed(error)}
  const basename=posix.basename(test.path)
  const testFiles=[packageInfo?.TestGoFiles,packageInfo?.XTestGoFiles].flatMap(files=>Array.isArray(files)?files:[])
  if(typeof packageInfo?.ImportPath!=='string' || !packageInfo.ImportPath || testFiles.filter(file=>file===basename).length!==1)
    return report(command,'inconclusive','Go did not include the captured test file in one package for this runtime.')
  // Discovery blocks duplicate exact names in a Go package. Refuse unindexed
  // active test files if this was called without a complete staged capture.
  if(testFiles.some(file=>!safeName(file) || posix.basename(file)!==file || !files.includes(posix.join(directory,file))))
    return report(command,'inconclusive','Go reported a test file outside the staged package.')
  let testSource=''
  try {
    if(assertion)testSource=textFile(dir,test.path,policy)
    if(changedPath) {
      const path=runtime==='mxc'?win32:posix
      const packageDir=path.join(runtime==='mxc'?dir:'/work',...directory.split('/'))
      if(typeof packageInfo.Dir!=='string' || !path.isAbsolute(packageInfo.Dir) || path.relative(packageDir,packageInfo.Dir)!=='')
        return report(command,'inconclusive','Go did not verify the selected package directory.')
      const dependencies=await execute([...prefix,'list','-deps','-test','-f',dependencyFormat,...settings,'.'])
      signal?.throwIfAborted()
      if(!compiledSource(dependencies,packageInfo.Dir,directory,changedPath,path))
        return report(command,'inconclusive','Go did not include the changed file in the selected test’s build.')
    }
  }catch(error){return failed(error)}
  try {
    const raw=await execute(args)
    signal?.throwIfAborted()
    return goReport(command,raw,false,packageInfo.ImportPath,test,assertion,testSource)
  }catch(error) {
    signal?.throwIfAborted()
    if(!error.stdout || /^(?:Output too large\.|Timed out after )/.test(error.message))return failed(error)
    return goReport(command,error.stdout,true,packageInfo.ImportPath,test,assertion,testSource)
  }
}
