/**
 * Oracle + all metric computations. Pure: no I/O, no clock, no logging, no
 * randomness. Everything is deterministic — iteration follows the input task
 * order (which also fixes floating-point summation order), never object-key
 * enumeration of unsorted maps.
 *
 * Binding definitions implemented here (CLAUDE.md + PLAN.md rulings):
 *
 * - **oracle** — the cheapest passing config per task, by that task's cached
 *   `cost_usd`. Cost ties break by config-table order nano → mini → mini-hi →
 *   full → full-hi. Computed here in metrics, never implemented as a strategy.
 * - **pass_rate** — fraction of tasks whose decision passed (the CHOSEN, i.e.
 *   final, config's cached `pass` bit).
 * - **total_cost_usd**, **p50/p95 latency** — escalated decisions sum BOTH
 *   hops' cost and latency (known trap: under-summing flatters cascade).
 *   Percentiles are nearest-rank (see nearestRankPercentile).
 * - **over_routing_rate** — chose a config costlier than the oracle's when the
 *   oracle's would have passed. "Costlier" compares the CHOSEN (final) config's
 *   per-task cached cost against the oracle config's per-task cached cost — an
 *   escalated decision's extra hop spend shows up in total_cost_usd and regret,
 *   not in this comparison. Per Ambiguity 7c the chosen config must itself have
 *   PASSED to count as over-routing (see below).
 * - **under_routing_rate** — chose a config that failed where some costlier
 *   config passes (strictly greater per-task cached cost, `pass === true`).
 * - **regret** — per Ambiguity 12: ratio of SUMMED costs,
 *   sum(strategy cost) ÷ sum(oracle cost), restricted to tasks where both the
 *   strategy's chosen config and the oracle's config pass. The strategy cost is
 *   the full amount paid on the task (all hops), the oracle cost is the oracle
 *   config's cached cost.
 *
 * Ambiguity 7 rulings:
 * - (a) Tasks where NO config passes are excluded from regret and from both
 *   routing-rate buckets. The oracle's total-cost row still charges the
 *   cheapest cached config's cost (and its latency) on those tasks, and the
 *   all-fail count is reported separately (OracleResult.allFailCount).
 * - (b) The denominator for BOTH over_routing_rate and under_routing_rate is
 *   the number of tasks with a passing oracle.
 * - (c) A chosen config that failed while only CHEAPER configs pass lands in
 *   NEITHER bucket. Implementation: over-routing additionally requires the
 *   chosen config to have passed (paying more than the oracle for a success),
 *   under-routing requires it to have failed with a costlier passing config
 *   available — which makes the two buckets mutually exclusive.
 *
 * Ambiguity 4: metrics are computed from ENRICHED in-memory decisions. The
 * serialized decisions.jsonl line carries no latency or hop history, so the
 * caller passes an EnrichedDecision per task with the full hop list (the
 * policy-ladder prefix ending at the chosen config for escalated decisions, a
 * single element otherwise); every hop is looked up in the CacheIndex.
 *
 * Edge-case policy (documented + tested):
 * - Empty task list: pass_rate, total_cost_usd, both percentiles, both routing
 *   rates and escalated_count are 0; regret is undefined.
 * - regret is undefined when no task qualifies (no task where both the
 *   strategy and the oracle pass), or when the qualifying oracle-cost sum is 0
 *   (a degenerate fixture; the ratio would be meaningless).
 * - Incomplete data is an error, never a silent skip: a task with zero cache
 *   entries, a missing/duplicate/unknown decision, an empty hop list, an
 *   uncached hop, or an oracle result missing for a task throws MetricsError.
 */

import type { CacheEntry, CacheIndex, ConfigId, Task } from './types.js';

/**
 * Config-table order from CLAUDE.md: nano → mini → mini-hi → full → full-hi.
 * Breaks per-task cost ties when selecting the oracle (and the cheapest config
 * charged on all-fail tasks): the earlier config wins.
 */
export const CONFIG_TABLE_ORDER: readonly ConfigId[] = [
  'nano',
  'mini',
  'mini-hi',
  'full',
  'full-hi',
];

/** Thrown for inconsistent metric inputs (see the module doc's edge-case policy). */
export class MetricsError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'MetricsError';
  }
}

/**
 * One strategy decision for one task, enriched with its hop history
 * (Ambiguity 4). The hops are the configs actually paid for, in order: for an
 * escalated decision the policy-ladder prefix ending at the chosen config, for
 * a direct decision a single element. The LAST hop is the chosen config; a
 * decision is escalated iff it has more than one hop.
 */
export interface EnrichedDecision {
  task_id: string;
  hops: readonly ConfigId[];
}

/** The oracle's outcome for one task. */
export interface OracleTaskOutcome {
  task_id: string;
  /**
   * Cheapest passing config by per-task cached cost (ties → config-table
   * order), or undefined when no cached config passes the task.
   */
  config: ConfigId | undefined;
  /**
   * The cost charged to the oracle on this task: the oracle config's cached
   * cost, or — per Ambiguity 7a — the cheapest cached config's cost when every
   * config fails.
   */
  cost_usd: number;
  /** Latency of the charged config (same selection rule as cost_usd). */
  latency_ms: number;
}

export interface OracleResult {
  /** One outcome per task, in input task order. */
  perTask: readonly OracleTaskOutcome[];
  /** Number of tasks where NO cached config passes (reported separately per Ambiguity 7a). */
  allFailCount: number;
}

/**
 * The comparison-table row for one strategy (or the oracle bound). Field names
 * match the binding metric names in CLAUDE.md; regret is undefined when no
 * task qualifies for it (see the module doc).
 */
export interface StrategyMetrics {
  pass_rate: number;
  total_cost_usd: number;
  latency_p50_ms: number;
  latency_p95_ms: number;
  over_routing_rate: number;
  under_routing_rate: number;
  regret: number | undefined;
  /** Number of decisions with more than one hop. */
  escalated_count: number;
}

/**
 * Nearest-rank percentile: the ceil(P/100 × N)-th smallest value (1-indexed).
 * Deterministic, no interpolation. The rank is computed as
 * ceil((P × N) / 100), which is exact for integer percentiles (no 0.95-style
 * floating-point representation error can shift the rank).
 *
 * Edge cases: an empty sample returns 0 (documented choice — it keeps metric
 * rows for empty task sets total and printable); a percentile outside (0, 100]
 * throws MetricsError. The input array is not mutated.
 */
export function nearestRankPercentile(values: readonly number[], percentile: number): number {
  if (!(percentile > 0 && percentile <= 100)) {
    throw new MetricsError(`percentile must be in (0, 100], got ${percentile}`);
  }
  if (values.length === 0) return 0;
  const sortedValues = [...values].sort((left, right) => left - right);
  const rank = Math.ceil((percentile * sortedValues.length) / 100);
  return sortedValues[rank - 1];
}

/** All cached entries for a task, in config-table order. */
function cachedEntriesInTableOrder(cache: CacheIndex, taskId: string): CacheEntry[] {
  const entries: CacheEntry[] = [];
  for (const config of CONFIG_TABLE_ORDER) {
    const entry = cache.get(taskId, config);
    if (entry !== undefined) entries.push(entry);
  }
  return entries;
}

/**
 * The entry with the smallest cost_usd. Strict `<` keeps the FIRST entry on
 * ties, so passing entries in config-table order yields the table-order
 * tie-break. Callers guarantee a non-empty list.
 */
function cheapestEntry(entries: readonly CacheEntry[]): CacheEntry {
  let cheapest = entries[0];
  for (const entry of entries) {
    if (entry.cost_usd < cheapest.cost_usd) cheapest = entry;
  }
  return cheapest;
}

/**
 * Compute the oracle bound per task: the cheapest passing config by per-task
 * cached cost (ties break by config-table order). Tasks where no cached config
 * passes get `config: undefined` and are charged the cheapest cached config's
 * cost and latency (Ambiguity 7a); their count is reported in allFailCount.
 *
 * Throws MetricsError for a task with zero cache entries — the oracle is
 * undefined without data.
 */
export function computeOracle(tasks: readonly Task[], cache: CacheIndex): OracleResult {
  const perTask: OracleTaskOutcome[] = [];
  let allFailCount = 0;

  for (const task of tasks) {
    const cachedEntries = cachedEntriesInTableOrder(cache, task.id);
    if (cachedEntries.length === 0) {
      throw new MetricsError(`task "${task.id}" has no cache entries; the oracle is undefined`);
    }
    const passingEntries = cachedEntries.filter((entry) => entry.pass);
    if (passingEntries.length === 0) {
      allFailCount += 1;
      const cheapest = cheapestEntry(cachedEntries);
      perTask.push({
        task_id: task.id,
        config: undefined,
        cost_usd: cheapest.cost_usd,
        latency_ms: cheapest.latency_ms,
      });
    } else {
      const cheapestPassing = cheapestEntry(passingEntries);
      perTask.push({
        task_id: task.id,
        config: cheapestPassing.config,
        cost_usd: cheapestPassing.cost_usd,
        latency_ms: cheapestPassing.latency_ms,
      });
    }
  }

  return { perTask, allFailCount };
}

/** Index decisions by task id, rejecting duplicates and unknown task ids. */
function indexDecisionsByTaskId(
  tasks: readonly Task[],
  decisions: readonly EnrichedDecision[],
): Map<string, EnrichedDecision> {
  const knownTaskIds = new Set(tasks.map((task) => task.id));
  const byTaskId = new Map<string, EnrichedDecision>();
  for (const decision of decisions) {
    if (!knownTaskIds.has(decision.task_id)) {
      throw new MetricsError(`decision references unknown task "${decision.task_id}"`);
    }
    if (byTaskId.has(decision.task_id)) {
      throw new MetricsError(`duplicate decision for task "${decision.task_id}"`);
    }
    byTaskId.set(decision.task_id, decision);
  }
  return byTaskId;
}

/** The cache entries for a decision's hops, in hop order; every hop must be cached. */
function lookUpHopEntries(cache: CacheIndex, decision: EnrichedDecision): CacheEntry[] {
  if (decision.hops.length === 0) {
    throw new MetricsError(`decision for task "${decision.task_id}" has an empty hop list`);
  }
  return decision.hops.map((hop) => {
    const entry = cache.get(decision.task_id, hop);
    if (entry === undefined) {
      throw new MetricsError(`cache has no entry for task "${decision.task_id}" × config "${hop}"`);
    }
    return entry;
  });
}

/**
 * True when some cached config on the task passes at a per-task cached cost
 * strictly greater than chosenCostUsd (the under-routing condition).
 */
function somePassingCostlierConfigExists(
  cache: CacheIndex,
  taskId: string,
  chosenCostUsd: number,
): boolean {
  return cachedEntriesInTableOrder(cache, taskId).some(
    (entry) => entry.pass && entry.cost_usd > chosenCostUsd,
  );
}

/**
 * Compute every binding metric for one strategy from its enriched decisions
 * (exactly one per task; anything else throws MetricsError). All semantics —
 * both-hop summing, denominators, bucketing, regret arithmetic, empty-input
 * behavior — are documented in the module doc above.
 */
export function computeStrategyMetrics(
  tasks: readonly Task[],
  decisions: readonly EnrichedDecision[],
  cache: CacheIndex,
  oracle: OracleResult,
): StrategyMetrics {
  const decisionByTaskId = indexDecisionsByTaskId(tasks, decisions);
  const oracleByTaskId = new Map(oracle.perTask.map((outcome) => [outcome.task_id, outcome]));

  let passCount = 0;
  let totalCostUsd = 0;
  let escalatedCount = 0;
  const latencies: number[] = [];

  let passingOracleCount = 0;
  let overRoutedCount = 0;
  let underRoutedCount = 0;

  let bothPassCount = 0;
  let bothPassStrategyCostUsd = 0;
  let bothPassOracleCostUsd = 0;

  for (const task of tasks) {
    const decision = decisionByTaskId.get(task.id);
    if (decision === undefined) {
      throw new MetricsError(`no decision for task "${task.id}"`);
    }
    const hopEntries = lookUpHopEntries(cache, decision);
    const chosenEntry = hopEntries[hopEntries.length - 1];

    let decisionCostUsd = 0;
    let decisionLatencyMs = 0;
    for (const hopEntry of hopEntries) {
      decisionCostUsd += hopEntry.cost_usd;
      decisionLatencyMs += hopEntry.latency_ms;
    }

    if (hopEntries.length > 1) escalatedCount += 1;
    if (chosenEntry.pass) passCount += 1;
    totalCostUsd += decisionCostUsd;
    latencies.push(decisionLatencyMs);

    const oracleOutcome = oracleByTaskId.get(task.id);
    if (oracleOutcome === undefined) {
      throw new MetricsError(`oracle result missing for task "${task.id}"`);
    }
    if (oracleOutcome.config === undefined) continue; // all-fail task: excluded from rates + regret (7a)

    passingOracleCount += 1;
    const chosenCachedCostUsd = chosenEntry.cost_usd;
    if (chosenEntry.pass && chosenCachedCostUsd > oracleOutcome.cost_usd) {
      overRoutedCount += 1;
    }
    if (!chosenEntry.pass && somePassingCostlierConfigExists(cache, task.id, chosenCachedCostUsd)) {
      underRoutedCount += 1;
    }
    if (chosenEntry.pass) {
      bothPassCount += 1;
      bothPassStrategyCostUsd += decisionCostUsd;
      bothPassOracleCostUsd += oracleOutcome.cost_usd;
    }
  }

  return {
    pass_rate: tasks.length === 0 ? 0 : passCount / tasks.length,
    total_cost_usd: totalCostUsd,
    latency_p50_ms: nearestRankPercentile(latencies, 50),
    latency_p95_ms: nearestRankPercentile(latencies, 95),
    over_routing_rate: passingOracleCount === 0 ? 0 : overRoutedCount / passingOracleCount,
    under_routing_rate: passingOracleCount === 0 ? 0 : underRoutedCount / passingOracleCount,
    regret:
      bothPassCount === 0 || bothPassOracleCostUsd === 0
        ? undefined
        : bothPassStrategyCostUsd / bothPassOracleCostUsd,
    escalated_count: escalatedCount,
  };
}

/**
 * The oracle's own comparison-table row, derived from an OracleResult:
 * - pass_rate — fraction of tasks where ANY config passes.
 * - total_cost_usd — sum of the charged costs (all-fail tasks charge the
 *   cheapest cached config per Ambiguity 7a).
 * - latency percentiles — over the charged configs' latencies.
 * - Routing rates are 0 and regret is 1 by identity (undefined when no task
 *   has a passing oracle, mirroring computeStrategyMetrics); never escalates.
 */
export function computeOracleMetrics(oracle: OracleResult): StrategyMetrics {
  const taskCount = oracle.perTask.length;
  let oraclePassCount = 0;
  let totalCostUsd = 0;
  let passingOracleCostUsd = 0;
  const latencies: number[] = [];

  for (const outcome of oracle.perTask) {
    totalCostUsd += outcome.cost_usd;
    latencies.push(outcome.latency_ms);
    if (outcome.config !== undefined) {
      oraclePassCount += 1;
      passingOracleCostUsd += outcome.cost_usd;
    }
  }

  return {
    pass_rate: taskCount === 0 ? 0 : oraclePassCount / taskCount,
    total_cost_usd: totalCostUsd,
    latency_p50_ms: nearestRankPercentile(latencies, 50),
    latency_p95_ms: nearestRankPercentile(latencies, 95),
    over_routing_rate: 0,
    under_routing_rate: 0,
    regret: oraclePassCount === 0 || passingOracleCostUsd === 0 ? undefined : 1,
    escalated_count: 0,
  };
}
