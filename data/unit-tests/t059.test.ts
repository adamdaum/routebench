/**
 * Unit-test fixture for task t059 (wildcardMatch — hard tier).
 *
 * Executed by the unit-test runner (src/adapters/unit-test-runner.ts): the
 * runner writes the model's extracted code verbatim to a temp module
 * (code-under-test.mjs), sets ROUTEBENCH_CODE_UNDER_TEST to its ABSOLUTE path,
 * and spawns `node --import tsx --test` against this file. It is deliberately
 * NOT matched by `npm test` (which globs only test/*.test.ts).
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';

const codePath = process.env.ROUTEBENCH_CODE_UNDER_TEST;
if (codePath === undefined || codePath === '') {
  throw new Error(
    'ROUTEBENCH_CODE_UNDER_TEST is not set — this fixture is executed by the unit-test runner (src/adapters/unit-test-runner.ts)',
  );
}

const { wildcardMatch } = await import(pathToFileURL(codePath).href);

test('wildcardMatch is a named export and a function', () => {
  assert.equal(typeof wildcardMatch, 'function');
});

test('pattern *.txt matches notes.txt', () => {
  assert.equal(wildcardMatch('*.txt', 'notes.txt'), true);
});

test('pattern a?c matches abc (? is exactly one character)', () => {
  assert.equal(wildcardMatch('a?c', 'abc'), true);
});

test('pattern a?c does not match ac (? cannot match zero characters)', () => {
  assert.equal(wildcardMatch('a?c', 'ac'), false);
});

test('pattern * matches the empty text and a long text', () => {
  assert.equal(wildcardMatch('*', ''), true);
  assert.equal(wildcardMatch('*', 'abcdefghijklmnopqrstuvwxyz0123456789'), true);
});

test('escaped star: pattern a\\*b matches the literal text a*b', () => {
  assert.equal(wildcardMatch('a\\*b', 'a*b'), true);
});

test('escaped star: pattern a\\*b does not match axb (an escaped star is not a wildcard)', () => {
  assert.equal(wildcardMatch('a\\*b', 'axb'), false);
});

test('empty pattern matches empty text', () => {
  assert.equal(wildcardMatch('', ''), true);
});

test('empty pattern does not match a non-empty text', () => {
  assert.equal(wildcardMatch('', 'a'), false);
});

test('pattern ? does not match the empty text', () => {
  assert.equal(wildcardMatch('?', ''), false);
});

test('matching is anchored to the whole text, not a substring', () => {
  assert.equal(wildcardMatch('a', 'ab'), false);
  assert.equal(wildcardMatch('*b', 'ab'), true);
});

test('matching is case-sensitive (pattern A does not match a)', () => {
  assert.equal(wildcardMatch('A', 'a'), false);
});

test('star backtracking: pattern *ab matches aab', () => {
  assert.equal(wildcardMatch('*ab', 'aab'), true);
});

test('star backtracking: pattern a*b*c matches aXbYbZc', () => {
  assert.equal(wildcardMatch('a*b*c', 'aXbYbZc'), true);
});

test('star backtracking: pattern *aab matches aaab', () => {
  assert.equal(wildcardMatch('*aab', 'aaab'), true);
});

test('star backtracking: pattern a*a*a matches aaa', () => {
  assert.equal(wildcardMatch('a*a*a', 'aaa'), true);
});

test('star backtracking: pattern a*a*a*a does not match aaa', () => {
  assert.equal(wildcardMatch('a*a*a*a', 'aaa'), false);
});

test('escaped backslash: pattern of two backslashes matches a single literal backslash', () => {
  assert.equal(wildcardMatch('\\\\', '\\'), true);
});

test('a trailing lone backslash in the pattern throws', () => {
  assert.throws(() => wildcardMatch('abc\\', 'abcx'));
});

test('consecutive stars behave like a single star', () => {
  assert.equal(wildcardMatch('**', ''), true);
  assert.equal(wildcardMatch('a**b', 'aXYb'), true);
});
