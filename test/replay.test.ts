/**
 * PLAN task 17 tests — offline evaluation + the non-negotiable deterministic
 * replay: same policy + same cache ⇒ BYTE-IDENTICAL decisions.jsonl string.
 *
 * Tests are the I/O boundary, so reading the REAL 60-task file from disk is
 * allowed here; evaluate itself stays pure.
 */

import { strict as assert } from 'node:assert';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  CLASSIFIER_STRATEGY_NAME,
  EvaluateError,
  evaluate,
  serializeDecisionRow,
} from '../src/core/evaluate.js';
import { computeOracle, computeOracleMetrics, CONFIG_TABLE_ORDER } from '../src/core/metrics.js';
import {
  createAllStrategies,
  createCascadeStrategy,
  createClassifierStrategy,
  createFixedStrategy,
  fnv1a32,
  isTrainTask,
} from '../src/core/strategies/index.js';
import { parseTasks } from '../src/core/tasks.js';
import type {
  CacheEntry,
  CacheIndex,
  ConfigId,
  DecisionRow,
  Policy,
  Strategy,
  Task,
} from '../src/core/types.js';

// ---------------------------------------------------------------------------
// Fixtures + helpers
// ---------------------------------------------------------------------------

/** The binding decisions.jsonl schema key order (CLAUDE.md example line). */
const SCHEMA_KEY_ORDER = [
  'task_id',
  'strategy',
  'config',
  'reason',
  'escalated',
  'policy_version',
  'cost_usd',
  'pass',
] as const;

/** Registry order pinned by the strategies-registry tests. */
const REGISTRY_ORDER = [
  'fixed:nano',
  'fixed:mini',
  'fixed:mini-hi',
  'fixed:full',
  'fixed:full-hi',
  'cascade',
  'classifier',
] as const;

function makePolicy(): Policy {
  return {
    version: 'v-test',
    cascade: {
      ladder: ['nano', 'mini', 'full'],
      structural_check: {},
    },
    classifier: {
      seed: 42,
      train_split: 0.5,
      thresholds: { easy_max: 2, hard_min: 6 },
    },
  };
}

function makeTask(id: string, prompt: string): Task {
  return { id, tier: 'easy', prompt, grader: 'exact', expected: 'unused' };
}

function entry(
  task_id: string,
  config: ConfigId,
  cost_usd: number,
  latency_ms: number,
  pass: boolean,
  response: string,
): CacheEntry {
  return {
    task_id,
    config,
    response,
    tokens_in: 10,
    tokens_out: 10,
    latency_ms,
    cost_usd,
    pass,
    ts: '2026-01-01T00:00:00.000Z',
  };
}

/** Tiny deterministic in-test CacheIndex stub: entries() is insertion order. */
function buildCacheIndex(cacheEntries: readonly CacheEntry[]): CacheIndex {
  const byKey = new Map<string, CacheEntry>();
  for (const cacheEntry of cacheEntries) {
    byKey.set(`${cacheEntry.task_id}::${cacheEntry.config}`, cacheEntry);
  }
  return {
    get: (taskId, config) => byKey.get(`${taskId}::${config}`),
    entries: () => cacheEntries,
  };
}

function assertEvaluateError(operation: () => unknown, messagePattern: RegExp): void {
  assert.throws(operation, (error: unknown) => {
    assert.ok(error instanceof EvaluateError, `expected EvaluateError, got ${String(error)}`);
    assert.equal(error.name, 'EvaluateError');
    assert.match(error.message, messagePattern);
    return true;
  });
}

// ---------------------------------------------------------------------------
// The REAL 60-task set + a synthesized stub cache over it
// ---------------------------------------------------------------------------

const tasksFilePath = fileURLToPath(new URL('../data/tasks.jsonl', import.meta.url));

function loadRealTasks(): Task[] {
  return parseTasks(readFileSync(tasksFilePath, 'utf8'));
}

/**
 * SYNTHESIS RULE (documented so the fixture is stable): every task × every
 * config in CONFIG_TABLE_ORDER gets one entry (the fixed baselines route to
 * every config, so the full 60 × 5 grid — a superset of 60 × ladder — is
 * required). All fields derive deterministically from (task id, config):
 * - cost_usd    = (configIndex + 1) × taskNumber ÷ 1000 — strictly increasing
 *                 along the config table, so ladder prefixes are cheapest-first
 * - latency_ms  = 100 × (configIndex + 1) + taskNumber
 * - pass        = fnv1a32(`${taskId}|${config}|pass`) % 4 !== 0 (~75% pass)
 * - response    = structurally sound iff
 *                 fnv1a32(`${taskId}|${config}|structure`) % 2 === 0; sound
 *                 responses satisfy the grader-specific structural check
 *                 (parseable JSON / fenced code / non-empty text), unsound
 *                 responses are '' (fails every check) — this exercises
 *                 cascade escalation over the real task set
 * - ts          = a fixed constant (no clock anywhere)
 */
function synthesizeRealCacheEntries(tasks: readonly Task[]): CacheEntry[] {
  const entries: CacheEntry[] = [];
  for (const task of tasks) {
    const taskNumber = Number.parseInt(task.id.slice(1), 10);
    for (let configIndex = 0; configIndex < CONFIG_TABLE_ORDER.length; configIndex += 1) {
      const config = CONFIG_TABLE_ORDER[configIndex];
      const structurallySound = fnv1a32(`${task.id}|${config}|structure`) % 2 === 0;
      const soundResponse =
        task.grader === 'json_schema'
          ? '{"ok": true}'
          : task.grader === 'unit_test'
            ? '```js\nexport const answer = 1;\n```'
            : 'a structurally sound response';
      entries.push(
        entry(
          task.id,
          config,
          ((configIndex + 1) * taskNumber) / 1000,
          100 * (configIndex + 1) + taskNumber,
          fnv1a32(`${task.id}|${config}|pass`) % 4 !== 0,
          structurallySound ? soundResponse : '',
        ),
      );
    }
  }
  return entries;
}

const realTasks = loadRealTasks();
const realCache = buildCacheIndex(synthesizeRealCacheEntries(realTasks));
const realResult = evaluate(realTasks, realCache, makePolicy(), createAllStrategies());

// ---------------------------------------------------------------------------
// Deterministic replay (the non-negotiable test)
// ---------------------------------------------------------------------------

describe('deterministic replay — REAL registry + REAL 60-task set', () => {
  it('the real task set has 60 tasks (fixture precondition)', () => {
    assert.equal(realTasks.length, 60);
  });

  it('two invocations with the same inputs produce a byte-identical decisions string', () => {
    const again = evaluate(realTasks, realCache, makePolicy(), createAllStrategies());
    assert.equal(again.decisionsJsonl, realResult.decisionsJsonl);
  });

  it('byte-identical when tasks, cache, policy, and strategies are ALL recreated fresh', () => {
    const freshTasks = loadRealTasks();
    const freshCache = buildCacheIndex(synthesizeRealCacheEntries(freshTasks));
    const fresh = evaluate(freshTasks, freshCache, makePolicy(), createAllStrategies());
    assert.equal(fresh.decisionsJsonl, realResult.decisionsJsonl);
  });

  it('replay also reproduces every metric row exactly', () => {
    const freshTasks = loadRealTasks();
    const freshCache = buildCacheIndex(synthesizeRealCacheEntries(freshTasks));
    const fresh = evaluate(freshTasks, freshCache, makePolicy(), createAllStrategies());
    assert.deepEqual(
      fresh.perStrategy.map(({ strategy, metrics, heldOut }) => ({ strategy, metrics, heldOut })),
      realResult.perStrategy.map(({ strategy, metrics, heldOut }) => ({
        strategy,
        metrics,
        heldOut,
      })),
    );
    assert.deepEqual(fresh.oracleMetrics, realResult.oracleMetrics);
  });

  it('canonical shape: 60 × 7 LF-terminated lines, trailing newline, no CR', () => {
    const text = realResult.decisionsJsonl;
    assert.ok(text.endsWith('\n'), 'must end with a trailing newline');
    assert.ok(!text.includes('\r'), 'must contain no CR characters (LF endings only)');
    const lines = text.split('\n');
    assert.equal(lines.length, 60 * REGISTRY_ORDER.length + 1); // + '' after the final LF
    assert.equal(lines[lines.length - 1], '');
  });

  it('ordering is strategy-major: registry order outer, input task order inner', () => {
    const rows = realResult.decisionsJsonl
      .split('\n')
      .slice(0, -1)
      .map((line) => JSON.parse(line) as DecisionRow);
    const expectedPairs: string[] = [];
    for (const strategyName of REGISTRY_ORDER) {
      for (const task of realTasks) {
        expectedPairs.push(`${strategyName}|${task.id}`);
      }
    }
    assert.deepEqual(
      rows.map((row) => `${row.strategy}|${row.task_id}`),
      expectedPairs,
    );
  });

  it('the synthesized cache actually exercises escalation (fixture is not vacuous)', () => {
    const cascadeRows = realResult.perStrategy.find((s) => s.strategy === 'cascade');
    assert.ok(cascadeRows !== undefined);
    assert.ok(
      cascadeRows.rows.some((row) => row.escalated),
      'expected at least one escalated cascade decision',
    );
    assert.ok(
      cascadeRows.rows.some((row) => !row.escalated),
      'expected at least one non-escalated cascade decision',
    );
  });

  it('only the classifier strategy carries a held-out footnote', () => {
    for (const strategyEvaluation of realResult.perStrategy) {
      if (strategyEvaluation.strategy === CLASSIFIER_STRATEGY_NAME) {
        assert.ok(strategyEvaluation.heldOut !== undefined);
      } else {
        assert.equal(strategyEvaluation.heldOut, undefined);
      }
    }
  });
});

// ---------------------------------------------------------------------------
// Row schema + raw key order
// ---------------------------------------------------------------------------

describe('decision row schema (binding key order, no timestamps)', () => {
  it('every serialized line carries exactly the schema keys in schema order', () => {
    const lines = realResult.decisionsJsonl.split('\n').slice(0, -1);
    assert.ok(lines.length > 0);
    for (const line of lines) {
      const parsed = JSON.parse(line) as Record<string, unknown>;
      // JSON.parse preserves the textual key order, so this asserts the RAW order.
      assert.deepEqual(Object.keys(parsed), SCHEMA_KEY_ORDER);
      // Round-trip through the canonical serializer must reproduce the line
      // byte-for-byte — raw key order AND value formatting are canonical.
      assert.equal(serializeDecisionRow(parsed as unknown as DecisionRow), line);
    }
  });

  it('field types match the schema; escalated is always present as a boolean', () => {
    for (const strategyEvaluation of realResult.perStrategy) {
      for (const row of strategyEvaluation.rows) {
        assert.equal(typeof row.task_id, 'string');
        assert.equal(typeof row.strategy, 'string');
        assert.equal(typeof row.config, 'string');
        assert.equal(typeof row.reason, 'string');
        assert.equal(typeof row.escalated, 'boolean');
        assert.equal(row.policy_version, 'v-test');
        assert.equal(typeof row.cost_usd, 'number');
        assert.equal(typeof row.pass, 'boolean');
      }
    }
  });
});

// ---------------------------------------------------------------------------
// Hand-computed stub: hop summing, pass-from-final-config, single-hop rows
// ---------------------------------------------------------------------------

/**
 * Stub fixture (ladder nano → mini → full, structural_check {}):
 *
 *   task | nano                     | mini                     | full
 *   -----+--------------------------+--------------------------+---------------------
 *   tA   | 1 / 100 / FAIL / ''      | 2 / 200 / pass / 'ok'    | 4 / 400 / pass / 'ok'
 *   tB   | 1 / 100 / pass / ''      | 2 / 200 / pass / ''      | 4 / 400 / FAIL / 'x'
 *
 * Cascade walk ('' fails the exact-grader structural check, non-empty passes):
 *   tA: nano fails check → mini passes check → chosen mini, escalated,
 *       hops [nano, mini], cost 1 + 2 = 3, pass = mini's true.
 *   tB: nano and mini fail the check → last rung full unconditionally,
 *       escalated, hops [nano, mini, full], cost 1 + 2 + 4 = 7,
 *       pass = full's FALSE — even though earlier hops' pass bits are true.
 */
const stubTasks: readonly Task[] = [makeTask('tA', 'Say ok.'), makeTask('tB', 'Say ok too.')];
const stubCache = buildCacheIndex([
  entry('tA', 'nano', 1, 100, false, ''),
  entry('tA', 'mini', 2, 200, true, 'ok'),
  entry('tA', 'full', 4, 400, true, 'ok'),
  entry('tB', 'nano', 1, 100, true, ''),
  entry('tB', 'mini', 2, 200, true, ''),
  entry('tB', 'full', 4, 400, false, 'x'),
]);

describe('escalated rows sum ALL hop costs (hand-computed stub)', () => {
  const result = evaluate(stubTasks, stubCache, makePolicy(), [
    createCascadeStrategy(),
    createFixedStrategy('full'),
  ]);
  const cascadeRows = result.perStrategy[0].rows;
  const fixedFullRows = result.perStrategy[1].rows;

  it('two-hop escalation charges both hops (tA: 1 + 2 = 3, never just 2)', () => {
    assert.deepEqual(cascadeRows[0], {
      task_id: 'tA',
      strategy: 'cascade',
      config: 'mini',
      reason: cascadeRows[0].reason,
      escalated: true,
      policy_version: 'v-test',
      cost_usd: 3,
      pass: true,
    });
  });

  it('full-ladder escalation charges every rung (tB: 1 + 2 + 4 = 7)', () => {
    assert.equal(cascadeRows[1].escalated, true);
    assert.equal(cascadeRows[1].config, 'full');
    assert.equal(cascadeRows[1].cost_usd, 7);
  });

  it('pass comes from the FINAL config (tB fails via full despite passing earlier hops)', () => {
    assert.equal(cascadeRows[1].pass, false);
  });

  it('non-escalated decisions pay a single hop (fixed:full on tA costs 4, not 7)', () => {
    assert.deepEqual(fixedFullRows[0], {
      task_id: 'tA',
      strategy: 'fixed:full',
      config: 'full',
      reason: fixedFullRows[0].reason,
      escalated: false,
      policy_version: 'v-test',
      cost_usd: 4,
      pass: true,
    });
  });

  it('cascade metrics sum hop cost AND latency (total 10; latencies [300, 700])', () => {
    const cascadeMetrics = result.perStrategy[0].metrics;
    assert.equal(cascadeMetrics.total_cost_usd, 10);
    assert.equal(cascadeMetrics.latency_p50_ms, 300);
    assert.equal(cascadeMetrics.latency_p95_ms, 700);
    assert.equal(cascadeMetrics.escalated_count, 2);
  });

  it('the oracle row is present and matches a direct metrics computation', () => {
    const directOracle = computeOracle(stubTasks, stubCache);
    assert.deepEqual(result.oracle, directOracle);
    assert.deepEqual(result.oracleMetrics, computeOracleMetrics(directOracle));
    // Hand-check: tA → mini (2), tB → nano (1, its pass bit is true): total 3.
    assert.equal(result.oracleMetrics.total_cost_usd, 3);
    assert.equal(result.oracleMetrics.pass_rate, 1);
  });

  it('non-classifier strategies carry no held-out footnote', () => {
    assert.equal(result.perStrategy[0].heldOut, undefined);
    assert.equal(result.perStrategy[1].heldOut, undefined);
  });
});

// ---------------------------------------------------------------------------
// Typed-error guards
// ---------------------------------------------------------------------------

describe('evaluate — typed errors', () => {
  it('throws EvaluateError when an escalated config is not on the policy ladder', () => {
    const rogue: Strategy = {
      name: 'rogue',
      route: () => ({ config: 'mini-hi', reason: 'off-ladder jump', escalated: true }),
    };
    assertEvaluateError(
      () => evaluate(stubTasks, stubCache, makePolicy(), [rogue]),
      /escalated to config "mini-hi" .* not on the policy cascade ladder/,
    );
  });

  it('throws EvaluateError when a hop has no cache entry', () => {
    // The stub cache has no mini-hi entries; fixed:mini-hi needs them.
    assertEvaluateError(
      () => evaluate(stubTasks, stubCache, makePolicy(), [createFixedStrategy('mini-hi')]),
      /cache has no entry for task "tA" × config "mini-hi"/,
    );
  });

  it('throws EvaluateError on duplicate strategy names', () => {
    assertEvaluateError(
      () =>
        evaluate(stubTasks, stubCache, makePolicy(), [
          createFixedStrategy('nano'),
          createFixedStrategy('nano'),
        ]),
      /duplicate strategy name: "fixed:nano"/,
    );
  });
});

// ---------------------------------------------------------------------------
// Ambiguity 5: classifier held-out pass rate
// ---------------------------------------------------------------------------

describe('classifier held-out pass rate (Ambiguity 5)', () => {
  // Eight easy-prompt tasks (difficulty score 0 → first rung, nano). The pass
  // bit for nano is: even task number passes, odd fails. Split membership is
  // computed via isTrainTask — the same function evaluate uses — and the
  // expected counts are derived from the pass-bit rule directly.
  const heldOutPolicy = makePolicy();
  const heldOutTaskIds = ['tH01', 'tH02', 'tH03', 'tH04', 'tH05', 'tH06', 'tH07', 'tH08'];
  const heldOutTasks = heldOutTaskIds.map((id) => makeTask(id, 'Reply with the word pong.'));
  const passesOnNano = (id: string): boolean => Number.parseInt(id.slice(2), 10) % 2 === 0;
  const heldOutCache = buildCacheIndex(
    heldOutTaskIds.map((id) => entry(id, 'nano', 1, 100, passesOnNano(id), 'pong')),
  );

  const evalIds = heldOutTaskIds.filter((id) => !isTrainTask(id, heldOutPolicy));
  const trainIds = heldOutTaskIds.filter((id) => isTrainTask(id, heldOutPolicy));
  const expectedEvalPassCount = evalIds.filter(passesOnNano).length;

  const result = evaluate(heldOutTasks, heldOutCache, heldOutPolicy, [createClassifierStrategy()]);
  const classifierEvaluation = result.perStrategy[0];

  it('the seeded split puts tasks on both halves (fixture precondition)', () => {
    assert.ok(evalIds.length > 0, 'expected a non-empty eval half');
    assert.ok(trainIds.length > 0, 'expected a non-empty train half');
  });

  it('every decision routes to nano (score 0 → first rung; fixture precondition)', () => {
    for (const row of classifierEvaluation.rows) {
      assert.equal(row.config, 'nano');
    }
  });

  it('heldOut counts EVAL-half tasks only, with the hand-derived pass count', () => {
    assert.deepEqual(classifierEvaluation.heldOut, {
      evalTaskCount: evalIds.length,
      evalPassCount: expectedEvalPassCount,
      passRate: expectedEvalPassCount / evalIds.length,
    });
  });

  it('the overall table row still covers ALL tasks (4 even of 8 pass)', () => {
    assert.equal(classifierEvaluation.metrics.pass_rate, 0.5);
  });
});

// ---------------------------------------------------------------------------
// Empty-input edge cases
// ---------------------------------------------------------------------------

describe('evaluate — empty inputs', () => {
  it('empty task list: empty canonical string, zeroed metrics, empty held-out half', () => {
    const result = evaluate([], stubCache, makePolicy(), createAllStrategies());
    assert.equal(result.decisionsJsonl, '');
    assert.deepEqual(result.oracle, { perTask: [], allFailCount: 0 });
    assert.equal(result.perStrategy.length, REGISTRY_ORDER.length);
    for (const strategyEvaluation of result.perStrategy) {
      assert.deepEqual(strategyEvaluation.rows, []);
      assert.equal(strategyEvaluation.metrics.pass_rate, 0);
      assert.equal(strategyEvaluation.metrics.total_cost_usd, 0);
    }
    const classifierEvaluation = result.perStrategy.find(
      (s) => s.strategy === CLASSIFIER_STRATEGY_NAME,
    );
    assert.ok(classifierEvaluation !== undefined);
    assert.deepEqual(classifierEvaluation.heldOut, {
      evalTaskCount: 0,
      evalPassCount: 0,
      passRate: undefined,
    });
  });

  it('empty strategy list: empty canonical string and no strategy rows', () => {
    const result = evaluate(stubTasks, stubCache, makePolicy(), []);
    assert.equal(result.decisionsJsonl, '');
    assert.deepEqual(result.perStrategy, []);
    // The oracle is still computed — it depends only on tasks + cache.
    assert.equal(result.oracle.perTask.length, 2);
  });
});
