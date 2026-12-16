import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { root, windows, run, git, revision, string, requireThat } from './process.js'

// Cargo builds into CARGO_TARGET_DIR when it is set, as it is in a sandboxed check.
const binary = process.env.HATT_CLI || path.join(path.resolve(root, process.env.CARGO_TARGET_DIR || 'target'), 'debug', windows ? 'hatt.exe' : 'hatt')
export class History {
  constructor(home) {
    this.home = home
    this.store = path.join(home, 'history')
  }
  cli(...args) { return run(root, binary, ['--state-dir', this.store, ...args], { max: 8 * 2 ** 20 }) }
  async temporary(fn) {
    const dir = mkdtempSync(path.join(this.home, 'export-'))
    try { return await fn(path.join(dir, 'data.json')) }
    finally { rmSync(dir, { recursive: true, force: true }) }
  }
  async read(p) {
    const status = await this.cli('status', '--repo', p.path)
    if (status.includes('No hatt state for this checkout yet.')) {
      return { briefs: [], questions: [], checkout: { checkpoint: null } }
    }
    return this.temporary(async file => {
      await this.cli('export', '--repo', p.path, '--out', file)
      const data = JSON.parse(readFileSync(file, 'utf8'))
      for (const q of data.questions.filter(x => x.status === 'open')) {
        q.unavailable = status.split('\n').filter(line => line.trim().endsWith('[unavailable]') &&
          q.anchors.some(a => line.includes(a.path) && line.includes(a.commit.slice(0, 8))))
      }
      return data
    })
  }
  async brief(p, id) {
    const data = await this.read(p)
    const b = data.briefs.find(b => b.id === id)
    requireThat(b, 'Brief does not belong to the selected checkout.')
    return b
  }
  async create(p, { base, head = 'HEAD' }, draft) {
    const args = ['catch-up', '--repo', p.path, '--head', string(head, 256)]
    if (base) args.push('--base', string(base, 256))
    const report = draft ? await this.temporary(file => {
      writeFileSync(file, JSON.stringify(draft))
      return this.cli(...args, '--draft', file)
    }) : await this.cli(...args)
    return report.match(/^brief\s+(\w+)/m)[1]
  }
  async record(p, action, input) {
    if (action === 'resolve') {
      const data = await this.read(p)
      requireThat(data.questions.some(q => q.id === input.question), 'Question missing.')
      return this.cli('question', 'resolve', '--id', input.question, '--note', string(input.text))
    }
    const b = await this.brief(p, input.brief)
    const group = b.groups.find(g => g.id === input.group)
    requireThat(group, 'Group missing.')
    const args = ['--brief', b.id, '--group', group.id]
    if (action === 'mark') return this.cli('mark', ...args, '--understood',
      ...(input.accept === true ? ['--accept-limits'] : []))
    return this.cli('question', 'add', ...args, '--text', string(input.text),
      ...(input.anchor ? ['--anchor', string(input.anchor, 1500)] : []))
  }
}

export async function commits(p, query = '') {
  const raw = await git(p.path, ['log', '--no-color', '-n', '60', '--format=%H%x00%P%x00%as%x00%s',
    ...(query ? ['--fixed-strings', '-i', '--grep=' + string(query, 200)] : []), 'HEAD', '--'])
  return raw ? raw.split('\n').map(line => {
    const [head, parents, date, title] = line.split('\0')
    return { head, base: parents.split(' ')[0], date, title }
  }) : []
}

export async function pullRequest(p, number) {
  requireThat(/^[1-9]\d{0,8}$/.test(number), 'Enter a pull request number.')
  const data = JSON.parse(await run(p.path, 'gh', ['pr', 'view', String(number),
    '--json', 'state,mergeCommit,title,commits']))
  requireThat(data.state === 'MERGED' && data.mergeCommit?.oid, 'Select a merged pull request.')
  const head = await revision(p.path, data.mergeCommit.oid)
  const parents = (await git(p.path, ['show', '-s', '--format=%P', head])).split(' ')
  // A multi-commit linear landing can be a squash or a rebase. Do not guess the first parent.
  const ambiguous = parents.length === 1 && data.commits?.length > 1
  return { head, base: ambiguous ? '' : parents[0], title: data.title, ambiguous }
}
