import assert from 'node:assert/strict'
import {spawnSync} from 'node:child_process'
import {mkdtempDisposableSync, writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import path from 'node:path'
import test from 'node:test'
import {checkSlice} from '../workflow.js'
import {captureShipment} from '../shipment.js'
import {nodeResults} from '../test-results.js'
import {createEvidence} from '../../web/evidence.js'
import {renderTestResults} from '../../web/test-results.js'

function report({pass=0,fail=0,skipped=0,cancelled=0,todo=0}={}) {
  const counts={tests:pass+fail+skipped+cancelled+todo,suites:0,pass,fail,cancelled,skipped,todo,duration_ms:12.34}
  return Object.entries(counts).map(([key,value])=>'ℹ '+key+' '+value).join('\n')+'\n'
}

const read=stdout=>nodeResults({stdout,truncated:false})
const esc=s=>String(s).replaceAll('<','&lt;').replaceAll('>','&gt;')
const show=stdout=>renderTestResults({status:'passed',testResults:read(stdout)},esc)

function actualOutput(t,reporter,source,exitCode=0) {
  const repo=mkdtempDisposableSync(path.join(tmpdir(),'hatt-results-'))
  t.after(()=>repo.remove())
  writeFileSync(path.join(repo.path,'checks.test.mjs'),"import {test,describe} from 'node:test'\n"+source)
  const env={...process.env,NO_COLOR:'1'}
  delete env.NODE_TEST_CONTEXT
  delete env.FORCE_COLOR
  const child=spawnSync(process.execPath,['--test','--test-reporter='+reporter,'checks.test.mjs'],
    {cwd:repo.path,encoding:'utf8',env,timeout:10000})
  assert.equal(child.status,exitCode,child.stderr)
  return child.stdout
}

for(const reporter of ['spec','tap'])test('Node '+reporter+' keeps named outcomes without duplicating failure details',t=>{
  const output=actualOutput(t,reporter,`
    test('first',()=>{})
    test.skip('later')
    test.todo('planned')
    test('broken',()=>{throw Error('example')})
  `,1)
  const {reports}=read(output)
  assert.equal(reports.length,1)
  const [{passed,failed,skipped,todo,cancelled,names}]=reports
  assert.deepEqual([passed,failed,skipped,todo,cancelled],[1,1,1,1,0])
  assert.deepEqual(Object.fromEntries(names.map(n=>[n.name,n.status])),
    {first:'passed',later:'skipped',planned:'todo',broken:'failed'})
  assert.equal(names.length,4)
  if(reporter==='spec') {
    const next='✔ fixed (0.1ms)\n'
    assert.equal(read(output+next).unknown,'incomplete')
    assert.equal(read(output+next+report({pass:1})).reports[1].names[0].name,'fixed')
  }
})

test('spec cannot distinguish a parent test from a suite, TAP uses explicit types and ignores diagnostics',t=>{
  const source=`
    test('parent',async t=>{await t.test('child',()=>{})})
    describe('empty suite',()=>{})
    test('works',()=>console.log('tests started'))
  `
  const spec=actualOutput(t,'spec',source)
  assert.equal(read(spec).reports[0].passed,3)
  assert.deepEqual(read(spec).reports[0].names,[])
  assert.match(show(spec),/TAP/)
  assert.doesNotMatch(show(spec),/empty suite/)
  const tap=actualOutput(t,'tap',source)
  assert.deepEqual(read(tap).reports[0].names.map(n=>n.name).sort(),['child','parent','works'])
})

test('separate summaries, skipped tests and an empty selection stay distinct',()=>{
  const empty=report(),skipped=report({skipped:2})
  const data=read('pretest\n'+empty+'\n'+skipped.replaceAll('\n','\r\n'))
  assert.deepEqual(data.reports.map(r=>r.skipped),[0,2])
  assert.match(show(empty),/No tests ran/)
  assert.match(show(skipped),/All 2 tests were skipped/)
  assert.doesNotMatch(show(report({todo:1,cancelled:1})),/No tests ran/)
  assert.match(show(report({todo:1,cancelled:1})),/1 cancelled/)
  assert.match(show(report({todo:1,cancelled:1})),/1 todo/i)
})

test('a partial, inconsistent or unsupported report cannot establish zero or passing tests',()=>{
  const ok=report({pass:1})
  for(const text of ['lint OK','',ok.slice(0,-18),ok.replace('pass 1','pass 0'),ok.replace('pass 1','pass -1'),
    ok+'ℹ tests 3\n',ok.replace('tests 1','tests 9007199254740993'),ok+'[output truncated]']) {
    assert.match(show(text),/Test counts unknown/)
    assert.doesNotMatch(show(text),/No tests ran|1 passed/)
  }
  assert.equal(nodeResults({stdout:ok,truncated:true}).unknown,'truncated')
  assert.equal(renderTestResults({status:'missing'},esc),'')
  assert.equal(renderTestResults({status:'error',output:ok},esc),'')
  assert.match(renderTestResults({status:'passed',output:ok},esc),/Test counts unknown/)
})

test('a second unfinished TAP run or an impossible zero is not an empty run',()=>{
  for(const text of [report()+'TAP version 13\n', '✔ first (1ms)\n'+report(),
    report({pass:1})+'✖ broken (0.51ms)\n',
    'TAP version 13\n1..1\n'+report().replaceAll('ℹ','#')])
    assert.match(show(text),/Test counts unknown/)
})

test('individual results are bounded, escaped and withheld when the names do not reconcile',()=>{
  const many=Array.from({length:60},(_,i)=>'✔ name '+i+' (1ms)\n').join('')
  const results=read(many+'✖ last (3ms)\n'+report({pass:60,fail:1})).reports[0]
  assert.equal(results.names.length,40)
  assert.ok(results.names.some(n=>n.name==='last'&&n.status==='failed'))
  assert.match(show(many+report({pass:60})),/40 of 60/)
  const named='\x1b[32m✔ <script> (1.2ms)\x1b[0m\n'
  assert.match(show(named+report({pass:1})),/&lt;script&gt;/)
  assert.doesNotMatch(show(named+report({pass:2})),/script/)
  assert.match(show('✔ tests/empty.test.mjs (0.1ms)\n'+report({pass:1})),/file.*individual test/i)
})

async function runCheck(stdout,exitCode=0,truncated=false) {
  const config={minutes:1,worker:{policy:{budget:{minutes:1},access:{test:'allow'}}},check:['node','--test']}
  const desk={log:{get:()=>({id:1}),change(){}},appLog:{failure(){}}}
  const execute=async (dir,policy,command,options)=>{
    Object.assign(options.capture,{stdout,exitCode,truncated,stderr:''})
    if(exitCode)throw Object.assign(Error(stdout.slice(-5000)),{exitCode,stdout})
    return stdout
  }
  return checkSlice('.','head',config,new AbortController().signal,desk,{id:1},1,{execute,probe:async()=>{}})
}

test('capture the completed check before shortening the log and preserve it after merge',async()=>{
  const stdout='✔ name at the start (5ms)\n'+'x'.repeat(6000)+'\n'+report({pass:1})
  const check=await runCheck(stdout)
  assert.equal(check.outputTruncated,true)
  assert.doesNotMatch(check.output,/name at the start/)
  assert.equal(check.testResults.reports[0].names[0].name,'name at the start')
  const slice={shipped:{head:'head',check:'passed'}}
  captureShipment({id:'repo'},{id:1,run:{checks:[check]}},slice)
  assert.deepEqual(slice.shipped.evidence.checks[0].testResults,check.testResults)
  const failed=await runCheck(report({fail:1}),1)
  assert.equal(failed.status,'failed')
  assert.equal(failed.testResults.reports[0].failed,1)
  for(const exitCode of [0,1]) {
    const clipped=await runCheck(stdout,exitCode,true)
    assert.equal(clipped.testResults.unknown,'truncated')
    assert.match(renderTestResults(clipped,esc),/truncated/)
  }
  assert.equal((await runCheck(report())).status,'passed')
  assert.equal((await runCheck('build succeeded')).status,'passed')
})

test('Tests shows the latest check on the patch, independent of tests found in the source',()=>{
  const check=(head,pass)=>({head,status:'passed',testResults:read(report({pass}))})
  const item={id:1,run:{head:'b',checks:[check('a',97),check('b',3),check('b',4)]}}
  const evidence=createEvidence({esc,short:s=>s,nav:()=>''})
  const html=evidence.render(item,{head:'b',files:[]})
  assert.match(html,/4 passed/)
  assert.doesNotMatch(html,/97 passed|3 passed/)
  assert.match(html,/No test additions/)
})

test('Tests discards a late response from another request, run or commit',async()=>{
  const {matchesRun}=await import('../../web/evidence.js')
  const item={id:1,run:{id:'new',head:'commit'}}
  const snapshot={project:'project',item:1,run:'new',head:'commit'}
  assert.equal(matchesRun({id:'project'},item,snapshot),true)
  for(const change of [{project:'elsewhere'},{item:2},{run:'old'},{head:'older'}])
    assert.equal(matchesRun({id:'project'},item,{...snapshot,...change}),false)
})
