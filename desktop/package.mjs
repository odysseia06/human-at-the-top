import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  closeSync, copyFileSync, cpSync, lstatSync, mkdirSync, mkdtempSync, openSync, readdirSync,
  readFileSync, renameSync, rmSync, statSync, writeFileSync,
} from 'node:fs'
import { dirname, join, posix, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { sourceRevision } from '../desk/build.js'

const repository = fileURLToPath(new URL('../', import.meta.url))
const exe = process.platform === 'win32' ? '.exe' : ''
const stampName = 'package-stamp.json'
const runtimeManifest = 'runtime/package.json'
const buildManifest = 'runtime/build.json'
const executables = ['HATT', 'runtime/node', 'runtime/hatt'].map(path => path + exe)

function filesUnder(root, dir, { ignore = [], recursive = true } = {}) {
  const entries = readdirSync(join(root, dir), { withFileTypes: true })
  return entries.flatMap(entry => {
    if (ignore.includes(entry.name)) return []
    const path = posix.join(dir, entry.name)
    if (entry.isDirectory()) return recursive ? filesUnder(root, path) : []
    if (entry.isFile() || (entry.isSymbolicLink() && statSync(join(root, path)).isFile())) return [path]
    return []
  })
}

function fingerprint(root, files) {
  const hash = createHash('sha256')
  for (const path of [...files].sort()) {
    const content = readFileSync(join(root, path))
    hash.update(JSON.stringify([path, content.length])).update(content)
  }
  return hash.digest('hex')
}

function snapshot(root, nodePath) {
  const workers = filesUnder(root, 'desk', { recursive: false, ignore: ['server.js', 'stop.js'] })
    .filter(path => path.endsWith('.js'))
  const desktop = filesUnder(root, 'desktop', { ignore: ['gen', 'target'] })
  const scripts = desktop.filter(path => path.endsWith('.mjs'))
  const web = filesUnder(root, 'web')
  const cargoConfig = ['.cargo/config', '.cargo/config.toml', 'rust-toolchain', 'rust-toolchain.toml']
    .filter(path => statSync(join(root, path), { throwIfNoEntry: false })?.isFile())
  const reader = fingerprint(root, [...cargoConfig, 'build.rs', 'Cargo.toml', 'Cargo.lock', ...filesUnder(root, 'src')])
  const shell = fingerprint(root, [...cargoConfig, ...web, ...desktop.filter(path => !path.endsWith('.mjs'))])
  const runtime = fingerprint(root, ['package.json', ...scripts, ...workers])
  const node = statSync(nodePath)
  const source = createHash('sha256').update(JSON.stringify([
    reader, shell, runtime, process.version, nodePath, node.size, node.mtimeMs,
  ])).digest('hex')
  const copies = [
    ['target/desktop/release/hatt-desktop' + exe, 'HATT' + exe],
    ['target/release/hatt' + exe, 'runtime/hatt' + exe],
    [nodePath, 'runtime/node' + exe],
    ['web/names.js', 'runtime/web/names.js'],
    ...workers.map(path => [path, `runtime/${path}`]),
  ]
  return { source, reader, shell, copies }
}

function readStamp(out) {
  try {
    return JSON.parse(readFileSync(join(out, stampName), 'utf8'))
  } catch (error) {
    if (error.code !== 'ENOENT' && !(error instanceof SyntaxError)) throw error
  }
}

function packageIsFresh(out, current, stamp) {
  if (stamp?.source !== current.source) return false
  return [runtimeManifest, buildManifest, ...current.copies.map(([, path]) => path)].every(path => {
    const file = statSync(join(out, path), { throwIfNoEntry: false })
    return file?.isFile() && file.size === stamp.files?.[path]
  })
}

function assertPackageUnlocked(out) {
  for (const path of executables) {
    try {
      closeSync(openSync(join(out, path), 'r+'))
    } catch (error) {
      if (error.code === 'ENOENT') continue
      throw new Error(`HATT needs to replace ${path}. If HATT is open, choose Quit HATT from the tray when it is idle, then retry.`, { cause: error })
    }
  }
}

function runCargo(root, current) {
  const env = { ...process.env, HATT_READER_BUILD_INPUTS: current.reader, HATT_DESKTOP_BUILD_INPUTS: current.shell }
  const release = ['build', '--release', '--locked']
  const targets = [
    ['the HATT reader', ['--target-dir', 'target']],
    ['the HATT desktop shell', ['--manifest-path', 'desktop/Cargo.toml', '--target-dir', 'target/desktop']],
  ]
  for (const [label, args] of targets) {
    const result = spawnSync('cargo', [...release, ...args], { cwd: root, env, stdio: 'inherit' })
    if (result.error) throw result.error
    if (result.status !== 0) throw new Error(`Cargo failed to build ${label}.`)
  }
}

function stagePackage(root, nodePath, out, next, current, stamp) {
  for (const path of ['', 'runtime', 'runtime/desk', 'runtime/web']) {
    const directory = join(out, path)
    const entry = lstatSync(directory, { throwIfNoEntry: false })
    if (entry && !entry.isDirectory()) throw new Error(`Expected a directory at ${directory}.`)
  }
  const copyPaths = current.copies.map(([, path]) => path)
  const owned = new Set([stampName, runtimeManifest, buildManifest, ...copyPaths, ...Object.keys(stamp?.files ?? {})])
  if (statSync(out, { throwIfNoEntry: false })?.isDirectory()) {
    cpSync(out, next, {
      recursive: true,
      preserveTimestamps: true,
      verbatimSymlinks: true,
      filter: path => !owned.has(relative(out, path).split(sep).join('/')),
    })
  }
  const files = {}
  for (const [source, path] of current.copies) {
    const destination = join(next, path)
    mkdirSync(dirname(destination), { recursive: true })
    copyFileSync(resolve(root, source), destination)
    files[path] = statSync(destination).size
  }
  writeFileSync(join(next, runtimeManifest), '{"private":true,"type":"module"}\n')
  files[runtimeManifest] = statSync(join(next, runtimeManifest)).size
  // The app log names this commit. Reusing a package keeps the commit it was built from.
  writeFileSync(join(next, buildManifest), JSON.stringify(sourceRevision(root)) + '\n')
  files[buildManifest] = statSync(join(next, buildManifest)).size

  if (snapshot(root, nodePath).source !== current.source) {
    throw new Error('HATT build inputs changed during the build. Retry to build the latest files.')
  }
  writeFileSync(join(next, stampName), JSON.stringify({ source: current.source, files }) + '\n')
}

function publishPackage(root, nodePath, out, current, stamp) {
  const staging = mkdtempSync(join(dirname(out), 'HATT-stage-'))
  const next = join(staging, 'package')
  const previous = join(staging, 'previous')
  let previousSaved = false
  let preserveBackup = false
  try {
    stagePackage(root, nodePath, out, next, current, stamp)
    assertPackageUnlocked(out)
    try {
      renameSync(out, previous)
      previousSaved = true
    } catch (error) {
      if (error.code !== 'ENOENT') {
        throw new Error('Could not replace the HATT package. If HATT is open, choose Quit HATT from the tray when it is idle, then retry.', { cause: error })
      }
    }
    try {
      renameSync(next, out)
    } catch (error) {
      if (previousSaved) {
        try {
          renameSync(previous, out)
        } catch (restoreError) {
          preserveBackup = true
          throw new Error(`Could not restore the previous HATT package. It is still at ${previous}.`, { cause: restoreError })
        }
      }
      throw error
    }
  } finally {
    if (!preserveBackup) {
      try {
        rmSync(staging, { recursive: true, force: true, maxRetries: 3 })
      } catch (error) {
        console.warn(`Could not remove the temporary HATT package at ${staging}. ${error.message}`)
      }
    }
  }
}

export function requireDesktopPlatform() {
  if (!['win32', 'linux'].includes(process.platform)) throw new Error('The desktop package supports Windows 11 and Linux.')
}

export function prepareDesktopPackage({ root = repository, nodePath = process.execPath, force = false, build = runCargo } = {}) {
  const out = join(root, 'target', 'HATT')
  const app = join(out, 'HATT' + exe)
  const current = snapshot(root, nodePath)
  const stamp = readStamp(out)
  if (!force && packageIsFresh(out, current, stamp)) return app

  assertPackageUnlocked(out)
  console.log('Building the HATT desktop package.')
  build(root, current)
  publishPackage(root, nodePath, out, current, stamp)
  console.log(app)
  return app
}
