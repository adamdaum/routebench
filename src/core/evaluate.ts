/**
 * Offline evaluation — pure orchestration (PLAN task 17). Runs every strategy
 * over every task against the cache, producing decision rows, per-strategy
 * metrics, the oracle row, and the CANONICAL decisions.jsonl string. Never
 * calls the API; never performs I/O; never reads the clock (the serialized
 * line carries no timestamp by design).
 *
 * HOP RECONSTRUCTION (Ambiguity 4 — the binding assumption, guarded here):
 * - A NON-escalated decision paid for exactly one hop: [chosen config].
 * - An ESCALATED decision paid for the policy-ladder prefix ending at the
 *   chosen config (`policy.cascade.ladder.slice(0, chosenIndex + 1)`). This is
 *   the only reconstruction the serialized schema supports — the line carries
 *   no hop history — so an escalated decision whose config is NOT on the
 *   ladder throws EvaluateError: its hops cannot be reconstructed, and
 *   guessing would silently corrupt every cost number. Degenerate corollary:
 *   a strategy claiming `escalated: true` at the FIRST rung yields a
 *   single-hop prefix (it paid one hop; metrics will not count it escalated).
 * - Known trap: escalated rows must charge ALL hops. Both the row's cost_usd
 *   and the metrics (cost AND latency) sum the full hop list — under-summing
 *   flatters cascade.
 *
 * DECISION ROWS: one DecisionRow per task × strategy, keys per the binding
 * CLAUDE.md schema. `escalated` is always present as a boolean (absent/
 * undefined from the strategy's Decision serializes as false). `pass` is the
 * FINAL (chosen) config's cached pass bit — never an earlier hop's.
 * `policy_version` is copied from policy.version.
 *
 * CANONICAL decisions.jsonl STRING (byte-identical replay is the contract):
 * - Ordering is STRATEGY-MAJOR: for each strategy in the given registry
 *   order, for each task in the given task order — both orders are the
 *   caller's input orders, consulted as arrays (no map iteration, no sorting).
 * - Key order per line is exactly the schema order: task_id, strategy,
 *   config, reason, escalated, policy_version, cost_usd, pass —
 *   JSON.stringify of an object literal preserves string-key insertion order
 *   per ECMAScript, which serializeDecisionRow relies on.
 * - Lines are LF-separated with a single trailing newline; no CR characters.
 *   Zero rows (empty task list or empty strategy list) serialize as the empty
 *   string.
 * - No timestamps, no Date, no Math.random anywhere in this module: same
 *   inputs ⇒ byte-identical output.
 *
 * METRICS: computeOracle runs ONCE over (tasks, cache); each strategy gets
 * computeStrategyMetrics over its enriched (hop-bearing) decisions; the
 * oracle's own comparison-table row comes from computeOracleMetrics.
 *
 * AMBIGUITY 5 (classifier honesty): the comparison table covers all tasks for
 * every strategy, which flatters the classifier on its in-sample train half.
 * For any strategy named exactly "classifier" (CLASSIFIER_STRATEGY_NAME — the
 * registry's classifier; a renamed or additional classifier would need to
 * adopt the same name to get the footnote), evaluate additionally computes a
 * held-out-only pass rate over the EVAL-half tasks (membership via
 * isTrainTask) for the table footnote. It is exposed as
 * StrategyEvaluation.heldOut and is undefined for every other strategy.
 */

import {
  computeOracle,
  computeOracleMetrics,
  computeStrategyMetrics,
  type EnrichedDecision,
  type OracleResult,
  type StrategyMetrics,
} from './metrics.js';
import { isTrainTask } from './strategies/index.js';
import type {
  CacheEntry,
  CacheIndex,
  ConfigId,
  Decision,
  DecisionRow,
  Policy,
  Strategy,
  Task,
} from './types.js';

/**
 * Thrown for inputs evaluate cannot turn into trustworthy numbers: an
 * escalated decision whose config is off the policy ladder (hops cannot be
 * reconstructed — the Ambiguity-4 guard), a hop with no cache entry, or
 * duplicate strategy names (which would corrupt the canonical string).
 */
export class EvaluateError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'EvaluateError';
  }
}

/**
 * The strategy name that triggers the Ambiguity-5 held-out computation.
 * Matches the registry's classifier strategy by exact name.
 */
export const CLASSIFIER_STRATEGY_NAME = 'classifier';

/**
 * The held-out-only footnote numbers for the classifier (Ambiguity 5):
 * pass rate over the EVAL-half tasks (the honest, out-of-sample half).
 */
export interface ClassifierHeldOut {
  /** Number of tasks on the eval (held-out) half of the seeded split. */
  evalTaskCount: number;
  /** How many of those the classifier's chosen config passed. */
  evalPassCount: number;
  /** evalPassCount ÷ evalTaskCount, or undefined when the eval half is empty. */
  passRate: number | undefined;
}

/** Everything evaluate produces for one strategy, in registry order. */
export interface StrategyEvaluation {
  /** The strategy's name (unique across the evaluation). */
  strategy: string;
  /** One DecisionRow per task, in the input task order. */
  rows: readonly DecisionRow[];
  /** The strategy's comparison-table row (binding metric definitions). */
  metrics: StrategyMetrics;
  /**
   * Ambiguity-5 footnote numbers — defined only for the strategy named
   * CLASSIFIER_STRATEGY_NAME, undefined for every other strategy.
   */
  heldOut: ClassifierHeldOut | undefined;
}

/** The full offline-evaluation result. */
export interface EvaluationResult {
  /** Per-strategy rows + metrics, in the given registry order. */
  perStrategy: readonly StrategyEvaluation[];
  /** The oracle bound (computed once; shared by every strategy's metrics). */
  oracle: OracleResult;
  /** The oracle's own comparison-table row. */
  oracleMetrics: StrategyMetrics;
  /**
   * The canonical decisions.jsonl content: strategy-major ordering, schema
   * key order, LF endings, trailing newline, no timestamps (see module docs).
   * Byte-identical across invocations with the same inputs.
   */
  decisionsJsonl: string;
}

/**
 * Serialize one DecisionRow as its canonical JSON line (no newline). The
 * object literal fixes the key order to the binding schema order — task_id,
 * strategy, config, reason, escalated, policy_version, cost_usd, pass —
 * which JSON.stringify preserves (ECMAScript string-key insertion order).
 */
export function serializeDecisionRow(row: DecisionRow): string {
  return JSON.stringify({
    task_id: row.task_id,
    strategy: row.strategy,
    config: row.config,
    reason: row.reason,
    escalated: row.escalated,
    policy_version: row.policy_version,
    cost_usd: row.cost_usd,
    pass: row.pass,
  });
}

/** Duplicate strategy names would interleave into a corrupt canonical file. */
function assertUniqueStrategyNames(strategies: readonly Strategy[]): void {
  const seenNames = new Set<string>();
  for (const strategy of strategies) {
    if (seenNames.has(strategy.name)) {
      throw new EvaluateError(`duplicate strategy name: "${strategy.name}"`);
    }
    seenNames.add(strategy.name);
  }
}

/**
 * Reconstruct the hops a decision paid for (see the module docs). Throws
 * EvaluateError when an escalated decision's config is off the ladder.
 */
function reconstructHops(
  strategyName: string,
  taskId: string,
  decision: Decision,
  ladder: readonly ConfigId[],
): readonly ConfigId[] {
  if (decision.escalated !== true) {
    return [decision.config];
  }
  const chosenRungIndex = ladder.indexOf(decision.config);
  if (chosenRungIndex === -1) {
    throw new EvaluateError(
      `strategy "${strategyName}" escalated to config "${decision.config}" on task "${taskId}", ` +
        `which is not on the policy cascade ladder [${ladder.join(', ')}] — ` +
        `hops cannot be reconstructed (Ambiguity 4)`,
    );
  }
  return ladder.slice(0, chosenRungIndex + 1);
}

/** The cache entries for the hops, in hop order; a missing entry throws. */
function lookUpHopEntries(
  cache: CacheIndex,
  strategyName: string,
  taskId: string,
  hops: readonly ConfigId[],
): CacheEntry[] {
  return hops.map((hop) => {
    const entry = cache.get(taskId, hop);
    if (entry === undefined) {
      throw new EvaluateError(
        `cache has no entry for task "${taskId}" × config "${hop}" ` +
          `(a hop of strategy "${strategyName}")`,
      );
    }
    return entry;
  });
}

/**
 * The Ambiguity-5 held-out numbers. rows[i] is tasks[i]'s decision row (the
 * caller builds them index-parallel), so membership and pass bits zip by
 * position — no map iteration.
 */
function computeClassifierHeldOut(
  tasks: readonly Task[],
  rows: readonly DecisionRow[],
  policy: Policy,
): ClassifierHeldOut {
  let evalTaskCount = 0;
  let evalPassCount = 0;
  for (let index = 0; index < tasks.length; index += 1) {
    if (isTrainTask(tasks[index].id, policy)) continue;
    evalTaskCount += 1;
    if (rows[index].pass) evalPassCount += 1;
  }
  return {
    evalTaskCount,
    evalPassCount,
    passRate: evalTaskCount === 0 ? undefined : evalPassCount / evalTaskCount,
  };
}

/**
 * Evaluate every strategy over every task against the cache. Pure and
 * deterministic — see the module docs for row semantics, hop reconstruction,
 * metrics wiring, the Ambiguity-5 footnote, and the canonical-string format.
 */
export function evaluate(
  tasks: readonly Task[],
  cache: CacheIndex,
  policy: Policy,
  strategies: readonly Strategy[],
): EvaluationResult {
  assertUniqueStrategyNames(strategies);

  const oracle = computeOracle(tasks, cache);
  const oracleMetrics = computeOracleMetrics(oracle);

  const perStrategy: StrategyEvaluation[] = [];
  const canonicalLines: string[] = [];

  for (const strategy of strategies) {
    const rows: DecisionRow[] = [];
    const enrichedDecisions: EnrichedDecision[] = [];

    for (const task of tasks) {
      const decision = strategy.route(task, cache, policy);
      const hops = reconstructHops(strategy.name, task.id, decision, policy.cascade.ladder);
      const hopEntries = lookUpHopEntries(cache, strategy.name, task.id, hops);

      let summedCostUsd = 0;
      for (const hopEntry of hopEntries) {
        summedCostUsd += hopEntry.cost_usd;
      }
      const finalEntry = hopEntries[hopEntries.length - 1];

      rows.push({
        task_id: task.id,
        strategy: strategy.name,
        config: decision.config,
        reason: decision.reason,
        escalated: decision.escalated === true,
        policy_version: policy.version,
        cost_usd: summedCostUsd,
        pass: finalEntry.pass,
      });
      enrichedDecisions.push({ task_id: task.id, hops });
    }

    const metrics = computeStrategyMetrics(tasks, enrichedDecisions, cache, oracle);
    const heldOut =
      strategy.name === CLASSIFIER_STRATEGY_NAME
        ? computeClassifierHeldOut(tasks, rows, policy)
        : undefined;

    perStrategy.push({ strategy: strategy.name, rows, metrics, heldOut });
    for (const row of rows) {
      canonicalLines.push(serializeDecisionRow(row));
    }
  }

  const decisionsJsonl = canonicalLines.length === 0 ? '' : `${canonicalLines.join('\n')}\n`;
  return { perStrategy, oracle, oracleMetrics, decisionsJsonl };
}
