import assert from 'node:assert/strict'
import {createHash} from 'node:crypto'
import {linkSync,mkdirSync,mkdtempSync,readFileSync,readdirSync,realpathSync,rmSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {dirname,join} from 'node:path'
import test from 'node:test'
import {seedRustCache} from '../witness-rust-cache.js'
import {defaultsFor} from '../policy.js'

const publicIndex='registry+https://github.com/rust-lang/crates.io-index'
const registry='index.crates.io-1949cf8c6b5b557f'
const archive=name=>'registry/cache/'+registry+'/'+name+'-1.0.0.crate'
const index='registry/index/'+registry+'/'
const sha=createHash('sha256').update('public').digest('hex')
const entry=(name,source=publicIndex)=>[
  '[[package]]','name = "'+name+'"','version = "1.0.0"','source = "'+source+'"','checksum = "'+sha+'"','',
].join('\r\n')

test('offline Cargo copies only locked public archives with verified checksums and no credential files',async t=>{
  const dir=realpathSync.native(mkdtempSync(join(tmpdir(),'hatt-rust-cache-')))
  t.after(()=>rmSync(dir,{recursive:true,force:true,maxRetries:3}))
  const host=join(dir,'account'),cargoHome=join(dir,'scratch')
  const put=(path,value)=>{
    mkdirSync(dirname(path),{recursive:true})
    writeFileSync(path,value)
  }
  const lock='nested/Cargo.lock'
  const options={dir,files:['Cargo.lock',lock,'nested/Cargo.toml','nested/sub/Cargo.toml','nested/sub/Cargo.lock'],workspaceManifest:'nested/Cargo.toml',
    policy:defaultsFor('worker'),cargoHome}
  put(join(dir,'Cargo.lock'),entry('other'))
  put(join(dir,'nested/sub/Cargo.lock'),entry('other'))
  put(join(dir,lock),entry('item')+entry('other','registry+https://example.invalid')+entry('broken')+entry('linked')+entry('../path'))
  put(join(host,'credentials.toml'),'secret')
  put(join(host,index,'config.json'),'secret')
  put(join(host,index,'.cache/it/em/item'),'public index')
  put(join(host,archive('item')),'public')
  put(join(host,archive('other')),'public')
  put(join(host,archive('broken')),'corrupt')
  put(join(host,'another-file'),'public')
  linkSync(join(host,'another-file'),join(host,archive('linked')))
  await seedRustCache(options,host)
  assert.deepEqual(readdirSync(cargoHome,{recursive:true,withFileTypes:true}).filter(d=>d.isFile()).map(d=>d.name).sort(),
    ['config.json','item','item-1.0.0.crate'])
  assert.equal(readFileSync(join(cargoHome,archive('item')),'utf8'),'public')
  assert.equal(readFileSync(join(cargoHome,index,'.cache/it/em/item'),'utf8'),'public index')
  assert.doesNotMatch(readFileSync(join(cargoHome,index,'config.json'),'utf8'),/secret/)
  await assert.rejects(seedRustCache({...options,policy:{paths:['nested/sub'],exclude:[]}},host),/outside/)
})

test('a command profile seeds every captured workspace lockfile once',async t=>{
  const dir=realpathSync.native(mkdtempSync(join(tmpdir(),'hatt-rust-cache-')))
  t.after(()=>rmSync(dir,{recursive:true,force:true,maxRetries:3}))
  const host=join(dir,'account'),cargoHome=join(dir,'scratch')
  const put=(path,value)=>{
    mkdirSync(dirname(path),{recursive:true})
    writeFileSync(path,value)
  }
  put(join(dir,'Cargo.lock'),entry('item')+entry('other'))
  put(join(dir,'tools/Cargo.lock'),entry('other')+entry('extra'))
  // A lockfile without its manifest in scope is not a captured workspace.
  put(join(dir,'loose/Cargo.lock'),entry('loose'))
  for(const name of ['item','other','extra','loose'])put(join(host,archive(name)),'public')
  const files=['Cargo.toml','Cargo.lock','tools/Cargo.toml','tools/Cargo.lock','loose/Cargo.lock']
  await seedRustCache({dir,files,manifests:['Cargo.toml','tools/Cargo.toml','loose/Cargo.toml'],policy:defaultsFor('worker'),cargoHome},host)
  assert.deepEqual(readdirSync(join(cargoHome,'registry/cache',registry)).sort(),
    ['extra-1.0.0.crate','item-1.0.0.crate','other-1.0.0.crate'])
})
