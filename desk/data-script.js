import {mkdtempSync,realpathSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import path from 'node:path'
import {isolated} from './isolation.js'
import {requireThat} from './process.js'
import {container} from './sandbox.js'

// The launcher receives only constant arguments. Both source and data travel
// over stdin, and compilation happens inside the isolated Node process.
const bootstrap=`(async () => {
  let input=''
  process.stdin.setEncoding('utf8')
  for await(const chunk of process.stdin)input+=chunk
  const {code,text}=JSON.parse(input)
  await new Function('text',code)(text)
})()`
const args=['--permission','--no-addons','--max-old-space-size=64','-e',bootstrap]

export async function runDataScript({policy,signal,dir},code,text,capture) {
  requireThat(policy?.context?.resultMode==='focused' && ['ask','allow'].includes(policy?.access?.analyze),
    'Data analysis is disabled by this profile.')
  requireThat(typeof code==='string' && code.length<=6000 && code.trim() && !code.includes('\0'),
    'Supply 1 to 6,000 characters of JavaScript without NUL bytes.')
  requireThat(typeof text==='string' && text.length<=1024*1024 && Buffer.byteLength(text)<=1024*1024,
    'Choose text of at most 1 MiB.')
  signal?.throwIfAborted()
  const options={input:JSON.stringify({code,text}),seconds:15,max:20000,clip:true,signal,capture}
  if(policy.environment==='docker')return container(dir,policy,new Set(),['node',...args],options)

  const empty=mkdtempSync(path.join(tmpdir(),'hatt-data-'))
  try {
    return await isolated(realpathSync.native(empty),process.execPath,args,options,{write:false})
  } finally {
    rmSync(empty,{recursive:true,force:true,maxRetries:4})
  }
}
