/**
 * Assertions over the REAL task set in data/tasks.jsonl. Tests are the I/O
 * boundary, so reading the file from disk is allowed here (core stays pure).
 *
 * The task set is complete: 60 tasks, ids sequential t001–t060, 20 per tier.
 * Easy-tier assertions arrived in PLAN task 8, the medium deterministic block
 * t021–t036 in task 9, the hard deterministic block t041–t056 in task 10, the
 * eight unit_test tasks (t037–t040 medium, t057–t060 hard) in task 11, and
 * the final distribution rules (exactly 20/20/20, every grader ≥ 8 tasks,
 * fixture files on disk, full sequentiality) in task 12. The DRAFT marker was
 * removed by human sign-off on 2026-08-04 (PLAN task 28); the set is FINAL.
 */

import { strict as assert } from 'node:assert';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import { isDraft, parseTasks } from '../src/core/tasks.js';
import type { GraderName, Task, Tier, UnitTestTask } from '../src/core/types.js';

/**
 * data/tasks.jsonl resolved from this test file's location, not from cwd —
 * npm test runs from the repo root, but nothing here depends on that.
 */
const tasksFilePath = fileURLToPath(new URL('../data/tasks.jsonl', import.meta.url));

/** Repo root, for resolving repo-root-relative paths like expected.testFile. */
const repositoryRootPath = fileURLToPath(new URL('..', import.meta.url));

// Loaded and parsed ONCE; every describe block below (and the tier blocks the
// later PLAN tasks add) shares these. parseTasks throwing here fails the suite.
const fileContent = readFileSync(tasksFilePath, 'utf8');
const tasks: Task[] = parseTasks(fileContent);
const tasksById = new Map(tasks.map((task) => [task.id, task]));

/** Sequential zero-padded ids: taskIdRange(1, 20) → ['t001', …, 't020']. */
function taskIdRange(firstNumber: number, lastNumber: number): string[] {
  const ids: string[] = [];
  for (let taskNumber = firstNumber; taskNumber <= lastNumber; taskNumber += 1) {
    ids.push(`t${String(taskNumber).padStart(3, '0')}`);
  }
  return ids;
}

/** Assert every id in the range exists with the given tier and an allowed grader. */
function assertTierBlock(
  ids: readonly string[],
  tier: Tier,
  allowedGraders: readonly GraderName[],
): void {
  for (const id of ids) {
    const task = tasksById.get(id);
    assert.ok(task !== undefined, `task ${id} is missing from tasks.jsonl`);
    assert.equal(task.tier, tier, `task ${id} must have tier "${tier}" (got "${task.tier}")`);
    assert.ok(
      allowedGraders.includes(task.grader),
      `task ${id} uses grader "${task.grader}", allowed: ${allowedGraders.join(', ')}`,
    );
  }
}

describe('task set — final (draft marker removed by human sign-off, PLAN task 28)', () => {
  it('is no longer marked DRAFT', () => {
    assert.equal(isDraft(fileContent), false);
  });

  it('starts directly with task t001, not a marker comment', () => {
    const firstLine = fileContent.split(/\r?\n/)[0];
    assert.ok(
      firstLine.startsWith('{"id":"t001"'),
      `first line must be task t001, got: ${firstLine.slice(0, 60)}`,
    );
  });
});

describe('task set — parsing and ids', () => {
  it('parses and validates every line (parseTasks did not throw)', () => {
    assert.ok(Array.isArray(tasks));
  });

  it('contains exactly 60 tasks', () => {
    assert.equal(tasks.length, 60, `expected exactly 60 tasks, got ${tasks.length}`);
  });

  it('has unique ids (count matches the parsed task count)', () => {
    // parseTasks already throws on duplicates; this pins the invariant here too.
    assert.equal(new Set(tasks.map((task) => task.id)).size, tasks.length);
  });

  it('ids are exactly the sequential range t001–t060 (no gaps)', () => {
    const sortedIds = tasks.map((task) => task.id).sort();
    assert.deepEqual(sortedIds, taskIdRange(1, 60));
  });
});

describe('task set — easy tier (t001–t020)', () => {
  const easyIds = taskIdRange(1, 20);
  const easyGraders: readonly GraderName[] = ['exact', 'json_schema', 'contains_all'];

  it('t001–t020 all exist, are tier "easy", and use only non-code graders', () => {
    assertTierBlock(easyIds, 'easy', easyGraders);
  });

  it('uses each of the three deterministic graders at least once', () => {
    const gradersUsed = new Set(easyIds.map((id) => tasksById.get(id)?.grader));
    for (const grader of easyGraders) {
      assert.ok(gradersUsed.has(grader), `no easy task uses grader "${grader}"`);
    }
  });
});

describe('task set — medium tier, deterministic block (t021–t036)', () => {
  const mediumDeterministicIds = taskIdRange(21, 36);
  const mediumDeterministicGraders: readonly GraderName[] = [
    'exact',
    'json_schema',
    'contains_all',
  ];

  it('t021–t036 all exist, are tier "medium", and use only deterministic graders', () => {
    // The medium unit_test tasks live in t037–t040, asserted in their own block below.
    assertTierBlock(mediumDeterministicIds, 'medium', mediumDeterministicGraders);
  });

  it('uses each of the three deterministic graders at least once', () => {
    const gradersUsed = new Set(mediumDeterministicIds.map((id) => tasksById.get(id)?.grader));
    for (const grader of mediumDeterministicGraders) {
      assert.ok(gradersUsed.has(grader), `no medium task in t021–t036 uses grader "${grader}"`);
    }
  });
});

describe('task set — hard tier, deterministic block (t041–t056)', () => {
  const hardDeterministicIds = taskIdRange(41, 56);
  const hardDeterministicGraders: readonly GraderName[] = ['exact', 'json_schema', 'contains_all'];

  it('t041–t056 all exist, are tier "hard", and use only deterministic graders', () => {
    // The hard unit_test tasks live in t057–t060, asserted in their own block below.
    assertTierBlock(hardDeterministicIds, 'hard', hardDeterministicGraders);
  });

  it('uses each of the three deterministic graders at least once', () => {
    const gradersUsed = new Set(hardDeterministicIds.map((id) => tasksById.get(id)?.grader));
    for (const grader of hardDeterministicGraders) {
      assert.ok(gradersUsed.has(grader), `no hard task in t041–t056 uses grader "${grader}"`);
    }
  });
});

describe('task set — unit_test tasks and fixtures (t037–t040, t057–t060)', () => {
  const unitTestIds = [...taskIdRange(37, 40), ...taskIdRange(57, 60)];
  const unitTestTasks = tasks.filter(
    (task): task is UnitTestTask => task.grader === 'unit_test',
  );

  it('has exactly 8 unit_test tasks, with exactly the expected ids', () => {
    assert.equal(
      unitTestTasks.length,
      8,
      `expected exactly 8 unit_test tasks, got ${unitTestTasks.length}`,
    );
    assert.deepEqual(unitTestTasks.map((task) => task.id).sort(), unitTestIds);
  });

  it('t037–t040 are medium and t057–t060 are hard, all graded by unit_test', () => {
    assertTierBlock(taskIdRange(37, 40), 'medium', ['unit_test']);
    assertTierBlock(taskIdRange(57, 60), 'hard', ['unit_test']);
  });

  it('every expected.testFile fixture exists on disk (resolved from repo root)', () => {
    for (const task of unitTestTasks) {
      const fixturePath = resolve(repositoryRootPath, task.expected.testFile);
      assert.ok(
        existsSync(fixturePath),
        `fixture for ${task.id} is missing on disk: ${task.expected.testFile}`,
      );
    }
  });
});

describe('task set — final distribution (PLAN task 12)', () => {
  const allTiers: readonly Tier[] = ['easy', 'medium', 'hard'];
  const allGraders: readonly GraderName[] = ['exact', 'json_schema', 'contains_all', 'unit_test'];

  it('has exactly 20 tasks per tier', () => {
    for (const tier of allTiers) {
      const tierCount = tasks.filter((task) => task.tier === tier).length;
      assert.equal(tierCount, 20, `expected exactly 20 "${tier}" tasks, got ${tierCount}`);
    }
  });

  it('uses every grader in at least 8 tasks', () => {
    for (const grader of allGraders) {
      const graderCount = tasks.filter((task) => task.grader === grader).length;
      assert.ok(
        graderCount >= 8,
        `grader "${grader}" is used by ${graderCount} tasks, minimum is 8`,
      );
    }
  });

  it('tiers form contiguous id blocks: t001–t020 easy, t021–t040 medium, t041–t060 hard', () => {
    assertTierBlock(taskIdRange(1, 20), 'easy', allGraders);
    assertTierBlock(taskIdRange(21, 40), 'medium', allGraders);
    assertTierBlock(taskIdRange(41, 60), 'hard', allGraders);
  });
});
