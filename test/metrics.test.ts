import { strict as assert } from 'node:assert';
import { describe, it } from 'node:test';

import {
  CONFIG_TABLE_ORDER,
  computeOracle,
  computeOracleMetrics,
  computeStrategyMetrics,
  MetricsError,
  nearestRankPercentile,
  type EnrichedDecision,
  type OracleResult,
} from '../src/core/metrics.js';
import type { CacheEntry, CacheIndex, ConfigId, Task } from '../src/core/types.js';

/** Minimal valid task; metrics only ever reads `id`. */
function task(id: string): Task {
  return { id, tier: 'easy', prompt: `prompt for ${id}`, grader: 'exact', expected: 'unused' };
}

/** Cache entry with only the metrics-relevant fields varying. */
function entry(
  task_id: string,
  config: ConfigId,
  cost_usd: number,
  latency_ms: number,
  pass: boolean,
): CacheEntry {
  return {
    task_id,
    config,
    response: 'response',
    tokens_in: 10,
    tokens_out: 10,
    latency_ms,
    cost_usd,
    pass,
    ts: '2026-01-01T00:00:00.000Z',
  };
}

/**
 * Tiny in-file CacheIndex stub (adapters do not exist yet). Deterministic:
 * entries() returns insertion order.
 */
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

function assertMetricsError(operation: () => unknown, messagePattern: RegExp): void {
  assert.throws(operation, (error: unknown) => {
    assert.ok(error instanceof MetricsError, `expected MetricsError, got ${String(error)}`);
    assert.equal(error.name, 'MetricsError');
    assert.match(error.message, messagePattern);
    return true;
  });
}

/**
 * Hand-computed fixture — every asserted number below is derived by hand from
 * this table (costs in whole USD and latencies in whole ms keep the arithmetic
 * exact):
 *
 *   task | nano             | mini             | mini-hi         | full
 *   -----+------------------+------------------+-----------------+------------------
 *   t1   | 1 / 100 / pass   | 2 / 200 / pass   | —               | 4 / 400 / pass
 *   t2   | 1 / 100 / FAIL   | 2 / 200 / pass   | —               | 4 / 400 / pass
 *   t3   | 1 / 100 / FAIL   | 2 / 200 / pass   | 2 / 250 / pass  | 4 / 400 / pass
 *   t4   | 2 / 100 / FAIL   | 1 / 200 / FAIL   | —               | 4 / 400 / FAIL
 *   t5   | 5 / 100 / FAIL   | 3 / 300 / pass   | —               | 2 / 150 / pass
 *   t6   | 1 / 100 / FAIL   | 2 / 200 / FAIL   | —               | 4 / 400 / pass
 *
 * Oracle per task (cheapest passing by per-task cost; ties → table order):
 *   t1 → nano (1, 100)
 *   t2 → mini (2, 200)
 *   t3 → mini (2, 200)      cost tie with mini-hi broken by table order
 *   t4 → none; charged mini (1, 200) — cheapest cached, NOT table-first (7a)
 *   t5 → full (2, 150)      a LATER table config wins on cost
 *   t6 → full (4, 400)
 *   allFailCount = 1 (t4)
 */
const fixtureTasks: readonly Task[] = ['t1', 't2', 't3', 't4', 't5', 't6'].map(task);

const fixtureCache = buildCacheIndex([
  entry('t1', 'nano', 1, 100, true),
  entry('t1', 'mini', 2, 200, true),
  entry('t1', 'full', 4, 400, true),
  entry('t2', 'nano', 1, 100, false),
  entry('t2', 'mini', 2, 200, true),
  entry('t2', 'full', 4, 400, true),
  entry('t3', 'nano', 1, 100, false),
  entry('t3', 'mini', 2, 200, true),
  entry('t3', 'mini-hi', 2, 250, true),
  entry('t3', 'full', 4, 400, true),
  entry('t4', 'nano', 2, 100, false),
  entry('t4', 'mini', 1, 200, false),
  entry('t4', 'full', 4, 400, false),
  entry('t5', 'nano', 5, 100, false),
  entry('t5', 'mini', 3, 300, true),
  entry('t5', 'full', 2, 150, true),
  entry('t6', 'nano', 1, 100, false),
  entry('t6', 'mini', 2, 200, false),
  entry('t6', 'full', 4, 400, true),
]);

/**
 * Fixture strategy decisions (hop lists per Ambiguity 4):
 *   t1 [nano]        cost 1, latency 100, pass — matches oracle exactly
 *   t2 [nano, mini]  ESCALATED: cost 1+2=3, latency 100+200=300, pass
 *   t3 [full]        cost 4, latency 400, pass — OVER (4 > oracle's 2, chosen passed)
 *   t4 [nano]        cost 2, latency 100, FAIL — all-fail task, excluded from rates
 *   t5 [nano]        cost 5, latency 100, FAIL — NEITHER bucket (7c: only cheaper configs pass)
 *   t6 [nano]        cost 1, latency 100, FAIL — UNDER (full at 4 > 1 passes)
 */
const fixtureDecisions: readonly EnrichedDecision[] = [
  { task_id: 't1', hops: ['nano'] },
  { task_id: 't2', hops: ['nano', 'mini'] },
  { task_id: 't3', hops: ['full'] },
  { task_id: 't4', hops: ['nano'] },
  { task_id: 't5', hops: ['nano'] },
  { task_id: 't6', hops: ['nano'] },
];

describe('CONFIG_TABLE_ORDER', () => {
  it('is the CLAUDE.md config table, cheapest-tier first', () => {
    assert.deepEqual(CONFIG_TABLE_ORDER, ['nano', 'mini', 'mini-hi', 'full', 'full-hi']);
  });
});

describe('nearestRankPercentile', () => {
  it('returns 0 for an empty sample (documented N=0 behavior)', () => {
    assert.equal(nearestRankPercentile([], 50), 0);
    assert.equal(nearestRankPercentile([], 95), 0);
  });

  it('returns the single element for N=1 at any percentile', () => {
    assert.equal(nearestRankPercentile([7], 50), 7);
    assert.equal(nearestRankPercentile([7], 95), 7);
    assert.equal(nearestRankPercentile([7], 1), 7);
  });

  it('p50 of N=4 is the 2nd smallest (rank ceil(2) = 2)', () => {
    assert.equal(nearestRankPercentile([10, 20, 30, 40], 50), 20);
  });

  it('p95 of N=4 is the maximum (rank ceil(3.8) = 4)', () => {
    assert.equal(nearestRankPercentile([10, 20, 30, 40], 95), 40);
  });

  it('p50 of N=5 is the 3rd smallest (rank ceil(2.5) = 3)', () => {
    assert.equal(nearestRankPercentile([10, 20, 30, 40, 50], 50), 30);
  });

  it('p95 of N=20 is the 19th smallest (rank 19 exactly, no float drift)', () => {
    const values = Array.from({ length: 20 }, (_, index) => (index + 1) * 10);
    assert.equal(nearestRankPercentile(values, 95), 190);
  });

  it('p100 is the maximum', () => {
    assert.equal(nearestRankPercentile([1, 2], 100), 2);
  });

  it('sorts unsorted input and does not mutate it', () => {
    const values = Object.freeze([30, 10, 50, 20, 40]);
    assert.equal(nearestRankPercentile(values, 50), 30);
    assert.deepEqual(values, [30, 10, 50, 20, 40]);
  });

  it('throws MetricsError for percentiles outside (0, 100]', () => {
    assertMetricsError(() => nearestRankPercentile([1], 0), /percentile must be in \(0, 100]/);
    assertMetricsError(() => nearestRankPercentile([1], 101), /percentile must be in \(0, 100]/);
    assertMetricsError(() => nearestRankPercentile([1], -5), /percentile must be in \(0, 100]/);
  });
});

describe('computeOracle', () => {
  const oracle = computeOracle(fixtureTasks, fixtureCache);

  it('picks the cheapest passing config per task, in input task order', () => {
    assert.deepEqual(oracle.perTask[0], { task_id: 't1', config: 'nano', cost_usd: 1, latency_ms: 100 });
    assert.deepEqual(oracle.perTask[1], { task_id: 't2', config: 'mini', cost_usd: 2, latency_ms: 200 });
    assert.deepEqual(oracle.perTask[5], { task_id: 't6', config: 'full', cost_usd: 4, latency_ms: 400 });
    assert.deepEqual(
      oracle.perTask.map((outcome) => outcome.task_id),
      ['t1', 't2', 't3', 't4', 't5', 't6'],
    );
  });

  it('breaks per-task cost ties by config-table order (t3: mini beats mini-hi at equal cost)', () => {
    assert.deepEqual(oracle.perTask[2], { task_id: 't3', config: 'mini', cost_usd: 2, latency_ms: 200 });
  });

  it('picks a later table config when it is cheaper (t5: full at 2 beats mini at 3)', () => {
    assert.deepEqual(oracle.perTask[4], { task_id: 't5', config: 'full', cost_usd: 2, latency_ms: 150 });
  });

  it('charges the cheapest cached config on an all-fail task (7a: t4 charges mini at 1, not nano)', () => {
    assert.deepEqual(oracle.perTask[3], { task_id: 't4', config: undefined, cost_usd: 1, latency_ms: 200 });
  });

  it('reports the all-fail count separately', () => {
    assert.equal(oracle.allFailCount, 1);
  });

  it('returns an empty result for an empty task list', () => {
    assert.deepEqual(computeOracle([], fixtureCache), { perTask: [], allFailCount: 0 });
  });

  it('throws MetricsError for a task with zero cache entries', () => {
    assertMetricsError(
      () => computeOracle([task('t99')], fixtureCache),
      /task "t99" has no cache entries/,
    );
  });
});

describe('computeOracleMetrics', () => {
  const oracleMetrics = computeOracleMetrics(computeOracle(fixtureTasks, fixtureCache));

  it('pass_rate is the fraction of tasks where ANY config passes (5 of 6)', () => {
    assert.equal(oracleMetrics.pass_rate, 5 / 6);
  });

  it('total_cost_usd sums charged costs, including the all-fail task (1+2+2+1+2+4 = 12)', () => {
    assert.equal(oracleMetrics.total_cost_usd, 12);
  });

  it('latency percentiles over charged latencies [100,150,200,200,200,400]: p50=200, p95=400', () => {
    assert.equal(oracleMetrics.latency_p50_ms, 200);
    assert.equal(oracleMetrics.latency_p95_ms, 400);
  });

  it('never over-routes, never under-routes, never escalates, regret is 1 by identity', () => {
    assert.equal(oracleMetrics.over_routing_rate, 0);
    assert.equal(oracleMetrics.under_routing_rate, 0);
    assert.equal(oracleMetrics.escalated_count, 0);
    assert.equal(oracleMetrics.regret, 1);
  });

  it('returns zeroed metrics with undefined regret for an empty oracle result', () => {
    const emptyOracle: OracleResult = { perTask: [], allFailCount: 0 };
    assert.deepEqual(computeOracleMetrics(emptyOracle), {
      pass_rate: 0,
      total_cost_usd: 0,
      latency_p50_ms: 0,
      latency_p95_ms: 0,
      over_routing_rate: 0,
      under_routing_rate: 0,
      regret: undefined,
      escalated_count: 0,
    });
  });
});

describe('computeStrategyMetrics — hand-computed fixture', () => {
  const oracle = computeOracle(fixtureTasks, fixtureCache);
  const metrics = computeStrategyMetrics(fixtureTasks, fixtureDecisions, fixtureCache, oracle);

  it('pass_rate: t1, t2, t3 pass out of 6 tasks', () => {
    assert.equal(metrics.pass_rate, 0.5);
  });

  it('total_cost_usd sums every hop of every decision (1+3+4+2+5+1 = 16)', () => {
    assert.equal(metrics.total_cost_usd, 16);
  });

  it('latency percentiles over per-decision latencies [100,100,100,100,300,400]: p50=100, p95=400', () => {
    assert.equal(metrics.latency_p50_ms, 100);
    assert.equal(metrics.latency_p95_ms, 400);
  });

  it('counts exactly one escalated decision (t2)', () => {
    assert.equal(metrics.escalated_count, 1);
  });

  it('over_routing_rate = 1/5: only t3 (chosen full at 4 passed; oracle mini at 2 would have)', () => {
    // Denominator 5 = tasks with a passing oracle (7b) — the all-fail t4 is excluded.
    // The comparison uses the CHOSEN config's cached cost, not the summed hop
    // cost: t2's summed cost (3) exceeds its oracle cost (2), but its chosen
    // config (mini, 2) equals the oracle's — a summed-cost implementation
    // would wrongly report 2/5 here.
    assert.equal(metrics.over_routing_rate, 0.2);
  });

  it('under_routing_rate = 1/5: only t6 (chosen nano failed; full at 4 > 1 passes)', () => {
    assert.equal(metrics.under_routing_rate, 0.2);
  });

  it('regret = 1.6 per Ambiguity 12: sum(strategy)/sum(oracle) over both-pass tasks', () => {
    // Both-pass tasks: t1 (1 vs 1), t2 (3 = both hops vs 2), t3 (4 vs 2).
    // Summed ratio: (1+3+4) / (1+2+2) = 8/5 = 1.6.
    // A mean-of-ratios implementation would give (1/1 + 3/2 + 4/2)/3 = 1.5 —
    // this fixture distinguishes the two.
    assert.equal(metrics.regret, 1.6);
  });

  it('is independent of decision array order (deterministic)', () => {
    const reversedDecisions = [...fixtureDecisions].reverse();
    const reversedMetrics = computeStrategyMetrics(
      fixtureTasks,
      reversedDecisions,
      fixtureCache,
      oracle,
    );
    assert.deepEqual(reversedMetrics, metrics);
  });
});

describe('computeStrategyMetrics — escalation sums BOTH hops (known trap)', () => {
  const escalationTasks = [task('tE')];
  const escalationCache = buildCacheIndex([
    entry('tE', 'nano', 1, 100, false),
    entry('tE', 'mini', 2, 200, true),
  ]);
  const oracle = computeOracle(escalationTasks, escalationCache);
  const metrics = computeStrategyMetrics(
    escalationTasks,
    [{ task_id: 'tE', hops: ['nano', 'mini'] }],
    escalationCache,
    oracle,
  );

  it('cost is the sum of both hops (1 + 2 = 3, never just the final hop)', () => {
    assert.equal(metrics.total_cost_usd, 3);
  });

  it('latency is the sum of both hops (100 + 200 = 300 at p50 and p95)', () => {
    assert.equal(metrics.latency_p50_ms, 300);
    assert.equal(metrics.latency_p95_ms, 300);
  });

  it('passes via the final hop and counts as escalated', () => {
    assert.equal(metrics.pass_rate, 1);
    assert.equal(metrics.escalated_count, 1);
  });

  it('regret uses the summed strategy cost (3/2 = 1.5) and the final config is not over-routing', () => {
    assert.equal(metrics.regret, 1.5);
    assert.equal(metrics.over_routing_rate, 0);
    assert.equal(metrics.under_routing_rate, 0);
  });
});

describe('computeStrategyMetrics — Ambiguity 7c neither bucket, isolated', () => {
  it('a failed choice with only cheaper passing configs is neither over- nor under-routed', () => {
    const neitherTasks = [task('t5')];
    const oracle = computeOracle(neitherTasks, fixtureCache);
    const metrics = computeStrategyMetrics(
      neitherTasks,
      [{ task_id: 't5', hops: ['nano'] }],
      fixtureCache,
      oracle,
    );
    // Chosen nano (cost 5) failed; the passing configs (mini at 3, full at 2)
    // are both CHEAPER — no costlier config passes, and a failed choice is
    // never over-routing, so the task lands in neither bucket despite the
    // denominator (passing oracle) being 1.
    assert.equal(metrics.over_routing_rate, 0);
    assert.equal(metrics.under_routing_rate, 0);
    assert.equal(metrics.pass_rate, 0);
    assert.equal(metrics.regret, undefined);
  });
});

describe('computeStrategyMetrics — empty inputs', () => {
  it('returns zeroed metrics with undefined regret for an empty task list', () => {
    assert.deepEqual(
      computeStrategyMetrics([], [], buildCacheIndex([]), { perTask: [], allFailCount: 0 }),
      {
        pass_rate: 0,
        total_cost_usd: 0,
        latency_p50_ms: 0,
        latency_p95_ms: 0,
        over_routing_rate: 0,
        under_routing_rate: 0,
        regret: undefined,
        escalated_count: 0,
      },
    );
  });
});

describe('computeStrategyMetrics — input validation', () => {
  const oracle = computeOracle(fixtureTasks, fixtureCache);

  it('throws MetricsError when a task has no decision', () => {
    assertMetricsError(
      () => computeStrategyMetrics(fixtureTasks, fixtureDecisions.slice(0, 5), fixtureCache, oracle),
      /no decision for task "t6"/,
    );
  });

  it('throws MetricsError on a duplicate decision for a task', () => {
    const withDuplicate = [...fixtureDecisions, { task_id: 't1', hops: ['mini'] as const }];
    assertMetricsError(
      () => computeStrategyMetrics(fixtureTasks, withDuplicate, fixtureCache, oracle),
      /duplicate decision for task "t1"/,
    );
  });

  it('throws MetricsError on a decision for an unknown task', () => {
    const withUnknown = [...fixtureDecisions, { task_id: 't99', hops: ['nano'] as const }];
    assertMetricsError(
      () => computeStrategyMetrics(fixtureTasks, withUnknown, fixtureCache, oracle),
      /decision references unknown task "t99"/,
    );
  });

  it('throws MetricsError on an empty hop list', () => {
    const decisions: EnrichedDecision[] = [...fixtureDecisions.slice(1), { task_id: 't1', hops: [] }];
    assertMetricsError(
      () => computeStrategyMetrics(fixtureTasks, decisions, fixtureCache, oracle),
      /decision for task "t1" has an empty hop list/,
    );
  });

  it('throws MetricsError when a hop is not in the cache', () => {
    const decisions: EnrichedDecision[] = [
      ...fixtureDecisions.slice(1),
      { task_id: 't1', hops: ['mini-hi'] }, // t1 has no mini-hi entry
    ];
    assertMetricsError(
      () => computeStrategyMetrics(fixtureTasks, decisions, fixtureCache, oracle),
      /cache has no entry for task "t1" × config "mini-hi"/,
    );
  });

  it('throws MetricsError when the oracle result is missing a task', () => {
    const emptyOracle: OracleResult = { perTask: [], allFailCount: 0 };
    assertMetricsError(
      () => computeStrategyMetrics(fixtureTasks, fixtureDecisions, fixtureCache, emptyOracle),
      /oracle result missing for task "t1"/,
    );
  });
});
