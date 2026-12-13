import assert from 'node:assert/strict'
import test from 'node:test'
import {randomUUID} from 'node:crypto'
import {mkdir,mkdtemp,realpath,rm,writeFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import path,{posix,win32} from 'node:path'
import {dockerStatus} from '../sandbox.js'
import {discoverTests} from '../witness-discovery.js'
import {rustReason,rustReport,runRust} from '../witness-rust.js'

const selected={framework:'rust',name:'adds',selector:'math::tests::adds',suite:'math > tests',ancestors:['math','tests'],
  rustTargetPath:'nested/member/src/lib.rs',path:'nested/member/src/math.rs',line:4,endLine:10}
const assertion={line:7,column:9,text:'assert_eq!(super::add(2, 3), 5)',attributable:true}
const command=['cargo','test','--offline','--lib','--','--exact',selected.selector]
const target={name:'math',kind:['lib'],src_path:'/work/'+selected.rustTargetPath}
const scope={path:posix,stage:'/work',workspace:'/work/nested',pkg:{id:'math-id'},kind:'lib',target,
  targetPath:selected.rustTargetPath,within:file=>posix.relative('/work',file)}
const binary='/witness-rust/build.a/target/debug/build/math/1234/out/math-1234'
const artifact={reason:'compiler-artifact',profile:{test:true},target,package_id:scope.pkg.id,executable:binary,filenames:[binary]}
const build={reason:'build-finished',success:true}
const deps=(file,paths)=>({path:file,content:`${file}: ${paths.join(' ')}\n\n${paths.map(path=>path+':').join('\n')}\n`})
const selectedDeps=deps(binary+'.d',['member/src/lib.rs','member/src/math.rs'])
const passing=['running 1 test',`test ${selected.selector} ... ok`,
  'test result: ok. 1 passed; 0 failed; 0 ignored; 0 measured; 2 filtered out; finished in 0.00s']
const failing=[passing[0],`test ${selected.selector} ... FAILED`,'failures:',`---- ${selected.selector} stdout ----`,
  `thread '${selected.selector}' (25) panicked at member/src/math.rs:7:9:`,
  'assertion `left == right` failed','  left: 4',' right: 5','failures:',`    ${selected.selector}`,
  'test result: FAILED. 0 passed; 1 failed; 0 ignored; 0 measured; 2 filtered out; finished in 0.00s']
const records=items=>items.map(row=>typeof row==='string'?row:JSON.stringify(row)).join('\n')+'\n'
const decode=(lines,exit=0,options={})=>rustReport(command,records([...(options.events??[artifact,build]),...lines]),
  exit,scope,selected,options.assertion??assertion,options.changedPath,options.deps??[selectedDeps])

test('Rust requires one named libtest completion and agreement with Cargo', () => {
  const passed=decode(passing)
  assert.deepEqual(passed,{status:'passed',detail:'The selected Rust test passed.',command,output:passing.join('\n'),truncated:false,assertionHit:false})
  assert.equal(decode(failing,101).status,'failed')
  assert.equal(decode(failing,0).status,'inconclusive')
  assert.equal(decode(passing,101).status,'inconclusive')
  assert.equal(decode(passing.map(line=>line.replace('math::tests::adds','other::adds'))).status,'inconclusive')
  assert.equal(decode([passing[0],passing[1],'test other ... ok',passing[2]]).status,'inconclusive')
  assert.equal(decode([passing[0],passing[1]]).status,'inconclusive')
  assert.equal(decode(['running 0 tests',passing[2].replace('1 passed','0 passed')]).status,'inconclusive')
  assert.equal(decode([passing[0],passing[1].replace('ok','ignored'),passing[2].replace('0 ignored','1 ignored')]).status,'inconclusive')
  assert.match(decode([],101,{events:[{...build,success:false}]}).detail,/build error/)
  assert.match(decode(failing,101,{events:[{...artifact,package_id:'other'},build]}).detail,/selected test target/)
  assert.match(decode(failing,101,{events:[artifact,{...artifact,target:{...target,name:'other'}},build]}).detail,/selected test target/)
})

test('Rust verifies the exact assertion coordinates, workspace path and standard assertion message', () => {
  assert.equal(decode(failing,101).assertionHit,true)
  assert.equal(decode(failing.map(line=>line.replace('member/src','another/src')),101).assertionHit,false)
  assert.equal(decode(failing.map(line=>line.replace('member/src/','')),101).assertionHit,false)
  assert.equal(decode(failing.map(line=>line.replace(':7:9:',':7:13:')),101).assertionHit,false)
  assert.equal(decode(failing.map(line=>line.replace('assertion `left == right` failed','unrelated panic')),101).assertionHit,false)
  assert.equal(decode(failing,101,{assertion:{...assertion,attributable:false}}).assertionHit,false)
  assert.equal(decode(failing,101,{assertion:{...assertion,text:'panic!()'}}).assertionHit,false)
  const customMessage='bad sum'
  const customFailure=failing.map(line=>line.replace('assertion `left == right` failed',customMessage))
  const plainAssertion={...assertion,text:`assert!(total == 5, "${customMessage}")`}
  assert.equal(decode(customFailure,101,{assertion:plainAssertion}).assertionHit,false)
  assert.equal(decode(customFailure,101,{assertion:{...plainAssertion,panicMessage:customMessage}}).assertionHit,true)
  assert.equal(decode(customFailure,101,{assertion:{...plainAssertion,panicMessage:'different'}}).assertionHit,false)
  assert.equal(decode([...failing.slice(0,5),failing[4],...failing.slice(5)],101).assertionHit,false)
  assert.equal(decode(failing.filter(line=>line!=='failures:'),101).assertionHit,false)
  const noisy=decode([...failing.slice(0,4),'x'.repeat(20_000),...failing.slice(4)],101)
  assert.equal(noisy.assertionHit,true)
  assert.equal(noisy.truncated,true)
  assert.equal(noisy.output.length,16_000)
  const warning={reason:'compiler-message',message:{rendered:'warning: '+'x'.repeat(20_000)}}
  const warned=decode(failing,101,{events:[warning,artifact,build]})
  assert.match(warned.output,/assertion `left == right` failed/)
  assert.equal(warned.truncated,true)
})

test('Rust checks the selected artifact and local dependency artifacts for compiled paths', () => {
  const changedPath='nested/member/src/math.rs'
  assert.equal(decode(failing,101,{changedPath}).assertionHit,true)
  assert.match(decode(passing,0,{deps:[]}).detail,/captured test file/)
  assert.match(decode(passing,0,{changedPath:'nested/unused/src/math.rs'}).detail,/changed file/)
  const filename='/witness-rust/build.a/target/debug/deps/liblogic-123.rlib'
  const library={reason:'compiler-artifact',profile:{test:false},target:{name:'logic',kind:['lib']},package_id:'logic-id',filenames:[filename]}
  const otherDep=deps('/witness-rust/build.a/target/debug/deps/logic-123.d',['logic/src/math\\ module.rs'])
  const changes={changedPath:'nested/logic/src/math module.rs',deps:[selectedDeps,otherDep]}
  assert.equal(decode(failing,101,{...changes,events:[library,artifact,build]}).assertionHit,true)
  assert.equal(decode(failing,101,changes).status,'inconclusive')
  for(const kind of ['bin','custom-build']) {
    const executable={...library,target:{...library.target,kind:[kind]}}
    const result=decode(passing,0,{...changes,events:[executable,artifact,build]})
    assert.match(result.detail,/changed file/)
  }
})

test('Rust attributes Windows panic locations and dependency paths from a nested workspace', () => {
  const stage='C:\\Scratch\\Work'
  const binary='C:\\Scratch\\Build\\target\\debug\\deps\\math-hash.exe'
  const target={...scope.target,src_path:win32.join(stage,selected.rustTargetPath)}
  const windowsScope={...scope,path:win32,stage,workspace:win32.join(stage,'nested'),target,
    within:file=>win32.relative(stage,file).replaceAll('\\','/')}
  const windowsArtifact={...artifact,target,executable:binary,filenames:[binary]}
  const windowsDeps=deps(binary.replace('.exe','.d'),['member\\src\\math.rs'])
  const lines=failing.map(line=>line.replace('member/src/math.rs',win32.join(stage,selected.path)))
  const output=records([windowsArtifact,build,...lines])
  assert.equal(rustReport(command,output,101,windowsScope,selected,assertion,selected.path,[windowsDeps]).assertionHit,true)
})

test('Rust refuses old unanchored snapshots, altered selectors and out-of-scope files', async () => {
  assert.equal(rustReason(selected,'docker'),'')
  assert.match(rustReason({...selected,rustTargetPath:undefined},'docker'),/Discover tests again/)
  assert.match(rustReason({...selected,selector:'adds'},'docker'),/literal name/)
  assert.match(rustReason({...selected,path:'../src/lib.rs'},'docker'),/exact Rust source/)
  assert.match(rustReason({...selected,reason:'conditional'},'docker'),/conditional/)
  const options={dir:'unused',files:[selected.path,selected.rustTargetPath],policy:{paths:[],exclude:[]},test:selected,runtime:'docker'}
  assert.match((await runRust({...options,files:[]})).detail,/outside the staged files/)
  assert.match((await runRust({...options,assertion:{line:15}})).detail,/outside the Rust test declaration/)
  assert.match((await runRust({...options,changedPath:'nonexistent.rs'})).detail,/staged implementation file/)
  assert.match((await runRust(options)).detail,/captured Cargo.toml/)
})

test('Rust declines Cargo manifests that replace the standard test harness', async t=>{
  const dir=await realpath(await mkdtemp(path.join(tmpdir(),'hatt-witness-rust-harness-')))
  t.after(()=>rm(dir,{recursive:true,force:true,maxRetries:4}))
  const manifest='nested/member/Cargo.toml'
  await mkdir(path.join(dir,'nested/member'),{recursive:true})
  await writeFile(path.join(dir,manifest),'[lib]\n"h\\U00000061rness" = false\n')
  const result=await runRust({dir,files:[manifest,selected.path,selected.rustTargetPath],policy:{paths:[],exclude:[]},test:selected,runtime:'docker'})
  assert.equal(result.status,'inconclusive')
  assert.match(result.detail,/custom test harnesses/)
})

test('live Rust selects a binary module even when the library registers the same name', {
  skip:!process.env.HATT_WITNESS_RUST_IMAGE && process.env.HATT_WITNESS_RUST_LIVE!=='1',timeout:150_000,
},async t=>{
  const dir=await realpath(await mkdtemp(path.join(tmpdir(),'hatt-witness-rust-bin-')))
  t.after(()=>rm(dir,{recursive:true,force:true,maxRetries:4}))
  const sources=new Map([
    ['Cargo.toml','[package]\nname = "witness_math"\nversion = "0.1.0"\nedition = "2021"\n'],
    ['src/lib.rs','#[cfg(test)]\nmod checks {\n    #[test]\n    fn adds() { panic!("the library target ran"); }\n}\n'],
    ['src/main.rs','mod support;\n#[cfg(test)]\nmod checks;\nfn main() {}\n'],
    ['src/support.rs','pub fn sum(a: i32, b: i32) -> i32 { a + b }\n'],
    ['src/checks.rs','#[test]\nfn adds() {\n\tassert!(crate::support::sum(2, 3) == 5, "bad binary sum");\n}\n'],
  ])
  const write=(name,text)=>writeFile(path.join(dir,name),text)
  await mkdir(path.join(dir,'src'))
  await Promise.all([...sources].map(([name,text])=>write(name,text)))
  const {tests}=discoverTests(sources)
  const bin=tests.find(test=>test.path==='src/checks.rs')
  assert.ok(bin)
  assert.equal(bin.selector,'checks::adds')
  assert.equal(bin.rustTargetPath,'src/main.rs')
  assert.equal(bin.assertions[0].column,5)
  assert.equal(bin.assertions[0].panicMessage,'bad binary sum')
  const runtime=process.env.HATT_WITNESS_RUST_IMAGE?'docker':'mxc'
  const image=runtime==='docker'?await dockerStatus(process.env.HATT_WITNESS_RUST_IMAGE):{}
  if(runtime==='docker')assert.ok(image.id,image.error)
  const run=options=>runRust({dir,files:[...sources.keys()],policy:{paths:[],exclude:[],imageId:image.id,memory:1024,cpus:2},
    test:bin,assertion:bin.assertions[0],runtime,seconds:65,containerName:runtime==='docker'?'hatt-witness-'+randomUUID():undefined,...options})
  const baseline=await run()
  assert.equal(baseline.status,'passed',`${baseline.detail}\n${baseline.output}`)
  assert.ok(baseline.command.includes('--bin'))
  await write('src/support.rs','pub fn sum(a: i32, b: i32) -> i32 { a + b - 1 }\n')
  const changed=await run({changedPath:'src/support.rs'})
  assert.equal(changed.status,'failed',`${changed.detail}\n${changed.output}`)
  assert.equal(changed.assertionHit,true,changed.output)

  await write('Cargo.toml',sources.get('Cargo.toml')+'\n[dependencies]\nhatt-unavailable-fixture-dependency = "0.0.1"\n')
  const missing=await run()
  assert.equal(missing.status,'inconclusive',`${missing.detail}\n${missing.output}`)
  assert.match(missing.detail,/resolve a dependency offline/)
})
