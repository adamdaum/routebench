/**
 * Strategy registry — the single place consumers get the full strategy set.
 *
 * REGISTRY ORDER (stable and documented; tests pin it exactly):
 *   1–5. the five fixed baselines, in config-table order
 *        (`fixed:nano`, `fixed:mini`, `fixed:mini-hi`, `fixed:full`,
 *        `fixed:full-hi`) — the frontier anchors,
 *   6.   `cascade`,
 *   7.   `classifier`.
 *
 * Names are unique, enforced defensively at construction (a future strategy
 * could collide) via assertUniqueNames, which throws StrategyRegistryError.
 *
 * The ORACLE is deliberately NOT registered here: it is a metrics computation
 * (src/core/metrics.ts), never a strategy — it reads the answer key, which no
 * routable strategy may do.
 *
 * The individual factories and their helpers are re-exported below so
 * consumers import everything strategy-related from this module.
 *
 * Pure: no I/O, no clock, no logging.
 */

import type { Strategy } from '../types.js';
import { createCascadeStrategy } from './cascade.js';
import { createClassifierStrategy } from './classifier.js';
import { createAllFixedStrategies } from './fixed.js';

/** Thrown when the registry (or a caller) constructs a strategy set with duplicate names. */
export class StrategyRegistryError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'StrategyRegistryError';
  }
}

/**
 * Enforce name uniqueness over a strategy set. Throws StrategyRegistryError
 * naming the first duplicate encountered; returns normally otherwise.
 * Exported for direct testability of the guard.
 */
export function assertUniqueNames(strategies: readonly Strategy[]): void {
  const seenNames = new Set<string>();
  for (const strategy of strategies) {
    if (seenNames.has(strategy.name)) {
      throw new StrategyRegistryError(`duplicate strategy name: "${strategy.name}"`);
    }
    seenNames.add(strategy.name);
  }
}

/**
 * The canonical registry entry point: all 7 strategies (5 fixed baselines in
 * config-table order, then cascade, then classifier — see the module docs),
 * as a fresh array on every call. Name uniqueness is enforced.
 */
export function createAllStrategies(): Strategy[] {
  const strategies: Strategy[] = [
    ...createAllFixedStrategies(),
    createCascadeStrategy(),
    createClassifierStrategy(),
  ];
  assertUniqueNames(strategies);
  return strategies;
}

// Re-exports: consumers import strategy factories and helpers from the registry.
export { createAllFixedStrategies, createFixedStrategy } from './fixed.js';
export { CascadeError, createCascadeStrategy, passesStructuralCheck } from './cascade.js';
export {
  ClassifierError,
  DIFFICULTY_KEYWORDS,
  computeDifficultyScore,
  createClassifierStrategy,
  extractPromptFeatures,
  fnv1a32,
  isTrainTask,
  mulberry32,
} from './classifier.js';
export type { PromptFeatures } from './classifier.js';
