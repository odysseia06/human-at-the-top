export function renderTestResults(check,esc) {
  if(!['passed','failed'].includes(check?.status))return ''
  const results=check.testResults
  if(!results?.reports) {
    const reason=!results?'This check has no saved test summary.':
      results.unknown==='truncated'?'The command output was truncated.':
      results.unknown==='incomplete'?'The Node summary was incomplete or inconsistent.':
      'No Node test summary was recognized.'
    return `<p class="testUnknown">Test counts unknown. ${reason}</p>`
  }
  return results.reports.map(({passed,failed,skipped,todo,cancelled,total,names,fileEntry,ambiguous},index)=>{
    const number=results.reports.length>1?' · Report '+(index+1)+' of '+results.reports.length:''
    const warning=total===0?'No tests ran. Check the files and filters.':
      skipped===total?(total===1?'The only test was skipped.':`All ${total} tests were skipped.`):
      fileEntry?'Node can count a file as passing even when no individual test matched.':''
    const counts=[passed+' passed',failed+' failed',skipped+' skipped']
    if(cancelled)counts.push(cancelled+' cancelled')
    if(todo)counts.push(todo+' todo')
    const listed=names.length===total?total:names.length+' of '+total
    const unavailable=ambiguous?'Spec output mixes tests and suites. Use Node’s TAP reporter to distinguish their names.':
      'Individual results unavailable.'
    return `<div class="testResults">
      <div class="spread wrap"><b>Node test results${number}</b><span>${counts.join(' · ')}</span></div>
      ${warning?`<p class="warn">${warning}</p>`:''}
      ${names.length?`<details><summary>Reported names (${listed})</summary>
        <ul>${names.map(n=>`<li><span class="${n.status==='passed'?'green':n.status==='failed'?'red':''}">${esc(n.status)}</span>${esc(n.name)}</li>`).join('')}</ul>
      </details>`:total?`<small>${unavailable}</small>`:''}
    </div>`
  }).join('')
}
