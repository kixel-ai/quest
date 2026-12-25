# Prevent open PR buildup

## Goal

Keep open PRs bounded to active, landable work across `quest`-managed repositories by adding mechanical PR exit paths and zero-coordinator landing in `quest`: auto-closing superseded PRs on merge, auto-merging `## Waiting`-gated add-only planning PRs, auto-enqueuing clean reviewed PRs from the CLI, parking long-blocked drafts back into `quest/` with pre-start `## Hosts` checks, and shipping a reusable bot auto-landing workflow.

Non-goals: adding a hard or soft WIP cap in `quest next` (explicitly rejected by the maintainer), changing private host schedules/deploys or org-wide repository rollouts (owned by `kixel-ai/dotfiles`), or modifying model ladders and `quest gate`.

## Related

- [Unify PR landability evaluation into one pure policy in core](/quest/m1/cli-redesign/pr-policy-evaluator.md) - shared `evaluatePr(facts, mode)` policy state machine
- [Consolidate PR lifecycle under quest pr with session-bound holds](/quest/m1/cli-redesign/pr-lifecycle-and-session-holds.md) - `quest pr <verb>` CLI surface
- [Guard active merge-queue picks in quest iterate and stop writer thrash loops](/quest/m0/iterate-queue-guard-and-thrash.md) - queue-cancellation and retry-thrash guards
- [Retire quest implementer, relax question hooks, and guard CLI/doc and issue drift](/quest/m1/cli-hooks-drift-and-orphan-guards.md) - mechanical merge-pick and issue-closure checks
