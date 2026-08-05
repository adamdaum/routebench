/**
 * Unit-test fixture for task t058 (parseRomanNumeral — hard tier).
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

const { parseRomanNumeral } = await import(pathToFileURL(codePath).href);

test('parseRomanNumeral is a named export and a function', () => {
  assert.equal(typeof parseRomanNumeral, 'function');
});

test('XIV parses to 14', () => {
  assert.equal(parseRomanNumeral('XIV'), 14);
});

test('MCMXCIV parses to 1994', () => {
  assert.equal(parseRomanNumeral('MCMXCIV'), 1994);
});

test('MMMCMXCIX parses to 3999 (the maximum)', () => {
  assert.equal(parseRomanNumeral('MMMCMXCIX'), 3999);
});

test('I parses to 1 (the minimum)', () => {
  assert.equal(parseRomanNumeral('I'), 1);
});

test('each remaining single symbol parses to its value', () => {
  assert.equal(parseRomanNumeral('V'), 5);
  assert.equal(parseRomanNumeral('L'), 50);
  assert.equal(parseRomanNumeral('D'), 500);
  assert.equal(parseRomanNumeral('M'), 1000);
});

test('all six subtractive pairs parse to their values', () => {
  assert.equal(parseRomanNumeral('IV'), 4);
  assert.equal(parseRomanNumeral('IX'), 9);
  assert.equal(parseRomanNumeral('XL'), 40);
  assert.equal(parseRomanNumeral('XC'), 90);
  assert.equal(parseRomanNumeral('CD'), 400);
  assert.equal(parseRomanNumeral('CM'), 900);
});

test('LVIII parses to 58', () => {
  assert.equal(parseRomanNumeral('LVIII'), 58);
});

test('the empty string throws', () => {
  assert.throws(() => parseRomanNumeral(''));
});

test('IIII throws (I may repeat at most 3 times; 4 is IV)', () => {
  assert.throws(() => parseRomanNumeral('IIII'));
});

test('IL throws (not a legal subtractive pair; 49 is XLIX)', () => {
  assert.throws(() => parseRomanNumeral('IL'));
});

test('MMMM throws (M may repeat at most 3 times; 4000 is out of range)', () => {
  assert.throws(() => parseRomanNumeral('MMMM'));
});

test('VV throws (V never repeats)', () => {
  assert.throws(() => parseRomanNumeral('VV'));
});

test('lowercase iv throws (uppercase only)', () => {
  assert.throws(() => parseRomanNumeral('iv'));
});

test('XIVX throws (not the canonical spelling of any value)', () => {
  assert.throws(() => parseRomanNumeral('XIVX'));
});

test('IC throws (not a legal subtractive pair; 99 is XCIX)', () => {
  assert.throws(() => parseRomanNumeral('IC'));
});

test('A1 throws (non-Roman characters)', () => {
  assert.throws(() => parseRomanNumeral('A1'));
});

test('leading whitespace throws', () => {
  assert.throws(() => parseRomanNumeral(' XIV'));
});
