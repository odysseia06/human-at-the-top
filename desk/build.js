import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { root } from './process.js'

const commitId = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/

// Packages carry the commit they were built from. A source checkout asks Git.
export function buildInfo(dir = root) {
  try {
    const { commit, dirty } = JSON.parse(readFileSync(path.join(dir, 'build.json'), 'utf8'))
    return { packaged: true, commit: commitId.test(commit) ? commit : null, dirty: typeof dirty === 'boolean' ? dirty : null }
  } catch (error) {
    if (error.code !== 'ENOENT') return { packaged: true, commit: null, dirty: null }
  }
  return { packaged: false, ...sourceRevision(dir) }
}

export function sourceRevision(dir) {
  const ask = (...args) => {
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key)))
    const result = spawnSync('git', ['-c', 'core.fsmonitor=false', ...args],
      { cwd: dir, env: { ...env, GIT_OPTIONAL_LOCKS: '0' }, encoding: 'utf8', windowsHide: true, timeout: 5000 })
    return result.status === 0 ? result.stdout.trim() : null
  }
  const commit = ask('rev-parse', 'HEAD')
  // A source archive inside another repository must not borrow that repository's commit.
  if (!commitId.test(commit || '') || ask('rev-parse', '--show-prefix') !== '') return { commit: null, dirty: null }
  const status = ask('status', '--porcelain', '--untracked-files=normal')
  return { commit, dirty: status === null ? null : status !== '' }
}
