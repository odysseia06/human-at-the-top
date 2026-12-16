// The desktop app owns these pipes. Stdout is reserved for newline-delimited JSON.
import { createInterface } from 'node:readline'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { AppLog, recordCrashes } from './app-log.js'
import { folders, home, openDesk, requireIdle } from './local.js'
import { requireThat } from './process.js'
import { decisionNotices } from './decisions.js'

const send = packet => process.stdout.write(JSON.stringify(packet) + '\n')
const stream = createInterface({input:process.stdin, crlfDelay:Infinity})
let workspace, opening, closing=false, active=0, monitor
const log = new AppLog(home)
recordCrashes(log)

function watch(desk) {
  const seen = new Set()
  let seq = -1
  function update() {
    if (seq === desk.state.seq) return
    const next = decisionNotices(desk)
    if (seq !== -1) {
      const fresh = [...next].filter(([key]) => !seen.has(key))
      if (fresh.length) send({notice:fresh.length === 1 ? fresh[0][1] : fresh.length+' new updates'})
    }
    seq=desk.state.seq
    for (const id of next.keys()) seen.add(id)
  }
  update()
  return setInterval(update, 1200).unref()
}

async function getDesk() {
  opening ??= openDesk(home, { log, mode:'desktop' }).then(value => {
    workspace=value
    monitor=watch(value.desk)
    return value.desk
  }).catch(error => { opening=undefined; throw error })
  return opening
}

async function respond(line) {
  let id
  try {
    const packet=JSON.parse(line)
    id=packet.id
    requireThat(!closing, 'HATT is closing.')
    if (packet.quit) {
      requireThat(active===0, 'A request is still running. Try quitting again when it finishes.')
      if (workspace) requireIdle(workspace.desk)
      closing=true
      clearInterval(monitor)
      workspace?.close()
      send({id, value:true})
      return
    }
    requireThat(Buffer.byteLength(line) < 2 ** 20,'Request too large.')
    active++
    try {
      const desk=await getDesk()
      const input=packet.input
      let value
      if (input.action==='folders') value=folders()
      else if (input.action==='evidence') {
        requireThat(/^b\d+$/.test(input.brief), 'Select a saved brief.')
        const b=await desk.history.brief(desk.get(input.project),input.brief)
        value=readFileSync(path.join(desk.history.store,'briefs',b.id+'.html'),'utf8')
      } else value=await desk.handle(input)
      send({id, value:value??null})
    } finally { active-- }
  } catch (error) { send({id, error:error.message}) }
}

// Requests must overlap so an outstanding permission can be answered or cancelled.
stream.on('line', line => void respond(line))
stream.on('close', () => {
  clearInterval(monitor)
  if (!closing && workspace) {
    log.warn('worker.disconnected', { jobs:workspace.desk.jobs.size })
    for (const job of workspace.desk.jobs.values()) job.abort()
  }
})
