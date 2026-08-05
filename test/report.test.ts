/**
 * PLAN task 25 tests — the pure report generator: frontier SVG + summary
 * markdown. Hand-constructed EvaluationResult fixtures for exact assertions,
 * plus a run against a REAL evaluate() result (real registry + real 60-task
 * set + synthesized deterministic cache, following replay.test.ts) to prove
 * both renderers handle the real shape.
 *
 * Tests are the I/O boundary, so reading the real task file from disk is
 * allowed here; the renderers themselves stay pure.
 */

import { strict as assert } from 'node:assert';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  evaluate,
  type EvaluationResult,
  type StrategyEvaluation,
} from '../src/core/evaluate.js';
import { CONFIG_TABLE_ORDER, type StrategyMetrics } from '../src/core/metrics.js';
import { escapeXml, renderFrontierSvg, renderSummaryMarkdown } from '../src/core/report.js';
import { createAllStrategies, fnv1a32 } from '../src/core/strategies/index.js';
import { parseTasks } from '../src/core/tasks.js';
import type { CacheEntry, CacheIndex, ConfigId, Policy, Task } from '../src/core/types.js';

// ---------------------------------------------------------------------------
// Hand-constructed fixtures
// ---------------------------------------------------------------------------

function makeMetrics(overrides: Partial<StrategyMetrics> = {}): StrategyMetrics {
  return {
    pass_rate: 0.8,
    total_cost_usd: 0.0123,
    latency_p50_ms: 300,
    latency_p95_ms: 700,
    over_routing_rate: 0.1,
    under_routing_rate: 0.05,
    regret: 1.25,
    escalated_count: 2,
    ...overrides,
  };
}

function makeStrategyEvaluation(
  strategy: string,
  metrics: StrategyMetrics,
  heldOut: StrategyEvaluation['heldOut'] = undefined,
): StrategyEvaluation {
  return { strategy, rows: [], metrics, heldOut };
}

/** 2 strategies + a classifier with held-out numbers + oracle metrics. */
function makeResult(overrides: Partial<EvaluationResult> = {}): EvaluationResult {
  return {
    perStrategy: [
      makeStrategyEvaluation(
        'fixed:nano',
        makeMetrics({ pass_rate: 0.5, total_cost_usd: 0.001, regret: undefined }),
      ),
      makeStrategyEvaluation('cascade', makeMetrics({ pass_rate: 0.75, total_cost_usd: 0.004 })),
      makeStrategyEvaluation(
        'classifier',
        makeMetrics({ pass_rate: 0.6, total_cost_usd: 0.002 }),
        { evalTaskCount: 30, evalPassCount: 12, passRate: 0.4 },
      ),
    ],
    oracle: { perTask: [], allFailCount: 0 },
    oracleMetrics: makeMetrics({
      pass_rate: 0.9,
      total_cost_usd: 0.0015,
      over_routing_rate: 0,
      under_routing_rate: 0,
      regret: 1,
      escalated_count: 0,
    }),
    decisionsJsonl: '',
    ...overrides,
  };
}

/** Every point (strategies AND oracle) has zero cost — the degenerate x scale. */
function makeAllZeroCostResult(): EvaluationResult {
  return makeResult({
    perStrategy: [
      makeStrategyEvaluation('fixed:nano', makeMetrics({ total_cost_usd: 0 })),
      makeStrategyEvaluation('cascade', makeMetrics({ total_cost_usd: 0 })),
    ],
    oracleMetrics: makeMetrics({ total_cost_usd: 0, escalated_count: 0 }),
  });
}

const ISO_DATE_PATTERN = /\d{4}-\d{2}-\d{2}/;

function countMatches(text: string, pattern: RegExp): number {
  return (text.match(pattern) ?? []).length;
}

// ---------------------------------------------------------------------------
// escapeXml
// ---------------------------------------------------------------------------

describe('escapeXml', () => {
  it('escapes all five XML-special characters', () => {
    assert.equal(escapeXml(`&<>"'`), '&amp;&lt;&gt;&quot;&apos;');
  });

  it('escapes & first (no double-escaping of entities it produces)', () => {
    assert.equal(escapeXml('a<b'), 'a&lt;b');
    assert.equal(escapeXml('&lt;'), '&amp;lt;');
  });

  it('leaves safe text untouched (empty input included)', () => {
    assert.equal(escapeXml(''), '');
    assert.equal(escapeXml('fixed:mini-hi'), 'fixed:mini-hi');
  });
});

// ---------------------------------------------------------------------------
// renderFrontierSvg — fixture result
// ---------------------------------------------------------------------------

describe('renderFrontierSvg — fixture result', () => {
  const svg = renderFrontierSvg(makeResult());

  it('is valid-ish XML: starts with <svg, ends with </svg>, balanced paired tags', () => {
    assert.ok(svg.startsWith('<svg '), 'must start with <svg');
    assert.ok(svg.trimEnd().endsWith('</svg>'), 'must end with </svg>');
    assert.equal(countMatches(svg, /<svg[ >]/g), countMatches(svg, /<\/svg>/g));
    assert.equal(countMatches(svg, /<text[ >]/g), countMatches(svg, /<\/text>/g));
    // Every non-text element is self-closing: no <rect|line|circle|polygon>
    // open tag lacks the trailing slash.
    assert.equal(countMatches(svg, /<(rect|line|circle|polygon)\b[^>]*[^/]>/g), 0);
  });

  it('draws one plot marker per strategy plus the oracle (3 + 1), legend swatches separate', () => {
    assert.equal(countMatches(svg, /class="point"/g), 3 + 1);
    assert.equal(countMatches(svg, /class="legend-swatch"/g), 3);
  });

  it('labels every point with its strategy name, and the oracle', () => {
    for (const name of ['fixed:nano', 'cascade', 'classifier', 'oracle']) {
      assert.ok(svg.includes(`>${name}</text>`), `missing point label for ${name}`);
    }
  });

  it('uses a distinct marker/color per kind: circles for strategies, a diamond for the oracle', () => {
    // 2 non-oracle kinds in the legend + 3 strategy points = 5 circles;
    // 1 legend diamond + 1 oracle point = 2 polygons.
    assert.equal(countMatches(svg, /<circle /g), 5);
    assert.equal(countMatches(svg, /<polygon /g), 2);
    assert.ok(svg.includes('#2a78d6'), 'fixed-baseline color missing');
    assert.ok(svg.includes('#eb6834'), 'adaptive-strategy color missing');
    assert.ok(svg.includes('#1baf7a'), 'oracle color missing');
  });

  it('has a title, a legend, axis labels, and tick values on both axes', () => {
    assert.ok(svg.includes('Cost / quality frontier'));
    assert.ok(svg.includes('fixed baseline'));
    assert.ok(svg.includes('adaptive strategy'));
    assert.ok(svg.includes('oracle (upper bound)'));
    assert.ok(svg.includes('>total_cost_usd</text>'));
    assert.ok(svg.includes('>pass_rate</text>'));
    // y ticks span the fixed 0..1 pass_rate domain.
    for (const tickLabel of ['0.0%', '25.0%', '50.0%', '75.0%', '100.0%']) {
      assert.ok(svg.includes(`>${tickLabel}</text>`), `missing y tick ${tickLabel}`);
    }
    // x ticks: 0 at the origin and the max-cost × 1.1 domain end (0.004 × 1.1).
    assert.ok(svg.includes('>0.000000</text>'), 'missing x origin tick');
    assert.ok(svg.includes('>0.004400</text>'), 'missing x domain-end tick');
  });

  it('is deterministic: two renders are byte-identical, and carries no timestamps', () => {
    assert.equal(renderFrontierSvg(makeResult()), svg);
    assert.ok(!ISO_DATE_PATTERN.test(svg), 'must contain no ISO-date-like content');
  });

  it('escapes XML-special characters in strategy names (defensive)', () => {
    const hostileResult = makeResult({
      perStrategy: [makeStrategyEvaluation('a<b>&"c"', makeMetrics())],
    });
    const hostileSvg = renderFrontierSvg(hostileResult);
    assert.ok(hostileSvg.includes('a&lt;b&gt;&amp;&quot;c&quot;'));
    assert.ok(!hostileSvg.includes('a<b>'), 'raw special characters must not survive');
  });

  it('degenerate all-zero-cost input produces finite coordinates (no NaN, no Infinity)', () => {
    const zeroSvg = renderFrontierSvg(makeAllZeroCostResult());
    assert.ok(!zeroSvg.includes('NaN'), 'must contain no NaN coordinate');
    assert.ok(!zeroSvg.includes('Infinity'), 'must contain no Infinity coordinate');
    assert.ok(zeroSvg.startsWith('<svg '));
  });

  it('renders the oracle alone when the strategy list is empty (1 plot point)', () => {
    const oracleOnly = renderFrontierSvg(makeResult({ perStrategy: [] }));
    assert.equal(countMatches(oracleOnly, /class="point"/g), 1);
    assert.ok(!oracleOnly.includes('NaN'));
  });
});

// ---------------------------------------------------------------------------
// renderSummaryMarkdown — fixture result
// ---------------------------------------------------------------------------

describe('renderSummaryMarkdown — fixture result', () => {
  const markdown = renderSummaryMarkdown(makeResult());

  it('has the title and the comparison-table header (CLI column set)', () => {
    assert.ok(markdown.startsWith('# Routebench report\n'));
    assert.ok(
      markdown.includes(
        '| strategy | pass_rate | total_cost_usd | p50_ms | p95_ms | over_routing | ' +
          'under_routing | regret | escalations |',
      ),
    );
    assert.ok(markdown.includes('| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |'));
  });

  it('renders one row per strategy with CLI-consistent formatting (regret n/a included)', () => {
    assert.ok(
      markdown.includes('| fixed:nano | 50.0% | 0.001000 | 300 | 700 | 10.0% | 5.0% | n/a | 2 |'),
    );
    assert.ok(
      markdown.includes('| cascade | 75.0% | 0.004000 | 300 | 700 | 10.0% | 5.0% | 1.250 | 2 |'),
    );
    assert.ok(
      markdown.includes('| classifier | 60.0% | 0.002000 | 300 | 700 | 10.0% | 5.0% | 1.250 | 2 |'),
    );
  });

  it('includes the oracle row', () => {
    assert.ok(
      markdown.includes('| oracle | 90.0% | 0.001500 | 300 | 700 | 0.0% | 0.0% | 1.000 | 0 |'),
    );
  });

  it('carries the classifier held-out footnote when heldOut is present', () => {
    assert.ok(
      markdown.includes(
        '* classifier held-out pass rate: 12/30 (40.0%) — in-sample half excluded',
      ),
    );
  });

  it('omits the held-out footnote when no strategy carries heldOut', () => {
    const noHeldOut = renderSummaryMarkdown(
      makeResult({
        perStrategy: [makeStrategyEvaluation('fixed:nano', makeMetrics())],
      }),
    );
    assert.ok(!noHeldOut.includes('held-out'));
  });

  it('prints n/a for an undefined held-out pass rate (empty eval half)', () => {
    const emptyHalf = renderSummaryMarkdown(
      makeResult({
        perStrategy: [
          makeStrategyEvaluation('classifier', makeMetrics(), {
            evalTaskCount: 0,
            evalPassCount: 0,
            passRate: undefined,
          }),
        ],
      }),
    );
    assert.ok(emptyHalf.includes('* classifier held-out pass rate: 0/0 (n/a)'));
  });

  it('the all-fail note toggles on allFailCount', () => {
    assert.ok(!markdown.includes('unsolvable'), 'no note when allFailCount is 0');
    const withAllFail = renderSummaryMarkdown(
      makeResult({ oracle: { perTask: [], allFailCount: 3 } }),
    );
    assert.ok(
      withAllFail.includes(
        '* Note: 3 tasks unsolvable by every config (excluded from routing rates and regret).',
      ),
    );
  });

  it('has the static "reading the frontier" paragraph', () => {
    assert.ok(markdown.includes('## Reading the frontier'));
    assert.ok(markdown.includes('Up and to the left is'));
    assert.ok(markdown.includes('`total_cost_usd`'));
    assert.ok(markdown.includes('`pass_rate`'));
  });

  it('is deterministic and carries no timestamps', () => {
    assert.equal(renderSummaryMarkdown(makeResult()), markdown);
    assert.ok(!ISO_DATE_PATTERN.test(markdown), 'must contain no ISO-date-like content');
  });

  it('escapes pipes in strategy names so a cell cannot break the table', () => {
    const piped = renderSummaryMarkdown(
      makeResult({ perStrategy: [makeStrategyEvaluation('a|b', makeMetrics())] }),
    );
    assert.ok(piped.includes('| a\\|b |'));
  });
});

// ---------------------------------------------------------------------------
// Both renderers against a REAL evaluate() result (replay.test.ts approach)
// ---------------------------------------------------------------------------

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

const tasksFilePath = fileURLToPath(new URL('../data/tasks.jsonl', import.meta.url));

/** Same synthesis rule as replay.test.ts: all fields derive from (task id, config). */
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

describe('renderers against a real evaluate() result (7 strategies + oracle)', () => {
  const realTasks = parseTasks(readFileSync(tasksFilePath, 'utf8'));
  const realCache = buildCacheIndex(synthesizeRealCacheEntries(realTasks));
  const realResult = evaluate(realTasks, realCache, makePolicy(), createAllStrategies());
  const svg = renderFrontierSvg(realResult);
  const markdown = renderSummaryMarkdown(realResult);

  it('the real registry has 7 strategies (fixture precondition)', () => {
    assert.equal(realResult.perStrategy.length, 7);
  });

  it('the SVG plots 8 points (7 strategies + oracle) and labels each by name', () => {
    assert.equal(countMatches(svg, /class="point"/g), 8);
    for (const strategyEvaluation of realResult.perStrategy) {
      assert.ok(svg.includes(`>${strategyEvaluation.strategy}</text>`));
    }
    assert.ok(svg.includes('>oracle</text>'));
  });

  it('the markdown table has 8 body rows (7 strategies + oracle)', () => {
    const tableRows = markdown.split('\n').filter((line) => line.startsWith('| '));
    // header + separator + 7 strategies + oracle
    assert.equal(tableRows.length, 2 + 7 + 1);
    assert.ok(markdown.includes('| oracle | '));
  });

  it('the markdown carries the classifier held-out footnote (real heldOut present)', () => {
    assert.ok(markdown.includes('* classifier held-out pass rate: '));
  });

  it('both outputs are deterministic and free of NaN and timestamps', () => {
    const freshResult = evaluate(realTasks, realCache, makePolicy(), createAllStrategies());
    assert.equal(renderFrontierSvg(freshResult), svg);
    assert.equal(renderSummaryMarkdown(freshResult), markdown);
    assert.ok(!svg.includes('NaN'));
    assert.ok(!markdown.includes('NaN'));
    assert.ok(!ISO_DATE_PATTERN.test(svg));
    assert.ok(!ISO_DATE_PATTERN.test(markdown));
  });
});
