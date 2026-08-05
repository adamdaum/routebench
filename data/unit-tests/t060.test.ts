/**
 * Unit-test fixture for task t060 (mergeIntervals — hard tier).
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

const { mergeIntervals } = await import(pathToFileURL(codePath).href);

test('mergeIntervals is a named export and a function', () => {
  assert.equal(typeof mergeIntervals, 'function');
});

test('worked example: [[1,3],[6,9],[2,5]] merges the unsorted overlap into [[1,5],[6,9]]', () => {
  assert.deepEqual(
    mergeIntervals([
      [1, 3],
      [6, 9],
      [2, 5],
    ]),
    [
      [1, 5],
      [6, 9],
    ],
  );
});

test('worked example: touching chain [[1,2],[2,3],[3,4]] merges transitively into [[1,4]]', () => {
  assert.deepEqual(
    mergeIntervals([
      [1, 2],
      [2, 3],
      [3, 4],
    ]),
    [[1, 4]],
  );
});

test('worked example: empty input returns an empty array', () => {
  assert.deepEqual(mergeIntervals([]), []);
});

test('worked example: isolated zero-length interval [[7,7]] stays [[7,7]]', () => {
  assert.deepEqual(mergeIntervals([[7, 7]]), [[7, 7]]);
});

test('unsorted input: [[10,12],[0,1],[3,5],[4,8]] sorts and merges to [[0,1],[3,8],[10,12]]', () => {
  assert.deepEqual(
    mergeIntervals([
      [10, 12],
      [0, 1],
      [3, 5],
      [4, 8],
    ]),
    [
      [0, 1],
      [3, 8],
      [10, 12],
    ],
  );
});

test('containment: [[1,4],[2,3]] absorbs the inner interval into [[1,4]]', () => {
  assert.deepEqual(
    mergeIntervals([
      [1, 4],
      [2, 3],
    ]),
    [[1, 4]],
  );
});

test('touching endpoints merge (closed intervals): [[1,3],[3,5]] merges to [[1,5]]', () => {
  assert.deepEqual(
    mergeIntervals([
      [1, 3],
      [3, 5],
    ]),
    [[1, 5]],
  );
});

test('disjoint intervals stay separate and come back sorted by start: [[5,6],[1,2]] returns [[1,2],[5,6]]', () => {
  assert.deepEqual(
    mergeIntervals([
      [5, 6],
      [1, 2],
    ]),
    [
      [1, 2],
      [5, 6],
    ],
  );
});

test('zero-length interval touching a neighbour merges: [[2,2],[2,3]] merges to [[2,3]]', () => {
  assert.deepEqual(
    mergeIntervals([
      [2, 2],
      [2, 3],
    ]),
    [[2, 3]],
  );
});

test('isolated zero-length interval among others is preserved: [[0,1],[7,7]] stays [[0,1],[7,7]]', () => {
  assert.deepEqual(
    mergeIntervals([
      [0, 1],
      [7, 7],
    ]),
    [
      [0, 1],
      [7, 7],
    ],
  );
});

test('negative numbers and floats: [[-3.5,-1],[-1,0.5]] merges to [[-3.5,0.5]]', () => {
  assert.deepEqual(
    mergeIntervals([
      [-3.5, -1],
      [-1, 0.5],
    ]),
    [[-3.5, 0.5]],
  );
});

test('input is not mutated: neither the outer array nor any inner pair changes', () => {
  const input = [
    [3, 4],
    [1, 2],
    [2, 3],
  ];
  const snapshot = structuredClone(input);
  mergeIntervals(input);
  assert.deepEqual(input, snapshot);
});

test('result shares no inner-pair references with the input (mutating the result leaves the input unchanged)', () => {
  const input = [
    [10, 12],
    [1, 2],
  ];
  const result = mergeIntervals(input);
  result[0][0] = 999;
  assert.deepEqual(input, [
    [10, 12],
    [1, 2],
  ]);
});

test('single interval passes through as newly created arrays, not the input references', () => {
  const input = [[4, 9]];
  const result = mergeIntervals(input);
  assert.deepEqual(result, [[4, 9]]);
  assert.notEqual(result, input);
  assert.notEqual(result[0], input[0]);
});
