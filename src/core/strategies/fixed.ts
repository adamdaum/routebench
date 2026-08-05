/**
 * Fixed baseline strategies — the frontier anchors.
 *
 * One strategy per model config (`fixed:nano` … `fixed:full-hi`), each of
 * which unconditionally routes every task to its config. They exist so the
 * cost/quality frontier has a measured point for every single-config policy,
 * anchoring the comparison for the adaptive strategies.
 *
 * Pure: no I/O, no clock, no logging. A fixed strategy's decision is a
 * constant — it ignores the task, the cache, and the policy entirely, and it
 * never escalates (the `escalated` field is omitted).
 */

import { CONFIG_TABLE_ORDER } from '../metrics.js';
import type { ConfigId, Strategy } from '../types.js';

/** The fixed baseline strategy that always routes to `config`, named `fixed:<config>`. */
export function createFixedStrategy(config: ConfigId): Strategy {
  return {
    name: `fixed:${config}`,
    route() {
      return {
        config,
        reason: `fixed baseline: always routes to ${config}`,
      };
    },
  };
}

/** All 5 fixed baselines, in config-table order nano → mini → mini-hi → full → full-hi. */
export function createAllFixedStrategies(): Strategy[] {
  return CONFIG_TABLE_ORDER.map((config) => createFixedStrategy(config));
}
