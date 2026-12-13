import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import * as fs from 'node:fs'
import {mkdir,mkdtemp,realpath,rm,writeFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import path from 'node:path'
import test from 'node:test'
import {sandboxArgs} from '../isolation.js'
import {run} from '../process.js'
import {dockerArgs,dockerStatus,witnessRustBuild} from '../sandbox.js'
import {hasReadableParentCargoConfig,rustCommand} from '../witness-rust-runtime.js'

const dockerImage=process.env.HATT_WITNESS_RUST_IMAGE
const mxcLive=process.env.HATT_WITNESS_RUST_LIVE==='1' && process.platform==='win32'
const policy={paths:[],exclude:[],cpus:2,memory:1024}

async function scratch(t) {
  const home=await realpath(await mkdtemp(path.join(tmpdir(),'hatt-witness-rust-')))
  t.after(()=>rm(home,{recursive:true,force:true,maxRetries:4}))
  const dir=path.join(home,'source')
  await mkdir(dir)
  return {home,dir}
}

test('Cargo alone receives Rust toolchain and executable build mounts with networking disabled',()=>{
  const toolchain='C:/Users/Owner/.rustup/toolchains/stable-x86_64-pc-windows-msvc/bin'
  const options={binary:'C:/Program Files/nodejs/node.exe',scratch:'C:/Temp/phase',rustRoots:[toolchain],write:true}
  const rust=sandboxArgs({...options,kind:'rust'})
  assert.ok(rust.includes('permissions.hatt.network.enabled=false'))
  assert.ok(rust.some(arg=>arg.includes(`"${toolchain}"="read"`)))
  assert.ok(!sandboxArgs(options).some(arg=>arg.includes(toolchain)))
  assert.ok(!rust.some(arg=>arg.includes('C:/Users/Owner/.cargo')))

  const name='hatt-witness-'+randomUUID()
  const docker={...policy,imageId:'sha256:'+'a'.repeat(64)}
  const regular=dockerArgs(docker,name,'/fixture',['node','--version'])
  const cargo=dockerArgs(docker,name,'/fixture',['cargo','test'],{[witnessRustBuild]:true})
  assert.ok(!regular.some(arg=>arg.startsWith('/witness-rust:')))
  assert.deepEqual(cargo.filter(arg=>arg.startsWith('/witness-rust:')),
    ['/witness-rust:rw,nosuid,nodev,exec,size=512m,mode=0700,uid=1000,gid=1000'])
  for(const arg of ['--network=none','--read-only','--pull=never'])assert.ok(cargo.includes(arg))
})

test('Rust rejects host fallbacks and Cargo tool overrides before launching a command',async t=>{
  const {dir}=await scratch(t)
  const args=['metadata','--format-version','1','--no-deps']
  const options={dir,policy,files:[]}
  await assert.rejects(rustCommand({...options,runtime:'host'},args),/offline Witness runtime/)
  await assert.rejects(rustCommand({...options,runtime:'docker',files:['.cargo/credentials.toml']},args),/Exclude Cargo credential/)
  await mkdir(path.join(dir,'.cargo'))
  for(const config of ['[target.x86_64-unknown-linux-gnu]\nrunner="untrusted"\n',
    '[source.crates-io]\nreplace-with="vendor"\n[source.vendor]\ndirectory="../outside"\n']) {
    await writeFile(path.join(dir,'.cargo','config.toml'),config)
    await assert.rejects(rustCommand({...options,runtime:'docker',files:['.cargo/config.toml']},args),/relative vendored crates.io source/)
  }
})

test('Cargo ancestor configuration check detects a readable parent config',async t=>{
  const {home,dir}=await scratch(t)
  await mkdir(path.join(home,'.cargo'))
  await writeFile(path.join(home,'.cargo','config.toml'),'[build]\njobs=3\n')
  assert.equal(hasReadableParentCargoConfig(fs,path,dir),true)
})

test('captured process failure keeps the precise exit code and stdout',async t=>{
  const {dir}=await scratch(t)
  await assert.rejects(run(dir,process.execPath,['-e','console.log("test output");process.exitCode=101'],{captureFailure:true}),
    error=>error.exitCode===101 && error.stdout.trim()==='test output')
})

for(const runtime of ['mxc','docker'])test('live '+runtime+' Cargo builds a vendored dependency with a fresh home',{
  skip:runtime==='mxc'?!mxcLive:!dockerImage,timeout:180_000,
},async t=>{
  const {home,dir}=await scratch(t)
  const credentials=path.join(home,'credentials.toml')
  await writeFile(credentials,'synthetic private cargo token')
  await mkdir(path.join(home,'.cargo'))
  await writeFile(path.join(home,'.cargo','config.toml'),'[build]\nrustc="unavailable-parent-tool"\n')
  const previousCargoHome=process.env.CARGO_HOME
  const previousToken=process.env.CARGO_REGISTRIES_CRATES_IO_TOKEN
  process.env.CARGO_HOME=home
  process.env.CARGO_REGISTRIES_CRATES_IO_TOKEN='synthetic private cargo token'
  t.after(()=>{
    if(previousCargoHome===undefined)delete process.env.CARGO_HOME
    else process.env.CARGO_HOME=previousCargoHome
    if(previousToken===undefined)delete process.env.CARGO_REGISTRIES_CRATES_IO_TOKEN
    else process.env.CARGO_REGISTRIES_CRATES_IO_TOKEN=previousToken
  })
  const sources={
    'Cargo.toml':'[package]\nname="witness-fixture"\nversion="0.1.0"\nedition="2021"\n[dependencies]\nmath-fixture="=0.1.0"\n',
    '.cargo/config.toml':'[source.crates-io]\nreplace-with="vendored-sources"\n[source.vendored-sources]\ndirectory="vendor"\n',
    'vendor/math-fixture/Cargo.toml':'[package]\nname="math-fixture"\nversion="0.1.0"\nedition="2021"\n',
    'vendor/math-fixture/.cargo-checksum.json':'{"files":{},"package":null}',
    'vendor/math-fixture/src/lib.rs':'pub fn add(a: i32, b: i32) -> i32 { a + b }\n',
    'src/lib.rs':`#[test] fn selected() {
      assert_eq!(math_fixture::add(2,3),5);
      assert!(std::fs::read(${JSON.stringify(credentials.replaceAll('\\','/'))}).is_err());
      assert!(std::env::var_os("CARGO_REGISTRIES_CRATES_IO_TOKEN").is_none());
      let cargo_home=std::path::PathBuf::from(std::env::var_os("CARGO_HOME").unwrap());
      assert!(!cargo_home.join("credentials.toml").exists());
      // Simulate more than 640 KiB of unrelated vendor records sorting
      // before this target on either version of Cargo's output layout.
      let deps=std::path::PathBuf::from(std::env::var_os("CARGO_TARGET_DIR").unwrap()).join("debug/deps");
      std::fs::create_dir_all(&deps).unwrap();
      for n in 0..12 {
        std::fs::write(deps.join(format!("aaa_vendor-{n}.d")), "vendor/math-fixture/src/lib.rs:\\n".repeat(2100)).unwrap();
      }
    }
    #[test] fn intentionally_failed() { assert_eq!(math_fixture::add(2,3),4); }
    #[test] fn sibling() { panic!("unselected test ran"); }
    `,
    'rust-toolchain.toml':'[toolchain]\nchannel="witness-nonexistent-toolchain"\n',
  }
  for(const [file,source] of Object.entries(sources)) {
    await mkdir(path.dirname(path.join(dir,file)),{recursive:true})
    await writeFile(path.join(dir,file),source)
  }
  const localPolicy={...policy}
  if(runtime==='docker') {
    const status=await dockerStatus(dockerImage)
    assert.ok(status.id,status.error)
    localPolicy.imageId=status.id
  }
  const options={dir,files:Object.keys(sources),policy:localPolicy,runtime,seconds:65,containerName:'hatt-witness-'+randomUUID()}
  const meta=await rustCommand(options,['metadata','--manifest-path','Cargo.toml','--no-deps','--format-version','1'])
  assert.equal(JSON.parse(meta).packages[0].name,'witness-fixture')
  const cargoArgs=['test','--manifest-path','Cargo.toml','--lib','--message-format=json','--','--exact']
  const passed=await rustCommand(options,[...cargoArgs,'selected'],{includeDepInfo:true,depTargets:['witness-fixture']})
  assert.match(passed.stdout,/test selected \.\.\. ok/)
  assert.equal(passed.depInfo.length,1)
  assert.ok(passed.depInfo.some(record=>record.path.endsWith('.d') && /src[\\/]lib\.rs/.test(record.content)))
  assert.ok(!passed.stdout.includes('HATT_RUST_DEP_INFO_'))
  await assert.rejects(rustCommand(options,[...cargoArgs,'intentionally_failed'],{includeDepInfo:true}),error=>{
    assert.equal(error.exitCode,101,error.message)
    assert.match(error.stdout,/test intentionally_failed \.\.\. FAILED/)
    assert.ok(error.depInfo.some(record=>record.path.endsWith('.d')))
    assert.ok(!error.stdout.includes('HATT_RUST_DEP_INFO_'))
    return true
  })
})
