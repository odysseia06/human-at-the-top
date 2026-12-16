import assert from 'node:assert/strict'
import {mkdtempSync,realpathSync,rmSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import path from 'node:path'
import test from 'node:test'
import {requiresMxc} from './mxc.js'
import {baseImage,defaultsFor} from '../policy.js'
import {localSandbox} from '../process.js'
import {dockerStatus} from '../sandbox.js'
import {runnerReason,runSelected} from '../witness-runner.js'

const testPath='selected test.mjs'
const srcPath='implementation.mjs'
const selection={framework:'node',path:testPath,line:5,endLine:7,ancestors:['outer','inner'],
  name:'selected [one]',selector:'outer inner selected [one]'}
const assertion={line:6,text:'assert.equal(value(), 403)'}

test('Witness only offers exact selectors for supported runner inputs',()=>{
  assert.equal(runnerReason(selection,'docker'),'')
  assert.match(runnerReason({...selection,selector:'selected [one]'},'docker'),/selector/)
  assert.match(runnerReason({...selection,path:'../test.mjs'},'docker'),/declaration/)
  assert.match(runnerReason({...selection,name:'bad\0name'},'docker'),/declaration/)
  assert.match(runnerReason({...selection,framework:'other'},'docker'),/unavailable/)
  assert.match(runnerReason(selection,'native-host'),/offline Witness runtime/)
  assert.equal(runnerReason({...selection,reason:'Duplicate names.'},'docker'),'Duplicate names.')
})

const configuredRuntime=process.env.HATT_WITNESS_TEST_RUNTIME || localSandbox?.id
const canRun=configuredRuntime==='docker' || (!!localSandbox && !requiresMxc.skip)

test('Witness Node result comes from one completed test and the selected assertion frame',
  {skip:!canRun,timeout:120000},async t=>{
    const dir=realpathSync.native(mkdtempSync(path.join(tmpdir(),'hatt-witness-runner-')))
    t.after(()=>rmSync(dir,{recursive:true,force:true,maxRetries:3}))
    const put=(name,text)=>writeFileSync(path.join(dir,name),text)
    const policy=defaultsFor('worker')
    if(configuredRuntime==='docker') {
      const image=await dockerStatus(baseImage)
      assert.ok(image.id,image.error)
      policy.imageId=image.id
    }
    const fixture=(line=assertion.text,extra='')=>[
      "import test,{describe} from 'node:test'",
      "import assert from 'node:assert/strict'",
      "import {value} from './implementation.mjs'",
      "describe('outer',()=>describe('inner',()=>{",
      "  test('selected [one]',async()=>{",
      '    '+line,
      '  })',
      extra,
      "  test('selected [one] sibling',()=>{throw Error('Wrong test ran')})",
      '}))'
    ].join('\n')
    const run=opts=>runSelected({dir,files:[testPath,srcPath],policy,test:selection,assertion,
      runtime:configuredRuntime,seconds:15,...opts})

    put(testPath,fixture())
    put(srcPath,'export const value = () => 403')
    const control=await run()
    assert.equal(control.status,'passed',control.output||control.detail)
    assert.equal(control.assertionHit,false)

    put(srcPath,'export const value = () => 200')
    const changed=await run({changedPath:srcPath})
    assert.equal(changed.status,'failed',changed.output||changed.detail)
    assert.equal(changed.assertionHit,true,changed.output)
    assert.equal(changed.expected,'403')
    assert.equal(changed.actual,'200')
    assert.equal((await run({assertion:{line:7,text:'another assertion'}})).assertionHit,false)

    put(testPath,fixture("setImmediate(()=>{throw Error('background failure')}); "+assertion.text))
    const asynchronous=await run()
    assert.equal(asynchronous.status,'inconclusive',asynchronous.output||asynchronous.detail)
    assert.equal(asynchronous.assertionHit,false)
    put(testPath,fixture())

    put(srcPath,"import assert from 'node:assert/strict'; export const value = () => assert.equal(200,403)")
    const unrelated=await run({changedPath:srcPath})
    assert.equal(unrelated.status,'failed',unrelated.output||unrelated.detail)
    assert.equal(unrelated.assertionHit,false)

    put(srcPath,'export const value = () => {')
    const invalid=await run({changedPath:srcPath})
    assert.equal(invalid.status,'inconclusive',invalid.output||invalid.detail)
    assert.match(invalid.detail,/parse the changed file/)

    put(srcPath,'export const value = () => 403')
    put(testPath,fixture(assertion.text,"  test('selected [one]',()=>{})"))
    assert.equal((await run()).status,'inconclusive')

    put(testPath,fixture().replace("test('selected [one]'","test.skip('selected [one]'"))
    assert.equal((await run()).status,'inconclusive')

    put(testPath,fixture("console.log('x'.repeat(20000))"))
    const verbose=await run()
    assert.equal(verbose.status,'passed',verbose.output||verbose.detail)
    assert.equal(verbose.truncated,true)

    put(testPath,fixture("console.log('x'.repeat(120000))"))
    const oversized=await run()
    assert.equal(oversized.status,'error',oversized.detail)
    assert.equal(oversized.truncated,true)

    put(testPath,fixture("await new Promise(resolve=>setTimeout(resolve,10000))"))
    const timeout=await run({seconds:0.5})
    assert.equal(timeout.status,'error',timeout.output||timeout.detail)
    assert.match(timeout.detail,/time budget/)
    await assert.rejects(run({signal:AbortSignal.timeout(350)}),{name:'TimeoutError'})
  })

const vitestImage=process.env.HATT_WITNESS_VITEST_IMAGE
const pythonImage=process.env.HATT_WITNESS_PYTHON_IMAGE

async function dockerFixture(t,image,fixture,test,assertion) {
  const dir=realpathSync.native(mkdtempSync(path.join(tmpdir(),'hatt-witness-runner-')))
  t.after(()=>rmSync(dir,{recursive:true,force:true,maxRetries:3}))
  const put=(name,text)=>writeFileSync(path.join(dir,name),text)
  for(const [name,source] of Object.entries(fixture))put(name,source)
  const status=await dockerStatus(image)
  assert.ok(status.id,status.error)
  const policy={...defaultsFor('worker'),imageId:status.id}
  return {put,run:options=>runSelected({dir,files:Object.keys(fixture),policy,test,assertion,
    runtime:'docker',seconds:25,...options})}
}

test('Witness Vitest uses the selected TypeScript test declaration and assertion',
  {skip:!vitestImage,timeout:120000},async t=>{
    const path='selected test.test.ts'
    const changedPath='implementation.ts'
    const selection={framework:'vitest',path,line:4,endLine:7,ancestors:['invoice'],
      name:'denies / access',selector:'invoice > denies / access'}
    const source=value=>'export const status: number = '+value
    const {run,put}=await dockerFixture(t,vitestImage,{
      [path]:["import {describe,expect,test} from 'vitest'","import {status} from './implementation'",
        "describe('invoice',()=>{","  test('denies / access',()=>{","    expect(status)","      .toBe(403)","  })",
        "  test('denies / access sibling',()=>{throw Error('Wrong test ran')})","})"].join('\n'),
      [changedPath]:source(403)
    },selection,{line:5,matcherLine:6,text:'expect(status)\n      .toBe(403)'})
    const control=await run()
    assert.equal(control.status,'passed',control.output||control.detail)
    put(changedPath,source(200))
    const changed=await run({changedPath})
    assert.equal(changed.status,'failed',changed.output||changed.detail)
    assert.equal(changed.assertionHit,true,changed.output)
    assert.equal(changed.expected,'403')
    assert.equal(changed.actual,'200')
  })

test('Witness pytest and unittest distinguish a selected assertion from unrelated failures',
  {skip:!pythonImage,timeout:120000},async t=>{
    const path='test_invoice.py'
    const changedPath='implementation.py'
    for(const framework of ['pytest','unittest']) {
      const isPytest=framework==='pytest'
      const selection={framework,path,line:4,endLine:5,ancestors:['TestInvoice'],name:'test_denied'}
      const {run,put}=await dockerFixture(t,pythonImage,{
        [path]:['import unittest','from implementation import status',
          isPytest?'class TestInvoice:':'class TestInvoice(unittest.TestCase):',
          '    def test_denied(self):',isPytest?'        assert status() == 403':'        self.assertEqual(status(), 403)',
          '    def test_other(self):','        raise RuntimeError("Wrong test ran")'].join('\n'),
        [changedPath]:'def status(): return 403'
      },selection,{line:5})
      const control=await run()
      assert.equal(control.status,'passed',control.output||control.detail)
      put(changedPath,'def status(): return 200')
      const changed=await run({changedPath})
      assert.equal(changed.status,'failed',changed.output||changed.detail)
      assert.equal(changed.assertionHit,true,changed.output)
      put(changedPath,'def status():\n    raise AssertionError("Implementation failed")')
      const unrelated=await run({changedPath})
      assert.equal(unrelated.status,'failed',unrelated.output||unrelated.detail)
      assert.equal(unrelated.assertionHit,false)
    }
  })
