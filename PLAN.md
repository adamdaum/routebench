# Routebench — Implementation Plan

## Context

The repo is empty except for CLAUDE.md, which fully specifies an **offline benchmarking harness** for LLM routing strategies: `run` executes 60 labeled tasks against 5 Azure OpenAI model configs once and caches everything; `eval` replays routing strategies offline against that cache (including an oracle bound); `report` renders the cost/quality frontier. This plan decomposes that spec into one-commit tasks.

**Mapping the ordering constraint onto this codebase** (CLAUDE.md explicitly forbids an HTTP server): "the registry" → the strategy plug-in registry (`src/core/strategies/` + its index), "the HTTP layer" → the outermost I/O boundary (`src/adapters/` + CLI wiring in `src/index.ts`). Flagged again under Ambiguities.

Per the working agreement: one task at a time, fresh subagent per task, diff summary shown after each, atomic commit per task.

---

## Tasks

Each task lists: files / acceptance criteria / exact verify command. `npm test` must stay green cumulatively from task 4 onward; `npm run build` from task 3 onward.

### A. Scaffolding

**1. ✅ Commit this task list as PLAN.md** (the working agreement drives implementation from it)
- Files: `PLAN.md`
- Accept: PLAN.md at repo root contains this numbered list; tasks get checked off as completed
- Verify: `git show --stat HEAD`

**2. ✅ npm scaffolding**
- Files: `package.json`, `.gitignore`
- Accept: `"type": "module"`, engines node ≥22; devDeps exactly `typescript`, `tsx`, `@types/node` + dep `openai` (nothing else); scripts: `start` = `tsx src/index.ts`, `test` = node:test via tsx over `test/`, `build` = `tsc`; `.gitignore` covers `node_modules/`
- Verify: `npm install`

**3. ✅ TypeScript config + shared contract types**
- Files: `tsconfig.json`, `src/core/types.ts`
- Accept: `strict: true`, NodeNext; `types.ts` encodes every binding contract from CLAUDE.md: `ConfigId`, `Task`, `GraderName`, `CacheEntry`, `CacheIndex`, `Decision`, `Strategy`, `Policy`, `UnitTestRunner` (injected fn type — see task 4)
- Verify: `npm run build`

### B. Pure core (no I/O, no clock, no API)

**4. ✅ The four graders**
- Files: `src/core/graders.ts`, `test/graders.test.ts`
- Accept: `exact`, `json_schema`, `contains_all` per binding semantics; `unit_test` stays **pure** by taking an injected runner `(code, testFile) => boolean`; code-fence extraction from responses is a pure, exported, tested function. Required tests: every grader against a passing AND a failing response
- Verify: `npx tsx --test test/graders.test.ts` (and `npm test`)

**5. ✅ Task parsing + validation + draft-marker detection**
- Files: `src/core/tasks.ts`, `test/tasks.test.ts`
- Accept: `parseTasks(fileContent: string)` (pure — disk reads happen at the boundary); `#`-prefixed lines treated as comments; `isDraft(fileContent)` detects the `# STATUS: DRAFT` marker; validates id/tier/grader and grader-specific `expected` shape; rejects duplicate ids; tests cover happy/empty/boundary
- Verify: `npm test`

**6. ✅ Metrics + oracle**
- Files: `src/core/metrics.ts`, `test/metrics.test.ts`
- Accept: oracle (cheapest passing config per task), `pass_rate`, `total_cost_usd`, p50/p95 latency, `over_routing_rate`, `under_routing_rate`, `regret` — exactly per the binding definitions; **escalated decisions sum both hops' cost AND latency** (hops reconstructed as the policy-ladder prefix ending at the chosen config — see Ambiguity 4). Required test: tiny hand-computed fixture cache with exact-number assertions, including one escalated case
- Verify: `npm test`

**7. ✅ Policy load + validation**
- Files: `src/core/policy.ts`, `test/policy.test.ts`
- Accept: `parsePolicy(fileContent: string)` handling a minimal YAML subset (scalars, nested maps, string lists) — hand-rolled to honor the no-new-dependencies rule (see Ambiguity 10); mandatory `version` field; unknown keys rejected
- Verify: `npm test`

### C. Task-set authoring (draft data — starts human verification early)

Authored by the agent as direct file edits — no API calls, no generator script. `data/tasks.jsonl` carries `# STATUS: DRAFT — pending human verification` as its first line throughout. Placed before the registry so `expected`-value verification can proceed while coding continues. Split: 52 deterministic-grader tasks + exactly 8 `unit_test` tasks (the minimum), because each `unit_test` task needs a companion fixture file and the 2-file-per-task limit applies.

**8. ✅ 20 easy tasks** (extraction / classification / format conversion; `exact` / `json_schema` / `contains_all`)
- Files: `data/tasks.jsonl`, `test/task-set.test.ts` (asserts every line parses + validates; ≥20 easy)
- Verify: `npm test`

**9. ✅ 16 medium tasks, deterministic graders** (constrained summarization, etc.)
- Files: `data/tasks.jsonl`, `test/task-set.test.ts` (tightened)
- Verify: `npm test`

**10. ✅ 16 hard tasks, deterministic graders** (multi-step reasoning, ambiguous instructions)
- Files: `data/tasks.jsonl`, `test/task-set.test.ts` (tightened)
- Verify: `npm test`

**11. ✅ (×8, one commit each) One `unit_test` task per commit** — 4 medium (single-function code), 4 hard (edge-case code)
- Files per commit: `data/tasks.jsonl` (one new line), `data/unit-tests/tNNN.test.ts` (its fixture, importing the extracted code)
- Accept: fixture runs under `node --test`; referenced by `expected.testFile`
- Verify: `npm test`

**12. ✅ Final task-set distribution assertions**
- Files: `test/task-set.test.ts`
- Accept: exactly 20/20/20 per tier; every grader used by ≥8 tasks; every `unit_test` fixture file exists; ids unique and sequential (t001–t060)
- Verify: `npm test`

**→ GATE (human):** hand-verify every `expected` value. The draft marker stays until the task set is explicitly marked final (task 28).

### D. Strategy registry

**13. ✅ Fixed baselines**
- Files: `src/core/strategies/fixed.ts`, `test/fixed.test.ts`
- Accept: factory producing 5 strategies (`fixed:nano` … `fixed:full-hi`) — the frontier anchors; each returns its config with a reason, never escalates
- Verify: `npm test`

**14. ✅ Cascade**
- Files: `src/core/strategies/cascade.ts`, `test/cascade.test.ts`
- Accept: walks the policy ladder; escalation gate is a **structural check** on the cached cheap response (JSON parses / non-empty / code fence present, chosen by grader type) — NOT the ground-truth `pass` bit, which would leak labels (Ambiguity 3); sets `escalated: true` with a reason. Required test: escalation triggers (structural check fails on cheap → escalates; passes → stays)
- Verify: `npm test`

**15. ✅ Classifier router**
- Files: `src/core/strategies/classifier.ts`, `test/classifier.test.ts`
- Accept: difficulty classifier over **prompt-text features only** (length, code/JSON markers, keyword signals — never `task.tier`, see Ambiguity 9); seeded 50/50 train/eval split (seed + params from policy; tiny in-repo PRNG); tests assert split determinism and zero train/eval overlap (known trap: honest holdout)
- Verify: `npm test`

**16. ✅ Strategy registry**
- Files: `src/core/strategies/index.ts`, `test/strategies-registry.test.ts`
- Accept: all strategies registered and exported as `Strategy[]`; names unique; oracle is NOT among them (it lives in metrics)
- Verify: `npm test`

**17. ✅ Offline evaluation (pure orchestration)**
- Files: `src/core/evaluate.ts`, `test/replay.test.ts`
- Accept: `evaluate(tasks, cacheIndex, policy, strategies)` → decision rows (with `policy_version`, summed hop costs, pass from final config) + per-strategy metrics + the **canonical decisions.jsonl string** (stable ordering, no timestamps). Required test: deterministic replay — same policy + same cache ⇒ **byte-identical** output across two invocations
- Verify: `npm test`

### E. I/O boundary (adapters, data files, CLI wiring)

**18. ✅ Model config + price data**
- Files: `data/configs.json`, `data/prices.json`
- Accept: 5 configs exactly matching the CLAUDE.md table (deployment, reasoning effort); prices keyed by config id with `in_per_1m` / `out_per_1m` — **placeholder rates pending human confirmation** (every cost number depends on them)
- Verify: `node -e "JSON.parse(require('fs').readFileSync('data/configs.json','utf8'));JSON.parse(require('fs').readFileSync('data/prices.json','utf8'));console.log('ok')"`

**19. ✅ Cache adapter + idempotency**
- Files: `src/adapters/cache.ts`, `test/cache.test.ts`
- Accept: parse `cache.jsonl` → `CacheIndex`; `missingPairs(tasks, configs, index)` drives idempotency; append cache lines; write the decisions string from task 17. Required test: fully-cached input ⇒ empty missing-pairs plan (run idempotency at unit level)
- Verify: `npm test`

**20. ✅ Unit-test runner (the impure half of the `unit_test` grader)**
- Files: `src/adapters/unit-test-runner.ts`, `test/unit-test-runner.test.ts`
- Accept: writes extracted code to a temp module, spawns `node --test` against the task's fixture file, returns pass/fail; injected into the grader from the boundary. Test generates its own temp fixtures (no repo-file sprawl)
- Verify: `npm test`

**21. ✅ Azure OpenAI adapter — the ONLY file that touches the API**
- Files: `src/adapters/openai.ts`, `test/openai-adapter.test.ts`
- Accept: builds requests per config (deployment name, reasoning effort when set); captures token usage; computes `cost_usd` from prices at write time; simple exponential backoff (3 attempts, 1s/2s/4s); credentials from `AZURE_OPENAI_ENDPOINT` / `AZURE_OPENAI_API_KEY`. Tests use an injected fake client — **no network in tests, ever**
- Verify: `npm test`

**22. ✅ CLI: `run`**
- Files: `src/index.ts`, `test/cli.test.ts`
- Accept: wiring only — loads tasks, **refuses with a clear error + non-zero exit while the draft marker is present**, plans missing pairs, calls the adapter, grades at write time (`unit_test` via the injected runner), appends cache lines, prints executed/skipped counts. Subprocess tests in a temp cwd: draft refusal, missing tasks file — no live API in tests, ever
- Verify: `npm start -- run` → refuses with the draft-marker message (spends nothing; the free negative test), plus `npm test`

**23. ✅ Policy v1**
- Files: `policies/v1.yaml`, `test/policy.test.ts` (loads the real file)
- Accept: `version: v1`; cascade ladder (e.g. nano → mini → full) + structural-check settings; classifier seed/split/thresholds; parses through task 7's loader
- Verify: `npm test`

**24. ✅ CLI: `eval`**
- Files: `src/index.ts`, `test/cli.test.ts`
- Accept: `eval [--policy policies/<name>.yaml]` (default `policies/v1.yaml`); clean error if cache missing; runs `evaluate`, writes `data/decisions.jsonl` (full rewrite, not append), prints the comparison table (per strategy: pass_rate, total cost, p50/p95, over/under-routing, regret + an oracle row). **No code path here can reach the API.** Subprocess tests with a fixture cache in a temp cwd: table printed; decisions file byte-stable across two invocations
- Verify: `npm start -- eval` (before cache exists: clean "no cache — run first" error), plus `npm test`

**25. ✅ Report generator (pure)**
- Files: `src/core/report.ts`, `test/report.test.ts`
- Accept: pure functions producing the frontier **SVG string** (x = total cost, y = pass rate; one point per strategy + the 5 fixed configs + oracle) and the summary **markdown string**
- Verify: `npm test`

**26. ✅ CLI: `report`**
- Files: `src/index.ts`, `test/cli.test.ts`
- Accept: writes `reports/frontier.svg` + `reports/summary.md`; clean error if decisions.jsonl missing. Subprocess test with fixture decisions asserts both files are written
- Verify: `npm start -- report` (clean error pre-decisions), plus `npm test`

**27. ✅ README**
- Files: `README.md`
- Accept: one-command usage for all three commands, required env vars, run-cost note (300 calls), the draft-marker gate explained
- Verify: `npm start` (usage output lists the same three commands the README documents)

### F. Sign-off + end-to-end (blocked on human)

**28. Remove the draft marker** — only after every `expected` value has been hand-verified and sign-off given
- Files: `data/tasks.jsonl`
- Verify: `npm start -- run` proceeds past validation (requires Azure env vars; will spend money)

**29. End-to-end Definition of Done** — no file changes
- Verify, in order:
  1. `npm start -- run` (populates cache: 60 × 5 = 300 calls)
  2. `npm start -- run` again (idempotency: "0 executed" — required check)
  3. `npm start -- eval` (prints the strategy comparison table)
  4. `npm start -- report` (writes frontier chart + summary)
  5. `npm test` and `npm run build` (both green)

---

## Ambiguities found (pending rulings)

1. **The ordering constraint mentions "the registry" and "the HTTP layer" — neither exists in CLAUDE.md, and an HTTP server is explicitly out of scope.** Mapped: registry → strategy plug-in registry, HTTP layer → I/O boundary (adapters + CLI). Confirm that's what was meant.
2. **The strategy set is never enumerated.** Cascade is referenced by example; a classifier is implied by the "classifier train/eval split" trap. Proposal: 5 fixed baselines + cascade + classifier. Amend as needed.
3. **Cascade's escalation gate.** The spec says "cascade checks whether the cheap config passed," but the example decision reason says "structural check passed." Using the cached ground-truth `pass` bit means routing on the answer key — a real router can't do that. Plan: structural checks; a policy option could enable cached-pass mode for an upper-bound variant if wanted.
4. **The decisions.jsonl line can't support the binding metrics on its own.** It carries no `latency_ms` and no hop history, yet p50/p95 must sum both hops for escalations. Resolution: `eval` computes metrics from enriched in-memory decisions (hop list reconstructed as the policy-ladder prefix ending at the chosen config) joined to the cache; the serialized line stays exactly per spec. If a strategy could ever skip rungs the ladder-prefix rule breaks — confirm it, or approve adding `hops`/`latency_ms` fields to the line (a schema change).
    - Related: is the escalated `cost_usd` **written to the file** the two-hop sum or the final hop's cost? The metric definitions demand the sum, and the known-traps section says under-summing flatters cascade — plan writes the sum. Confirm.
5. **Classifier honesty vs. the comparison table.** With a 50/50 split, the classifier's decisions on its train half are in-sample. If the table covers all 60 tasks its row is flattered. Proposal: table over all 60 for every strategy, plus a footnoted held-out-only pass_rate for the classifier. Needs a ruling.
6. **`unit_test` grader vs. "graders are pure / core has no I/O".** Running a test file requires process execution. Resolved by injection: the pure grader takes a runner function; the real runner lives in `src/adapters/unit-test-runner.ts` (an architecture addition).
7. **Oracle edge cases.** (a) Tasks where NO config passes: excluded from regret (spec: both pass) and over-routing ("oracle's would have passed") by definition; for the oracle's total-cost row, charge the cheapest config's cost on those tasks and report the all-fail count separately. (b) Denominators for over/under-routing rates are unspecified — proposal: tasks with a passing oracle. (c) A task whose chosen config failed while only *cheaper* configs pass fits neither over- nor under-routing per the literal definitions — it stays in neither bucket. Confirm all three.
8. **Where orchestration lives.** `index.ts` is "wiring only" and the architecture lists no eval/report modules, yet deterministic-replay must be testable. Additions: `src/core/evaluate.ts` and `src/core/report.ts` (both pure), plus `src/core/types.ts`.
9. **May strategies read `task.tier`?** It's effectively the difficulty label — a tier-lookup router would be trivially near-oracle. Assumption: strategies may use prompt text only; tier is reserved for metrics/reporting.
10. **YAML policies vs. the dependency allowlist (hard conflict).** The CLI contract shows `--policy policies/<name>.yaml`, but Node's stdlib has no YAML parser and CLAUDE.md forbids new dependencies without asking. Plan: hand-rolled minimal YAML-subset parser in `policy.ts` (it also accepts JSON). Alternatives needing approval: the `yaml` package, or switching policies to JSON (task 7 shrinks either way).
11. **`json_schema` is not JSON Schema.** The name suggests schema validation but the binding semantics describe subset-equality — and don't say whether it recurses. Plan: recursive subset match (extra keys allowed at every level), arrays compared by deep equality, documented as not real JSON Schema.
12. **`regret` arithmetic.** Ratio of summed costs (`sum(strategy cost) / sum(oracle cost)`), not a mean of per-task ratios, restricted to tasks where both the strategy's chosen config and the oracle's config pass. Confirm.

## Assumptions (unconfirmed)

- Azure OpenAI via `AZURE_OPENAI_ENDPOINT` + `AZURE_OPENAI_API_KEY` env vars; API version and deployment names live in `data/configs.json`.
- `data/prices.json` ships with **placeholder rates to be corrected by hand** — real Azure pricing is not guessed silently.
- Frontier chart = SVG (`reports/frontier.svg`), not ASCII, plus `reports/summary.md`.
- ESM, Node 22, tests via node:test + tsx; only `test/*.test.ts` auto-runs (`data/unit-tests/` fixtures run solely via the unit-test runner).
- `eval` rewrites `decisions.jsonl` wholesale each time (append would break byte-determinism).
- Exactly 8 `unit_test` tasks (the stated minimum) to bound fixture-file count under the 2-file rule.
- Seeded randomness = tiny in-repo PRNG (e.g. mulberry32); seed lives in the policy file.
- Architecture additions beyond the listed tree: `core/types.ts`, `core/evaluate.ts`, `core/report.ts`, `adapters/unit-test-runner.ts`, `data/unit-tests/`, `test/task-set.test.ts`, `test/replay.test.ts`.
- `run` executes sequentially (no concurrency) — simple and rate-limit-friendly; ~300 calls total.
- Task ids `t001`–`t060`, grouped by tier.
- The 2-file-per-task limit is why task-set authoring is split into 12 commits (tasks 8–12, with 11 being ×8).
- Reasoning effort "none" (nano, mini) = the parameter is omitted from the request; `mini-hi`/`full`/`full-hi` send `medium`/`low`/`high`.
- Percentiles are nearest-rank (deterministic); oracle cost ties break by config-table order (nano → full-hi).
- `run` grades at write time — for `unit_test` tasks that means executing model-generated code locally in a `node --test` subprocess, with no sandboxing beyond the subprocess. Flagged rather than silently accepted.
- Cache lines are frozen at write time: later changes to `prices.json` or a grader do NOT retro-update cached `cost_usd`/`pass` (idempotent skip). Documented in README, not auto-detected.
- All paths (`data/`, `policies/`, `reports/`) resolve relative to cwd — which is also how the CLI subprocess tests isolate themselves in temp dirs.
- The draft marker blocks only `run` (spec names only `run`; `eval`/`report` are moot before a cache exists).

## Deliberately NOT doing

- No HTTP server, web UI, live routing endpoint/proxy, database, streaming, multi-tenancy, semantic cache, or framework (explicit out-of-scope list) — despite the "HTTP layer" phrasing in the ordering constraint.
- No API calls anywhere in `eval` or `report` code paths — structurally impossible, not just avoided (only `run` wires the adapter in).
- No API-generated task candidates and no generation script — all 60 authored by hand as file edits.
- Never marking the task set final agent-side — the draft marker survives until explicit human sign-off.
- No dependencies beyond `typescript` / `tsx` / `@types/node` / `openai` (hence the hand-rolled YAML subset).
- No LLM-judge grader; the oracle is computed in metrics, never implemented as a strategy.
- No retries beyond 3-attempt exponential backoff; no CI, no linter config (not requested).

## Verification (end-to-end)

`npm test` + `npm run build` green after every task from their introduction onward. Free CLI checks land early: `npm start -- run` must refuse on the draft marker (task 22) before any money can be spent. Final sequence after human sign-off: `run` → `run` again (0 new cache lines) → `eval` (table) → `report` (SVG + markdown) → `npm test` + `npm run build`.
