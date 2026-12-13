const url = 'http://127.0.0.1:' + Number(process.env.HATT_PORT || 4317)
try {
  const page = await fetch(url, {redirect:'error'})
  const token = (await page.text()).match(/name="hatt" content="([0-9a-f]{64})"/)?.[1]
  if (!token) throw Error('No matching app on the selected port.')
  const response = await fetch(url+'/api', { method:'POST', redirect:'error',
    headers:{'X-Hatt':token,'Content-Type':'application/json'}, body:JSON.stringify({action:'shutdown'}) })
  const result = await response.json()
  if (!response.ok) throw Error(result.error)
  console.log(result)
} catch (error) {
  console.error(error.message)
  process.exitCode=1
}
