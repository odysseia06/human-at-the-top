import { mkdirSync, existsSync, readdirSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { homedir } from 'node:os'
import path from 'node:path'
import { Desk } from './desk.js'
import { requireThat, root } from './process.js'

export const home = path.resolve(process.env.HATT_HOME || path.join(homedir(), '.hatt-desk'))
export const projectsDir = path.resolve(process.env.HATT_PROJECTS || path.join(root, '..'))

export async function openDesk(directory = home) {
  mkdirSync(directory, {recursive:true})
  const lock = new DatabaseSync(path.join(directory, 'instance.sqlite'))
  try {
    lock.exec('BEGIN EXCLUSIVE')
  } catch {
    lock.close()
    throw new Error('This workspace is already open. Quit the other desktop instance or run npm stop for the web server, then retry.')
  }
  try {
    const desk = new Desk(directory)
    await desk.init()
    return { desk, close() { desk.db.close(); lock.close() } }
  } catch (error) {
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
