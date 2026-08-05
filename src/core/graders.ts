/**
 * The four graders. Pure functions: no I/O, no clock, no network, no logging.
 *
 * Binding semantics (CLAUDE.md): `grade(response: string, expected) → boolean`.
 * - exact         — trimmed, case-sensitive equality with `expected: string`.
 * - json_schema   — response parses as JSON and every key/value in `expected`
 *                   is present and equal (extra keys allowed). See the note on
 *                   gradeJsonSchema: this is NOT real JSON Schema validation.
 * - contains_all  — every string in `expected: string[]` appears in the
 *                   response (case-insensitive).
 * - unit_test     — the response is code; an injected UnitTestRunner executes
 *                   the named test file against it. Injection keeps this module
 *                   pure — the impure runner lives in src/adapters/.
 */

import type { JsonObject, JsonValue, Task, UnitTestRunner } from './types.js';

/**
 * First fenced code block in a response: an opening ``` (optionally followed by
 * a language tag such as ```ts on the same line), a newline, the content, and a
 * closing ```. Tolerates CRLF line endings around the fences. The closing
 * fence's preceding newline is not part of the content.
 */
const fencedCodeBlockPattern = /```[^\n]*\n([\s\S]*?)\r?\n?```/;

/**
 * Extract the content of the first fenced code block (```lang or plain ```)
 * from a model response. If the response contains no complete fence pair
 * (including the unterminated-fence case), the raw response is returned
 * unchanged. Pure.
 */
export function extractCodeBlock(response: string): string {
  const match = fencedCodeBlockPattern.exec(response);
  return match === null ? response : match[1];
}

/** exact: trimmed, case-sensitive equality. Both sides are trimmed. */
export function gradeExact(response: string, expected: string): boolean {
  return response.trim() === expected.trim();
}

function isJsonObject(value: JsonValue): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Strict deep equality over JSON values: primitives by ===, arrays by length
 * plus element-wise deep equality (order matters), objects by identical key
 * sets plus per-key deep equality.
 */
function deepEquals(left: JsonValue, right: JsonValue): boolean {
  if (Array.isArray(left) || Array.isArray(right)) {
    if (!Array.isArray(left) || !Array.isArray(right)) return false;
    if (left.length !== right.length) return false;
    return left.every((element, index) => deepEquals(element, right[index]));
  }
  if (isJsonObject(left) || isJsonObject(right)) {
    if (!isJsonObject(left) || !isJsonObject(right)) return false;
    const leftKeys = Object.keys(left);
    if (leftKeys.length !== Object.keys(right).length) return false;
    return leftKeys.every((key) => key in right && deepEquals(left[key], right[key]));
  }
  return left === right;
}

/**
 * Recursive subset match per Ambiguity 11:
 * - objects: every expected key must be present in the actual value and match
 *   recursively; extra keys in the actual value are allowed at every object
 *   nesting level.
 * - arrays: compared by STRICT deep equality — same length, same order, and
 *   elements exactly equal (so extra keys inside objects nested in arrays are
 *   NOT allowed). This takes the "arrays compared by deep equality" clause
 *   literally; subset matching applies only to objects reached outside arrays.
 * - primitives: strict ===.
 */
function jsonSubsetMatches(expected: JsonValue, actual: JsonValue): boolean {
  if (Array.isArray(expected)) {
    return deepEquals(expected, actual);
  }
  if (isJsonObject(expected)) {
    if (!isJsonObject(actual)) return false;
    return Object.keys(expected).every(
      (key) => key in actual && jsonSubsetMatches(expected[key], actual[key]),
    );
  }
  return expected === actual;
}

/** Returns the parsed JSON value, or undefined if the text is not valid JSON. */
function parseJsonOrUndefined(text: string): JsonValue | undefined {
  try {
    // JSON.parse returns `any`; anything it successfully produces is by
    // construction a JsonValue, so the cast is sound.
    return JSON.parse(text) as JsonValue;
  } catch {
    return undefined;
  }
}

/**
 * json_schema: the response must parse as JSON and satisfy a recursive subset
 * match against `expected` (see jsonSubsetMatches). Despite the grader name,
 * this is NOT real JSON Schema validation — no types, no required/optional,
 * just subset equality.
 *
 * Fence accommodation (deliberate, documented choice): the binding semantics
 * say "response parses as JSON", so the raw response is tried first. Models
 * frequently wrap JSON in a ```json fence, which would fail every such task on
 * formatting alone — so if (and only if) the raw parse fails, the content of
 * the first fenced code block is tried as a pragmatic fallback. A raw response
 * that parses takes precedence; a response with neither parseable raw text nor
 * a parseable fenced block fails.
 */
export function gradeJsonSchema(response: string, expected: JsonObject): boolean {
  let parsed = parseJsonOrUndefined(response);
  if (parsed === undefined) {
    parsed = parseJsonOrUndefined(extractCodeBlock(response));
  }
  if (parsed === undefined) return false;
  return jsonSubsetMatches(expected, parsed);
}

/**
 * contains_all: every expected string appears somewhere in the response,
 * case-insensitively. An empty expected list is vacuously satisfied.
 */
export function gradeContainsAll(response: string, expected: string[]): boolean {
  const haystack = response.toLowerCase();
  return expected.every((needle) => haystack.includes(needle.toLowerCase()));
}

/**
 * unit_test: extracts the code from the response (first fenced block, else the
 * raw response) and delegates execution to the injected runner. The grader
 * itself performs no I/O — purity is preserved by injection; the real runner
 * lives in src/adapters/unit-test-runner.ts.
 */
export function gradeUnitTest(
  response: string,
  expected: { testFile: string },
  runUnitTest: UnitTestRunner,
): boolean {
  return runUnitTest(extractCodeBlock(response), expected.testFile);
}

/**
 * Dispatch a response to the grader named by the task. The unit-test runner is
 * injected by the caller (the boundary); it is only invoked for unit_test
 * tasks.
 */
export function gradeResponse(task: Task, response: string, runUnitTest: UnitTestRunner): boolean {
  switch (task.grader) {
    case 'exact':
      return gradeExact(response, task.expected);
    case 'json_schema':
      return gradeJsonSchema(response, task.expected);
    case 'contains_all':
      return gradeContainsAll(response, task.expected);
    case 'unit_test':
      return gradeUnitTest(response, task.expected, runUnitTest);
    default: {
      // Exhaustiveness guard: the Task union covers every GraderName, so this
      // arm is unreachable unless the union grows without a matching case.
      const unreachable: never = task;
      throw new Error(`Unknown grader on task: ${JSON.stringify(unreachable)}`);
    }
  }
}
