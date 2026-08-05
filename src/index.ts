/**
 * CLI entry point (PLAN task 22) — arg parsing, wiring, and output printing
 * ONLY. All logic lives in src/core/ (pure) and src/adapters/ (I/O); this file
 * reads files at the boundary, hands their content to the pure core, calls the
 * adapters, and prints. It is the ONLY module allowed to write to the console.
 *
 * Commands (the binding CLI contract): `run` (PLAN task 22), `eval`
 * (PLAN task 24), and `report` (PLAN task 26) are all implemented here.
 *
 * `run` ordering (deliberate, documented):
 * 1. Read data/tasks.jsonl (all paths resolve relative to cwd, per the PLAN
 *    assumption — which is also how the CLI subprocess tests isolate
 *    themselves in temp dirs). Missing file → clear error, non-zero exit.
 * 2. DRAFT REFUSAL comes before ANY API-related work — before parsing config
 *    files, before env-var checks, before client construction — so the
 *    refusal works with zero credentials configured (the free negative test).
 * 3. Parse tasks + configs + prices, read the cache, plan the missing
 *    (task × config) pairs.
 * 4. An EMPTY plan exits 0 before the client is ever constructed: an
 *    idempotent second `run` must succeed with no credentials at all, so the
 *    client only exists when there is at least one API call to make.
 * 5. Execute the plan SEQUENTIALLY (simple and rate-limit-friendly, per the
 *    PLAN assumption): complete → grade at write time (unit_test via the real
 *    runner) → stamp ts → append the cache line. One progress line per pair.
 * 6. An adapter failure (AdapterError, i.e. the call still failed after all
 *    backoff retries) ABORTS the run with a clear message and a non-zero
 *    exit. Completed pairs are already on disk — appendCacheEntry after every
 *    call is what makes the run resumable — so rerunning `run` skips them and
 *    resumes where the abort happened.
 *
 * `eval` ordering (deliberate, documented):
 * 1. Parse the flags: the ONLY accepted form beyond bare `eval` is
 *    `eval --policy <path>` (default policies/v1.yaml); anything else is an
 *    error + usage.
 * 2. Read data/tasks.jsonl (missing → clear error). The DRAFT MARKER is
 *    deliberately NOT checked: it blocks only `run` (PLAN assumption — eval
 *    replays the cache and spends nothing).
 * 3. Read + parse the policy file (missing → clear error naming the path).
 * 4. NO-CACHE check BEFORE evaluating: a missing data/cache.jsonl and an
 *    existing-but-empty one mean the same thing — nothing has been cached
 *    yet, so there is nothing to evaluate; both fail with a clear
 *    "no cache — run first" error.
 * 5. evaluate() (pure), then writeDecisionsFile as a FULL REWRITE (never an
 *    append) — identical inputs must produce a byte-identical
 *    data/decisions.jsonl.
 * 6. Print the comparison table (one row per strategy + the oracle row), the
 *    Ambiguity-5 classifier held-out footnote, and the oracle all-fail count
 *    when it is non-zero.
 * NO API PATH: this command never constructs the API client and never calls
 * completeTask — nothing API-touching from adapters/openai.ts is reachable
 * from evalCommand (the module-level import above exists solely for `run`).
 *
 * `report` ordering (deliberate, documented):
 * 1. Flags: identical contract to eval — `report [--policy <path>]` (default
 *    policies/v1.yaml). The policy MUST be the one eval used: report re-runs
 *    the same evaluation, so a different policy would render a chart
 *    inconsistent with the data/decisions.jsonl on disk. Sharing eval's
 *    default and flag is the simplest honest contract.
 * 2. PIPELINE GATE: data/decisions.jsonl must exist — "no decisions — run
 *    eval first". decisions.jsonl is NOT the report's input (its rows carry
 *    no latency and no per-hop breakdown, so an EvaluationResult cannot be
 *    reconstructed from it — Ambiguity 4); requiring it enforces the pipeline
 *    order run → eval → report per the PLAN ("clean error if decisions.jsonl
 *    missing").
 * 3. The same tasks/policy/cache prerequisites as eval, via the same shared
 *    helpers (identical checks and messages).
 * 4. RE-RUN the pure evaluate() from tasks + cache + policy. Identical inputs
 *    produce an identical EvaluationResult (deterministic replay is a tested
 *    invariant), so the rendered chart matches what eval printed and wrote.
 * 5. mkdir reports/ (recursive) and write reports/frontier.svg +
 *    reports/summary.md; one confirmation line per file.
 * NO API PATH: like eval, structurally incapable of calling the API — only
 * evaluate(), the pure renderers, and node:fs writes are reachable from
 * reportCommand.
 *
 * Exit codes: 0 on success; non-zero (via process.exitCode, never a mid-stream
 * process.exit, so stdio flushes) for the draft refusal, missing files,
 * missing env vars, bad eval/report flags, the no-cache and no-decisions
 * errors, adapter aborts, and unknown/missing commands.
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';

import {
  appendCacheEntry,
  missingPairs,
  readCacheIndex,
  writeDecisionsFile,
} from './adapters/cache.js';
import {
  AdapterError,
  completeTask,
  createAzureOpenAIClient,
  MissingEnvironmentError,
  readConfigsFile,
  readPricesFile,
} from './adapters/openai.js';
import { runUnitTest } from './adapters/unit-test-runner.js';
import { evaluate, type EvaluationResult } from './core/evaluate.js';
import { gradeResponse } from './core/graders.js';
import { CONFIG_TABLE_ORDER, type StrategyMetrics } from './core/metrics.js';
import { parsePolicy } from './core/policy.js';
import { renderFrontierSvg, renderSummaryMarkdown } from './core/report.js';
import { createAllStrategies } from './core/strategies/index.js';
import { isDraft, parseTasks } from './core/tasks.js';
import type { CacheEntry, CacheIndex, Policy, Task } from './core/types.js';

/** All paths resolve relative to cwd (PLAN assumption). */
const TASKS_PATH = 'data/tasks.jsonl';
const CONFIGS_PATH = 'data/configs.json';
const PRICES_PATH = 'data/prices.json';
const CACHE_PATH = 'data/cache.jsonl';
const DECISIONS_PATH = 'data/decisions.jsonl';
const DEFAULT_POLICY_PATH = 'policies/v1.yaml';
const REPORTS_DIRECTORY = 'reports';
const FRONTIER_SVG_PATH = 'reports/frontier.svg';
const SUMMARY_MARKDOWN_PATH = 'reports/summary.md';

const USAGE = `Usage: npm start -- <command>

Commands:
  run     execute all tasks x all configs against the API, write ${CACHE_PATH}
          (idempotent: already-cached pairs are skipped; the ONLY command that
          calls the API)
  eval    evaluate routing strategies offline against the cache; print the
          comparison table; write ${DECISIONS_PATH}. Accepts
          [--policy policies/<name>.yaml] (default ${DEFAULT_POLICY_PATH});
          never calls the API
  report  re-run the evaluation offline and write the cost/quality frontier
          chart (${FRONTIER_SVG_PATH}) and summary (${SUMMARY_MARKDOWN_PATH}).
          Accepts [--policy policies/<name>.yaml] (default ${DEFAULT_POLICY_PATH};
          use the same policy eval used); requires ${DECISIONS_PATH} — run
          eval first; never calls the API
`;

/** Print an error and mark the process failed without exiting mid-stream. */
function fail(message: string): void {
  console.error(message);
  process.exitCode = 1;
}

/**
 * The `run` command. See the module docs for the binding step ordering —
 * draft refusal before any API-related work, empty plan before client
 * construction, sequential execution, abort-on-adapter-error.
 */
async function runCommand(): Promise<void> {
  // Step 1: tasks file. Missing → clear error (this is also the state of a
  // fresh checkout with no data/, so the message says what to do).
  if (!existsSync(TASKS_PATH)) {
    fail(
      `error: ${TASKS_PATH} not found (paths resolve relative to the current directory — ` +
        'run from the repo root)',
    );
    return;
  }
  const tasksFileContent = readFileSync(TASKS_PATH, 'utf8');

  // Step 2: draft refusal — BEFORE configs/prices/env/client, so refusing
  // needs no credentials and can never spend money.
  if (isDraft(tasksFileContent)) {
    fail(
      `refusing to run: ${TASKS_PATH} carries the draft marker "# STATUS: DRAFT".\n` +
        'The task set is pending human verification. A human must hand-verify every ' +
        '"expected" value and remove the marker line before `run` will execute ' +
        '(no API call was made; nothing was spent).',
    );
    return;
  }

  // Step 3: parse everything and plan the missing pairs.
  for (const requiredFile of [CONFIGS_PATH, PRICES_PATH]) {
    if (!existsSync(requiredFile)) {
      fail(`error: ${requiredFile} not found`);
      return;
    }
  }
  const tasks = parseTasks(tasksFileContent);
  const configs = readConfigsFile(CONFIGS_PATH);
  const prices = readPricesFile(PRICES_PATH);
  const cacheIndex = readCacheIndex(CACHE_PATH);
  const plan = missingPairs(tasks, CONFIG_TABLE_ORDER, cacheIndex);
  const totalPairs = tasks.length * CONFIG_TABLE_ORDER.length;
  const skipped = totalPairs - plan.length;

  // Step 4: empty plan → done, WITHOUT constructing the client. An idempotent
  // second `run` must succeed with no credentials configured.
  if (plan.length === 0) {
    console.log(`all ${totalPairs} pairs cached, 0 executed, ${skipped} skipped`);
    return;
  }

  // Step 5: at least one call to make — NOW the client may be constructed.
  let client;
  try {
    client = createAzureOpenAIClient(process.env, configs.api_version);
  } catch (error) {
    if (error instanceof MissingEnvironmentError) {
      fail(`error: ${error.message}`);
      return;
    }
    throw error;
  }

  console.log(
    `${plan.length} of ${totalPairs} pairs missing from ${CACHE_PATH} — executing sequentially`,
  );
  let executed = 0;
  for (const { task, config } of plan) {
    let completion;
    try {
      completion = await completeTask(client, {
        prompt: task.prompt,
        config,
        configs,
        prices,
      });
    } catch (error) {
      // Step 6: abort on adapter failure. Everything completed so far is
      // already appended to the cache, so a rerun resumes from here.
      if (error instanceof AdapterError) {
        fail(
          `error: ${error.message}\n` +
            `run aborted after ${executed} of ${plan.length} planned calls; completed work ` +
            `is cached in ${CACHE_PATH} — rerun \`npm start -- run\` to resume`,
        );
        return;
      }
      throw error;
    }

    // Grade at write time (unit_test through the real injected runner), stamp
    // the timestamp at the boundary (core never reads the clock), append.
    const pass = gradeResponse(task, completion.response, runUnitTest);
    const entry: CacheEntry = {
      task_id: task.id,
      config,
      response: completion.response,
      tokens_in: completion.tokens_in,
      tokens_out: completion.tokens_out,
      latency_ms: completion.latency_ms,
      cost_usd: completion.cost_usd,
      pass,
      ts: new Date().toISOString(),
    };
    appendCacheEntry(CACHE_PATH, entry);
    executed += 1;
    console.log(
      `[${executed}/${plan.length}] ${task.id} x ${config} — ${pass ? 'pass' : 'fail'} ` +
        `($${completion.cost_usd.toFixed(6)}, ${completion.latency_ms} ms)`,
    );
  }

  console.log(`done: executed ${executed}, skipped ${skipped} (${totalPairs} pairs total)`);
}

// ---------------------------------------------------------------------------
// eval — comparison-table rendering
// ---------------------------------------------------------------------------

/** Column headers, matching the binding metric names (latency in ms). */
const COMPARISON_TABLE_HEADER: readonly string[] = [
  'strategy',
  'pass_rate',
  'total_cost_usd',
  'p50_ms',
  'p95_ms',
  'over_routing',
  'under_routing',
  'regret',
  'escalations',
];

/** Rates (pass/over/under) print consistently as one-decimal percentages. */
function formatRate(fraction: number): string {
  return `${(fraction * 100).toFixed(1)}%`;
}

/** One table row's metric cells: rates as percentages, cost 6 decimals, regret 3 or "n/a". */
function formatMetricsCells(metrics: StrategyMetrics): string[] {
  return [
    formatRate(metrics.pass_rate),
    metrics.total_cost_usd.toFixed(6),
    String(metrics.latency_p50_ms),
    String(metrics.latency_p95_ms),
    formatRate(metrics.over_routing_rate),
    formatRate(metrics.under_routing_rate),
    metrics.regret === undefined ? 'n/a' : metrics.regret.toFixed(3),
    String(metrics.escalated_count),
  ];
}

/**
 * Render the plain fixed-width comparison table (no dependencies): one row per
 * strategy in registry order, then the ORACLE row. The first column is
 * left-aligned, every numeric column right-aligned; columns are separated by
 * two spaces and sized to their widest cell.
 */
function renderComparisonTable(result: EvaluationResult): string {
  const bodyRows: string[][] = [
    ...result.perStrategy.map((strategyEvaluation) => [
      strategyEvaluation.strategy,
      ...formatMetricsCells(strategyEvaluation.metrics),
    ]),
    ['oracle', ...formatMetricsCells(result.oracleMetrics)],
  ];
  const columnWidths = COMPARISON_TABLE_HEADER.map((header, columnIndex) =>
    Math.max(header.length, ...bodyRows.map((cells) => cells[columnIndex].length)),
  );
  const renderRow = (cells: readonly string[]): string =>
    cells
      .map((cell, columnIndex) =>
        columnIndex === 0
          ? cell.padEnd(columnWidths[columnIndex])
          : cell.padStart(columnWidths[columnIndex]),
      )
      .join('  ')
      .trimEnd();
  const separatorRow = columnWidths.map((width) => '-'.repeat(width)).join('  ');
  return [renderRow(COMPARISON_TABLE_HEADER), separatorRow, ...bodyRows.map(renderRow)].join('\n');
}

// ---------------------------------------------------------------------------
// Shared offline-command prerequisites (eval and report read identical inputs
// with identical failure messages — extracted so the two stay in lockstep)
// ---------------------------------------------------------------------------

/**
 * Parse the one accepted flag form of the offline commands: bare, or
 * `--policy <path>` (default policies/v1.yaml). Fails (with usage) and
 * returns undefined on anything else.
 */
function parsePolicyPathFlag(
  commandName: 'eval' | 'report',
  extraArguments: readonly string[],
): string | undefined {
  if (extraArguments.length === 0) {
    return DEFAULT_POLICY_PATH;
  }
  if (extraArguments[0] !== '--policy' || extraArguments.length !== 2) {
    fail(
      `error: ${commandName} accepts only "--policy <path>" (got "${extraArguments.join(' ')}")\n\n${USAGE}`,
    );
    return undefined;
  }
  return extraArguments[1];
}

/**
 * Read + parse data/tasks.jsonl, or fail and return undefined. The draft
 * marker is deliberately NOT checked here — it blocks only `run` (PLAN
 * assumption): the offline commands replay the cache, spend nothing, and
 * draft-vs-final changes no offline number.
 */
function readTasksOrFail(): readonly Task[] | undefined {
  if (!existsSync(TASKS_PATH)) {
    fail(
      `error: ${TASKS_PATH} not found (paths resolve relative to the current directory — ` +
        'run from the repo root)',
    );
    return undefined;
  }
  return parseTasks(readFileSync(TASKS_PATH, 'utf8'));
}

/** Read + parse the policy file, or fail and return undefined. */
function readPolicyOrFail(policyPath: string): Policy | undefined {
  if (!existsSync(policyPath)) {
    fail(`error: policy file ${policyPath} not found`);
    return undefined;
  }
  return parsePolicy(readFileSync(policyPath, 'utf8'));
}

/**
 * Read the cache index, or fail and return undefined. A missing cache.jsonl
 * and an existing-but-empty one mean the same thing: nothing cached yet.
 */
function readCacheOrFail(commandName: 'eval' | 'report'): CacheIndex | undefined {
  if (!existsSync(CACHE_PATH)) {
    fail(
      `error: no cache — ${CACHE_PATH} not found; run \`npm start -- run\` first ` +
        `(${commandName} is offline and never calls the API)`,
    );
    return undefined;
  }
  const cacheIndex = readCacheIndex(CACHE_PATH);
  if (cacheIndex.entries().length === 0) {
    fail(
      `error: no cache — ${CACHE_PATH} is empty (nothing cached yet); ` +
        `run \`npm start -- run\` first (${commandName} is offline and never calls the API)`,
    );
    return undefined;
  }
  return cacheIndex;
}

/**
 * The `eval` command. See the module docs for the binding step ordering —
 * simple flag parsing, no draft-marker check, the no-cache error BEFORE
 * evaluating, full-rewrite decisions.jsonl, and the structural no-API-path
 * guarantee (nothing API-touching is reachable from here).
 */
function evalCommand(argv: readonly string[]): void {
  // Steps 1-4: flags, then the shared eval/report prerequisites — tasks
  // (draft marker deliberately unchecked), policy, the no-cache check.
  const policyPath = parsePolicyPathFlag('eval', argv.slice(3));
  if (policyPath === undefined) return;
  const tasks = readTasksOrFail();
  if (tasks === undefined) return;
  const policy = readPolicyOrFail(policyPath);
  if (policy === undefined) return;
  const cacheIndex = readCacheOrFail('eval');
  if (cacheIndex === undefined) return;

  // Step 5: evaluate (pure) and FULL-REWRITE decisions.jsonl.
  const strategies = createAllStrategies();
  const result = evaluate(tasks, cacheIndex, policy, strategies);
  writeDecisionsFile(DECISIONS_PATH, result.decisionsJsonl);

  // Step 6: the comparison table + footnotes.
  console.log(renderComparisonTable(result));
  console.log('');
  for (const strategyEvaluation of result.perStrategy) {
    const heldOut = strategyEvaluation.heldOut;
    if (heldOut === undefined) continue; // only the classifier carries held-out numbers (Ambiguity 5)
    const heldOutRateText = heldOut.passRate === undefined ? 'n/a' : formatRate(heldOut.passRate);
    console.log(
      `* ${strategyEvaluation.strategy} held-out pass rate: ` +
        `${heldOut.evalPassCount}/${heldOut.evalTaskCount} (${heldOutRateText}) — ` +
        'in-sample half excluded',
    );
  }
  if (result.oracle.allFailCount > 0) {
    console.log(
      `note: ${result.oracle.allFailCount} tasks unsolvable by every config ` +
        '(excluded from routing rates and regret)',
    );
  }
  const decisionRowCount = result.perStrategy.reduce(
    (count, strategyEvaluation) => count + strategyEvaluation.rows.length,
    0,
  );
  console.log(
    `wrote ${decisionRowCount} decision rows to ${DECISIONS_PATH} ` +
      `(policy ${policy.version}: ${strategies.length} strategies x ${tasks.length} tasks)`,
  );
}

// ---------------------------------------------------------------------------
// report
// ---------------------------------------------------------------------------

/**
 * The `report` command (PLAN task 26). See the module docs for the binding
 * step ordering.
 *
 * DESIGN NOTE (the honest wiring, resolved per the PLAN): report needs a full
 * EvaluationResult, but decisions.jsonl alone cannot reconstruct one — its
 * rows carry no latency and no per-hop breakdown (Ambiguity 4). So report
 * RE-RUNS the pure evaluate() from tasks + cache + policy: identical inputs
 * produce an identical EvaluationResult (deterministic replay is a tested
 * invariant), so the rendered chart matches what eval printed and wrote.
 * data/decisions.jsonl is still REQUIRED to exist first — not as an input,
 * but as the pipeline gate proving eval has run (run → eval → report; PLAN:
 * "clean error if decisions.jsonl missing"). The --policy flag mirrors eval's
 * and must name the policy eval used: a mismatch would render a chart
 * inconsistent with the decisions.jsonl on disk, so both commands share the
 * same default and the same flag contract.
 *
 * NO API PATH: only evaluate() (pure), the pure renderers, and node:fs
 * writes are reachable from here — index.ts is the I/O boundary, so the
 * writes live here.
 */
function reportCommand(argv: readonly string[]): void {
  // Step 1: flags — the exact contract eval uses.
  const policyPath = parsePolicyPathFlag('report', argv.slice(3));
  if (policyPath === undefined) return;

  // Step 2: the pipeline gate — eval must have run (see the design note).
  if (!existsSync(DECISIONS_PATH)) {
    fail(
      `error: no decisions — ${DECISIONS_PATH} not found; run \`npm start -- eval\` first ` +
        '(report re-renders that evaluation offline and never calls the API)',
    );
    return;
  }

  // Step 3: the same tasks/policy/cache prerequisites as eval, via the same
  // shared helpers (identical checks and messages).
  const tasks = readTasksOrFail();
  if (tasks === undefined) return;
  const policy = readPolicyOrFail(policyPath);
  if (policy === undefined) return;
  const cacheIndex = readCacheOrFail('report');
  if (cacheIndex === undefined) return;

  // Step 4: re-run the pure evaluation (identical to eval's — see the note).
  const result = evaluate(tasks, cacheIndex, policy, createAllStrategies());

  // Step 5: write both report files (plain node:fs at the boundary) + confirm.
  mkdirSync(REPORTS_DIRECTORY, { recursive: true });
  writeFileSync(FRONTIER_SVG_PATH, renderFrontierSvg(result), 'utf8');
  writeFileSync(SUMMARY_MARKDOWN_PATH, renderSummaryMarkdown(result), 'utf8');
  console.log(`wrote ${FRONTIER_SVG_PATH} (cost/quality frontier chart)`);
  console.log(`wrote ${SUMMARY_MARKDOWN_PATH} (summary, policy ${policy.version})`);
}

/** Dispatch on process.argv[2] per the three-command CLI contract. */
async function main(argv: readonly string[]): Promise<void> {
  const command = argv[2];
  switch (command) {
    case 'run':
      await runCommand();
      return;
    case 'eval':
      evalCommand(argv);
      return;
    case 'report':
      reportCommand(argv);
      return;
    case undefined:
      fail(USAGE);
      return;
    default:
      fail(`error: unknown command "${command}"\n\n${USAGE}`);
      return;
  }
}

await main(process.argv);
