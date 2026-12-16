import { appendFileSync, existsSync, mkdirSync, renameSync, rmSync, statSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { root } from './process.js'
import { redactedLines } from './redact.js'

export const logFolder = home => path.join(home, 'logs')
const normal = file => file.replaceAll('\\', '/')
const source = normal(root)

// Keep HATT's own frames readable. Other absolute paths can name private folders.
function frames(stack) {
  return String(stack || '').split('\n').filter(line => /^\s+at /.test(line)).slice(0, 12).map(line => {
    const frame = line.trim().slice(3)
    const found = /^(?:(.*) \()?((?:file:|node:|[A-Za-z]:[\\/]|\/).*?)(:\d+(?::\d+)?)\)?$/.exec(frame)
    if (!found) return frame.slice(0, 120)
    const [, name, location, position] = found
    let file = location
    if (file.startsWith('file:')) try { file = fileURLToPath(file) } catch { file = '' }
    file = normal(file)
    const shown = file.startsWith('node:') ? file : file.startsWith(source) ? file.slice(source.length) : '[outside HATT]'
    return (name ? name.slice(0, 80) + ' ' : '') + '(' + shown + position + ')'
  })
}

// HATT reports expected conditions as plain errors. Anything else points to a bug.
export const unexpected = error => !(error instanceof Error) || error.constructor !== Error || !!error.code

export function describeError(error) {
  const bug = unexpected(error)
  const lines = redactedLines(error?.message ?? error)
  return { name: error?.name || typeof error, ...(typeof error?.code === 'string' ? { code: error.code } : {}), unexpected: bug,
    message: lines.slice(0, 3).join('\n').slice(0, 400), stack: frames(error?.stack) }
}

// Newline-delimited JSON about the app itself. Callers pass identifiers, states
// and measurements. Prompts, replies, patches and tool output stay in the workspace database.
// An error message can still quote a short redacted excerpt from whatever failed.
export class AppLog {
  constructor(home, { limit = 1024 * 1024, keep = 4 } = {}) {
    this.folder = logFolder(home)
    this.file = path.join(this.folder, 'app.jsonl')
    this.limit = limit
    this.keep = keep
    this.process = randomUUID().slice(0, 8)
  }
  rotated(n) { return path.join(this.folder, 'app.' + n + '.jsonl') }
  write(level, event, fields = {}) {
    // Logging must never change the outcome of the work it describes.
    try {
      const { error, ...rest } = fields
      const line = JSON.stringify({ time: new Date().toISOString(), level, event, process: this.process,
        ...rest, ...(error === undefined ? {} : { error: describeError(error) }) }) + '\n'
      // A late write must not recreate a workspace that was removed.
      if (!existsSync(this.folder)) mkdirSync(this.folder)
      const size = statSync(this.file, { throwIfNoEntry: false })?.size || 0
      if (size && size + Buffer.byteLength(line) > this.limit) this.rotate()
      appendFileSync(this.file, line, { mode: 0o600 })
    } catch {}
  }
  rotate() {
    rmSync(this.rotated(this.keep), { force: true })
    for (let n = this.keep - 1; n >= 1; n--) if (existsSync(this.rotated(n))) renameSync(this.rotated(n), this.rotated(n + 1))
    renameSync(this.file, this.rotated(1))
  }
  info(event, fields) { this.write('info', event, fields) }
  warn(event, fields) { this.write('warn', event, fields) }
  error(event, fields) { this.write('error', event, fields) }
  failure(event, fields) { this.write(unexpected(fields.error) ? 'error' : 'warn', event, fields) }
}

// Record a fatal error before Node prints it and exits. The monitor leaves that behavior unchanged.
export function recordCrashes(log) {
  process.on('uncaughtExceptionMonitor', (error, origin) => log.error('worker.crash', { origin, error }))
}
