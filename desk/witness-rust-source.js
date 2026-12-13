import {posix} from 'node:path'

const maxSource = 512 * 1024
const brackets = new Map([['(',')'],['[',']'],['{','}']])
const closing = new Set(brackets.values())
const identifier = /(?:r#)?[_\p{XID_Start}][_\p{XID_Continue}]*/uy
const lifetime = /'[_\p{XID_Start}][_\p{XID_Continue}]*/uy
const character = /'(?:\\(?:u\{[0-9a-fA-F_]+\}|x[0-9a-fA-F]{2}|[^\r\n])|[^'\\\r\n])'/uy
const rawString = /(?:[bc]?r)(#{0,255})"/y
const protectedPath = /(?:^|[./_-])(?:specs?|tests?|__tests__|testing|testcases|testdata|fixtures?|__mocks__)(?:[./_-]|$)/i
const assertions = /^(?:(?:debug_)?assert(?:_eq|_ne|_matches)?|panic|unreachable)$/
const testAttribute = new Set(['test','bench','ignore','should_panic','rstest','quickcheck','test_case','test_runner','reexport_test_harness_main'])
const inertAttribute = new Set([
  'allow','warn','deny','forbid','expect','doc','deprecated','inline','cold','must_use','track_caller',
  'cfg','path','repr','derive','feature','no_std','no_main','recursion_limit','type_length_limit',
  'non_exhaustive','rustfmt::skip',
])
const itemQualifier = new Set(['pub','async','unsafe','extern','default','safe','gen'])

function nearestMatch(pattern,source,at) {
  pattern.lastIndex = at
  return pattern.exec(source)
}

export function rustTokens(source) {
  if (typeof source !== 'string' || source.length > maxSource || source.includes('\0') || /\r(?!\n)/.test(source)) return null
  const tokens = []
  const stack = []
  let line = 1
  let lineStart = 0
  let complete = true
  const span = (start,end) => {
    for (let i = start; i < end; i++) {
      if (source[i] === '\n') { line++; lineStart = i + 1 }
    }
    return end
  }
  for (let at = 0; at < source.length;) {
    const char = source[at]
    if (char === '\n') {
      line++
      lineStart = ++at
      continue
    }
    if (/\s/.test(char)) { at++; continue }
    if (source.startsWith('//',at) || (at <= 1 && /^#![ \t]*\/(?![/*])/.test(source.slice(at)))) {
      const newline = source.indexOf('\n',at)
      at = newline < 0 ? source.length : newline
      continue
    }
    if (source.startsWith('/*',at)) {
      let end = at + 2
      let depth = 1
      while (depth && end < source.length) {
        if (source.startsWith('/*',end)) { depth++; end += 2 }
        else if (source.startsWith('*/',end)) { depth--; end += 2 }
        else end++
      }
      if (depth) complete = false
      at = span(at,end)
      continue
    }
    let end = at + 1
    let kind = 'punct'
    let value = char
    const raw = ['r','b','c'].includes(char) && nearestMatch(rawString,source,at)
    if (raw) {
      const close = '"' + raw[1]
      const after = source.indexOf(close,at + raw[0].length)
      if (after < 0) complete = false
      end = after < 0 ? source.length : after + close.length
      kind = 'string'
    } else if (char === '"' || ((char === 'b' || char === 'c') && source[end] === '"')) {
      if (char !== '"') end++
      let closed = false
      while (end < source.length) {
        if (source[end] === '\\') end += 2
        else if (source[end++] === '"') { closed = true; break }
      }
      if (!closed) complete = false
      end = Math.min(end,source.length)
      kind = 'string'
    } else if (char === "'" || (char === 'b' && source[end] === "'")) {
      const literal = nearestMatch(character,source,char === 'b' ? end : at)
      const name = !literal && char === "'" && nearestMatch(lifetime,source,at)
      if (literal) { end = literal.index + literal[0].length; kind = 'character' }
      else if (name) { end = at + name[0].length; kind = 'lifetime' }
      else complete = false
    } else {
      const word = nearestMatch(identifier,source,at)
      if (word) { end = at + word[0].length; kind = 'word'; value = word[0] }
      else if (source.startsWith('::',at) || source.startsWith('->',at)) {
        end++
        value = source.slice(at,end)
      }
    }
    if (kind !== 'word' && kind !== 'punct') value = source.slice(at,end)
    const index = tokens.length
    const token = {kind,value,line,column:at - lineStart,start:at,end,depth:stack.length,parent:stack.at(-1)}
    span(at,end)
    token.endLine = line
    if (kind === 'punct' && brackets.has(value)) stack.push(index)
    if (kind === 'punct' && closing.has(value)) {
      const open = stack.pop()
      if (brackets.get(tokens[open]?.value) === value) {
        tokens[open].pair = index
        token.pair = open
      } else complete = false
    }
    tokens.push(token)
    at = end
  }
  return complete && stack.length === 0 ? tokens : null
}

export function rustAttribute(tokens,at) {
  if (tokens[at]?.value !== '#') return null
  const inner = tokens[at + 1]?.value === '!'
  const body = at + (inner ? 2 : 1)
  if (tokens[body]?.value !== '[' || tokens[body].pair === undefined) return null
  const end = tokens[body].pair
  const parts = tokens.slice(body + 1,end).map(token => token.value)
  const label = []
  for (let i = body + 1; i < end; i += 2) {
    if (tokens[i].kind !== 'word') break
    label.push(tokens[i].value.replace(/^r#/,''))
    if (tokens[i + 1]?.value !== '::') break
  }
  return {...rustMeta(parts),at,end,inner,label,name:label.at(-1)}
}

export function rustMeta(parts) {
  const first = parts.findIndex(part => ['(','='].includes(part))
  const label = parts.slice(0,first < 0 ? parts.length : first).join('').split('::').map(part => part.replace(/^r#/,''))
  const args = []
  if (parts[first] === '(' && parts.at(-1) === ')') {
    let depth = 0
    let start = first + 1
    for (let at = start; at < parts.length - 1; at++) {
      const part = parts[at]
      if (brackets.has(part)) depth++
      else if (closing.has(part)) depth--
      else if (part === ',' && depth === 0) { args.push(parts.slice(start,at)); start = at + 1 }
    }
    if (start < parts.length - 1) args.push(parts.slice(start,-1))
  }
  return {parts,label,name:label.at(-1),args}
}

export function rustCfgValue(parts,test,depth = 0) {
  if (!parts || depth >= 20) return
  const {name,args,label} = rustMeta(parts)
  if (label.length !== 1) return
  if (name === 'test' && parts.length === 1) return test
  if (parts[1] !== '(') return
  if (name === 'not' && args.length === 1) {
    const value = rustCfgValue(args[0],test,depth + 1)
    return value === undefined ? undefined : !value
  }
  if (name === 'all' || name === 'any') {
    const values = args.map(arg => rustCfgValue(arg,test,depth + 1))
    if (name === 'all' && values.includes(false)) return false
    if (name === 'any' && values.includes(true)) return true
    if (!values.includes(undefined)) return name === 'all'
  }
}

export function rustTestControl(attribute,depth = 0) {
  if (depth >= 20) return true
  const {name,args} = attribute
  if (name === 'cfg') {
    const release = rustCfgValue(args[0],false)
    return release === false || release === undefined && args[0]?.includes('test') && rustCfgValue(args[0],true) !== false
  }
  if (name === 'cfg_attr') return args.slice(1).some(arg => rustTestControl(rustMeta(arg),depth + 1))
  return testAttribute.has(name) || /^(?:test_|.*_test$)/.test(name || '') ||
    name === 'feature' && args.some(arg => arg.includes('custom_test_frameworks'))
}

function rustInertAttribute(attribute,depth = 0) {
  if (depth >= 20) return false
  if (attribute.name === 'cfg_attr') return attribute.args.length > 1 &&
    attribute.args.slice(1).every(arg => rustInertAttribute(rustMeta(arg),depth + 1))
  return inertAttribute.has(attribute.label.join('::')) || attribute.label[0] === 'clippy'
}

function maskUntil(tokens,at,stop) {
  const depth = tokens[at]?.depth
  for (let inspected = 0; at < tokens.length && inspected < 4096 && tokens[at].depth >= depth; at++,inspected++) {
    const token = tokens[at]
    if (stop.has(token.value)) return at
    if (token.pair > at) at = token.pair
  }
  return -1
}

function parametersAt(tokens,at) {
  let angles = 0
  for (let i = at,inspected = 0; i < tokens.length && inspected < 256; i++,inspected++) {
    const token = tokens[i]
    if (token.value === '<') angles++
    else if (token.value === '>') angles--
    else if (!angles) return token.value === '(' ? i : -1
    if (token.pair > i) i = token.pair
  }
  return -1
}

const bodyEnd = new Set(['{',';','=','}'])
const nextAssignment = new Set(['=',';','}'])
const nextSemicolon = new Set([';','}'])

export function rustFunction(tokens,at) {
  if (tokens[at]?.value !== 'fn' || tokens[at + 1]?.kind !== 'word') return null
  const args = parametersAt(tokens,at + 2)
  if (args < 0 || tokens[args]?.pair === undefined) return null
  const body = maskUntil(tokens,tokens[args].pair + 1,bodyEnd)
  if (tokens[body]?.value !== '{' || tokens[body].pair === undefined) return null
  return {at,args,body,end:tokens[body].pair,name:tokens[at + 1].value.replace(/^r#/,'')}
}

function sourcePoint(source,offset) {
  const before = source.slice(0,offset)
  return [before.split('\n').length,offset - before.lastIndexOf('\n') - 1]
}

function attributedItem(tokens,at) {
  for (let inspected = 0; at < tokens.length && inspected < 256; at++,inspected++) {
    const token = tokens[at]
    const attribute = rustAttribute(tokens,at)
    if (attribute) { at = attribute.end; continue }
    const next = tokens[at + 1]
    if (token.value === 'const' && (next?.value === 'fn' || itemQualifier.has(next?.value))) continue
    if (!itemQualifier.has(token.value)) return at
    if (token.value === 'pub' && next?.value === '(' && next.pair > at) at = next.pair
    if (token.value === 'extern' && next?.kind === 'string') at++
  }
  return -1
}

function sourceForEdit(path,source) {
  if (typeof path !== 'string' || !path.endsWith('.rs') || protectedPath.test(path) || posix.basename(path) === 'build.rs' ||
      typeof source !== 'string' || !/\b(?:fn|const|static)\b/.test(source)) return null
  const tokens = rustTokens(source)
  if (!tokens) return null
  const regions = []
  const fixed = []
  const itemScopes = new Set([undefined])
  const generated = new Set()
  let boundary = source.length
  for (let at = 0; at < tokens.length; at++) {
    const token = tokens[at]
    const attribute = rustAttribute(tokens,at)
    if (attribute) {
      const ambiguous = !rustInertAttribute(attribute)
      if (rustTestControl(attribute) || attribute.inner && ambiguous) boundary = Math.min(boundary,token.start)
      if (!attribute.inner && ambiguous) generated.add(attributedItem(tokens,attribute.end + 1))
      fixed.push({token,end:tokens[attribute.end]})
      at = attribute.end
      continue
    }
    if (token.value === 'mod' && /^(?:r#)?(?:tests?|testing|test_support)$/.test(tokens[at + 1]?.value || '')) {
      boundary = Math.min(boundary,token.start)
    }
    if (assertions.test(token.value.replace(/^r#/,'')) && tokens[at + 1]?.value === '!' ||
        /^(?:macro_rules|include|include_str|include_bytes)$/.test(token.value) && tokens[at + 1]?.value === '!') {
      let open = at + 2
      if (token.value === 'macro_rules') open++
      const end = tokens[open]?.pair
      if (!(end > open)) return null
      fixed.push({token,end:tokens[end]})
    }
    if (!itemScopes.has(token.parent) || generated.has(at)) continue
    if (token.value === 'mod' && tokens[at + 1]?.kind === 'word' && tokens[at + 2]?.value === '{') itemScopes.add(at + 2)
    if (['impl','trait'].includes(token.value) && !['=','->'].includes(tokens[at - 1]?.value)) {
      const body = maskUntil(tokens,at + 1,bodyEnd)
      if (tokens[body]?.value === '{') itemScopes.add(body)
    }
    const fn = rustFunction(tokens,at)
    if (fn) regions.push({start:tokens[fn.body].end,end:tokens[fn.end].start})
    if (['const','static'].includes(token.value) && tokens[at + 1]?.kind === 'word') {
      const equals = maskUntil(tokens,at + 2,nextAssignment)
      const end = tokens[equals]?.value === '=' ? maskUntil(tokens,equals + 1,nextSemicolon) : -1
      if (tokens[end]?.value === ';' && tokens[end].depth === token.depth) regions.push({start:tokens[equals].end,end:tokens[end].start})
    }
  }
  return {boundary,fixed,regions:regions.filter(region => region.start < boundary && region.end <= boundary)}
}

export function rustEditable(path,source) {
  return Boolean(sourceForEdit(path,source)?.regions.length)
}

export function validateRustEdit(path,before,after) {
  const original = sourceForEdit(path,before)
  const updated = sourceForEdit(path,after)
  if (!original?.regions.length) throw Error('Choose a Rust implementation body outside test-only code.')
  if (!updated) throw Error('The changed Rust source has ambiguous or unbalanced syntax.')

  const originalSuffix = before.slice(original.boundary)
  if (originalSuffix && originalSuffix !== after.slice(updated.boundary)) {
    throw Error('Keep the captured Rust test-only code unchanged.')
  }
  if (originalSuffix && sourcePoint(before,original.boundary).some((part,i) => part !== sourcePoint(after,updated.boundary)[i])) {
    throw Error('Keep the line and column of captured Rust test code unchanged.')
  }
  if (!originalSuffix && updated.boundary !== after.length) throw Error('Keep new Rust test code out of an implementation experiment.')
  const fixedSource = (source,{fixed}) => JSON.stringify(fixed.map(({token,end}) =>
    [token.line,token.column,source.slice(token.start,end.end)]))
  if (fixedSource(before,original) !== fixedSource(after,updated)) {
    throw Error('Keep Rust attributes, assertions and macro definitions unchanged at their captured locations.')
  }

  const delta = after.length - before.length
  let start = 0
  while (start < before.length && before[start] === after[start]) start++
  let tail = 0
  while (tail < Math.min(before.length,after.length) - start && before.at(-tail - 1) === after.at(-tail - 1)) tail++
  const end = before.length - tail
  const sameBody = original.regions.some(region => region.start <= start && region.end >= end &&
    updated.regions.some(next => next.start === region.start && next.end === region.end + delta))
  if (before === after || !sameBody) throw Error('Keep the change inside one existing Rust function body or constant initializer.')
}
