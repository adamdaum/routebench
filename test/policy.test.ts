import { strict as assert } from 'node:assert';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';

import { parsePolicy, PolicyValidationError } from '../src/core/policy.js';

/**
 * Canonical v1-shaped YAML policy exercising the whole supported subset:
 * comments (full-line and trailing), blank lines, nested maps, a block list,
 * and string / number / boolean scalar typing.
 */
const validYaml = [
  '# Routebench routing policy (canonical v1 shape)',
  '',
  'version: v1',
  '',
  'cascade: # settings for the ladder walk',
  '  ladder:',
  '    - nano',
  '    - mini',
  '    - full',
  '  structural_check:',
  '    min_length: 20 # trailing comments are stripped',
  '    require_code_fence: false',
  '',
  'classifier:',
  '  seed: 42',
  '  train_split: 0.5',
  '  thresholds:',
  '    prompt_length_hard: 400',
  '    code_signal: -1.5',
  '',
].join('\n');

const validPolicy = {
  version: 'v1',
  cascade: {
    ladder: ['nano', 'mini', 'full'],
    structural_check: { min_length: 20, require_code_fence: false },
  },
  classifier: {
    seed: 42,
    train_split: 0.5,
    thresholds: { prompt_length_hard: 400, code_signal: -1.5 },
  },
};

/** The canonical YAML with its version scalar replaced verbatim. */
function yamlWithVersion(versionScalar: string): string {
  return validYaml.replace('version: v1', `version: ${versionScalar}`);
}

/** JSON policy content built from the valid baseline with top-level overrides (undefined removes the key). */
function jsonPolicy(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({ ...validPolicy, ...overrides });
}

function jsonCascade(overrides: Record<string, unknown>): string {
  return jsonPolicy({ cascade: { ...validPolicy.cascade, ...overrides } });
}

function jsonClassifier(overrides: Record<string, unknown>): string {
  return jsonPolicy({ classifier: { ...validPolicy.classifier, ...overrides } });
}

/** Assert parsePolicy throws a PolicyValidationError matching the expectations. */
function assertPolicyThrows(
  content: string,
  messagePattern: RegExp,
  expectations: { keyPath?: string; lineNumber?: number } = {},
): void {
  assert.throws(
    () => parsePolicy(content),
    (error: unknown) => {
      assert.ok(
        error instanceof PolicyValidationError,
        `expected PolicyValidationError, got ${String(error)}`,
      );
      assert.equal(error.name, 'PolicyValidationError');
      assert.match(error.message, messagePattern);
      if ('keyPath' in expectations) {
        assert.equal(error.keyPath, expectations.keyPath);
      }
      if ('lineNumber' in expectations) {
        assert.equal(error.lineNumber, expectations.lineNumber);
      }
      return true;
    },
  );
}

describe('parsePolicy — happy path', () => {
  it('parses a full v1-shaped YAML policy to the exact Policy object', () => {
    assert.deepEqual(parsePolicy(validYaml), validPolicy);
  });

  it('accepts JSON content (JSON is what it is) and produces the identical Policy', () => {
    assert.deepEqual(parsePolicy(jsonPolicy()), validPolicy);
  });

  it('parses CRLF line endings identically to LF', () => {
    assert.deepEqual(parsePolicy(validYaml.replaceAll('\n', '\r\n')), validPolicy);
  });

  it('accepts the full five-config ladder and a single-config ladder', () => {
    const fullLadder = ['nano', 'mini', 'mini-hi', 'full', 'full-hi'];
    assert.deepEqual(parsePolicy(jsonCascade({ ladder: fullLadder })).cascade.ladder, fullLadder);
    assert.deepEqual(parsePolicy(jsonCascade({ ladder: ['mini'] })).cascade.ladder, ['mini']);
  });

  it('accepts train_split values just inside the (0, 1) bounds', () => {
    assert.equal(parsePolicy(jsonClassifier({ train_split: 0.001 })).classifier.train_split, 0.001);
    assert.equal(parsePolicy(jsonClassifier({ train_split: 0.999 })).classifier.train_split, 0.999);
  });

  it('accepts min_length 0 (boundary) and empty open maps via JSON', () => {
    const zeroMinLength = parsePolicy(jsonCascade({ structural_check: { min_length: 0 } }));
    assert.equal(zeroMinLength.cascade.structural_check.min_length, 0);
    const emptyOpenMaps = parsePolicy(
      jsonPolicy({
        cascade: { ...validPolicy.cascade, structural_check: {} },
        classifier: { ...validPolicy.classifier, thresholds: {} },
      }),
    );
    assert.deepEqual(emptyOpenMaps.cascade.structural_check, {});
    assert.deepEqual(emptyOpenMaps.classifier.thresholds, {});
  });
});

describe('parsePolicy — empty and malformed input', () => {
  it('rejects an empty string', () => {
    assertPolicyThrows('', /empty/);
  });

  it('rejects whitespace-only content', () => {
    assertPolicyThrows('   \n \n\t\n', /empty/);
  });

  it('rejects comments-and-blank-lines-only content', () => {
    assertPolicyThrows('# only a comment\n\n  # another\n', /empty/);
  });

  it('rejects invalid JSON with a JSON error (content starting with "{")', () => {
    assertPolicyThrows('{"version": "v1",}', /invalid JSON/);
  });

  it('rejects a JSON array at the top level', () => {
    assertPolicyThrows('["v1"]', /must be a map of settings at the top level/);
  });

  it('rejects a top-level YAML list', () => {
    assertPolicyThrows('- nano\n- mini', /must be a map of settings at the top level/);
  });
});

describe('parsePolicy — version field', () => {
  it('rejects a missing version', () => {
    assertPolicyThrows(jsonPolicy({ version: undefined }), /missing required key/, {
      keyPath: 'version',
    });
  });

  it('rejects a blank version', () => {
    assertPolicyThrows(jsonPolicy({ version: '   ' }), /non-empty/, { keyPath: 'version' });
  });

  it('rejects a non-string version (JSON number)', () => {
    assertPolicyThrows(jsonPolicy({ version: 1 }), /must be a string/, { keyPath: 'version' });
  });

  it('rejects an unquoted numeric version in YAML (typed as a number)', () => {
    assertPolicyThrows(yamlWithVersion('2'), /must be a string/, { keyPath: 'version' });
  });

  it('rejects a boolean version in YAML (typed as a boolean)', () => {
    assertPolicyThrows(yamlWithVersion('true'), /must be a string/, { keyPath: 'version' });
  });
});

describe('parsePolicy — unknown keys rejected with the key path', () => {
  it('rejects an unknown top-level key', () => {
    assertPolicyThrows(jsonPolicy({ retries: 3 }), /unknown key/, { keyPath: 'retries' });
  });

  it('rejects an unknown key nested in cascade', () => {
    assertPolicyThrows(jsonCascade({ max_hops: 2 }), /unknown key/, { keyPath: 'cascade.max_hops' });
  });

  it('rejects an unknown key nested in classifier', () => {
    assertPolicyThrows(jsonClassifier({ mode: 'fast' }), /unknown key/, {
      keyPath: 'classifier.mode',
    });
  });
});

describe('parsePolicy — cascade section (mandatory)', () => {
  it('rejects a missing cascade section', () => {
    assertPolicyThrows(jsonPolicy({ cascade: undefined }), /missing required key/, {
      keyPath: 'cascade',
    });
  });

  it('rejects a non-map cascade section', () => {
    assertPolicyThrows(jsonPolicy({ cascade: 'aggressive' }), /must be a map/, {
      keyPath: 'cascade',
    });
  });

  it('rejects a missing ladder', () => {
    assertPolicyThrows(jsonCascade({ ladder: undefined }), /missing required key/, {
      keyPath: 'cascade.ladder',
    });
  });

  it('rejects a non-list ladder', () => {
    assertPolicyThrows(jsonCascade({ ladder: 'nano' }), /must be a list of config ids/, {
      keyPath: 'cascade.ladder',
    });
  });

  it('rejects an empty ladder', () => {
    assertPolicyThrows(jsonCascade({ ladder: [] }), /must not be empty/, {
      keyPath: 'cascade.ladder',
    });
  });

  it('rejects an unknown config id in the ladder, naming the index', () => {
    assertPolicyThrows(
      jsonCascade({ ladder: ['nano', 'gpt-6'] }),
      /must be one of nano, mini, mini-hi, full, full-hi/,
      { keyPath: 'cascade.ladder[1]' },
    );
  });

  it('rejects a non-string ladder entry', () => {
    assertPolicyThrows(jsonCascade({ ladder: ['nano', 5] }), /must be one of/, {
      keyPath: 'cascade.ladder[1]',
    });
  });

  it('rejects duplicate ladder configs', () => {
    assertPolicyThrows(jsonCascade({ ladder: ['nano', 'mini', 'nano'] }), /duplicate config "nano"/, {
      keyPath: 'cascade.ladder[2]',
    });
  });

  it('rejects a missing structural_check', () => {
    assertPolicyThrows(jsonCascade({ structural_check: undefined }), /missing required key/, {
      keyPath: 'cascade.structural_check',
    });
  });

  it('rejects a non-map structural_check', () => {
    assertPolicyThrows(jsonCascade({ structural_check: 'strict' }), /must be a map of scalar/, {
      keyPath: 'cascade.structural_check',
    });
  });

  it('rejects a non-scalar structural_check parameter', () => {
    assertPolicyThrows(
      jsonCascade({ structural_check: { nested: { a: 1 } } }),
      /must be a scalar/,
      { keyPath: 'cascade.structural_check.nested' },
    );
  });

  it('rejects a null structural_check parameter (JSON)', () => {
    assertPolicyThrows(
      jsonCascade({ structural_check: { min_length: null } }),
      /must be a scalar/,
      { keyPath: 'cascade.structural_check.min_length' },
    );
  });

  it('rejects a non-numeric min_length', () => {
    assertPolicyThrows(
      jsonCascade({ structural_check: { min_length: 'long' } }),
      /non-negative number/,
      { keyPath: 'cascade.structural_check.min_length' },
    );
  });

  it('rejects a negative min_length', () => {
    assertPolicyThrows(
      jsonCascade({ structural_check: { min_length: -1 } }),
      /non-negative number/,
      { keyPath: 'cascade.structural_check.min_length' },
    );
  });
});

describe('parsePolicy — classifier section (mandatory)', () => {
  it('rejects a missing classifier section', () => {
    assertPolicyThrows(jsonPolicy({ classifier: undefined }), /missing required key/, {
      keyPath: 'classifier',
    });
  });

  it('rejects a non-map classifier section', () => {
    assertPolicyThrows(jsonPolicy({ classifier: 7 }), /must be a map/, { keyPath: 'classifier' });
  });

  it('rejects a missing seed', () => {
    assertPolicyThrows(jsonClassifier({ seed: undefined }), /missing required key/, {
      keyPath: 'classifier.seed',
    });
  });

  it('rejects a non-integer seed', () => {
    assertPolicyThrows(jsonClassifier({ seed: 4.5 }), /must be an integer/, {
      keyPath: 'classifier.seed',
    });
  });

  it('rejects a string seed', () => {
    assertPolicyThrows(jsonClassifier({ seed: '42' }), /must be an integer/, {
      keyPath: 'classifier.seed',
    });
  });

  it('rejects a missing train_split', () => {
    assertPolicyThrows(jsonClassifier({ train_split: undefined }), /missing required key/, {
      keyPath: 'classifier.train_split',
    });
  });

  it('rejects train_split at and outside the (0, 1) bounds', () => {
    for (const outOfBounds of [0, 1, -0.25, 1.5]) {
      assertPolicyThrows(
        jsonClassifier({ train_split: outOfBounds }),
        /strictly between 0 and 1/,
        { keyPath: 'classifier.train_split' },
      );
    }
  });

  it('rejects a non-numeric train_split', () => {
    assertPolicyThrows(jsonClassifier({ train_split: 'half' }), /strictly between 0 and 1/, {
      keyPath: 'classifier.train_split',
    });
  });

  it('rejects missing thresholds', () => {
    assertPolicyThrows(jsonClassifier({ thresholds: undefined }), /missing required key/, {
      keyPath: 'classifier.thresholds',
    });
  });

  it('rejects non-map thresholds', () => {
    assertPolicyThrows(jsonClassifier({ thresholds: 'high' }), /map of numeric thresholds/, {
      keyPath: 'classifier.thresholds',
    });
  });

  it('rejects a non-numeric threshold value, naming the threshold', () => {
    assertPolicyThrows(
      jsonClassifier({ thresholds: { code_signal: 'high' } }),
      /must be a number/,
      { keyPath: 'classifier.thresholds.code_signal' },
    );
  });

  it('rejects "__proto__" as a threshold name', () => {
    const content = jsonClassifier({ thresholds: { safe: 1 } }).replace('"safe"', '"__proto__"');
    assertPolicyThrows(content, /"__proto__" is not allowed/, {
      keyPath: 'classifier.thresholds.__proto__',
    });
  });
});

describe('YAML subset — scalar typing and quoting', () => {
  it('keeps a "#" inside a double-quoted string (not a comment)', () => {
    assert.equal(parsePolicy(yamlWithVersion('"v2 # kept"')).version, 'v2 # kept');
  });

  it('parses single-quoted strings literally', () => {
    assert.equal(parsePolicy(yamlWithVersion("'v three'")).version, 'v three');
  });

  it('decodes JSON escape sequences in double-quoted strings', () => {
    assert.equal(parsePolicy(yamlWithVersion('"line\\nbreak"')).version, 'line\nbreak');
  });

  it('keeps an unquoted "#" with no preceding space (not a comment)', () => {
    assert.equal(parsePolicy(yamlWithVersion('v#1')).version, 'v#1');
  });

  it('types unquoted booleans and numbers (ints, floats, negatives)', () => {
    const parsed = parsePolicy(validYaml);
    assert.equal(parsed.cascade.structural_check.require_code_fence, false);
    assert.equal(parsed.cascade.structural_check.min_length, 20);
    assert.equal(parsed.classifier.train_split, 0.5);
    assert.equal(parsed.classifier.thresholds.code_signal, -1.5);
  });

  it('rejects an unterminated double-quoted string', () => {
    assertPolicyThrows(yamlWithVersion('"v1'), /unterminated double-quoted/, { lineNumber: 3 });
  });

  it('rejects content after a closing quote', () => {
    assertPolicyThrows(yamlWithVersion('"v1" extra'), /after closing quote/, { lineNumber: 3 });
  });

  it("rejects the single-quote '' escape (content after closing quote)", () => {
    assertPolicyThrows(yamlWithVersion("'it''s'"), /after closing quote/, { lineNumber: 3 });
  });

  it('rejects null scalars (null and ~)', () => {
    assertPolicyThrows(yamlWithVersion('null'), /null scalars are not supported/, { lineNumber: 3 });
    assertPolicyThrows(yamlWithVersion('~'), /null scalars are not supported/, { lineNumber: 3 });
  });
});

describe('YAML subset — indentation errors', () => {
  it('rejects tabs in indentation', () => {
    assertPolicyThrows('cascade:\n\tladder: x', /tabs are not allowed in indentation/, {
      lineNumber: 2,
    });
  });

  it('rejects odd (non-2-space-step) indentation', () => {
    assertPolicyThrows('cascade:\n   ladder: x', /2-space steps/, { lineNumber: 2 });
  });

  it('rejects unexpected extra indentation after a scalar entry', () => {
    assertPolicyThrows('version: v1\n  stray: 2', /unexpected indentation/, { lineNumber: 2 });
  });

  it('rejects a child block indented more than 2 spaces deeper', () => {
    assertPolicyThrows('cascade:\n    ladder: x', /exactly 2 spaces deeper/, { lineNumber: 2 });
  });

  it('rejects indented top-level content', () => {
    assertPolicyThrows('  version: v1', /must not be indented/, { lineNumber: 1 });
  });

  it('rejects a key with no value and no indented block', () => {
    assertPolicyThrows('version: v1\ncascade:', /has no value/, { lineNumber: 2 });
  });

  it('rejects list items at the same indent as their key (subset requires +2)', () => {
    assertPolicyThrows('cascade:\n  ladder:\n  - nano', /has no value/, { lineNumber: 2 });
  });
});

describe('YAML subset — unsupported constructs rejected clearly', () => {
  it('rejects inline flow lists', () => {
    assertPolicyThrows('cascade:\n  ladder: [nano, mini]', /flow collections/, { lineNumber: 2 });
  });

  it('rejects inline flow maps', () => {
    assertPolicyThrows('cascade: { ladder: x }', /flow collections/, { lineNumber: 1 });
  });

  it('rejects anchors and aliases', () => {
    assertPolicyThrows('version: &v v1', /anchors and aliases/, { lineNumber: 1 });
    assertPolicyThrows('version: *v', /anchors and aliases/, { lineNumber: 1 });
  });

  it('rejects block scalars', () => {
    assertPolicyThrows('version: |', /block scalars/, { lineNumber: 1 });
    assertPolicyThrows('version: >-', /block scalars/, { lineNumber: 1 });
  });

  it('rejects multi-document markers', () => {
    assertPolicyThrows('---\nversion: v1', /multi-document/, { lineNumber: 1 });
  });

  it('rejects maps inside list items', () => {
    assertPolicyThrows('cascade:\n  ladder:\n    - id: nano', /maps inside lists/, {
      lineNumber: 3,
    });
  });

  it('rejects nested lists', () => {
    assertPolicyThrows('cascade:\n  ladder:\n    - - nano', /nested lists/, { lineNumber: 3 });
  });

  it('rejects a list item with no value', () => {
    assertPolicyThrows('cascade:\n  ladder:\n    -', /missing a value/, { lineNumber: 3 });
  });

  it('rejects duplicate keys in the same map', () => {
    assertPolicyThrows('version: v1\nversion: v2', /duplicate key "version"/, { lineNumber: 2 });
  });

  it('rejects a missing space after the colon', () => {
    assertPolicyThrows('version:v1', /missing space after ":"/, { lineNumber: 1 });
  });

  it('rejects lines that are not "key: value" entries', () => {
    assertPolicyThrows('just a bare scalar line', /expected "key: value"/, { lineNumber: 1 });
  });

  it('rejects a list item where a mapping entry was expected', () => {
    assertPolicyThrows('version: v1\n- nano', /list item found where/, { lineNumber: 2 });
  });

  it('rejects mixed list and mapping content at the same level', () => {
    assertPolicyThrows('- nano\nversion: v1', /mixed list and mapping/, { lineNumber: 2 });
  });

  it('rejects a "__proto__" key in YAML maps', () => {
    assertPolicyThrows('__proto__: v1', /"__proto__" is not allowed/, { lineNumber: 1 });
  });
});

describe('policies/v1.yaml (the real file)', () => {
  const realPolicyContent = readFileSync(new URL('../policies/v1.yaml', import.meta.url), 'utf8');

  it('parses through parsePolicy with version "v1"', () => {
    const policy = parsePolicy(realPolicyContent);
    assert.equal(policy.version, 'v1');
  });

  it('carries the nano → mini → full cascade ladder', () => {
    assert.deepEqual(parsePolicy(realPolicyContent).cascade.ladder, ['nano', 'mini', 'full']);
  });

  it('sets structural_check.min_length (any non-empty response passes)', () => {
    const { structural_check: structuralCheck } = parsePolicy(realPolicyContent).cascade;
    assert.equal(structuralCheck.min_length, 1);
  });

  it('carries the classifier seed, train_split, and band thresholds exactly', () => {
    const { classifier } = parsePolicy(realPolicyContent);
    assert.equal(classifier.seed, 42);
    assert.equal(classifier.train_split, 0.5);
    assert.deepEqual(classifier.thresholds, { easy_max: 2, hard_min: 5 });
  });

  it('satisfies easy_max < hard_min (the classifier strategy requires it)', () => {
    const { thresholds } = parsePolicy(realPolicyContent).classifier;
    assert.ok(
      thresholds.easy_max < thresholds.hard_min,
      `expected easy_max (${thresholds.easy_max}) < hard_min (${thresholds.hard_min})`,
    );
  });
});

describe('PolicyValidationError', () => {
  it('is an Error with name, keyPath, and lineNumber exposed', () => {
    const error = new PolicyValidationError('detail here', { keyPath: 'cascade.ladder' });
    assert.ok(error instanceof Error);
    assert.equal(error.name, 'PolicyValidationError');
    assert.equal(error.keyPath, 'cascade.ladder');
    assert.equal(error.lineNumber, undefined);
    assert.equal(error.message, 'policy key "cascade.ladder": detail here');
  });

  it('prefixes syntax errors with the line number', () => {
    const error = new PolicyValidationError('detail here', { lineNumber: 7 });
    assert.equal(error.message, 'policy line 7: detail here');
    assert.equal(error.lineNumber, 7);
  });
});
