# Telemetry, experiment, and accounting accuracy

## Goal

Eliminate silent cost, token, experiment, finding-ROI, and escape-rate accounting skew across `packages/server`, `packages/core`, `packages/cli`, and `packages/land`, so ClickHouse views, `kixel.quest` dashboards, and A/B readouts match ground truth without silent drops, double-counting, or arm contamination.

Non-goals: request-time `dated.json` pricing in `token-max` (tracked upstream in [kixel-ai/token-max#520](https://github.com/kixel-ai/token-max/issues/520)), re-opening `claude-ask` enrollment (being ended by experiments-opus-effort-and-m-single-seat.md, [PR #2612](https://github.com/kixel-ai/quest/pull/2612)), or changing shipped model ladders.

## Related

- [Reliability and agent error-DX hardening](/quest/m0/reliability/README.md) - holds the companion telemetry flush quarantine and GitHub forge/queue-truth quests from the same audit
- [Unified A/B experiment framework](/quest/m1/experiments/README.md) - depends on unbiased experiment and cost accounting for readouts
