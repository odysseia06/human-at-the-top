// These functions are serialized into the isolated process. Their only inputs
// are the staged path, the selected declaration and the framework's events.
export async function javascriptRun(config, execute) {
  const path=require('node:path')
  const {fileURLToPath,pathToFileURL}=require('node:url')
  const {inspect}=require('node:util')
  const file=path.resolve(config.path)
  const write=process.stdout.write.bind(process.stdout)
  const emit=(status,detail,extra={})=>write('\n'+config.marker+
    JSON.stringify({status,detail,pattern:config.vitestPattern,...extra})+'\n')
  const cwd=process.cwd()+path.sep
  const diagnostic=value=>write(String(value??'').replaceAll(pathToFileURL(cwd).href,'').replaceAll(cwd,''))
  const matches=(source,target)=>{
    try {
      const absolute=source.startsWith('file:')?fileURLToPath(source):path.resolve(source)
      return path.relative(target,absolute)===''
    }catch{return false}
  }
  const display=value=>inspect(value,{depth:2,maxArrayLength:15,maxStringLength:400,customInspect:false,getters:false}).slice(0,1000)
  function failure(error, {mapped=false}={}) {
    const assertion=error?.code==='ERR_ASSERTION' || error?.name==='AssertionError' || error?.nameStr==='AssertionError'
    let location
    // The origin is the first external frame. A later frame in the selected
    // test can be a call into implementation code which failed on its own.
    const frames=mapped && Array.isArray(error?.stacks) && error.stacks.length
      ? error.stacks
      : String(error?.stack??'').split('\n').flatMap(line=>{
        const match=/^\s*at (?:.+? \()?((?:file:\/\/|[A-Za-z]:[\\/]|\/).+):(\d+):\d+\)?\s*$/.exec(line)
        return match?[{file:match[1],line:Number(match[2])}]:[]
      })
    for(const frame of frames) {
      if(typeof frame.file!=='string' || !Number.isSafeInteger(frame.line))break
      if(mapped && /[\\/]node_modules[\\/](?:@vitest[\\/]|(?:vitest|chai)[\\/])/.test(frame.file))continue
      location=frame
      break
    }
    if(error)diagnostic((error.stack||error.message||'Test failure')+'\n')
    const assertionHit=assertion && location && config.assertionLines.includes(location.line) && matches(location.file,file)
    if(!assertionHit)return {assertionHit:false}
    const observed=value=>mapped && typeof value==='string'?value.slice(0,1000):display(value)
    return {assertionHit:true,...('expected' in error?{expected:observed(error.expected)}:{}),
      ...('actual' in error?{actual:observed(error.actual)}:{})}
  }
  try {
    await execute({path,file,matches,emit,diagnostic,failure,config})
  }catch(error) {
    diagnostic(String(error?.stack||error)+'\n')
    emit('error',String(error?.message||error).slice(0,400))
  }
}

function checkNodeSyntax({config,path,diagnostic,emit}) {
  if(!config.changedPath)return true
  const {spawnSync}=require('node:child_process')
  const check=spawnSync(process.execPath,['--check',path.resolve(config.changedPath)],
    {encoding:'utf8',windowsHide:true,timeout:config.seconds*1000,maxBuffer:32000})
  if(check.status===0)return true
  diagnostic((check.stderr||check.error?.message||'Node syntax check failed.')+'\n')
  emit('inconclusive','Node could not parse the changed file.')
  return false
}

export async function nodeSelected(ctx) {
  if(!checkNodeSyntax(ctx))return
  const {run}=require('node:test')
  const {file,matches,emit,diagnostic,failure,config}=ctx
  const leaves=[],suites=[],summaries=[],fileResults=[]
  let outsideFailure=false
  const stream=run({files:[file],isolation:'process',testNamePatterns:[new RegExp(config.pattern)]})
  for await(const {type,data} of stream) {
    if(type==='test:stdout' || type==='test:stderr')diagnostic(data.message)
    if(type==='test:diagnostic' && data.file) {
      diagnostic(data.message+'\n')
      // The child can report a second asynchronous error here while its one
      // test event and summary still record only the assertion failure.
      if(/^Error:|asynchronous activity after the test ended/.test(data.message))outsideFailure=true
    }
    if(type==='test:summary' && !data.file)summaries.push(data)
    if(type!=='test:pass' && type!=='test:fail')continue
    const event={data,passed:type==='test:pass'}
    if(data.name===file && data.nesting===0 && data.line===1)fileResults.push(event)
    else if(data.details?.type==='suite')suites.push(event)
    else leaves.push(event)
    if(leaves.length+suites.length+fileResults.length>1000)
      throw Error('Node reported too many test results.')
  }
  if(summaries.length!==1)return emit('error','Node did not produce one complete test summary.')
  if(outsideFailure)return emit('inconclusive','Node reported an additional error outside the selected test result.')
  const summary=summaries[0]
  if(leaves.length!==1 || summary.counts?.tests!==1)
    return emit('inconclusive','The Node selector did not complete exactly one test.')
  const [{data,passed}]=leaves
  if(data.name!==config.name || data.line!==config.line || !matches(data.file,file) ||
      data.nesting!==config.ancestors.length ||
      suites.length!==config.ancestors.length ||
      suites.some(({data:suite})=>suite.name!==config.ancestors[suite.nesting] || !matches(suite.file,file)) ||
      new Set(suites.map(({data:suite})=>suite.nesting)).size!==suites.length)
    return emit('inconclusive','Node ran a different test declaration.')
  if(data.skip!==undefined || data.todo!==undefined || summary.counts.skipped ||
      summary.counts.todo || summary.counts.cancelled)
    return emit('inconclusive','The selected Node test was skipped, deferred or cancelled.')
  if(summary.success!==passed || summary.counts.passed!==Number(passed) || summary.counts.failed!==Number(!passed))
    return emit('error','The Node test result disagreed with its summary.')
  if(suites.some(event=>event.passed!==passed || !event.passed &&
      event.data.details.error?.failureType!=='subtestsFailed') ||
      fileResults.some(event=>!event.passed && (passed ||
        event.data.details?.error?.failureType!=='subtestsFailed' ||
        event.data.details.error.exitCode!==1 || event.data.details.error.signal)))
    return emit('inconclusive','Node also reported a suite, hook or file failure.')
  if(passed)return emit('passed','The selected Node test passed.',{executed:1})
  const error=data.details?.error
  const attributed=error?.failureType==='testCodeFailure'?failure(error.cause):{assertionHit:false}
  return emit('failed','The selected Node test failed.',{executed:1,...attributed})
}

export async function vitestSelected(ctx) {
  const {path,file,matches,emit,diagnostic,failure,config}=ctx
  const {createRequire}=require('node:module')
  const {pathToFileURL}=require('node:url')
  const fromTest=createRequire(file)
  let version,createVitest
  try {
    version=fromTest('vitest/package.json').version
    const api=await import(pathToFileURL(fromTest.resolve('vitest/node')).href)
    createVitest=api.createVitest
  }catch{
    return emit('error','Vitest is unavailable. Use an offline runtime with Vitest and the project dependencies already installed.')
  }
  const major=Number(version?.split('.')[0])
  if(![3,4,5].includes(major))return emit('error','Witness requires Vitest 3, 4 or 5.')
  if(config.changedPath) {
    const changed=path.resolve(config.changedPath)
    const loader=path.extname(changed).slice(1).replace(/^[cm](?=[jt]s$)/,'')
    const fromVitest=createRequire(fromTest.resolve('vitest/node'))
    try {
      const vite=await import(pathToFileURL(fromVitest.resolve('vite')).href)
      const source=require('node:fs').readFileSync(changed,'utf8')
      if(typeof vite.transformWithOxc==='function')await vite.transformWithOxc(source,changed,{lang:loader})
      else await (vite.transformWithEsbuild||vite.default?.transformWithEsbuild)(source,changed,{loader})
    }catch(error) {
      diagnostic(String(error?.message||error)+'\n')
      return emit('inconclusive','Vitest could not parse the changed file.')
    }
  }
  const escape=text=>text.replace(/[.*+?^${}()|[\]\\]/g,'\\$&')
  const namePattern=new RegExp('^(?:'+escape([...config.ancestors,config.name].join(major>=5?' > ':' '))+')(?![\\s\\S])')
  config.vitestPattern=namePattern.source
  const ends=[]
  const reporter={
    onTestRunEnd(modules,errors,reason){ends.push({modules,errors,reason})},
    onUserConsoleLog(log){diagnostic(log.content)}
  }
  const vitest=await createVitest('test',{watch:false,run:true,root:process.cwd(),includeTaskLocation:true,
    testNamePattern:namePattern,reporters:[reporter],retry:0,maxWorkers:1,passWithNoTests:false,
    coverage:{enabled:false},browser:{enabled:false},ui:false,open:false,api:false,update:false})
  try {
    const specs=(await vitest.globTestSpecifications([config.path])).filter(spec=>matches(spec.moduleId,file))
    if(specs.length!==1)return emit('inconclusive','Vitest did not resolve the file to one test project.')
    const spec=specs[0].project.createSpecification(specs[0].moduleId,[config.line])
    await vitest.runTestSpecifications([spec])
  }finally{await vitest.close()}
  if(ends.length!==1)return emit('error','Vitest did not produce one complete test report.')
  const [{modules,errors,reason}]=ends
  if(!Array.isArray(modules) || !Array.isArray(errors))return emit('error','Vitest returned an invalid test report.')
  const expectedExit=reason==='passed'?0:1
  if(!['passed','failed','interrupted'].includes(reason) || (process.exitCode??0)!==expectedExit)
    return emit('error','The Vitest report disagreed with its process status.')
  // Expected test failures are represented in the report. The transport itself
  // still has to exit successfully after writing the complete result.
  process.exitCode=0
  if(errors.length || modules.length!==1 || !matches(modules[0].moduleId,file) || reason==='interrupted')
    return emit('inconclusive','Vitest reported an unhandled error, interruption or unexpected test file.')
  const module=modules[0]
  const active=[...module.children.allTests()].filter(test=>test.result().state!=='skipped')
  if(active.length!==1)return emit('inconclusive','The Vitest selector did not complete exactly one test.')
  const [test]=active
  if(test.name!==config.name || test.fullName!==config.selector || test.location?.line!==config.line)
    return emit('inconclusive','Vitest ran a different test declaration.')
  const result=test.result()
  const elapsed=test.diagnostic()
  if(!elapsed || elapsed.retryCount || elapsed.repeatCount || test.options.retry || test.options.repeats ||
      test.options.fails || test.options.each || (test.attempts && test.attempts().length!==1))
    return emit('inconclusive','The Vitest test did not run once as a regular test.')
  for(let scope=test.parent;scope;scope=scope.parent)
    if(scope.errors?.().length)return emit('inconclusive','Vitest also reported a suite or setup failure.')
  if(result.state==='passed' && reason==='passed' && !result.errors?.length)
    return emit('passed','The selected Vitest test passed.',{executed:1})
  if(result.state==='failed' && reason==='failed' && result.errors?.length===1)
    return emit('failed','The selected Vitest test failed.',{executed:1,...failure(result.errors[0],{mapped:true})})
  emit('inconclusive','The Vitest result was incomplete or included multiple failures.')
}

export function javascriptInput(config,run) {
  return checkNodeSyntax.toString()+'\n('+javascriptRun.toString()+')('+JSON.stringify(config)+','+run.toString()+')\n'
}
