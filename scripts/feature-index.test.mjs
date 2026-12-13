import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

const guide = `# Guide

<!-- features:start -->

## Work board

Track requests | review findings.

### First request

\`\`\`md
### Inside a code block
\`\`\`

#### Internal detail

<!-- features:end -->

### Draft topic
`
const readme = '# Product\r\n<!-- feature-index:start -->\r\n<!-- feature-index:end -->\r\nFooter\r\n'

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'hatt-docs-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  mkdirSync(join(root, 'scripts'))
  mkdirSync(join(root, 'docs'))
  mkdirSync(join(root, '.github'))
  copyFileSync(new URL('feature-index.mjs', import.meta.url), join(root, 'scripts/feature-index.mjs'))
  const write = (name, text) => writeFileSync(join(root, name), text)
  write('README.md', readme)
  write('docs/development.md', '[Guide](guide.md#work-board)')
  write('docs/guide.md', guide)
  const read = () => readFileSync(join(root, 'README.md'), 'utf8')
  const run = (...args) => spawnSync(process.execPath, ['scripts/feature-index.mjs', ...args], { cwd: root, encoding: 'utf8' })
  return { run, read, write }
}

test('sync keeps surrounding text, skips examples and unlisted material, and scales within one area', t => {
  const { run, read, write } = fixture(t)
  const topics = Array.from({ length: 60 }, (_, n) => '### Topic ' + n).join('\n\n')
  write('docs/guide.md', guide.replace('<!-- features:end -->', topics + '\n<!-- features:end -->').replaceAll('\n', '\r\n'))
  const sync = run()
  assert.equal(sync.status, 0, sync.stderr)
  const result = read()
  assert.ok(result.startsWith('# Product\r\n<!-- feature-index:start -->\r\n'))
  assert.ok(result.endsWith('<!-- feature-index:end -->\r\nFooter\r\n'))
  assert.doesNotMatch(result, /(?<!\r)\n|Draft topic|Internal detail|Inside a code block/)
  assert.ok(result.includes('Track requests \\| review findings.'))
  assert.equal(result.match(/^\| \[Work board\]/gm)?.length, 1)
  assert.ok(result.includes('Browse 61 guide topics'))
  assert.ok(result.includes('[Topic 59](docs/guide.md#topic-59)'))
  assert.equal(run('--check').status, 0)
  assert.equal(run().status, 0)
  assert.equal(read(), result)
})

test('check detects drift without modifying the README', t => {
  const { run, read } = fixture(t)
  const check = run('--check')
  assert.equal(check.status, 1)
  assert.match(check.stderr, /Stale README/)
  assert.equal(read(), readme)
})

test('checks links in contributor files and GitHub templates before updating the README', t => {
  const { run, read, write } = fixture(t)
  write('CONTRIBUTING.md', '# Contributing\n\n[Board](docs/guide.md#work-board)')
  write('.github/pull_request_template.md', '[Guide](../CONTRIBUTING.md#contributing)')
  assert.equal(run().status, 0)
  const synced = read()
  write('.github/pull_request_template.md', '[Guide](../CONTRIBUTING.md#unknown)')
  assert.match(run('--check').stderr, /Broken local link/)
  write('.github/pull_request_template.md', '')
  write('CONTRIBUTING.md', '[Removed](old.md)')
  assert.match(run().stderr, /Broken local link/)
  assert.equal(read(), synced)
})

test('invalid inputs never overwrite the README', t => {
  const { run, read, write } = fixture(t)
  for (const [file, text, error] of [
    ['docs/guide.md', guide.replace('### First request', '### First request\n### First-request'), /Duplicate feature heading/],
    ['docs/guide.md', guide.replace('<!-- features:end -->', ''), /features markers/],
    ['docs/guide.md', guide.replace('Track requests | review findings.', ''), /Missing summary/],
    ['docs/guide.md', guide + '\n[Missing](#missing)', /Broken local link/],
    ['README.md', readme + '<!-- feature-index:start -->', /feature-index markers/],
  ]) {
    write('docs/guide.md', guide)
    write(file, text)
    const before = read()
    const result = run()
    assert.equal(result.status, 1)
    assert.match(result.stderr, error)
    assert.equal(read(), before)
  }
})
