import { spawn, spawnSync } from 'node:child_process'
import { existsSync, realpathSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { backendFor } from './backends.js'

export const root = fileURLToPath(new URL('../', import.meta.url))
export const windows = process.platform === 'win32'
export const linux = process.platform === 'linux'
// The offline sandbox for agents and checks on this platform. Docker is a separate choice.
export const localSandbox = backendFor(process.platform)
export const localShell = windows ? 'PowerShell' : 'Bash'
const cleanEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
  !/^(GIT_|CLAUDECODE$|CODEX_THREAD_ID$)/i.test(key)))
const env = { ...cleanEnv, GIT_TERMINAL_PROMPT: '0', GIT_NO_LAZY_FETCH: '1',
  GIT_NO_REPLACE_OBJECTS: '1', GIT_OPTIONAL_LOCKS: '0', GH_PROMPT_DISABLED: '1', NO_COLOR: '1' }

export function requireThat(condition, message) {
  if (!condition) throw new Error(message)
}
export function string(value, max = 8000, optional = false) {
  requireThat(typeof value === 'string' && !value.includes('\0') &&
    (optional || value.trim()) && value.length <= max, `Expected ${optional ? 'up to' : '1 to'} ${max} characters.`)
  return value.trim()
}

// Pure lookup, so the Windows rules can be checked anywhere. Windows starts only
// .exe and .com files for a bare name. An extensionless or .cmd shim found there
// (npm installs both) cannot be spawned without a shell, so name it instead.
// A dot alone is no extension: python3.12 still means python3.12.exe.
const script = /\.(?:cmd|bat)$/i
export function findExecutable(name, dirs, { win = windows, exists = existsSync, paths = path } = {}) {
  const refuse = (file, where = '') => new Error(`${name}${where} is a script (${file}), which HATT cannot start on Windows. Install a native ${paths.basename(name).replace(script, '')}.exe or enter the absolute path of one.`)
  if (paths.isAbsolute(name)) {
    if (win && script.test(name)) throw refuse(name)
    return name
  }
  requireThat(/^[\w.-]+$/.test(name), 'Enter an executable on PATH or its absolute path.')
  const native = !win || /\.(?:exe|com)$/i.test(name)
  const suffixes = native ? [''] : script.test(name) ? [] : ['.exe', '.com']
  let shim
  for (const dir of dirs.filter(dir => paths.isAbsolute(dir))) {
    for (const suffix of suffixes) {
      const candidate = paths.join(dir, name + suffix)
      if (exists(candidate)) return candidate
    }
    if (!native && !shim) shim = (script.test(name) ? [''] : ['', '.cmd', '.bat', '.ps1']).map(suffix => paths.join(dir, name + suffix)).find(exists)
  }
  if (shim) throw refuse(shim, ' on PATH')
  throw new Error(`Cannot find ${name} on PATH. Check the installation and restart the app.`)
}
// A toolchain profile can put its folders ahead of the owner's PATH.
export function executable(name, first = []) {
  return findExecutable(name, [...first, ...process.env.PATH.split(path.delimiter)])
}

// No command line interpolation. Prompt text always goes through stdin.
export function run(cwd, file, args, { signal, input = '', seconds = 45, max = 2 ** 21, clip = false, captureFailure = false, capture, onLine, onEvent, environment = env } = {}) {
  signal?.throwIfAborted()
  const binary = executable(file)
  return new Promise((resolve, reject) => {
    const child = spawn(binary, args, { cwd, env:environment, windowsHide: true, detached: !windows })
    let stopped, size = 0
    const stdout = [], stderr = []
    function stop(message) {
      if (stopped) return
      stopped = message
      if (!child.pid) return
      if (windows) {
        spawnSync(path.join(process.env.SystemRoot, 'System32', 'taskkill.exe'),
          ['/pid', String(child.pid), '/t', '/f'], { windowsHide: true, timeout: 7000 })
      } else {
        try { process.kill(-child.pid, 'SIGKILL') } catch { child.kill('SIGKILL') }
      }
    }
    const cancel = () => stop('Cancelled by operator.')
    const timer = setTimeout(() => stop(`Timed out after ${seconds}s.`), seconds * 1000)
    signal?.addEventListener('abort', cancel, { once: true })
    function collect(chunks, chunk) {
      const remaining = max - size
      size += chunk.length
      if (remaining > 0) chunks.push(chunk.subarray(0, remaining))
      if (!clip && size > max) stop('Output too large. Narrow the range or reduce output.')
    }
    child.stdout.on('data', chunk => collect(stdout, Buffer.from(chunk)))
    child.stderr.on('data', chunk => collect(stderr, chunk))
    child.stdin.on('error', () => {})
    if(onLine || onEvent) {
      let pending=''
      child.stdout.setEncoding('utf8')
      child.stdout.on('data',chunk=>{
        pending+=chunk
        const lines=pending.split('\n')
        pending=lines.pop()
        for(const line of lines) {
          if(stopped)break
          try { (onEvent||onLine)(line,child.stdin) } catch(error) { stop(error.message) }
        }
      })
      child.stdout.on('end',()=>{
        if(onEvent && pending.trim() && !stopped)try {onEvent(pending)} catch(error) {stop(error.message)}
      })
      if(onLine)child.stdin.write(input)
      else child.stdin.end(input)
    } else child.stdin.end(input)
    child.on('error', error => { stopped = error.message })
    child.on('close', (code, killed) => {
      clearTimeout(timer)
      signal?.removeEventListener('abort', cancel)
      const output = Buffer.concat(stdout).toString('utf8')
      const diagnostic = Buffer.concat(stderr).toString('utf8')
      // Only an interactive tool can opt in to this bounded, per-call snapshot.
      // Use the collector's byte count even if the child printed the same marker.
      if(capture && !stopped && Number.isInteger(code))
        Object.assign(capture,{exitCode:code,stdout:output,stderr:diagnostic,truncated:size>max})
      if (stopped || code !== 0) {
        const error=new Error(stopped || (diagnostic + '\n' + output).trim().slice(-5000) || `${file} exited ${code ?? killed}`)
        if(captureFailure) {
          error.stdout=output
          error.exitCode=stopped?null:code
          // A signal from outside HATT, after the program started.
          error.signal=stopped?null:killed
        }
        reject(error)
      } else resolve(output + (size > max ? '\n[output truncated]' : ''))
    })
  })
}

export function git(dir, args, options) {
  return run(dir, 'git', ['-c', 'core.hooksPath=' + path.join(root, 'target', 'disabled-hooks'),
    '-c', 'core.fsmonitor=false', '-c', 'commit.gpgSign=false', '-c', 'log.showSignature=false',
    '--no-pager', ...args], options).then(out => out.trimEnd())
}
export async function checkout(input) {
  const dir = realpathSync(string(input, 2048))
  return realpathSync(await git(dir, ['rev-parse', '--show-toplevel']))
}
export function revision(dir, ref = 'HEAD') {
  return git(dir, ['rev-parse', '--verify', '--end-of-options', string(ref, 256) + '^{commit}'])
}
export async function branch(dir) {
  return git(dir, ['symbolic-ref', '--short', 'HEAD'])
}
export async function changes(dir, base, head, max = 90000) {
  return git(dir, ['diff', '--no-ext-diff', '--no-textconv', '--no-color', '--stat', '-p',
    base, head, '--'], { max, clip: true })
}
export async function clone(source, dir, base, signal) {
  await git(source, ['clone', '--quiet', '--no-local', '--no-checkout', '--', source, dir],
    { signal, seconds: 300 })
  await git(dir, ['remote', 'remove', 'origin'], { signal })
  await git(dir, ['checkout', '--quiet', '--detach', base], { signal })
}
export async function commit(dir, title, demo) {
  await git(dir, ['add', '-A', '--', '.'])
  await git(dir, [...(demo ? ['-c','user.name=Daybook','-c','user.email=sample@example.invalid'] : []),
    'commit', '-q', '-m', title])
  return revision(dir)
}
