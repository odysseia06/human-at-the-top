import assert from 'node:assert/strict'
import {mkdtempSync,rmSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import path from 'node:path'
import test from 'node:test'
import {runDataScript} from '../data-script.js'
import {baseImage} from '../policy.js'
import {dockerStatus} from '../sandbox.js'
import {requiresMxc} from './mxc.js'

const profile=(environment='clone')=>({environment,context:{resultMode:'focused'},access:{analyze:'ask'},cpus:1,memory:256})

test('data script requires the focused mode and analyze access',async()=>{
  for(const [resultMode,analyze] of [['indexed','allow'],['focused','deny'],['focused',undefined]]) {
    const policy={context:{resultMode},access:{analyze}}
    await assert.rejects(runDataScript({policy},"console.log('ran')",''),/disabled/)
  }
})

test('data script validates code and UTF-8 byte limits before launching',async()=>{
  const ctx={policy:profile()}
  for(const code of [undefined,'',' \n','\0','x'.repeat(6001),'😀'.repeat(3001)])
    await assert.rejects(runDataScript(ctx,code,''),/JavaScript/)
  for(const text of [undefined,{},'é'.repeat(524289),'x'.repeat(1024*1024+1)])
    await assert.rejects(runDataScript(ctx,'console.log(text)',text),/1 MiB/)
})

test('cancelled data scripts and unverified Docker images fail before launch',async()=>{
  const signal=AbortSignal.abort(new Error('Already cancelled'))
  await assert.rejects(runDataScript({policy:profile(),signal},'console.log(text)',''),/Already cancelled/)
  await assert.rejects(runDataScript({policy:profile('docker')},'console.log(text)',''),/Verify the Docker image/)
})

for(const environment of ['clone','docker']) {
  const docker=environment==='docker'
  test('data script in '+(docker?'offline Docker':'offline MXC'),
    docker?{skip:!process.env.HATT_DOCKER_TEST}:requiresMxc,async t=>{
      const dir=mkdtempSync(path.join(tmpdir(),'hatt-data-fixture-'))
      t.after(()=>rmSync(dir,{recursive:true,force:true,maxRetries:4}))
      const secret=path.join(dir,'private.txt')
      writeFileSync(secret,'synthetic private data')
      const policy=profile(environment)
      if(docker) {
        const status=await dockerStatus(baseImage)
        assert.ok(status.id,status.error)
        policy.imageId=status.id
      }
      const ctx={dir,policy}
      await t.test('filters and aggregates only the supplied text',async()=>{
        const input='é,2\r\nz,9\r\né,4\r\n`$(throw Error("data"))`,5'
        const code=`const total=text.split(/\\r?\\n/).map(row=>row.split(','))
          .filter(([name])=>name==='é').reduce((sum,[,n])=>sum+Number(n),0)
          console.log(total,text.includes('throw Error'))`
        const capture={}
        assert.equal((await runDataScript(ctx,code,input,capture)).trim(),'6 true')
        assert.equal(capture.exitCode,0)
        assert.equal(capture.stdout.trim(),'6 true')
        assert.equal(capture.truncated,false)
      })
      await t.test('denies filesystem, worker, addon and child process permissions',async()=>{
        const code=`const fs=require('node:fs')
          function probe(fn) {try {fn();return 'unexpected access'} catch(error) {return error.code}}
          console.log(probe(()=>fs.readFileSync(${JSON.stringify(secret)})))
          console.log(probe(()=>fs.readFileSync('private.txt')))
          console.log(probe(()=>fs.writeFileSync('private.txt','changed')))
          console.log(probe(()=>new (require('node:worker_threads').Worker)('',{eval:true})))
          console.log(probe(()=>require('node:child_process').spawnSync(process.execPath,['-v'])))
          console.log(probe(()=>process.dlopen({},'missing.node')))`
        const output=await runDataScript(ctx,code,'')
        assert.deepEqual(output.trim().split(/\r?\n/),[...Array(5).fill('ERR_ACCESS_DENIED'),'ERR_DLOPEN_DISABLED'])
      })
      await t.test('clips output and captures the bounded stdout',async()=>{
        const capture={}
        const output=await runDataScript(ctx,"console.log('x'.repeat(21000))",'',capture)
        assert.equal(output,'x'.repeat(20000)+'\n[output truncated]')
        assert.deepEqual(capture,{exitCode:0,stdout:'x'.repeat(20000),stderr:'',truncated:true})
      })
      await t.test('surfaces script failures and captures diagnostics',async()=>{
        const capture={}
        await assert.rejects(runDataScript(ctx,"console.log('partial'); throw Error('synthetic failure')",'',capture),/synthetic failure/)
        assert.notEqual(capture.exitCode,0)
        assert.equal(capture.stdout.trim(),'partial')
        assert.match(capture.stderr,/synthetic failure/)
        await assert.rejects(runDataScript(ctx,'const =',''),/SyntaxError/)
      })
      await t.test('cancels an in-flight script',async()=>{
        const controller=new AbortController()
        const timer=setTimeout(()=>controller.abort(),600)
        try {
          await assert.rejects(runDataScript({...ctx,signal:controller.signal},'while(true) {}',''),/Cancelled by operator/)
        } finally {clearTimeout(timer)}
      })
    })
}
