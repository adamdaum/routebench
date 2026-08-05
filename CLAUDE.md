# Routebench

An **offline benchmarking harness** that compares LLM routing strategies against a labeled task set. It runs every task through every model config **once**, caches all responses, then evaluates routing strategies **offline against the cache** — including an oracle bound. The router implementations are simple plug-ins; the measurement loop is the product.

---

## Working Agreement — read before any action

- **Important!** Implement ONE task from `PLAN.md` at a time — a single task only.
- Always spawn a fresh subagent for a new task, to manage context.
- Show a diff summary before moving to the next task.
- Revew the task code against the requirement for each task with a review agent you created once at the beginning of the plan execution; if the requirement is not fully met, fix it.
- Do not refactor any unrelated code.
- If a requirement is ambiguous, **ask** instead of assuming.
- Atomic commit after every completed task.
- Never claim something works — run the tests and show me the output.
- Do not add dependencies without asking. Node stdlib + `openai` client + `tsx`/`typescript` only unless I approve otherwise.
- **Never call the API during `eval` or `report`.** Only the `run` command spends money. If a strategy or metric seems to need a live call, stop and ask — the design is wrong.

## Explicitly out of scope — do not build

Web UI or HTTP server · database (flat files only) · live routing endpoint/proxy · retries beyond simple exponential backoff · streaming · multi-tenancy · semantic cache (stretch goal, only if I explicitly ask) · any framework.

---

## Stack & Constraints

- TypeScript, strict mode, Node.js 22+. Run via `tsx` (no build step needed for dev; `npm run build` = `tsc` type-check + emit).
- No database, no external services beyond the Azure OpenAI API.
- All state is flat files on disk: JSONL for data, YAML/JSON for policies, JSON for prices.
- All randomness seeded (classifier split, any sampling) — two runs of `eval` must produce identical output.

## Model configs (the routing axis is model × reasoning effort)

| Config id | Deployment | Reasoning effort |
| --------- | ---------- | ---------------- |
| `nano`    | gpt-5-nano | none             |
| `mini`    | gpt-5-mini | none             |
| `mini-hi` | gpt-5-mini | medium           |
| `full`    | gpt-5      | low              |
| `full-hi` | gpt-5      | high             |

Config ids are the canonical identifiers used in the cache, decision log, and policies. Deployment names and prices are data (`configs.json`, `prices.json`), never hard-coded.

---

## Contracts

### CLI (three commands, via `npm start -- <command>`)

- `run` — executes all tasks × all configs against the API, writes `data/cache.jsonl`. **Idempotent:** skips (task_id, config) pairs already in the cache. The ONLY command that calls the API.
- `eval [--policy policies/<name>.yaml]` — evaluates all strategies offline against the cache; prints the comparison table; writes `data/decisions.jsonl`.
- `report` — writes the cost/quality frontier chart (SVG or ASCII) and a summary markdown to `reports/`.

### Task set requirements

- **60 tasks: 20 easy, 20 medium, 20 hard** (tier definitions: easy = extraction/classification/format conversion; medium = constrained summarization, single-function code; hard = multi-step reasoning, edge-case code, ambiguous instructions).
- Every grader type is used by at least 8 tasks; prefer deterministic graders (`exact`, `contains_all`, `json_schema`) — use `unit_test` only where code is the natural output.
- **Authoring workflow:** YOU (the agent) write candidate tasks directly as edits to `tasks.jsonl` — do not call the API to generate them and do not build a generation script. Mark the file with a header comment `# STATUS: DRAFT — pending human verification` until I have hand-verified every `expected` value and tell you to mark it final. `run` must refuse to execute while the draft marker is present.

### tasks.jsonl (one task per line)

```json
{ "id": "t042", "tier": "easy|medium|hard", "prompt": "...",
  "grader": "exact|json_schema|contains_all|unit_test",
  "expected": <grader-specific, see below> }
```

### Grader semantics (pure functions: `grade(response: string, expected) → boolean`)

- `exact` — trimmed, case-sensitive equality with `expected: string`.
- `json_schema` — response parses as JSON and every key/value in `expected: object` is present and equal (extra keys allowed).
- `contains_all` — every string in `expected: string[]` appears in the response (case-insensitive).
- `unit_test` — response is code; `expected: { testFile: string }` names a test file that imports the extracted code and passes.

### cache.jsonl (one line per task × config — the ground truth everything reads)

```json
{
  "task_id": "t042",
  "config": "mini",
  "response": "...",
  "tokens_in": 812,
  "tokens_out": 214,
  "latency_ms": 1430,
  "cost_usd": 0.00091,
  "pass": true,
  "ts": "2026-07-20T..."
}
```

`cost_usd` is computed from `prices.json` at write time: `{ "<config>": { "in_per_1m": <usd>, "out_per_1m": <usd> } }`.

### Strategy interface (every strategy is a plug-in; no exceptions)

```ts
type Decision = { config: ConfigId; reason: string; escalated?: boolean };
type Strategy = {
  name: string;
  route(task: Task, cache: CacheIndex, policy: Policy): Decision;
};
```

Strategies read the cache to _simulate_ outcomes (e.g., cascade checks whether the cheap config passed); they never call the API. The oracle is computed in metrics, not implemented as a strategy.

### decisions.jsonl (one line per task × strategy)

```json
{
  "task_id": "t042",
  "strategy": "cascade",
  "config": "mini",
  "reason": "structural check passed on first attempt",
  "escalated": false,
  "policy_version": "v1",
  "cost_usd": 0.00091,
  "pass": true
}
```

### Metrics (computed per strategy in `eval`; definitions are binding)

- **pass_rate** — fraction of tasks passed
- **total_cost_usd**, **p50 / p95 latency** (escalations sum both hops' latency and cost)
- **over_routing_rate** — chose a config costlier than the oracle's when the oracle's would have passed
- **under_routing_rate** — chose a config that failed where some costlier config passes
- **regret** — total_cost ÷ oracle_cost, over tasks where both pass

---

## Architecture

```
src/index.ts              CLI entry: arg parsing, wiring, output printing ONLY
src/core/tasks.ts         load + validate tasks.jsonl
src/core/graders.ts       the four graders. Pure. No I/O.
src/core/metrics.ts       oracle + all metric computations. Pure.
src/core/strategies/      one file per strategy, all implementing Strategy
src/core/policy.ts        load + validate versioned policy files
src/adapters/openai.ts    the ONLY file that touches the API
src/adapters/cache.ts     read/write cache.jsonl + decisions.jsonl, idempotency
data/                     tasks.jsonl, cache.jsonl, decisions.jsonl, prices.json, configs.json
policies/                 v1.yaml, ... (versioned routing policies)
test/                     one test file per core module
```

**Core is pure:** no I/O, no clock, no API access inside `src/core/`. Time and randomness are injected. This is what makes deterministic replay testable.

## Conventions

- Small functions, simple code. Meaningful names; no abbreviations for constants, variables, or functions.
- Errors: typed and thrown at boundaries, never swallowed.
- No `console.log` in library code — return values; log at the entry point.
- `strict: true`; no `any` without a comment justifying it.

## Testing

- Run: `npm test` (node:test). Every core function gets: happy path, empty input, boundary case.
- Required tests (non-negotiable): each grader against passing AND failing responses · metrics against a tiny hand-computed fixture cache (assert exact numbers) · **deterministic replay** — same policy + same cache ⇒ byte-identical decisions.jsonl · cascade escalation triggers · `run` idempotency (second invocation adds zero cache lines).
- A change isn't finished until all tests pass and I've seen the output.

## Definition of Done

- `npm test` green, output shown.
- `npm run build` completes cleanly.
- `npm start -- run` populates the cache (or skips, if populated); `eval` prints the strategy comparison table; `report` writes the frontier chart.
- `README.md` documents one-command usage for all three commands.

## Known traps — flag when you reach them, do not silently handle

- Bad ground truth poisons every number: task `expected` values are hand-verified by ME; generate candidates but never mark the task set final yourself.
- Classifier train/eval split must be held out honestly (seeded split; never train on the eval half).
- Escalated requests must sum BOTH hops in cost and latency, or cascade numbers will look better than reality.
