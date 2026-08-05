# Routebench

An offline benchmarking harness that compares LLM routing strategies against a labeled task set. Every task runs through every model config exactly once and the responses are cached; routing strategies are then evaluated entirely offline against that cache, including an oracle bound (the cheapest passing config per task). The routing axis is model × reasoning effort across five Azure OpenAI configs (`nano`, `mini`, `mini-hi`, `full`, `full-hi`).

Because strategies replay a frozen cache, evaluation is free, deterministic, and reproducible: the same policy and the same cache produce a **byte-identical** `data/decisions.jsonl` every time.

## Results

This repo ships with a complete benchmark run: 60 tasks (20 easy / 20 medium / 20 hard) × 5 configs = 300 cached calls against `gpt-5-nano`, `gpt-5-mini`, and `gpt-5` at varying reasoning efforts.

![Cost/quality frontier](reports/frontier.svg)

| strategy | pass_rate | total_cost_usd | p50_ms | p95_ms | over_routing | under_routing | regret |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| fixed:nano | 66.7% | 0.002839 | 1271 | 4251 | 0.0% | 33.3% | 1.000 |
| fixed:mini | 76.7% | 0.012092 | 1220 | 5809 | 61.7% | 23.3% | 2.660 |
| fixed:mini-hi | 100.0% | 0.051799 | 3149 | 13384 | 81.7% | 0.0% | 4.818 |
| fixed:full | 100.0% | 0.171832 | 2451 | 10636 | 100.0% | 0.0% | 15.981 |
| fixed:full-hi | 100.0% | 0.682053 | 5409 | 45153 | 100.0% | 0.0% | 63.434 |
| cascade | 66.7% | 0.002839 | 1271 | 4251 | 0.0% | 33.3% | 1.000 |
| classifier | 71.7% | 0.073875 | 1236 | 9042 | 23.3% | 28.3% | 19.595 |
| **oracle** | **100.0%** | **0.010752** | 1424 | 5192 | 0.0% | 0.0% | 1.000 |

Three findings worth pulling out (the full generated report lives in [`reports/summary.md`](reports/summary.md), chart in [`reports/frontier.svg`](reports/frontier.svg) — both produced offline by `npm start -- report`):

- **The routing prize is large.** The oracle passes all 60 tasks for $0.011 — 4.8× cheaper than the cheapest always-passing fixed config (`mini-hi`, $0.052) and 63× cheaper than `full-hi`. Most tasks genuinely pass on the smallest model at minimal effort; perfect routing captures all of it.
- **Cascade never escalated — the honest negative result.** Its structural checks (which cannot peek at ground truth) pass whenever an answer is *well-formed*, and the cheap config's misses are all confidently wrong rather than malformed. A structure-only cascade rides `fixed:nano`'s exact cost and pass rate.
- **The classifier lands in an awkward middle**: 71.7% pass at 7× nano's cost, over-routing easy prompts and still under-routing 28.3%. Its honestly held-out pass rate (train half excluded) is 75.9%.

## Setup

```
npm install
```

- Node.js 22+ (runs via `tsx`, no build step needed for dev).
- Environment variables `AZURE_OPENAI_ENDPOINT` and `AZURE_OPENAI_API_KEY` — required **only** by `run`, and only when there are uncached (task × config) pairs left to execute. `eval` and `report` never touch the API and need no credentials — **with the shipped cache, you can run both without any Azure account.**

## Usage

```
npm start -- run
npm start -- eval [--policy policies/v1.yaml]
npm start -- report [--policy policies/v1.yaml]
```

- **`run`** — executes all tasks × all configs against the Azure OpenAI API and appends to `data/cache.jsonl`. Idempotent: already-cached pairs are skipped (a fully cached second run executes zero calls and needs no credentials). This is the **only** command that calls the API.
- **`eval`** — replays all routing strategies offline against the cache, prints the comparison table (pass rate, cost, p50/p95 latency, over/under-routing, regret, plus an oracle row), and rewrites `data/decisions.jsonl`. Default policy: `policies/v1.yaml`.
- **`report`** — re-runs the same offline evaluation and writes `reports/frontier.svg` (cost/quality frontier) and `reports/summary.md`. Requires `data/decisions.jsonl` to exist, i.e. run `eval` first, and use the same `--policy` that `eval` used.

Pipeline order: `run` → `eval` → `report`. With the shipped cache, start at `eval`.

### Run cost

A cold-cache `run` makes 60 tasks × 5 configs = **300 API calls** (the full run behind the shipped results cost under a dollar at list prices). Reported dollar costs are computed at write time from the per-1M-token rates in `data/prices.json`, which match Azure's published gpt-5-family list prices as of 2026-08.

### Bringing your own Azure resource

`data/configs.json` maps config ids to deployment names (`gpt-5-nano`, `gpt-5-mini`, `gpt-5`) and sets `api_version` (`2025-01-01-preview` — new enough to accept `reasoning_effort`). Point the env vars at any Azure OpenAI resource with deployments by those names, or edit the deployment names to match yours. Note that a config with effort `"none"` sends `reasoning_effort: "minimal"` on the wire — gpt-5-family models default to *medium* effort when the parameter is omitted, which would silently inflate the cheap tiers.

### Routing policies — what v1 says

Policies are versioned YAML files consumed only by `eval` and `report` (never by `run` — routing is simulated against the cache). The policy's `version` field is stamped into every `data/decisions.jsonl` row as `policy_version`, so results always trace back to the policy that produced them. Files are parsed by a hand-rolled YAML-subset parser (`src/core/policy.ts`): comments, 2-space indentation, and block lists only.

The shipped [`policies/v1.yaml`](policies/v1.yaml) configures the two adaptive strategies:

- **`cascade`** — an escalation ladder `nano → mini → full`, tried cheapest-first, plus a structural check with `min_length: 1`: any non-empty response counts as structurally sound (exact-grader answers can legitimately be a single character, so a higher floor would force spurious escalations). The shipped run shows the consequence: cascade **never escalated**, because the cheap config's wrong answers were all well-formed — structural inspection can't catch "confidently wrong." Raising `min_length` or adding stricter checks is the first lever to experiment with.
- **`classifier`** — routes on prompt-derived difficulty: each prompt gets a feature-based score (range 0–13), and `thresholds` map it onto the ladder — score ≤ `easy_max` (2) → first rung, between → middle rung, ≥ `hard_min` (5) → last rung. `seed: 42` and `train_split: 0.5` drive the seeded PRNG behind the honest 50/50 train/eval split; the comparison table footnotes the held-out-only pass rate.

The YAML file itself is commented knob-by-knob and is the source of truth.

### The task-set verification gate

Ground truth is guarded by a draft-marker mechanism: while `data/tasks.jsonl` begins with a `# STATUS: DRAFT` comment line, **`run` refuses to execute** (clear error, non-zero exit, nothing spent) until a human hand-verifies every `expected` value and removes the marker — bad ground truth would poison every number downstream. The shipped 60-task set has been verified and is final; the gate re-arms automatically if you add draft-marked tasks of your own.

Also note: cache lines are **frozen at write time**. Later changes to `prices.json` or to a grader do not retro-update cached `cost_usd`/`pass` values — the idempotent skip keeps existing lines as-is. To re-price or re-grade, delete the affected cache lines and rerun.

### ⚠ Security note

Grading `unit_test` tasks executes **model-generated code** locally in a `node --test` subprocess (30 s timeout, temp dir, no further sandboxing). This happens during `run` (at grade time) — treat it accordingly and don't point `run` at untrusted task sets or models you wouldn't execute code from.

## Architecture

```
src/index.ts              CLI entry: arg parsing, wiring, output printing only
src/core/tasks.ts         load + validate tasks.jsonl (incl. draft-marker detection)
src/core/graders.ts       the four graders (exact, json_schema, contains_all, unit_test). Pure.
src/core/metrics.ts       oracle + all metric computations. Pure.
src/core/evaluate.ts      offline evaluation orchestration (deterministic replay). Pure.
src/core/report.ts        frontier SVG + summary markdown renderers. Pure.
src/core/strategies/      one file per strategy (5 fixed baselines, cascade, classifier)
src/core/policy.ts        load + validate versioned policy files (YAML subset)
src/adapters/openai.ts    the ONLY file that touches the API
src/adapters/cache.ts     read/write cache.jsonl + decisions.jsonl, idempotency
src/adapters/unit-test-runner.ts  runs unit_test grader fixtures in a subprocess
data/                     tasks.jsonl, cache.jsonl, decisions.jsonl, prices.json, configs.json
policies/                 v1.yaml, ... (versioned routing policies)
test/                     one test file per core module
```

Core is pure — no I/O, no clock, no API access inside `src/core/`. All randomness is seeded (the classifier's train/eval split uses the seed in the policy file), so the same policy + the same cache produce a **byte-identical** `data/decisions.jsonl` on every `eval`.

Outputs land in:

- `data/cache.jsonl` — one line per task × config (written by `run`)
- `data/decisions.jsonl` — one line per task × strategy (rewritten by `eval`)
- `reports/frontier.svg`, `reports/summary.md` — written by `report`

## Testing

```
npm test        # node:test suite
npm run build   # tsc type-check + emit
```

## Docs & extending

Where everything lives:

- [`CLAUDE.md`](CLAUDE.md) — the binding spec: file schemas (`tasks.jsonl`, `cache.jsonl`, `decisions.jsonl`), the four graders' exact semantics, the `Strategy` plug-in interface, and the metric definitions. It doubles as the AI working agreement the project was built under.
- [`PLAN.md`](PLAN.md) — the implementation plan: task breakdown, ambiguity rulings, assumptions, and explicit non-goals.
- [`PROGRESS.txt`](PROGRESS.txt) — the per-task build log, including review verdicts and flagged rulings.
- [`reports/summary.md`](reports/summary.md) + [`reports/frontier.svg`](reports/frontier.svg) — **the generated offline report from the shipped benchmark run.** Regenerate any time with `npm start -- report` (free, reads only the cache).
- [`policies/v1.yaml`](policies/v1.yaml) — the shipped routing policy, explained in [Routing policies](#routing-policies--what-v1-says) above.

Three ways to extend it:

- **Add a routing strategy** — implement the `Strategy` interface (`src/core/types.ts`) in a new `src/core/strategies/<name>.ts`, then register it in `createAllStrategies()` in `src/core/strategies/index.ts` (name uniqueness is enforced; the oracle is deliberately *not* a strategy — it reads the answer key, which no routable strategy may do). `npm start -- eval` then scores it against the existing cache for free.
- **Add tasks** — append lines to `data/tasks.jsonl` and put the `# STATUS: DRAFT` marker back on line 1; `run` refuses to spend money until the expected values are human-verified and the marker removed. Grader semantics are in CLAUDE.md.
- **Try a new policy** — copy `policies/v1.yaml` to `v2.yaml`, adjust the knobs (cascade `min_length`, classifier thresholds), and run `eval --policy policies/v2.yaml` followed by `report --policy policies/v2.yaml` — entirely offline.

## License

MIT — see [LICENSE](LICENSE).
