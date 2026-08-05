import { strict as assert } from 'node:assert';
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';

import {
  DEFAULT_UNIT_TEST_TIMEOUT_MS,
  RunnerError,
  runUnitTest,
  UNIT_TEST_TEMP_DIR_PREFIX,
} from '../src/adapters/unit-test-runner.js';
import type { UnitTestRunner } from '../src/core/types.js';

/**
 * These tests spawn REAL `node --import tsx --test` subprocesses, so they are
 * the slowest in the suite; fixtures are tiny and the timeout test uses a
 * short override to keep the suite fast. Per PLAN task 20, the fixtures are
 * generated into a temp dir at load time — nothing is added to data/unit-tests/.
 */

/** Temp home for the generated fixture files (prefix ≠ the runner's own prefix). */
const fixtureDir = mkdtempSync(join(tmpdir(), 'routebench-runner-fixture-'));
after(() => rmSync(fixtureDir, { recursive: true, force: true }));

// The real fixtures live inside this repo, whose package.json says
// "type": "module". A bare temp dir has no package.json, so tsx would compile
// a .test.ts fixture as CJS and reject its top-level await — mirror the repo
// by marking the fixture dir as an ESM package.
writeFileSync(join(fixtureDir, 'package.json'), '{ "type": "module" }\n', 'utf8');

/**
 * The fixture follows the fixture ↔ runner convention: it imports the code
 * under test via the ROUTEBENCH_CODE_UNDER_TEST env var — which also makes
 * every passing run implicit proof that the env var reaches the subprocess.
 */
const answerFixtureSource = `import test from 'node:test';
import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';

const codePath = process.env.ROUTEBENCH_CODE_UNDER_TEST;
if (codePath === undefined || codePath === '') {
  throw new Error('ROUTEBENCH_CODE_UNDER_TEST is not set');
}

const { answer } = await import(pathToFileURL(codePath).href);

test('answer() returns 42', () => {
  assert.equal(answer(), 42);
});
`;

const answerFixturePath = join(fixtureDir, 'answer.test.ts');
writeFileSync(answerFixturePath, answerFixtureSource, 'utf8');

const passingCode = 'export function answer() {\n  return 42;\n}\n';
const failingCode = 'export function answer() {\n  return 41;\n}\n';
const syntaxErrorCode = 'export function answer( {\n  return 42;\n';
const hangingCode = 'while (true) {}\nexport function answer() {\n  return 42;\n}\n';

/** Names of runner temp dirs currently present in os.tmpdir(). */
function runnerTempDirNames(): Set<string> {
  return new Set(
    readdirSync(tmpdir()).filter((name) => name.startsWith(UNIT_TEST_TEMP_DIR_PREFIX)),
  );
}

/**
 * Snapshot BEFORE any runUnitTest call in this file; the cleanup test at the
 * end compares against it. node:test runs the tests in this file sequentially,
 * so by then both the passing and failing paths have executed.
 */
const runnerTempDirsBeforeAnyRun = runnerTempDirNames();

describe('runUnitTest', () => {
  it('conforms to the UnitTestRunner contract', () => {
    // Compile-time: the optional timeout parameter must not break the
    // two-argument (code, testFile) => boolean shape.
    const runner: UnitTestRunner = runUnitTest;
    assert.equal(typeof runner, 'function');
    assert.equal(DEFAULT_UNIT_TEST_TIMEOUT_MS, 30_000);
  });

  it('returns true when the code passes the fixture (env var reaches the subprocess)', () => {
    assert.equal(runUnitTest(passingCode, answerFixturePath), true);
  });

  it('returns false when the code runs but fails the fixture', () => {
    assert.equal(runUnitTest(failingCode, answerFixturePath), false);
  });

  it('returns false when the code has a syntax error', () => {
    assert.equal(runUnitTest(syntaxErrorCode, answerFixturePath), false);
  });

  it('returns false for a nonexistent fixture path', () => {
    const missingFixturePath = join(fixtureDir, 'does-not-exist.test.ts');
    assert.equal(runUnitTest(passingCode, missingFixturePath), false);
  });

  it('kills hanging code at the timeout and returns false', () => {
    // Short override so the suite stays fast; the loop hangs the import itself.
    assert.equal(runUnitTest(hangingCode, answerFixturePath, 3_000), false);
  });

  it('leaves no temp dirs behind (pass, fail, and timeout paths all ran above)', () => {
    const leftovers = [...runnerTempDirNames()].filter(
      (name) => !runnerTempDirsBeforeAnyRun.has(name),
    );
    assert.deepEqual(leftovers, []);
  });

  it('RunnerError is a typed error carrying its cause', () => {
    const cause = new Error('spawn ENOENT');
    const runnerError = new RunnerError('unit-test subprocess could not be started', cause);
    assert.ok(runnerError instanceof Error);
    assert.equal(runnerError.name, 'RunnerError');
    assert.equal(runnerError.cause, cause);
  });
});
