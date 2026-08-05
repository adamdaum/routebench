# Routebench report

## Strategy comparison

| strategy | pass_rate | total_cost_usd | p50_ms | p95_ms | over_routing | under_routing | regret | escalations |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| fixed:nano | 66.7% | 0.002839 | 1271 | 4251 | 0.0% | 33.3% | 1.000 | 0 |
| fixed:mini | 76.7% | 0.012092 | 1220 | 5809 | 61.7% | 23.3% | 2.660 | 0 |
| fixed:mini-hi | 100.0% | 0.051799 | 3149 | 13384 | 81.7% | 0.0% | 4.818 | 0 |
| fixed:full | 100.0% | 0.171832 | 2451 | 10636 | 100.0% | 0.0% | 15.981 | 0 |
| fixed:full-hi | 100.0% | 0.682053 | 5409 | 45153 | 100.0% | 0.0% | 63.434 | 0 |
| cascade | 66.7% | 0.002839 | 1271 | 4251 | 0.0% | 33.3% | 1.000 | 0 |
| classifier | 71.7% | 0.073875 | 1236 | 9042 | 23.3% | 28.3% | 19.595 | 0 |
| oracle | 100.0% | 0.010752 | 1424 | 5192 | 0.0% | 0.0% | 1.000 | 0 |

* classifier held-out pass rate: 22/29 (75.9%) — in-sample half excluded

## Reading the frontier

The frontier chart (`frontier.svg`) plots one point per strategy: the x axis is `total_cost_usd` (total spend across all tasks; escalated decisions charge every hop) and the y axis is `pass_rate` (fraction of tasks passed). Up and to the left is better — more tasks passed for less money. The fixed baselines anchor the frontier, the adaptive strategies try to beat them, and the oracle diamond marks the offline upper bound (the cheapest passing config per task, chosen with perfect knowledge) — no strategy can land above and to the left of it on the same cache.
