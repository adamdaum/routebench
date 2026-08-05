import { strict as assert } from 'node:assert';
import { describe, it } from 'node:test';

import { isDraft, parseTasks, TaskValidationError } from '../src/core/tasks.js';

const draftMarkerLine = '# STATUS: DRAFT — pending human verification';

const exactLine =
  '{"id":"t001","tier":"easy","prompt":"Capital of France?","grader":"exact","expected":"Paris"}';
const jsonSchemaLine =
  '{"id":"t002","tier":"medium","prompt":"Emit user JSON.","grader":"json_schema","expected":{"name":"Ada","age":36}}';
const containsAllLine =
  '{"id":"t003","tier":"medium","prompt":"Explain the cell.","grader":"contains_all","expected":["mitochondria","powerhouse"]}';
const unitTestLine =
  '{"id":"t004","tier":"hard","prompt":"Write add().","grader":"unit_test","expected":{"testFile":"data/unit-tests/t004.test.ts"}}';

/** Build a task line from the valid exact-task baseline with overrides applied. */
function taskLine(overrides: Record<string, unknown>): string {
  const base: Record<string, unknown> = {
    id: 't001',
    tier: 'easy',
    prompt: 'Capital of France?',
    grader: 'exact',
    expected: 'Paris',
  };
  const merged = { ...base, ...overrides };
  for (const [key, value] of Object.entries(overrides)) {
    if (value === undefined) delete merged[key];
  }
  return JSON.stringify(merged);
}

/** Assert parseTasks throws a TaskValidationError matching the expectations. */
function assertParseThrows(
  content: string,
  messagePattern: RegExp,
  expectations: { lineNumber?: number; taskId?: string | undefined } = {},
): void {
  assert.throws(
    () => parseTasks(content),
    (error: unknown) => {
      assert.ok(error instanceof TaskValidationError, `expected TaskValidationError, got ${String(error)}`);
      assert.equal(error.name, 'TaskValidationError');
      assert.match(error.message, messagePattern);
      if ('lineNumber' in expectations) {
        assert.equal(error.lineNumber, expectations.lineNumber);
      }
      if ('taskId' in expectations) {
        assert.equal(error.taskId, expectations.taskId);
      }
      return true;
    },
  );
}

describe('parseTasks — happy path', () => {
  it('parses a file mixing all four grader types, in file order', () => {
    const content = [exactLine, jsonSchemaLine, containsAllLine, unitTestLine].join('\n');
    const tasks = parseTasks(content);

    assert.equal(tasks.length, 4);
    assert.deepEqual(
      tasks.map((task) => task.id),
      ['t001', 't002', 't003', 't004'],
    );
    assert.deepEqual(tasks[0], {
      id: 't001',
      tier: 'easy',
      prompt: 'Capital of France?',
      grader: 'exact',
      expected: 'Paris',
    });
    assert.deepEqual(tasks[1], {
      id: 't002',
      tier: 'medium',
      prompt: 'Emit user JSON.',
      grader: 'json_schema',
      expected: { name: 'Ada', age: 36 },
    });
    assert.deepEqual(tasks[2], {
      id: 't003',
      tier: 'medium',
      prompt: 'Explain the cell.',
      grader: 'contains_all',
      expected: ['mitochondria', 'powerhouse'],
    });
    assert.deepEqual(tasks[3], {
      id: 't004',
      tier: 'hard',
      prompt: 'Write add().',
      grader: 'unit_test',
      expected: { testFile: 'data/unit-tests/t004.test.ts' },
    });
  });

  it('skips comment lines (including the draft marker) and blank lines', () => {
    const content = [
      draftMarkerLine,
      '# a second comment',
      '',
      exactLine,
      '   ',
      '  # an indented comment',
      jsonSchemaLine,
      '',
    ].join('\n');
    const tasks = parseTasks(content);
    assert.deepEqual(
      tasks.map((task) => task.id),
      ['t001', 't002'],
    );
  });

  it('parses CRLF content identically to LF content', () => {
    const lfContent = [draftMarkerLine, exactLine, containsAllLine].join('\n');
    const crlfContent = [draftMarkerLine, exactLine, containsAllLine].join('\r\n') + '\r\n';
    assert.deepEqual(parseTasks(crlfContent), parseTasks(lfContent));
  });
});

describe('parseTasks — empty input', () => {
  // An empty task list is VALID at parse level; the 60-task distribution rules
  // are enforced by the task-set tests, not the parser.
  it('returns an empty array for the empty string', () => {
    assert.deepEqual(parseTasks(''), []);
  });

  it('returns an empty array for comments and blank lines only', () => {
    const content = `${draftMarkerLine}\n\n# just comments here\n   \n`;
    assert.deepEqual(parseTasks(content), []);
  });
});

describe('parseTasks — invalid lines', () => {
  it('rejects a non-JSON line, citing its line number', () => {
    const content = [draftMarkerLine, exactLine, 'this is not json'].join('\n');
    assertParseThrows(content, /line 3: invalid JSON/, { lineNumber: 3, taskId: undefined });
  });

  it('rejects a JSON line that is not an object (number)', () => {
    assertParseThrows('42', /line 1: task line must be a JSON object/, { lineNumber: 1 });
  });

  it('rejects a JSON line that is an array', () => {
    assertParseThrows('["t001"]', /task line must be a JSON object/, { lineNumber: 1 });
  });

  it('rejects a JSON null line', () => {
    assertParseThrows('null', /task line must be a JSON object/, { lineNumber: 1 });
  });
});

describe('parseTasks — field validation', () => {
  it('rejects a missing id', () => {
    assertParseThrows(taskLine({ id: undefined }), /missing required field "id"/, {
      lineNumber: 1,
      taskId: undefined,
    });
  });

  it('rejects a non-string id', () => {
    assertParseThrows(taskLine({ id: 42 }), /"id" must be a non-empty string/, { lineNumber: 1 });
  });

  it('rejects an empty-string id', () => {
    assertParseThrows(taskLine({ id: '' }), /"id" must be a non-empty string/, { lineNumber: 1 });
  });

  it('rejects a missing tier, naming the task id', () => {
    assertParseThrows(taskLine({ tier: undefined }), /\(task "t001"\): missing required field "tier"/, {
      lineNumber: 1,
      taskId: 't001',
    });
  });

  it('rejects an invalid tier', () => {
    assertParseThrows(taskLine({ tier: 'extreme' }), /"tier" must be one of "easy", "medium", "hard" \(got "extreme"\)/, {
      taskId: 't001',
    });
  });

  it('rejects a non-string tier', () => {
    assertParseThrows(taskLine({ tier: 2 }), /"tier" must be one of/, { taskId: 't001' });
  });

  it('rejects a missing prompt', () => {
    assertParseThrows(taskLine({ prompt: undefined }), /missing required field "prompt"/, {
      taskId: 't001',
    });
  });

  it('rejects an empty prompt', () => {
    assertParseThrows(taskLine({ prompt: '' }), /"prompt" must be a non-empty string/, {
      taskId: 't001',
    });
  });

  it('rejects a whitespace-only prompt', () => {
    assertParseThrows(taskLine({ prompt: '   ' }), /"prompt" must be a non-empty string/, {
      taskId: 't001',
    });
  });

  it('rejects a missing grader', () => {
    assertParseThrows(taskLine({ grader: undefined }), /missing required field "grader"/, {
      taskId: 't001',
    });
  });

  it('rejects an unknown grader', () => {
    assertParseThrows(
      taskLine({ grader: 'llm_judge' }),
      /"grader" must be one of "exact", "json_schema", "contains_all", "unit_test" \(got "llm_judge"\)/,
      { taskId: 't001' },
    );
  });

  it('rejects a missing expected', () => {
    assertParseThrows(taskLine({ expected: undefined }), /missing required field "expected"/, {
      taskId: 't001',
    });
  });
});

describe('parseTasks — grader-specific expected shapes', () => {
  it('rejects exact with a non-string expected', () => {
    assertParseThrows(
      taskLine({ grader: 'exact', expected: ['Paris'] }),
      /the exact grader requires "expected" to be a string/,
      { lineNumber: 1, taskId: 't001' },
    );
  });

  it('rejects json_schema with an array expected', () => {
    assertParseThrows(
      taskLine({ grader: 'json_schema', expected: [{ name: 'Ada' }] }),
      /the json_schema grader requires "expected" to be a JSON object/,
      { taskId: 't001' },
    );
  });

  it('rejects json_schema with a string expected', () => {
    assertParseThrows(
      taskLine({ grader: 'json_schema', expected: '{"name":"Ada"}' }),
      /the json_schema grader requires "expected" to be a JSON object/,
      { taskId: 't001' },
    );
  });

  it('rejects json_schema with a null expected', () => {
    assertParseThrows(
      taskLine({ grader: 'json_schema', expected: null }),
      /the json_schema grader requires "expected" to be a JSON object/,
      { taskId: 't001' },
    );
  });

  it('rejects contains_all with a non-array expected', () => {
    assertParseThrows(
      taskLine({ grader: 'contains_all', expected: 'mitochondria' }),
      /the contains_all grader requires "expected" to be an array of strings/,
      { taskId: 't001' },
    );
  });

  it('rejects contains_all with a non-string element', () => {
    assertParseThrows(
      taskLine({ grader: 'contains_all', expected: ['mitochondria', 7] }),
      /the contains_all grader requires every "expected" element to be a string/,
      { taskId: 't001' },
    );
  });

  it('rejects unit_test with a non-object expected', () => {
    assertParseThrows(
      taskLine({ grader: 'unit_test', expected: 'data/unit-tests/t004.test.ts' }),
      /the unit_test grader requires "expected" to be an object with a string "testFile"/,
      { taskId: 't001' },
    );
  });

  it('rejects unit_test with a missing testFile', () => {
    assertParseThrows(
      taskLine({ grader: 'unit_test', expected: { file: 'x.test.ts' } }),
      /the unit_test grader requires "expected" to be an object with a string "testFile"/,
      { taskId: 't001' },
    );
  });

  it('rejects unit_test with a non-string testFile', () => {
    assertParseThrows(
      taskLine({ grader: 'unit_test', expected: { testFile: 42 } }),
      /the unit_test grader requires "expected" to be an object with a string "testFile"/,
      { taskId: 't001' },
    );
  });

  it('rejects unit_test with an empty testFile', () => {
    assertParseThrows(
      taskLine({ grader: 'unit_test', expected: { testFile: '  ' } }),
      /the unit_test grader requires "expected.testFile" to be a non-empty string/,
      { taskId: 't001' },
    );
  });
});

describe('parseTasks — duplicate ids', () => {
  it('rejects a duplicate id, citing the second line number and the id', () => {
    const duplicate = taskLine({ prompt: 'Different prompt, same id.' });
    const content = [draftMarkerLine, exactLine, jsonSchemaLine, duplicate].join('\n');
    assertParseThrows(content, /line 4 \(task "t001"\): duplicate task id/, {
      lineNumber: 4,
      taskId: 't001',
    });
  });

  it('accepts distinct ids across many lines (no false duplicates)', () => {
    const tasks = parseTasks([exactLine, jsonSchemaLine, containsAllLine, unitTestLine].join('\n'));
    assert.equal(new Set(tasks.map((task) => task.id)).size, 4);
  });
});

describe('isDraft', () => {
  it('detects the canonical CLAUDE.md marker as the first line', () => {
    assert.equal(isDraft(`${draftMarkerLine}\n${exactLine}`), true);
  });

  it('detects a bare "# STATUS: DRAFT" comment', () => {
    assert.equal(isDraft('# STATUS: DRAFT'), true);
  });

  it('detects the marker on a later comment line', () => {
    assert.equal(isDraft(`# some other header\n${exactLine}\n${draftMarkerLine}`), true);
  });

  it('tolerates extra whitespace after the # and around the colon', () => {
    assert.equal(isDraft('#   STATUS:   DRAFT — pending'), true);
  });

  it('tolerates leading whitespace before the comment #', () => {
    assert.equal(isDraft(`  ${draftMarkerLine}`), true);
  });

  it('detects the marker with CRLF line endings', () => {
    assert.equal(isDraft(`${draftMarkerLine}\r\n${exactLine}\r\n`), true);
  });

  it('returns false when no marker is present (comments only)', () => {
    assert.equal(isDraft(`# task set v1\n${exactLine}`), false);
  });

  it('returns false for the empty string', () => {
    assert.equal(isDraft(''), false);
  });

  it('returns false for a different STATUS comment', () => {
    assert.equal(isDraft('# STATUS: FINAL\n'), false);
  });

  it('returns false when DRAFT is a prefix of another word (DRAFTED)', () => {
    assert.equal(isDraft('# STATUS: DRAFTED'), false);
  });

  it('ignores marker-like text inside a task line (not a comment)', () => {
    const line = taskLine({ prompt: 'Echo this: # STATUS: DRAFT — pending human verification' });
    assert.equal(isDraft(line), false);
  });

  it('returns false when STATUS: DRAFT appears without a leading # (not a comment line)', () => {
    assert.equal(isDraft('STATUS: DRAFT — pending human verification'), false);
  });
});
