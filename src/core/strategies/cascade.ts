/**
 * Cascade strategy — walks the policy ladder cheapest-first, escalating on
 * structural-check failure.
 *
 * The escalation gate is a STRUCTURAL check on the cached cheap response,
 * NEVER the ground-truth `pass` bit (Ambiguity 3: routing on the cached pass
 * bit would leak the answer key — a real router cannot see it). The check is
 * chosen by the task's grader type:
 * - json_schema        — the cached response parses as JSON: the raw response
 *                        is tried first, else the first fenced code block
 *                        (via extractCodeBlock, matching the grader's own
 *                        fence accommodation).
 * - unit_test          — the cached response contains a complete fenced code
 *                        block. Deliberately strict and simple: fence present
 *                        passes, anything else fails — no "looks like code"
 *                        heuristics.
 * - exact/contains_all — the response is non-empty after trimming AND, when
 *                        the policy sets structural_check.min_length, its
 *                        trimmed length is at least min_length.
 *
 * min_length scope (documented choice): it applies ONLY to exact/contains_all
 * tasks. The JSON-parse and fence-presence checks are already stronger
 * structural signals, so a length floor would add nothing but noise there.
 *
 * The walk: every rung except the last is probed against the cache; the first
 * rung whose cached response passes its structural check is chosen. A
 * (task, rung) pair MISSING from the cache counts as a structural failure
 * (documented: an uncached hop cannot be simulated offline, so the cascade
 * escalates past it). If every earlier rung fails, the LAST rung is chosen
 * unconditionally — no structural check gates that choice (there is nothing
 * left to escalate to), so its own quality is unknown at routing time.
 *
 * escalated semantics (Ambiguity 4): `escalated: true` exactly when the
 * chosen rung is not the first — i.e. at least one earlier rung was paid
 * for — matching metrics' hop reconstruction (the policy-ladder prefix ending
 * at the chosen config). First-rung choices, including the single-rung
 * ladder, omit the field. Every reason string states how many hops were paid.
 *
 * Pure: no I/O, no clock, no logging, no API. Reads only the task, the cache,
 * and the policy.
 */

import { extractCodeBlock } from '../graders.js';
import type {
  CacheIndex,
  ConfigId,
  Decision,
  Policy,
  Strategy,
  StructuralCheckSettings,
  Task,
} from '../types.js';

/** Thrown when the strategy is handed a policy its walk cannot use. */
export class CascadeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CascadeError';
  }
}

function parsesAsJson(text: string): boolean {
  try {
    JSON.parse(text);
    return true;
  } catch {
    return false;
  }
}

/**
 * extractCodeBlock returns the response UNCHANGED when it contains no
 * complete fence pair, and the fence's inner content — always strictly
 * shorter than the response, since the delimiters are excluded — when it
 * does. Comparing the two therefore detects a fence without duplicating the
 * fence pattern here.
 */
function containsFencedCodeBlock(response: string): boolean {
  return extractCodeBlock(response) !== response;
}

/**
 * The structural check gating escalation, chosen by grader type (see module
 * docs). Pure; never consults the ground-truth pass bit.
 */
export function passesStructuralCheck(
  task: Task,
  response: string,
  settings: StructuralCheckSettings,
): boolean {
  switch (task.grader) {
    case 'json_schema':
      return parsesAsJson(response) || parsesAsJson(extractCodeBlock(response));
    case 'unit_test':
      return containsFencedCodeBlock(response);
    case 'exact':
    case 'contains_all': {
      const trimmedLength = response.trim().length;
      if (trimmedLength === 0) return false;
      return settings.min_length === undefined || trimmedLength >= settings.min_length;
    }
    default: {
      // Exhaustiveness guard, mirroring graders.ts: the Task union covers
      // every GraderName, so this arm is unreachable unless the union grows.
      const unreachable: never = task;
      throw new CascadeError(`unknown grader on task: ${JSON.stringify(unreachable)}`);
    }
  }
}

/**
 * Probe one rung: undefined means the rung's cached response passed its
 * structural check; otherwise a short note explaining the rejection (missing
 * cache entry, or failed check) that feeds the decision's reason string.
 */
function probeFailure(
  task: Task,
  cache: CacheIndex,
  rung: ConfigId,
  settings: StructuralCheckSettings,
): string | undefined {
  const entry = cache.get(task.id, rung);
  if (entry === undefined) {
    return `${rung}: no cached response (treated as structural failure)`;
  }
  if (!passesStructuralCheck(task, entry.response, settings)) {
    return `${rung}: structural check failed`;
  }
  return undefined;
}

/** The cascade strategy, named "cascade". See the module docs for the walk. */
export function createCascadeStrategy(): Strategy {
  return {
    name: 'cascade',
    route(task: Task, cache: CacheIndex, policy: Policy): Decision {
      const { ladder, structural_check: structuralCheck } = policy.cascade;
      if (ladder.length === 0) {
        throw new CascadeError('cascade ladder is empty (policy validation must reject this)');
      }

      const lastRung = ladder[ladder.length - 1];
      if (ladder.length === 1) {
        return {
          config: lastRung,
          reason: `single-rung ladder: routed directly to ${lastRung} (1 hop paid)`,
        };
      }

      const failures: string[] = [];
      for (let index = 0; index < ladder.length - 1; index += 1) {
        const rung = ladder[index];
        const failure = probeFailure(task, cache, rung, structuralCheck);
        if (failure === undefined) {
          if (index === 0) {
            return {
              config: rung,
              reason: `structural check passed on first attempt (${rung}; 1 hop paid)`,
            };
          }
          return {
            config: rung,
            escalated: true,
            reason:
              `escalated: ${failures.join('; ')}; ` +
              `structural check passed on ${rung} (${index + 1} hops paid)`,
          };
        }
        failures.push(failure);
      }

      return {
        config: lastRung,
        escalated: true,
        reason:
          `exhausted ladder: ${failures.join('; ')}; ` +
          `choosing last rung ${lastRung} unconditionally, ` +
          `quality unknown at routing time (${ladder.length} hops paid)`,
      };
    },
  };
}
