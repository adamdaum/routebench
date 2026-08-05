/**
 * Unit-test runner (PLAN task 20) — the IMPURE half of the unit_test grader.
 *
 * The pure grader (src/core/graders.ts) takes an injected UnitTestRunner; this
 * module provides the real one. Per the flagged PLAN assumption, this executes
 * MODEL-GENERATED CODE locally in a `node --test` subprocess with no sandboxing
 * beyond the subprocess itself.
 *
 * Fixture ↔ runner convention (see data/unit-tests/t037.test.ts):
 * 1. The model's extracted code is written VERBATIM to `code-under-test.mjs`
 *    inside a fresh temp dir (mkdtempSync under os.tmpdir()).
 * 2. The fixture is executed via `node --import tsx --test <absolute fixture
 *    path>` with ROUTEBENCH_CODE_UNDER_TEST set to the temp module's ABSOLUTE
 *    path; the fixture imports the code through that env var.
 * 3. Pass ⇔ the subprocess exits 0.
 *
 * Windows note: we spawn `process.execPath` (the running node binary) directly
 * — never a `tsx` .cmd shim, never `shell: true` — so this works identically
 * on Windows. The bare specifier in `--import tsx` is resolved by node
 * relative to the subprocess cwd, which is pinned to the REPO ROOT (derived
 * from this module's location, not process.cwd()) so tsx resolves from the
 * repo's node_modules even when the calling process runs in a temp cwd (as
 * the CLI subprocess tests do). `testFile`, by contrast, follows the
 * everything-resolves-relative-to-cwd assumption: relative paths are resolved
 * against process.cwd() BEFORE spawning.
 *
 * Error taxonomy (documented precisely because the boolean boundary is lossy):
 * - Fixture runs and fails, fixture file does not exist, code has a syntax
 *   error, or the subprocess exits non-zero / dies on a signal for any other
 *   reason → `false`. A nonexistent testFile needs no special-casing:
 *   `node --test <missing path>` exits non-zero on its own.
 * - Timeout (default 30 s) → `false`: hanging model code must not wedge `run`,
 *   and an infinite loop is a property of the code under test, i.e. a failure.
 * - Spawn-level failure (the subprocess could not be started at all, e.g.
 *   node missing — result.error set with a non-timeout cause) → throws
 *   RunnerError. This is an ENVIRONMENTAL error: silently returning false
 *   would mark every unit_test task failed and poison the cached ground truth
 *   (the "bad ground truth" trap), so the harness fails loudly instead.
 *
 * Nothing is written to stdout/stderr here (subprocess stdio is discarded);
 * the caller learns the outcome from the return value alone.
 *
 * Env: process.env is merged in (tsx resolution needs PATH etc.), but
 * NODE_TEST_* variables are STRIPPED. When the calling process is itself a
 * node:test child (as in this repo's own test suite), it carries
 * NODE_TEST_CONTEXT; inheriting it makes the spawned `node --test` believe it
 * is already inside a test-runner child and exit 0 WITHOUT running anything —
 * a silent false PASS.
 */

import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/** Default subprocess timeout — generous for tsx startup, finite so hanging model code cannot wedge `run`. */
export const DEFAULT_UNIT_TEST_TIMEOUT_MS = 30_000;

/**
 * Prefix of the temp dirs holding code-under-test modules. Exported so tests
 * can assert that no dirs with this prefix are left behind.
 */
export const UNIT_TEST_TEMP_DIR_PREFIX = 'routebench-unit-test-';

/** Repo root, derived from this module's location (src/adapters/ → up two). */
const repoRoot = fileURLToPath(new URL('../..', import.meta.url));

/**
 * Thrown when the test subprocess could not be STARTED (spawn-level failure,
 * e.g. the node binary is missing). Deliberately not a `false` return: an
 * environmental failure is not a property of the code under test, and folding
 * it into "fail" would silently poison cached pass/fail ground truth.
 */
export class RunnerError extends Error {
  constructor(message: string, cause?: unknown) {
    super(message, { cause });
    this.name = 'RunnerError';
  }
}

function isTimeoutError(error: Error): boolean {
  return (error as NodeJS.ErrnoException).code === 'ETIMEDOUT';
}

/**
 * Execute `testFile` against `code` per the fixture ↔ runner convention above.
 * Conforms to the UnitTestRunner contract (the trailing timeout parameter is
 * optional, so the two-argument shape is unchanged). Synchronous by contract —
 * uses spawnSync. Returns true ⇔ the fixture subprocess exits 0; see the
 * module docs for the full error taxonomy. The temp dir is ALWAYS removed,
 * pass or fail (try/finally).
 */
export function runUnitTest(
  code: string,
  testFile: string,
  timeoutMs: number = DEFAULT_UNIT_TEST_TIMEOUT_MS,
): boolean {
  const testFilePath = resolve(testFile);
  const tempDir = mkdtempSync(join(tmpdir(), UNIT_TEST_TEMP_DIR_PREFIX));
  try {
    const codeModulePath = join(tempDir, 'code-under-test.mjs');
    writeFileSync(codeModulePath, code, 'utf8');

    // Merge process.env, then strip node:test context vars — see module docs:
    // an inherited NODE_TEST_CONTEXT turns the child into a no-op that exits 0.
    const childEnv: NodeJS.ProcessEnv = {
      ...process.env,
      ROUTEBENCH_CODE_UNDER_TEST: codeModulePath,
    };
    for (const key of Object.keys(childEnv)) {
      if (/^NODE_TEST_/i.test(key)) {
        delete childEnv[key];
      }
    }

    const result = spawnSync(
      process.execPath,
      ['--import', 'tsx', '--test', testFilePath],
      {
        cwd: repoRoot,
        env: childEnv,
        stdio: 'ignore',
        timeout: timeoutMs,
        windowsHide: true,
      },
    );

    if (result.error !== undefined) {
      if (isTimeoutError(result.error)) {
        // Hanging model code, killed at the deadline → a failure of the code.
        return false;
      }
      throw new RunnerError(
        `unit-test subprocess could not be started for fixture "${testFilePath}"`,
        result.error,
      );
    }
    // Covers fixture failures, syntax errors in the code, a nonexistent
    // fixture path (node --test exits non-zero itself), and signal deaths
    // (status null ≠ 0).
    return result.status === 0;
  } finally {
    // maxRetries/retryDelay absorb transient Windows EBUSY/EPERM on freshly
    // exited subprocess files.
    rmSync(tempDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}
