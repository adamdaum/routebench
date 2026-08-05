/**
 * Report generator (PLAN task 25). Pure: no I/O, no clock, no randomness —
 * neither output carries a timestamp, so identical EvaluationResults produce
 * byte-identical strings (the same determinism contract as decisions.jsonl).
 * The CLI (`report`, task 26) writes these strings to reports/frontier.svg and
 * reports/summary.md; this module never touches the filesystem.
 *
 * FRONTIER SVG (renderFrontierSvg):
 * - One point per strategy in result.perStrategy order (which includes the
 *   five fixed baselines — they are strategies) plus the ORACLE point.
 * - x = total_cost_usd, scaled 0 → max cost × 1.1. Degenerate guard: when
 *   every point's cost is 0 (an all-zero-cost fixture) the scale would divide
 *   by zero, so the x domain falls back to [0, 1] — every coordinate stays
 *   finite and the chart still renders.
 * - y = pass_rate, fixed domain 0 → 1 (the metric's own domain).
 * - Hand-rolled SVG, no dependencies. Marker + color distinguish the three
 *   kinds: fixed baselines (blue circle), adaptive strategies (orange circle),
 *   oracle (aqua diamond). The three hues are the first three categorical
 *   slots of the dataviz reference palette — the subset validated for
 *   all-pairs CVD separation on the light surface. The SVG paints its own
 *   light surface rect, so it commits to the light look everywhere (a
 *   standalone file has no theme context). The aqua slot sits below 3:1
 *   contrast on this surface; the relief rule is satisfied by the visible
 *   direct label on every point and by the markdown table view.
 * - Every point carries a text label (its strategy name). Labels near the
 *   right edge flip to the left of their marker so they never clip.
 * - Strategy names are escaped via escapeXml before injection (they are
 *   known-safe registry names, but escaping is defensive and free).
 *
 * SUMMARY MARKDOWN (renderSummaryMarkdown):
 * - The comparison table with the same columns and the same number formatting
 *   as the CLI table (strategy, pass_rate, total_cost_usd, p50/p95,
 *   over/under-routing, regret, escalations), oracle row included.
 * - The classifier held-out footnote when any strategy carries heldOut
 *   numbers (Ambiguity 5), the all-fail note when oracle.allFailCount > 0,
 *   and a static "reading the frontier" paragraph.
 *
 * FORMATTERS are deliberately DUPLICATED from src/index.ts (rates XX.X%,
 * cost 6 decimals, regret 3 decimals or n/a): core cannot import from the CLI
 * entry point, and this module stays self-contained.
 */

import type { EvaluationResult } from './evaluate.js';
import type { StrategyMetrics } from './metrics.js';

// ---------------------------------------------------------------------------
// Number formatting (kept identical to the CLI table's formatting)
// ---------------------------------------------------------------------------

/** Rates (pass/over/under/held-out) print as one-decimal percentages. */
function formatRate(fraction: number): string {
  return `${(fraction * 100).toFixed(1)}%`;
}

/** Costs print with 6 decimals, matching cache/CLI cost formatting. */
function formatCost(costUsd: number): string {
  return costUsd.toFixed(6);
}

/** Regret prints with 3 decimals, or "n/a" when undefined. */
function formatRegret(regret: number | undefined): string {
  return regret === undefined ? 'n/a' : regret.toFixed(3);
}

/** SVG coordinates print with 2 decimals — compact and deterministic. */
function formatCoordinate(value: number): string {
  return value.toFixed(2);
}

// ---------------------------------------------------------------------------
// XML escaping (defensive — strategy names are known-safe registry names)
// ---------------------------------------------------------------------------

/** Escape the five XML-special characters for use in SVG text and attributes. */
export function escapeXml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

// ---------------------------------------------------------------------------
// Frontier SVG
// ---------------------------------------------------------------------------

/** The three point kinds get distinct markers and colors (see module docs). */
type FrontierPointKind = 'fixed' | 'adaptive' | 'oracle';

interface FrontierPoint {
  name: string;
  kind: FrontierPointKind;
  costUsd: number;
  passRate: number;
}

/** Overall canvas (viewBox) size. */
const SVG_WIDTH = 800;
const SVG_HEIGHT = 500;
/** Plot rectangle inside the canvas (title + legend above, axis labels below/left). */
const PLOT_LEFT = 70;
const PLOT_RIGHT = 770;
const PLOT_TOP = 70;
const PLOT_BOTTOM = 440;
/** Number of x-axis intervals (ticks at 0..X_TICK_INTERVALS inclusive). */
const X_TICK_INTERVALS = 5;
/** y ticks at every quarter of the fixed 0..1 pass_rate domain. */
const Y_TICK_VALUES: readonly number[] = [0, 0.25, 0.5, 0.75, 1];
/** Past this fraction of the plot width, point labels flip left of the marker. */
const LABEL_FLIP_FRACTION = 0.72;

/** Colors: dataviz reference palette, light mode (see module docs). */
const COLOR_FIXED = '#2a78d6'; // categorical slot 1 (blue)
const COLOR_ADAPTIVE = '#eb6834'; // categorical slot 2 (orange)
const COLOR_ORACLE = '#1baf7a'; // categorical slot 3 (aqua)
const SURFACE_COLOR = '#fcfcfb';
const PRIMARY_INK = '#0b0b0b';
const SECONDARY_INK = '#52514e';
const MUTED_INK = '#898781';
const GRIDLINE_COLOR = '#e1e0d9';
const AXIS_COLOR = '#c3c2b7';

/** One frontier point per strategy (perStrategy order), then the oracle. */
function collectFrontierPoints(result: EvaluationResult): FrontierPoint[] {
  const points: FrontierPoint[] = result.perStrategy.map((strategyEvaluation) => ({
    name: strategyEvaluation.strategy,
    kind: strategyEvaluation.strategy.startsWith('fixed:') ? 'fixed' : 'adaptive',
    costUsd: strategyEvaluation.metrics.total_cost_usd,
    passRate: strategyEvaluation.metrics.pass_rate,
  }));
  points.push({
    name: 'oracle',
    kind: 'oracle',
    costUsd: result.oracleMetrics.total_cost_usd,
    passRate: result.oracleMetrics.pass_rate,
  });
  return points;
}

const MARKER_COLOR_BY_KIND: Record<FrontierPointKind, string> = {
  fixed: COLOR_FIXED,
  adaptive: COLOR_ADAPTIVE,
  oracle: COLOR_ORACLE,
};

/**
 * The marker element for one point: circles for strategies, a diamond for the
 * oracle. Every marker wears a 2px surface-colored ring so coincident points
 * stay separable. Plot markers carry class="point" (one per strategy + the
 * oracle — countable); legend swatches carry class="legend-swatch".
 */
function renderMarker(
  kind: FrontierPointKind,
  x: number,
  y: number,
  className: 'point' | 'legend-swatch',
): string {
  const fill = MARKER_COLOR_BY_KIND[kind];
  const ring = `fill="${fill}" stroke="${SURFACE_COLOR}" stroke-width="2"`;
  if (kind === 'oracle') {
    const radius = 7;
    const cornerPoints = [
      `${formatCoordinate(x)},${formatCoordinate(y - radius)}`,
      `${formatCoordinate(x + radius)},${formatCoordinate(y)}`,
      `${formatCoordinate(x)},${formatCoordinate(y + radius)}`,
      `${formatCoordinate(x - radius)},${formatCoordinate(y)}`,
    ].join(' ');
    return `  <polygon class="${className}" points="${cornerPoints}" ${ring}/>`;
  }
  return (
    `  <circle class="${className}" cx="${formatCoordinate(x)}" cy="${formatCoordinate(y)}" ` +
    `r="5" ${ring}/>`
  );
}

/**
 * Render the cost/quality frontier as a standalone SVG string: one labeled
 * point per strategy plus the oracle, axes with tick values, a legend, and a
 * title. Deterministic and timestamp-free — see the module docs for scales,
 * the degenerate all-zero-cost guard, and the palette rationale.
 */
export function renderFrontierSvg(result: EvaluationResult): string {
  const points = collectFrontierPoints(result);
  const maxCostUsd = Math.max(...points.map((point) => point.costUsd));
  // Degenerate guard (documented): all-zero costs would make the scale divide
  // by zero; fall back to a [0, 1] x domain so coordinates stay finite.
  const xDomainMax = maxCostUsd > 0 ? maxCostUsd * 1.1 : 1;
  const plotWidth = PLOT_RIGHT - PLOT_LEFT;
  const plotHeight = PLOT_BOTTOM - PLOT_TOP;
  const xPosition = (costUsd: number): number => PLOT_LEFT + (costUsd / xDomainMax) * plotWidth;
  const yPosition = (passRate: number): number => PLOT_BOTTOM - passRate * plotHeight;

  const lines: string[] = [];
  lines.push(
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${SVG_WIDTH} ${SVG_HEIGHT}" ` +
      `width="${SVG_WIDTH}" height="${SVG_HEIGHT}" role="img" ` +
      `aria-label="Cost quality frontier: one point per routing strategy plus the oracle bound" ` +
      `font-family="system-ui, sans-serif">`,
  );
  lines.push(
    `  <rect x="0" y="0" width="${SVG_WIDTH}" height="${SVG_HEIGHT}" fill="${SURFACE_COLOR}"/>`,
  );

  // Title + legend (the legend explains marker/color; identity is never color-alone).
  lines.push(
    `  <text x="${PLOT_LEFT}" y="30" font-size="16" font-weight="600" fill="${PRIMARY_INK}">` +
      `Cost / quality frontier</text>`,
  );
  lines.push(renderMarker('fixed', 76, 48, 'legend-swatch'));
  lines.push(
    `  <text x="88" y="52" font-size="12" fill="${SECONDARY_INK}">fixed baseline</text>`,
  );
  lines.push(renderMarker('adaptive', 206, 48, 'legend-swatch'));
  lines.push(
    `  <text x="218" y="52" font-size="12" fill="${SECONDARY_INK}">adaptive strategy</text>`,
  );
  lines.push(renderMarker('oracle', 356, 48, 'legend-swatch'));
  lines.push(
    `  <text x="368" y="52" font-size="12" fill="${SECONDARY_INK}">oracle (upper bound)</text>`,
  );

  // Gridlines + tick labels. x: 0..max cost × 1.1 in equal intervals; y: the
  // fixed 0..1 pass_rate domain in quarters. Gridlines skip the axis lines.
  for (let tickIndex = 0; tickIndex <= X_TICK_INTERVALS; tickIndex += 1) {
    const tickValue = (xDomainMax * tickIndex) / X_TICK_INTERVALS;
    const tickX = formatCoordinate(xPosition(tickValue));
    if (tickIndex > 0) {
      lines.push(
        `  <line x1="${tickX}" y1="${PLOT_TOP}" x2="${tickX}" y2="${PLOT_BOTTOM}" ` +
          `stroke="${GRIDLINE_COLOR}" stroke-width="1"/>`,
      );
    }
    lines.push(
      `  <text x="${tickX}" y="${PLOT_BOTTOM + 20}" font-size="11" fill="${MUTED_INK}" ` +
        `text-anchor="middle">${formatCost(tickValue)}</text>`,
    );
  }
  for (const tickValue of Y_TICK_VALUES) {
    const tickY = formatCoordinate(yPosition(tickValue));
    if (tickValue > 0) {
      lines.push(
        `  <line x1="${PLOT_LEFT}" y1="${tickY}" x2="${PLOT_RIGHT}" y2="${tickY}" ` +
          `stroke="${GRIDLINE_COLOR}" stroke-width="1"/>`,
      );
    }
    lines.push(
      `  <text x="${PLOT_LEFT - 8}" y="${formatCoordinate(yPosition(tickValue) + 4)}" ` +
        `font-size="11" fill="${MUTED_INK}" text-anchor="end">${formatRate(tickValue)}</text>`,
    );
  }

  // Axis lines + axis labels.
  lines.push(
    `  <line x1="${PLOT_LEFT}" y1="${PLOT_TOP}" x2="${PLOT_LEFT}" y2="${PLOT_BOTTOM}" ` +
      `stroke="${AXIS_COLOR}" stroke-width="1"/>`,
  );
  lines.push(
    `  <line x1="${PLOT_LEFT}" y1="${PLOT_BOTTOM}" x2="${PLOT_RIGHT}" y2="${PLOT_BOTTOM}" ` +
      `stroke="${AXIS_COLOR}" stroke-width="1"/>`,
  );
  const xAxisLabelCenter = formatCoordinate((PLOT_LEFT + PLOT_RIGHT) / 2);
  lines.push(
    `  <text x="${xAxisLabelCenter}" y="${SVG_HEIGHT - 14}" font-size="12" fill="${MUTED_INK}" ` +
      `text-anchor="middle">total_cost_usd</text>`,
  );
  const yAxisLabelCenter = formatCoordinate((PLOT_TOP + PLOT_BOTTOM) / 2);
  lines.push(
    `  <text x="20" y="${yAxisLabelCenter}" font-size="12" fill="${MUTED_INK}" ` +
      `text-anchor="middle" transform="rotate(-90 20 ${yAxisLabelCenter})">pass_rate</text>`,
  );

  // Points: marker + direct label, in perStrategy order then the oracle
  // (deterministic iteration; the input order is the draw order).
  for (const point of points) {
    const pointX = xPosition(point.costUsd);
    const pointY = yPosition(point.passRate);
    lines.push(renderMarker(point.kind, pointX, pointY, 'point'));
    const flipLeft = pointX > PLOT_LEFT + plotWidth * LABEL_FLIP_FRACTION;
    const labelX = formatCoordinate(flipLeft ? pointX - 9 : pointX + 9);
    const anchor = flipLeft ? 'end' : 'start';
    lines.push(
      `  <text class="point-label" x="${labelX}" y="${formatCoordinate(pointY + 4)}" ` +
        `font-size="11" fill="${SECONDARY_INK}" text-anchor="${anchor}">` +
        `${escapeXml(point.name)}</text>`,
    );
  }

  lines.push('</svg>');
  return `${lines.join('\n')}\n`;
}

// ---------------------------------------------------------------------------
// Summary markdown
// ---------------------------------------------------------------------------

/** Column headers — identical to the CLI comparison table's. */
const MARKDOWN_TABLE_HEADER: readonly string[] = [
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

/** Escape pipes so a cell can never break the markdown table (defensive). */
function escapeMarkdownCell(text: string): string {
  return text.replace(/\|/g, '\\|');
}

/** One markdown table row. */
function renderMarkdownRow(cells: readonly string[]): string {
  return `| ${cells.map(escapeMarkdownCell).join(' | ')} |`;
}

/** The metric cells for one table row — same formatting as the CLI table. */
function metricsCells(metrics: StrategyMetrics): string[] {
  return [
    formatRate(metrics.pass_rate),
    formatCost(metrics.total_cost_usd),
    String(metrics.latency_p50_ms),
    String(metrics.latency_p95_ms),
    formatRate(metrics.over_routing_rate),
    formatRate(metrics.under_routing_rate),
    formatRegret(metrics.regret),
    String(metrics.escalated_count),
  ];
}

/**
 * Render the summary markdown: title, the comparison table (one row per
 * strategy in perStrategy order + the oracle row), the classifier held-out
 * footnote when present, the all-fail note when the count is non-zero, and a
 * static "reading the frontier" paragraph. Deterministic, no timestamps.
 */
export function renderSummaryMarkdown(result: EvaluationResult): string {
  const lines: string[] = [];
  lines.push('# Routebench report');
  lines.push('');
  lines.push('## Strategy comparison');
  lines.push('');
  lines.push(renderMarkdownRow(MARKDOWN_TABLE_HEADER));
  lines.push(`| ${MARKDOWN_TABLE_HEADER.map((_, index) => (index === 0 ? '---' : '---:')).join(' | ')} |`);
  for (const strategyEvaluation of result.perStrategy) {
    lines.push(
      renderMarkdownRow([strategyEvaluation.strategy, ...metricsCells(strategyEvaluation.metrics)]),
    );
  }
  lines.push(renderMarkdownRow(['oracle', ...metricsCells(result.oracleMetrics)]));

  const footnotes: string[] = [];
  for (const strategyEvaluation of result.perStrategy) {
    const heldOut = strategyEvaluation.heldOut;
    if (heldOut === undefined) continue; // only the classifier carries held-out numbers (Ambiguity 5)
    const heldOutRateText = heldOut.passRate === undefined ? 'n/a' : formatRate(heldOut.passRate);
    footnotes.push(
      `* ${strategyEvaluation.strategy} held-out pass rate: ` +
        `${heldOut.evalPassCount}/${heldOut.evalTaskCount} (${heldOutRateText}) — ` +
        'in-sample half excluded',
    );
  }
  if (result.oracle.allFailCount > 0) {
    footnotes.push(
      `* Note: ${result.oracle.allFailCount} tasks unsolvable by every config ` +
        '(excluded from routing rates and regret).',
    );
  }
  if (footnotes.length > 0) {
    lines.push('');
    lines.push(...footnotes);
  }

  lines.push('');
  lines.push('## Reading the frontier');
  lines.push('');
  lines.push(
    'The frontier chart (`frontier.svg`) plots one point per strategy: the x axis is ' +
      '`total_cost_usd` (total spend across all tasks; escalated decisions charge every hop) ' +
      'and the y axis is `pass_rate` (fraction of tasks passed). Up and to the left is ' +
      'better — more tasks passed for less money. The fixed baselines anchor the frontier, ' +
      'the adaptive strategies try to beat them, and the oracle diamond marks the offline ' +
      'upper bound (the cheapest passing config per task, chosen with perfect knowledge) — ' +
      'no strategy can land above and to the left of it on the same cache.',
  );
  lines.push('');
  return lines.join('\n');
}
