import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { Desk } from '../desk.js'
import { git, run } from '../process.js'
import { setupSample } from '../sample.js'
import { freeze } from '../roster.js'

// Captured with Claude Code 2.1.346 and codex-cli 0.177.3 against local
// simulated providers. One line per original stdout chunk. Remove session IDs,
// host metadata and timings. Replays never launch a provider CLI.
for (const tool of ['claude','codex']) {
  test(tool+' stream replay through the native worker',async t=>{
    const root=realpathSync.native(mkdtempSync(path.join(tmpdir(),'hatt-replay-')))
    const repo=path.join(root,'project')
    const desk=new Desk(path.join(root,'state'))
    t.after(()=>{
      desk.db.close()
      rmSync(root,{recursive:true,force:true,maxRetries:4})
    })
    await setupSample(repo)
    const project=await desk.handle({action:'connect',path:repo})
    const p=desk.get(project)
    const config=freeze(p.config,desk.state.library)
    config.worker.tool=tool
    config.worker.policy.budget.tokens=30000
    const payload=readFileSync(new URL('./fixtures/'+tool+'.jsonl',import.meta.url),'utf8')
      .trim().split(/\r?\n/).map(s=>JSON.parse(s))
    const replay=async (mode)=>{
      const frames=structuredClone(payload)
      if(mode==='missing')delete frames.at(-1).usage
      if(tool==='claude')frames.splice(2,0,frames[1])
      else frames.splice(2,0,...['item.started','item.completed'].map(type=>({
        type,item:{type:'file_change',id:'write',changes:[{path:'sample.txt'}]}})))
      const chunks=frames.map(m=>JSON.stringify(m)+'\n')
      if(mode==='truncated')chunks[chunks.length-1]=chunks.at(-1).slice(0,13)
      // Split the last JSON object mid-key as well as at its normal boundary.
      const last=chunks.pop()
      chunks.push(last.slice(0,6),last.slice(6))
      desk.harnessProcess=(cwd,binary,args,opts)=>{
        assert.equal(binary,tool)
        writeFileSync(path.join(cwd,'sample.txt'),'proposed')
        const writer="(async()=>{for (const s of JSON.parse(process.argv[1])) {process.stdout.write(s);await new Promise(r=>setTimeout(r,6))}})()"
        return run(cwd,process.execPath,['-e',writer,JSON.stringify(chunks)],opts)
      }
      const item={title:'Replay',events:[]}
      return desk.ask(p,item,{phase:'work',role:'worker',config,dir:repo,slice:item.title,
        prompt:'Write the fixture.',signal:new AbortController().signal})
    }
    for(const mode of ['truncated','missing']) {
      await assert.rejects(replay(mode),mode==='missing'?/usage was not reported/:/JSON|Unterminated|end of data/i)
      assert.equal(await git(repo,['status','--porcelain']),'')
      const [failed]=desk.log.list(project)
      assert.equal(failed.status,'failed')
      assert.equal(failed.tokens??null,null)
    }
    assert.equal(await replay('complete'),'Review complete.')
    assert.equal(readFileSync(path.join(repo,'sample.txt'),'utf8'),'proposed')
    const [finished]=desk.log.list(project)
    assert.equal(finished.operations,1)
    assert.equal(finished.tokens,tool==='claude'?44:31)
  })
}
