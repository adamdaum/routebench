import { strict as assert } from 'node:assert';
import { describe, it } from 'node:test';

import {
  StrategyRegistryError,
  assertUniqueNames,
  createAllFixedStrategies,
  createAllStrategies,
  createCascadeStrategy,
  createClassifierStrategy,
  createFixedStrategy,
  isTrainTask,
} from '../src/core/strategies/index.js';
import type { Strategy } from '../src/core/types.js';

const expectedNamesInOrder = [
  'fixed:nano',
  'fixed:mini',
  'fixed:mini-hi',
  'fixed:full',
  'fixed:full-hi',
  'cascade',
  'classifier',
];

/** A minimal Strategy stub for exercising the duplicate-name guard directly. */
function stubStrategy(name: string): Strategy {
  return {
    name,
    route() {
      return { config: 'nano', reason: `stub strategy ${name}` };
    },
  };
}

describe('createAllStrategies', () => {
  it('returns exactly 7 strategies', () => {
    assert.equal(createAllStrategies().length, 7);
  });

  it('returns the documented names in the documented, stable order', () => {
    assert.deepEqual(
      createAllStrategies().map((strategy) => strategy.name),
      expectedNamesInOrder,
    );
  });

  it('all names are unique', () => {
    const names = createAllStrategies().map((strategy) => strategy.name);
    assert.equal(new Set(names).size, names.length);
  });

  it('the oracle is not among them: no name contains "oracle"', () => {
    for (const strategy of createAllStrategies()) {
      assert.ok(
        !strategy.name.toLowerCase().includes('oracle'),
        `strategy name "${strategy.name}" must not reference the oracle`,
      );
    }
  });

  it('every entry satisfies the Strategy shape', () => {
    for (const strategy of createAllStrategies()) {
      assert.equal(typeof strategy.name, 'string');
      assert.ok(strategy.name.length > 0, 'name must be non-empty');
      assert.equal(typeof strategy.route, 'function');
      assert.ok(
        strategy.route.length <= 3,
        `route of "${strategy.name}" must take at most (task, cache, policy)`,
      );
    }
  });

  it('returns a fresh array on every call', () => {
    const first = createAllStrategies();
    const second = createAllStrategies();
    assert.notEqual(first, second);
    first.pop();
    assert.equal(second.length, 7);
    assert.equal(createAllStrategies().length, 7);
  });
});

describe('assertUniqueNames', () => {
  it('accepts the empty strategy set', () => {
    assert.doesNotThrow(() => assertUniqueNames([]));
  });

  it('accepts a single strategy (boundary)', () => {
    assert.doesNotThrow(() => assertUniqueNames([stubStrategy('solo')]));
  });

  it('accepts a set of distinct names', () => {
    assert.doesNotThrow(() =>
      assertUniqueNames([stubStrategy('alpha'), stubStrategy('beta'), stubStrategy('gamma')]),
    );
  });

  it('throws StrategyRegistryError naming the duplicate', () => {
    const duplicated = [stubStrategy('alpha'), stubStrategy('beta'), stubStrategy('alpha')];
    assert.throws(
      () => assertUniqueNames(duplicated),
      (error: unknown) =>
        error instanceof StrategyRegistryError &&
        error.name === 'StrategyRegistryError' &&
        error.message.includes('"alpha"'),
    );
  });

  it('guards the registry itself: a colliding future strategy would throw', () => {
    // createAllStrategies runs the same guard; simulate the collision it defends against.
    const withCollision = [...createAllStrategies(), stubStrategy('cascade')];
    assert.throws(() => assertUniqueNames(withCollision), StrategyRegistryError);
  });
});

describe('registry re-exports', () => {
  it('exposes the individual factories and helpers', () => {
    assert.equal(typeof createFixedStrategy, 'function');
    assert.equal(typeof createAllFixedStrategies, 'function');
    assert.equal(typeof createCascadeStrategy, 'function');
    assert.equal(typeof createClassifierStrategy, 'function');
    assert.equal(typeof isTrainTask, 'function');
  });

  it('re-exported factories build the same strategies the registry registers', () => {
    assert.equal(createFixedStrategy('nano').name, 'fixed:nano');
    assert.equal(createCascadeStrategy().name, 'cascade');
    assert.equal(createClassifierStrategy().name, 'classifier');
  });
});
