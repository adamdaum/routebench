/**
 * Shared contract types for Routebench.
 *
 * Every binding schema from CLAUDE.md is encoded here. This module contains
 * types only — no runtime code, no I/O.
 */

/** The routing axis: model × reasoning effort. Canonical ids used in the cache, decision log, and policies. */
export type ConfigId = 'nano' | 'mini' | 'mini-hi' | 'full' | 'full-hi';

export type Tier = 'easy' | 'medium' | 'hard';

export type GraderName = 'exact' | 'json_schema' | 'contains_all' | 'unit_test';

/** A JSON value, as producible by JSON.parse. Used to type json_schema expectations. */
export type JsonValue =
  | string
  | number
  | boolean
  | null
  | JsonValue[]
  | { [key: string]: JsonValue };

export type JsonObject = { [key: string]: JsonValue };

interface TaskBase {
  id: string;
  tier: Tier;
  prompt: string;
}

/** `expected` is compared with trimmed, case-sensitive equality. */
export interface ExactTask extends TaskBase {
  grader: 'exact';
  expected: string;
}

/**
 * The response must parse as JSON and contain every key/value in `expected`
 * (extra keys allowed). Per Ambiguity 11 this is a recursive subset match,
 * NOT real JSON Schema validation; arrays compare by deep equality.
 */
export interface JsonSchemaTask extends TaskBase {
  grader: 'json_schema';
  expected: JsonObject;
}

/** Every string in `expected` must appear in the response (case-insensitive). */
export interface ContainsAllTask extends TaskBase {
  grader: 'contains_all';
  expected: string[];
}

/**
 * The response is code; `expected.testFile` names a test file that imports the
 * extracted code and passes. Executed via an injected UnitTestRunner so the
 * grader itself stays pure.
 */
export interface UnitTestTask extends TaskBase {
  grader: 'unit_test';
  expected: { testFile: string };
}

/** A labeled task (one line of tasks.jsonl), discriminated on `grader`. */
export type Task = ExactTask | JsonSchemaTask | ContainsAllTask | UnitTestTask;

/**
 * Injected runner for the unit_test grader (the impure half lives in
 * src/adapters/unit-test-runner.ts). Core code only ever sees this function type.
 */
export type UnitTestRunner = (code: string, testFile: string) => boolean;

/** One line of cache.jsonl (task × config) — the ground truth everything reads. */
export interface CacheEntry {
  task_id: string;
  config: ConfigId;
  response: string;
  tokens_in: number;
  tokens_out: number;
  latency_ms: number;
  /** Computed from prices.json at write time; frozen thereafter. */
  cost_usd: number;
  pass: boolean;
  /** ISO-8601 timestamp, injected at the boundary (core never reads the clock). */
  ts: string;
}

/**
 * Pure, read-only lookup over the cache, keyed by (task_id, config).
 * Strategies use it to simulate outcomes; metrics use it to compute the oracle.
 * Implementations (e.g. a Map wrapper built by src/adapters/cache.ts) must be
 * deterministic: entries() iterates in cache-file order.
 */
export interface CacheIndex {
  /** The cached entry for (taskId, config), or undefined if the pair is not cached. */
  get(taskId: string, config: ConfigId): CacheEntry | undefined;
  /** All cached entries, in file order. */
  entries(): readonly CacheEntry[];
}

/** A strategy's routing choice for one task. */
export type Decision = { config: ConfigId; reason: string; escalated?: boolean };

/**
 * One line of decisions.jsonl (task × strategy).
 * Known trap: for escalated decisions, cost_usd is the SUM of both hops
 * (as is latency in the metrics), never just the final hop.
 */
export interface DecisionRow {
  task_id: string;
  strategy: string;
  config: ConfigId;
  reason: string;
  escalated: boolean;
  policy_version: string;
  cost_usd: number;
  pass: boolean;
}

/** Every strategy is a plug-in implementing exactly this interface; no exceptions. */
export type Strategy = {
  name: string;
  route(task: Task, cache: CacheIndex, policy: Policy): Decision;
};

/**
 * Settings gating cascade escalation. The gate is a structural check on the
 * cached cheap response (per Ambiguity 3) — never the ground-truth pass bit.
 * Known knobs are named; extra scalar params are allowed so policy files can
 * tune checks without a type change (values are YAML-subset scalars).
 */
export interface StructuralCheckSettings {
  /** Minimum trimmed response length to count as structurally sound. */
  min_length?: number;
  [param: string]: string | number | boolean | undefined;
}

export interface CascadeSettings {
  /** Configs tried cheapest-first; escalation walks this ladder in order. */
  ladder: ConfigId[];
  structural_check: StructuralCheckSettings;
}

/**
 * Classifier-router settings. The classifier sees prompt-text features only
 * (never task.tier, per Ambiguity 9) and splits train/eval with seeded
 * randomness — the eval half is held out honestly.
 */
export interface ClassifierSettings {
  /** PRNG seed for the train/eval split (all randomness is seeded). */
  seed: number;
  /** Fraction of tasks assigned to the training half (e.g. 0.5). */
  train_split: number;
  /** Named numeric thresholds/params for the prompt-feature classifier. */
  thresholds: Record<string, number>;
}

/** A versioned routing policy (policies/<name>.yaml), parsed by src/core/policy.ts. */
export interface Policy {
  /** Mandatory; copied into every decision row as policy_version. */
  version: string;
  cascade: CascadeSettings;
  classifier: ClassifierSettings;
}
