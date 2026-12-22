import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync,realpathSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import path from 'node:path'
import {backends} from '../backends.js'
import {fullSession,fullToolsStatus,toolsView} from '../harness-tools.js'
import {defaultsFor,policyFor} from '../policy.js'
import {localSandbox} from '../process.js'
import {Desk} from '../desk.js'
import {setupSample} from '../sample.js'
import {controls,sessionKind} from '../../web/controls.js'

const worker={id:'worker',name:'Implementer',role:'worker'}
const fixer={id:'fixer',name:'Bug fixer',role:'worker'}
const library={version:1,types:[worker,fixer]}
const esc=value=>String(value ?? '').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'})[c])
const windowsStatus=fullToolsStatus(backends.mxc,{})
const linuxView=toolsView(backends.linux,{}),windowsView=toolsView(backends.mxc,{})

function profiles(tools='strict',extra={}) {
  return {worker:{...defaultsFor('worker'),tools,...extra},fixer:defaultsFor('worker')}
}
function view(policies,{tools=linuxView,...callbacks}={}) {
  const p={name:'Fixture',config:{worker:{typeId:worker.id},minutes:12,repairs:2}}
  return controls({
    read:()=>({p,tab:worker.id,state:{policies,library,tools}}),
    esc,btn:()=>'',section:()=>'',area:()=>'',field:()=>'',notice:()=>{},warn:message=>message?`<p class="warn">${esc(message)}</p>`:'',
    select:(label,key,values,selected)=>`<label>${label}<select name="${key}">${Object.entries(values).map(([value,text])=>
      `<option value="${value}"${value===selected?' selected':''}>${text}</option>`).join('')}</select></label>`,
    ...callbacks
  })
}
function editing(policies,options={}) {
  const out={}
  out.control=view(policies,{...options,modal:(_title,html)=>{out.html=html},
    api:(op,input)=>{
      assert.equal(op,'policy')
      out.saved=input
      policies[input.typeId]=policyFor('worker',input.policy)
    },notice:message=>{out.notice=message}})
  return out
}
// FormData stands in for the dialog: the entries a browser would submit.
const form=(entries)=>[['typeId',worker.id],['version',String(library.version)],['key','environment'],...entries]

test('the worker reports whether this computer runs Full, with the reason a session would fail with',async t=>{
  assert.deepEqual(fullToolsStatus(backends.linux,{}),{available:true,reason:null})
  assert.equal(windowsStatus.available,false)
  assert.match(windowsStatus.reason,/^Full tools mode is not available on Windows yet.*Choose Strict tools mode\.$/)
  assert.throws(()=>fullSession('codex',{...defaultsFor('worker'),tools:'full'},backends.mxc,{}),{message:windowsStatus.reason})
  assert.deepEqual(fullToolsStatus(backends.mxc,{HATT_UNVERIFIED_WINDOWS_FULL:'1'}),{available:true,reason:null})
  assert.deepEqual(fullToolsStatus(null,{}),{available:false,reason:'Full tools mode needs the local sandbox.'})
  const home=realpathSync.native(mkdtempSync(path.join(tmpdir(),'hatt-tools-view-')))
  let desk
  // After hooks run in registration order, and Windows cannot remove a folder with an open database.
  t.after(()=>{
    desk?.db.close()
    rmSync(home,{recursive:true,force:true,maxRetries:4})
  })
  const repo=path.join(home,'checkout')
  await setupSample(repo)
  desk=new Desk(path.join(home,'state'))
  const project=await desk.handle({action:'connect',path:repo})
  assert.deepEqual((await desk.handle({action:'view',project})).tools,toolsView(localSandbox,process.env))
  // Names and Full support come from the adapters, the network wording from the backend.
  assert.deepEqual(linuxView.harnesses,[{id:'claude',name:'Claude Code',full:true},{id:'codex',name:'Codex',full:true}])
  assert.match(linuxView.network,/only on 127\.0\.0\.1 stay out of reach/)
  assert.match(windowsView.network,/every local service on 127\.0\.0\.1/)
})

test('run controls show the tools mode and hide the Codex shell under Full',()=>{
  const strict=view(profiles('strict',{codexShell:'sandbox'})).render()
  assert.match(strict,/Tools · Strict · HATT’s scoped tools/)
  assert.match(strict,/Codex shell · Sandboxed local commands/)
  const full=view(profiles('full',{codexShell:'sandbox'})).render()
  assert.match(full,/Tools · Full tools · Claude Code and Codex use their own shell and edit tools/)
  assert.doesNotMatch(full,/Codex shell/)
  assert.doesNotMatch(full,/class="warn"/)
  const docker=view(profiles('full',{environment:'docker'})).render()
  assert.match(docker,/Tools · Strict · Docker runs approved commands only/)
  assert.match(docker,/Codex shell · Off for Docker/)
  assert.match(full,/Run tests and Install dependencies cover HATT’s Docker tools only/)
  assert.doesNotMatch(strict,/Docker tools only/)
  // Without calls nothing applies, so neither Full nor its Windows warning is shown.
  const zero={budget:{...defaultsFor('worker').budget,calls:0}}
  for(const tools of [linuxView,windowsView]) {
    const none=view(profiles('full',zero),{tools}).render()
    assert.match(none,/Tools · No tools · The tool call limit is 0/)
    assert.doesNotMatch(none,/class="warn"|Full tools|Docker tools only/)
  }
})

test('the environment editor explains Full, hides it for Docker and hides the Codex shell when Full is chosen',async()=>{
  const strict=editing(profiles())
  await strict.control.action({dataset:{do:'control',key:'environment'}})
  assert.match(strict.html,/<label>Tools<select name="tools">\s*<option value="strict" selected>Strict · HATT’s scoped tools<\/option><option value="full">Full tools/)
  assert.match(strict.html,/own shell, search and edit tools inside the session sandbox, and HATT does not approve each command/)
  assert.match(strict.html,/checked before import, and nothing merges without you/)
  assert.match(strict.html,/can read the session’s copy of that harness’s login: an access token that expires, without the refresh token, or a Codex API key\./)
  assert.match(strict.html,/Custom CLIs and Docker always run Strict/)
  assert.match(strict.html,/<div class="codexShell"><label>Codex shell outside Docker<select name="codexShell">/)
  assert.ok(strict.html.includes(esc(linuxView.network)))
  assert.doesNotMatch(strict.html,/provider domains and local services/)
  const windows=editing(profiles(),{tools:windowsView})
  await windows.control.action({dataset:{do:'control',key:'environment'}})
  assert.ok(windows.html.includes(esc(windowsView.network)))
  assert.match(strict.html,/id="fullCalls" aria-live="polite" hidden>/)
  const full=editing(profiles('full'))
  await full.control.action({dataset:{do:'control',key:'environment'}})
  assert.match(full.html,/<option value="full" selected>Full tools/)
  assert.match(full.html,/<div class="codexShell" hidden><label>Codex shell outside Docker<select name="codexShell" disabled>/)
  const docker=editing(profiles('full',{environment:'docker'}))
  await docker.control.action({dataset:{do:'control',key:'environment'}})
  assert.match(docker.html,/<div class="toolsChoice" hidden><label>Tools<select name="tools" disabled>/)
  assert.match(docker.html,/<div class="codexShell"><label>/)
})

test('switching to Full raises the default 24 calls to 200 before saving and says so',async t=>{
  t.mock.method(globalThis,'FormData',function(entries){return entries})
  const policies=profiles()
  const run=editing(policies)
  await run.control.save(form([['environment','clone'],['tools','full'],['codexShell','off']]))
  assert.equal(policies.worker.tools,'full')
  assert.equal(policies.worker.budget.calls,200)
  assert.match(run.notice,/Tool calls raised to 200 for Full tools/)
  assert.equal(run.saved.raised,undefined)
  // Already Full: an owner's own 24 stays.
  policies.worker.budget.calls=24
  await run.control.save(form([['environment','clone'],['tools','full']]))
  assert.equal(policies.worker.budget.calls,24)
  assert.equal(run.notice,'Controls saved for future runs')
  // A limit the owner changed stays, and Docker submits no tools choice and keeps the saved one.
  const custom=profiles('strict',{budget:{...defaultsFor('worker').budget,calls:60}})
  await editing(custom).control.save(form([['environment','clone'],['tools','full']]))
  assert.deepEqual([custom.worker.tools,custom.worker.budget.calls],['full',60])
  const docker=profiles()
  await editing(docker).control.save(form([['environment','docker'],['codexShell','off']]))
  assert.deepEqual([docker.worker.environment,docker.worker.tools,docker.worker.budget.calls],['docker','strict',24])
  // Back to Strict changes only the mode: a raised limit stays.
  policies.worker.budget.calls=200
  await run.control.save(form([['environment','clone'],['tools','strict'],['codexShell','off']]))
  assert.deepEqual([policies.worker.tools,policies.worker.budget.calls],['strict',200])
})

test('where the worker reports Full unavailable, it is disabled with the reason, and a saved Full stays visible and changeable',async t=>{
  const strict=editing(profiles(),{tools:windowsView})
  await strict.control.action({dataset:{do:'control',key:'environment'}})
  assert.match(strict.html,/<option value="full" disabled>Full tools · own shell and edit tools · unavailable here<\/option>/)
  assert.ok(strict.html.includes(esc(windowsStatus.reason)))
  const policies=profiles('full')
  const saved=editing(policies,{tools:windowsView})
  await saved.control.action({dataset:{do:'control',key:'environment'}})
  assert.match(saved.html,/<option value="full" selected>Full tools · own shell and edit tools · unavailable here<\/option>/)
  const page=saved.control.render()
  assert.match(page,/Tools · Full tools · .* · Unavailable on this computer/)
  assert.ok(page.includes(`<p class="warn">${esc(windowsStatus.reason)}</p>`))
  assert.ok(saved.control.selectParts('worker',worker.id,'spawn',{},false,'codex').includes(esc(windowsStatus.reason)))
  t.mock.method(globalThis,'FormData',function(entries){return entries})
  await saved.control.save(form([['environment','clone'],['tools','strict'],['codexShell','off']]))
  assert.equal(policies.worker.tools,'strict')
  // Available: no reason anywhere.
  assert.doesNotMatch(view(profiles('full')).render(),/not available|Unavailable/)
})

test('the confirmation shows the mode for the chosen connection',()=>{
  const policies=profiles('full')
  const control=view(policies)
  const codex=control.selectParts('worker',worker.id,'worker',{},false,'codex')
  assert.match(codex,/Implementer · Git clone · Full tools · 24 tools/)
  assert.match(codex,/Tools · Full tools · Codex uses its own shell and edit tools/)
  assert.match(codex,/can read the session’s copy of that harness’s login: an access token that expires, without the refresh token, or a Codex API key\./)
  // The permission line sits above a note that it does not cover the session's own commands.
  assert.match(codex,/Run tests allow · Install dependencies ask me[\s\S]*Run tests and Install dependencies cover HATT’s Docker tools only/)
  assert.doesNotMatch(codex,/Codex shell ·/)
  assert.match(codex,/&quot;tools&quot;: &quot;full&quot;/)
  const custom=control.selectParts('worker',worker.id,'worker',{},false,'custom')
  assert.match(custom,/Implementer · Git clone · Strict · 24 tools/)
  assert.match(custom,/Tools · Strict · Custom CLIs use HATT’s tool protocol/)
  assert.doesNotMatch(custom,/Docker tools only/)
  const zero=view(profiles('full',{budget:{...defaultsFor('worker').budget,calls:0}}),{tools:windowsView})
    .selectParts('worker',worker.id,'worker',{},false,'codex')
  assert.match(zero,/Implementer · Git clone · No tools · 0 tools/)
  assert.doesNotMatch(zero,/class="warn"|login/)
  const any=control.selectParts('worker',worker.id,'worker',{},true)
  assert.match(any,/Tools · Full tools · Claude Code and Codex use their own shell/)
  assert.match(any,/Bug fixer · Git clone · Strict/)
  // The environment component brings the tools mode.
  assert.match(control.selectParts('worker',fixer.id,'worker',{environment:worker.id},false,'claude'),/Bug fixer · Git clone · Full tools/)
})

test('the run log names a Full session and never calls a native shell the Codex shell',()=>{
  const control=view(profiles())
  const policy={...defaultsFor('worker'),tools:'full'}
  const base={policy,execution:'harness',operations:3,status:'completed'}
  const claude=control.logs({...base,tool:'claude',shell:'native'})
  assert.match(claude,/Git clone · Full tools · Native session · 3 of 24 tools/)
  assert.match(claude,/Claude Code shell, search and edit tools in the session sandbox · Commands not approved one by one/)
  assert.doesNotMatch(claude,/Sandboxed Codex shell/)
  assert.match(control.logs({...base,tool:'codex',shell:'native'}),/Codex shell, search and edit tools in the session sandbox/)
  const strict={...base,policy:defaultsFor('worker'),tool:'codex'}
  assert.match(control.logs({...strict,shell:true}),/Git clone · Strict · Native session[\s\S]*Sandboxed Codex shell/)
  assert.match(control.logs({...strict,tool:'claude',shell:false}),/Claude Code file tools/)
  // Refused before the session started, for example where Full is unavailable.
  const refused=control.logs({policy,tool:'codex',status:'failed'})
  assert.match(refused,/Full tools requested · The session did not start/)
  assert.doesNotMatch(control.logs({policy,tool:'custom',status:'failed'}),/Full tools/)
  // Selection runs without tools, and so does a zero call limit: Full never applied.
  const route=control.logs({...base,phase:'route',tool:'codex',shell:false})
  assert.match(route,/Git clone · No tools · Native session[\s\S]*No tools in this session/)
  assert.doesNotMatch(control.logs({policy,phase:'route',tool:'codex',status:'failed'}),/Full tools/)
  const zero={...policy,budget:{...policy.budget,calls:0}}
  assert.doesNotMatch(control.logs({policy:zero,tool:'claude',status:'failed'}),/Full tools/)
  assert.deepEqual([{execution:'harness',shell:'native'},{execution:'harness',shell:true},{execution:'harness',shell:false},{}].map(sessionKind),
    ['Full tools','Sandboxed shell','Native session',''])
})
