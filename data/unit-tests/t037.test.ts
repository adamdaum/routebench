/**
 * Unit-test fixture for task t037 (slugify — medium tier).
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

const { slugify } = await import(pathToFileURL(codePath).href);

test('slugify is a named export and a function', () => {
  assert.equal(typeof slugify, 'function');
});

test('lowercases and drops punctuation: "Hello, World!" → "hello-world"', () => {
  assert.equal(slugify('Hello, World!'), 'hello-world');
});

test('underscores and repeated spaces become single hyphens, edges stripped', () => {
  assert.equal(slugify('  My_First  Post!  '), 'my-first-post');
});

test('an already-slugged string is unchanged', () => {
  assert.equal(slugify('already-slugged'), 'already-slugged');
});

test('consecutive hyphens collapse to one', () => {
  assert.equal(slugify('Multiple---Hyphens & Spaces'), 'multiple-hyphens-spaces');
});

test('digits are preserved', () => {
  assert.equal(slugify('123 Numbers OK'), '123-numbers-ok');
});

test('uppercase input comes back fully lowercased', () => {
  assert.equal(slugify('UPPERCASE TITLE'), 'uppercase-title');
});

test('empty string stays empty', () => {
  assert.equal(slugify(''), '');
});

test('a string of only punctuation becomes empty', () => {
  assert.equal(slugify('!!!???...'), '');
});
