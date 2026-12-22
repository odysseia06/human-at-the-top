// Loaded before the tests. They commit in throwaway repositories and need a Git
// identity. Supply one only when Git has none, as in a sandboxed check whose home
// is empty. Child test processes inherit it. HATT's own commits are unchanged.
import {spawnSync} from 'node:child_process'
import {mkdirSync,mkdtempSync,rmSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import path from 'node:path'

const known=key=>spawnSync('git',['config','--get',key],{cwd:tmpdir(),encoding:'utf8'}).stdout?.trim()
if(!process.env.HATT_TEST_GIT_IDENTITY && !(known('user.name') && known('user.email'))) {
  const dir=mkdtempSync(path.join(tmpdir(),'hatt-test-git-'))
  mkdirSync(path.join(dir,'git'))
  writeFileSync(path.join(dir,'git','config'),'[user]\n\tname = HATT Tests\n\temail = hatt@example.invalid\n')
  // Git reads $XDG_CONFIG_HOME/git/config as a global file. process.js keeps this variable.
  process.env.XDG_CONFIG_HOME=dir
  process.env.HATT_TEST_GIT_IDENTITY=dir
  process.on('exit',()=>rmSync(dir,{recursive:true,force:true}))
}
