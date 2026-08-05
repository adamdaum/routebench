/**
 * Classifier router — routes each task by a difficulty score computed from
 * PROMPT-TEXT FEATURES ONLY, never `task.tier` (Ambiguity 9: tier is the
 * answer key for difficulty; a tier-lookup router would be trivially
 * near-oracle). Single-shot: it never escalates and never reads the cache.
 *
 * FEATURES (all pure functions of `task.prompt`; each is deterministic and
 * scored as documented — see extractPromptFeatures / computeDifficultyScore):
 * - length band     — prompt character count: < 200 chars → 0 points,
 *                     200–399 → 1, ≥ 400 → 2. Longer prompts tend to carry
 *                     more constraints and context.
 * - code fence      — a ``` marker anywhere → +2 (code-shaped work).
 * - JSON marker     — a `{` anywhere, or the word "json" (case-insensitive,
 *                     word-bounded) → +1 (structured output demanded).
 * - keywords        — each DISTINCT entry of DIFFICULTY_KEYWORDS found as a
 *                     case-insensitive substring → +1 (so "steps" matches
 *                     "step"). Complexity vocabulary: multi-step reasoning,
 *                     constraints, edge cases, code.
 * - digit density   — digit chars ÷ total chars ≥ 0.05 → +1 (number-heavy
 *                     prompts imply arithmetic/precision work).
 * - sentence count  — runs of `.`/`!`/`?` followed by whitespace or
 *                     end-of-text (so "64.50" is not a boundary); ≥ 4
 *                     sentences → +1 (question-complexity proxy).
 *
 * ROUTING RULE (threshold-based, policy-driven): the score is compared with
 * two named thresholds from `policy.classifier.thresholds`:
 * - `easy_max`  — score <= easy_max            → easy band
 * - `hard_min`  — score >= hard_min            → hard band
 * -             — easy_max < score < hard_min  → medium band
 * Both thresholds are REQUIRED and must satisfy easy_max < hard_min
 * (ClassifierError otherwise; policy v1 carries them — PLAN task 23).
 *
 * LADDER MAPPING (documented design choice): bands map onto the policy
 * cascade ladder rather than hard-coded ConfigIds, so the config choice stays
 * policy-driven: easy → FIRST rung, medium → MIDDLE rung
 * (`ladder[floor(ladder.length / 2)]`), hard → LAST rung. On short ladders
 * bands collapse naturally (length 1: every band → the single rung; length 2:
 * middle === last). An empty ladder throws (policy validation rejects it, but
 * hand-built policies in tests may not have passed validation).
 *
 * TRAIN/EVAL SPLIT (seeded, per-task, honest holdout):
 * - Exact procedure: a task is a TRAIN task iff the FIRST draw of
 *   `mulberry32((policy.classifier.seed XOR fnv1a32(taskId)) >>> 0)` is
 *   strictly below `policy.classifier.train_split`. mulberry32 is the tiny
 *   in-repo PRNG (PLAN Assumptions); fnv1a32 is FNV-1a over the id's UTF-16
 *   code units.
 * - DESIGN DECISION: the Strategy interface routes one task at a time with no
 *   batch context, so the split must be computable per-task. Deriving it as a
 *   pure function of (seed, task id) makes the assignment identical across
 *   calls, processes, and evaluation orderings — equivalent to walking the
 *   sorted id list, because no ordering is consulted at all. Same seed ⇒ same
 *   assignment; expected train fraction ≈ train_split (it is a hash, so the
 *   realized fraction wobbles around it).
 * - HONEST HOLDOUT (known trap; Ambiguity 5): a task id maps to exactly one
 *   side by construction, but the real trap is tuning on eval tasks. This
 *   strategy does NO runtime learning or calibration — the thresholds are
 *   static, human-set policy data — so nothing here can be fitted to either
 *   half. The split exists to LABEL each decision as in-sample (train half)
 *   vs held-out (eval half) for honest reporting: `isTrainTask` is exported
 *   so eval/metrics can footnote the classifier's held-out-only pass rate.
 *   Any future in-strategy calibration (e.g. feature quantiles) MUST use
 *   train-side tasks only.
 *
 * Every reason string states the score, the band, and train/eval membership.
 *
 * Pure: no I/O, no clock, no Math.random, no logging. The only randomness is
 * the policy-seeded PRNG above.
 */

import type { CacheIndex, ConfigId, Decision, Policy, Strategy, Task } from '../types.js';

/** Thrown when the policy lacks usable classifier thresholds or a ladder. */
export class ClassifierError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ClassifierError';
  }
}

/**
 * mulberry32 — the tiny in-repo seeded PRNG (PLAN Assumptions). Returns a
 * function producing floats in [0, 1); the sequence is fully determined by
 * the 32-bit seed.
 */
export function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let mixed = state;
    mixed = Math.imul(mixed ^ (mixed >>> 15), mixed | 1);
    mixed ^= mixed + Math.imul(mixed ^ (mixed >>> 7), mixed | 61);
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4294967296;
  };
}

/** FNV-1a 32-bit hash over the text's UTF-16 code units. Deterministic. */
export function fnv1a32(text: string): number {
  let hash = 0x811c9dc5;
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash >>> 0;
}

/**
 * True when the task belongs to the TRAIN half of the seeded split (see the
 * module docs for the exact procedure and the honest-holdout rationale).
 * Exported so eval/metrics can footnote held-out results (Ambiguity 5).
 */
export function isTrainTask(taskId: string, policy: Policy): boolean {
  const { seed, train_split: trainSplit } = policy.classifier;
  const draw = mulberry32((seed ^ fnv1a32(taskId)) >>> 0)();
  return draw < trainSplit;
}

/**
 * Complexity vocabulary, matched as case-insensitive substrings (each
 * DISTINCT entry found scores +1; "steps" therefore matches "step").
 */
export const DIFFICULTY_KEYWORDS: readonly string[] = [
  'step',
  'constraint',
  'edge case',
  'function',
  'algorithm',
  'if and only if',
];

/** Feature-scoring parameters, fixed and documented (not policy knobs). */
const LENGTH_BAND_MEDIUM_AT = 200;
const LENGTH_BAND_LONG_AT = 400;
const CODE_FENCE_POINTS = 2;
const HIGH_DIGIT_DENSITY_AT = 0.05;
const MANY_SENTENCES_AT = 4;

/** The deterministic prompt-text features (see the module docs for scoring). */
export interface PromptFeatures {
  /** Prompt length in characters. */
  promptLength: number;
  /** 0 for < 200 chars, 1 for 200–399, 2 for ≥ 400. */
  lengthBand: 0 | 1 | 2;
  /** A ``` marker appears anywhere in the prompt. */
  hasCodeFence: boolean;
  /** A `{` appears, or the word "json" (case-insensitive, word-bounded). */
  hasJsonMarker: boolean;
  /** The DISTINCT DIFFICULTY_KEYWORDS found (case-insensitive substrings), in list order. */
  matchedKeywords: string[];
  /** Digit characters ÷ total characters (0 for the empty prompt). */
  digitDensity: number;
  /** digitDensity ≥ 0.05. */
  highDigitDensity: boolean;
  /** Runs of ./!/? followed by whitespace or end-of-text. */
  sentenceCount: number;
  /** sentenceCount ≥ 4. */
  manySentences: boolean;
}

function lengthBandOf(promptLength: number): 0 | 1 | 2 {
  if (promptLength >= LENGTH_BAND_LONG_AT) return 2;
  if (promptLength >= LENGTH_BAND_MEDIUM_AT) return 1;
  return 0;
}

/** Extract the documented prompt-text features. Pure and deterministic. */
export function extractPromptFeatures(prompt: string): PromptFeatures {
  const lowercasePrompt = prompt.toLowerCase();
  const promptLength = prompt.length;
  const digitCount = (prompt.match(/[0-9]/g) ?? []).length;
  const digitDensity = promptLength === 0 ? 0 : digitCount / promptLength;
  const sentenceCount = (prompt.match(/[.!?]+(?=\s|$)/g) ?? []).length;
  return {
    promptLength,
    lengthBand: lengthBandOf(promptLength),
    hasCodeFence: prompt.includes('```'),
    hasJsonMarker: prompt.includes('{') || /\bjson\b/.test(lowercasePrompt),
    matchedKeywords: DIFFICULTY_KEYWORDS.filter((keyword) => lowercasePrompt.includes(keyword)),
    digitDensity,
    highDigitDensity: digitDensity >= HIGH_DIGIT_DENSITY_AT,
    sentenceCount,
    manySentences: sentenceCount >= MANY_SENTENCES_AT,
  };
}

/**
 * The difficulty score: lengthBand + 2·codeFence + 1·jsonMarker +
 * 1·(each matched keyword) + 1·highDigitDensity + 1·manySentences.
 * Integer in [0, 13] with the current 6-entry keyword list.
 */
export function computeDifficultyScore(features: PromptFeatures): number {
  return (
    features.lengthBand +
    (features.hasCodeFence ? CODE_FENCE_POINTS : 0) +
    (features.hasJsonMarker ? 1 : 0) +
    features.matchedKeywords.length +
    (features.highDigitDensity ? 1 : 0) +
    (features.manySentences ? 1 : 0)
  );
}

type Band = 'easy' | 'medium' | 'hard';

interface BandThresholds {
  easyMax: number;
  hardMin: number;
}

/** Read and validate easy_max / hard_min from the policy thresholds map. */
function readBandThresholds(policy: Policy): BandThresholds {
  const { thresholds } = policy.classifier;
  // Record<string, number> index access claims `number`, but absent keys are
  // really undefined at runtime — the widening annotations keep the checks honest.
  const easyMax: number | undefined = thresholds['easy_max'];
  const hardMin: number | undefined = thresholds['hard_min'];
  if (easyMax === undefined || hardMin === undefined) {
    throw new ClassifierError(
      'classifier thresholds must define "easy_max" and "hard_min" (policy.classifier.thresholds)',
    );
  }
  if (easyMax >= hardMin) {
    throw new ClassifierError(
      `classifier thresholds must satisfy easy_max < hard_min (got easy_max ${easyMax}, hard_min ${hardMin})`,
    );
  }
  return { easyMax, hardMin };
}

function bandOf(score: number, { easyMax, hardMin }: BandThresholds): Band {
  if (score <= easyMax) return 'easy';
  if (score >= hardMin) return 'hard';
  return 'medium';
}

interface RungChoice {
  config: ConfigId;
  rungDescription: string;
}

/** Band → ladder rung: easy → first, medium → middle (⌊n/2⌋), hard → last. */
function chooseRung(band: Band, ladder: readonly ConfigId[]): RungChoice {
  if (ladder.length === 0) {
    throw new ClassifierError('cascade ladder is empty (policy validation must reject this)');
  }
  switch (band) {
    case 'easy':
      return { config: ladder[0], rungDescription: 'first ladder rung' };
    case 'medium':
      return {
        config: ladder[Math.floor(ladder.length / 2)],
        rungDescription: 'middle ladder rung',
      };
    case 'hard':
      return { config: ladder[ladder.length - 1], rungDescription: 'last ladder rung' };
  }
}

function describeBand(score: number, band: Band, { easyMax, hardMin }: BandThresholds): string {
  switch (band) {
    case 'easy':
      return `easy band (${score} <= easy_max ${easyMax})`;
    case 'medium':
      return `medium band (easy_max ${easyMax} < ${score} < hard_min ${hardMin})`;
    case 'hard':
      return `hard band (${score} >= hard_min ${hardMin})`;
  }
}

/**
 * The classifier strategy, named "classifier". Single-shot: never escalates
 * (the `escalated` field is omitted) and ignores the cache entirely.
 */
export function createClassifierStrategy(): Strategy {
  return {
    name: 'classifier',
    route(task: Task, _cache: CacheIndex, policy: Policy): Decision {
      const thresholds = readBandThresholds(policy);
      const score = computeDifficultyScore(extractPromptFeatures(task.prompt));
      const band = bandOf(score, thresholds);
      const rung = chooseRung(band, policy.cascade.ladder);
      const membership = isTrainTask(task.id, policy)
        ? 'train half (in-sample)'
        : 'eval half (held-out)';
      return {
        config: rung.config,
        reason:
          `classifier: score ${score} in ${describeBand(score, band, thresholds)}; ` +
          `routed to ${rung.config} (${rung.rungDescription}); ${membership}`,
      };
    },
  };
}
