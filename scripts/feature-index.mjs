import { existsSync, globSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../', import.meta.url))
const readmePath = resolve(root, 'README.md')
const guidePath = resolve(root, 'docs/guide.md')
const read = path => readFileSync(path, 'utf8')
const slug = title => title.toLowerCase().replace(/[^\p{L}\p{N}_ -]/gu, '').replaceAll(' ', '-')

// Work with the original offsets so editing the index preserves all surrounding text.
function region(text, name) {
  const markers = [...text.matchAll(new RegExp('^<!-- ' + name + ':(start|end) -->$', 'gm'))]
  if (markers.length !== 2 || markers[0][1] !== 'start' || markers[1][1] !== 'end') {
    throw new Error('Expected exactly one ordered pair of ' + name + ' markers')
  }
  return [markers[0].index + markers[0][0].length, markers[1].index]
}

function prose(text) {
  return text.replace(/^(`{3,}|~{3,}).*?^\1[ \t]*$/gms, '')
}

function directory(guide) {
  const [start, end] = region(guide, 'features')
  const body = prose(guide.slice(start, end)).replaceAll('\r\n', '\n')
  const areas = []
  const seen = new Set()
  const link = title => '[' + title + '](docs/guide.md#' + slug(title) + ')'
  for (const match of body.matchAll(/^(#{2,3}) (.+)$/gm)) {
    const title = match[2].trim()
    if (!/^[\p{L}\p{N}]+([ -][\p{L}\p{N}]+)*$/u.test(title)) {
      throw new Error('Use plain words in the feature heading “' + title + '”')
    }
    if (seen.has(slug(title))) throw new Error('Duplicate feature heading “' + title + '”')
    seen.add(slug(title))
    if (match[1] === '##') {
      const summary = body.slice(match.index + match[0].length).trimStart().split(/\n\s*\n/, 1)[0]
      if (!summary || summary.startsWith('#')) throw new Error('Missing summary for ' + title)
      areas.push({ title, summary: summary.replaceAll('\n', ' ').replaceAll('|', '\\|'), topics: [] })
    } else {
      if (!areas.length) throw new Error('Missing feature area before ' + title)
      areas.at(-1).topics.push(link(title))
    }
  }
  if (!areas.length || areas.some(area => !area.topics.length)) throw new Error('Each feature area needs guide topics')
  const count = areas.reduce((n, area) => n + area.topics.length, 0)
  return [
    '| Area | What you can do |',
    '| --- | --- |',
    ...areas.map(area => '| ' + link(area.title) + ' | ' + area.summary + ' |'),
    '',
    '<details>',
    '<summary>Browse ' + count + ' guide topics</summary>',
    '',
    ...areas.map(area => '- **' + area.title + '** · ' + area.topics.join(' · ')),
    '',
    '</details>',
  ].join('\n')
}

function checkLinks(files) {
  const ids = new Map()
  for (const [path, text] of files) {
    const headings = new Set()
    for (const [, title] of prose(text).matchAll(/^#{1,6} (.+)$/gm)) {
      const id = slug(title.trim())
      if (headings.has(id)) throw new Error('Duplicate heading #' + id + ' in ' + path)
      headings.add(id)
    }
    ids.set(path, headings)
  }
  for (const [path, text] of files) {
    for (const [, href] of prose(text).matchAll(/\]\(([^\s)]+)\)/g)) {
      if (/^[a-z]+:/i.test(href)) continue
      const [relative, hash] = href.split('#')
      const target = relative ? resolve(dirname(path), decodeURIComponent(relative)) : path
      if (!existsSync(target) || (hash && !ids.get(target)?.has(decodeURIComponent(hash)))) {
        throw new Error('Broken local link in ' + path + ' → ' + href)
      }
    }
  }
}

const readme = read(readmePath)
const guide = read(guidePath)
const [start, end] = region(readme, 'feature-index')
const eol = readme.includes('\r\n') ? '\r\n' : '\n'
const block = ['','',directory(guide),'',''].join('\n').replaceAll('\n', eol)
const updated = readme.slice(0, start) + block + readme.slice(end)
const files = new Map([[readmePath, updated], [guidePath, guide]])
for (const name of globSync(['*.md', 'docs/**/*.md', '.github/**/*.md'], { cwd: root })) {
  const path = resolve(root, name)
  if (!files.has(path)) files.set(path, read(path))
}
checkLinks(files)

if (updated !== readme) {
  if (process.argv.includes('--check')) throw new Error('Stale README feature index. Run npm run docs:sync')
  writeFileSync(readmePath, updated)
  console.log('Updated the README feature index')
} else {
  console.log('README feature index and local links are current')
}
