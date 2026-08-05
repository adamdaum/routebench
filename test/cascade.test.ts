import { strict as assert } from 'node:assert';
import { describe, it } from 'node:test';

import {
  CascadeError,
  createCascadeStrategy,
  passesStructuralCheck,
} from '../src/core/strategies/cascade.js';
import type {
  CacheEntry,
  CacheIndex,
  ConfigId,
  Policy,
  StructuralCheckSettings,
  Task,
} from '../src/core/types.js';

// ---------------------------------------------------------------------------
// In-file fixtures: tasks, a tiny stub CacheIndex, and hand-built policies.
// ---------------------------------------------------------------------------

const exactTask: Task = {
  id: 't001',
  tier: 'easy',
  prompt: 'Reply with exactly: pong',
  grader: 'exact',
  expected: 'pong',
};

const containsAllTask: Task = {
  id: 't002',
  tier: 'medium',
  prompt: 'Summarize mentioning alpha and beta.',
  grader: 'contains_all',
  expected: ['alpha', 'beta'],
};

const jsonSchemaTask: Task = {
  id: 't003',
  tier: 'easy',
  prompt: 'Emit a JSON object with key ok.',
  grader: 'json_schema',
  expected: { ok: true },
};

const unitTestTask: Task = {
  id: 't004',
  tier: 'hard',
  prompt: 'Write a function that reverses a string.',
  grader: 'unit_test',
  expected: { testFile: 'reverse.test.ts' },
};

/**
 * A cached response per (task, config). The `pass` bit is set deliberately to
 * CONTRADICT structural soundness in several tests, proving the strategy never
 * reads the ground-truth label (Ambiguity 3).
 */
interface StubResponse {
  taskId: string;
  config: ConfigId;
  response: string;
  pass?: boolean;
}

function makeCacheEntry(stub: StubResponse): CacheEntry {
  return {
    task_id: stub.taskId,
    config: stub.config,
    response: stub.response,
    tokens_in: 100,
    tokens_out: 50,
    latency_ms: 500,
    cost_usd: 0.001,
    pass: stub.pass ?? false,
    ts: '2026-07-20T00:00:00Z',
  };
}

function makeCacheIndex(stubs: StubResponse[]): CacheIndex {
  const cacheEntries = stubs.map(makeCacheEntry);
  return {
    get: (taskId, config) =>
      cacheEntries.find((entry) => entry.task_id === taskId && entry.config === config),
    entries: () => cacheEntries,
  };
}

const emptyCache = makeCacheIndex([]);

function makePolicy(ladder: ConfigId[], structuralCheck: StructuralCheckSettings = {}): Policy {
  return {
    version: 'v-test',
    cascade: { ladder, structural_check: structuralCheck },
    classifier: { seed: 42, train_split: 0.5, thresholds: {} },
  };
}

const threeRungPolicy = makePolicy(['nano', 'mini', 'full']);
const strategy = createCascadeStrategy();

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('cascade strategy basics', () => {
  it('is named "cascade"', () => {
    assert.equal(strategy.name, 'cascade');
  });

  it('throws a CascadeError on an empty ladder', () => {
    assert.throws(() => strategy.route(exactTask, emptyCache, makePolicy([])), CascadeError);
  });
});

describe('escalation triggers (required)', () => {
  it('structural check FAILS on the cheap rung: escalates to the next rung', () => {
    const cache = makeCacheIndex([
      { taskId: 't001', config: 'nano', response: '   ' }, // empty after trim
      { taskId: 't001', config: 'mini', response: 'pong' },
    ]);
    const decision = strategy.route(exactTask, cache, threeRungPolicy);
    assert.equal(decision.config, 'mini');
    assert.equal(decision.escalated, true);
  });

  it('structural check PASSES on the cheap rung: stays, escalated absent', () => {
    const cache = makeCacheIndex([{ taskId: 't001', config: 'nano', response: 'pong' }]);
    const decision = strategy.route(exactTask, cache, threeRungPolicy);
    assert.equal(decision.config, 'nano');
    assert.equal(decision.escalated, undefined);
    assert.equal('escalated' in decision, false);
  });

  it('first-rung pass reason mentions the structural check passing on first attempt', () => {
    const cache = makeCacheIndex([{ taskId: 't001', config: 'nano', response: 'pong' }]);
    const decision = strategy.route(exactTask, cache, threeRungPolicy);
    assert.ok(decision.reason.includes('structural check passed on first attempt'));
  });

  it('escalated reason names the failed rung and makes the hop count clear', () => {
    const cache = makeCacheIndex([
      { taskId: 't001', config: 'nano', response: '' },
      { taskId: 't001', config: 'mini', response: 'pong' },
    ]);
    const decision = strategy.route(exactTask, cache, threeRungPolicy);
    assert.ok(decision.reason.includes('nano'));
    assert.ok(decision.reason.includes('structural check failed'));
    assert.ok(decision.reason.includes('2 hops paid'));
  });
});

describe('json_schema gate', () => {
  it('invalid JSON on the cheap rung escalates', () => {
    const cache = makeCacheIndex([
      { taskId: 't003', config: 'nano', response: 'certainly! the answer is {ok: yes' },
      { taskId: 't003', config: 'mini', response: '{"ok": true}' },
    ]);
    const decision = strategy.route(jsonSchemaTask, cache, threeRungPolicy);
    assert.equal(decision.config, 'mini');
    assert.equal(decision.escalated, true);
  });

  it('valid raw JSON on the cheap rung stays', () => {
    const cache = makeCacheIndex([
      // Wrong VALUE for the task (ok: false) but structurally valid JSON —
      // the gate is structural, not the answer key.
      { taskId: 't003', config: 'nano', response: '{"ok": false}' },
    ]);
    const decision = strategy.route(jsonSchemaTask, cache, threeRungPolicy);
    assert.equal(decision.config, 'nano');
    assert.equal(decision.escalated, undefined);
  });

  it('fenced JSON on the cheap rung stays (extractCodeBlock fallback)', () => {
    const cache = makeCacheIndex([
      {
        taskId: 't003',
        config: 'nano',
        response: 'Here you go:\n```json\n{"ok": true}\n```\nHope that helps!',
      },
    ]);
    const decision = strategy.route(jsonSchemaTask, cache, threeRungPolicy);
    assert.equal(decision.config, 'nano');
    assert.equal(decision.escalated, undefined);
  });
});

describe('unit_test gate', () => {
  it('no fenced code block escalates, even for a code-shaped response', () => {
    const cache = makeCacheIndex([
      // Looks like code but is unfenced — the gate is strictly fence-presence.
      { taskId: 't004', config: 'nano', response: 'const reverse = (s) => [...s].reverse().join("")' },
      { taskId: 't004', config: 'mini', response: '```ts\nexport const x = 1;\n```' },
    ]);
    const decision = strategy.route(unitTestTask, cache, threeRungPolicy);
    assert.equal(decision.config, 'mini');
    assert.equal(decision.escalated, true);
  });

  it('a fenced code block stays', () => {
    const cache = makeCacheIndex([
      {
        taskId: 't004',
        config: 'nano',
        response: '```ts\nexport function reverse(s: string) { return [...s].reverse().join(""); }\n```',
      },
    ]);
    const decision = strategy.route(unitTestTask, cache, threeRungPolicy);
    assert.equal(decision.config, 'nano');
    assert.equal(decision.escalated, undefined);
  });
});

describe('min_length gate (exact / contains_all only)', () => {
  const minLengthPolicy = makePolicy(['nano', 'mini', 'full'], { min_length: 20 });

  it('a short response escalates when min_length is set', () => {
    const cache = makeCacheIndex([
      { taskId: 't002', config: 'nano', response: 'too short' }, // 9 < 20
      { taskId: 't002', config: 'mini', response: 'a summary mentioning alpha and beta' },
    ]);
    const decision = strategy.route(containsAllTask, cache, minLengthPolicy);
    assert.equal(decision.config, 'mini');
    assert.equal(decision.escalated, true);
  });

  it('a response meeting min_length stays (boundary: length exactly min_length)', () => {
    const cache = makeCacheIndex([
      { taskId: 't002', config: 'nano', response: 'x'.repeat(20) },
    ]);
    const decision = strategy.route(containsAllTask, cache, minLengthPolicy);
    assert.equal(decision.config, 'nano');
    assert.equal(decision.escalated, undefined);
  });

  it('does NOT apply to json_schema tasks (short valid JSON stays)', () => {
    const cache = makeCacheIndex([
      { taskId: 't003', config: 'nano', response: '{"ok":true}' }, // 11 < 20
    ]);
    const decision = strategy.route(jsonSchemaTask, cache, minLengthPolicy);
    assert.equal(decision.config, 'nano');
    assert.equal(decision.escalated, undefined);
  });

  it('an empty-after-trim response escalates even without min_length', () => {
    const cache = makeCacheIndex([
      { taskId: 't001', config: 'nano', response: '\n  \t ' },
      { taskId: 't001', config: 'mini', response: 'pong' },
    ]);
    const decision = strategy.route(exactTask, cache, threeRungPolicy);
    assert.equal(decision.config, 'mini');
    assert.equal(decision.escalated, true);
  });
});

describe('missing cache entries', () => {
  it('a rung missing from the cache is treated as a structural failure', () => {
    const cache = makeCacheIndex([
      // nano entirely absent for t001.
      { taskId: 't001', config: 'mini', response: 'pong' },
    ]);
    const decision = strategy.route(exactTask, cache, threeRungPolicy);
    assert.equal(decision.config, 'mini');
    assert.equal(decision.escalated, true);
    assert.ok(decision.reason.includes('no cached response'));
  });

  it('the last rung is chosen unconditionally even when it is uncached', () => {
    const decision = strategy.route(exactTask, emptyCache, makePolicy(['nano', 'mini']));
    assert.equal(decision.config, 'mini');
    assert.equal(decision.escalated, true);
  });
});

describe('exhausted ladder', () => {
  it('all earlier rungs fail: chooses the LAST rung with escalated true and an exhausted reason', () => {
    const cache = makeCacheIndex([
      { taskId: 't001', config: 'nano', response: '' },
      { taskId: 't001', config: 'mini', response: '   ' },
      { taskId: 't001', config: 'full', response: 'whatever the top model said' },
    ]);
    const decision = strategy.route(exactTask, cache, threeRungPolicy);
    assert.equal(decision.config, 'full');
    assert.equal(decision.escalated, true);
    assert.ok(decision.reason.includes('exhausted'));
    assert.ok(decision.reason.includes('3 hops paid'));
  });

  it('the last rung is never structurally checked (a broken top response is still chosen)', () => {
    const cache = makeCacheIndex([
      { taskId: 't003', config: 'nano', response: 'not json' },
      { taskId: 't003', config: 'mini', response: 'also not json' },
      { taskId: 't003', config: 'full', response: 'STILL not json' },
    ]);
    const decision = strategy.route(jsonSchemaTask, cache, threeRungPolicy);
    assert.equal(decision.config, 'full');
    assert.equal(decision.escalated, true);
  });
});

describe('single-rung ladder', () => {
  it('chooses the only rung, never escalated, regardless of cache state', () => {
    const decision = strategy.route(exactTask, emptyCache, makePolicy(['full-hi']));
    assert.equal(decision.config, 'full-hi');
    assert.equal(decision.escalated, undefined);
    assert.equal('escalated' in decision, false);
    assert.ok(decision.reason.length > 0);
  });
});

describe('label-leak guard (Ambiguity 3): the ground-truth pass bit is never read', () => {
  it('stays on a structurally sound cheap response even when its pass bit is false', () => {
    const cache = makeCacheIndex([
      { taskId: 't001', config: 'nano', response: 'a wrong but non-empty answer', pass: false },
      { taskId: 't001', config: 'mini', response: 'pong', pass: true },
    ]);
    const decision = strategy.route(exactTask, cache, threeRungPolicy);
    assert.equal(decision.config, 'nano');
    assert.equal(decision.escalated, undefined);
  });

  it('escalates past a structurally broken cheap response even when its pass bit is true', () => {
    const cache = makeCacheIndex([
      { taskId: 't003', config: 'nano', response: 'not json at all', pass: true },
      { taskId: 't003', config: 'mini', response: '{"ok": true}', pass: false },
    ]);
    const decision = strategy.route(jsonSchemaTask, cache, threeRungPolicy);
    assert.equal(decision.config, 'mini');
    assert.equal(decision.escalated, true);
  });
});

describe('mid-ladder escalation walk', () => {
  it('skips past multiple failures to the first structurally sound rung', () => {
    const fourRungPolicy = makePolicy(['nano', 'mini', 'mini-hi', 'full']);
    const cache = makeCacheIndex([
      { taskId: 't001', config: 'nano', response: '' },
      // mini missing entirely.
      { taskId: 't001', config: 'mini-hi', response: 'pong' },
    ]);
    const decision = strategy.route(exactTask, cache, fourRungPolicy);
    assert.equal(decision.config, 'mini-hi');
    assert.equal(decision.escalated, true);
    assert.ok(decision.reason.includes('3 hops paid'));
  });

  it('is deterministic: repeated calls return deeply equal decisions', () => {
    const cache = makeCacheIndex([
      { taskId: 't001', config: 'nano', response: '' },
      { taskId: 't001', config: 'mini', response: 'pong' },
    ]);
    const first = strategy.route(exactTask, cache, threeRungPolicy);
    const second = strategy.route(exactTask, cache, threeRungPolicy);
    assert.deepEqual(second, first);
  });
});

describe('passesStructuralCheck (exported helper)', () => {
  it('empty input: an empty response fails every grader gate', () => {
    for (const task of [exactTask, containsAllTask, jsonSchemaTask, unitTestTask]) {
      assert.equal(passesStructuralCheck(task, '', {}), false);
    }
  });

  it('happy path per grader', () => {
    assert.equal(passesStructuralCheck(exactTask, 'pong', {}), true);
    assert.equal(passesStructuralCheck(containsAllTask, 'alpha then beta', {}), true);
    assert.equal(passesStructuralCheck(jsonSchemaTask, '{"ok": true}', {}), true);
    assert.equal(passesStructuralCheck(unitTestTask, '```\ncode\n```', {}), true);
  });
});
