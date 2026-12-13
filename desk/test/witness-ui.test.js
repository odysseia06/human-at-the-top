import test from 'node:test'
import assert from 'node:assert/strict'
import {validateLiteral} from '../../web/witness.js'

test('experiment preview locates a literal across captured Windows line endings', () => {
  assert.deepEqual(validateLiteral('first\r\nold\r\nvalue\r\nlast', 'old\nvalue', 'new\nvalue'), {line:2})
  assert.deepEqual(validateLiteral('first\r\nold\nvalue\r\nlast', 'old\nvalue', 'new\nvalue'), {line:2})
  assert.deepEqual(validateLiteral('before\nremove me\nafter', 'remove me', ''), {line:2})
  assert.deepEqual(validateLiteral('1 + (2)', '+ (2)', '- (2)'), {line:1})
})

test('experiment preview rejects unmatched, unchanged and overlapping literals', () => {
  assert.match(validateLiteral('value', 'missing', 'new').error, /does not contain/)
  assert.match(validateLiteral('aaab', 'aa', 'c').error, /exactly once/)
  assert.match(validateLiteral('a\r\nb', 'a\nb', 'a\r\nb').error, /changes/)
  assert.match(validateLiteral('', '  ', 'x').error, /exact text/)
  assert.match(validateLiteral('value', 'value', '\u0000').error, /valid text/)
})
