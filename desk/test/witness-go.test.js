import assert from 'node:assert/strict'
import test from 'node:test'
import {randomUUID} from 'node:crypto'
import {mkdir,mkdtemp,realpath,rm,writeFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import path from 'node:path'
import {sandboxArgs} from '../isolation.js'
import {dockerArgs,dockerStatus,witnessGoBuild} from '../sandbox.js'
import {discoverTests} from '../witness-discovery.js'
import {goReason,goReport,runGo} from '../witness-go.js'

const selected={framework:'go',name:'TestAdd',selector:'TestAdd',suite:'',ancestors:[],path:'math/add_test.go',line:4,endLine:12}
const selectedAssertion={line:7,text:'t.Fatalf("unexpected total %d", got)'}
const packageName='witness.example/project/math'
const command=['go','-C','./math','test','-json','-count=1','-run','^TestAdd$','-mod=readonly','-p=2','.']
const event=(Action,Test,Output)=>({Action,Package:packageName,...(Test?{Test}:{}),...(Output?{Output}:{})})
const decode=(events,failed=false,assertion=selectedAssertion,source='')=>goReport(command,events.map(event=>JSON.stringify(event)).join('\n')+'\n',
  failed,packageName,selected,assertion,source)
const pass=[event('start'),event('run','TestAdd'),event('output','TestAdd','=== RUN   TestAdd\n'),
  event('output','TestAdd','--- PASS: TestAdd (0.00s)\n'),event('pass','TestAdd'),event('output',null,'PASS\n'),event('pass')]
const fail=[...pass.slice(0,3),event('output','TestAdd','    add_test.go:7: unexpected total 4\n'),
  event('output','TestAdd','--- FAIL: TestAdd (0.00s)\n'),event('fail','TestAdd'),event('output',null,'FAIL\n'),event('fail')]

test('Go run evidence requires one package and one complete selected test', () => {
  assert.deepEqual(decode(pass),{status:'passed',detail:'The selected Go test passed.',command,
    output:'=== RUN   TestAdd\n--- PASS: TestAdd (0.00s)\nPASS',truncated:false,assertionHit:false})
  const failed=decode(fail,true)
  assert.equal(failed.status,'failed')
  assert.equal(failed.assertionHit,true)
  assert.match(failed.output,/unexpected total 4/)
  assert.equal(decode(fail,true,{...selectedAssertion,line:8}).assertionHit,false)
  assert.equal(decode(fail,true,{...selectedAssertion,text:'assert.Equal(t,5,got)'}).assertionHit,false)
  assert.equal(decode(fail,false).status,'inconclusive')
  assert.equal(decode(pass,true).status,'inconclusive')
})

test('Go rejects skips, unrelated results, malformed reports and build errors', () => {
  assert.match(decode([event('start'),event('run','TestAdd'),event('skip','TestAdd'),event('pass')]).detail,/skipped/)
  assert.match(decode([event('start'),event('run','TestAdd'),event('run','TestAdd/sub'),event('pass','TestAdd/sub'),
    event('pass','TestAdd'),event('pass')]).detail,/additional test or subtest/)
  assert.match(decode([event('start'),event('output',null,'testing: warning: no tests to run'),event('pass')]).detail,/exactly one test/)
  assert.match(decode([event('start'),event('run','TestAdd'),event('fail','TestAdd'),event('fail'),event('start')],true).detail,/one package result/)
  assert.match(decode([{Action:'build-output',ImportPath:packageName,Output:'undefined: add\n'},
    {Action:'build-fail',ImportPath:packageName}],true).detail,/build error/)
  assert.match(goReport(command,'not json',true,packageName,selected,selectedAssertion).detail,/complete test report/)
  assert.equal(decode([{...pass[0],Package:'unrelated'},...pass.slice(1)]).status,'error')
})

test('Go requires one source location from a directly reported assertion failure', () => {
  const helper=[...fail.slice(0,3),event('output','TestAdd','    helper.go:7: bad exit\n'),...fail.slice(4)]
  assert.equal(decode(helper,true).assertionHit,false)
  const unrelated=[...fail.slice(0,4),event('output','TestAdd','    add_test.go:8: second failure\n'),...fail.slice(4)]
  assert.equal(decode(unrelated,true).assertionHit,false)
  const panic=[...fail.slice(0,4),event('output','TestAdd','panic: runtime error\n'),...fail.slice(4)]
  assert.equal(decode(panic,true).assertionHit,false)
  const noisy=[...pass.slice(0,3),event('output','TestAdd','X'.repeat(20_000)),...pass.slice(3)]
  assert.equal(decode(noisy).output.length,16_000)
  assert.equal(decode(noisy).truncated,true)
})

test('Go filters only confirmed standalone log calls at locations in the unchanged test', () => {
  const source=['package math','import "testing"','','func TestAdd(t *testing.T) {',
    ' t.Log("starting")',' t.Logf("value %d", 4) // diagnostic',' t.Fatalf("unexpected total %d", 4)','}'].join('\n')
  const logs=[event('output','TestAdd','    add_test.go:5: starting\n'),event('output','TestAdd','    add_test.go:6: value 4\n')]
  const logged=[...fail.slice(0,3),...logs,...fail.slice(3)]
  assert.equal(decode(logged,true,selectedAssertion,source).assertionHit,true)
  assert.equal(decode(logged,true).assertionHit,false)
  assert.equal(decode(logged,true,selectedAssertion,source.replace('t.Log("starting")','other.Log("starting")')).assertionHit,false)
  assert.equal(decode(logged,true,selectedAssertion,source.replace('t.Log("starting")','t.Log("starting"); other.Fail()')).assertionHit,false)
  assert.equal(decode(logged,true,selectedAssertion,source.replace('t.Log("starting")','t := other; t.Log("starting")')).assertionHit,false)
  assert.equal(decode(logged,true,selectedAssertion,source.replace(' t.Log("starting")\n t.Logf("value %d", 4) // diagnostic',
    ' value := `\n t.Logf("value %d", 4)`')).assertionHit,false)
  assert.match(decode(logged,true,selectedAssertion,source).output,/starting\n\s+add_test\.go:6: value 4/)
})

test('Go refuses selector changes, out-of-scope files and missing module metadata', async () => {
  assert.equal(goReason(selected,'docker'),'')
  assert.match(goReason({...selected,selector:'TestAdd|Other'},'docker'),/literal name/)
  assert.match(goReason({...selected,path:'../math_test.go'},'docker'),/exact Go source/)
  assert.match(goReason({...selected,ancestors:['outer']},'docker'),/top-level test/)
  assert.match(goReason({...selected,reason:'duplicate'},'docker'),/duplicate/)
  assert.match(goReason(selected,'native'),/offline Witness runtime/)
  const options={dir:'unused',files:[selected.path],policy:{paths:[],exclude:[]},test:selected,runtime:'docker'}
  assert.match((await runGo({...options,files:[]})).detail,/outside the staged files/)
  assert.match((await runGo({...options,assertion:{line:13}})).detail,/outside the Go test declaration/)
  assert.match((await runGo({...options,changedPath:'unavailable.go'})).detail,/staged implementation file/)
  assert.match((await runGo(options)).detail,/captured go.mod/)
})

test('only the Go MXC command grants the installed toolchain read access', () => {
  const paths={binary:'C:/Program Files/Go/bin/go.exe',goRoot:'C:/Program Files/Go',scratch:'C:/Temp/scratch',write:true}
  const go=sandboxArgs({...paths,kind:'go'})
  const regular=sandboxArgs({...paths,kind:'command'})
  assert.ok(go.some(arg=>arg.includes('"C:/Program Files/Go"="read"')))
  assert.ok(go.includes('permissions.hatt.network.enabled=false'))
  assert.ok(!regular.some(arg=>arg.includes('"C:/Program Files/Go"="read"')))
})

test('only the Go Docker adapter receives a private executable build mount', () => {
  const policy={cpus:2,memory:1024,imageId:'sha256:'+('a'.repeat(64))}
  const name='hatt-witness-'+randomUUID()
  const regular=dockerArgs(policy,name,'/fixture',['node','--version'])
  const go=dockerArgs(policy,name,'/fixture',['go','test'],{[witnessGoBuild]:true})
  assert.ok(!regular.some(arg=>arg.startsWith('/witness-go:')))
  assert.deepEqual(go.filter(arg=>arg.startsWith('/witness-go:')),
    ['/witness-go:rw,nosuid,nodev,exec,size=341m,mode=0700,uid=1000,gid=1000'])
  for(const args of [regular,go]) {
    assert.ok(args.includes('--network=none'))
    assert.ok(args.includes('--read-only'))
    assert.ok(args.includes('--memory=1024m'))
    assert.ok(args.includes('/work:rw,nosuid,nodev,size=512m,mode=1777'))
  }
})

test('live Docker Go selects one test, verifies compiled changes and locates its failure past a log', {
  skip:!process.env.HATT_WITNESS_GO_IMAGE,timeout:240_000,
},async t=>{
  const dir=await realpath(await mkdtemp(path.join(tmpdir(),'hatt-witness-go-')))
  t.after(()=>rm(dir,{recursive:true,force:true,maxRetries:4}))
  const write=(file,text)=>writeFile(path.join(dir,file),text)
  const sources=new Map([
    ['go.mod','module witness.example/project\n\ngo 1.22\n'],
    ['logic/add.go','package logic\nfunc Add(a int,b int) int { return a+b }\n'],
    ['math/add.go','package math\nimport "witness.example/project/logic"\nfunc add(a int,b int) int { return logic.Add(a,b) }\n'],
    ['math/source_windows.go','package math\nconst Platform = "windows"\n'],
    ['math/tagged.go','//go:build witness_disabled\n\npackage math\nconst Tagged = 1\n'],
    ['math/cgo.go','package math\nimport "C"\n'],
    ['math/testdata/input.go','package math\nconst Input = 1\n'],
    ['unused/go.mod','module witness.example/unused\n\ngo 1.22\n'],
    ['unused/unused.go','package unused\nconst Unused = 1\n'],
    ['math/add_test.go',[
      'package math',
      'import "testing"',
      'func TestAdd(t *testing.T) {',
      ' got:=add(2,3)',
      ' t.Logf("got %d",got)',
      ' if got!=5 {',
      '  t.Fatalf("unexpected total %d",got)',
      ' }',
      '}',
      'func TestOther(t *testing.T) { t.Fatal("outside selected test") }',
    ].join('\n')],
    ['math/os_windows_test.go','package math\nimport "testing"\nfunc TestWindows(t *testing.T) {}\n'],
  ])
  await Promise.all(['math/testdata','logic','unused'].map(file=>mkdir(path.join(dir,file),{recursive:true})))
  await Promise.all([...sources].map(([file,text])=>write(file,text)))
  const {tests}=discoverTests(sources)
  const add=tests.find(test=>test.name==='TestAdd')
  const windows=tests.find(test=>test.name==='TestWindows')
  const image=await dockerStatus(process.env.HATT_WITNESS_GO_IMAGE)
  assert.ok(image.id,image.error)
  const run=options=>runGo({dir,files:[...sources.keys()],policy:{paths:[],exclude:[],imageId:image.id,memory:1024,cpus:2},
    test:add,assertion:add.assertions[0],runtime:'docker',seconds:75,containerName:'hatt-witness-'+randomUUID(),...options})
  const started=await run()
  assert.equal(started.status,'passed',started.output||started.detail)
  assert.doesNotMatch(started.output,/TestOther/)
  await write('logic/add.go','package logic\nfunc Add(a int,b int) int { return a+b-1 }\n')
  const changed=await run({changedPath:'logic/add.go'})
  assert.equal(changed.status,'failed',changed.output||changed.detail)
  assert.equal(changed.assertionHit,true,changed.output||changed.detail)
  assert.match(changed.output,/got 4/)
  for(const changedPath of ['math/source_windows.go','math/tagged.go','math/cgo.go','math/testdata/input.go','unused/unused.go']) {
    const unused=await run({changedPath})
    assert.equal(unused.status,'inconclusive',unused.output||unused.detail)
    assert.match(unused.detail,/did not include the changed file/)
  }
  const excluded=await run({test:windows,assertion:undefined})
  assert.equal(excluded.status,'inconclusive',excluded.output||excluded.detail)
  assert.match(excluded.detail,/did not include the captured test file/)
})
