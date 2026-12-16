import test from 'node:test'
import assert from 'node:assert/strict'
import {createServer} from 'node:http'
import {copyFileSync,existsSync,mkdtempSync,realpathSync,rmSync,symlinkSync,writeFileSync} from 'node:fs'
import {once} from 'node:events'
import {tmpdir} from 'node:os'
import path from 'node:path'
import {isolated,launcherFailure} from '../isolation.js'
import {linux,run} from '../process.js'
import {requiresMxc} from './mxc.js'

const linuxOnly={skip:!linux?'Linux sandbox only':requiresMxc.skip}

function folder(t) {
  const dir=realpathSync.native(mkdtempSync(path.join(tmpdir(),'hatt-isolation-')))
  t.after(()=>rmSync(dir,{recursive:true,force:true,maxRetries:3}))
  return dir
}

test('nested test runs keep their output, exit code and separate error stream',linuxOnly,async t=>{
  const dir=folder(t)
  writeFileSync(path.join(dir,'sample.test.mjs'),`import test from 'node:test'
import assert from 'node:assert/strict'
test('adds numbers',()=>assert.equal(1+1,3))`)
  const capture={}
  const failure=await isolated(dir,process.execPath,['--test','--test-reporter=tap'],{seconds:30,capture,captureFailure:true}).catch(error=>error)
  assert.equal(failure.exitCode,1)
  assert.match(failure.message,/not ok 1 - adds numbers[\s\S]*2 !== 3/)
  assert.equal(capture.stderr,'')
  assert.equal(launcherFailure(failure.message),false)
})

test('a timed out command leaves no process behind',linuxOnly,async t=>{
  const dir=folder(t)
  const seconds='31'+process.pid
  await assert.rejects(isolated(dir,'sleep',[seconds],{seconds:1}),/Timed out/)
  for(let n=0;n<40;n++) {
    if(await run(dir,'pgrep',['-f','^\\S*sleep '+seconds+'$']).then(()=>false,()=>true))return
    await new Promise(resolve=>setTimeout(resolve,50))
  }
  assert.fail('The sandboxed process survived its time limit.')
})

test('a provider session reaches only the HATT tool endpoint and its listed domains',linuxOnly,async t=>{
  const dir=folder(t)
  const requests=[]
  const server=createServer(async(req,res)=>{
    let body=''
    for await(const chunk of req)body+=chunk
    requests.push([req.method,req.url,req.headers.host,body])
    res.end('tools ready')
  })
  server.listen(0,'127.0.0.1')
  await once(server,'listening')
  t.after(()=>server.close())
  const {port}=server.address()
  const endpoint=`http://127.0.0.1:${port}/capability`
  const source=`const http=require('node:http')
    const send=(options,body='')=>new Promise(resolve=>{
      const req=http.request({agent:false,timeout:4000,...options},res=>{
        let text='';res.on('data',chunk=>text+=chunk).on('end',()=>resolve([res.statusCode,text]))
      })
      req.on('error',error=>resolve([error.code]));req.end(body)
    })
    ;(async()=>{
      const proxy=new URL(process.env.HTTP_PROXY)
      const tool=await send({host:'127.0.0.1',port:${port},path:'/capability',method:'POST'},'{"ping":true}')
      const outside=await send({host:proxy.hostname,port:proxy.port,path:'http://example.com/',headers:{host:'example.com'}})
      const credentials=require('node:fs').existsSync(process.env.CLAUDE_CONFIG_DIR+'/settings.json')
      console.log(JSON.stringify({tool,outside:outside[0],credentials}))
    })()`
  // Never expose a real sign-in to this fixture.
  const previous=process.env.CLAUDE_CONFIG_DIR
  const config=folder(t)
  writeFileSync(path.join(config,'.credentials.json'),JSON.stringify({claudeAiOauth:{accessToken:'access-fixture',expiresAt:Date.now()+3600000}}))
  writeFileSync(path.join(config,'settings.json'),'{}')
  process.env.CLAUDE_CONFIG_DIR=config
  try {
    const output=await isolated(dir,process.execPath,['-e',source],{seconds:20},{kind:'claude',endpoint})
    assert.deepEqual(JSON.parse(output),{tool:[200,'tools ready'],outside:403,credentials:false})
  } finally {
    if(previous===undefined)delete process.env.CLAUDE_CONFIG_DIR
    else process.env.CLAUDE_CONFIG_DIR=previous
  }
  assert.deepEqual(requests,[['POST','/capability','127.0.0.1:'+port,'{"ping":true}']])
  assert.ok(existsSync(path.join(config,'.credentials.json')))
})

test('a linked command keeps the name it was started with and rustup shims are refused',linuxOnly,async t=>{
  const dir=folder(t),tools=folder(t)
  copyFileSync('/bin/bash',path.join(tools,'rustup'))
  for(const [link,target] of [['cargo','rustup'],['renamed','rustup-like']])symlinkSync(path.join(tools,target),path.join(tools,link))
  copyFileSync('/bin/bash',path.join(tools,'rustup-like'))
  // Bash reports the name it was invoked with, so it stands in for a shared binary.
  const name=await isolated(dir,path.join(tools,'renamed'),['-c','echo "${BASH_ARGV0:-$0}"'],{seconds:10})
  assert.equal(name.trim(),path.join(tools,'renamed'))
  await assert.rejects(isolated(dir,path.join(tools,'cargo'),['--version'],{seconds:10}),
    error=>/rustup.*Cargo\.toml in the file scope/.test(error.message) && error.exitCode===undefined)
  assert.equal((await isolated(dir,path.join(tools,'rustup'),['-c','echo direct'],{seconds:10})).trim(),'direct')
})

test('launcher errors are distinct from program output',()=>{
  assert.equal(launcherFailure('AssertionError: 1 !== 2'),false)
  assert.equal(launcherFailure(linux?'bwrap: No permissions to create new namespace':'MXC launcher: failed'),true)
})
