import { strict as assert } from 'node:assert';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  AdapterError,
  buildChatRequest,
  completeTask,
  computeCostUsd,
  ConfigsValidationError,
  createAzureOpenAIClient,
  MAX_ATTEMPTS,
  MissingEnvironmentError,
  parseConfigsFile,
  parsePricesFile,
  PricesValidationError,
  readConfigsFile,
  readPricesFile,
  RETRY_DELAYS_MS,
} from '../src/adapters/openai.js';
import type {
  ChatClient,
  ChatRequest,
  ChatResult,
  CompleteTaskParams,
  ConfigsFile,
  PricesFile,
  SentReasoningEffort,
} from '../src/adapters/openai.js';
import type { ConfigId } from '../src/core/types.js';

// ---------------------------------------------------------------------------
// Fixtures + helpers (no network anywhere — the client is always a fake)
// ---------------------------------------------------------------------------

/** Valid configs.json content mirroring the real data file. */
function validConfigsObject(): ConfigsFile {
  return {
    api_version: '2025-01-01-preview',
    configs: {
      nano: { deployment: 'gpt-5-nano', reasoning_effort: 'none' },
      mini: { deployment: 'gpt-5-mini', reasoning_effort: 'none' },
      'mini-hi': { deployment: 'gpt-5-mini', reasoning_effort: 'medium' },
      full: { deployment: 'gpt-5', reasoning_effort: 'low' },
      'full-hi': { deployment: 'gpt-5', reasoning_effort: 'high' },
    },
  };
}

/** Valid prices.json content mirroring the real data file's placeholder rates. */
function validPricesObject(): PricesFile {
  return {
    nano: { in_per_1m: 0.05, out_per_1m: 0.4 },
    mini: { in_per_1m: 0.25, out_per_1m: 2.0 },
    'mini-hi': { in_per_1m: 0.25, out_per_1m: 2.0 },
    full: { in_per_1m: 1.25, out_per_1m: 10.0 },
    'full-hi': { in_per_1m: 1.25, out_per_1m: 10.0 },
  };
}

/**
 * Mutable untyped JSON for negative-shape tests. `any` is justified here:
 * the mutations deliberately violate the typed file shapes.
 */
type MutableJson = Record<string, any>;

/** Valid configs content with an optional shape-breaking mutation applied. */
function configsContent(mutate: (raw: MutableJson) => void = () => {}): string {
  const raw = validConfigsObject() as unknown as MutableJson;
  mutate(raw);
  return JSON.stringify(raw);
}

/** Valid prices content with an optional shape-breaking mutation applied. */
function pricesContent(mutate: (raw: MutableJson) => void = () => {}): string {
  const raw = validPricesObject() as unknown as MutableJson;
  mutate(raw);
  return JSON.stringify(raw);
}

function assertConfigsError(content: string, messagePattern: RegExp): void {
  assert.throws(
    () => parseConfigsFile(content),
    (error: unknown) => {
      assert.ok(
        error instanceof ConfigsValidationError,
        `expected ConfigsValidationError, got ${String(error)}`,
      );
      assert.equal(error.name, 'ConfigsValidationError');
      assert.match(error.message, messagePattern);
      return true;
    },
  );
}

function assertPricesError(content: string, messagePattern: RegExp): void {
  assert.throws(
    () => parsePricesFile(content),
    (error: unknown) => {
      assert.ok(
        error instanceof PricesValidationError,
        `expected PricesValidationError, got ${String(error)}`,
      );
      assert.equal(error.name, 'PricesValidationError');
      assert.match(error.message, messagePattern);
      return true;
    },
  );
}

/** A ChatResult with overrides applied. */
function chatResult(overrides: Partial<ChatResult> = {}): ChatResult {
  return { content: 'Paris', promptTokens: 812, completionTokens: 214, ...overrides };
}

interface FakeChatClient extends ChatClient {
  /** Every request received, in order — one per attempt. */
  readonly requests: ChatRequest[];
}

/**
 * A scripted fake client: rejects the first `failures` attempts (with
 * distinguishable errors "transient failure 1", "transient failure 2", …),
 * then resolves `result` forever. Omitting `result` makes EVERY attempt fail.
 */
function createFakeChatClient(
  options: { failures?: number; result?: ChatResult } = {},
): FakeChatClient {
  const failures = options.failures ?? 0;
  const requests: ChatRequest[] = [];
  let attemptCount = 0;
  return {
    requests,
    async createChatCompletion(request: ChatRequest): Promise<ChatResult> {
      requests.push(request);
      attemptCount += 1;
      if (options.result === undefined || attemptCount <= failures) {
        throw new Error(`transient failure ${attemptCount}`);
      }
      return options.result;
    },
  };
}

/** A sleep that never waits, recording every requested delay in order. */
function createRecordingSleep(): {
  delays: number[];
  sleep: (ms: number) => Promise<void>;
} {
  const delays: number[] = [];
  return {
    delays,
    sleep: async (ms: number): Promise<void> => {
      delays.push(ms);
    },
  };
}

/** A clock returning the scripted values in order; throws if read more often than scripted. */
function scriptedClock(values: readonly number[]): () => number {
  let readCount = 0;
  return () => {
    if (readCount >= values.length) {
      throw new Error(`scripted clock exhausted after ${values.length} reads`);
    }
    const value = values[readCount];
    readCount += 1;
    return value;
  };
}

const parsedConfigs = parseConfigsFile(configsContent());
const parsedPrices = parsePricesFile(pricesContent());

/** CompleteTaskParams with quiet defaults: zero clock, non-waiting sleep. */
function completeParams(overrides: Partial<CompleteTaskParams> = {}): CompleteTaskParams {
  return {
    prompt: 'Capital of France?',
    config: 'mini',
    configs: parsedConfigs,
    prices: parsedPrices,
    now: () => 0,
    sleep: async () => {},
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// parseConfigsFile
// ---------------------------------------------------------------------------

describe('parseConfigsFile — happy path', () => {
  it('parses a valid file into the full typed shape', () => {
    assert.deepEqual(parseConfigsFile(configsContent()), validConfigsObject());
  });
});

describe('parseConfigsFile — rejection', () => {
  it('rejects invalid JSON', () => {
    assertConfigsError('not json {', /invalid JSON/);
  });

  it('rejects a non-object top level', () => {
    assertConfigsError('[]', /top level must be a JSON object/);
    assertConfigsError('"nano"', /top level must be a JSON object/);
  });

  it('rejects an unknown top-level key', () => {
    assertConfigsError(
      configsContent((raw) => {
        raw['endpoint'] = 'https://example.azure.com';
      }),
      /unknown top-level key "endpoint"/,
    );
  });

  it('rejects a missing api_version', () => {
    assertConfigsError(
      configsContent((raw) => {
        delete raw['api_version'];
      }),
      /"api_version" must be a non-empty string/,
    );
  });

  it('rejects a blank api_version', () => {
    assertConfigsError(
      configsContent((raw) => {
        raw['api_version'] = '   ';
      }),
      /"api_version" must be a non-empty string/,
    );
  });

  it('rejects a non-string api_version', () => {
    assertConfigsError(
      configsContent((raw) => {
        raw['api_version'] = 2024;
      }),
      /"api_version" must be a non-empty string/,
    );
  });

  it('rejects a missing configs map', () => {
    assertConfigsError(
      configsContent((raw) => {
        delete raw['configs'];
      }),
      /"configs" must be a JSON object/,
    );
  });

  it('rejects a missing config id (all 5 are required)', () => {
    assertConfigsError(
      configsContent((raw) => {
        delete raw['configs']['mini-hi'];
      }),
      /missing config id "mini-hi"/,
    );
  });

  it('rejects an unknown config id', () => {
    assertConfigsError(
      configsContent((raw) => {
        raw['configs']['turbo'] = { deployment: 'gpt-5-turbo', reasoning_effort: 'none' };
      }),
      /unknown config id "turbo"/,
    );
  });

  it('rejects a config entry that is not an object', () => {
    assertConfigsError(
      configsContent((raw) => {
        raw['configs']['nano'] = 'gpt-5-nano';
      }),
      /config "nano" must be a JSON object/,
    );
  });

  it('rejects an unknown key inside a config entry', () => {
    assertConfigsError(
      configsContent((raw) => {
        raw['configs']['full'].temperature = 0.7;
      }),
      /config "full" has unknown key "temperature"/,
    );
  });

  it('rejects a missing deployment', () => {
    assertConfigsError(
      configsContent((raw) => {
        delete raw['configs']['mini'].deployment;
      }),
      /config "mini": "deployment" must be a non-empty string/,
    );
  });

  it('rejects a blank deployment', () => {
    assertConfigsError(
      configsContent((raw) => {
        raw['configs']['mini'].deployment = '';
      }),
      /config "mini": "deployment" must be a non-empty string/,
    );
  });

  it('rejects a missing reasoning_effort', () => {
    assertConfigsError(
      configsContent((raw) => {
        delete raw['configs']['full-hi'].reasoning_effort;
      }),
      /config "full-hi": "reasoning_effort" must be one of/,
    );
  });

  it('rejects an invalid reasoning_effort value', () => {
    assertConfigsError(
      configsContent((raw) => {
        raw['configs']['full-hi'].reasoning_effort = 'maximum';
      }),
      /config "full-hi": "reasoning_effort" must be one of "none", "low", "medium", "high"/,
    );
  });
});

// ---------------------------------------------------------------------------
// parsePricesFile
// ---------------------------------------------------------------------------

describe('parsePricesFile — happy path', () => {
  it('parses a valid file into the full typed shape', () => {
    assert.deepEqual(parsePricesFile(pricesContent()), validPricesObject());
  });
});

describe('parsePricesFile — rejection', () => {
  it('rejects invalid JSON', () => {
    assertPricesError('{{', /invalid JSON/);
  });

  it('rejects a non-object top level', () => {
    assertPricesError('[]', /top level must be a JSON object/);
    assertPricesError('0.25', /top level must be a JSON object/);
  });

  it('rejects a missing config id (all 5 are required)', () => {
    assertPricesError(
      pricesContent((raw) => {
        delete raw['full-hi'];
      }),
      /missing config id "full-hi"/,
    );
  });

  it('rejects an unknown config id', () => {
    assertPricesError(
      pricesContent((raw) => {
        raw['turbo'] = { in_per_1m: 1, out_per_1m: 1 };
      }),
      /unknown config id "turbo"/,
    );
  });

  it('rejects a price entry that is not an object', () => {
    assertPricesError(
      pricesContent((raw) => {
        raw['nano'] = 0.05;
      }),
      /price entry "nano" must be a JSON object/,
    );
  });

  it('rejects an unknown key inside a price entry', () => {
    assertPricesError(
      pricesContent((raw) => {
        raw['mini'].per_request = 0.001;
      }),
      /price entry "mini" has unknown key "per_request"/,
    );
  });

  it('rejects a negative price', () => {
    assertPricesError(
      pricesContent((raw) => {
        raw['mini'].in_per_1m = -0.25;
      }),
      /price entry "mini": "in_per_1m" must be a positive finite number/,
    );
  });

  it('rejects a zero price (positive means strictly greater than zero)', () => {
    assertPricesError(
      pricesContent((raw) => {
        raw['nano'].out_per_1m = 0;
      }),
      /price entry "nano": "out_per_1m" must be a positive finite number/,
    );
  });

  it('rejects a non-number price', () => {
    assertPricesError(
      pricesContent((raw) => {
        raw['full'].out_per_1m = '10.0';
      }),
      /price entry "full": "out_per_1m" must be a positive finite number/,
    );
  });

  it('rejects a missing rate field', () => {
    assertPricesError(
      pricesContent((raw) => {
        delete raw['full'].in_per_1m;
      }),
      /price entry "full": "in_per_1m" must be a positive finite number/,
    );
  });

  it('rejects a non-finite price (JSON 1e999 parses to Infinity)', () => {
    // JSON.parse('1e999') yields Infinity; the first "0.25" in the valid
    // content is mini's in_per_1m.
    assertPricesError(
      pricesContent().replace('0.25', '1e999'),
      /price entry "mini": "in_per_1m" must be a positive finite number/,
    );
  });
});

// ---------------------------------------------------------------------------
// Boundary readers — round-trip against the REAL data files
// ---------------------------------------------------------------------------

describe('readConfigsFile / readPricesFile — real data files round-trip', () => {
  const realConfigsPath = fileURLToPath(new URL('../data/configs.json', import.meta.url));
  const realPricesPath = fileURLToPath(new URL('../data/prices.json', import.meta.url));

  it('data/configs.json parses cleanly through the validator', () => {
    const configsFile = readConfigsFile(realConfigsPath);
    assert.equal(configsFile.api_version, '2025-01-01-preview');
    assert.deepEqual(Object.keys(configsFile.configs).sort(), [
      'full',
      'full-hi',
      'mini',
      'mini-hi',
      'nano',
    ]);
    assert.deepEqual(configsFile.configs.nano, {
      deployment: 'gpt-5-nano',
      reasoning_effort: 'none',
    });
    assert.deepEqual(configsFile.configs['full-hi'], {
      deployment: 'gpt-5',
      reasoning_effort: 'high',
    });
  });

  it('data/prices.json parses cleanly through the validator', () => {
    const pricesFile = readPricesFile(realPricesPath);
    assert.deepEqual(Object.keys(pricesFile).sort(), [
      'full',
      'full-hi',
      'mini',
      'mini-hi',
      'nano',
    ]);
    assert.deepEqual(pricesFile.mini, { in_per_1m: 0.25, out_per_1m: 2.0 });
  });
});

// ---------------------------------------------------------------------------
// Request building
// ---------------------------------------------------------------------------

describe('completeTask — request building', () => {
  it('sends the deployment name as model and the prompt as a single user message', async () => {
    const client = createFakeChatClient({ result: chatResult() });
    await completeTask(client, completeParams({ config: 'nano', prompt: 'Say hi.' }));

    assert.equal(client.requests.length, 1);
    const request = client.requests[0];
    assert.equal(request.model, 'gpt-5-nano');
    assert.deepEqual(request.messages, [{ role: 'user', content: 'Say hi.' }]);
  });

  const expectedEffortByConfig: ReadonlyArray<[ConfigId, string, SentReasoningEffort]> = [
    ['nano', 'gpt-5-nano', 'minimal'],
    ['mini', 'gpt-5-mini', 'minimal'],
    ['mini-hi', 'gpt-5-mini', 'medium'],
    ['full', 'gpt-5', 'low'],
    ['full-hi', 'gpt-5', 'high'],
  ];

  for (const [config, deployment, effort] of expectedEffortByConfig) {
    it(`${config}: uses deployment "${deployment}" and sends reasoning_effort "${effort}"`, async () => {
      const client = createFakeChatClient({ result: chatResult() });
      await completeTask(client, completeParams({ config }));

      const request = client.requests[0];
      assert.equal(request.model, deployment);
      assert.equal(request.reasoning_effort, effort);
    });
  }
});

describe('buildChatRequest (pure helper)', () => {
  it('sends reasoning_effort "minimal" for effort "none" (absent = medium on gpt-5 family)', () => {
    const request = buildChatRequest('Hello', {
      deployment: 'gpt-5-nano',
      reasoning_effort: 'none',
    });
    assert.deepEqual(request, {
      model: 'gpt-5-nano',
      messages: [{ role: 'user', content: 'Hello' }],
      reasoning_effort: 'minimal',
    });
  });

  it('includes reasoning_effort for any non-"none" effort', () => {
    const request = buildChatRequest('Hello', {
      deployment: 'gpt-5',
      reasoning_effort: 'high',
    });
    assert.deepEqual(request, {
      model: 'gpt-5',
      messages: [{ role: 'user', content: 'Hello' }],
      reasoning_effort: 'high',
    });
  });
});

// ---------------------------------------------------------------------------
// Token capture + cost arithmetic
// ---------------------------------------------------------------------------

describe('completeTask — token capture and cost', () => {
  it('captures token usage and computes the hand-checked mini cost: 812 in / 214 out', async () => {
    const client = createFakeChatClient({
      result: chatResult({ content: 'Paris', promptTokens: 812, completionTokens: 214 }),
    });
    const result = await completeTask(client, completeParams({ config: 'mini' }));

    assert.equal(result.response, 'Paris');
    assert.equal(result.tokens_in, 812);
    assert.equal(result.tokens_out, 214);
    // (812 × 0.25 + 214 × 2.0) / 1_000_000 = (203 + 428) / 1_000_000
    assert.equal(result.cost_usd, 0.000631);
  });

  it('prices by the chosen config: 1000 in / 1000 out at nano rates', async () => {
    const client = createFakeChatClient({
      result: chatResult({ promptTokens: 1000, completionTokens: 1000 }),
    });
    const result = await completeTask(client, completeParams({ config: 'nano' }));

    // (1000 × 0.05 + 1000 × 0.4) / 1_000_000 = 450 / 1_000_000
    assert.equal(result.cost_usd, 0.00045);
  });

  it('zero tokens cost zero (boundary)', async () => {
    const client = createFakeChatClient({
      result: chatResult({ promptTokens: 0, completionTokens: 0 }),
    });
    const result = await completeTask(client, completeParams({ config: 'full-hi' }));

    assert.equal(result.tokens_in, 0);
    assert.equal(result.tokens_out, 0);
    assert.equal(result.cost_usd, 0);
  });
});

describe('computeCostUsd (pure helper)', () => {
  it('matches the binding formula exactly', () => {
    assert.equal(computeCostUsd(812, 214, { in_per_1m: 0.25, out_per_1m: 2.0 }), 0.000631);
    assert.equal(computeCostUsd(1_000_000, 0, { in_per_1m: 1.25, out_per_1m: 10.0 }), 1.25);
    assert.equal(computeCostUsd(0, 0, { in_per_1m: 0.05, out_per_1m: 0.4 }), 0);
  });
});

// ---------------------------------------------------------------------------
// Latency via the injected clock
// ---------------------------------------------------------------------------

describe('completeTask — latency measurement', () => {
  it('measures latency from the scripted clock around the call', async () => {
    const client = createFakeChatClient({ result: chatResult() });
    const result = await completeTask(
      client,
      completeParams({ now: scriptedClock([1000, 2430]) }),
    );
    assert.equal(result.latency_ms, 1430);
  });

  it('measures ONLY the successful attempt, excluding failed attempts and backoff', async () => {
    const client = createFakeChatClient({ failures: 2, result: chatResult() });
    const { delays, sleep } = createRecordingSleep();
    // Clock reads: attempt-1 start, attempt-2 start, attempt-3 start, success end.
    const result = await completeTask(
      client,
      completeParams({ now: scriptedClock([100, 5000, 9000, 9075]), sleep }),
    );
    assert.equal(result.latency_ms, 75);
    assert.deepEqual(delays, [1000, 2000]);
  });

  it('defaults (Date.now, real sleep) produce a finite non-negative latency on immediate success', async () => {
    const client = createFakeChatClient({ result: chatResult() });
    const result = await completeTask(client, {
      prompt: 'Capital of France?',
      config: 'mini',
      configs: parsedConfigs,
      prices: parsedPrices,
    });
    assert.ok(Number.isFinite(result.latency_ms));
    assert.ok(result.latency_ms >= 0);
  });
});

// ---------------------------------------------------------------------------
// Exponential backoff
// ---------------------------------------------------------------------------

describe('completeTask — exponential backoff', () => {
  it('exports the documented schedule: initial attempt + retries at 1s/2s/4s', () => {
    assert.deepEqual([...RETRY_DELAYS_MS], [1000, 2000, 4000]);
    assert.equal(MAX_ATTEMPTS, 4);
  });

  it('immediate success: one attempt, no sleeping', async () => {
    const client = createFakeChatClient({ result: chatResult() });
    const { delays, sleep } = createRecordingSleep();
    await completeTask(client, completeParams({ sleep }));

    assert.equal(client.requests.length, 1);
    assert.deepEqual(delays, []);
  });

  it('one failure then success: two attempts, sleeps [1000]', async () => {
    const client = createFakeChatClient({ failures: 1, result: chatResult() });
    const { delays, sleep } = createRecordingSleep();
    const result = await completeTask(client, completeParams({ sleep }));

    assert.equal(client.requests.length, 2);
    assert.deepEqual(delays, [1000]);
    assert.equal(result.response, 'Paris');
  });

  it('two failures then success: three attempts, sleeps [1000, 2000]', async () => {
    const client = createFakeChatClient({ failures: 2, result: chatResult() });
    const { delays, sleep } = createRecordingSleep();
    await completeTask(client, completeParams({ sleep }));

    assert.equal(client.requests.length, 3);
    assert.deepEqual(delays, [1000, 2000]);
  });

  it('three failures then success: four attempts, the full sleep sequence [1000, 2000, 4000]', async () => {
    const client = createFakeChatClient({ failures: 3, result: chatResult() });
    const { delays, sleep } = createRecordingSleep();
    const result = await completeTask(client, completeParams({ config: 'full', sleep }));

    assert.equal(client.requests.length, 4);
    assert.deepEqual(delays, [1000, 2000, 4000]);
    assert.equal(result.response, 'Paris');
    assert.equal(result.tokens_in, 812);
  });

  it('permanent failure: AdapterError after 4 attempts with the last error as cause', async () => {
    const client = createFakeChatClient();
    const { delays, sleep } = createRecordingSleep();

    await assert.rejects(
      completeTask(client, completeParams({ config: 'mini', sleep })),
      (error: unknown) => {
        assert.ok(error instanceof AdapterError, `expected AdapterError, got ${String(error)}`);
        assert.equal(error.name, 'AdapterError');
        assert.match(error.message, /config "mini"/);
        assert.match(error.message, /deployment "gpt-5-mini"/);
        assert.match(error.message, /failed after 4 attempts/);
        assert.ok(error.cause instanceof Error);
        assert.equal(error.cause.message, 'transient failure 4');
        return true;
      },
    );
    assert.equal(client.requests.length, 4);
    // No sleep after the FINAL failure — exactly the three scheduled delays.
    assert.deepEqual(delays, [1000, 2000, 4000]);
  });
});

// ---------------------------------------------------------------------------
// createAzureOpenAIClient — env validation ONLY (never construct-and-call)
// ---------------------------------------------------------------------------

describe('createAzureOpenAIClient — environment validation', () => {
  function assertMissingEnv(
    env: Record<string, string | undefined>,
    expectedMissing: string[],
  ): void {
    assert.throws(
      () => createAzureOpenAIClient(env, '2024-10-21'),
      (error: unknown) => {
        assert.ok(
          error instanceof MissingEnvironmentError,
          `expected MissingEnvironmentError, got ${String(error)}`,
        );
        assert.equal(error.name, 'MissingEnvironmentError');
        assert.deepEqual([...error.missingVariables], expectedMissing);
        for (const variableName of expectedMissing) {
          assert.match(error.message, new RegExp(variableName));
        }
        return true;
      },
    );
  }

  it('rejects an empty environment, naming both variables', () => {
    assertMissingEnv({}, ['AZURE_OPENAI_ENDPOINT', 'AZURE_OPENAI_API_KEY']);
  });

  it('rejects a missing endpoint', () => {
    assertMissingEnv({ AZURE_OPENAI_API_KEY: 'key-123' }, ['AZURE_OPENAI_ENDPOINT']);
  });

  it('rejects a missing API key', () => {
    assertMissingEnv({ AZURE_OPENAI_ENDPOINT: 'https://example.openai.azure.com' }, [
      'AZURE_OPENAI_API_KEY',
    ]);
  });

  it('treats blank values as missing', () => {
    assertMissingEnv(
      { AZURE_OPENAI_ENDPOINT: '   ', AZURE_OPENAI_API_KEY: '' },
      ['AZURE_OPENAI_ENDPOINT', 'AZURE_OPENAI_API_KEY'],
    );
  });
});
