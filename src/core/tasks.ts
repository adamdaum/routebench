/**
 * tasks.jsonl parsing, validation, and draft-marker detection. Pure: no I/O,
 * no clock, no logging — callers at the boundary read the file from disk and
 * pass its CONTENT in as a string.
 *
 * File format (one task per line, per the binding CLAUDE.md schema):
 * - Lines whose first non-whitespace character is `#` are comments. The draft
 *   marker (`# STATUS: DRAFT — pending human verification`) is such a line.
 * - Blank lines are skipped.
 * - Every other line must be a JSON object with `id`, `tier`, `prompt`,
 *   `grader`, and a grader-specific `expected`.
 *
 * Validation failures throw TaskValidationError, which always names the
 * offending 1-based line number and, once the id is known, the task id.
 * An empty task list (empty string, or comments/blank lines only) is VALID at
 * parse level — the 60-task distribution rules are enforced separately by the
 * task-set tests, not here.
 */

import type { GraderName, JsonObject, Task, Tier } from './types.js';

/**
 * Thrown for any malformed tasks.jsonl content: invalid JSON lines, missing or
 * mistyped fields, grader/expected shape mismatches, and duplicate ids.
 */
export class TaskValidationError extends Error {
  /** 1-based line number of the offending line in the file content. */
  readonly lineNumber: number;
  /** The offending task's id, when it was readable from the line. */
  readonly taskId: string | undefined;

  constructor(detail: string, lineNumber: number, taskId?: string) {
    const location =
      taskId === undefined
        ? `tasks.jsonl line ${lineNumber}`
        : `tasks.jsonl line ${lineNumber} (task "${taskId}")`;
    super(`${location}: ${detail}`);
    this.name = 'TaskValidationError';
    this.lineNumber = lineNumber;
    this.taskId = taskId;
  }
}

/**
 * A comment line carrying the draft marker: `#`, optional whitespace, then
 * `STATUS: DRAFT` (word-bounded, so e.g. DRAFTED does not match). Matches the
 * canonical header `# STATUS: DRAFT — pending human verification` and
 * whitespace variations of it. Applied to trimmed lines.
 */
const draftMarkerPattern = /^#\s*STATUS:\s*DRAFT\b/;

const validTiers: readonly Tier[] = ['easy', 'medium', 'hard'];

const validGraderNames: readonly GraderName[] = [
  'exact',
  'json_schema',
  'contains_all',
  'unit_test',
];

/** Split file content into lines, tolerating both LF and CRLF endings. */
function splitLines(fileContent: string): string[] {
  return fileContent.split(/\r?\n/);
}

function isCommentLine(trimmedLine: string): boolean {
  return trimmedLine.startsWith('#');
}

/**
 * True when any COMMENT line carries the `# STATUS: DRAFT` marker. Marker-like
 * text inside a task line (e.g. within a JSON string) does not count — only
 * comment lines are consulted.
 */
export function isDraft(fileContent: string): boolean {
  return splitLines(fileContent).some((line) => {
    const trimmed = line.trim();
    return isCommentLine(trimmed) && draftMarkerPattern.test(trimmed);
  });
}

function isPlainJsonObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isTier(value: unknown): value is Tier {
  return typeof value === 'string' && (validTiers as readonly string[]).includes(value);
}

function isGraderName(value: unknown): value is GraderName {
  return typeof value === 'string' && (validGraderNames as readonly string[]).includes(value);
}

/** Read a required field, throwing (with the task id when known) if absent. */
function readRequiredField(
  record: Record<string, unknown>,
  field: string,
  lineNumber: number,
  taskId?: string,
): unknown {
  if (!(field in record)) {
    throw new TaskValidationError(`missing required field "${field}"`, lineNumber, taskId);
  }
  return record[field];
}

/**
 * Validate the grader-specific `expected` shape and assemble the fully typed
 * Task. Shapes per the binding contract: exact → string; json_schema → plain
 * JSON object; contains_all → string[]; unit_test → { testFile: string }.
 */
function buildTask(
  id: string,
  tier: Tier,
  prompt: string,
  grader: GraderName,
  expectedValue: unknown,
  lineNumber: number,
): Task {
  switch (grader) {
    case 'exact': {
      if (typeof expectedValue !== 'string') {
        throw new TaskValidationError(
          'the exact grader requires "expected" to be a string',
          lineNumber,
          id,
        );
      }
      return { id, tier, prompt, grader, expected: expectedValue };
    }
    case 'json_schema': {
      if (!isPlainJsonObject(expectedValue)) {
        throw new TaskValidationError(
          'the json_schema grader requires "expected" to be a JSON object',
          lineNumber,
          id,
        );
      }
      // The value came from JSON.parse, so every nested value is a JsonValue
      // by construction; the cast refines Record<string, unknown> accordingly.
      return { id, tier, prompt, grader, expected: expectedValue as JsonObject };
    }
    case 'contains_all': {
      if (!Array.isArray(expectedValue)) {
        throw new TaskValidationError(
          'the contains_all grader requires "expected" to be an array of strings',
          lineNumber,
          id,
        );
      }
      // Array.isArray narrows unknown to any[]; re-typing as unknown[] keeps
      // the elements explicitly checked below instead of silently any.
      const items: readonly unknown[] = expectedValue;
      if (!items.every((item): item is string => typeof item === 'string')) {
        throw new TaskValidationError(
          'the contains_all grader requires every "expected" element to be a string',
          lineNumber,
          id,
        );
      }
      return { id, tier, prompt, grader, expected: [...items] };
    }
    case 'unit_test': {
      if (!isPlainJsonObject(expectedValue) || typeof expectedValue['testFile'] !== 'string') {
        throw new TaskValidationError(
          'the unit_test grader requires "expected" to be an object with a string "testFile"',
          lineNumber,
          id,
        );
      }
      const testFile = expectedValue['testFile'];
      if (testFile.trim() === '') {
        throw new TaskValidationError(
          'the unit_test grader requires "expected.testFile" to be a non-empty string',
          lineNumber,
          id,
        );
      }
      return { id, tier, prompt, grader, expected: { testFile } };
    }
  }
}

/** Parse and validate one non-comment, non-blank line into a Task. */
function parseTaskLine(line: string, lineNumber: number): Task {
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch (cause) {
    const reason = cause instanceof Error ? cause.message : String(cause);
    throw new TaskValidationError(`invalid JSON: ${reason}`, lineNumber);
  }
  if (!isPlainJsonObject(parsed)) {
    throw new TaskValidationError('task line must be a JSON object', lineNumber);
  }

  // id is validated first so every subsequent error can name the task.
  const idValue = readRequiredField(parsed, 'id', lineNumber);
  if (typeof idValue !== 'string' || idValue.trim() === '') {
    throw new TaskValidationError('"id" must be a non-empty string', lineNumber);
  }
  const id = idValue;

  const tierValue = readRequiredField(parsed, 'tier', lineNumber, id);
  if (!isTier(tierValue)) {
    throw new TaskValidationError(
      `"tier" must be one of "easy", "medium", "hard" (got ${JSON.stringify(tierValue)})`,
      lineNumber,
      id,
    );
  }

  const promptValue = readRequiredField(parsed, 'prompt', lineNumber, id);
  if (typeof promptValue !== 'string' || promptValue.trim() === '') {
    throw new TaskValidationError('"prompt" must be a non-empty string', lineNumber, id);
  }

  const graderValue = readRequiredField(parsed, 'grader', lineNumber, id);
  if (!isGraderName(graderValue)) {
    throw new TaskValidationError(
      `"grader" must be one of "exact", "json_schema", "contains_all", "unit_test" (got ${JSON.stringify(graderValue)})`,
      lineNumber,
      id,
    );
  }

  const expectedValue = readRequiredField(parsed, 'expected', lineNumber, id);
  return buildTask(id, tierValue, promptValue, graderValue, expectedValue, lineNumber);
}

/**
 * Parse tasks.jsonl content into Task[] in file order. Comment lines and blank
 * lines are skipped; every other line is validated against the binding schema.
 * Duplicate ids are rejected. Throws TaskValidationError on the first problem.
 */
export function parseTasks(fileContent: string): Task[] {
  const tasks: Task[] = [];
  const seenIds = new Set<string>();
  const lines = splitLines(fileContent);
  for (let index = 0; index < lines.length; index += 1) {
    const lineNumber = index + 1;
    const trimmed = lines[index].trim();
    if (trimmed === '' || isCommentLine(trimmed)) {
      continue;
    }
    const task = parseTaskLine(trimmed, lineNumber);
    if (seenIds.has(task.id)) {
      throw new TaskValidationError(
        'duplicate task id (already defined on an earlier line)',
        lineNumber,
        task.id,
      );
    }
    seenIds.add(task.id);
    tasks.push(task);
  }
  return tasks;
}
