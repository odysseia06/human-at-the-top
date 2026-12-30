import { createServer } from 'node:http'
import { readFileSync } from 'node:fs'
import { randomBytes } from 'node:crypto'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { AppLog, recordCrashes } from './app-log.js'
import { folders, home, openDesk, requireIdle } from './local.js'
import { root, requireThat } from './process.js'

const staticFiles = { '/': ['index.html','text/html'], '/app.js':['app.js','text/javascript'],
  '/logo.svg':['logo.svg','image/svg+xml'],
  '/ferry/crew.png':['ferry/crew.png','image/png'],
  '/ferry/handoff.png':['ferry/handoff.png','image/png'],
  '/ferry/crossing.png':['ferry/crossing.png','image/png'],
  '/roster.js':['roster.js','text/javascript'],
  '/models.js':['models.js','text/javascript'],
  '/witness.js':['witness.js','text/javascript'],
  '/witness.css':['witness.css','text/css'],
  '/annotations.js':['annotations.js','text/javascript'],
  '/annotations.css':['annotations.css','text/css'],
  '/shipment.js':['shipment.js','text/javascript'],
  '/return-brief.js':['return-brief.js','text/javascript'],
  '/explore.js':['explore.js','text/javascript'],
  '/test-results.js':['test-results.js','text/javascript'],
  '/github-handoff.js':['github-handoff.js','text/javascript'],
  '/criteria.js':['criteria.js','text/javascript'],
  '/playtests.js':['playtests.js','text/javascript'],
  '/decisions.js':['decisions.js','text/javascript'],
  '/decisions.css':['decisions.css','text/css'],
  '/names.js':['names.js','text/javascript'],
  '/controls.js':['controls.js','text/javascript'],
  '/workflow-trials.js':['workflow-trials.js','text/javascript'],
  '/corrections.js':['corrections.js','text/javascript'],
  '/session-import.js':['session-import.js','text/javascript'],
  '/overview.js':['overview.js','text/javascript'],
  '/workspace.js':['workspace.js','text/javascript'], '/art.js':['art.js','text/javascript'],
  '/workspace.css':['workspace.css','text/css'], '/evidence.js':['evidence.js','text/javascript'],
  '/style.css':['style.css','text/css'], '/icons.js':['icons.js','text/javascript'], '/mark.svg':['mark.svg','image/svg+xml'] }

export function serverFor(desk, server = createServer()) {
  const token = randomBytes(32).toString('hex')
  server.on('request', async (req, res) => {
    const host = '127.0.0.1:' + server.address().port
    const send = (data, type = 'application/json', code = 200) => {
      res.writeHead(code, { 'Content-Type': Buffer.isBuffer(data) ? type : type + '; charset=utf-8' })
      res.end(type === 'application/json' ? JSON.stringify(data ?? null) : data)
    }
    res.setHeader('Cache-Control','no-store')
    res.setHeader('Referrer-Policy','no-referrer')
    res.setHeader('X-Content-Type-Options','nosniff')
    res.setHeader('Content-Security-Policy', "default-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'")
    try {
      if (req.headers.host !== host || (req.headers.origin && req.headers.origin !== 'http://' + host))
        return send({error:'Only this local app can make requests.'},undefined,403)
      if (req.method === 'GET' && Object.hasOwn(staticFiles,req.url)) {
        const [file,type] = staticFiles[req.url]
        const data = readFileSync(path.join(root,'web',file),type==='image/png'?null:'utf8')
        return send(file === 'index.html' ? data.replace('HATT_TOKEN',token) : data,type)
      }
      if (req.method === 'GET' && /^\/brief\/b\d+$/.test(req.url)) {
        const name = req.url.split('/').pop() + '.html'
        res.setHeader('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'; sandbox; frame-ancestors 'none'")
        return send(readFileSync(path.join(desk.history.store, 'briefs', name)), 'text/html')
      }
      if (req.url !== '/api' || req.method !== 'POST' || req.headers['x-hatt'] !== token ||
          req.headers['content-type'] !== 'application/json') return send({error:'Reload this tab.'},undefined,403)
      const body = []
      let size = 0
      for await (const chunk of req) {
        size += chunk.length
        requireThat(size < 2 ** 20,'Request too large.')
        body.push(chunk)
      }
      const input = JSON.parse(Buffer.concat(body))
      if (input.action === 'shutdown') {
        requireIdle(desk)
        send('Stopped')
        server.close()
        return
      }
      if (input.action === 'folders') return send(folders())
      send(await desk.handle(input))
    } catch (error) { send({ error:error.message },undefined,400) }
  })
  return server
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const port = Number(process.env.HATT_PORT || 4317)
  // Bind first, so refreshing the launcher cannot interrupt a running queue.
  const server = createServer()
  server.listen(port, '127.0.0.1', async () => {
    // A second process on another port must not replay or overwrite this queue.
    const log = new AppLog(home)
    recordCrashes(log)
    const {desk,close} = await openDesk(home,{log,mode:'web'})
    server.on('close',close)
    serverFor(desk, server)
    console.log(`Human-at-the-Top  http://127.0.0.1:${port}\nData  ${home}`)
  })
  server.on('error', error => {
    if (error.code !== 'EADDRINUSE') throw error
    console.error(`Port ${port} is in use. Check http://127.0.0.1:${port} for the running app.`)
    process.exitCode = 1
  })
}
