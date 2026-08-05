/**
 * Unit-test fixture for task t040 (parseQueryString — medium tier).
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

const { parseQueryString } = await import(pathToFileURL(codePath).href);

test('parseQueryString is a named export and a function', () => {
  assert.equal(typeof parseQueryString, 'function');
});

test('two simple pairs: "a=1&b=two"', () => {
  assert.deepEqual(parseQueryString('a=1&b=two'), { a: '1', b: 'two' });
});

test('numeric-looking values stay strings: "n=42"', () => {
  const result = parseQueryString('n=42');
  assert.deepEqual(result, { n: '42' });
  assert.equal(typeof result.n, 'string');
});

test('splits at the first "=" only: "token=a=b"', () => {
  assert.deepEqual(parseQueryString('token=a=b'), { token: 'a=b' });
});

test('percent-decodes values: "city=San%20Diego"', () => {
  assert.deepEqual(parseQueryString('city=San%20Diego'), { city: 'San Diego' });
});

test('"+" decodes to a space in both keys and values: "first+name=Ada+L"', () => {
  assert.deepEqual(parseQueryString('first+name=Ada+L'), { 'first name': 'Ada L' });
});

test('pair without "=" maps to the empty string: "flag"', () => {
  assert.deepEqual(parseQueryString('flag'), { flag: '' });
});

test('later duplicate key overwrites the earlier one: "x=1&x=2"', () => {
  assert.deepEqual(parseQueryString('x=1&x=2'), { x: '2' });
});

test('empty segments are skipped: "a=1&&b=2" and "&a=1&"', () => {
  assert.deepEqual(parseQueryString('a=1&&b=2'), { a: '1', b: '2' });
  assert.deepEqual(parseQueryString('&a=1&'), { a: '1' });
});

test('empty input string returns an empty object', () => {
  assert.deepEqual(parseQueryString(''), {});
});

test('kitchen sink: mixed rules in one query', () => {
  assert.deepEqual(
    parseQueryString('q=hello+world&lang=en&flag&x=1&x=2&note=a%3Db%3Dc&&city=San%20Diego'),
    { q: 'hello world', lang: 'en', flag: '', x: '2', note: 'a=b=c', city: 'San Diego' },
  );
});
