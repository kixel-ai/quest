# [S] Reconcile issue ownership with landed quest plans

## Goal

Make an open issue’s `quest` label agree with its owner on the default branch so a closed draft cannot hide it from import.

## Plan

The Plan-or-Close policy already shipped. Compare open same-repository issues with `## Closes` in the landed quest tree. A `## Waiting` reference describes a dependency and can point into another repository. Exercise an abandoned draft, a plan already open for the issue, two reconciliation runs, an active implementation PR and a local blocker with no owner. Keep ordinary local checks usable offline.

## Waiting

- Maintainer: Should Quest import the remaining label drift after the Plan-or-Close policy shipped? [Issue 1279](https://github.com/kixel-ai/quest/issues/1279)
  - Track label reconciliation (Recommended) - an abandoned plan can still leave an unowned issue labeled.
  - Close as sufficiently addressed - manual labeling costs no new automation but still depends on someone catching drift.
- Maintainer: Who should update the `quest` label when landed ownership and GitHub disagree? [Issue 1279](https://github.com/kixel-ai/quest/issues/1279)
  - Reconcile in the trusted landing workflow (Recommended) - set or clear the ownership label idempotently from landed same-repository `Closes` entries and report unowned local waits separately.
  - Ship a read-only reconciliation report - exposes drift without a write credential but leaves repairs manual.
  - Keep the import-time write - less machinery but a closed draft still needs explicit cleanup.
- Maintainer: What should the import skill say about an open planning or implementation PR that already covers an issue? [Issue 1279](https://github.com/kixel-ai/quest/issues/1279)
  - Reuse its tracking and label only landed ownership (Recommended) - check open PRs before proposing work and revisit if the PR closes unmerged.
  - Label as soon as a PR opens and reconcile abandoned PRs - hides active work immediately but needs another reliable cleanup trigger.

## Closes

- [#1279](https://github.com/kixel-ai/quest/issues/1279)
