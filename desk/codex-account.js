import {accountDir,hasLogin,loginNeeded,needsRefresh,readLogin,usableLogin,withLogin} from './harnesses.js'
import {requireThat,run} from './process.js'

const appServer=['-c','cli_auth_credentials_store="file"','app-server','--listen','stdio://']
const line=(method,params,id)=>JSON.stringify({jsonrpc:'2.0',method,id,params})+'\n'
const client={clientInfo:{name:'hatt',title:'Human at the Top',version:'1.0.0'}}

// Fixed metadata requests only. Never start a thread or pass project settings.
export async function codexAccount(home,method,execute=run) {
  const models=method==='model/list'
  requireThat(models || method==='account/rateLimits/read','Unknown account query.')
  const data=[],seen=new Set()
  let id=1,result,done=false
  // A fresh home with only the login: nothing a session could have left reaches this host process.
  await withLogin(home,environment=>execute(environment.CODEX_HOME,'codex',appServer,{
    environment,seconds:22,max:2**21,
    input:line('initialize',client,id),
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
  }),{optional:models})
  requireThat(done,'Codex closed before responding.')
  return models?data:result
}

// Ask Codex for a proactive refresh in a fresh home. withLogin() keeps a valid result.
// The reply does not matter, only what Codex saved: account details may be unavailable.
function requestRefresh(home,execute) {
  let done=false
  return withLogin(home,environment=>execute(environment.CODEX_HOME,'codex',appServer,{
    environment,seconds:30,max:2**20,input:line('initialize',client,1),
    onLine(text,stdin) {
      let response
      try {response=JSON.parse(text)} catch {return}
      if(done)return
      if(response.id===1) {
        stdin.write(line('initialized'))
        stdin.write(line('account/read',{refreshToken:true},2))
      } else if(response.id===2) {
        done=true
        stdin.end()
      }
    }
  }))
}

// Before a Codex session: refresh a login that could expire during it, once for all the
// sessions that start meanwhile. A failed refresh leaves the stored login as it was, and
// the session continues only while that login is still usable. A cancelled or timed-out
// session stops waiting at once. The refresh itself runs on for the other sessions.
const refreshing=new Map()
const until=(pending,signal)=>!signal?pending:new Promise((resolve,reject)=>{
  const stop=()=>reject(signal.reason)
  signal.addEventListener('abort',stop,{once:true})
  pending.then(resolve).finally(()=>signal.removeEventListener('abort',stop))
})
export async function freshLogin(home,seconds,{signal,execute=run}={}) {
  signal?.throwIfAborted()
  requireThat(hasLogin(home),loginNeeded)
  if(!needsRefresh(readLogin(accountDir(home)).login,seconds))return false
  let pending=refreshing.get(home)
  if(!pending) {
    pending=requestRefresh(home,execute).catch(()=>{}).finally(()=>refreshing.delete(home))
    refreshing.set(home,pending)
  }
  await until(pending,signal)
  requireThat(usableLogin(readLogin(accountDir(home)).login),loginNeeded)
  return true
}
