import {accountEnvironment} from './isolation.js'
import {requireThat,run} from './process.js'

// Fixed metadata requests only. Never start a thread or pass project settings.
export async function codexAccount(home,method,execute=run) {
  const models=method==='model/list'
  requireThat(models || method==='account/rateLimits/read','Unknown account query.')
  const environment=accountEnvironment(home)
  const line=(method,params,id)=>JSON.stringify({jsonrpc:'2.0',method,id,params})+'\n'
  const data=[],seen=new Set()
  let id=1,result,done=false
  await execute(environment.CODEX_HOME,'codex',['-c','cli_auth_credentials_store="file"','app-server','--listen','stdio://'],{
    environment,seconds:22,max:2**21,
    input:line('initialize',{clientInfo:{name:'hatt',title:'Human at the Top',version:'1.0.0'}},id),
    onLine(text,stdin) {
      if(done || !text.trim())return
      const response=JSON.parse(text)
      if(response.id!==id)return
      requireThat(response.result && !response.error,'Codex could not return account metadata.')
      const page=cursor=>stdin.write(line(method,{limit:100,includeHidden:false,cursor},++id))
      if(id===1) {
        stdin.write(line('initialized'))
        if(models)page()
        else stdin.write(line(method,undefined,++id))
        return
      }
      result=response.result
      if(models) {
        requireThat(Array.isArray(result.data),'Invalid model list.')
        data.push(...result.data)
        const cursor=result.nextCursor
        if(cursor!=null) {
          requireThat(typeof cursor==='string' && cursor && !seen.has(cursor) && seen.size<9,'Invalid model list cursor.')
          seen.add(cursor)
          page(cursor)
          return
        }
      }
      done=true
      stdin.end()
    }
  })
  requireThat(done,'Codex closed before responding.')
  return models?data:result
}
