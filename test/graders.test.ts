import { strict as assert } from 'node:assert';
import { describe, it } from 'node:test';

import {
  extractCodeBlock,
  gradeContainsAll,
  gradeExact,
  gradeJsonSchema,
  gradeResponse,
  gradeUnitTest,
} from '../src/core/graders.js';
import type { Task, UnitTestRunner } from '../src/core/types.js';

describe('extractCodeBlock', () => {
  it('extracts the content of a fenced block with a language tag', () => {
    const response = '```ts\nconst answer = 42;\n```';
    assert.equal(extractCodeBlock(response), 'const answer = 42;');
  });

  it('extracts the content of a plain fenced block (no language tag)', () => {
    const response = '```\nplain fenced content\n```';
    assert.equal(extractCodeBlock(response), 'plain fenced content');
  });

  it('extracts the first fenced block when prose surrounds it', () => {
    const response = 'Here is the code:\n```js\nexport const x = 1;\n```\nHope that helps!';
    assert.equal(extractCodeBlock(response), 'export const x = 1;');
  });

  it('returns the raw response unchanged when there is no fence (passthrough)', () => {
    const response = 'function add(a, b) { return a + b; }';
    assert.equal(extractCodeBlock(response), response);
  });

  it('returns the raw response when a fence is unterminated', () => {
    const response = '```js\nconst broken = true;';
    assert.equal(extractCodeBlock(response), response);
  });

  it('preserves interior newlines of a multi-line block', () => {
    const response = '```python\nline1\n\nline3\n```';
    assert.equal(extractCodeBlock(response), 'line1\n\nline3');
  });

  it('handles CRLF line endings around the fences', () => {
    const response = '```ts\r\nconst crlf = true;\r\n```';
    assert.equal(extractCodeBlock(response), 'const crlf = true;');
  });

  it('returns empty content for an empty fenced block (boundary)', () => {
    assert.equal(extractCodeBlock('```\n```'), '');
  });

  it('returns the empty string for an empty response (empty input)', () => {
    assert.equal(extractCodeBlock(''), '');
  });
});

describe('gradeExact', () => {
  it('passes on trimmed equality (happy path)', () => {
    assert.equal(gradeExact('  Paris\n', 'Paris'), true);
  });

  it('fails on a different answer', () => {
    assert.equal(gradeExact('London', 'Paris'), false);
  });

  it('is case-sensitive', () => {
    assert.equal(gradeExact('paris', 'Paris'), false);
  });

  it('trims but does not normalize interior whitespace', () => {
    assert.equal(gradeExact('Par is', 'Paris'), false);
  });

  it('passes when both response and expected are empty (empty input)', () => {
    assert.equal(gradeExact('', ''), true);
  });

  it('fails when the response is empty but the expected value is not (boundary)', () => {
    assert.equal(gradeExact('', 'Paris'), false);
  });

  it('passes when the response is only whitespace and the expected value is empty (boundary)', () => {
    assert.equal(gradeExact('   \n\t', ''), true);
  });
});

describe('gradeJsonSchema', () => {
  it('passes when the response equals the expected object (happy path)', () => {
    assert.equal(gradeJsonSchema('{"name":"Ada","age":36}', { name: 'Ada', age: 36 }), true);
  });

  it('passes when the response has extra top-level keys', () => {
    assert.equal(gradeJsonSchema('{"name":"Ada","age":36,"extra":true}', { name: 'Ada' }), true);
  });

  it('fails when an expected key is missing', () => {
    assert.equal(gradeJsonSchema('{"name":"Ada"}', { name: 'Ada', age: 36 }), false);
  });

  it('fails when an expected value differs', () => {
    assert.equal(gradeJsonSchema('{"name":"Grace"}', { name: 'Ada' }), false);
  });

  it('fails on a type mismatch (string "1" vs number 1)', () => {
    assert.equal(gradeJsonSchema('{"count":"1"}', { count: 1 }), false);
  });

  it('matches nested objects as subsets (extra nested keys allowed)', () => {
    const response = '{"user":{"name":"Ada","role":"admin"},"meta":1}';
    assert.equal(gradeJsonSchema(response, { user: { name: 'Ada' } }), true);
  });

  it('fails when a nested expected key is missing', () => {
    assert.equal(gradeJsonSchema('{"user":{"role":"admin"}}', { user: { name: 'Ada' } }), false);
  });

  it('matches null values', () => {
    assert.equal(gradeJsonSchema('{"middleName":null}', { middleName: null }), true);
  });

  it('compares arrays by deep equality (equal arrays pass)', () => {
    assert.equal(gradeJsonSchema('{"tags":["a","b"]}', { tags: ['a', 'b'] }), true);
  });

  it('fails when the response array has an extra element', () => {
    assert.equal(gradeJsonSchema('{"tags":["a","b","c"]}', { tags: ['a', 'b'] }), false);
  });

  it('fails when array order differs', () => {
    assert.equal(gradeJsonSchema('{"tags":["b","a"]}', { tags: ['a', 'b'] }), false);
  });

  it('requires exact equality for objects nested inside arrays (no subset there)', () => {
    // Documents the Ambiguity 11 ruling: arrays are strict-deep-equality
    // islands, so an extra key inside an array element fails.
    assert.equal(
      gradeJsonSchema('{"items":[{"id":1,"extra":true}]}', { items: [{ id: 1 }] }),
      false,
    );
    assert.equal(gradeJsonSchema('{"items":[{"id":1}]}', { items: [{ id: 1 }] }), true);
  });

  it('fails when the response is not JSON', () => {
    assert.equal(gradeJsonSchema('The answer is name=Ada.', { name: 'Ada' }), false);
  });

  it('fails when the response is JSON but not an object', () => {
    assert.equal(gradeJsonSchema('42', { name: 'Ada' }), false);
    assert.equal(gradeJsonSchema('[{"name":"Ada"}]', { name: 'Ada' }), false);
  });

  it('accepts JSON wrapped in a ```json code fence (documented accommodation)', () => {
    const response = 'Sure! Here you go:\n```json\n{"name":"Ada","age":36}\n```';
    assert.equal(gradeJsonSchema(response, { name: 'Ada' }), true);
  });

  it('accepts JSON wrapped in a plain ``` fence', () => {
    assert.equal(gradeJsonSchema('```\n{"ok":true}\n```', { ok: true }), true);
  });

  it('fails when neither the raw response nor the fenced content parses', () => {
    assert.equal(gradeJsonSchema('```json\nnot json at all\n```', { ok: true }), false);
  });

  it('fails on an empty response (empty input)', () => {
    assert.equal(gradeJsonSchema('', { name: 'Ada' }), false);
  });

  it('passes any JSON object against an empty expected object (boundary)', () => {
    assert.equal(gradeJsonSchema('{"anything":1}', {}), true);
    assert.equal(gradeJsonSchema('{}', {}), true);
  });
});

describe('gradeContainsAll', () => {
  it('passes when every expected string appears (happy path)', () => {
    const response = 'The mitochondria is the powerhouse of the cell.';
    assert.equal(gradeContainsAll(response, ['mitochondria', 'powerhouse']), true);
  });

  it('matches case-insensitively in both directions', () => {
    assert.equal(gradeContainsAll('MITOCHONDRIA rules', ['Mitochondria']), true);
    assert.equal(gradeContainsAll('mitochondria rules', ['MITOCHONDRIA']), true);
  });

  it('fails when any expected string is missing', () => {
    assert.equal(gradeContainsAll('The mitochondria is great.', ['mitochondria', 'ribosome']), false);
  });

  it('passes vacuously on an empty expected list (boundary)', () => {
    assert.equal(gradeContainsAll('anything at all', []), true);
    assert.equal(gradeContainsAll('', []), true);
  });

  it('fails on an empty response with a non-empty expected list (empty input)', () => {
    assert.equal(gradeContainsAll('', ['mitochondria']), false);
  });
});

describe('gradeUnitTest', () => {
  const fencedResponse = 'Here is my solution:\n```ts\nexport const add = (a: number, b: number) => a + b;\n```';

  it('delegates the extracted code and test file to the injected runner, passing on true', () => {
    const calls: Array<{ code: string; testFile: string }> = [];
    const fakeRunner: UnitTestRunner = (code, testFile) => {
      calls.push({ code, testFile });
      return true;
    };

    const result = gradeUnitTest(fencedResponse, { testFile: 'data/unit-tests/t053.test.ts' }, fakeRunner);

    assert.equal(result, true);
    assert.equal(calls.length, 1);
    // Extraction happened: the runner sees the fence content, not the prose or fences.
    assert.equal(calls[0].code, 'export const add = (a: number, b: number) => a + b;');
    assert.equal(calls[0].testFile, 'data/unit-tests/t053.test.ts');
  });

  it('fails when the injected runner returns false', () => {
    const alwaysFailingRunner: UnitTestRunner = () => false;
    assert.equal(gradeUnitTest(fencedResponse, { testFile: 'data/unit-tests/t053.test.ts' }, alwaysFailingRunner), false);
  });

  it('passes an unfenced response through to the runner as-is (passthrough boundary)', () => {
    let receivedCode = '';
    const recordingRunner: UnitTestRunner = (code) => {
      receivedCode = code;
      return true;
    };
    gradeUnitTest('export const x = 1;', { testFile: 'f.test.ts' }, recordingRunner);
    assert.equal(receivedCode, 'export const x = 1;');
  });

  it('hands the runner an empty string for an empty response (empty input)', () => {
    let receivedCode = 'sentinel';
    const recordingRunner: UnitTestRunner = (code) => {
      receivedCode = code;
      return false;
    };
    assert.equal(gradeUnitTest('', { testFile: 'f.test.ts' }, recordingRunner), false);
    assert.equal(receivedCode, '');
  });
});

describe('gradeResponse (dispatcher)', () => {
  const neverCalledRunner: UnitTestRunner = () => {
    throw new Error('runner must not be called for non-unit_test tasks');
  };

  const baseTask = { id: 't001', tier: 'easy' as const, prompt: 'irrelevant' };

  it('dispatches exact tasks', () => {
    const task: Task = { ...baseTask, grader: 'exact', expected: 'Paris' };
    assert.equal(gradeResponse(task, ' Paris ', neverCalledRunner), true);
    assert.equal(gradeResponse(task, 'paris', neverCalledRunner), false);
  });

  it('dispatches json_schema tasks', () => {
    const task: Task = { ...baseTask, grader: 'json_schema', expected: { ok: true } };
    assert.equal(gradeResponse(task, '{"ok":true,"extra":1}', neverCalledRunner), true);
    assert.equal(gradeResponse(task, '{"ok":false}', neverCalledRunner), false);
  });

  it('dispatches contains_all tasks', () => {
    const task: Task = { ...baseTask, grader: 'contains_all', expected: ['alpha', 'beta'] };
    assert.equal(gradeResponse(task, 'ALPHA then Beta', neverCalledRunner), true);
    assert.equal(gradeResponse(task, 'alpha only', neverCalledRunner), false);
  });

  it('dispatches unit_test tasks through the injected runner', () => {
    const task: Task = { ...baseTask, grader: 'unit_test', expected: { testFile: 'f.test.ts' } };
    const seen: string[] = [];
    const recordingRunner: UnitTestRunner = (code, testFile) => {
      seen.push(code, testFile);
      return true;
    };
    assert.equal(gradeResponse(task, '```js\nconst y = 2;\n```', recordingRunner), true);
    assert.deepEqual(seen, ['const y = 2;', 'f.test.ts']);

    const failingRunner: UnitTestRunner = () => false;
    assert.equal(gradeResponse(task, 'const y = 2;', failingRunner), false);
  });
});
