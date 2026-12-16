import {randomUUID} from 'node:crypto'
import {isolated} from './isolation.js'
import {container} from './sandbox.js'
import {permitted,safeName} from './policy.js'
import {linux,localSandbox} from './process.js'
import {javascriptInput,nodeSelected,vitestSelected} from './witness-javascript.js'
import {pythonHarness} from './witness-python.js'

const transportLimit=96000
const displayLimit=16000
const pythonFrameworks=new Set(['pytest','unittest'])
const frameworks=new Set(['node','vitest',...pythonFrameworks])
const jsSource=/\.[cm]?[jt]s$/i
const vitestSource=/\.(?:[cm]?[jt]s|[jt]sx)$/i
const pythonSource=/\.py$/i
const cleanName=name=>typeof name==='string' && name.trim() && name.length<=1000 && !/[\u0000-\u001f]/.test(name)
const validLine=line=>Number.isSafeInteger(line) && line>0
const exactPattern=name=>new RegExp('^(?:'+name.replace(/[.*+?^${}()|[\]\\]/g,'\\$&')+')(?![\\s\\S])').source
const ancestorsOf=test=>test.ancestors ?? (test.suite?test.suite.split(' > '):[])

function exactSelector(test,ancestors) {
  const names=[...ancestors,test.name]
  if(test.framework==='pytest')return [test.path,...names].join('::')
  if(test.framework==='unittest')return [test.path.replace(/\.py$/i,'').replaceAll('/','.'),...names].join('.')
  return names.join(test.framework==='vitest'?' > ':' ')
}

export function runnerReason(test,runtime) {
  if(test?.reason)return test.reason
  if(!frameworks.has(test?.framework))return 'Exact isolated execution is unavailable for this test framework.'
  if(runtime!=='docker' && (!localSandbox || runtime!==localSandbox.id))return 'Select an available offline Witness runtime.'
  if(!safeName(test.path) || !validLine(test.line) || !cleanName(test.name) ||
      (test.ancestors===undefined && test.suite && typeof test.suite!=='string'))
    return 'The test has no exact source declaration.'
  const ancestors=ancestorsOf(test)
  if(!Array.isArray(ancestors) || ancestors.length>30 || !ancestors.every(cleanName))
    return 'The test has no exact suite declaration.'
  const selector=exactSelector(test,ancestors)
  if(selector.length>4096 || (test.selector!==undefined && test.selector!==selector))
    return 'The test has no exact runner selector.'
  const extension=pythonFrameworks.has(test.framework)?pythonSource:test.framework==='vitest'?vitestSource:jsSource
  if(!extension.test(test.path))return 'The test file extension is unsupported by this runner.'
  if(test.framework==='unittest' && !selector.split('.').every(part=>/^[A-Za-z_]\w*$/.test(part)))
    return 'Unittest requires a literal importable module, class and method.'
  return ''
}

function cleanOutput(output,marker) {
  return output.split(/\r?\n/).filter(line=>!line.startsWith(marker)).join('\n')
    .replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g,'').trim()
}

function report(command,status,detail,output='',overLimit=false,fields={}) {
  return {status,detail,command,output:output.slice(0,displayLimit),truncated:overLimit || output.length>displayLimit,
    assertionHit:false,...fields}
}

function readReport(command,raw,marker,vitestPatterns) {
  const lines=raw.split(/\r?\n/)
  const protocol=lines.filter(line=>line.startsWith(marker))
  const output=cleanOutput(raw,marker)
  try {
    if(protocol.length!==1 || lines.at(-1)!=='' || lines.at(-2)!==protocol[0])
      throw Error('Missing or contradictory terminal event.')
    const result=JSON.parse(protocol[0].slice(marker.length))
    const terminal=['passed','failed','inconclusive','error'].includes(result?.status)
    const executed=result?.status==='passed' || result?.status==='failed'
    if(!terminal || !cleanName(result.detail) || (executed ? result.executed!==1 : result.executed!==undefined) ||
        (result.pattern!==undefined && !vitestPatterns?.includes(result.pattern)) ||
        (executed && vitestPatterns && !result.pattern) ||
        (result.assertionHit!==undefined && (result.status!=='failed' || typeof result.assertionHit!=='boolean')) ||
        [result.expected,result.actual].some(value=>value!==undefined &&
          (!result.assertionHit || typeof value!=='string' || value.length>1000)))
      throw Error('Invalid result fields.')
    const selectedCommand=result.pattern?[...command,'--test-name-pattern',result.pattern]:command
    return report(selectedCommand,result.status,result.detail,output,false,{
      assertionHit:result.assertionHit===true,
      ...(typeof result.expected==='string'?{expected:result.expected}:{}),
      ...(typeof result.actual==='string'?{actual:result.actual}:{})
    })
  }catch{
    return report(command,'error','The isolated runner did not produce a complete, consistent result.',output)
  }
}

export async function runSelected({dir,files,policy,test,assertion,signal,seconds=45,runtime,containerName,changedPath}) {
  signal?.throwIfAborted()
  const reason=runnerReason(test,runtime)
  if(reason)return report([],'inconclusive',reason)
  if(!files.includes(test.path) || !permitted(policy,test.path))
    return report([],'error','The selected test is outside the staged files.')
  const assertionLines=assertion?[assertion.line,...(assertion.matcherLine?[assertion.matcherLine]:[])]:[]
  if(assertionLines.some(line=>!validLine(line) || line<test.line ||
      (validLine(test.endLine) && line>test.endLine)))
    return report([],'inconclusive','The selected assertion is outside the test declaration.')
  if(!Number.isFinite(seconds) || seconds<=0)throw Error('Witness needs a positive runtime budget.')
  const python=pythonFrameworks.has(test.framework)
  const extension=python?pythonSource:test.framework==='vitest'?vitestSource:jsSource
  if(changedPath && (!files.includes(changedPath) || !permitted(policy,changedPath) || !extension.test(changedPath)))
    return report([],'inconclusive','This runner cannot verify the syntax of the staged change.')
  const marker='HATT_WITNESS_1_'+randomUUID()+' '
  const ancestors=ancestorsOf(test)
  const selector=exactSelector(test,ancestors)
  const pattern=exactPattern(selector)
  const binary=python?(runtime==='docker' || linux?'python3':'python'):(runtime==='docker'?'node':process.execPath)
  const config={path:test.path,line:test.line,name:test.name,framework:test.framework,ancestors,selector,pattern,
    assertionLine:assertion?.line,assertionLines,changedPath,seconds,marker}
  const vitestPatterns=test.framework==='vitest'?[pattern,exactPattern([...ancestors,test.name].join(' '))]:undefined
  const pythonFlags=['-I','-B','-X','utf8']
  const pythonSelection=test.framework==='pytest'?
    ['-o','addopts=','--rootdir','.','--color=no','-p','no:cacheprovider','-q','--','./'+selector]:[selector]
  const command=python?[binary,...pythonFlags,'-m',test.framework,...pythonSelection]:
    test.framework==='node'?['node','--test','--test-name-pattern',pattern,'--','./'+test.path]:
      ['vitest','run','./'+test.path+':'+test.line]
  const args=python?[...pythonFlags,'-',JSON.stringify(config)]:['-']
  const input=python?pythonHarness:javascriptInput(config,test.framework==='node'?nodeSelected:vitestSelected)
  const options={signal,seconds,input,max:transportLimit,captureFailure:true,containerName}
  try {
    const raw=runtime==='docker'?await container(dir,policy,files,[binary,...args],options):
      await isolated(dir,binary,args,options,{write:true})
    signal?.throwIfAborted()
    return readReport(command,raw,marker,vitestPatterns)
  }catch(error) {
    signal?.throwIfAborted()
    const overLimit=error.message.startsWith('Output too large.')
    const timedOut=error.message.startsWith('Timed out after ')
    const pythonUnavailable=python && /cannot find python|python3?: not found|failed to get target path/i.test(error.message)
    const output=cleanOutput(error.stdout||error.message,marker)
    return report(command,'error',overLimit?'The isolated runner exceeded its output limit.':
      timedOut?'The isolated runner exceeded its time budget.':
      pythonUnavailable?'Python is unavailable in this runtime. Choose a Docker image with Python and the test dependencies installed.':
        'The isolated runner could not complete.',output,overLimit)
  }
}
