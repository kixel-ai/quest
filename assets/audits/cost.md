# Cost audit

Goal: CI, tests, builds, and shipped artifacts each earn their cost, with regressions since the last baseline fixed or filed as issues. (Deps belong to `deps`, test coverage to `tests`, instruction size to `instructions`.)

Measure and audit:
- **CI**: table workflows/jobs by unique signal, visibility (gate/alert/report vs invisible log), and runner minutes (sum job timings, not billing; group failures by root cause).
- **Merge gate**: slowest, flakiest, or low-signal steps (compile time included), unnecessary path triggers, and checks still running on PRs instead of the queue/post-merge. Fix flakes at root cause rather than deleting tests.
- **Tests**: per-test timing (record count, profile, threads) weighed against bug-catching value.
- **Build & dev loop**: heaviest crates/packages cold and incremental (repeat an edit before timing), edit-to-signal latency, and recurring flake retries.
- **Artifact size**: growth in binaries, libraries, bundles, and images attributed by package/namespace.

Compare like with like (same target, profile, cache state; prefer recorded history over noisy reruns). Delete what doesn't earn its cost (noting measured cost in the PR), move slow checks post-merge, or file follow-up issues for structural wins (caching, compiler/linker flags, build splits, formal models). Public API, feature, release-target, or build-vs-runtime trade-offs are maintainer decisions. Record baselines (commits, hosts, numbers) and rejected approaches in the next stub.
