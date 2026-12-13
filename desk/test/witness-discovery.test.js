import assert from 'node:assert/strict'
import test from 'node:test'
import {discoverTests,rustTargetSelector} from '../witness-discovery.js'
import {rustEditable,validateRustEdit} from '../witness-rust-source.js'

const fixture = files => discoverTests(new Map(Object.entries(files)))

test('discovers nested node:test declarations, literal assertions and resolved source references', () => {
  const files = {
    'src/math.js':'// source\nexport function add(left,right) { return left + right }\n',
    'test/math.test.js':[
      "import test, {describe as group, it} from 'node:test'",
      "import {equal as eq} from 'node:assert/strict'",
      "import {add as sum} from '../src/math.js'",
      "// test('comment', () => {})",
      'const sample = "test(\'quoted\', () => {})"',
      'const pattern = /test\(\)/',
      "group('math', () => {",
      "  group('addition', () => {",
      "    it('combines operands', () => {",
      '      eq(',
      '        sum(2, 3),',
      '        5,',
      '      )',
      '      pattern.test(sample)',
      '    })',
      '  })',
      '})',
      "test('parent', async t => { await t.test('child', () => eq(1, 1)) })",
    ].join('\n'),
  }
  const reports = fixture(files)
  assert.deepEqual(reports.warnings,[])
  assert.deepEqual(reports.tests.map(entry => entry.name),['combines operands','parent','child'])
  const [entry,parent,child] = reports.tests
  assert.deepEqual([entry.path,entry.line,entry.endLine,entry.suite,entry.framework,entry.selector],
    ['test/math.test.js',9,15,'math > addition','node','math addition combines operands'])
  assert.deepEqual(entry.ancestors,['math','addition'])
  assert.deepEqual(entry.assertions,[{line:10,text:'eq(\n        sum(2, 3),\n        5,\n      )'}])
  assert.deepEqual(entry.sources,[{path:'src/math.js',line:2,label:'Import reference sum'}])
  assert.equal(entry.reason,undefined)
  assert.deepEqual(parent.assertions,[])
  assert.equal(child.assertions[0].text,'eq(1, 1)')
  assert.match(child.reason,/executing its parent/)
  assert.equal(fixture(files).tests[0].id,entry.id)
})

test('uses Vitest full names and reports registrations that cannot be selected reliably', () => {
  const {tests} = fixture({
    'package.json':'{"devDependencies":{"vitest":"1"}}',
    'math.spec.ts':[
      'const label = "from runtime"',
      '"before"',
      'describe("math", () => {',
      '  test("opens", () => expect(true).toBe(true))',
      '  test("opens", () => expect(true).toBe(false))',
      '  test.each([[1]])("case %d", (value) => expect(value).toBe(1))',
      '  test.skip("skipped", () => {})',
      '  test(`computed ${label}`, () => {})',
      '  if (true) test("conditional", () => {})',
      '  test("single", () => expect(true).not.toBe(false))',
      '  test.skip("duplicate skip", () => {})',
      '  test("duplicate skip", () => {})',
      '})',
    ].join('\n'),
  })
  assert.equal(tests.length,9)
  assert.equal(tests[0].selector,'math > opens')
  assert.equal(tests[0].framework,'vitest')
  assert.deepEqual(tests.slice(0,2).map(entry => entry.reason),Array(2).fill('More than one declaration has this exact test selector.'))
  assert.notEqual(tests[0].id,tests[1].id)
  assert.match(tests[2].reason,/parameterized/)
  assert.match(tests[3].reason,/skipped/)
  assert.equal(tests[4].selector,'')
  assert.match(tests[4].reason,/runtime/)
  assert.match(tests[5].reason,/conditionally/)
  assert.equal(tests[6].reason,undefined)
  assert.equal(tests[6].assertions[0].text,'expect(true).not.toBe(false)')
  assert.match(tests[7].reason,/skipped/)
  assert.match(tests[8].reason,/More than one declaration/)
})

test('continues discovery after nested TSX text and keeps unresolved exports at the module level', () => {
  const {tests,warnings} = fixture({
    'component.tsx':"function parent() { function Widget() {} }\nexport {Widget} from './widget.tsx'",
    'component.test.tsx':[
      "import {it, expect} from 'vitest'",
      "import {Widget} from './component.tsx'",
      "it('shows JSX', () => {",
      '  const values = <T,>(values: T[]) => values',
      '  render(<><p>Don\'t retry</p><Widget {...props} /></>)',
      '  expect(Widget).toBe(Values(values([])))',
      '})',
      "it('finds the next test', () => expect(true).toBe(true))",
    ].join('\n'),
  })
  assert.deepEqual(warnings,[])
  assert.deepEqual(tests.map(entry => entry.name),['shows JSX','finds the next test'])
  assert.equal(tests[0].assertions[0].line,6)
  assert.deepEqual(tests[0].sources,[{path:'component.tsx',line:1,label:'Module reference Widget'}])
})

test('keeps the exact matcher location for multiline JavaScript assertions', () => {
  const {tests} = fixture({'matcher.test.js':[
    "import {test, expect} from 'vitest'",
    "test('checks its value', () => {",
    '  expect(',
    '    value',
    '  )',
    '    .not',
    '    .toBe(0)',
    '})',
  ].join('\n')})
  assert.deepEqual(tests[0].assertions,[{line:3,matcherLine:7,text:'expect(\n    value\n  )\n    .not\n    .toBe(0)'}])
})

test('detects local Jest configuration and CommonJS framework bindings', () => {
  const {tests,warnings} = fixture({
    'jest.config.cjs':'module.exports = {}',
    'unit/main.test.cjs':"const { test: check } = require('@jest/globals')\ndescribe('suite', () => { check('case', () => expect(1).toBe(1)) })",
    'other/sum.test.js':'const module = {test() {}}\nmodule.test("example", () => {})',
  })
  assert.equal(tests.length,1)
  assert.equal(tests[0].framework,'jest')
  assert.equal(tests[0].selector,'suite case')
  assert.match(warnings[0],/other\/sum.test.js/)
})

test('finds pytest class methods, source aliases and precise assertions without collecting strings or helpers', () => {
  const {tests,warnings} = fixture({
    'pyproject.toml':'[tool.pytest.ini_options]\nminversion = "8"',
    'app/math.py':'# line 1\ndef add(a, b):\n    return a + b\n',
    'tests/test_math.py':[
      'from app.math import add as sum_values',
      'import pytest as pt',
      '"""',
      'def test_docstring():',
      '    assert False',
      '"""',
      'class TestMath:',
      '    def test_sum(self):',
      '        value = sum_values(2, 3)',
      '        assert value == 5',
      '    @pt.mark.parametrize("operand", [1, 2])',
      '    def test_positive(self, operand):',
      '        assert operand > 0',
      'class Helpers:',
      '    def test_uncollected(self):',
      '        assert False',
      'def test_standalone():',
      '    def test_nested():',
      '        return False',
      '    assert test_nested() is False',
    ].join('\n'),
  })
  assert.deepEqual(warnings,[])
  assert.deepEqual(tests.map(entry => entry.selector),[
    'tests/test_math.py::TestMath::test_sum','tests/test_math.py::TestMath::test_positive','tests/test_math.py::test_standalone',
  ])
  assert.deepEqual([tests[0].line,tests[0].endLine],[8,10])
  assert.deepEqual(tests[0].assertions,[{line:10,text:'assert value == 5'}])
  assert.deepEqual(tests[0].sources,[{path:'app/math.py',line:2,label:'Import reference sum_values'}])
  assert.match(tests[1].reason,/parameterized/)
})

test('identifies unittest TestCase methods and skip decorators', () => {
  const {tests} = fixture({
    'tests/test_units.py':[
      'from unittest import TestCase as Case, skip',
      'class Cases(Case):',
      '    def testUnits(self):',
      '        self.assertEqual(1, 1)',
      '    @skip("offline")',
      '    def testOffline(self):',
      '        self.fail()',
    ].join('\n'),
  })
  assert.deepEqual(tests.map(entry => [entry.framework,entry.selector]),[
    ['unittest','tests.test_units.Cases.testUnits'],['unittest','tests.test_units.Cases.testOffline'],
  ])
  assert.deepEqual(tests[0].assertions,[{line:4,text:'self.assertEqual(1, 1)'}])
  assert.match(tests[1].reason,/skip/)
})

test('discovers Rust attributes and Go test functions with local source relationships', () => {
  const {tests,warnings} = fixture({
    'src/math.rs':'pub fn add(x: i32, y: i32) -> i32 { x + y }',
    'src/lib.rs':[
      'mod math;',
      '/* #[test] fn comment() {} */',
      'const SAMPLE: &str = r#"#[test] fn raw() {}"#;',
      '#[cfg(test)]',
      'mod tests {',
      '    use crate::math::{add as sum};',
      '    #[test]',
      '    fn addition() {',
      '        assert_eq!(sum(2, 3), 5);',
      '    }',
      '    #[ignore]',
      '    #[test]',
      '    fn future() {}',
      '}',
    ].join('\n'),
    'go/go.mod':'module example.test/project',
    'go/add.go':'package math\nfunc add(a int, b int) int { return a + b }',
    'go/add_test.go':[
      'package math',
      'import "testing"',
      'func TestAdd(t *testing.T) {',
      '    if got := add(2, 3); got != 5 {',
      '        t.Fatalf("unexpected sum %d", got)',
      '    }',
      '}',
      'func TestHelper(n int) {}',
    ].join('\n'),
  })
  assert.deepEqual(warnings,[])
  assert.deepEqual(tests.map(entry => [entry.framework,entry.selector]),[['go','TestAdd'],['rust','tests::addition'],['rust','tests::future']])
  assert.deepEqual(tests[0].assertions,[{line:5,text:'t.Fatalf("unexpected sum %d", got)'}])
  assert.equal(tests[0].sources[0].path,'go/add.go')
  assert.deepEqual(tests[1].assertions,[{line:9,column:9,text:'assert_eq!(sum(2, 3), 5)',attributable:true}])
  assert.equal(tests[1].sources[0].path,'src/math.rs')
  assert.equal(tests[1].rustManifest,'')
  assert.match(tests[2].reason,/ignored/)
})

test('traces Rust selectors to library, bin and integration roots through declared modules', () => {
  const sources = new Map(Object.entries({
    'Cargo.toml':'[package]\nname = "crate-name"\nversion = "0.1.0"',
    'src/lib.rs':'pub fn add() -> i32 { 2 }\n#[cfg(test)] pub(crate) mod checks;',
    'src/checks/mod.rs':'mod nested;',
    'src/checks/nested.rs':'use crate::add;\n#[test] fn check() { assert_eq!(add(), 2); }',
    'src/bin/cli/main.rs':'fn main() {}\nmod unit;',
    'src/bin/cli/unit.rs':'mod wrapped { #[test] fn check() {} }',
    'tests/end_to_end.rs':'use crate_name::add;\n#[test] fn check() { assert_eq!(add(), 2); }',
    'tests/large/main.rs':'mod local;\n#[test] fn check() {}',
    'tests/large/local.rs':'#[test] fn check() {}',
    'src/stray.rs':'#[test] fn stray() {}',
  }))
  const {tests,warnings,rustTestFiles} = discoverTests(sources)
  assert.deepEqual(warnings,[])
  assert.deepEqual(tests.map(entry => [entry.rustTargetPath,entry.selector]),[
    ['src/bin/cli/main.rs','unit::wrapped::check'],
    ['src/lib.rs','checks::nested::check'],
    [undefined,'stray'],
    ['tests/end_to_end.rs','check'],
    ['tests/large/main.rs','local::check'],
    ['tests/large/main.rs','check'],
  ])
  assert.deepEqual([...rustTestFiles].sort(),['src/checks/mod.rs','src/checks/nested.rs','tests/end_to_end.rs','tests/large/local.rs','tests/large/main.rs'])
  assert.match(tests[2].reason,/standard Cargo target/)
  for (const test of tests.filter(test => !test.reason)) {
    assert.equal(test.rustManifest,'Cargo.toml')
    assert.equal(rustTargetSelector({test,targetPath:test.rustTargetPath,sources}),test.selector)
  }
  assert.equal(rustTargetSelector({test:tests[0],targetPath:'src/lib.rs',sources}),'')
  assert.deepEqual(tests[1].sources.map(source => source.path),['src/lib.rs'])
  assert.deepEqual(tests[3].sources.map(source => source.path),['src/lib.rs'])
})

test('does not offer conditional, custom or ambiguous Rust declarations for execution', () => {
  const sources = new Map(Object.entries({
    'Cargo.toml':'[package]\nname = "demo"',
    'src/main.rs':'mod shared;',
    'src/lib.rs':[
      'mod shared;',
      '#[cfg(feature = "toggle")] mod dynamic { #[test] fn check() {} }',
      '#[path = "relocated.rs"] mod other;',
      '#[should_panic(expected = "no")] #[test] fn expected() { panic!("no"); }',
      '#[tokio::test] async fn custom() {}',
      '#[cfg_attr(test, test)] fn generated() {}',
      'const SAMPLE: &CStr = cr#"#[test] fn fake() {}"#;',
      'macro_rules! fixture { () => { #[test] fn fake() {} }; }',
      'fn body() { #[test] fn nested() {} }',
    ].join('\n'),
    'src/relocated.rs':'#[test] fn relocated() {}',
    'src/shared.rs':'#[test] fn repeated() {}',
    'tests/harness.rs':'#![feature(custom_test_frameworks)]\n#![test_runner(work)]\n#[test] fn custom_harness() {}',
  }))
  const {tests} = discoverTests(sources)
  assert.deepEqual(tests.map(test => test.name),['check','expected','custom','generated','relocated','repeated','custom_harness'])
  assert.deepEqual(tests.map(test => test.reason.match(/conditional|panic|custom|More than one/i)[0]),
    ['conditional','panic','custom','conditional','custom','More than one','custom'])
  assert.equal(rustTargetSelector({test:tests[4],targetPath:'src/lib.rs',sources}),'')
  assert.equal(rustTargetSelector({test:tests[6],targetPath:'tests/harness.rs',sources}),'')
})

test('marks Rust assertion sites with their exact columns and treats apparent macro shadows conservatively', () => {
  const {tests} = fixture({
    'src/lib.rs':[
      'mod local { pub fn helper() {} }',
      'use local::*;',
      'macro_rules! assert_ne { ($l:expr, $r:expr) => {} }',
      '#[cfg(test)] mod tests {',
      '    use super::*;',
      '    #[test] fn check() {',
      '        let _ = "🐱"; assert_eq!(1, 1);',
      '        assert_ne!(1, 2);',
      '        std::assert_eq!(1, 1);',
      '        defer!(assert_eq!(1, 1));',
      '\tassert!(true, "known literal");',
      '        assert!(false, "dynamic {}", 1);',
      '    }',
      '}',
    ].join('\n'),
  })
  assert.deepEqual(tests[0].assertions.map(({line,column,attributable}) => [line,column,attributable]),
    [[7,22,false],[8,9,false],[9,14,false],[10,16,false],[11,5,true],[12,9,false]])
  assert.equal(tests[0].assertions[4].panicMessage,'known literal')
})

test('keeps benign Rust cfg attributes and ignores assertion imports from unrelated sibling modules', () => {
  const source = [
    '#![cfg_attr(docsrs, feature(doc_cfg))]',
    '#![cfg_attr(not(test), no_std)]',
    '#[cfg(not(test))] fn release_only() -> u8 { 7 }',
    '#[cfg_attr(test, derive(PartialEq))] struct Wrapper(u8);',
    'mod unrelated { use std::io::prelude::*; }',
    'fn value() -> u8 { 1 }',
    '#[cfg(all(test))] mod checks {',
    '    use super::*;',
    '    #[test] fn check() { assert_eq!(value(), 1); }',
    '}',
  ].join('\n')
  const {tests,rustTestFiles} = fixture({'src/lib.rs':source})
  assert.equal(tests[0].reason,undefined)
  assert.equal(tests[0].assertions[0].attributable,true)
  assert.equal(rustTestFiles.has('src/lib.rs'),false)
  assert.equal(rustEditable('src/lib.rs',source),true)
  assert.doesNotThrow(() => validateRustEdit('src/lib.rs',source,source.replace('{ 1 }','{ 2 }')))
  assert.doesNotThrow(() => validateRustEdit('src/lib.rs',source,source.replace('{ 7 }','{ 8 }')))
  const exported = fixture({'src/lib.rs':source.replace('use std::io::prelude::*;',
    '#[macro_export] macro_rules! assert_eq { ($l:expr, $r:expr) => {} }')})
  assert.equal(exported.tests[0].assertions[0].attributable,false)
})

test('protects Rust include sources used only by tests and declines ambiguous edit scope', () => {
  const files = {
    'src/lib.rs':'#[cfg(test)] mod checks { include!("helpers.rs"); #[test] fn check() {} }',
    'src/helpers.rs':'fn helper() {}',
    'src/another.rs':'fn another() {}',
  }
  assert.deepEqual([...fixture(files).rustTestFiles],['src/helpers.rs'])
  files['src/lib.rs'] = files['src/lib.rs'].replace('"helpers.rs"','concat!("helpers", ".rs")')
  const {rustTestFiles,warnings} = fixture(files)
  assert.deepEqual([...rustTestFiles].sort(),Object.keys(files).sort())
  assert.match(warnings[0],/Rust source experiments are unavailable/)
})

test('limits mixed Rust edits to existing implementation bodies while preserving captured test code', () => {
  const before = [
    'const VALUE: i32 = 2;',
    'pub fn add() -> i32 { 3 + VALUE }',
    '#[cfg(test)]',
    'mod checks {',
    '    use super::*;',
    '    fn helper() {}',
    '    #[test]',
    '    fn check() { helper(); assert_eq!(add(), 5); }',
    '}',
  ].join('\r\n')
  assert.equal(rustEditable('src/lib.rs',before),true)
  assert.doesNotThrow(() => validateRustEdit('src/lib.rs',before,before.replace('3 + VALUE','3 - VALUE')))
  assert.doesNotThrow(() => validateRustEdit('src/lib.rs',before,before.replace('i32 = 2','i32 = 7')))
  for (const [from,to] of [
    ['fn add','fn subtract'],
    ['3 + VALUE','3 +\r\n VALUE'],
    ['3 + VALUE','/* 3 + VALUE'],
    ['3 + VALUE','3 + VALUE }\r\n#[test] fn added() {'],
    ['3 + VALUE','{ #![allow(unused)] 3 + VALUE }'],
    ['mod checks','mod decoy'],
    ['fn helper() {}','fn helper() { panic!() }'],
    ['#[test]','// #[test]'],
    ['assert_eq!(add(), 5)','assert_eq!(add(), 2)'],
  ]) assert.throws(() => validateRustEdit('src/lib.rs',before,before.replace(from,to)),/Rust/)
  assert.equal(rustEditable('tests/integration.rs','fn helper() {}'),false)
  assert.equal(rustEditable('src/checks.rs','#![cfg(test)]\nfn helper() {}'),false)
  assert.equal(rustEditable('src/lib.rs','some_macro! { fn helper() {} }'),false)
  assert.equal(rustEditable('src/lib.rs','#! /* comment */ [cfg(test)]\nfn helper() {}'),false)
  assert.equal(rustEditable('src/lib.rs','#[custom_generator]\nfn helper() {}'),false)
  assert.equal(rustEditable('build.rs','fn main() {}'),false)
})

test('reports incomplete files and skips oversized inputs', () => {
  const {tests,warnings} = fixture({
    'test/huge.test.js':' '.repeat(512 * 1024 + 1),
    'test/incomplete.test.js':"import test from 'node:test'\ntest('unbalanced', () => {",
  })
  assert.deepEqual(tests,[])
  assert.ok(warnings.some(warning => /size limit/.test(warning)))
  assert.ok(warnings.some(warning => /unbalanced/.test(warning)))
})

test('warns about platform-bound Go tests and blocks duplicate selectors across sibling files', () => {
  const {tests,warnings} = fixture({
    'go.mod':'module example.test/project',
    'add_linux_test.go':'//go:build linux\n\npackage math\nimport "testing"\nfunc TestAdd(t *testing.T) {}',
    'add_windows_test.go':'package math\nimport "testing"\nfunc TestAdd(t *testing.T) {}',
    'sub/add_test.go':'package math\nimport "testing"\nfunc TestAdd(t *testing.T) {}',
  })
  assert.deepEqual(tests.map(entry => Boolean(entry.reason)),[true,true,false])
  assert.equal(warnings.length,2)
  assert.ok(warnings.every(warning => warning.includes('selected runtime')))
})
