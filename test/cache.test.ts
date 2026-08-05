import { strict as assert } from 'node:assert';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import {
  appendCacheEntry,
  buildCacheIndex,
  CacheValidationError,
  DuplicateCacheEntryError,
  missingPairs,
  parseCacheContent,
  readCacheIndex,
  serializeCacheEntry,
  writeDecisionsFile,
} from '../src/adapters/cache.js';
import type { CacheEntry, ConfigId, Task } from '../src/core/types.js';

/** A valid CacheEntry with overrides applied. */
function cacheEntry(overrides: Partial<CacheEntry> = {}): CacheEntry {
  return {
    task_id: 't001',
    config: 'nano',
    response: 'Paris',
    tokens_in: 812,
    tokens_out: 214,
    latency_ms: 1430,
    cost_usd: 0.00091,
    pass: true,
    ts: '2026-07-20T12:00:00.000Z',
    ...overrides,
  };
}

/**
 * A cache line built from the valid baseline with raw overrides applied
 * (an override of undefined deletes the field — for missing-field tests).
 */
function cacheLine(overrides: Record<string, unknown> = {}): string {
  const merged: Record<string, unknown> = { ...cacheEntry(), ...overrides };
  for (const [key, value] of Object.entries(overrides)) {
    if (value === undefined) delete merged[key];
  }
  return JSON.stringify(merged);
}

/** A minimal exact-grader Task with the given id. */
function task(id: string): Task {
  return { id, tier: 'easy', prompt: 'Capital of France?', grader: 'exact', expected: 'Paris' };
}

/** Assert parseCacheContent throws a CacheValidationError on the given line. */
function assertParseThrows(content: string, messagePattern: RegExp, lineNumber: number): void {
  assert.throws(
    () => parseCacheContent(content),
    (error: unknown) => {
      assert.ok(
        error instanceof CacheValidationError,
        `expected CacheValidationError, got ${String(error)}`,
      );
      assert.equal(error.name, 'CacheValidationError');
      assert.match(error.message, messagePattern);
      assert.equal(error.lineNumber, lineNumber);
      return true;
    },
  );
}

/** Run a test body inside a fresh temp dir, removing it afterwards. */
function withTempDir(testBody: (dir: string) => void): void {
  const dir = mkdtempSync(join(tmpdir(), 'routebench-cache-test-'));
  try {
    testBody(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe('parseCacheContent — happy path', () => {
  it('parses multiple valid lines in file order', () => {
    const content = [
      cacheLine(),
      cacheLine({ task_id: 't001', config: 'mini', pass: false }),
      cacheLine({ task_id: 't002', config: 'full-hi', cost_usd: 0.5 }),
    ].join('\n');
    const entries = parseCacheContent(content);

    assert.equal(entries.length, 3);
    assert.deepEqual(entries[0], cacheEntry());
    assert.deepEqual(entries[1], cacheEntry({ task_id: 't001', config: 'mini', pass: false }));
    assert.deepEqual(entries[2], cacheEntry({ task_id: 't002', config: 'full-hi', cost_usd: 0.5 }));
  });

  it('returns [] for empty content', () => {
    assert.deepEqual(parseCacheContent(''), []);
  });

  it('skips blank and whitespace-only lines', () => {
    const content = `\n${cacheLine()}\n\n   \n${cacheLine({ config: 'mini' })}\n`;
    const entries = parseCacheContent(content);
    assert.equal(entries.length, 2);
    assert.deepEqual(
      entries.map((entry) => entry.config),
      ['nano', 'mini'],
    );
  });

  it('tolerates CRLF line endings', () => {
    const content = `${cacheLine()}\r\n${cacheLine({ config: 'mini' })}\r\n`;
    assert.equal(parseCacheContent(content).length, 2);
  });

  it('accepts any JSON key order within a line (key order is not semantic)', () => {
    const shuffled =
      '{"ts":"2026-07-20T12:00:00.000Z","pass":true,"cost_usd":0.00091,"latency_ms":1430,' +
      '"tokens_out":214,"tokens_in":812,"response":"Paris","config":"nano","task_id":"t001"}';
    assert.deepEqual(parseCacheContent(shuffled), [cacheEntry()]);
  });
});

describe('parseCacheContent — rejects malformed content', () => {
  it('rejects invalid JSON, naming the line number', () => {
    assertParseThrows(`${cacheLine()}\nnot json`, /invalid JSON/, 2);
  });

  it('rejects a line that is not a JSON object', () => {
    assertParseThrows('[1,2,3]', /must be a JSON object/, 1);
    assertParseThrows('"a string"', /must be a JSON object/, 1);
  });

  const requiredFields = [
    'task_id',
    'config',
    'response',
    'tokens_in',
    'tokens_out',
    'latency_ms',
    'cost_usd',
    'pass',
    'ts',
  ];
  for (const field of requiredFields) {
    it(`rejects a line missing "${field}", naming the line number`, () => {
      const content = `${cacheLine()}\n${cacheLine({ task_id: 't002', [field]: undefined })}`;
      assertParseThrows(content, new RegExp(`missing required field "${field}"`), 2);
    });
  }

  const typeViolations: Array<{ field: string; value: unknown; pattern: RegExp }> = [
    { field: 'task_id', value: 42, pattern: /"task_id" must be a string/ },
    { field: 'task_id', value: '   ', pattern: /"task_id" must be a non-empty string/ },
    { field: 'response', value: 7, pattern: /"response" must be a string/ },
    { field: 'tokens_in', value: '812', pattern: /"tokens_in" must be a number/ },
    { field: 'tokens_out', value: null, pattern: /"tokens_out" must be a number/ },
    { field: 'latency_ms', value: true, pattern: /"latency_ms" must be a number/ },
    { field: 'cost_usd', value: '0.00091', pattern: /"cost_usd" must be a number/ },
    { field: 'pass', value: 'true', pattern: /"pass" must be a boolean/ },
    { field: 'ts', value: 123, pattern: /"ts" must be a string/ },
    { field: 'ts', value: '', pattern: /"ts" must be a non-empty string/ },
  ];
  for (const { field, value, pattern } of typeViolations) {
    it(`rejects ${field} = ${JSON.stringify(value)}, naming the line number`, () => {
      const content = `${cacheLine()}\n${cacheLine({ task_id: 't002', [field]: value })}`;
      assertParseThrows(content, pattern, 2);
    });
  }

  it('rejects an unknown config id, naming the line number', () => {
    assertParseThrows(cacheLine({ config: 'gpt-4' }), /"config" must be one of/, 1);
    assertParseThrows(cacheLine({ config: 7 }), /"config" must be one of/, 1);
  });

  it('rejects unknown extra keys (the cache is written only by this adapter)', () => {
    assertParseThrows(cacheLine({ extra_key: 1 }), /unknown field "extra_key"/, 1);
  });

  it('rejects a duplicate (task_id, config) pair at the second occurrence', () => {
    const content = [
      cacheLine(),
      cacheLine({ config: 'mini' }),
      cacheLine({ response: 'a different response for the same pair' }),
    ].join('\n');
    assertParseThrows(content, /duplicate \(task_id, config\) pair.*"t001".*"nano"/, 3);
  });

  it('counts blank lines when numbering the offending line', () => {
    assertParseThrows(`\n\n${cacheLine({ pass: 1 })}`, /"pass" must be a boolean/, 3);
  });
});

describe('buildCacheIndex', () => {
  it('gets entries by (taskId, config) and returns undefined on misses', () => {
    const first = cacheEntry();
    const second = cacheEntry({ task_id: 't002', config: 'mini' });
    const index = buildCacheIndex([first, second]);

    assert.deepEqual(index.get('t001', 'nano'), first);
    assert.deepEqual(index.get('t002', 'mini'), second);
    assert.equal(index.get('t001', 'mini'), undefined);
    assert.equal(index.get('t002', 'nano'), undefined);
    assert.equal(index.get('t999', 'nano'), undefined);
  });

  it('entries() preserves file order', () => {
    const inputs = [
      cacheEntry({ task_id: 't003', config: 'full' }),
      cacheEntry({ task_id: 't001', config: 'nano' }),
      cacheEntry({ task_id: 't002', config: 'mini-hi' }),
    ];
    const index = buildCacheIndex(inputs);
    assert.deepEqual(
      index.entries().map((entry) => entry.task_id),
      ['t003', 't001', 't002'],
    );
  });

  it('builds an empty index from no entries', () => {
    const index = buildCacheIndex([]);
    assert.deepEqual(index.entries(), []);
    assert.equal(index.get('t001', 'nano'), undefined);
  });

  it('copies the input array (later mutation does not leak in)', () => {
    const inputs = [cacheEntry()];
    const index = buildCacheIndex(inputs);
    inputs.push(cacheEntry({ task_id: 't002' }));
    assert.equal(index.entries().length, 1);
  });

  it('rejects duplicate (task_id, config) entries with a typed error', () => {
    assert.throws(
      () => buildCacheIndex([cacheEntry(), cacheEntry({ response: 'other' })]),
      (error: unknown) => {
        assert.ok(error instanceof DuplicateCacheEntryError);
        assert.equal(error.name, 'DuplicateCacheEntryError');
        assert.equal(error.taskId, 't001');
        assert.equal(error.config, 'nano');
        return true;
      },
    );
  });
});

describe('missingPairs — the idempotency driver', () => {
  const tasks = [task('t001'), task('t002')];
  const configs: ConfigId[] = ['nano', 'mini'];

  it('fully-cached input yields an EMPTY plan (run idempotency at unit level)', () => {
    const index = buildCacheIndex([
      cacheEntry({ task_id: 't001', config: 'nano' }),
      cacheEntry({ task_id: 't001', config: 'mini' }),
      cacheEntry({ task_id: 't002', config: 'nano' }),
      cacheEntry({ task_id: 't002', config: 'mini' }),
    ]);
    assert.deepEqual(missingPairs(tasks, configs, index), []);
  });

  it('empty cache yields the full grid in task-major deterministic order', () => {
    const plan = missingPairs(tasks, configs, buildCacheIndex([]));
    assert.deepEqual(
      plan.map((pair) => [pair.task.id, pair.config]),
      [
        ['t001', 'nano'],
        ['t001', 'mini'],
        ['t002', 'nano'],
        ['t002', 'mini'],
      ],
    );
  });

  it('partially-cached input yields exactly the uncached pairs, in order', () => {
    const index = buildCacheIndex([
      cacheEntry({ task_id: 't001', config: 'mini' }),
      cacheEntry({ task_id: 't002', config: 'nano' }),
    ]);
    assert.deepEqual(
      missingPairs(tasks, configs, index).map((pair) => [pair.task.id, pair.config]),
      [
        ['t001', 'nano'],
        ['t002', 'mini'],
      ],
    );
  });

  it('returns [] for an empty task list and for an empty config list', () => {
    assert.deepEqual(missingPairs([], configs, buildCacheIndex([])), []);
    assert.deepEqual(missingPairs(tasks, [], buildCacheIndex([])), []);
  });

  it('plan items reference the original Task objects', () => {
    const plan = missingPairs(tasks, configs, buildCacheIndex([]));
    assert.equal(plan[0].task, tasks[0]);
  });
});

describe('serializeCacheEntry + appendCacheEntry', () => {
  it('serializes with the exact schema key order', () => {
    assert.equal(
      serializeCacheEntry(cacheEntry({ task_id: 't042', config: 'mini' })),
      '{"task_id":"t042","config":"mini","response":"Paris","tokens_in":812,"tokens_out":214,' +
        '"latency_ms":1430,"cost_usd":0.00091,"pass":true,"ts":"2026-07-20T12:00:00.000Z"}',
    );
  });

  it('append → read round-trips, and the written bytes are the canonical line + LF', () => {
    withTempDir((dir) => {
      const filePath = join(dir, 'cache.jsonl');
      const entry = cacheEntry({ task_id: 't042', config: 'mini' });
      appendCacheEntry(filePath, entry);

      const written = readFileSync(filePath, 'utf8');
      assert.equal(
        written,
        '{"task_id":"t042","config":"mini","response":"Paris","tokens_in":812,"tokens_out":214,' +
          '"latency_ms":1430,"cost_usd":0.00091,"pass":true,"ts":"2026-07-20T12:00:00.000Z"}\n',
      );
      assert.ok(!written.includes('\r'), 'no CR characters');

      const index = readCacheIndex(filePath);
      assert.deepEqual(index.entries(), [entry]);
      assert.deepEqual(index.get('t042', 'mini'), entry);
    });
  });

  it('appends successive entries as successive lines, preserving order on read', () => {
    withTempDir((dir) => {
      const filePath = join(dir, 'cache.jsonl');
      const first = cacheEntry({ task_id: 't001', config: 'nano' });
      const second = cacheEntry({ task_id: 't001', config: 'mini', pass: false });
      appendCacheEntry(filePath, first);
      appendCacheEntry(filePath, second);

      const lines = readFileSync(filePath, 'utf8').split('\n');
      assert.equal(lines.length, 3);
      assert.equal(lines[2], '');
      assert.deepEqual(readCacheIndex(filePath).entries(), [first, second]);
    });
  });

  it('creates missing parent directories', () => {
    withTempDir((dir) => {
      const filePath = join(dir, 'data', 'nested', 'cache.jsonl');
      appendCacheEntry(filePath, cacheEntry());
      assert.equal(readCacheIndex(filePath).entries().length, 1);
    });
  });
});

describe('readCacheIndex', () => {
  it('a missing file yields an empty index (the state before the first run)', () => {
    withTempDir((dir) => {
      const index = readCacheIndex(join(dir, 'does-not-exist.jsonl'));
      assert.deepEqual(index.entries(), []);
      assert.equal(index.get('t001', 'nano'), undefined);
    });
  });

  it('propagates validation errors from an existing malformed file', () => {
    withTempDir((dir) => {
      const filePath = join(dir, 'cache.jsonl');
      writeFileSync(filePath, `${cacheLine()}\n${cacheLine({ pass: 'yes' })}\n`, 'utf8');
      assert.throws(
        () => readCacheIndex(filePath),
        (error: unknown) => {
          assert.ok(error instanceof CacheValidationError);
          assert.equal(error.lineNumber, 2);
          return true;
        },
      );
    });
  });
});

describe('writeDecisionsFile', () => {
  const firstContent =
    '{"task_id":"t001","strategy":"cascade","config":"mini","reason":"ok","escalated":false,' +
    '"policy_version":"v1","cost_usd":0.00091,"pass":true}\n';

  it('writes the decisions string byte-identically', () => {
    withTempDir((dir) => {
      const filePath = join(dir, 'decisions.jsonl');
      writeDecisionsFile(filePath, firstContent);
      assert.equal(readFileSync(filePath, 'utf8'), firstContent);
    });
  });

  it('is a full rewrite: a second (shorter) write fully replaces the first', () => {
    withTempDir((dir) => {
      const filePath = join(dir, 'decisions.jsonl');
      writeDecisionsFile(filePath, firstContent + firstContent);
      const shorterContent = '{"task_id":"t002"}\n';
      writeDecisionsFile(filePath, shorterContent);
      assert.equal(readFileSync(filePath, 'utf8'), shorterContent);
    });
  });

  it('creates missing parent directories and supports empty content', () => {
    withTempDir((dir) => {
      const filePath = join(dir, 'reports', 'nested', 'decisions.jsonl');
      writeDecisionsFile(filePath, '');
      assert.equal(readFileSync(filePath, 'utf8'), '');
    });
  });
});
