/**
 * Cache + decisions file adapter (PLAN task 19) — THE I/O boundary for
 * data/cache.jsonl and data/decisions.jsonl. fs usage is deliberate and
 * confined here; everything the pure core consumes arrives as parsed values.
 *
 * Reading (cache.jsonl — the ground truth everything reads):
 * - parseCacheContent is pure string → CacheEntry[]; readCacheIndex is the
 *   thin fs wrapper around it. A MISSING file is a valid empty cache (the
 *   state before the first `run`), so readCacheIndex returns an empty index
 *   rather than throwing.
 * - Every line must be a JSON object carrying EXACTLY the nine schema fields
 *   (task_id, config, response, tokens_in, tokens_out, latency_ms, cost_usd,
 *   pass, ts) with the right types. UNKNOWN KEYS ARE REJECTED: this adapter
 *   is the only writer of cache.jsonl, so an unrecognized key can only mean
 *   corruption or hand-editing, and tolerating it would silently drop data
 *   integrity. Validation is structural only — no semantic range checks
 *   (e.g. negative token counts are not caught here).
 * - Blank lines are skipped; CRLF line endings are tolerated on read (the
 *   adapter itself only ever writes LF).
 * - Duplicate (task_id, config) pairs are rejected: the cache is ground
 *   truth, and a duplicate would make lookups ambiguous.
 * - Violations throw CacheValidationError naming the 1-based line number.
 *
 * Writing:
 * - appendCacheEntry appends ONE canonical JSON line (schema key order,
 *   single trailing LF), creating the file and its parent directory when
 *   needed — this is what makes `run` resumable mid-flight.
 * - writeDecisionsFile is a FULL REWRITE, never an append: eval's contract is
 *   a byte-identical decisions.jsonl for identical inputs, and appending
 *   would accumulate stale rows and break that determinism.
 *
 * Idempotency driver: missingPairs diffs the (task × config) grid against the
 * index; `run` executes exactly the returned pairs, so a fully-cached input
 * yields an empty plan and a second invocation adds zero cache lines.
 */

import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

import { CONFIG_TABLE_ORDER } from '../core/metrics.js';
import type { CacheEntry, CacheIndex, ConfigId, Task } from '../core/types.js';

/**
 * Thrown for any malformed cache.jsonl CONTENT: invalid JSON lines, missing,
 * mistyped, or unknown fields, unknown config ids, and duplicate
 * (task_id, config) pairs. Always names the 1-based line number.
 */
export class CacheValidationError extends Error {
  /** 1-based line number of the offending line in the file content. */
  readonly lineNumber: number;

  constructor(detail: string, lineNumber: number) {
    super(`cache.jsonl line ${lineNumber}: ${detail}`);
    this.name = 'CacheValidationError';
    this.lineNumber = lineNumber;
  }
}

/**
 * Thrown by buildCacheIndex when handed duplicate (task_id, config) entries
 * directly (i.e. not via parseCacheContent, which already rejects them with a
 * line number). A duplicate pair would make CacheIndex.get ambiguous.
 */
export class DuplicateCacheEntryError extends Error {
  readonly taskId: string;
  readonly config: ConfigId;

  constructor(taskId: string, config: ConfigId) {
    super(
      `duplicate cache entry for task "${taskId}" × config "${config}" — ` +
        `the cache is ground truth and duplicate pairs are ambiguous`,
    );
    this.name = 'DuplicateCacheEntryError';
    this.taskId = taskId;
    this.config = config;
  }
}

/** The nine schema fields, in the binding CLAUDE.md key order. */
const cacheEntryFields = [
  'task_id',
  'config',
  'response',
  'tokens_in',
  'tokens_out',
  'latency_ms',
  'cost_usd',
  'pass',
  'ts',
] as const;

const knownFieldNames: ReadonlySet<string> = new Set(cacheEntryFields);

/** Composite lookup key; NUL cannot appear in a task id read from JSON lines sanely. */
function pairKey(taskId: string, config: ConfigId): string {
  return `${taskId}\u0000${config}`;
}

/** Split file content into lines, tolerating both LF and CRLF endings. */
function splitLines(fileContent: string): string[] {
  return fileContent.split(/\r?\n/);
}

function isPlainJsonObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isConfigId(value: unknown): value is ConfigId {
  return (
    typeof value === 'string' && (CONFIG_TABLE_ORDER as readonly string[]).includes(value)
  );
}

/** Read a required field, throwing when it is absent. */
function readRequiredField(
  record: Record<string, unknown>,
  field: string,
  lineNumber: number,
): unknown {
  if (!(field in record)) {
    throw new CacheValidationError(`missing required field "${field}"`, lineNumber);
  }
  return record[field];
}

function requireString(
  record: Record<string, unknown>,
  field: string,
  lineNumber: number,
): string {
  const value = readRequiredField(record, field, lineNumber);
  if (typeof value !== 'string') {
    throw new CacheValidationError(
      `"${field}" must be a string (got ${JSON.stringify(value)})`,
      lineNumber,
    );
  }
  return value;
}

function requireNumber(
  record: Record<string, unknown>,
  field: string,
  lineNumber: number,
): number {
  const value = readRequiredField(record, field, lineNumber);
  if (typeof value !== 'number') {
    throw new CacheValidationError(
      `"${field}" must be a number (got ${JSON.stringify(value)})`,
      lineNumber,
    );
  }
  return value;
}

function requireBoolean(
  record: Record<string, unknown>,
  field: string,
  lineNumber: number,
): boolean {
  const value = readRequiredField(record, field, lineNumber);
  if (typeof value !== 'boolean') {
    throw new CacheValidationError(
      `"${field}" must be a boolean (got ${JSON.stringify(value)})`,
      lineNumber,
    );
  }
  return value;
}

/** Parse and validate one non-blank line into a CacheEntry. */
function parseCacheLine(line: string, lineNumber: number): CacheEntry {
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch (cause) {
    const reason = cause instanceof Error ? cause.message : String(cause);
    throw new CacheValidationError(`invalid JSON: ${reason}`, lineNumber);
  }
  if (!isPlainJsonObject(parsed)) {
    throw new CacheValidationError('cache line must be a JSON object', lineNumber);
  }

  const taskId = requireString(parsed, 'task_id', lineNumber);
  if (taskId.trim() === '') {
    throw new CacheValidationError('"task_id" must be a non-empty string', lineNumber);
  }

  const configValue = readRequiredField(parsed, 'config', lineNumber);
  if (!isConfigId(configValue)) {
    throw new CacheValidationError(
      `"config" must be one of ${CONFIG_TABLE_ORDER.map((id) => `"${id}"`).join(', ')} ` +
        `(got ${JSON.stringify(configValue)})`,
      lineNumber,
    );
  }

  const response = requireString(parsed, 'response', lineNumber);
  const tokensIn = requireNumber(parsed, 'tokens_in', lineNumber);
  const tokensOut = requireNumber(parsed, 'tokens_out', lineNumber);
  const latencyMs = requireNumber(parsed, 'latency_ms', lineNumber);
  const costUsd = requireNumber(parsed, 'cost_usd', lineNumber);
  const pass = requireBoolean(parsed, 'pass', lineNumber);
  const ts = requireString(parsed, 'ts', lineNumber);
  if (ts.trim() === '') {
    throw new CacheValidationError('"ts" must be a non-empty string', lineNumber);
  }

  // Reject unknown keys — see the module docs for why integrity beats tolerance.
  for (const key of Object.keys(parsed)) {
    if (!knownFieldNames.has(key)) {
      throw new CacheValidationError(
        `unknown field "${key}" (the cache schema allows exactly: ${cacheEntryFields.join(', ')})`,
        lineNumber,
      );
    }
  }

  return {
    task_id: taskId,
    config: configValue,
    response,
    tokens_in: tokensIn,
    tokens_out: tokensOut,
    latency_ms: latencyMs,
    cost_usd: costUsd,
    pass,
    ts,
  };
}

/**
 * Parse cache.jsonl content into CacheEntry[] in file order. Pure — callers at
 * the boundary read the file and pass its CONTENT in. Blank lines are skipped;
 * every other line is validated against the binding schema (unknown keys
 * rejected). Duplicate (task_id, config) pairs throw. All violations throw
 * CacheValidationError naming the 1-based line number.
 */
export function parseCacheContent(fileContent: string): CacheEntry[] {
  const entries: CacheEntry[] = [];
  const seenPairs = new Set<string>();
  const lines = splitLines(fileContent);
  for (let index = 0; index < lines.length; index += 1) {
    const lineNumber = index + 1;
    const trimmed = lines[index].trim();
    if (trimmed === '') {
      continue;
    }
    const entry = parseCacheLine(trimmed, lineNumber);
    const key = pairKey(entry.task_id, entry.config);
    if (seenPairs.has(key)) {
      throw new CacheValidationError(
        `duplicate (task_id, config) pair: task "${entry.task_id}" × config "${entry.config}" ` +
          `already cached on an earlier line`,
        lineNumber,
      );
    }
    seenPairs.add(key);
    entries.push(entry);
  }
  return entries;
}

/**
 * Build the CacheIndex the core consumes: get by (taskId, config), entries()
 * in the input (file) order. The input array is copied, so later mutation of
 * the caller's array cannot desynchronize lookups from entries(). Duplicate
 * (task_id, config) entries throw DuplicateCacheEntryError.
 */
export function buildCacheIndex(entries: readonly CacheEntry[]): CacheIndex {
  const byPair = new Map<string, CacheEntry>();
  const orderedEntries: readonly CacheEntry[] = [...entries];
  for (const entry of orderedEntries) {
    const key = pairKey(entry.task_id, entry.config);
    if (byPair.has(key)) {
      throw new DuplicateCacheEntryError(entry.task_id, entry.config);
    }
    byPair.set(key, entry);
  }
  return {
    get: (taskId, config) => byPair.get(pairKey(taskId, config)),
    entries: () => orderedEntries,
  };
}

/**
 * Read cache.jsonl from disk into a CacheIndex. A missing file is a valid
 * EMPTY cache (the state before the first `run`) and yields an empty index;
 * an existing file is parsed strictly (see parseCacheContent).
 */
export function readCacheIndex(filePath: string): CacheIndex {
  if (!existsSync(filePath)) {
    return buildCacheIndex([]);
  }
  const fileContent = readFileSync(filePath, 'utf8');
  return buildCacheIndex(parseCacheContent(fileContent));
}

/**
 * The idempotency driver for `run`: every (task, config) pair NOT already in
 * the index, in deterministic task-major order (for each task in the given
 * task order, each config in the given config order). A fully-cached input
 * yields an empty plan — which is exactly why a second `run` adds zero lines.
 */
export function missingPairs(
  tasks: readonly Task[],
  configs: readonly ConfigId[],
  index: CacheIndex,
): Array<{ task: Task; config: ConfigId }> {
  const missing: Array<{ task: Task; config: ConfigId }> = [];
  for (const task of tasks) {
    for (const config of configs) {
      if (index.get(task.id, config) === undefined) {
        missing.push({ task, config });
      }
    }
  }
  return missing;
}

/**
 * Serialize one CacheEntry as its canonical JSON line (no newline). The object
 * literal fixes the key order to the binding schema order — task_id, config,
 * response, tokens_in, tokens_out, latency_ms, cost_usd, pass, ts — which
 * JSON.stringify preserves (ECMAScript string-key insertion order).
 */
export function serializeCacheEntry(entry: CacheEntry): string {
  return JSON.stringify({
    task_id: entry.task_id,
    config: entry.config,
    response: entry.response,
    tokens_in: entry.tokens_in,
    tokens_out: entry.tokens_out,
    latency_ms: entry.latency_ms,
    cost_usd: entry.cost_usd,
    pass: entry.pass,
    ts: entry.ts,
  });
}

/**
 * Append one cache line (canonical serialization + a single LF), creating the
 * file and its parent directory when needed. Append-only is what lets an
 * interrupted `run` resume without losing completed work.
 */
export function appendCacheEntry(filePath: string, entry: CacheEntry): void {
  mkdirSync(dirname(filePath), { recursive: true });
  appendFileSync(filePath, `${serializeCacheEntry(entry)}\n`, 'utf8');
}

/**
 * Write decisions.jsonl as a FULL REWRITE of the canonical string produced by
 * evaluate (never an append — appending would accumulate stale rows and break
 * the byte-identical-replay contract). Creates the parent directory when
 * needed. The content is written verbatim: eval's bytes are the file's bytes.
 */
export function writeDecisionsFile(filePath: string, decisionsJsonl: string): void {
  mkdirSync(dirname(filePath), { recursive: true });
  writeFileSync(filePath, decisionsJsonl, 'utf8');
}
