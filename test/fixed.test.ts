import { strict as assert } from 'node:assert';
import { describe, it } from 'node:test';

import { CONFIG_TABLE_ORDER } from '../src/core/metrics.js';
import { createAllFixedStrategies, createFixedStrategy } from '../src/core/strategies/fixed.js';
import type { CacheEntry, CacheIndex, ConfigId, Policy, Task } from '../src/core/types.js';

const expectedNamesInOrder = ['fixed:nano', 'fixed:mini', 'fixed:mini-hi', 'fixed:full', 'fixed:full-hi'];

const easyTask: Task = {
  id: 't001',
  tier: 'easy',
  prompt: 'Reply with exactly: pong',
  grader: 'exact',
  expected: 'pong',
};

const hardTask: Task = {
  id: 't042',
  tier: 'hard',
  prompt: 'Write a function that merges overlapping intervals.',
  grader: 'unit_test',
  expected: { testFile: 'merge-intervals.test.ts' },
};

/** Empty stub: no cached entries at all. */
const emptyCache: CacheIndex = {
  get: () => undefined,
  entries: () => [],
};

/** Populated stub: every (task, config) lookup hits a failing, expensive entry. */
function populatedCacheEntry(taskId: string, config: ConfigId): CacheEntry {
  return {
    task_id: taskId,
    config,
    response: 'stub response',
    tokens_in: 1000,
    tokens_out: 500,
    latency_ms: 2500,
    cost_usd: 0.5,
    pass: false,
    ts: '2026-07-20T00:00:00Z',
  };
}

const populatedCache: CacheIndex = {
  get: (taskId, config) => populatedCacheEntry(taskId, config),
  entries: () => [populatedCacheEntry('t001', 'nano')],
};

const policyV1: Policy = {
  version: 'v1',
  cascade: {
    ladder: ['nano', 'mini', 'full'],
    structural_check: { min_length: 20 },
  },
  classifier: { seed: 42, train_split: 0.5, thresholds: { prompt_length_hard: 400 } },
};

const policyV2: Policy = {
  version: 'v2',
  cascade: {
    ladder: ['full-hi'],
    structural_check: { min_length: 1 },
  },
  classifier: { seed: 7, train_split: 0.8, thresholds: {} },
};

describe('createFixedStrategy', () => {
  it('names the strategy fixed:<config> and routes to that config', () => {
    for (const config of CONFIG_TABLE_ORDER) {
      const strategy = createFixedStrategy(config);
      assert.equal(strategy.name, `fixed:${config}`);
      assert.equal(strategy.route(easyTask, emptyCache, policyV1).config, config);
    }
  });

  it('returns a non-empty reason that names the config', () => {
    const decision = createFixedStrategy('mini-hi').route(easyTask, emptyCache, policyV1);
    assert.ok(decision.reason.length > 0);
    assert.ok(decision.reason.includes('mini-hi'));
  });

  it('never sets escalated — the field is absent from the decision', () => {
    const decision = createFixedStrategy('full').route(hardTask, populatedCache, policyV2);
    assert.equal(decision.escalated, undefined);
    assert.equal('escalated' in decision, false);
  });

  it('ignores task, cache, and policy: identical decisions across all inputs', () => {
    const strategy = createFixedStrategy('nano');
    const baseline = strategy.route(easyTask, emptyCache, policyV1);
    assert.deepEqual(strategy.route(hardTask, emptyCache, policyV1), baseline);
    assert.deepEqual(strategy.route(easyTask, populatedCache, policyV1), baseline);
    assert.deepEqual(strategy.route(hardTask, populatedCache, policyV2), baseline);
  });

  it('is deterministic: repeated calls return equal decisions', () => {
    const strategy = createFixedStrategy('full-hi');
    const first = strategy.route(easyTask, emptyCache, policyV1);
    const second = strategy.route(easyTask, emptyCache, policyV1);
    assert.deepEqual(second, first);
  });
});

describe('createAllFixedStrategies', () => {
  it('produces exactly the 5 expected names in config-table order', () => {
    const strategies = createAllFixedStrategies();
    assert.equal(strategies.length, 5);
    assert.deepEqual(
      strategies.map((strategy) => strategy.name),
      expectedNamesInOrder,
    );
  });

  it('each strategy routes to its own config in table order', () => {
    const strategies = createAllFixedStrategies();
    assert.deepEqual(
      strategies.map((strategy) => strategy.route(hardTask, emptyCache, policyV1).config),
      [...CONFIG_TABLE_ORDER],
    );
  });

  it('returns a fresh array on every call', () => {
    const first = createAllFixedStrategies();
    const second = createAllFixedStrategies();
    assert.notEqual(first, second);
    first.pop();
    assert.equal(second.length, 5);
  });
});
