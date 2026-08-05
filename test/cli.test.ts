import { strict as assert } from 'node:assert';
import { spawnSync } from 'node:child_process';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

/**
 * CLI subprocess tests (PLAN tasks 22, 24 + 26). Every test spawns the REAL CLI
 * (src/index.ts) as a subprocess in a TEMP cwd — the CLI resolves all data
 * paths relative to cwd (PLAN assumption), which is exactly what isolates
 * these tests from the repo's real data/ directory.
 *
 * No live API, ever: no test provides AZURE_OPENAI_ENDPOINT /
 * AZURE_OPENAI_API_KEY (the helper strips them even if the host machine has
 * them set), so any code path that tried to construct the client fails loudly
 * — which several tests rely on as PROOF that no client construction (and so
 * no API call) happened.
 *
 * Windows-safe spawning: `process.execPath` (the running node binary) is
 * spawned directly, never a .cmd shim, never `shell: true`. Because the child
 * cwd is a temp dir with no node_modules ancestor, the bare `--import tsx`
 * specifier would not resolve there — so the tsx loader is passed as an
 * ABSOLUTE file URL resolved from this repo's node_modules (tsx's "." export
 * is dist/loader.mjs).
 */

const repoRoot = fileURLToPath(new URL('..', import.meta.url));
const cliEntryPath = join(repoRoot, 'src', 'index.ts');
const tsxLoaderPath = join(repoRoot, 'node_modules', 'tsx', 'dist', 'loader.mjs');
assert.ok(
  existsSync(tsxLoaderPath),
  `tsx loader not found at ${tsxLoaderPath} — did the tsx package layout change?`,
);
const tsxLoaderUrl = pathToFileURL(tsxLoaderPath).href;

/** Temp cwds created by tests; removed in one sweep afterwards. */
const tempCwds: string[] = [];
after(() => {
  for (const dir of tempCwds) {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

function makeTempCwd(): string {
  const dir = mkdtempSync(join(tmpdir(), 'routebench-cli-'));
  tempCwds.push(dir);
  return dir;
}

interface CliResult {
  status: number | null;
  stdout: string;
  stderr: string;
}

/**
 * Spawn the CLI in `cwd` with the given args. The child env is process.env
 * minus the Azure credentials (proving no test can reach the API) and minus
 * NODE_TEST_* (this file itself runs inside node:test; inherited test-runner
 * context vars must not leak into the child).
 */
function runCli(args: readonly string[], cwd: string): CliResult {
  const childEnv: NodeJS.ProcessEnv = { ...process.env };
  delete childEnv['AZURE_OPENAI_ENDPOINT'];
  delete childEnv['AZURE_OPENAI_API_KEY'];
  for (const key of Object.keys(childEnv)) {
    if (/^NODE_TEST_/i.test(key)) {
      delete childEnv[key];
    }
  }
  assert.equal('AZURE_OPENAI_ENDPOINT' in childEnv, false);
  assert.equal('AZURE_OPENAI_API_KEY' in childEnv, false);

  const result = spawnSync(
    process.execPath,
    ['--import', tsxLoaderUrl, cliEntryPath, ...args],
    {
      cwd,
      env: childEnv,
      encoding: 'utf8',
      timeout: 60_000,
      windowsHide: true,
    },
  );
  assert.equal(result.error, undefined, `CLI subprocess failed to start: ${result.error}`);
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

// ---------------------------------------------------------------------------
// Fixture content
// ---------------------------------------------------------------------------

/** First lines of the REAL data/tasks.jsonl while it is a draft: marker + tasks. */
const draftTasksContent = [
  '# STATUS: DRAFT — pending human verification',
  '{"id":"t001","tier":"easy","prompt":"Convert the date 03/14/2016 from MM/DD/YYYY format to ISO 8601 format (YYYY-MM-DD). Respond with only the converted date, nothing else.","grader":"exact","expected":"2016-03-14"}',
  '{"id":"t003","tier":"easy","prompt":"Convert the number 44 and the number 2024 into Roman numerals. Answer in one short sentence that includes both Roman numerals in uppercase.","grader":"contains_all","expected":["XLIV","MMXXIV"]}',
  '',
].join('\n');

/** A tiny NON-draft task set: 2 tasks, deterministic graders only. */
const verifiedTasksContent = [
  '{"id":"u001","tier":"easy","prompt":"Reply with exactly OK, nothing else.","grader":"exact","expected":"OK"}',
  '{"id":"u002","tier":"easy","prompt":"Name the two primary colors red and blue.","grader":"contains_all","expected":["red","blue"]}',
  '',
].join('\n');

const configIds = ['nano', 'mini', 'mini-hi', 'full', 'full-hi'] as const;

/** One canonical cache line (the strict nine-field schema, binding key order). */
function cacheLine(taskId: string, config: string): string {
  return JSON.stringify({
    task_id: taskId,
    config,
    response: 'OK',
    tokens_in: 10,
    tokens_out: 2,
    latency_ms: 100,
    cost_usd: 0.000001,
    pass: true,
    ts: '2026-08-01T00:00:00.000Z',
  });
}

/** A cache.jsonl body covering EVERY task × config pair for the given task ids. */
function fullyCachedContent(taskIds: readonly string[]): string {
  const lines: string[] = [];
  for (const taskId of taskIds) {
    for (const config of configIds) {
      lines.push(cacheLine(taskId, config));
    }
  }
  return `${lines.join('\n')}\n`;
}

/** Write a data/ dir into `cwd` with tasks + the REAL configs.json/prices.json. */
function writeRunFixtures(cwd: string, tasksContent: string, cacheContent?: string): void {
  const dataDir = join(cwd, 'data');
  mkdirSync(dataDir, { recursive: true });
  writeFileSync(join(dataDir, 'tasks.jsonl'), tasksContent, 'utf8');
  copyFileSync(join(repoRoot, 'data', 'configs.json'), join(dataDir, 'configs.json'));
  copyFileSync(join(repoRoot, 'data', 'prices.json'), join(dataDir, 'prices.json'));
  if (cacheContent !== undefined) {
    writeFileSync(join(dataDir, 'cache.jsonl'), cacheContent, 'utf8');
  }
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('CLI run', () => {
  it('refuses while the draft marker is present, with no credentials and no config files', () => {
    // ONLY tasks.jsonl exists — no configs.json, no prices.json, no env vars.
    // Succeeding here proves the refusal precedes every credential check and
    // every other file read.
    const cwd = makeTempCwd();
    mkdirSync(join(cwd, 'data'), { recursive: true });
    writeFileSync(join(cwd, 'data', 'tasks.jsonl'), draftTasksContent, 'utf8');

    const result = runCli(['run'], cwd);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /# STATUS: DRAFT/);
    assert.match(result.stderr, /pending human verification|hand-verify/);
    assert.match(result.stderr, /remove the marker/);
  });

  it('fails clearly when data/tasks.jsonl is missing', () => {
    const cwd = makeTempCwd();
    const result = runCli(['run'], cwd);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /data\/tasks\.jsonl/);
    assert.match(result.stderr, /not found/);
  });

  it('exits 0 without credentials when every pair is cached, and leaves the cache byte-identical', () => {
    const cwd = makeTempCwd();
    const cacheContent = fullyCachedContent(['u001', 'u002']);
    writeRunFixtures(cwd, verifiedTasksContent, cacheContent);
    const cachePath = join(cwd, 'data', 'cache.jsonl');
    const cacheBytesBefore = readFileSync(cachePath);

    // No env vars are set (runCli strips them) — exit 0 proves the client is
    // never constructed when the plan is empty.
    const result = runCli(['run'], cwd);
    assert.equal(result.status, 0, `expected success, stderr: ${result.stderr}`);
    assert.match(result.stdout, /all 10 pairs cached, 0 executed, 10 skipped/);

    const cacheBytesAfter = readFileSync(cachePath);
    assert.ok(
      cacheBytesBefore.equals(cacheBytesAfter),
      'cache.jsonl changed during a fully-cached run',
    );
  });

  it('fails on missing Azure env vars when pairs need executing (never silently proceeds)', () => {
    const cwd = makeTempCwd();
    writeRunFixtures(cwd, verifiedTasksContent); // no cache.jsonl → 10 pairs to execute

    const result = runCli(['run'], cwd);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /AZURE_OPENAI_ENDPOINT/);
    assert.match(result.stderr, /AZURE_OPENAI_API_KEY/);
    // Nothing was executed: no cache file appeared.
    assert.equal(existsSync(join(cwd, 'data', 'cache.jsonl')), false);
  });
});

describe('CLI usage and other commands', () => {
  it('prints usage listing run, eval, and report when no command is given, and exits non-zero', () => {
    const cwd = makeTempCwd();
    const result = runCli([], cwd);
    assert.notEqual(result.status, 0);
    const output = result.stdout + result.stderr;
    assert.match(output, /Usage:/);
    assert.match(output, /\brun\b/);
    assert.match(output, /\beval\b/);
    assert.match(output, /\breport\b/);
  });

  it('prints usage and exits non-zero on an unknown command', () => {
    const cwd = makeTempCwd();
    const result = runCli(['frobnicate'], cwd);
    assert.notEqual(result.status, 0);
    const output = result.stdout + result.stderr;
    assert.match(output, /unknown command "frobnicate"/);
    assert.match(output, /Usage:/);
    assert.match(output, /\brun\b/);
    assert.match(output, /\beval\b/);
    assert.match(output, /\breport\b/);
  });

  it('lists report as a real command in usage (no longer "not implemented")', () => {
    const cwd = makeTempCwd();
    const result = runCli([], cwd);
    assert.notEqual(result.status, 0);
    const output = result.stdout + result.stderr;
    // The report line describes the real behavior: the two output files and
    // the eval-first prerequisite — and nothing anywhere says "not implemented".
    assert.match(output, /report\s+re-run the evaluation offline/);
    assert.match(output, /reports\/frontier\.svg/);
    assert.match(output, /reports\/summary\.md/);
    assert.doesNotMatch(output, /not implemented/);
  });
});

// ---------------------------------------------------------------------------
// eval (PLAN task 24)
// ---------------------------------------------------------------------------

/**
 * A 3-task NON-draft task set for eval fixtures. u003 is a json_schema task
 * whose cached response ("OK", from cacheLine) fails the cascade's structural
 * check on every probed rung — so the cascade demonstrably escalates through
 * the full ladder (nano → mini → full, 3 hops) on exactly one task.
 */
const evalTaskIds = ['u001', 'u002', 'u003'] as const;
const evalTasksContent = [
  '{"id":"u001","tier":"easy","prompt":"Reply with exactly OK, nothing else.","grader":"exact","expected":"OK"}',
  '{"id":"u002","tier":"easy","prompt":"Name the two primary colors red and blue.","grader":"contains_all","expected":["red","blue"]}',
  '{"id":"u003","tier":"medium","prompt":"Return a JSON object with key status set to done.","grader":"json_schema","expected":{"status":"done"}}',
  '',
].join('\n');

/** The same task set WITH the draft marker (for the marker-does-not-block-eval test). */
const draftEvalTasksContent = `# STATUS: DRAFT — pending human verification\n${evalTasksContent}`;

/**
 * Eval fixtures: data/ (tasks + the real configs.json/prices.json + optional
 * cache.jsonl) plus policies/v1.yaml copied verbatim from the repo.
 */
function writeEvalFixtures(cwd: string, tasksContent: string, cacheContent?: string): void {
  writeRunFixtures(cwd, tasksContent, cacheContent);
  const policiesDir = join(cwd, 'policies');
  mkdirSync(policiesDir, { recursive: true });
  copyFileSync(join(repoRoot, 'policies', 'v1.yaml'), join(policiesDir, 'v1.yaml'));
}

describe('CLI eval', () => {
  it('fails with a "no cache" error mentioning run before any cache exists', () => {
    // Tasks + policy + configs/prices are all present — ONLY the cache is
    // missing, so the failure is unambiguously the no-cache check.
    const cwd = makeTempCwd();
    writeEvalFixtures(cwd, evalTasksContent);

    const result = runCli(['eval'], cwd);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /no cache/);
    assert.match(result.stderr, /data\/cache\.jsonl/);
    assert.match(result.stderr, /\brun\b/);
    assert.equal(existsSync(join(cwd, 'data', 'decisions.jsonl')), false);
  });

  it('treats an existing-but-empty cache.jsonl as no cache', () => {
    const cwd = makeTempCwd();
    writeEvalFixtures(cwd, evalTasksContent, ''); // the file exists, nothing cached

    const result = runCli(['eval'], cwd);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /no cache/);
    assert.match(result.stderr, /\brun\b/);
    assert.equal(existsSync(join(cwd, 'data', 'decisions.jsonl')), false);
  });

  it('prints the comparison table + footnote and writes decisions.jsonl from a fixture cache', () => {
    const cwd = makeTempCwd();
    writeEvalFixtures(cwd, evalTasksContent, fullyCachedContent(evalTaskIds));

    const result = runCli(['eval'], cwd);
    assert.equal(result.status, 0, `expected success, stderr: ${result.stderr}`);

    // Header row (all nine binding columns, in order).
    assert.match(
      result.stdout,
      /strategy\s+pass_rate\s+total_cost_usd\s+p50_ms\s+p95_ms\s+over_routing\s+under_routing\s+regret\s+escalations/,
    );
    // fixed:nano — every task cached at 0.000001 / 100 ms / pass, so:
    // 3/3 pass, cost 3e-6, p50 = p95 = 100, no mis-routing, regret 1, no escalations.
    assert.match(
      result.stdout,
      /^fixed:nano\s+100\.0%\s+0\.000003\s+100\s+100\s+0\.0%\s+0\.0%\s+1\.000\s+0$/m,
    );
    // cascade — u003's "OK" fails the json_schema structural check on nano and
    // mini, so it escalates through the full 3-rung ladder: cost 5e-6 total,
    // latencies [100, 100, 300] → p50 100 / p95 300, regret 5/3, 1 escalation.
    assert.match(
      result.stdout,
      /^cascade\s+100\.0%\s+0\.000005\s+100\s+300\s+0\.0%\s+0\.0%\s+1\.667\s+1$/m,
    );
    // classifier — all three prompts score into the easy band → first rung
    // (nano) for every task, so its row equals fixed:nano's numbers.
    assert.match(
      result.stdout,
      /^classifier\s+100\.0%\s+0\.000003\s+100\s+100\s+0\.0%\s+0\.0%\s+1\.000\s+0$/m,
    );
    // The ORACLE row (cheapest passing config per task = nano on ties).
    assert.match(
      result.stdout,
      /^oracle\s+100\.0%\s+0\.000003\s+100\s+100\s+0\.0%\s+0\.0%\s+1\.000\s+0$/m,
    );
    // The Ambiguity-5 footnote (held-out membership is seed-determined, so the
    // exact X/Y is asserted loosely; the wording is binding).
    assert.match(result.stdout, /\* classifier held-out pass rate: \d+\/\d+ \(/);
    assert.match(result.stdout, /in-sample half excluded/);

    // decisions.jsonl: created, non-empty, one row per task × strategy.
    const decisionsPath = join(cwd, 'data', 'decisions.jsonl');
    assert.ok(existsSync(decisionsPath), 'decisions.jsonl was not written');
    const decisionLines = readFileSync(decisionsPath, 'utf8')
      .split('\n')
      .filter((line) => line !== '');
    assert.equal(decisionLines.length, 3 * 7, 'expected 3 tasks x 7 strategies decision rows');
  });

  it('writes byte-identical decisions.jsonl across two invocations (deterministic replay)', () => {
    const cwd = makeTempCwd();
    writeEvalFixtures(cwd, evalTasksContent, fullyCachedContent(evalTaskIds));
    const decisionsPath = join(cwd, 'data', 'decisions.jsonl');

    const firstRun = runCli(['eval'], cwd);
    assert.equal(firstRun.status, 0, `expected success, stderr: ${firstRun.stderr}`);
    const firstBytes = readFileSync(decisionsPath);
    assert.ok(firstBytes.length > 0, 'first decisions.jsonl is empty');

    const secondRun = runCli(['eval'], cwd);
    assert.equal(secondRun.status, 0, `expected success, stderr: ${secondRun.stderr}`);
    const secondBytes = readFileSync(decisionsPath);

    assert.ok(
      firstBytes.equals(secondBytes),
      'decisions.jsonl bytes differ across two eval invocations',
    );
  });

  it('accepts --policy with a custom path', () => {
    const cwd = makeTempCwd();
    writeEvalFixtures(cwd, evalTasksContent, fullyCachedContent(evalTaskIds));
    copyFileSync(join(cwd, 'policies', 'v1.yaml'), join(cwd, 'policies', 'custom.yaml'));

    const result = runCli(['eval', '--policy', 'policies/custom.yaml'], cwd);
    assert.equal(result.status, 0, `expected success, stderr: ${result.stderr}`);
    assert.match(result.stdout, /^oracle\b/m);
    assert.ok(existsSync(join(cwd, 'data', 'decisions.jsonl')));
  });

  it('fails clearly when the --policy path does not exist', () => {
    const cwd = makeTempCwd();
    writeEvalFixtures(cwd, evalTasksContent, fullyCachedContent(evalTaskIds));

    const result = runCli(['eval', '--policy', 'policies/nope.yaml'], cwd);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /policies\/nope\.yaml/);
    assert.match(result.stderr, /not found/);
  });

  it('rejects unknown extra arguments with an error and usage', () => {
    const cwd = makeTempCwd();
    const result = runCli(['eval', '--frobnicate'], cwd);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /--policy/);
    assert.match(result.stderr, /Usage:/);
  });

  it('is NOT blocked by the draft marker (the marker blocks only run)', () => {
    // PLAN assumption: "The draft marker blocks only `run`" — eval replays the
    // cache and spends nothing, so a draft task set must still evaluate. No
    // env vars are set anywhere in these tests (runCli strips them), which is
    // the standing proof that no eval code path can reach the API.
    const cwd = makeTempCwd();
    writeEvalFixtures(cwd, draftEvalTasksContent, fullyCachedContent(evalTaskIds));

    const result = runCli(['eval'], cwd);
    assert.equal(result.status, 0, `expected success, stderr: ${result.stderr}`);
    assert.match(result.stdout, /^oracle\b/m);
    assert.ok(existsSync(join(cwd, 'data', 'decisions.jsonl')));
  });
});

// ---------------------------------------------------------------------------
// report (PLAN task 26)
// ---------------------------------------------------------------------------

describe('CLI report', () => {
  // NO env vars are set in ANY of these tests (runCli strips the Azure
  // credentials) — the standing proof that no report code path can reach the
  // API.

  it('fails with a "no decisions — run eval first" error before eval has run', () => {
    // Tasks + policy + configs/prices + a FULL cache are all present — only
    // decisions.jsonl is missing, so the failure is unambiguously the
    // pipeline gate (eval has not run yet).
    const cwd = makeTempCwd();
    writeEvalFixtures(cwd, evalTasksContent, fullyCachedContent(evalTaskIds));

    const result = runCli(['report'], cwd);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /no decisions/);
    assert.match(result.stderr, /data\/decisions\.jsonl/);
    assert.match(result.stderr, /run `npm start -- eval` first/);
    assert.equal(
      existsSync(join(cwd, 'reports')),
      false,
      'reports/ must not be created when report fails the decisions gate',
    );
  });

  it('writes reports/frontier.svg + reports/summary.md after eval (full offline pipeline)', () => {
    const cwd = makeTempCwd();
    writeEvalFixtures(cwd, evalTasksContent, fullyCachedContent(evalTaskIds));

    const evalResult = runCli(['eval'], cwd);
    assert.equal(evalResult.status, 0, `eval failed, stderr: ${evalResult.stderr}`);

    const reportResult = runCli(['report'], cwd);
    assert.equal(reportResult.status, 0, `expected success, stderr: ${reportResult.stderr}`);

    const svgPath = join(cwd, 'reports', 'frontier.svg');
    const summaryPath = join(cwd, 'reports', 'summary.md');
    assert.ok(existsSync(svgPath), 'reports/frontier.svg was not written');
    assert.ok(existsSync(summaryPath), 'reports/summary.md was not written');

    const svgContent = readFileSync(svgPath, 'utf8');
    const summaryContent = readFileSync(summaryPath, 'utf8');
    assert.ok(svgContent.length > 0, 'frontier.svg is empty');
    assert.ok(summaryContent.length > 0, 'summary.md is empty');
    assert.match(svgContent, /^<svg/);
    assert.match(
      summaryContent,
      /\| strategy \| pass_rate \| total_cost_usd \| p50_ms \| p95_ms \| over_routing \| under_routing \| regret \| escalations \|/,
    );

    // Confirmation lines, one per file.
    assert.match(reportResult.stdout, /wrote reports\/frontier\.svg/);
    assert.match(reportResult.stdout, /wrote reports\/summary\.md/);
  });

  it('writes byte-identical report files across two invocations (deterministic)', () => {
    const cwd = makeTempCwd();
    writeEvalFixtures(cwd, evalTasksContent, fullyCachedContent(evalTaskIds));
    const evalResult = runCli(['eval'], cwd);
    assert.equal(evalResult.status, 0, `eval failed, stderr: ${evalResult.stderr}`);
    const svgPath = join(cwd, 'reports', 'frontier.svg');
    const summaryPath = join(cwd, 'reports', 'summary.md');

    const firstReport = runCli(['report'], cwd);
    assert.equal(firstReport.status, 0, `expected success, stderr: ${firstReport.stderr}`);
    const firstSvgBytes = readFileSync(svgPath);
    const firstSummaryBytes = readFileSync(summaryPath);
    assert.ok(firstSvgBytes.length > 0, 'first frontier.svg is empty');

    const secondReport = runCli(['report'], cwd);
    assert.equal(secondReport.status, 0, `expected success, stderr: ${secondReport.stderr}`);
    assert.ok(
      firstSvgBytes.equals(readFileSync(svgPath)),
      'frontier.svg bytes differ across two report invocations',
    );
    assert.ok(
      firstSummaryBytes.equals(readFileSync(summaryPath)),
      'summary.md bytes differ across two report invocations',
    );
  });
});
