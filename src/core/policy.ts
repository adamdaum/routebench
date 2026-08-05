/**
 * Policy file parsing + validation. Pure: no I/O, no clock, no logging — the
 * boundary reads policies/<name>.yaml from disk and passes its CONTENT in as
 * a string; parsePolicy returns a fully validated Policy or throws
 * PolicyValidationError.
 *
 * Two accepted syntaxes:
 *
 * 1. JSON. When the first non-whitespace character is `{` (or `[`) the whole
 *    content is handed to JSON.parse — JSON is what it is, and re-implementing
 *    it inside the YAML subset would be pointless. The parsed value then goes
 *    through exactly the same validation as YAML content.
 *
 * 2. A minimal hand-rolled YAML subset (Ambiguity 10 ruling: the dependency
 *    allowlist forbids a yaml package). Supported:
 *    - scalars: unquoted strings, single-/double-quoted strings (double quotes
 *      support JSON escape sequences; single quotes take their content
 *      literally, with no escapes), numbers with a leading digit (`42`,
 *      `-1.5`), lowercase booleans `true` / `false`
 *    - nested maps via exactly-2-space indentation steps
 *    - string lists in block form (`- item`), indented 2 spaces under their key
 *    - full-line and trailing `#` comments, blank lines, LF or CRLF endings
 *
 * NOT supported — rejected with a clear error, never silently misparsed:
 * tabs in indentation, flow collections (`[a, b]` / `{a: 1}` — use block lists
 * or JSON), anchors/aliases (`&` / `*`), block scalars (`|` / `>`),
 * multi-document markers (`---`), null scalars (`null` / `~`; the Policy shape
 * has no nullable fields), maps or nested lists inside list items, quoted
 * keys, list items at the same indent as their key, and `key:` with no
 * indented block beneath it. Values that need a reserved leading character
 * must be quoted.
 *
 * Validation decisions (documented per PLAN.md task 7):
 * - `version` is mandatory and must be a non-empty string (quote
 *   numeric-looking versions: `version: "1"`).
 * - BOTH `cascade` and `classifier` sections are REQUIRED: Policy declares
 *   them non-optional and task 23's v1.yaml carries both; optional sections
 *   would only defer the failure to strategy time.
 * - Unknown keys are rejected with a typed error naming the full key path, at
 *   the top level and inside cascade/classifier. Two maps stay open by
 *   design: cascade.structural_check (scalar-valued tuning parameters) and
 *   classifier.thresholds (number-valued thresholds). Empty open maps are
 *   representable only via JSON (`{}`) — in YAML a key with no block is an
 *   error.
 */

import type {
  CascadeSettings,
  ClassifierSettings,
  ConfigId,
  Policy,
  StructuralCheckSettings,
} from './types.js';

/**
 * Thrown for any malformed policy content: YAML-subset syntax errors (which
 * carry a lineNumber) and shape/validation errors (which carry the offending
 * keyPath, e.g. "cascade.ladder[2]").
 */
export class PolicyValidationError extends Error {
  /** Dotted path of the offending key (validation errors), e.g. "classifier.seed". */
  readonly keyPath: string | undefined;
  /** 1-based line number of the offending line (syntax errors). */
  readonly lineNumber: number | undefined;

  constructor(detail: string, location: { keyPath?: string; lineNumber?: number } = {}) {
    const prefix =
      location.lineNumber !== undefined
        ? `policy line ${location.lineNumber}`
        : location.keyPath !== undefined
          ? `policy key "${location.keyPath}"`
          : 'policy';
    super(`${prefix}: ${detail}`);
    this.name = 'PolicyValidationError';
    this.keyPath = location.keyPath;
    this.lineNumber = location.lineNumber;
  }
}

// ---------------------------------------------------------------------------
// YAML-subset parser (syntax only; shape validation happens afterwards)
// ---------------------------------------------------------------------------

type YamlScalar = string | number | boolean;
type YamlValue = YamlScalar | YamlValue[] | { [key: string]: YamlValue };

/** A meaningful line of the file: comments and blank lines already removed. */
interface DataLine {
  indent: number;
  content: string;
  lineNumber: number;
}

const keyAndRestPattern = /^([A-Za-z0-9_.-]+):(.*)$/;
const numberPattern = /^-?\d+(\.\d+)?$/;
const blockScalarPattern = /^[|>][+-]?$/;
const nullScalars = new Set(['null', 'Null', 'NULL', '~']);

/**
 * Assigning "__proto__" on a plain object mutates (or silently drops) the
 * prototype instead of storing data, so it is rejected everywhere a key can
 * come from policy content.
 */
function assertSafeKeyName(key: string, location: { keyPath?: string; lineNumber?: number }): void {
  if (key === '__proto__') {
    throw new PolicyValidationError('the key name "__proto__" is not allowed', location);
  }
}

/** Split into data lines, validating indentation (spaces only, 2-space steps). */
function toDataLines(fileContent: string): DataLine[] {
  const dataLines: DataLine[] = [];
  const rawLines = fileContent.split(/\r?\n/);
  for (let index = 0; index < rawLines.length; index += 1) {
    const lineNumber = index + 1;
    const line = rawLines[index].trimEnd();
    const trimmed = line.trim();
    if (trimmed === '' || trimmed.startsWith('#')) {
      continue;
    }
    const leadingWhitespace = line.match(/^[ \t]*/)?.[0] ?? '';
    if (leadingWhitespace.includes('\t')) {
      throw new PolicyValidationError(
        'tabs are not allowed in indentation (use 2-space steps)',
        { lineNumber },
      );
    }
    const indent = leadingWhitespace.length;
    if (indent % 2 !== 0) {
      throw new PolicyValidationError(
        `indentation must be in 2-space steps (found ${indent} spaces)`,
        { lineNumber },
      );
    }
    dataLines.push({ indent, content: line.slice(indent), lineNumber });
  }
  return dataLines;
}

function assertNothingAfterClosingQuote(after: string, lineNumber: number, note: string): void {
  const trailing = after.trim();
  if (trailing !== '' && !trailing.startsWith('#')) {
    throw new PolicyValidationError(`unexpected content after closing quote${note}`, { lineNumber });
  }
}

/** Double-quoted scalar; JSON escape sequences supported via JSON.parse. */
function parseDoubleQuoted(text: string, lineNumber: number): string {
  let position = 1;
  let closingIndex = -1;
  while (position < text.length) {
    const character = text[position];
    if (character === '\\') {
      position += 2;
      continue;
    }
    if (character === '"') {
      closingIndex = position;
      break;
    }
    position += 1;
  }
  if (closingIndex === -1) {
    throw new PolicyValidationError('unterminated double-quoted string', { lineNumber });
  }
  assertNothingAfterClosingQuote(text.slice(closingIndex + 1), lineNumber, '');
  let parsed: unknown;
  try {
    parsed = JSON.parse(text.slice(0, closingIndex + 1));
  } catch {
    throw new PolicyValidationError('invalid escape sequence in double-quoted string', { lineNumber });
  }
  if (typeof parsed !== 'string') {
    throw new PolicyValidationError('invalid double-quoted string', { lineNumber });
  }
  return parsed;
}

/** Single-quoted scalar; content is literal, no escapes (`''` is not supported). */
function parseSingleQuoted(text: string, lineNumber: number): string {
  const closingIndex = text.indexOf("'", 1);
  if (closingIndex === -1) {
    throw new PolicyValidationError('unterminated single-quoted string', { lineNumber });
  }
  assertNothingAfterClosingQuote(
    text.slice(closingIndex + 1),
    lineNumber,
    " (note: '' escapes are not supported by the YAML subset)",
  );
  return text.slice(1, closingIndex);
}

/** Parse one inline scalar (already trimmed, never empty at the call sites). */
function parseScalar(text: string, lineNumber: number): YamlScalar {
  if (text.startsWith('"')) {
    return parseDoubleQuoted(text, lineNumber);
  }
  if (text.startsWith("'")) {
    return parseSingleQuoted(text, lineNumber);
  }
  const commentStart = text.search(/\s#/);
  const bare = (commentStart === -1 ? text : text.slice(0, commentStart)).trim();
  if (bare === '') {
    throw new PolicyValidationError('missing scalar value', { lineNumber });
  }
  const lead = bare[0];
  if (lead === '[' || lead === '{') {
    throw new PolicyValidationError(
      'flow collections ([a, b] / {a: 1}) are not supported by the YAML subset — use block lists ("- item") or JSON policy content',
      { lineNumber },
    );
  }
  if (lead === '&' || lead === '*') {
    throw new PolicyValidationError(
      'YAML anchors and aliases (& / *) are not supported by the subset (quote the value if it is a literal string)',
      { lineNumber },
    );
  }
  if (blockScalarPattern.test(bare)) {
    throw new PolicyValidationError(
      'block scalars (| / >) are not supported by the YAML subset',
      { lineNumber },
    );
  }
  if (nullScalars.has(bare)) {
    throw new PolicyValidationError(
      'null scalars are not supported (the policy shape has no nullable fields)',
      { lineNumber },
    );
  }
  if (bare === 'true') {
    return true;
  }
  if (bare === 'false') {
    return false;
  }
  if (numberPattern.test(bare)) {
    return Number(bare);
  }
  return bare;
}

function isListItemLine(content: string): boolean {
  return content === '-' || content.startsWith('- ');
}

/** Specific errors for constructs the subset deliberately rejects at line level. */
function rejectUnsupportedLineLead(line: DataLine): void {
  if (line.content === '---') {
    throw new PolicyValidationError(
      'multi-document YAML ("---") is not supported by the subset',
      { lineNumber: line.lineNumber },
    );
  }
  const lead = line.content[0];
  if (lead === '[' || lead === '{') {
    throw new PolicyValidationError(
      'flow collections are not supported by the YAML subset — JSON content must be the entire file (starting at the first non-whitespace character)',
      { lineNumber: line.lineNumber },
    );
  }
  if (lead === '&' || lead === '*') {
    throw new PolicyValidationError(
      'YAML anchors and aliases (& / *) are not supported by the subset',
      { lineNumber: line.lineNumber },
    );
  }
}

interface BlockResult {
  value: YamlValue;
  nextIndex: number;
}

/** Parse the block starting at startIndex; the caller guarantees lines[startIndex].indent === indent. */
function parseBlock(lines: DataLine[], startIndex: number, indent: number): BlockResult {
  if (isListItemLine(lines[startIndex].content)) {
    return parseListBlock(lines, startIndex, indent);
  }
  return parseMapBlock(lines, startIndex, indent);
}

/** A block-form list of scalars (`- item` lines at the same indent). */
function parseListBlock(lines: DataLine[], startIndex: number, indent: number): BlockResult {
  const items: YamlValue[] = [];
  let index = startIndex;
  while (index < lines.length && lines[index].indent === indent && isListItemLine(lines[index].content)) {
    const line = lines[index];
    const itemText = line.content === '-' ? '' : line.content.slice(2).trim();
    if (itemText === '' || itemText.startsWith('#')) {
      throw new PolicyValidationError('list item is missing a value', { lineNumber: line.lineNumber });
    }
    if (isListItemLine(itemText)) {
      throw new PolicyValidationError(
        'nested lists are not supported by the YAML subset',
        { lineNumber: line.lineNumber },
      );
    }
    if (keyAndRestPattern.test(itemText)) {
      throw new PolicyValidationError(
        'maps inside lists are not supported by the YAML subset (list items must be scalars; quote the item if it contains a colon)',
        { lineNumber: line.lineNumber },
      );
    }
    items.push(parseScalar(itemText, line.lineNumber));
    index += 1;
  }
  if (index < lines.length && lines[index].indent > indent) {
    throw new PolicyValidationError(
      'unexpected indentation after a list item (list items cannot have nested blocks)',
      { lineNumber: lines[index].lineNumber },
    );
  }
  return { value: items, nextIndex: index };
}

/** A mapping block (`key: value` / `key:` + indented child block). */
function parseMapBlock(lines: DataLine[], startIndex: number, indent: number): BlockResult {
  const map: { [key: string]: YamlValue } = {};
  let index = startIndex;
  while (index < lines.length) {
    const line = lines[index];
    if (line.indent < indent) {
      break;
    }
    if (line.indent > indent) {
      throw new PolicyValidationError(
        `unexpected indentation (expected ${indent} spaces)`,
        { lineNumber: line.lineNumber },
      );
    }
    if (isListItemLine(line.content)) {
      throw new PolicyValidationError(
        'list item found where a "key: value" mapping entry was expected',
        { lineNumber: line.lineNumber },
      );
    }
    rejectUnsupportedLineLead(line);
    const match = keyAndRestPattern.exec(line.content);
    if (!match) {
      throw new PolicyValidationError(
        'expected "key: value" or "key:" (keys must be unquoted and match [A-Za-z0-9_.-]+)',
        { lineNumber: line.lineNumber },
      );
    }
    const key = match[1];
    const rest = match[2];
    assertSafeKeyName(key, { lineNumber: line.lineNumber });
    if (Object.prototype.hasOwnProperty.call(map, key)) {
      throw new PolicyValidationError(`duplicate key "${key}" in the same map`, { lineNumber: line.lineNumber });
    }
    if (rest !== '' && !rest.startsWith(' ')) {
      throw new PolicyValidationError(`missing space after ":" in "${key}:..."`, { lineNumber: line.lineNumber });
    }
    const inlineValue = rest.trim();
    if (inlineValue === '' || inlineValue.startsWith('#')) {
      const childIndex = index + 1;
      const child = childIndex < lines.length ? lines[childIndex] : undefined;
      if (child === undefined || child.indent <= indent) {
        throw new PolicyValidationError(
          `key "${key}" has no value (expected an inline scalar, or a block indented 2 spaces beneath it)`,
          { lineNumber: line.lineNumber },
        );
      }
      if (child.indent !== indent + 2) {
        throw new PolicyValidationError(
          `the block under "${key}" must be indented exactly 2 spaces deeper`,
          { lineNumber: child.lineNumber },
        );
      }
      const block = parseBlock(lines, childIndex, indent + 2);
      map[key] = block.value;
      index = block.nextIndex;
    } else {
      map[key] = parseScalar(inlineValue, line.lineNumber);
      index += 1;
    }
  }
  return { value: map, nextIndex: index };
}

/** Parse YAML-subset content into a plain value; shape is validated separately. */
function parseYamlSubset(fileContent: string): YamlValue {
  const lines = toDataLines(fileContent);
  if (lines.length === 0) {
    throw new PolicyValidationError('policy content is empty (no data lines found)');
  }
  if (lines[0].indent !== 0) {
    throw new PolicyValidationError('top-level content must not be indented', {
      lineNumber: lines[0].lineNumber,
    });
  }
  const block = parseBlock(lines, 0, 0);
  if (block.nextIndex < lines.length) {
    throw new PolicyValidationError(
      'mixed list and mapping content at the same indentation level',
      { lineNumber: lines[block.nextIndex].lineNumber },
    );
  }
  return block.value;
}

function parseJson(trimmedContent: string): unknown {
  try {
    return JSON.parse(trimmedContent);
  } catch (cause) {
    const reason = cause instanceof Error ? cause.message : String(cause);
    throw new PolicyValidationError(`invalid JSON: ${reason}`);
  }
}

// ---------------------------------------------------------------------------
// Shape validation (shared by the YAML and JSON parse routes)
// ---------------------------------------------------------------------------

const validConfigIds: readonly ConfigId[] = ['nano', 'mini', 'mini-hi', 'full', 'full-hi'];

function isConfigId(value: unknown): value is ConfigId {
  return typeof value === 'string' && (validConfigIds as readonly string[]).includes(value);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function describeType(value: unknown): string {
  if (value === null) {
    return 'null';
  }
  if (Array.isArray(value)) {
    return 'array';
  }
  return typeof value;
}

function joinPath(parentPath: string, key: string): string {
  return parentPath === '' ? key : `${parentPath}.${key}`;
}

function requireKey(record: Record<string, unknown>, key: string, parentPath: string): unknown {
  if (!Object.prototype.hasOwnProperty.call(record, key)) {
    throw new PolicyValidationError('missing required key', { keyPath: joinPath(parentPath, key) });
  }
  return record[key];
}

function rejectUnknownKeys(
  record: Record<string, unknown>,
  allowedKeys: readonly string[],
  parentPath: string,
): void {
  for (const key of Object.keys(record)) {
    if (!allowedKeys.includes(key)) {
      throw new PolicyValidationError(
        `unknown key (allowed here: ${allowedKeys.join(', ')})`,
        { keyPath: joinPath(parentPath, key) },
      );
    }
  }
}

function validateVersion(value: unknown): string {
  if (typeof value !== 'string') {
    throw new PolicyValidationError(
      `must be a string such as "v1" (got ${describeType(value)}; quote numeric-looking versions)`,
      { keyPath: 'version' },
    );
  }
  if (value.trim() === '') {
    throw new PolicyValidationError('must be a non-empty string', { keyPath: 'version' });
  }
  return value;
}

function validateLadder(value: unknown, path: string): ConfigId[] {
  if (!Array.isArray(value)) {
    throw new PolicyValidationError(
      `must be a list of config ids (got ${describeType(value)})`,
      { keyPath: path },
    );
  }
  const items: readonly unknown[] = value;
  if (items.length === 0) {
    throw new PolicyValidationError('must not be empty', { keyPath: path });
  }
  const ladder: ConfigId[] = [];
  const seenConfigIds = new Set<ConfigId>();
  for (let index = 0; index < items.length; index += 1) {
    const item = items[index];
    const itemPath = `${path}[${index}]`;
    if (!isConfigId(item)) {
      throw new PolicyValidationError(
        `must be one of ${validConfigIds.join(', ')} (got ${JSON.stringify(item)})`,
        { keyPath: itemPath },
      );
    }
    if (seenConfigIds.has(item)) {
      throw new PolicyValidationError(
        `duplicate config "${item}" (already listed earlier in the ladder)`,
        { keyPath: itemPath },
      );
    }
    seenConfigIds.add(item);
    ladder.push(item);
  }
  return ladder;
}

function validateStructuralCheck(value: unknown, path: string): StructuralCheckSettings {
  if (!isPlainObject(value)) {
    throw new PolicyValidationError(
      `must be a map of scalar check parameters (got ${describeType(value)})`,
      { keyPath: path },
    );
  }
  const settings: StructuralCheckSettings = {};
  for (const [parameterName, parameterValue] of Object.entries(value)) {
    const parameterPath = joinPath(path, parameterName);
    assertSafeKeyName(parameterName, { keyPath: parameterPath });
    if (
      typeof parameterValue !== 'string' &&
      typeof parameterValue !== 'number' &&
      typeof parameterValue !== 'boolean'
    ) {
      throw new PolicyValidationError(
        `must be a scalar (string, number, or boolean; got ${describeType(parameterValue)})`,
        { keyPath: parameterPath },
      );
    }
    settings[parameterName] = parameterValue;
  }
  const minLength = settings['min_length'];
  if (
    minLength !== undefined &&
    (typeof minLength !== 'number' || !Number.isFinite(minLength) || minLength < 0)
  ) {
    throw new PolicyValidationError(
      `must be a non-negative number (got ${JSON.stringify(minLength)})`,
      { keyPath: joinPath(path, 'min_length') },
    );
  }
  return settings;
}

function validateCascade(value: unknown): CascadeSettings {
  const path = 'cascade';
  if (!isPlainObject(value)) {
    throw new PolicyValidationError(
      `must be a map with "ladder" and "structural_check" (got ${describeType(value)})`,
      { keyPath: path },
    );
  }
  rejectUnknownKeys(value, ['ladder', 'structural_check'], path);
  return {
    ladder: validateLadder(requireKey(value, 'ladder', path), joinPath(path, 'ladder')),
    structural_check: validateStructuralCheck(
      requireKey(value, 'structural_check', path),
      joinPath(path, 'structural_check'),
    ),
  };
}

function validateThresholds(value: unknown, path: string): Record<string, number> {
  if (!isPlainObject(value)) {
    throw new PolicyValidationError(
      `must be a map of numeric thresholds (got ${describeType(value)})`,
      { keyPath: path },
    );
  }
  const thresholds: Record<string, number> = {};
  for (const [thresholdName, thresholdValue] of Object.entries(value)) {
    const thresholdPath = joinPath(path, thresholdName);
    assertSafeKeyName(thresholdName, { keyPath: thresholdPath });
    if (typeof thresholdValue !== 'number' || !Number.isFinite(thresholdValue)) {
      throw new PolicyValidationError(
        `must be a number (got ${describeType(thresholdValue)})`,
        { keyPath: thresholdPath },
      );
    }
    thresholds[thresholdName] = thresholdValue;
  }
  return thresholds;
}

function validateClassifier(value: unknown): ClassifierSettings {
  const path = 'classifier';
  if (!isPlainObject(value)) {
    throw new PolicyValidationError(
      `must be a map with "seed", "train_split", and "thresholds" (got ${describeType(value)})`,
      { keyPath: path },
    );
  }
  rejectUnknownKeys(value, ['seed', 'train_split', 'thresholds'], path);
  const seedValue = requireKey(value, 'seed', path);
  if (typeof seedValue !== 'number' || !Number.isInteger(seedValue)) {
    throw new PolicyValidationError(
      `must be an integer (got ${JSON.stringify(seedValue)})`,
      { keyPath: joinPath(path, 'seed') },
    );
  }
  const trainSplitValue = requireKey(value, 'train_split', path);
  if (
    typeof trainSplitValue !== 'number' ||
    !Number.isFinite(trainSplitValue) ||
    trainSplitValue <= 0 ||
    trainSplitValue >= 1
  ) {
    throw new PolicyValidationError(
      `must be a number strictly between 0 and 1 (got ${JSON.stringify(trainSplitValue)})`,
      { keyPath: joinPath(path, 'train_split') },
    );
  }
  return {
    seed: seedValue,
    train_split: trainSplitValue,
    thresholds: validateThresholds(requireKey(value, 'thresholds', path), joinPath(path, 'thresholds')),
  };
}

function validatePolicy(root: unknown): Policy {
  if (!isPlainObject(root)) {
    throw new PolicyValidationError(
      `policy content must be a map of settings at the top level (got ${describeType(root)})`,
    );
  }
  rejectUnknownKeys(root, ['version', 'cascade', 'classifier'], '');
  return {
    version: validateVersion(requireKey(root, 'version', '')),
    cascade: validateCascade(requireKey(root, 'cascade', '')),
    classifier: validateClassifier(requireKey(root, 'classifier', '')),
  };
}

/**
 * Parse policy file content (YAML subset or JSON — see the module doc) and
 * validate it into a Policy. Throws PolicyValidationError on any syntax or
 * shape problem.
 */
export function parsePolicy(fileContent: string): Policy {
  const trimmed = fileContent.trim();
  if (trimmed === '') {
    throw new PolicyValidationError('policy content is empty');
  }
  const raw =
    trimmed.startsWith('{') || trimmed.startsWith('[')
      ? parseJson(trimmed)
      : parseYamlSubset(fileContent);
  return validatePolicy(raw);
}
