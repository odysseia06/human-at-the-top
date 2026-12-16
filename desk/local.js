import { mkdirSync, existsSync, readdirSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { homedir } from 'node:os'
import path from 'node:path'
import { AppLog } from './app-log.js'
import { buildInfo } from './build.js'
import { Desk } from './desk.js'
import { localSandbox, requireThat, root } from './process.js'

export const home = path.resolve(process.env.HATT_HOME || path.join(homedir(), '.hatt-desk'))
export const projectsDir = path.resolve(process.env.HATT_PROJECTS || path.join(root, '..'))

export async function openDesk(directory = home, { log = new AppLog(directory), mode = 'library' } = {}) {
  mkdirSync(directory, {recursive:true})
  const started = performance.now()
  const { packaged, commit, dirty } = buildInfo()
  const launch = { mode, packaged, commit, dirty, node:process.version, platform:process.platform, arch:process.arch, sandbox:localSandbox?.id }
  const lock = new DatabaseSync(path.join(directory, 'instance.sqlite'))
  try {
    lock.exec('BEGIN EXCLUSIVE')
  } catch {
    lock.close()
    const error = new Error('This workspace is already open. Quit the other desktop instance or run npm stop for the web server, then retry.')
    log.warn('app.open-failed', { ...launch, error })
    throw error
  }
  try {
    const desk = new Desk(directory, undefined, log)
    await desk.init()
    log.info('app.open', { ...launch, projects:desk.state.projects.length, ms:Math.round(performance.now() - started) })
    return { desk, close() { log.info('app.close', { uptime:Math.round(process.uptime()) }); desk.db.close(); lock.close() } }
  } catch (error) {
    log.error('app.open-failed', { ...launch, error })
    lock.close()
    throw error
  }
}

export function folders() {
  return readdirSync(projectsDir, {withFileTypes:true})
    .filter(d => d.isDirectory() && !d.name.startsWith('.'))
    .map(d => path.join(projectsDir,d.name)).filter(dir => existsSync(path.join(dir,'.git')))
}

export function requireIdle(desk) {
  requireThat(!desk.signingIn,'Finish the Codex sign-in before stopping HATT.')
  requireThat(!desk.jobs.size && !desk.locks.size, 'Finish or cancel active runs and merges before stopping.')
}
