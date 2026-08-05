/**
 * Unit-test fixture for task t057 (deepMerge — hard tier).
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

const { deepMerge } = await import(pathToFileURL(codePath).href);

test('deepMerge is a named export and a function', () => {
  assert.equal(typeof deepMerge, 'function');
});

test('flat merge with disjoint keys copies every key', () => {
  assert.deepEqual(deepMerge({ a: 1 }, { b: 2 }), { a: 1, b: 2 });
});

test('nested plain objects merge recursively', () => {
  assert.deepEqual(
    deepMerge({ a: 1, b: { x: 1, y: 2 } }, { b: { y: 9, z: 3 }, c: 4 }),
    { a: 1, b: { x: 1, y: 9, z: 3 }, c: 4 },
  );
});

test('arrays are replaced whole, never concatenated or element-merged', () => {
  assert.deepEqual(
    deepMerge({ list: [1, 2], cfg: { on: true } }, { list: [3] }),
    { list: [3], cfg: { on: true } },
  );
});

test('null replaces an object', () => {
  assert.deepEqual(deepMerge({ v: { deep: 1 } }, { v: null }), { v: null });
});

test('an object replaces a scalar', () => {
  assert.deepEqual(deepMerge({ v: 7 }, { v: { deep: 1 } }), { v: { deep: 1 } });
});

test('a scalar replaces an object', () => {
  assert.deepEqual(deepMerge({ v: { deep: 1 } }, { v: 7 }), { v: 7 });
});

test('empty override returns a deep-equal copy of base', () => {
  assert.deepEqual(deepMerge({ a: 1, b: { x: [1, 2] } }, {}), { a: 1, b: { x: [1, 2] } });
});

test('empty base returns a deep-equal copy of override', () => {
  assert.deepEqual(deepMerge({}, { a: 1, b: { x: [1, 2] } }), { a: 1, b: { x: [1, 2] } });
});

test('neither input is mutated by a deep nested merge', () => {
  const base = { a: 1, b: { x: 1, y: 2 }, list: [1, 2] };
  const override = { b: { y: 9, z: 3 }, list: [3] };
  const baseSnapshot = structuredClone(base);
  const overrideSnapshot = structuredClone(override);
  deepMerge(base, override);
  assert.deepEqual(base, baseSnapshot);
  assert.deepEqual(override, overrideSnapshot);
});

test('mutating the result never changes base or override (no shared references)', () => {
  const base = { cfg: { on: true }, list: [1, 2], b: { x: 1 } };
  const override = { b: { y: 2 }, opts: { mode: 'fast' }, tags: ['a'] };
  const result = deepMerge(base, override);
  result.cfg.on = false; // object branch copied from base only
  result.list.push(99); // array branch copied from base only
  result.b.x = 111; // base's half of a recursively merged branch
  result.b.y = 222; // override's half of a recursively merged branch
  result.opts.mode = 'slow'; // object branch copied from override only
  result.tags.push('z'); // array branch copied from override only
  assert.deepEqual(base, { cfg: { on: true }, list: [1, 2], b: { x: 1 } });
  assert.deepEqual(override, { b: { y: 2 }, opts: { mode: 'fast' }, tags: ['a'] });
});

test('three-level nesting merges recursively at every depth', () => {
  assert.deepEqual(
    deepMerge(
      { app: { db: { host: 'localhost', port: 5432 }, log: { level: 'info' } } },
      { app: { db: { port: 6543 }, cache: { ttl: 60 } } },
    ),
    {
      app: {
        db: { host: 'localhost', port: 6543 },
        log: { level: 'info' },
        cache: { ttl: 60 },
      },
    },
  );
});
