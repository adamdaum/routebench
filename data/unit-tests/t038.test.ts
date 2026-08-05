/**
 * Unit-test fixture for task t038 (formatDuration — medium tier).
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

const { formatDuration } = await import(pathToFileURL(codePath).href);

test('formatDuration is a named export and a function', () => {
  assert.equal(typeof formatDuration, 'function');
});

test('zero seconds: 0 → "0s"', () => {
  assert.equal(formatDuration(0), '0s');
});

test('sub-minute values are unpadded: 5 → "5s"', () => {
  assert.equal(formatDuration(5), '5s');
});

test('upper edge of seconds-only form: 59 → "59s"', () => {
  assert.equal(formatDuration(59), '59s');
});

test('exactly one minute: 60 → "1m 00s"', () => {
  assert.equal(formatDuration(60), '1m 00s');
});

test('seconds are two-digit when minutes are present: 65 → "1m 05s"', () => {
  assert.equal(formatDuration(65), '1m 05s');
});

test('two-digit minutes stay unpadded and seconds pad: 600 → "10m 00s"', () => {
  assert.equal(formatDuration(600), '10m 00s');
});

test('upper edge of minutes form: 3599 → "59m 59s"', () => {
  assert.equal(formatDuration(3599), '59m 59s');
});

test('exactly one hour: 3600 → "1h 00m 00s"', () => {
  assert.equal(formatDuration(3600), '1h 00m 00s');
});

test('minutes and seconds two-digit under hours: 7325 → "2h 02m 05s"', () => {
  assert.equal(formatDuration(7325), '2h 02m 05s');
});

test('last second before a day: 86399 → "23h 59m 59s"', () => {
  assert.equal(formatDuration(86399), '23h 59m 59s');
});

test('no day rollover: 90000 → "25h 00m 00s"', () => {
  assert.equal(formatDuration(90000), '25h 00m 00s');
});
