# [M] Keep ClickHouse reporting queries within the restricted reader budget during the gate

## Goal

Run the server suite alongside the other gate tasks without timing out in queries under the production reader profile.

## Plan

During [host history](https://github.com/kixel-ai/quest/pull/2042), the macOS gate reached the schema assertions but ClickHouse returned HTTP 408 (code 159) on `v_pr_cost`, `v_escaped_bugs`, `v_model_cells`, `ui_tiebreaker_escapes` and `ui_rules_deltas`. The model query reported 19.17 s against the reader's 10 s limit. [Fixture setup](https://github.com/kixel-ai/quest/pull/2041) addresses migration time separately.

Measure the expensive query stages and gate contention. Reduce the work or scheduling contention, preserve the reader profile and coverage, and verify with the server suite and normal gate.
