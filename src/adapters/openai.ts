/**
 * Azure OpenAI adapter (PLAN task 21) — the ONLY file that touches the API.
 *
 * Everything here is built for injection so the required tests never go near
 * the network:
 * - `completeTask` takes a `ChatClient` (a minimal interface this module
 *   defines) rather than constructing one; tests pass a fake that records the
 *   requests it receives and scripts its responses/failures.
 * - The clock (`now`) and retry delay (`sleep`) are injected with real
 *   defaults (Date.now / setTimeout), so tests measure latency against a
 *   scripted clock and assert the backoff sequence without ever waiting.
 * - `createAzureOpenAIClient` is the single place the REAL `openai` package
 *   client (AzureOpenAI) is constructed; tests exercise only its
 *   env-validation error paths.
 *
 * Config/price data shapes (data/configs.json, data/prices.json):
 * - `parseConfigsFile` / `parsePricesFile` are pure string → validated-object
 *   functions; `readConfigsFile` / `readPricesFile` are the thin fs boundary
 *   wrappers (the ONLY fs usage in this module).
 * - Validation is strict: all 5 config ids required in both files, unknown
 *   keys rejected at every level, prices must be positive finite numbers.
 *   These files are the pricing/routing ground truth — a typo'd config id or
 *   a negative rate must fail loudly, not skew every cost number downstream.
 *
 * Request building (per the PLAN assumption on reasoning-effort semantics):
 * - The Azure deployment name is sent as the `model` field; the task prompt is
 *   a single user message.
 * - `reasoning_effort` "none" is sent as "minimal" on the wire — omitting the
 *   parameter would make gpt-5-family models default to MEDIUM effort, which
 *   would silently run the cheap tiers at medium reasoning;
 *   "low"/"medium"/"high" are sent verbatim.
 *
 * Backoff (resolving the "3 attempts, 1s/2s/4s" ambiguity): PLAN names three
 * delays, and a delay only exists AFTER a failure — so this module reads it as
 * an initial attempt plus up to 3 retries with 1 s / 2 s / 4 s delays before
 * retries 1, 2, 3 respectively: 4 attempts maximum. After the final failure
 * the last error is rethrown wrapped in AdapterError (with `cause`).
 *
 * Latency: `latency_ms` measures the SUCCESSFUL attempt only (now() before the
 * call, now() after it). Failed attempts and backoff sleeps are excluded —
 * latency is a property of the model call the cache records, not of this
 * module's retry policy.
 *
 * Return shape: `completeTask` returns { response, tokens_in, tokens_out,
 * latency_ms, cost_usd } — everything needed to build a CacheEntry EXCEPT
 * task_id/config (the caller already has them) and pass/ts: grading and
 * timestamp-stamping happen in the `run` wiring (PLAN task 22), keeping this
 * adapter free of grader and clock-of-record concerns. `cost_usd` is computed
 * from prices at write time: (tokens_in × in_per_1m + tokens_out × out_per_1m)
 * ÷ 1 000 000.
 *
 * No console output anywhere; callers learn outcomes from return values and
 * typed errors (ConfigsValidationError, PricesValidationError,
 * MissingEnvironmentError, AdapterError).
 */

import { readFileSync } from 'node:fs';

import { AzureOpenAI } from 'openai';

import { CONFIG_TABLE_ORDER } from '../core/metrics.js';
import type { ConfigId } from '../core/types.js';

// ---------------------------------------------------------------------------
// Data-file shapes + typed validation errors
// ---------------------------------------------------------------------------

/** The four reasoning-effort settings a config may declare ("none" = send "minimal" on the wire). */
export const REASONING_EFFORT_VALUES = ['none', 'low', 'medium', 'high'] as const;

export type ReasoningEffort = (typeof REASONING_EFFORT_VALUES)[number];

/** The efforts actually SENT on the wire ("none" is translated to "minimal"). */
export type SentReasoningEffort = 'minimal' | Exclude<ReasoningEffort, 'none'>;

/** One entry of data/configs.json's `configs` map. */
export interface ModelConfig {
  deployment: string;
  reasoning_effort: ReasoningEffort;
}

/** The shape of data/configs.json. */
export interface ConfigsFile {
  api_version: string;
  configs: Record<ConfigId, ModelConfig>;
}

/** One entry of data/prices.json: USD per 1M input/output tokens. */
export interface PriceEntry {
  in_per_1m: number;
  out_per_1m: number;
}

/** The shape of data/prices.json. */
export type PricesFile = Record<ConfigId, PriceEntry>;

/** Thrown for any malformed configs.json content (invalid JSON, missing/unknown/mistyped keys). */
export class ConfigsValidationError extends Error {
  constructor(detail: string) {
    super(`configs.json: ${detail}`);
    this.name = 'ConfigsValidationError';
  }
}

/** Thrown for any malformed prices.json content (invalid JSON, missing/unknown/mistyped keys, non-positive rates). */
export class PricesValidationError extends Error {
  constructor(detail: string) {
    super(`prices.json: ${detail}`);
    this.name = 'PricesValidationError';
  }
}

function isPlainJsonObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isConfigId(value: string): value is ConfigId {
  return (CONFIG_TABLE_ORDER as readonly string[]).includes(value);
}

function isReasoningEffort(value: unknown): value is ReasoningEffort {
  return (
    typeof value === 'string' && (REASONING_EFFORT_VALUES as readonly string[]).includes(value)
  );
}

const configIdList = CONFIG_TABLE_ORDER.map((id) => `"${id}"`).join(', ');

/**
 * Parse and validate data/configs.json content. Pure. Requires exactly
 * { api_version, configs } at the top level, all 5 config ids present in
 * `configs`, and each entry to be exactly { deployment, reasoning_effort }.
 * Unknown keys are rejected at every level.
 */
export function parseConfigsFile(content: string): ConfigsFile {
  let parsed: unknown;
  try {
    parsed = JSON.parse(content);
  } catch (cause) {
    const reason = cause instanceof Error ? cause.message : String(cause);
    throw new ConfigsValidationError(`invalid JSON: ${reason}`);
  }
  if (!isPlainJsonObject(parsed)) {
    throw new ConfigsValidationError('top level must be a JSON object');
  }

  for (const key of Object.keys(parsed)) {
    if (key !== 'api_version' && key !== 'configs') {
      throw new ConfigsValidationError(
        `unknown top-level key "${key}" (allowed: api_version, configs)`,
      );
    }
  }

  const apiVersion = parsed['api_version'];
  if (typeof apiVersion !== 'string' || apiVersion.trim() === '') {
    throw new ConfigsValidationError('"api_version" must be a non-empty string');
  }

  const configsValue = parsed['configs'];
  if (!isPlainJsonObject(configsValue)) {
    throw new ConfigsValidationError('"configs" must be a JSON object');
  }

  for (const key of Object.keys(configsValue)) {
    if (!isConfigId(key)) {
      throw new ConfigsValidationError(
        `unknown config id "${key}" in "configs" (allowed: ${configIdList})`,
      );
    }
  }

  const configs = {} as Record<ConfigId, ModelConfig>;
  for (const configId of CONFIG_TABLE_ORDER) {
    const entry = configsValue[configId];
    if (entry === undefined) {
      throw new ConfigsValidationError(`missing config id "${configId}" in "configs"`);
    }
    if (!isPlainJsonObject(entry)) {
      throw new ConfigsValidationError(`config "${configId}" must be a JSON object`);
    }
    for (const key of Object.keys(entry)) {
      if (key !== 'deployment' && key !== 'reasoning_effort') {
        throw new ConfigsValidationError(
          `config "${configId}" has unknown key "${key}" (allowed: deployment, reasoning_effort)`,
        );
      }
    }
    const deployment = entry['deployment'];
    if (typeof deployment !== 'string' || deployment.trim() === '') {
      throw new ConfigsValidationError(
        `config "${configId}": "deployment" must be a non-empty string`,
      );
    }
    const reasoningEffort = entry['reasoning_effort'];
    if (!isReasoningEffort(reasoningEffort)) {
      throw new ConfigsValidationError(
        `config "${configId}": "reasoning_effort" must be one of ` +
          `${REASONING_EFFORT_VALUES.map((value) => `"${value}"`).join(', ')} ` +
          `(got ${JSON.stringify(reasoningEffort)})`,
      );
    }
    configs[configId] = { deployment, reasoning_effort: reasoningEffort };
  }

  return { api_version: apiVersion, configs };
}

/**
 * Parse and validate data/prices.json content. Pure. Requires exactly the 5
 * config ids at the top level, each mapping to exactly { in_per_1m, out_per_1m }
 * with positive finite numbers. Unknown keys are rejected at every level.
 */
export function parsePricesFile(content: string): PricesFile {
  let parsed: unknown;
  try {
    parsed = JSON.parse(content);
  } catch (cause) {
    const reason = cause instanceof Error ? cause.message : String(cause);
    throw new PricesValidationError(`invalid JSON: ${reason}`);
  }
  if (!isPlainJsonObject(parsed)) {
    throw new PricesValidationError('top level must be a JSON object');
  }

  for (const key of Object.keys(parsed)) {
    if (!isConfigId(key)) {
      throw new PricesValidationError(
        `unknown config id "${key}" (allowed: ${configIdList})`,
      );
    }
  }

  const prices = {} as Record<ConfigId, PriceEntry>;
  for (const configId of CONFIG_TABLE_ORDER) {
    const entry = parsed[configId];
    if (entry === undefined) {
      throw new PricesValidationError(`missing config id "${configId}"`);
    }
    if (!isPlainJsonObject(entry)) {
      throw new PricesValidationError(`price entry "${configId}" must be a JSON object`);
    }
    for (const key of Object.keys(entry)) {
      if (key !== 'in_per_1m' && key !== 'out_per_1m') {
        throw new PricesValidationError(
          `price entry "${configId}" has unknown key "${key}" (allowed: in_per_1m, out_per_1m)`,
        );
      }
    }
    const priceEntry = {} as PriceEntry;
    for (const rateField of ['in_per_1m', 'out_per_1m'] as const) {
      const rate = entry[rateField];
      if (typeof rate !== 'number' || !Number.isFinite(rate) || rate <= 0) {
        throw new PricesValidationError(
          `price entry "${configId}": "${rateField}" must be a positive finite number ` +
            `(got ${JSON.stringify(rate)})`,
        );
      }
      priceEntry[rateField] = rate;
    }
    prices[configId] = priceEntry;
  }

  return prices;
}

/** Boundary reader: data/configs.json from disk through parseConfigsFile. */
export function readConfigsFile(filePath: string): ConfigsFile {
  return parseConfigsFile(readFileSync(filePath, 'utf8'));
}

/** Boundary reader: data/prices.json from disk through parsePricesFile. */
export function readPricesFile(filePath: string): PricesFile {
  return parsePricesFile(readFileSync(filePath, 'utf8'));
}

// ---------------------------------------------------------------------------
// The injected chat client
// ---------------------------------------------------------------------------

/**
 * The request this adapter builds: Azure deployment name as `model`, the task
 * prompt as a single user message, and `reasoning_effort` always present
 * ("none" is translated to "minimal" — see the module docs).
 */
export interface ChatRequest {
  model: string;
  messages: Array<{ role: 'user'; content: string }>;
  reasoning_effort?: SentReasoningEffort;
}

/** What a chat client returns: the response text plus token usage. */
export interface ChatResult {
  content: string;
  promptTokens: number;
  completionTokens: number;
}

/**
 * Minimal client interface `completeTask` depends on. The real implementation
 * wraps the `openai` package's AzureOpenAI (createAzureOpenAIClient below);
 * tests inject fakes. Nothing in this repo calls the API through any other
 * interface.
 */
export interface ChatClient {
  createChatCompletion(request: ChatRequest): Promise<ChatResult>;
}

/** Thrown by createAzureOpenAIClient when required environment variables are absent or blank. */
export class MissingEnvironmentError extends Error {
  /** The missing variable names, in documentation order. */
  readonly missingVariables: readonly string[];

  constructor(missingVariables: readonly string[]) {
    super(
      `missing required environment variable(s): ${missingVariables.join(', ')} — ` +
        'set AZURE_OPENAI_ENDPOINT and AZURE_OPENAI_API_KEY to run against Azure OpenAI',
    );
    this.name = 'MissingEnvironmentError';
    this.missingVariables = missingVariables;
  }
}

/**
 * Thrown when a chat completion still fails after all backoff retries, and for
 * structurally unusable API responses. Always carries the underlying failure
 * as `cause`.
 */
export class AdapterError extends Error {
  constructor(message: string, cause?: unknown) {
    super(message, { cause });
    this.name = 'AdapterError';
  }
}

/**
 * Construct the REAL Azure OpenAI client (the only place the `openai` package
 * is touched). Credentials come from the given environment
 * (AZURE_OPENAI_ENDPOINT / AZURE_OPENAI_API_KEY — typed error when either is
 * missing or blank); `apiVersion` comes from configs.json (its `api_version`
 * field), passed in by the caller. The environment is a parameter, not a
 * process.env read, so the error paths are testable without touching real
 * credentials. Network behavior of the returned client is deliberately NOT
 * covered by tests — no network in tests, ever.
 */
export function createAzureOpenAIClient(
  env: Readonly<Record<string, string | undefined>>,
  apiVersion: string,
): ChatClient {
  const endpoint = env['AZURE_OPENAI_ENDPOINT'];
  const apiKey = env['AZURE_OPENAI_API_KEY'];
  const missingVariables: string[] = [];
  if (endpoint === undefined || endpoint.trim() === '') {
    missingVariables.push('AZURE_OPENAI_ENDPOINT');
  }
  if (apiKey === undefined || apiKey.trim() === '') {
    missingVariables.push('AZURE_OPENAI_API_KEY');
  }
  if (missingVariables.length > 0 || endpoint === undefined || apiKey === undefined) {
    throw new MissingEnvironmentError(missingVariables);
  }

  const azureClient = new AzureOpenAI({ endpoint, apiKey, apiVersion });
  return {
    async createChatCompletion(request: ChatRequest): Promise<ChatResult> {
      const completion = await azureClient.chat.completions.create({
        model: request.model,
        messages: request.messages,
        ...(request.reasoning_effort !== undefined
          ? { reasoning_effort: request.reasoning_effort }
          : {}),
      });
      const content = completion.choices[0]?.message?.content;
      const usage = completion.usage;
      if (typeof content !== 'string') {
        throw new AdapterError(
          `API response for model "${request.model}" carried no message content`,
        );
      }
      if (usage === undefined) {
        throw new AdapterError(
          `API response for model "${request.model}" carried no token usage`,
        );
      }
      return {
        content,
        promptTokens: usage.prompt_tokens,
        completionTokens: usage.completion_tokens,
      };
    },
  };
}

// ---------------------------------------------------------------------------
// completeTask — request building, retry, latency, cost
// ---------------------------------------------------------------------------

/**
 * Backoff delays applied AFTER failed attempts 1, 2, 3 — i.e. one initial
 * attempt plus up to 3 retries, 4 attempts maximum (this module's documented
 * reading of PLAN's "3 attempts, 1s/2s/4s"; see the module docs).
 */
export const RETRY_DELAYS_MS: readonly number[] = [1000, 2000, 4000];

/** Maximum total attempts: the initial one plus one retry per backoff delay. */
export const MAX_ATTEMPTS = RETRY_DELAYS_MS.length + 1;

/** Everything needed to build a CacheEntry except task_id/config (the caller's) and pass/ts (task 22's). */
export interface CompletionResult {
  response: string;
  tokens_in: number;
  tokens_out: number;
  latency_ms: number;
  cost_usd: number;
}

export interface CompleteTaskParams {
  /** The task prompt, sent as a single user message. */
  prompt: string;
  /** Which model config to run — selects deployment, reasoning effort, and prices. */
  config: ConfigId;
  /** Validated configs.json content (parseConfigsFile / readConfigsFile). */
  configs: ConfigsFile;
  /** Validated prices.json content (parsePricesFile / readPricesFile). */
  prices: PricesFile;
  /** Injected clock for latency measurement. Defaults to Date.now. */
  now?: () => number;
  /** Injected delay for backoff. Defaults to a setTimeout-based sleep. */
  sleep?: (ms: number) => Promise<void>;
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolveSleep) => {
    setTimeout(resolveSleep, ms);
  });
}

/**
 * Build the chat request for one prompt × config: deployment name as `model`,
 * prompt as a single user message, `reasoning_effort` always sent — "none"
 * translates to "minimal", because gpt-5-family models treat an ABSENT
 * parameter as medium effort, which would silently run the cheap tiers at
 * medium reasoning; other efforts are sent verbatim.
 */
export function buildChatRequest(prompt: string, modelConfig: ModelConfig): ChatRequest {
  return {
    model: modelConfig.deployment,
    messages: [{ role: 'user', content: prompt }],
    reasoning_effort:
      modelConfig.reasoning_effort === 'none' ? 'minimal' : modelConfig.reasoning_effort,
  };
}

/**
 * Cost at write time, per the binding CLAUDE.md formula:
 * (tokens_in × in_per_1m + tokens_out × out_per_1m) ÷ 1 000 000.
 */
export function computeCostUsd(
  tokensIn: number,
  tokensOut: number,
  price: PriceEntry,
): number {
  return (tokensIn * price.in_per_1m + tokensOut * price.out_per_1m) / 1_000_000;
}

/**
 * Execute one prompt against one config through the injected client, with
 * exponential backoff (initial attempt + up to 3 retries at 1 s / 2 s / 4 s).
 * Returns the CompletionResult described in the module docs; after the final
 * failed attempt, rethrows the last error wrapped in AdapterError. Latency
 * covers the successful attempt only (see module docs).
 */
export async function completeTask(
  client: ChatClient,
  params: CompleteTaskParams,
): Promise<CompletionResult> {
  const now = params.now ?? Date.now;
  const sleep = params.sleep ?? defaultSleep;
  const modelConfig = params.configs.configs[params.config];
  const price = params.prices[params.config];
  const request = buildChatRequest(params.prompt, modelConfig);

  let lastFailure: unknown;
  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt += 1) {
    const attemptStartedAt = now();
    try {
      const result = await client.createChatCompletion(request);
      const latencyMs = now() - attemptStartedAt;
      return {
        response: result.content,
        tokens_in: result.promptTokens,
        tokens_out: result.completionTokens,
        latency_ms: latencyMs,
        cost_usd: computeCostUsd(result.promptTokens, result.completionTokens, price),
      };
    } catch (failure) {
      lastFailure = failure;
      if (attempt < RETRY_DELAYS_MS.length) {
        await sleep(RETRY_DELAYS_MS[attempt]);
      }
    }
  }
  throw new AdapterError(
    `chat completion for config "${params.config}" (deployment "${modelConfig.deployment}") ` +
      `failed after ${MAX_ATTEMPTS} attempts`,
    lastFailure,
  );
}
