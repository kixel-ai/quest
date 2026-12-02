# [S] Have the ci audit optimize weekly suites into the nightly

## Goal

The shipped `ci` audit (`assets/audits/ci.md`) treats a `weekly` suite as a debt to pay down rather than a permanent home: each run optimizes weekly suites toward the nightly budget and moves into the nightly each one that fits warm and gives a repeatable verdict, treating nightly scheduling and release gating (`release-gate` membership, which causes failures to [file m0 quests](/quest/m0/ci/red-suites.md) and hold releases) as separate decisions. What still doesn't fit stays weekly and signal-only, with its measured gap recorded for the next run.

Non-goals: changing the nightly's 5–15 minute warm budget, or optimizing any repository's suites in this PR (the audit's runs in moq, rind, and the other repositories with weekly suites do that).

## Plan

Decided 2026-12-01 (maintainer, `/quest-plan` of the m0 release rule): ✅ weekly suites file no m0 quests, "with goal to optimize weekly so it can become nightly", carried by the recurring `ci` audit so every repository with weekly suites works toward it with no per-repository quests (rejected: planning optimization quests in moq and rind now, before their weekly tier exists; recording the goal with nothing to drive it).

- Rewrite the audit's **Tiers** bullet and closing paragraph, which today demote heavy suites to weekly for good. Each run takes the weekly suites cheapest to fit first, optimizes them (scope to changed inputs, the task, compile, and Nix caches, sharding, fixed seeds or a pinned corpus for fuzz and mutation runs, native runners over emulation), and moves to the nightly any whose warm time fits the remaining budget and whose verdict repeats on the same inputs, treating nightly scheduling and release gating (`release-gate` membership) as separate decisions (a signal-only suite can run nightly without gating releases or filing `m0` blockers). Demoting a nightly suite to weekly stays allowed only when it can't fit after optimizing, with the gap recorded.
- The next stub records each weekly suite's warm time, what was tried, and the gap to the budget, so the next run starts from it.
- Keep the audit's scope line and the `cost` audit's split of ownership unchanged.

## Related

- [Audit scheduled CI and cold builds](/quest/m1/audit-ci.md) - the next run that follows the new text
- [Warm, scoped nightly batches](/quest/m0/ci/nightly-batch.md) - defines the `weekly` tier and the nightly budget
