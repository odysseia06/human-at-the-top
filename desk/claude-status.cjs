/* A local Claude Code status line. Only whitelisted numeric window data is persisted. */
const fs=require('node:fs')
const path=require('node:path')
const os=require('node:os')
const folder=path.join(os.homedir(),'.hatt-desk')
const file=path.join(folder,'claude-usage.json')
const temp=file+'.'+process.pid+'.tmp'
try {
  const source=JSON.parse(fs.readFileSync(0,'utf8')).rate_limits
  const limits={},labels=[]
  for(const [key,label] of [['five_hour','5h'],['seven_day','7d']]) {
    const value=source?.[key]
    const used=value?.used_percentage, reset=value?.resets_at
    if(!Number.isFinite(used)||used<0||used>100||!Number.isSafeInteger(reset)||reset*1000<=Date.now())continue
    limits[key]={used_percentage:used,resets_at:reset}
    labels.push(label+' '+Math.round(used)+'% used')
  }
  if(labels.length) {
    fs.mkdirSync(folder,{recursive:true})
    const prev=fs.existsSync(file)?JSON.parse(fs.readFileSync(file,'utf8')):{}
    if(JSON.stringify(prev.limits)!==JSON.stringify(limits)||Date.now()-prev.at>60000){
      fs.writeFileSync(temp,JSON.stringify({at:Date.now(),limits}),{mode:0o600})
      fs.renameSync(temp,file)
    }
    process.stdout.write('Claude · '+labels.join(' · '))
  } else process.stdout.write('Claude · Waiting for subscription data')
} catch {process.stdout.write('Claude · Usage unavailable')}
