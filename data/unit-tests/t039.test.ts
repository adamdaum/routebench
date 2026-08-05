/**
 * Unit-test fixture for task t039 (median — medium tier).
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

const { median } = await import(pathToFileURL(codePath).href);

test('median is a named export and a function', () => {
  assert.equal(typeof median, 'function');
});

test('odd length, unsorted: [3, 1, 2] → 2', () => {
  assert.equal(median([3, 1, 2]), 2);
});

test('even length is the mean of the two middle elements: [4, 1, 2, 3] → 2.5', () => {
  assert.equal(median([4, 1, 2, 3]), 2.5);
});

test('single element: [7] → 7', () => {
  assert.equal(median([7]), 7);
});

test('two elements average: [10, 4] → 7', () => {
  assert.equal(median([10, 4]), 7);
});

test('negative numbers: [-5, -1, -3] → -3', () => {
  assert.equal(median([-5, -1, -3]), -3);
});

test('duplicates: [2, 2, 4, 4] → 3', () => {
  assert.equal(median([2, 2, 4, 4]), 3);
});

test('floats: [1.5, 2.5, 10] → 2.5', () => {
  assert.equal(median([1.5, 2.5, 10]), 2.5);
});

test('larger unsorted array: [12, 4, 8, 2, 10, 6, 14, 0, 16] → 8', () => {
  assert.equal(median([12, 4, 8, 2, 10, 6, 14, 0, 16]), 8);
});

test('sort must be numeric, not lexicographic: [10, 9, 100] → 10', () => {
  assert.equal(median([10, 9, 100]), 10);
});

test('input array is not mutated', () => {
  const input = [5, 1, 4, 2, 3];
  const snapshot = [...input];
  const result = median(input);
  assert.equal(result, 3);
  assert.deepEqual(input, snapshot);
});
