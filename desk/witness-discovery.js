import { createHash } from 'node:crypto'
import { posix } from 'node:path'
import {rustAttribute,rustCfgValue,rustFunction,rustMeta,rustTestControl,rustTokens} from './witness-rust-source.js'

const jsExtension = /\.[cm]?[jt]sx?$/i
const jsTestPath = /(?:^|\/)(?:__tests__|tests?|specs?)\/|(?:^|[./_-])(?:tests?|spec)\.[cm]?[jt]sx?$/i
const jsFrameworks = new Map([
  ['node:test','node'], ['vitest','vitest'], ['@jest/globals','jest'],
  ['@playwright/test','playwright'], ['bun:test','bun'], ['mocha','mocha'],
])
const testCalls = new Set(['test','it','specify'])
const suiteCalls = new Set(['describe','suite','context'])
const testModifiers = new Set(['only','skip','todo','failing','concurrent','serial','sequential','skipIf','runIf','each','for'])
const unsupported = new Set(['playwright','bun','mocha'])
const opening = new Map([['(',')'], ['[',']'], ['{','}']])
const closing = new Set(opening.values())
const escapeChars = { n:'\n',r:'\r',t:'\t',b:'\b',v:'\v',f:'\f',0:'\0' }
const maxFile = 512 * 1024
const maxTests = 5_000
const maxWarnings = 20

export function discoverTests(sources) {
  const tests = []
  const warnings = new Set()
  const warn = message => {
    if (warnings.size < maxWarnings) warnings.add(message)
    else warnings.add('Additional discovery warnings were omitted.')
  }
  const context = {sources, cache:new Map(), symbols:new Map(), config:new Map(), warn}
  const paths = [...sources.keys()].sort()
  const jsConfigs = new Map()
  for (const path of paths) {
    const framework = /^(vitest|jest)\.config\.[cm]?[jt]s$/.exec(posix.basename(path))?.[1]
    if (framework) {
      const dir = posix.dirname(path)
      const frameworks = jsConfigs.get(dir) || new Set()
      frameworks.add(framework)
      jsConfigs.set(dir,frameworks)
    }
  }
  context.jsConfigs = jsConfigs
  const rust = rustIndex(context,paths)

  for (const path of paths) {
    if (tests.length >= maxTests) {
      warn(`Discovery stopped after ${maxTests.toLocaleString('en-US')} tests.`)
      break
    }
    const source = sources.get(path)
    if (typeof source !== 'string' || source.includes('\0')) continue
    const language = classify(path,source)
    if (!language) continue
    if (source.length > maxFile) {
      warn(`Skipped ${path} because it exceeds the static discovery size limit.`)
      continue
    }
    const file = read(context,path,language)
    if (!file) continue
    const cases = language === 'js' ? discoverJs(context,file)
      : language === 'python' ? discoverPython(context,file)
      : language === 'rust' ? discoverRust(context,file,rust) : discoverGo(context,file)
    for (const test of cases) tests.push(test)
    if (tests.length > maxTests) warn(`Discovery stopped after ${maxTests.toLocaleString('en-US')} tests.`)
  }

  const duplicates = new Map()
  for (const test of tests) {
    if (!test.selector) continue
    const scope = test.framework === 'go' ? posix.dirname(test.path) : test.rustTargetPath || test.path
    const key = JSON.stringify([test.framework,scope,test.selector])
    const previous = duplicates.get(key)
    if (previous) {
      const duplicate = 'More than one declaration has this exact test selector.'
      previous.reason ||= duplicate
      test.reason ||= duplicate
    } else duplicates.set(key,test)
  }
  return {tests:tests.slice(0,maxTests),warnings:[...warnings],rustTestFiles:rust.testOnly}
}

function classify(path,source) {
  if (jsExtension.test(path) && !/\.d\.[cm]?ts$/i.test(path)
      && (jsTestPath.test(path) || /['"](?:node:test|vitest|@jest\/globals|@playwright\/test|bun:test|mocha)['"]/.test(source))) return 'js'
  if (path.endsWith('.py') && /(?:^|\/)(?:test_[^/]*|[^/]*_test|tests)\.py$/.test(path)) return 'python'
  if (path.endsWith('.rs') && source.includes('#')) return 'rust'
  if (path.endsWith('_test.go')) return 'go'
  return ''
}

function read(context,path,language) {
  if (context.cache.has(path)) return context.cache.get(path)
  const source = context.sources.get(path)
  if (typeof source !== 'string' || source.length > maxFile || source.includes('\0')) return null
  const lines = source.split(/\r?\n/)
  if (language === 'rust') {
    const tokens = rustTokens(source)
    if (!tokens) {
      context.warn(`Could not statically read the Rust delimiters and literals in ${path}.`)
      context.cache.set(path,null)
      return null
    }
    const file = {path,source,lines,tokens}
    context.cache.set(path,file)
    return file
  }
  const tokens = tokenize(source,language,/\.[jt]sx$/i.test(path))
  const stack = []
  let incomplete = false
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i]
    token.depth = stack.length
    if (token.kind !== 'punct') continue
    if (opening.has(token.value)) stack.push(i)
    else if (closing.has(token.value)) {
      const index = stack.pop()
      if (opening.get(tokens[index]?.value) === token.value) {
        tokens[index].pair = i
        token.pair = index
      } else incomplete = true
    }
  }
  if (incomplete || stack.length) context.warn(`Some declarations in ${path} may be incomplete because delimiters are unbalanced.`)
  const file = {path,source,lines,tokens}
  context.cache.set(path,file)
  return file
}

function quotedEnd(source,start,quote,triple = false) {
  const delimiter = triple ? quote.repeat(3) : quote
  let at = start + delimiter.length
  while (at < source.length) {
    if (source[at] === '\\') at += 2
    else if (source.startsWith(delimiter,at)) return at + delimiter.length
    else at++
  }
  return source.length
}

function staticString(value) {
  if (value.length < 2 || value[0] !== value.at(-1)) return ''
  return value.slice(1,-1).replace(/\\(?:u\{([0-9a-fA-F]{1,6})\}|u([0-9a-fA-F]{4})|x([0-9a-fA-F]{2})|(\r?\n|[\s\S]))/g,
    (_,codePoint,unicode,hex,char) => {
      if (char !== undefined) return char.endsWith('\n') ? '' : (escapeChars[char] ?? char)
      const point = Number.parseInt(codePoint || unicode || hex,16)
      return point <= 0x10ffff ? String.fromCodePoint(point) : '\ufffd'
    })
}

function blockCommentEnd(source,start) {
  const end = source.indexOf('*/',start + 2)
  return end < 0 ? source.length : end + 2
}

function templateEnd(source,start,level = 0) {
  let dynamic = false
  let at = start + 1
  while (at < source.length) {
    if (source[at] === '\\') { at += 2; continue }
    if (source[at] === '`') return {end:at + 1,dynamic}
    if (!source.startsWith('${',at)) { at++; continue }
    dynamic = true
    if (level >= 24) return {end:source.length,dynamic}
    at += 2
    let depth = 1
    while (depth && at < source.length) {
      const char = source[at]
      if (char === '"' || char === "'") at = quotedEnd(source,at,char)
      else if (char === '`') at = templateEnd(source,at,level + 1).end
      else if (source.startsWith('/*',at)) at = blockCommentEnd(source,at)
      else if (source.startsWith('//',at)) {
        const newline = source.indexOf('\n',at + 2)
        at = newline < 0 ? source.length : newline
      } else {
        if (char === '{') depth++
        if (char === '}') depth--
        at++
      }
    }
  }
  return {end:source.length,dynamic:true}
}

function regexEnd(source,start) {
  let inClass = false
  for (let at = start + 1; at < source.length; at++) {
    const char = source[at]
    if (char === '\n' || char === '\r') break
    if (char === '\\') { at++; continue }
    if (char === '[') inClass = true
    if (char === ']') inClass = false
    if (char === '/' && !inClass) {
      while (/[a-z]/i.test(source[at + 1] || '')) at++
      return at + 1
    }
  }
  return start
}

function jsxEnd(source,start,closers) {
  const names = []
  // Generics and comparisons can begin with the same tokens as JSX. Limit a
  // speculative scan to keep repeated ambiguous openings inexpensive.
  const limit = Math.min(source.length,start + 12_000)
  const expressionEnd = start => {
    let depth = 1
    for (let at = start + 1; at < limit; at++) {
      const char = source[at]
      if (char === '"' || char === "'") at = quotedEnd(source,at,char) - 1
      else if (char === '`') at = templateEnd(source,at).end - 1
      else if (source.startsWith('/*',at)) at = blockCommentEnd(source,at) - 1
      else if (source.startsWith('//',at)) {
        at = source.indexOf('\n',at + 2)
        if (at < 0) return limit
      } else if (char === '{') depth++
      else if (char === '}' && --depth === 0) return at + 1
    }
    return limit
  }
  for (let at = start; at < limit;) {
    const char = source[at]
    if (char === '{') { at = expressionEnd(at); continue }
    if (char !== '<') { at++; continue }
    const close = source[at + 1] === '/'
    const begin = at + (close ? 2 : 1)
    const name = /^(?:[a-zA-Z][\w.:\-]*|(?=>))/.exec(source.slice(begin,begin + 256))?.[0]
    if (name === undefined) { if (!names.length) return start; at++; continue }
    at = begin + name.length
    if (close) {
      while (/\s/.test(source[at] || '')) at++
      if (source[at++] !== '>' || names.pop() !== name) return start
    } else {
      while (at < limit && source[at] !== '>') {
        const part = source[at]
        if (part === '"' || part === "'") at = quotedEnd(source,at,part)
        else if (part === '{') at = expressionEnd(at)
        else if (part === '<' || part === ';' || part === ',') return start
        else at++
      }
      if (source[at - 1] !== '/') {
        if (!names.length) {
          const positions = closers.get(name)
          if (!positions) return start
          let first = 0
          let last = positions.length
          while (first < last) {
            const mid = Math.floor((first + last) / 2)
            if (positions[mid] < at) first = mid + 1
            else last = mid
          }
          if ((positions[first] ?? Infinity) >= limit) return start
        }
        names.push(name)
      }
      at++
    }
    if (!names.length && at <= limit) return at
  }
  return start
}

function tokenize(source,language,jsx) {
  const tokens = []
  const jsxClosers = new Map()
  if (jsx) {
    for (const tag of source.matchAll(/<\/(?:([a-zA-Z][\w.:\-]{0,255})\s*|)>/g)) {
      const name = tag[1] || ''
      if (!jsxClosers.has(name)) jsxClosers.set(name,[])
      jsxClosers.get(name).push(tag.index)
    }
  }
  const python = language === 'python'
  let line = 1
  let lineStart = 0
  const advance = (start,end) => {
    for (let at = start; at < end; at++) {
      if (source[at] === '\n') { line++; lineStart = at + 1 }
    }
  }
  for (let at = 0; at < source.length;) {
    const char = source[at]
    let end = at + 1
    if (/\s/.test(char)) { advance(at,end); at = end; continue }
    if ((!python && source.startsWith('//',at)) || (python && char === '#') || (at === 0 && source.startsWith('#!',at))) {
      const newline = source.indexOf('\n',at + 1)
      at = newline < 0 ? source.length : newline
      continue
    }
    if (!python && source.startsWith('/*',at)) {
      end = blockCommentEnd(source,at)
      advance(at,end)
      at = end
      continue
    }

    let kind = 'punct'
    let value = char
    const previous = tokens.at(-1)?.value
    const jsxLiteralEnd = jsx && char === '<' && /^[a-zA-Z>]/.test(source[end] || '')
      && (previous === undefined || /^(?:[([{=,:;!?]|=>|return)$/.test(previous)) ? jsxEnd(source,at,jsxClosers) : at
    if (jsxLiteralEnd > at) {
      end = jsxLiteralEnd
      kind = 'literal'
      value = ''
    } else if (char === '"' || char === "'") {
      const triple = python && source.startsWith(char.repeat(3),at)
      end = quotedEnd(source,at,char,triple)
      kind = 'string'
      value = triple ? '' : staticString(source.slice(at,end))
    } else if (char === '`' && language === 'js') {
      const template = templateEnd(source,at)
      end = template.end
      kind = template.dynamic ? 'literal' : 'string'
      value = template.dynamic ? '' : staticString(source.slice(at,end))
    } else if (char === '`' && language === 'go') {
      const close = source.indexOf('`',at + 1)
      end = close < 0 ? source.length : close + 1
      kind = 'string'
      value = ''
    } else if (char === '/' && language === 'js'
        && (previous === undefined || /^(?:[([{=,:;!?~&|+*%^<>-]|=>|return|case|throw|yield)$/.test(previous))
        && regexEnd(source,at) > at) {
      end = regexEnd(source,at)
      kind = 'literal'
      value = ''
    } else if (/[a-zA-Z_$\u0080-\uffff]/.test(char)) {
      while (/[a-zA-Z_$0-9\u0080-\uffff]/.test(source[end] || '')) end++
      kind = 'word'
      value = source.slice(at,end)
    } else if (source.startsWith('=>',at) || source.startsWith('::',at) || source.startsWith('?.',at)) {
      end++
      value = source.slice(at,end)
    }
    const startLine = line
    const column = at - lineStart
    advance(at,end)
    tokens.push({kind,value,line:startLine,endLine:line,column,start:at,end,template:char === '`'})
    at = end
  }
  return tokens
}

function caseRecord(file,token,end,name,ancestors,framework,selector,reason,assertions,sources) {
  const id = createHash('sha256')
    .update(JSON.stringify([framework,file.path,name,ancestors,token.line,token.column]))
    .digest('hex').slice(0,24)
  return {
    id,path:file.path,line:token.line,endLine:end.endLine,name,suite:ancestors.join(' > '),ancestors,
    framework,selector,assertions,sources,...(reason ? {reason} : {}),
  }
}

function scopedDirectories(path) {
  const result = []
  for (let dir = posix.dirname(path); dir !== '.'; dir = posix.dirname(dir)) result.push(dir)
  return [...result,'.']
}

function relativeFile(context,path,request,extensions) {
  const base = posix.normalize(posix.join(posix.dirname(path),request))
  if (base === '..' || base.startsWith('../') || base.startsWith('/')) return ''
  const choices = [base]
  if (base.endsWith('.js')) choices.push(...extensions.map(ext => `${base.slice(0,-3)}${ext}`))
  choices.push(...extensions.map(ext => base + ext),...extensions.map(ext => `${base}/index${ext}`))
  return choices.find(choice => context.sources.has(choice)) || ''
}

function packageConfig(context,path) {
  if (!context.config.has(path)) {
    let config = null
    const source = context.sources.get(path)
    if (typeof source === 'string' && source.length <= maxFile) {
      try { config = JSON.parse(source) }
      catch { context.warn(`Could not read framework settings from ${path}.`) }
    }
    context.config.set(path,config)
  }
  return context.config.get(path)
}

function globalJsFramework(context,path) {
  for (const dir of scopedDirectories(path)) {
    const frameworks = new Set(context.jsConfigs.get(dir))
    const manifest = packageConfig(context,posix.join(dir,'package.json'))
    for (const framework of ['vitest','jest']) {
      if (manifest?.dependencies?.[framework] || manifest?.devDependencies?.[framework] || manifest?.[framework]) frameworks.add(framework)
    }
    if (frameworks.size) return frameworks.size === 1 ? [...frameworks][0] : 'ambiguous'
  }
  return ''
}

function namedBindings(tokens,start,end,rename) {
  const result = []
  for (let i = start; i < end; i++) {
    if (tokens[i].kind !== 'word') continue
    const exported = tokens[i].value
    if (tokens[i + 1]?.value === rename && tokens[i + 2]?.kind === 'word') {
      result.push([tokens[i + 2].value,exported])
      i += 2
    } else result.push([exported,exported])
  }
  return result
}

function jsImports(file) {
  const bindings = new Map()
  const tokens = file.tokens
  const add = (token,entries) => {
    for (const [local,imported] of entries) bindings.set(local,{request:token.value,imported,line:token.line})
  }
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i]
    if (token.value === 'import' && token.kind === 'word' && token.depth === 0) {
      const next = tokens[i + 1]
      if (!next || next.kind === 'string' || ['(','?','.','type'].includes(next.value)) continue
      const entries = []
      let j = i + 1
      if (tokens[j]?.kind === 'word') entries.push([tokens[j++].value,'default'])
      if (tokens[j]?.value === ',') j++
      if (tokens[j]?.value === '*' && tokens[j + 1]?.value === 'as') {
        entries.push([tokens[j + 2]?.value,'*'])
        j += 3
      } else if (tokens[j]?.value === '{' && tokens[j].pair !== undefined) {
        entries.push(...namedBindings(tokens,j + 1,tokens[j].pair,'as'))
        j = tokens[j].pair + 1
      }
      if (tokens[j]?.value === 'from' && tokens[j + 1]?.kind === 'string') add(tokens[j + 1],entries)
    }
    if (token.kind !== 'word' || token.value !== 'require' || token.depth !== 0 || tokens[i - 1]?.value !== '='
        || tokens[i + 1]?.value !== '(' || tokens[i + 2]?.kind !== 'string' || tokens[i + 3]?.value !== ')') continue
    const lhs = tokens[i - 2]
    if (lhs?.kind === 'word' && ['const','let','var'].includes(tokens[i - 3]?.value)) {
      const member = tokens[i + 4]?.value === '.' && tokens[i + 5]?.kind === 'word' ? tokens[i + 5].value : '*'
      add(tokens[i + 2],[[lhs.value,member]])
    } else if (lhs?.value === '}' && lhs.pair !== undefined && ['const','let','var'].includes(tokens[lhs.pair - 1]?.value)) {
      add(tokens[i + 2],namedBindings(tokens,lhs.pair + 1,i - 2,':'))
    }
  }
  return bindings
}

function jsRegistration(tokens,index,bindings,framework,contextName) {
  const token = tokens[index]
  if (token.kind !== 'word' || ['.','?.','as','function','new'].includes(tokens[index - 1]?.value)) return null
  const binding = bindings.get(token.value)
  let actualFramework = binding ? jsFrameworks.get(binding.request) : framework
  let name = binding?.imported || token.value
  let at = index + 1
  if (name === 'default' || name === '*') {
    if (tokens[at]?.value === '.' && (testCalls.has(tokens[at + 1]?.value) || suiteCalls.has(tokens[at + 1]?.value))) {
      name = tokens[at + 1].value
      at += 2
    } else if (binding?.request === 'node:test') name = 'test'
  }
  let subtest = false
  if (!binding && token.value === contextName && tokens[at]?.value === '.' && tokens[at + 1]?.value === 'test') {
    actualFramework = 'node'
    name = 'test'
    at += 2
    subtest = true
  }
  if (!actualFramework || (!testCalls.has(name) && !suiteCalls.has(name))) return null
  const modifiers = []
  while (tokens[at]?.value === '.' && testModifiers.has(tokens[at + 1]?.value)) {
    const modifier = tokens[at + 1].value
    modifiers.push(modifier)
    at += 2
    if (['each','for','skipIf','runIf'].includes(modifier) && tokens[at]?.value === '(' && tokens[at].pair !== undefined) at = tokens[at].pair + 1
    else if (['each','for'].includes(modifier) && tokens[at]?.template) at++
  }
  if (tokens[at]?.value !== '(' || tokens[at].pair === undefined) return null
  const end = tokens[at].pair
  if (['{',':'].includes(tokens[end + 1]?.value)) return null
  const title = tokens[at + 1]
  const following = tokens[at + 2]?.value
  const literal = title?.kind === 'string' && (following === ')' || following === ',')
  let bodyStart,bodyEnd,callbackArgument
  for (let i = at + 1; i < end; i++) {
    const part = tokens[i]
    if (part.value === '=>' && part.depth === tokens[at].depth + 1) {
      bodyStart = i + 1
      bodyEnd = tokens[bodyStart]?.value === '{' ? tokens[bodyStart].pair : end
      const parameter = tokens[i - 1].value === ')' ? tokens[tokens[i - 1].pair + 1] : tokens[i - 1]
      if (parameter?.kind === 'word') callbackArgument = parameter.value
      break
    }
    if (part.value === 'function' && part.kind === 'word' && part.depth === tokens[at].depth + 1) {
      for (let j = i + 1; j < end; j++) {
        if (tokens[j].value === '(' && tokens[j].depth === part.depth && tokens[j + 1]?.kind === 'word') callbackArgument = tokens[j + 1].value
        if (tokens[j].value === '{' && tokens[j].depth === part.depth) {
          bodyStart = j
          bodyEnd = tokens[j].pair
          break
        }
      }
      break
    }
    if (part.pair > i) i = part.pair
  }
  let reason = ''
  if (actualFramework === 'ambiguous') reason = 'This file has more than one possible test framework.'
  else if (unsupported.has(actualFramework)) reason = `Selected execution is unavailable for ${actualFramework}.`
  else if (modifiers.some(modifier => modifier === 'skip' || modifier === 'todo')) reason = 'This declaration is skipped or marked todo.'
  else if (modifiers.some(modifier => ['each','for','skipIf','runIf'].includes(modifier))) reason = 'This declaration is parameterized or conditional.'
  else if (!literal) reason = 'The test title is computed at runtime.'
  else if (!title.value || /[\r\n\0]/.test(title.value)) reason = 'The test title cannot be selected unambiguously.'
  else if (bodyStart === undefined || bodyEnd === undefined) reason = 'The test body could not be located statically.'
  else if (subtest) reason = 'Selecting this subtest requires executing its parent test.'
  else if (tokens[at + 2]?.value === ',' && tokens[at + 3]?.value === '{') {
    const option = tokens[at + 3]
    for (let j = at + 4; j < option.pair; j++) {
      if (tokens[j].depth === option.depth + 1 && ['skip','todo'].includes(tokens[j].value)
          && tokens[j + 1]?.value === ':' && tokens[j + 2]?.value !== 'false') {
        reason = 'This declaration is skipped, conditional or marked todo.'
        break
      }
    }
  }
  return {suite:suiteCalls.has(name),title:literal && title.value ? title.value : '(dynamic title)',
    literal,bodyStart,bodyEnd,end,framework:actualFramework,reason,subtest,callbackArgument}
}

function discoverJs(context,file) {
  const bindings = jsImports(file)
  const detected = new Set([...bindings.values()].map(binding => jsFrameworks.get(binding.request)).filter(Boolean))
  const globalFramework = globalJsFramework(context,file.path)
  // Node supplies no test globals. The fallback enables a Node context's t.test only.
  const framework = detected.size > 1 ? 'ambiguous'
    : globalFramework || (detected.has('node') && 'node') || (detected.has('playwright') && 'playwright') || ''
  const cases = []
  const pending = []
  const parents = []
  const {tokens} = file
  const assertRoots = new Set(['assert','expect','expectTypeOf','assertType'])
  for (const [local,{request,imported}] of bindings) {
    if (/^(?:node:)?assert(?:\/strict)?$/.test(request) || /^(?:expect|chai)$/.test(request)
        || ['assert','expect','expectTypeOf','assertType'].includes(imported)) assertRoots.add(local)
  }
  for (let i = 0; i < tokens.length; i++) {
    if (pending.length >= maxTests) {
      context.warn(`Discovery stopped after ${maxTests.toLocaleString('en-US')} tests in ${file.path}.`)
      break
    }
    while (parents.length && i >= parents.at(-1).bodyEnd) parents.pop()
    const parent = parents.at(-1)
    const contextName = parent?.framework === 'node' && !parent.suite ? parent.callbackArgument : ''
    const registered = jsRegistration(tokens,i,bindings,framework,contextName)
    if (!registered || (framework === 'node' && !bindings.has(tokens[i].value) && !registered.subtest)
        || (registered.subtest && !parents.length)) continue
    const ancestors = parents.slice(-40).map(test => test.title)
    const {title,bodyStart,bodyEnd,end,framework:testFramework} = registered
    let reason = registered.reason || parents.find(test => test.reason)?.reason || ''
    const body = tokens[parent?.bodyStart]
    const expectedDepth = body?.value === '{' ? body.depth + 1 : 0
    if (!reason && tokens[i].depth !== expectedDepth) reason = 'The declaration is inside a conditional, loop or helper.'
    if (!reason && parents.length > ancestors.length) reason = 'There are too many enclosing declarations to determine the exact selector.'
    if (!reason && parent && !parent.suite) reason = 'Selecting this subtest requires executing its parent test.'
    if (!reason && tokens[i - 1]?.value === ')' && tokens[tokens[i - 1].pair - 1]?.value?.match(/^(?:if|for|while|with)$/)) {
      reason = 'The declaration is conditionally registered.'
    }
    if (parent) parent.excluded.set(i,end + 1)
    const excluded = new Map()
    if (bodyStart !== undefined && bodyEnd !== undefined) parents.push({...registered,reason,excluded})
    if (registered.suite) continue
    const assertStart = bodyStart ?? end
    const assertEnd = bodyEnd ?? end
    pending.push({i,end,title,ancestors,testFramework,reason,assertStart,assertEnd,excluded,literal:registered.literal})
  }
  for (const {i,end,title,ancestors,testFramework,reason,assertStart,assertEnd,excluded,literal} of pending) {
    const assertions = gatherAssertions(file,assertStart,assertEnd,(token,at) => {
      if (!assertRoots.has(token.value) || token.kind !== 'word' || ['.','?.'].includes(tokens[at - 1]?.value)) return false
      return ['(','.','?.'].includes(tokens[at + 1]?.value)
    },'js',excluded)
    const sources = jsReferences(context,file,bindings,assertStart,assertEnd,excluded)
    const selector = literal ? [...ancestors,title].join(testFramework === 'vitest' ? ' > ' : ' ') : ''
    cases.push(caseRecord(file,tokens[i],tokens[end],title,ancestors,testFramework,selector,reason,assertions,sources))
  }
  if (!cases.length && jsTestPath.test(file.path) && tokens.some(token => token.kind === 'word' && testCalls.has(token.value))) {
    context.warn(`No supported static test declarations were found in ${file.path}.`)
  }
  return cases
}

function gatherAssertions(file,start,end,match,language,excluded) {
  const assertions = []
  const {tokens} = file
  for (let at = start; at < end && assertions.length < 80; at++) {
    if (excluded?.has(at)) { at = excluded.get(at) - 1; continue }
    const token = tokens[at]
    if (!match(token,at)) continue
    let last = at
    let matcherLine
    for (let i = at + 1; i < Math.min(end,at + 256); i++) {
      const part = tokens[i]
      if (part.start - token.start > 560 || part.line > token.line + 8) break
      if (part.line > tokens[last].endLine && !['.','?.'].includes(part.value)) break
      if (part.value === ';' || part.value === '}' || part.depth < token.depth) break
      if (language === 'js' && ['.','?.'].includes(part.value) && part.depth === token.depth &&
          tokens[i + 1]?.kind === 'word' && tokens[i + 2]?.value === '(') matcherLine = tokens[i + 1].line
      if (part.pair > i && part.pair < end && part.kind === 'punct') i = part.pair
      last = i
      if (language === 'go' && tokens[i].value === ')') break
      if (language === 'rust' && closing.has(tokens[i].value)) break
      if (language === 'python' && tokens[at].value !== 'assert' && tokens[i].value === ')') break
      if (language === 'js' && tokens[i].value === ')' && !['.','?.'].includes(tokens[i + 1]?.value)) break
    }
    const text = file.source.slice(token.start,Math.min(tokens[last].end,token.start + 560)).trim()
    if (text) assertions.push({line:token.line,text,...(matcherLine && matcherLine !== token.line ? {matcherLine} : {}),
      ...(language === 'rust' ? {column:[...file.source.slice(token.start - token.column,token.start).replaceAll('\t','    ')].length + 1} : {})})
    at = last
  }
  return assertions
}

function symbolLine(context,path,name,language) {
  if (!context.symbols.has(path)) {
    const symbols = new Map()
    const file = read(context,path,language)
    const tokens = file?.tokens || []
    for (let i = 0; i < tokens.length - 1; i++) {
      const token = tokens[i]
      if (token.kind !== 'word') continue
      const next = tokens[i + 1]
      if (language === 'js' && token.depth !== 0) continue
      if (language === 'python' && (token.depth !== 0 || (token.column !== 0
          && !(tokens[i - 1]?.value === 'async' && tokens[i - 1].column === 0 && tokens[i - 1].line === token.line)))) continue
      if (language === 'go' && token.depth !== 0) continue
      if (language === 'js' && token.value === 'export' && next.value === 'default') symbols.set('default',token.line)
      if (language === 'js' && token.value === 'exports' && next.value === '.' && tokens[i + 2]?.kind === 'word') {
        if (!symbols.has(tokens[i + 2].value)) symbols.set(tokens[i + 2].value,token.line)
      }
      if (language === 'js' && token.value === 'module' && next.value === '.' && tokens[i + 2]?.value === 'exports'
          && tokens[i + 3]?.value === '=') symbols.set('default',token.line)
      const declaration = language === 'js' ? /^(?:function|class|const|let|var)$/.test(token.value)
        : language === 'python' ? /^(?:def|class)$/.test(token.value)
        : /^(?:func|type|const|var)$/.test(token.value)
      if (declaration && next.kind === 'word' && !symbols.has(next.value)) symbols.set(next.value,token.line)
      if (language === 'python' && token.column === 0 && token.depth === 0 && next.value === '=') symbols.set(token.value,token.line)
    }
    context.symbols.set(path,symbols)
  }
  return context.symbols.get(path).get(name)
}

function references(file,start,end,resolve,excluded) {
  const result = new Map()
  for (let at = start; at < end && result.size < 24; at++) {
    if (excluded?.has(at)) { at = excluded.get(at) - 1; continue }
    if (file.tokens[at].kind !== 'word') continue
    const reference = resolve(file.tokens,at)
    if (!reference) continue
    result.set(JSON.stringify([reference.path,reference.line,reference.label]),reference)
  }
  return [...result.values()]
}

function jsReferences(context,file,bindings,start,end,excluded) {
  const imports = new Map()
  for (const [local,binding] of bindings) {
    if (!binding.request.startsWith('.')) continue
    const path = relativeFile(context,file.path,binding.request,['.js','.ts','.mjs','.cjs','.mts','.cts','.jsx','.tsx'])
    if (path) imports.set(local,{...binding,path})
  }
  return references(file,start,end,(tokens,at) => {
    if (['.','?.'].includes(tokens[at - 1]?.value)) return null
    const local = tokens[at].value
    const link = imports.get(local)
    if (!link) return null
    const member = tokens[at + 1]?.value === '.' && tokens[at + 2]?.kind === 'word' ? tokens[at + 2].value : ''
    const symbol = link.imported === '*' ? member || 'default' : link.imported
    const line = symbolLine(context,link.path,symbol,'js')
    const reference = member ? `${local}.${member}` : local
    return {path:link.path,line:line || 1,label:`${line ? 'Import' : 'Module'} reference ${reference}`}
  },excluded)
}

function pythonStatements(file) {
  const result = []
  const {tokens,lines} = file
  for (let at = 0; at < tokens.length; at++) {
    const token = tokens[at]
    const previous = tokens[at - 1]
    if (token.line === previous?.endLine || previous?.value === '\\' || token.depth !== 0) continue
    let indent = 0
    for (const char of lines[token.line - 1].slice(0,token.column)) indent = char === '\t' ? indent + (8 - indent % 8) : indent + 1
    result.push({at,indent,token})
  }
  return result
}

function pythonImports(context,file,statements) {
  const imports = new Map()
  const frameworks = new Set()
  const tokens = file.tokens
  const pythonModule = (request) => {
    if (request.startsWith('.')) {
      const prefix = /^\.+/.exec(request)[0]
      const path = request.slice(prefix.length).replaceAll('.','/')
      const relative = `${'../'.repeat(prefix.length - 1)}${path || '.'}`
      return relativeFile(context,file.path,relative,['.py','/__init__.py'])
    }
    const module = request.replaceAll('.','/')
    for (const dir of scopedDirectories(file.path)) {
      for (const base of [posix.join(dir,module),posix.join(dir,'src',module)]) {
        const path = [`${base}.py`,`${base}/__init__.py`].find(path => context.sources.has(path))
        if (path) return path
      }
    }
    return ''
  }
  const add = (request,imported,local) => {
    if (request === 'pytest' || request === 'unittest') frameworks.add(request)
    let path = pythonModule(request)
    let symbol = imported
    if (imported !== '*') {
      const submodule = pythonModule(`${request}${request.endsWith('.') ? '' : '.'}${imported}`)
      if (submodule) { path = submodule; symbol = '*' }
    }
    imports.set(local,{request,imported,symbol,path})
  }
  for (let index = 0; index < statements.length; index++) {
    const {at,indent,token} = statements[index]
    if (indent || !['from','import'].includes(token.value) || token.kind !== 'word') continue
    const end = statements[index + 1]?.at ?? tokens.length
    let atName = at + 1
    let from = ''
    if (token.value === 'from') {
      for (; atName < end && tokens[atName].value !== 'import'; atName++) from += tokens[atName].value
      atName++
    }
    for (let i = atName; i < end; i++) {
      if (tokens[i].kind !== 'word') continue
      let imported = tokens[i].value
      const first = imported
      while (tokens[i + 1]?.value === '.' && tokens[i + 2]?.kind === 'word') { imported += `.${tokens[i + 2].value}`; i += 2 }
      let local = first
      if (tokens[i + 1]?.value === 'as' && tokens[i + 2]?.kind === 'word') { local = tokens[i + 2].value; i += 2 }
      add(from || imported,from ? imported : '*',local)
    }
  }
  return {imports,frameworks}
}

function pytestConfigured(context,path) {
  for (const dir of scopedDirectories(path)) {
    if (['pytest.ini','.pytest.ini'].some(name => context.sources.has(posix.join(dir,name)))) return true
    for (const [name,marker] of [['pyproject.toml',/^\s*\[tool\.pytest(?:\.ini_options)?\]/m],['setup.cfg',/^\s*\[tool:pytest\]/m],['tox.ini',/^\s*\[pytest\]/m]]) {
      if (marker.test(context.sources.get(posix.join(dir,name)) || '')) return true
    }
  }
  return false
}

function discoverPython(context,file) {
  const statements = pythonStatements(file)
  const {imports,frameworks} = pythonImports(context,file,statements)
  const pytest = frameworks.has('pytest') || pytestConfigured(context,file.path)
  const {tokens} = file
  const cases = []
  const scopes = []
  const decorators = new Map()
  for (let index = 0; index < statements.length; index++) {
    const {at,indent,token} = statements[index]
    while (scopes.length && indent <= scopes.at(-1).indent) scopes.pop()
    const end = statements[index + 1]?.at ?? tokens.length
    if (token.kind === 'punct' && token.value === '@') {
      const declaration = file.source.slice(token.start,tokens[end - 1].end)
      const existing = decorators.get(indent) || []
      existing.push(declaration)
      decorators.set(indent,existing)
      continue
    }
    const decoration = decorators.get(indent) || []
    decorators.delete(indent)
    if (token.kind !== 'word') continue
    const def = token.value === 'async' ? at + 1 : at
    const declaration = tokens[def]?.value
    if (def + 1 >= end || tokens[def]?.kind !== 'word' || tokens[def + 1]?.kind !== 'word' || !['class','def'].includes(declaration)) continue
    const name = tokens[def + 1].value
    const parent = scopes.at(-1)
    const signature = tokens.slice(def + 2,end)
    let reason = ''
    if (decoration.some(value => /\b(?:skip|skipif|skipIf|skipUnless|xfail|expectedFailure)\b/.test(value))) {
      reason = 'This declaration has a skip, conditional or expected-failure decorator.'
    } else if (decoration.some(value => /\b(?:parametrize|parameterized|ddt|data)\b/.test(value))) {
      reason = 'This declaration is parameterized.'
    } else if (decoration.length) reason = 'Decorators can change how this test is registered.'
    const inherited = signature.some(token => token.value === 'TestCase' || imports.get(token.value)?.imported === 'TestCase')
    scopes.push({kind:declaration,indent,name,inherited,reason})
    if (declaration !== 'def' || !name.startsWith('test') || (parent && (parent.kind !== 'class' || scopes.length !== 2))
        || (!parent && indent)) continue
    if (parent ? !parent.inherited && !(parent.name.startsWith('Test') && name.startsWith('test_')) : !name.startsWith('test_')) continue
    const ancestors = parent ? [parent.name] : []
    const framework = parent?.inherited && !pytest ? 'unittest' : 'pytest'
    const selector = framework === 'pytest' ? [file.path,...ancestors,name].join('::')
      : [file.path.slice(0,-3).replaceAll('/','.'),...ancestors,name].join('.')
    const colon = signature.findIndex(part => part.value === ':' && part.depth === 0)
    const body = colon < 0 ? end : def + 3 + colon
    let next = index + 1
    while (next < statements.length && statements[next].indent > indent) next++
    const final = statements[next]?.at ?? tokens.length
    const assertions = gatherAssertions(file,body,final,(part,i) => {
      if (part.kind !== 'word') return false
      if (part.value === 'assert') return true
      const member = tokens[i + 1]?.value === '.' && tokens[i + 3]?.value === '(' ? tokens[i + 2]?.value : ''
      return (part.value === 'self' && /^(?:assert[A-Z]|fail)/.test(member))
        || (member === 'raises' && imports.get(part.value)?.request === 'pytest')
        || (tokens[i + 1]?.value === '(' && imports.get(part.value)?.imported === 'raises')
    },'python')
    const sources = references(file,body,final,(tokens,at) => {
      if (tokens[at - 1]?.value === '.') return null
      const local = tokens[at].value
      const binding = imports.get(local)
      if (!binding?.path) return null
      const member = tokens[at + 1]?.value === '.' ? tokens[at + 2]?.value : ''
      const line = symbolLine(context,binding.path,binding.symbol === '*' ? member : binding.symbol,'python')
      const reference = member ? `${local}.${member}` : local
      return {path:binding.path,line:line || 1,label:`${line ? 'Import' : 'Module'} reference ${reference}`}
    })
    cases.push(caseRecord(file,token,tokens[final - 1],name,ancestors,framework,selector,reason || parent?.reason
      || (colon < 0 ? 'The Python test body could not be located statically.' : ''),assertions,sources))
  }
  return cases
}

const rustHarmlessAttributes = new Set([
  'allow','warn','deny','forbid','expect','doc','deprecated','inline','cold','must_use','track_caller',
  'no_std','no_main','recursion_limit','type_length_limit','rustfmt::skip','derive','repr','non_exhaustive',
])
const rustAssertionNames = /^(?:(?:debug_)?assert(?:_eq|_ne|_matches)?|panic|unreachable)$/
const rustStandardAssertion = /^(?:debug_)?assert(?:_eq|_ne)?$/
const rustQualifier = new Set(['pub','async','unsafe','const','extern','default','safe','gen'])
const rustTestModule = /^(?:tests?|testing|test_support)$/

function rustAttributeReason(attributes,depth = 0) {
  if (depth >= 20) return 'Could not determine how this Rust attribute affects the test.'
  for (const attribute of attributes) {
    const {label,name,parts,args} = attribute
    if (name === 'ignore') return 'This Rust test is marked ignored.'
    if (name === 'should_panic') return 'Expected-panic Rust tests cannot be run here.'
    if (name === 'path') return 'This Rust module uses a custom source path.'
    if (name === 'cfg' && label.length === 1) {
      if (rustCfgValue(args[0],true) !== true) return 'This Rust test is conditionally compiled.'
      continue
    }
    if (name === 'cfg_attr' && label.length === 1) {
      if (rustCfgValue(args[0],true) === false) continue
      const nested = args.slice(1).map(rustMeta)
      if (rustRegistration(nested)) return 'Registration for this Rust test is conditional.'
      const reason = rustAttributeReason(nested,depth + 1)
      if (reason) return reason
      continue
    }
    if (name === 'feature' && label.length === 1 && !rustTestControl(attribute)) continue
    if (name === 'test') {
      if (label.length === 1 && parts.length === 1) continue
      return 'A custom Rust attribute could affect how this test runs.'
    }
    if (name && (rustHarmlessAttributes.has(label.join('::')) || label[0] === 'clippy')) continue
    return 'A custom Rust attribute could affect how this test runs.'
  }
  return ''
}

function rustRegistration(attributes,depth = 0) {
  return depth < 20 && attributes.some(({name,args}) => ['test','test_case','rstest','quickcheck','bench'].includes(name) ||
    name === 'cfg_attr' && rustRegistration(args.slice(1).map(rustMeta),depth + 1))
}

function rustScope(file,start = 0,end = file.tokens.length,depth = 0) {
  const scope = {file,inner:[],symbols:new Map(),modules:[],tests:[],start,end}
  if (depth >= 48) return scope
  const {tokens} = file
  let attributes = []
  const modifiers = []
  for (let i = start; i < end; i++) {
    const token = tokens[i]
    const next = tokens[i + 1]
    const attribute = rustAttribute(tokens,i)
    if (attribute) {
      if (attribute.inner) scope.inner.push(attribute)
      else attributes.push(attribute)
      i = attribute.end
      continue
    }
    if (rustQualifier.has(token.value)) {
      modifiers.push(token.value)
      if (token.value === 'pub' && next?.value === '(' && next.pair > i) i = next.pair
      if (token.value === 'extern' && next?.kind === 'string') i++
      continue
    }
    if (token.value === 'mod' && next?.kind === 'word' && ['{',';'].includes(tokens[i + 2]?.value)) {
      const name = next.value.replace(/^r#/,'')
      const open = i + 2
      const reason = next.value.startsWith('r#') ? 'The Rust module uses a raw identifier.' : ''
      const item = {name,attributes,reason}
      if (tokens[open].value === '{' && tokens[open].pair > open) {
        item.scope = rustScope(file,open + 1,tokens[open].pair,depth + 1)
        i = tokens[open].pair
      } else i = open
      scope.modules.push(item)
    } else if (token.value === 'fn' && next?.kind === 'word') {
      const fn = rustFunction(tokens,i)
      if (fn) {
        if (!scope.symbols.has(fn.name)) scope.symbols.set(fn.name,token.line)
        if (rustRegistration(attributes)) scope.tests.push({...fn,attributes,modifiers:[...modifiers],
          file,raw:next.value.startsWith('r#'),token:tokens[attributes[0].at]})
        i = fn.end
      }
    } else if (['struct','enum','const','static','type','trait'].includes(token.value) && next?.kind === 'word') {
      if (!scope.symbols.has(next.value)) scope.symbols.set(next.value,token.line)
    } else if (token.pair > i) i = token.pair
    attributes = []
    modifiers.length = 0
  }
  return scope
}

function rustRootScope(context,path) {
  context.rustScopes ||= new Map()
  if (!context.rustScopes.has(path)) {
    const file = read(context,path,'rust')
    context.rustScopes.set(path,file ? rustScope(file) : null)
  }
  return context.rustScopes.get(path)
}

function rustScopedManifest(context,path) {
  return scopedDirectories(path).map(dir => posix.join(dir,'Cargo.toml')).find(name => context.sources.has(name)) || ''
}

function rustTargetRoot(context,path) {
  const match = /(?:^|\/)(?:src\/(?:lib|main)\.rs|(?:src\/bin|tests)\/[^/]+(?:\.rs|\/main\.rs))$/.exec(path)
  if (!match) return false
  const base = path.slice(0,match.index) || '.'
  const manifest = rustScopedManifest(context,path)
  return !manifest || posix.dirname(manifest) === base
}

function rustPathLiteral(value) {
  return /^"([^"\\\r\n]+)"$/.exec(value)?.[1] || /^r(#{0,255})"(.+)"\1$/.exec(value)?.[2] || ''
}

function rustRelativePath(dir,request) {
  if (!request || /[:\\\u0000-\u001f]/.test(request) || request.startsWith('/')) return ''
  const path = posix.normalize(posix.join(dir,request))
  return path === '..' || path.startsWith('../') ? '' : path
}

function rustCustomPaths(file,attributes,base) {
  const candidates = []
  for (const attribute of attributes) {
    if (attribute.name !== 'path' && attribute.name !== 'cfg_attr') continue
    const index = attribute.parts.indexOf('path')
    if (index < 0 || attribute.parts[index + 1] !== '=') continue
    const value = rustPathLiteral(attribute.parts[index + 2])
    for (const dir of new Set([base,posix.dirname(file.path)])) {
      const path = rustRelativePath(dir,value)
      if (path) candidates.push(path)
    }
  }
  return candidates
}

function protectRustIncludes(context,graph,file,start,end,depth = 0) {
  const {path,tokens} = file
  for (let index = start; index < end; index++) {
    if (tokens[index].value !== 'include' || tokens[index + 1]?.value !== '!') continue
    const open = index + 2
    const literal = tokens[open + 1]
    const request = tokens[open]?.pair === open + 2 && literal?.kind === 'string' ? rustPathLiteral(literal.value) : ''
    const included = rustRelativePath(posix.dirname(path),request)
    if (!included || depth >= 16) { graph.editAmbiguous = true; continue }
    if (!context.sources.has(included) || graph.included.has(included)) continue
    graph.included.add(included)
    graph.testOnly.add(included)
    const inner = rustTokens(context.sources.get(included))
    if (!inner) { graph.editAmbiguous = true; continue }
    protectRustIncludes(context,graph,{path:included,tokens:inner},0,inner.length,depth + 1)
  }
}

function rustGraph(context,rootPath) {
  const graph = {rootPath,placements:new Map(),reaches:new Map(),testOnly:new Set(),files:new Map(),included:new Set(),
    incomplete:false,editAmbiguous:false}
  const active = new Set()
  const rootScope = rustRootScope(context,rootPath)
  if (!rootScope) {
    graph.incomplete = true
    return graph
  }
  let remaining = 3000
  const visit = (scope,base,ancestors,reason,testOnly,external) => {
    if (--remaining < 0 || --context.rustVisitBudget < 0 || ancestors.length >= 48 || external && active.has(scope.file.path)) {
      graph.incomplete = true
      return
    }
    if (external) active.add(scope.file.path)
    reason ||= rustAttributeReason(scope.inner)
    testOnly ||= scope.inner.some(attribute => rustTestControl(attribute))
    if (external && testOnly) graph.testOnly.add(scope.file.path)
    if (testOnly && context.captureRustEdits) protectRustIncludes(context,graph,scope.file,scope.start,scope.end)
    const key = ancestors.join('::')
    const placement = {graph,scope,ancestors,reason}
    const filePlacements = graph.files.get(scope.file.path) || []
    filePlacements.push(placement)
    graph.files.set(scope.file.path,filePlacements)
    const placements = graph.placements.get(key) || []
    placements.push(placement)
    graph.placements.set(key,placements)
    for (const declaration of scope.tests) {
      if (!testOnly && context.captureRustEdits) protectRustIncludes(context,graph,scope.file,declaration.body,declaration.end)
      const reaches = graph.reaches.get(declaration) || []
      reaches.push(placement)
      graph.reaches.set(declaration,reaches)
    }
    for (const item of scope.modules) {
      const childReason = reason || item.reason || rustAttributeReason(item.attributes)
      const childOnly = testOnly || item.attributes.some(attribute => rustTestControl(attribute)) || rustTestModule.test(item.name)
      const childBase = posix.join(base,item.name)
      const chain = [...ancestors,item.name]
      if (item.scope) {
        visit(item.scope,childBase,chain,childReason,childOnly,false)
        continue
      }
      const custom = rustCustomPaths(scope.file,item.attributes,base)
      const normal = [childBase + '.rs',posix.join(childBase,'mod.rs')]
      const candidates = [...new Set([...normal,...custom])].filter(path => context.sources.has(path))
      for (const path of candidates) {
        if (childOnly) graph.testOnly.add(path)
        const childScope = rustRootScope(context,path)
        if (childScope) visit(childScope,normal.includes(path) ? childBase : posix.dirname(path),chain,
          childReason || (candidates.length > 1 ? 'More than one source file could define this Rust module.' : ''),childOnly,true)
        else graph.incomplete = true
      }
    }
    if (external) active.delete(scope.file.path)
  }
  visit(rootScope,posix.dirname(rootPath),[],'',/(?:^|\/)tests\//.test(rootPath),true)
  return graph
}

function rustIndex(context,paths) {
  const index = {reaches:new Map(),testOnly:new Set()}
  context.rustVisitBudget = 50_000
  context.captureRustEdits = true
  let editAmbiguous = false
  for (const path of paths) {
    if (!rustTargetRoot(context,path)) continue
    const graph = rustGraph(context,path)
    editAmbiguous ||= graph.incomplete || graph.editAmbiguous
    for (const [declaration,reached] of graph.reaches) {
      const placements = index.reaches.get(declaration) || []
      placements.push(...reached)
      index.reaches.set(declaration,placements)
    }
    for (const path of graph.testOnly) index.testOnly.add(path)
    if (context.rustVisitBudget < 0) break
  }
  context.captureRustEdits = false
  if (editAmbiguous) {
    for (const path of paths) if (path.endsWith('.rs')) index.testOnly.add(path)
    context.warn('Could not trace all Rust test-only source files. Rust source experiments are unavailable for this capture.')
  }
  return index
}

function isolatedRustContext(sources) {
  return {sources,cache:new Map(),symbols:new Map(),rustVisitBudget:3000,warn:()=>{}}
}

function rustDeclarationReason(declaration) {
  return rustAttributeReason(declaration.attributes) ||
    (declaration.raw || declaration.modifiers.some(modifier => modifier !== 'pub') ||
      declaration.args !== declaration.at + 2 ||
      declaration.file.tokens[declaration.args].pair !== declaration.args + 1
      ? 'This Rust test does not have a standard test function signature.' : '')
}

function rustEntryReason(graph,placement,declaration) {
  return rustDeclarationReason(declaration) || placement.reason ||
    (graph.incomplete || graph.placements.get(placement.ancestors.join('::'))?.length !== 1
      ? 'Could not determine a unique Rust module path for this test.' : '')
}

export function rustTargetSelector({test,targetPath,sources}) {
  if (test.framework !== 'rust' || typeof targetPath !== 'string' || !sources.has(targetPath)) return ''
  const graph = rustGraph(isolatedRustContext(sources),targetPath)
  const matches = [...graph.reaches].flatMap(([declaration,placements]) =>
    declaration.file.path === test.path && declaration.token.line === test.line && declaration.name === test.name
      ? placements.map(placement => ({declaration,placement})) : [])
  if (matches.length !== 1) return ''
  const [{placement,declaration}] = matches
  if (rustEntryReason(graph,placement,declaration)) return ''
  const selector = [...placement.ancestors,declaration.name].join('::')
  const duplicate = [...graph.reaches].some(([other,placements]) => other !== declaration &&
    placements.some(candidate => [...candidate.ancestors,other.name].join('::') === selector))
  return duplicate ? '' : selector
}

function rustImports(scope) {
  const {file:{tokens},start,end} = scope
  const parent = start === 0 ? undefined : start - 1
  const imports = new Map()
  for (let i = start; i < end; i++) {
    if (tokens[i].value !== 'use' || tokens[i].kind !== 'word' || tokens[i].parent !== parent) continue
    let j = i + 1
    const parts = []
    for (; tokens[j]?.kind === 'word' && (j === i + 1 || tokens[j - 1]?.value === '::'); j += 2) parts.push(tokens[j].value)
    if (!parts.length) continue
    if (tokens[j]?.value === '{' && tokens[j].pair !== undefined) {
      for (const [local,imported] of namedBindings(tokens,j + 1,tokens[j].pair,'as')) imports.set(local,[...parts,imported])
    } else if (tokens[j - 1]?.value === 'as' && tokens[j]?.kind === 'word') imports.set(tokens[j].value,parts)
    else if (tokens[j - 1]?.value === ';') imports.set(parts.at(-1),parts)
  }
  return imports
}

function rustLibrary(context,file,name) {
  const manifest = scopedDirectories(file.path).map(dir => [dir,context.sources.get(posix.join(dir,'Cargo.toml'))])
    .find(([,source]) => typeof source === 'string' && source.length <= maxFile)
  if (!manifest) return null
  const [dir,source] = manifest
  const table = name => new RegExp(`^\\[${name}\\][^\\n]*\\n((?:(?!^\\[)[\\s\\S])*)`,'m').exec(source)?.[1]
  const tableName = table => /^[ \t]*name\s*=\s*["']([A-Za-z0-9_-]+)["']/m.exec(table || '')?.[1]
  if ((tableName(table('lib')) || tableName(table('package')))?.replaceAll('-','_') !== name) return null
  const path = posix.join(dir,'src/lib.rs')
  if (!context.sources.has(path)) return null
  context.rustLibraries ||= new Map()
  if (!context.rustLibraries.has(path)) context.rustLibraries.set(path,rustGraph(context,path))
  return context.rustLibraries.get(path)
}

function rustReferenceInScope(scope,symbol,label) {
  const line = scope?.symbols.get(symbol)
  return line && !scope.tests.some(test => test.name === symbol) ? {path:scope.file.path,line,label} : null
}

function rustReferences(context,file,declaration,scope,placement) {
  const imports = rustImports(scope)
  return references(file,declaration.body + 1,declaration.end,(tokens,at) => {
    if (tokens[at - 1]?.value === '::' || tokens[at - 1]?.value === '.') return null
    const local = tokens[at].value
    const parts = [...(imports.get(local) || [local])]
    let i = at + 1
    while (tokens[i]?.value === '::' && tokens[i + 1]?.kind === 'word') { parts.push(tokens[i + 1].value); i += 2 }
    if (!['(','!'].includes(tokens[i]?.value) || ['fn','let'].includes(tokens[at - 1]?.value)) return null
    const symbol = parts.pop()
    if (!parts.length) {
      const label = `Local call ${symbol}`
      const reference = rustReferenceInScope(scope,symbol,label)
      if (reference) return reference
      if (!placement) return null
      const parent = placement.ancestors.slice(0,-1).join('::')
      const [parentScope] = placement.graph.placements.get(parent) || []
      return rustReferenceInScope(parentScope?.scope,symbol,label)
    }
    if (!placement) return null
    const absolute = parts[0] === 'crate'
    if (absolute) parts.shift()
    const module = absolute ? [] : [...placement.ancestors]
    if (parts[0] === 'self') parts.shift()
    while (parts[0] === 'super') { parts.shift(); module.pop() }
    const label = `Static call ${[...parts,symbol].join('::')}`
    const scoped = placement.graph.placements.get([...module,...parts].join('::'))
    if (scoped?.length === 1) return rustReferenceInScope(scoped[0].scope,symbol,label)
    const library = !absolute && parts.length && rustLibrary(context,file,parts[0])
    const external = library && library.placements.get(parts.slice(1).join('::'))
    return external?.length === 1 ? rustReferenceInScope(external[0].scope,symbol,label) : null
  })
}

function rustGlobScope(graph,file,tokens,start,end) {
  const parts = []
  for (let at = start; at < end; at += 2) {
    if (tokens[at].kind !== 'word' || tokens[at + 1].value !== '::') return false
    parts.push(tokens[at].value)
  }
  if (!parts.length || start + 2 * parts.length !== end) return false
  const placements = graph.files.get(file).filter(({scope}) => start >= scope.start && start < scope.end)
  const original = placements.at(-1)
  const base = parts[0] === 'crate' ? [] : [...(original?.ancestors || [])]
  if (parts[0] === 'crate' || parts[0] === 'self') parts.shift()
  while (parts[0] === 'super' && base.length) { base.pop(); parts.shift() }
  const modules = graph.placements.get([...base,...parts].join('::'))
  return modules?.length === 1 && !modules[0].reason ? modules[0].scope : null
}

function rustExportedAssertions(graph) {
  if (graph.exportedAssertions) return graph.exportedAssertions
  const names = new Set()
  for (const placements of graph.files.values()) {
    const {tokens} = placements[0].scope.file
    for (let i = 0; i < tokens.length; i++) {
      if (tokens[i].value !== '#' || rustAttribute(tokens,i)?.name !== 'macro_export') continue
      let at = i
      for (let next; (next = rustAttribute(tokens,at));) at = next.end + 1
      if (tokens[at]?.value !== 'macro_rules' || tokens[at + 1]?.value !== '!') continue
      const name = tokens[at + 2]?.value.replace(/^r#/,'')
      if (rustAssertionNames.test(name || '')) names.add(name)
    }
  }
  graph.exportedAssertions = names
  return names
}

function rustMacroShadow(placement,declaration) {
  const graph = placement?.graph
  const shadow = {unknown:false,names:new Set()}
  if (!graph) return {...shadow,unknown:true}
  for (const name of rustExportedAssertions(graph)) shadow.names.add(name)
  const visited = new Set()
  const scan = (scope,start,end,parent,recursive = false) => {
    const {file:{path,tokens}} = scope
    for (let i = start; i < end; i++) {
      const token = tokens[i]
      if (!recursive && token.parent !== parent) continue
      const value = token.value
      if (rustAttribute(tokens,i)?.name === 'macro_use' || value === 'include' && tokens[i + 1]?.value === '!') shadow.unknown = true
      if (value === 'macro_rules' || value === 'macro') {
        const name = tokens[i + (value === 'macro_rules' ? 2 : 1)]?.value.replace(/^r#/,'')
        if (rustAssertionNames.test(name || '')) shadow.names.add(name)
      }
      if (value !== 'use' || token.kind !== 'word') continue
      for (let at = i + 1; at < tokens.length && tokens[at].depth >= token.depth && tokens[at].value !== ';'; at++) {
        const word = tokens[at].value.replace(/^r#/,'')
        if (rustAssertionNames.test(word)) shadow.names.add(word)
        if (word !== '*') continue
        const imported = rustGlobScope(graph,path,tokens,i + 1,at)
        if (imported) visit(imported)
        else shadow.unknown = true
      }
    }
  }
  const visit = scope => {
    if (!scope || visited.has(scope)) return
    if (visited.size >= 256) { shadow.unknown = true; return }
    visited.add(scope)
    scan(scope,scope.start,scope.end,scope.start ? scope.start - 1 : undefined)
  }
  for (let depth = 0; depth <= placement.ancestors.length; depth++) {
    const parent = graph.placements.get(placement.ancestors.slice(0,depth).join('::'))
    if (parent?.length !== 1) shadow.unknown = true
    else visit(parent[0].scope)
  }
  scan(placement.scope,declaration.body + 1,declaration.end,declaration.body,true)
  return shadow
}

function rustInsideMacro(tokens,at) {
  for (let parent = tokens[at].parent; parent !== undefined; parent = tokens[parent].parent) {
    if (tokens[parent - 1]?.value === '!' || tokens[parent - 3]?.value === 'macro_rules') return true
  }
  return false
}

function rustAssertMessage(tokens,at) {
  if (!/^(?:debug_)?assert$/.test(tokens[at].value)) return undefined
  const open = at + 2
  const end = tokens[open]?.pair
  if (!(end > open)) return false
  let comma = -1
  for (let i = open + 1; i < end; i++) {
    if (tokens[i].value === ',' && comma < 0) comma = i
    if (tokens[i].pair > i) i = tokens[i].pair
  }
  if (comma < 0 || comma === end - 1) return undefined
  if (tokens[comma + 1].kind !== 'string' || !(comma + 2 === end || comma + 3 === end && tokens[comma + 2].value === ',')) return false
  const raw = tokens[comma + 1].value
  let message
  try { message = raw.startsWith('r') ? rustPathLiteral(raw) : JSON.parse(raw) }
  catch { return false }
  return typeof message === 'string' && message.trim() === message && message.length > 0 && !/[{}\x00-\x1f]/.test(message)
    ? message : false
}

function rustAssertions(file,declaration,placement) {
  const {tokens} = file
  const shadow = rustMacroShadow(placement,declaration)
  const selected = []
  const assertions = gatherAssertions(file,declaration.body + 1,declaration.end,(part,at) => {
    const matched = part.kind === 'word' && rustAssertionNames.test(part.value) && tokens[at + 1]?.value === '!'
    if (matched) selected.push(at)
    return matched
  },'rust')
  return assertions.map((assertion,i) => {
    const at = selected[i]
    const {value:name,start,column} = tokens[at]
    const panicMessage = rustAssertMessage(tokens,at)
    const attributable = rustStandardAssertion.test(name) && tokens[at - 1]?.value !== '::' &&
      !shadow.unknown && !shadow.names.has(name) && panicMessage !== false && !rustInsideMacro(tokens,at) &&
      !/[^\x20-\x7e\t]/.test(file.source.slice(start - column,start))
    return {...assertion,attributable,...(typeof panicMessage === 'string' ? {panicMessage} : {})}
  })
}

function discoverRust(context,file,index) {
  const cases = []
  const visit = (scope,inline) => {
    for (const declaration of scope.tests) {
      const reaches = index.reaches.get(declaration) || []
      const placement = reaches.length === 1 ? reaches[0] : null
      const ancestors = placement?.ancestors || inline
      const selector = [...ancestors,declaration.name].join('::')
      const reason = rustDeclarationReason(declaration) || (placement
        ? rustEntryReason(placement.graph,placement,declaration)
        : reaches.length > 1 ? 'More than one Cargo target or module path reaches this Rust test.'
          : 'Could not trace this Rust test to a standard Cargo target.')
      const assertions = rustAssertions(file,declaration,placement)
      const sources = rustReferences(context,file,declaration,scope,placement)
      const record = caseRecord(file,declaration.token,file.tokens[declaration.end],declaration.name,ancestors,'rust',selector,reason,assertions,sources)
      if (placement) {
        record.rustTargetPath = placement.graph.rootPath
        record.rustManifest = rustScopedManifest(context,placement.graph.rootPath)
      }
      cases.push(record)
    }
    for (const module of scope.modules) if (module.scope) visit(module.scope,[...inline,module.name])
  }
  const root = rustRootScope(context,file.path)
  if (root) visit(root,[])
  return cases.sort((left,right) => left.line - right.line)
}

function goImports(context,file) {
  const imports = new Map()
  let moduleRoot = ''
  let moduleName = ''
  for (const dir of scopedDirectories(file.path)) {
    const source = context.sources.get(posix.join(dir,'go.mod'))
    if (typeof source !== 'string') continue
    moduleName = /^module[ \t]+([\w./-]+)/m.exec(source)?.[1] || ''
    moduleRoot = dir
    break
  }
  const {tokens} = file
  for (let i = 0; i < tokens.length; i++) {
    if (tokens[i].value !== 'import' || tokens[i].kind !== 'word' || tokens[i].depth !== 0) continue
    let at = i + 1
    const grouped = tokens[at]?.value === '('
    const end = grouped ? tokens[at++].pair : at + 2
    for (; at < end; at++) {
      const token = tokens[at]
      if (token.kind !== 'string' || !token.value) continue
      const alias = tokens[at - 1].line === token.line && tokens[at - 1].value !== 'import' && tokens[at - 1].kind === 'word'
        ? tokens[at - 1].value : posix.basename(token.value)
      const path = moduleName && (token.value === moduleName || token.value.startsWith(`${moduleName}/`))
        ? posix.join(moduleRoot,token.value.slice(moduleName.length).replace(/^\//,'')) : ''
      imports.set(alias,{request:token.value,path})
    }
  }
  return imports
}

function goReferences(context,file,start,end,imports) {
  if (!context.goSources) {
    context.goSources = new Map()
    for (const path of context.sources.keys()) {
      if (!path.endsWith('.go') || path.endsWith('_test.go')) continue
      const dir = posix.dirname(path)
      const paths = context.goSources.get(dir) || []
      paths.push(path)
      context.goSources.set(dir,paths)
    }
  }
  return references(file,start,end,(tokens,at) => {
    if (tokens[at - 1]?.value === '.' || ['func','type'].includes(tokens[at - 1]?.value)) return null
    const local = tokens[at].value
    const imported = tokens[at + 1]?.value === '.'
    const member = imported && tokens[at + 2]?.kind === 'word' ? tokens[at + 2].value : ''
    if (tokens[at + (imported ? 3 : 1)]?.value !== '(') return null
    const dir = imported ? imports.get(local)?.path : posix.dirname(file.path)
    if (!dir) return null
    for (const path of context.goSources.get(dir) || []) {
      const line = symbolLine(context,path,member || local,'go')
      if (line) return {path,line,label:imported ? `Import reference ${local}.${member}` : `Local call ${local}`}
    }
    return null
  })
}

function discoverGo(context,file) {
  const cases = []
  const {tokens} = file
  if (/^\s*\/\/\s*(?:go:build|\+build)\s/m.test(file.source) ||
      /_(?:aix|android|darwin|dragonfly|freebsd|illumos|ios|js|linux|netbsd|openbsd|plan9|solaris|wasip1|windows|386|amd64|arm64?|loong64|mips(?:64)?(?:le)?|ppc64(?:le)?|riscv64|s390x|wasm)(?:_[^/]+)?_test\.go$/.test(file.path)) {
    context.warn(`Go will check whether ${file.path} is enabled in the selected runtime before running its tests.`)
  }
  const imports = goImports(context,file)
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i]
    const name = tokens[i + 1]?.value
    const parameters = tokens[i + 2]
    if (token.value !== 'func' || token.kind !== 'word' || token.depth !== 0 || !/^Test(?:[^a-z]|$)/.test(name || '')
        || parameters?.value !== '(' || parameters.pair === undefined || tokens[parameters.pair + 1]?.value !== '{') continue
    const body = parameters.pair + 1
    const end = tokens[body].pair
    if (end === undefined) continue
    const signature = tokens.slice(i + 3,parameters.pair).map(part => part.value)
    const [receiver,star,testing,dot,type] = signature.length === 4 ? ['',...signature] : signature
    if (star !== '*' || dot !== '.' || type !== 'T' || imports.get(testing)?.request !== 'testing') continue
    const casesInside = tokens.slice(body + 1,end).some((part,at) => part.value === receiver && tokens[body + 2 + at]?.value === '.' && tokens[body + 3 + at]?.value === 'Run')
    const assertions = gatherAssertions(file,body + 1,end,(part,at) => {
      if (part.kind !== 'word' || tokens[at + 1]?.value !== '.') return false
      if ((part.value === receiver || part.value === 't') && /^(?:Errorf?|Fatalf?|Fail(?:Now)?)$/.test(tokens[at + 2]?.value || '')) return true
      return /^(?:assert|require)$/.test(part.value) && tokens[at + 3]?.value === '('
    },'go')
    const sources = goReferences(context,file,body + 1,end,imports)
    const reason = casesInside ? 'This Go test contains subtests and cannot be selected as a single case.' : ''
    cases.push(caseRecord(file,token,tokens[end],name,[],'go',name,reason,assertions,sources))
    i = end
  }
  return cases
}
