import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import {
  copyFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { prepareDesktopPackage } from '../../desktop/package.mjs'

const exe = process.platform === 'win32' ? '.exe' : ''

function fixture(t) {
  t.mock.method(console, 'log', () => {})
  const root = mkdtempSync(join(tmpdir(), 'hatt-package-'))
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 3 }))
  const nodePath = join(root, 'node' + exe)
  const write = (path, value) => {
    const dest = join(root, path)
    mkdirSync(dirname(dest), { recursive: true })
    writeFileSync(dest, value)
  }
  const initial = [
    'node' + exe, 'package.json', 'Cargo.toml', 'Cargo.lock', 'rust-toolchain.toml', 'build.rs', 'src/main.rs',
    'desktop/Cargo.toml', 'desktop/Cargo.lock', 'desktop/src/main.rs', 'desktop/build.rs',
    'desktop/tauri.conf.json', 'desktop/package.mjs', 'desktop/icons/icon.ico',
    'web/index.html', 'web/names.js', 'desk/desktop.js', 'desk/server.js', 'desk/stop.js',
  ]
  for (const path of initial) write(path, path)
  const builds = []
  const build = (_, current) => {
    builds.push(current)
    write('target/desktop/release/hatt-desktop' + exe, current.shell)
    write('target/release/hatt' + exe, current.reader)
  }
  const prepare = options => prepareDesktopPackage({ root, nodePath, build, ...options })
  const packaged = path => join(root, 'target/HATT', path)
  const read = path => readFileSync(packaged(path), 'utf8')
  return { root, builds, build, prepare, packaged, read, write }
}

test('builds once and reuses the complete package until it needs repair or is rebuilt explicitly', t => {
  const f = fixture(t)
  f.write('target/HATT/HATT' + exe, 'legacy package')
  f.write('target/HATT/runtime/notes/local.txt', 'local file')

  assert.equal(f.prepare(), f.packaged('HATT' + exe))
  assert.equal(f.read('HATT' + exe), f.builds[0].shell)
  assert.equal(f.read('runtime/desk/desktop.js'), 'desk/desktop.js')
  assert.equal(f.read('runtime/web/names.js'), 'web/names.js')
  assert.equal(f.read('runtime/notes/local.txt'), 'local file')
  assert.throws(() => f.read('runtime/desk/server.js'), { code: 'ENOENT' })
  assert.throws(() => f.read('runtime/desk/stop.js'), { code: 'ENOENT' })

  for (const path of ['desk/test/example.test.js', 'desk/server.js', 'desk/stop.js', 'desktop/gen/schema.json', 'desktop/target/artifact', 'docs/guide.md']) {
    f.write(path, 'unrelated change')
  }
  f.prepare()
  assert.equal(f.builds.length, 1)

  rmSync(f.packaged('runtime/desk/desktop.js'))
  f.prepare()
  assert.equal(f.builds.length, 2)
  assert.equal(f.read('runtime/desk/desktop.js'), 'desk/desktop.js')

  f.prepare({ force: true })
  assert.equal(f.builds.length, 3)
  assert.equal(f.read('runtime/notes/local.txt'), 'local file')
})

test('refreshes same-timestamp edits and follows additions, removals and build inputs', t => {
  const f = fixture(t)
  f.prepare()
  const worker = join(f.root, 'desk/desktop.js')
  const { atime, mtime } = statSync(worker)
  f.write('desk/desktop.js', 'Desk/desktop.js')
  utimesSync(worker, atime, mtime)
  f.write('desk/helper.js', 'new module')
  f.prepare()
  assert.equal(f.read('runtime/desk/desktop.js'), 'Desk/desktop.js')
  assert.equal(f.read('runtime/desk/helper.js'), 'new module')
  assert.equal(f.builds[1].shell, f.builds[0].shell)
  assert.equal(f.builds[1].reader, f.builds[0].reader)

  rmSync(join(f.root, 'desk/helper.js'))
  f.write('web/assets/image.png', 'new frontend asset')
  f.prepare()
  assert.notEqual(f.builds[2].shell, f.builds[1].shell)
  assert.equal(f.builds[2].reader, f.builds[1].reader)
  assert.throws(() => f.read('runtime/desk/helper.js'), { code: 'ENOENT' })

  for (const [path, digest] of [
    ['web/index.html', 'shell'], ['desktop/src/main.rs', 'shell'], ['desktop/icons/icon.ico', 'shell'],
    ['desktop/tauri.conf.json', 'shell'], ['desktop/Cargo.lock', 'shell'], ['Cargo.lock', 'reader'],
    ['src/nested/module.rs', 'reader'], ['rust-toolchain.toml', 'shell'],
  ]) {
    const previous = f.builds.at(-1)
    f.write(path, 'new content')
    f.prepare()
    assert.notEqual(f.builds.at(-1)[digest], previous[digest], path)
  }
  assert.notEqual(f.builds.at(-1).reader, f.builds.at(-2).reader)
  const previous = f.builds.at(-1)
  f.write('desktop/package.mjs', 'new packager')
  f.prepare()
  assert.notEqual(f.builds.at(-1).source, previous.source)
  assert.equal(f.builds.at(-1).reader, previous.reader)
  assert.equal(f.builds.at(-1).shell, previous.shell)
})

test('leaves the old package and stamp in place after build or staging failures', t => {
  const f = fixture(t)
  f.prepare()
  const app = f.read('HATT' + exe)
  const stamp = f.read('package-stamp.json')
  f.write('web/index.html', 'updated web')
  assert.throws(() => f.prepare({ build: () => { throw new Error('Cargo failed') } }), /Cargo failed/)
  assert.throws(() => f.prepare({ build: (root, current) => {
    f.build(root, current)
    rmSync(join(root, 'target/release/hatt' + exe))
  } }), { code: 'ENOENT' })
  assert.throws(() => f.prepare({ build: (root, current) => {
    f.build(root, current)
    f.write('web/index.html', 'changed while building')
  } }), /inputs changed during the build/)

  assert.equal(f.read('HATT' + exe), app)
  assert.equal(f.read('package-stamp.json'), stamp)
  assert.equal(readdirSync(join(f.root, 'target')).some(name => name.startsWith('HATT-stage-')), false)
  f.prepare()
  assert.notEqual(f.read('HATT' + exe), app)
})

test('refuses to write package files through a linked runtime directory', t => {
  const f = fixture(t)
  f.write('outside/desk/desktop.js', 'local file')
  f.write('target/HATT/HATT' + exe, 'legacy package')
  try {
    symlinkSync(join(f.root, 'outside'), f.packaged('runtime'), process.platform === 'win32' ? 'junction' : 'dir')
  } catch (error) {
    if (error.code !== 'EPERM') throw error
    t.skip('The test environment does not allow creating directory links.')
    return
  }

  assert.throws(() => f.prepare(), /Expected a directory/)
  assert.equal(readFileSync(join(f.root, 'outside/desk/desktop.js'), 'utf8'), 'local file')
  assert.equal(f.read('HATT' + exe), 'legacy package')
})

test('reuses a fresh running package and blocks a stale replacement until quit', {
  skip: !['win32', 'linux'].includes(process.platform),
  timeout: 15000,
}, async t => {
  const f = fixture(t)
  f.prepare({ build: (root, current) => {
    f.build(root, current)
    copyFileSync(process.execPath, join(root, 'target/desktop/release/hatt-desktop' + exe))
  } })
  const stamp = f.read('package-stamp.json')
  const child = spawn(f.packaged('HATT' + exe), ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore', windowsHide: true })
  const exited = once(child, 'exit')
  try {
    await once(child, 'spawn')
    f.prepare()
    f.write('desk/desktop.js', 'updated worker')
    assert.throws(() => f.prepare(), /choose Quit HATT from the tray/)
    assert.equal(f.builds.length, 1)
    assert.equal(f.read('package-stamp.json'), stamp)
    assert.equal(f.read('runtime/desk/desktop.js'), 'desk/desktop.js')
  } finally {
    child.kill()
    await exited
  }
  f.prepare()
  assert.equal(f.read('runtime/desk/desktop.js'), 'updated worker')
})
