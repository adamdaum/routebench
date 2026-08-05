import { strict as assert } from 'node:assert';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  ClassifierError,
  computeDifficultyScore,
  createClassifierStrategy,
  DIFFICULTY_KEYWORDS,
  extractPromptFeatures,
  fnv1a32,
  isTrainTask,
  mulberry32,
} from '../src/core/strategies/classifier.js';
import { parseTasks } from '../src/core/tasks.js';
import type { CacheIndex, ConfigId, Policy, Task, Tier } from '../src/core/types.js';

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

/** The strategy never reads the cache; an empty stub proves nothing is needed. */
const emptyCache: CacheIndex = {
  get: () => undefined,
  entries: () => [],
};

function makePolicy(overrides: {
  ladder?: ConfigId[];
  seed?: number;
  trainSplit?: number;
  thresholds?: Record<string, number>;
}): Policy {
  return {
    version: 'v-test',
    cascade: {
      ladder: overrides.ladder ?? ['nano', 'mini', 'full'],
      structural_check: {},
    },
    classifier: {
      seed: overrides.seed ?? 42,
      train_split: overrides.trainSplit ?? 0.5,
      thresholds: overrides.thresholds ?? { easy_max: 2, hard_min: 6 },
    },
  };
}

const defaultPolicy = makePolicy({});

function makeTask(id: string, prompt: string, tier: Tier = 'easy'): Task {
  return { id, tier, prompt, grader: 'exact', expected: 'unused' };
}

// Prompts crafted to land in each band under easy_max 2 / hard_min 6.
// Scores are asserted exactly in the routing tests below.
const easyPrompt = 'Reply with the word pong.'; // score 0
const easyBoundaryPrompt = 'Write a function that parses JSON.'; // function + json = 2 (== easy_max)
const mediumPrompt = 'Write a function that parses JSON, step by step.'; // function + json + step = 3
const hardPrompt =
  'Implement the algorithm step by step under this constraint, covering every edge case:\n```\nf(x)\n```'; // fence 2 + algorithm + step + constraint + edge case = 6 (== hard_min)

const strategy = createClassifierStrategy();

/** The REAL 60-task set: tests are the I/O boundary, so reading disk is allowed here. */
const tasksFilePath = fileURLToPath(new URL('../data/tasks.jsonl', import.meta.url));
const realTasks: Task[] = parseTasks(readFileSync(tasksFilePath, 'utf8'));
const realTaskIds = realTasks.map((task) => task.id);

// ---------------------------------------------------------------------------
// mulberry32 + fnv1a32 (the seeded randomness primitives)
// ---------------------------------------------------------------------------

describe('mulberry32', () => {
  it('same seed produces the identical sequence', () => {
    const first = mulberry32(42);
    const second = mulberry32(42);
    for (let draw = 0; draw < 5; draw += 1) {
      assert.equal(second(), first());
    }
  });

  it('draws lie in [0, 1)', () => {
    const generator = mulberry32(7);
    for (let draw = 0; draw < 100; draw += 1) {
      const value = generator();
      assert.ok(value >= 0 && value < 1, `draw ${value} outside [0, 1)`);
    }
  });

  it('different seeds produce different first draws', () => {
    assert.notEqual(mulberry32(1)(), mulberry32(2)());
  });
});

describe('fnv1a32', () => {
  it('is deterministic and 32-bit unsigned', () => {
    assert.equal(fnv1a32('t001'), fnv1a32('t001'));
    assert.ok(fnv1a32('t001') >= 0 && fnv1a32('t001') <= 0xffffffff);
  });

  it('empty input hashes to the FNV-1a offset basis', () => {
    assert.equal(fnv1a32(''), 0x811c9dc5);
  });

  it('distinguishes adjacent task ids', () => {
    assert.notEqual(fnv1a32('t001'), fnv1a32('t002'));
  });
});

// ---------------------------------------------------------------------------
// Train/eval split (required: determinism, overlap, fraction, seed sensitivity)
// ---------------------------------------------------------------------------

describe('train/eval split over the REAL 60-task ids', () => {
  it('the task set really has 60 tasks (precondition for the fraction bounds)', () => {
    assert.equal(realTaskIds.length, 60);
  });

  it('same seed: identical assignment across repeated calls', () => {
    const first = realTaskIds.map((id) => isTrainTask(id, defaultPolicy));
    const second = realTaskIds.map((id) => isTrainTask(id, defaultPolicy));
    assert.deepEqual(second, first);
  });

  it('same seed: assignment is independent of evaluation order', () => {
    const byId = new Map(realTaskIds.map((id) => [id, isTrainTask(id, defaultPolicy)]));
    const reversed = [...realTaskIds].reverse();
    for (const id of reversed) {
      assert.equal(isTrainTask(id, defaultPolicy), byId.get(id));
    }
  });

  it('zero train/eval overlap: every id lands on exactly one side', () => {
    const trainIds = new Set(realTaskIds.filter((id) => isTrainTask(id, defaultPolicy)));
    const evalIds = new Set(realTaskIds.filter((id) => !isTrainTask(id, defaultPolicy)));
    assert.equal(trainIds.size + evalIds.size, 60);
    for (const id of trainIds) {
      assert.ok(!evalIds.has(id), `task ${id} appears in BOTH halves`);
    }
  });

  it('split fraction is sane at train_split 0.5: 40-60% train (24-36 of 60)', () => {
    const trainCount = realTaskIds.filter((id) => isTrainTask(id, defaultPolicy)).length;
    assert.ok(
      trainCount >= 24 && trainCount <= 36,
      `train count ${trainCount} outside the 40-60% band`,
    );
  });

  it('different seed: at least one task flips sides', () => {
    const otherSeedPolicy = makePolicy({ seed: 7 });
    const flipped = realTaskIds.filter(
      (id) => isTrainTask(id, defaultPolicy) !== isTrainTask(id, otherSeedPolicy),
    );
    assert.ok(flipped.length > 0, 'seeds 42 and 7 produced identical assignments');
  });

  it('is monotone in train_split: every train task at 0.5 stays train at 0.9', () => {
    const widerPolicy = makePolicy({ trainSplit: 0.9 });
    for (const id of realTaskIds) {
      if (isTrainTask(id, defaultPolicy)) {
        assert.ok(isTrainTask(id, widerPolicy), `task ${id} left the train half as the split grew`);
      }
    }
  });
});

// ---------------------------------------------------------------------------
// Feature extraction (documented behaviors)
// ---------------------------------------------------------------------------

describe('extractPromptFeatures', () => {
  it('empty prompt: all-zero features and score 0', () => {
    const features = extractPromptFeatures('');
    assert.equal(features.promptLength, 0);
    assert.equal(features.lengthBand, 0);
    assert.equal(features.hasCodeFence, false);
    assert.equal(features.hasJsonMarker, false);
    assert.deepEqual(features.matchedKeywords, []);
    assert.equal(features.digitDensity, 0);
    assert.equal(features.highDigitDensity, false);
    assert.equal(features.sentenceCount, 0);
    assert.equal(features.manySentences, false);
    assert.equal(computeDifficultyScore(features), 0);
  });

  it('is deterministic: repeated extraction is deeply equal', () => {
    assert.deepEqual(extractPromptFeatures(hardPrompt), extractPromptFeatures(hardPrompt));
  });

  it('detects a code fence', () => {
    assert.equal(extractPromptFeatures('Fix this:\n```\nlet x = 1\n```').hasCodeFence, true);
    assert.equal(extractPromptFeatures('no fence here').hasCodeFence, false);
  });

  it('detects a JSON marker via a brace or the word "json" (word-bounded)', () => {
    assert.equal(extractPromptFeatures('Return {"a": 1} only.').hasJsonMarker, true);
    assert.equal(extractPromptFeatures('Respond in JSON format.').hasJsonMarker, true);
    assert.equal(extractPromptFeatures('please jsonify this').hasJsonMarker, false);
    assert.equal(extractPromptFeatures('plain text').hasJsonMarker, false);
  });

  it('length bands: boundaries at exactly 200 and 400 characters', () => {
    assert.equal(extractPromptFeatures('x'.repeat(199)).lengthBand, 0);
    assert.equal(extractPromptFeatures('x'.repeat(200)).lengthBand, 1);
    assert.equal(extractPromptFeatures('x'.repeat(399)).lengthBand, 1);
    assert.equal(extractPromptFeatures('x'.repeat(400)).lengthBand, 2);
  });

  it('keywords match case-insensitively, count DISTINCT entries, and "steps" matches "step"', () => {
    assert.deepEqual(extractPromptFeatures('Step STEP steps').matchedKeywords, ['step']);
    const features = extractPromptFeatures('An Edge Case in the ALGORITHM');
    assert.deepEqual(features.matchedKeywords, ['edge case', 'algorithm']);
  });

  it('digit density: boundary at exactly 0.05', () => {
    const atBoundary = extractPromptFeatures(`1${'a'.repeat(19)}`); // 1/20 = 0.05
    assert.equal(atBoundary.highDigitDensity, true);
    const below = extractPromptFeatures(`1${'a'.repeat(20)}`); // 1/21 < 0.05
    assert.equal(below.highDigitDensity, false);
  });

  it('sentence count: decimals are not sentence boundaries; many sentences at 4', () => {
    assert.equal(extractPromptFeatures('Total is 64.50 today.').sentenceCount, 1);
    const four = extractPromptFeatures('One. Two. Three. Four.');
    assert.equal(four.sentenceCount, 4);
    assert.equal(four.manySentences, true);
    assert.equal(extractPromptFeatures('One. Two. Three.').manySentences, false);
  });

  it('score adds the documented points (fence counts 2)', () => {
    const features = extractPromptFeatures('```\ncode\n```');
    assert.equal(features.hasCodeFence, true);
    assert.equal(computeDifficultyScore(features), 2);
  });
});

// ---------------------------------------------------------------------------
// Routing (thresholds, ladder mapping, reasons, purity of the label)
// ---------------------------------------------------------------------------

describe('classifier strategy routing', () => {
  it('is named "classifier"', () => {
    assert.equal(strategy.name, 'classifier');
  });

  it('the crafted prompts score exactly as documented', () => {
    assert.equal(computeDifficultyScore(extractPromptFeatures(easyPrompt)), 0);
    assert.equal(computeDifficultyScore(extractPromptFeatures(easyBoundaryPrompt)), 2);
    assert.equal(computeDifficultyScore(extractPromptFeatures(mediumPrompt)), 3);
    assert.equal(computeDifficultyScore(extractPromptFeatures(hardPrompt)), 6);
  });

  it('easy band (score <= easy_max) routes to the FIRST ladder rung', () => {
    const decision = strategy.route(makeTask('t001', easyPrompt), emptyCache, defaultPolicy);
    assert.equal(decision.config, 'nano');
  });

  it('boundary: score exactly easy_max is still the easy band', () => {
    const decision = strategy.route(makeTask('t001', easyBoundaryPrompt), emptyCache, defaultPolicy);
    assert.equal(decision.config, 'nano');
    assert.ok(decision.reason.includes('easy band'));
  });

  it('medium band routes to the MIDDLE ladder rung', () => {
    const decision = strategy.route(makeTask('t001', mediumPrompt), emptyCache, defaultPolicy);
    assert.equal(decision.config, 'mini');
    assert.ok(decision.reason.includes('medium band'));
  });

  it('boundary: score exactly hard_min is the hard band, routed to the LAST rung', () => {
    const decision = strategy.route(makeTask('t001', hardPrompt), emptyCache, defaultPolicy);
    assert.equal(decision.config, 'full');
    assert.ok(decision.reason.includes('hard band'));
  });

  it('middle rung is ladder[floor(length / 2)] on a 5-rung ladder', () => {
    const fiveRungPolicy = makePolicy({ ladder: ['nano', 'mini', 'mini-hi', 'full', 'full-hi'] });
    const decision = strategy.route(makeTask('t001', mediumPrompt), emptyCache, fiveRungPolicy);
    assert.equal(decision.config, 'mini-hi');
  });

  it('2-rung ladder: middle collapses onto the last rung', () => {
    const twoRungPolicy = makePolicy({ ladder: ['nano', 'full'] });
    assert.equal(strategy.route(makeTask('t001', mediumPrompt), emptyCache, twoRungPolicy).config, 'full');
    assert.equal(strategy.route(makeTask('t001', easyPrompt), emptyCache, twoRungPolicy).config, 'nano');
  });

  it('1-rung ladder: every band routes to the single rung', () => {
    const oneRungPolicy = makePolicy({ ladder: ['mini'] });
    for (const prompt of [easyPrompt, mediumPrompt, hardPrompt]) {
      assert.equal(strategy.route(makeTask('t001', prompt), emptyCache, oneRungPolicy).config, 'mini');
    }
  });

  it('never escalates: the escalated field is absent in every band', () => {
    for (const prompt of [easyPrompt, mediumPrompt, hardPrompt]) {
      const decision = strategy.route(makeTask('t001', prompt), emptyCache, defaultPolicy);
      assert.equal(decision.escalated, undefined);
      assert.equal('escalated' in decision, false);
    }
  });

  it('reason states the score, the band, and train/eval membership', () => {
    const task = makeTask('t001', mediumPrompt);
    const decision = strategy.route(task, emptyCache, defaultPolicy);
    assert.ok(decision.reason.includes('score 3'));
    assert.ok(decision.reason.includes('medium band'));
    const expectedMembership = isTrainTask('t001', defaultPolicy)
      ? 'train half (in-sample)'
      : 'eval half (held-out)';
    assert.ok(decision.reason.includes(expectedMembership));
  });

  it('both membership labels appear across the real 60-task set', () => {
    const reasons = realTasks.map(
      (task) => strategy.route(task, emptyCache, defaultPolicy).reason,
    );
    assert.ok(reasons.some((reason) => reason.includes('train half (in-sample)')));
    assert.ok(reasons.some((reason) => reason.includes('eval half (held-out)')));
  });

  it('ignores task.tier: identical decisions for identical prompts with different tiers', () => {
    const easyTierDecision = strategy.route(
      makeTask('t001', hardPrompt, 'easy'),
      emptyCache,
      defaultPolicy,
    );
    const hardTierDecision = strategy.route(
      makeTask('t001', hardPrompt, 'hard'),
      emptyCache,
      defaultPolicy,
    );
    assert.deepEqual(hardTierDecision, easyTierDecision);
  });

  it('is deterministic: repeated calls return deeply equal decisions', () => {
    const task = makeTask('t017', hardPrompt);
    const first = strategy.route(task, emptyCache, defaultPolicy);
    const second = strategy.route(task, emptyCache, defaultPolicy);
    assert.deepEqual(second, first);
  });

  it('routes every real task without error and only to ladder rungs', () => {
    const ladderConfigs = new Set(defaultPolicy.cascade.ladder);
    for (const task of realTasks) {
      const decision = strategy.route(task, emptyCache, defaultPolicy);
      assert.ok(ladderConfigs.has(decision.config), `task ${task.id} routed off-ladder`);
    }
  });
});

describe('classifier strategy errors', () => {
  it('throws a ClassifierError when easy_max / hard_min are missing', () => {
    const noThresholdsPolicy = makePolicy({ thresholds: {} });
    assert.throws(
      () => strategy.route(makeTask('t001', easyPrompt), emptyCache, noThresholdsPolicy),
      ClassifierError,
    );
  });

  it('throws a ClassifierError when easy_max >= hard_min', () => {
    const invertedPolicy = makePolicy({ thresholds: { easy_max: 6, hard_min: 2 } });
    assert.throws(
      () => strategy.route(makeTask('t001', easyPrompt), emptyCache, invertedPolicy),
      ClassifierError,
    );
  });

  it('throws a ClassifierError on an empty ladder', () => {
    const emptyLadderPolicy = makePolicy({ ladder: [] });
    assert.throws(
      () => strategy.route(makeTask('t001', easyPrompt), emptyCache, emptyLadderPolicy),
      ClassifierError,
    );
  });
});

describe('keyword list sanity', () => {
  it('DIFFICULTY_KEYWORDS is non-empty and all-lowercase (matching is lowercase-based)', () => {
    assert.ok(DIFFICULTY_KEYWORDS.length > 0);
    for (const keyword of DIFFICULTY_KEYWORDS) {
      assert.equal(keyword, keyword.toLowerCase());
    }
  });
});
