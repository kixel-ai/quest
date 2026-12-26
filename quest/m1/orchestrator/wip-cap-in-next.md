# [S] Add per-repo WIP caps for dispatch_start in quest next

## Goal

Prevent open drafts and human-blocked PRs from piling up unchecked in high-volume repositories by adding a default dual WIP cap to `quest next` (`max_waiting_prs = 5` for PRs with maintainer waits or unsettled `AFK (unsure)` decisions, `max_open_drafts = 15` for open unqueued drafts, configurable under `[repo]` in `quest.toml` and bypassable via `--no-wip-cap`) that throttles only `dispatch_start` while never blocking `dispatch_iterate`, `dispatch_review`, `merge_candidate`, or `ask_human`.

Non-goals: throttling PR completion, review, or merging; automatically closing stale drafts (already handled by `quest pr park`); or capping total merged throughput in repositories whose PRs land cleanly without human backlog.

## Plan

Decided 2026-12-25 (maintainer, `/quest-plan`): ✅ apply a dual threshold on `dispatch_start` only — default `max_waiting_prs = 5` (`maintainer_waiting + afk_unsure`) OR `max_open_drafts = 15` (open unqueued drafts), configurable in `quest.toml` with `--no-wip-cap` override — never blocking iterate, review, or merge (rejected: human-wait cap only; total open PR cap only).

Implementation:

- **Manifest configuration (`packages/core/src/manifest.ts`)**:
  - Add optional non-negative integer fields under `[repo]` in `quest.toml`: `max_waiting_prs` (default `5`) and `max_open_drafts` (default `15`), where `0` explicitly disables that threshold.
  - Expose a lightweight helper (alongside `autoMergeOptOut`) to read WIP cap limits from the base `quest.toml` without requiring full task manifest parsing. Keep `[repo]` validation strict on negative or non-integer values, and avoid unnecessary task-cache invalidation if practical or document existing `[repo]` semantics consistently.
- **WIP counting and throttling in `quest next` (`packages/cli/src/pr/next/action.ts`, `packages/cli/src/pr/next/gather.ts`, `packages/cli/src/pr/next/plan.ts`, `packages/cli/src/commands/pr.ts`)**:
  - Add `"wip_capped"` to `REASON_CODES` in `packages/cli/src/pr/next/action.ts`.
  - Compute two counts across **writer-authored** open PRs only (`author.access === "write"` or in-base repository branch, never untrusted contributor PRs whose bodies or fork drafts must not block a repository's own starts) in `plan()` (using facts `gather()` already fetches, including held drafts):
    - `waitingPrs`: writer-authored open PRs blocked on a maintainer (`maintainer_waiting` waits or `afkUnsure > 0`, including held/unsettled drafts whose body has maintainer `## Waiting` items).
    - `openDrafts`: writer-authored open PRs with `sweep.draft === true && sweep.inMergeQueue !== true`.
  - Add `--no-wip-cap` to `quest next` (`packages/cli/src/commands/pr.ts`), passed into `NextFacts`.
  - When `--no-wip-cap` is unset:
    - If `maxWaitingPrs > 0 && waitingPrs >= maxWaitingPrs`, convert every `dispatch_start` item into `action: "wait"` with `reason("wip_capped", ...)` naming the active count and cap (e.g. `7 waiting PRs >= cap 5`).
    - Otherwise, if `maxOpenDrafts > 0`, allow at most `Math.max(0, maxOpenDrafts - openDrafts)` `dispatch_start` items to remain `dispatch_start` (in existing priority order, preventing a single batch from overshooting the draft cap) and convert the remaining starts to `action: "wait"` with `reason("wip_capped", ...)` naming the draft count and cap.
    - Leave `dispatch_iterate`, `dispatch_review`, `merge_candidate`, and `ask_human` untouched so existing WIP drains first.
- **Docs and tests**:
  - Document `[repo] max_waiting_prs`, `[repo] max_open_drafts`, `wip_capped`, and `--no-wip-cap` in `docs/ci.md` and `docs/pull-requests.md` (plus `quest next --help` and `quest schema next`).
  - Add unit tests in `packages/core/test/manifest.test.ts` and `packages/cli/test/next.test.ts` covering defaults, custom `quest.toml` thresholds, `0` disabling each cap independently, `--no-wip-cap`, untrusted contributor PRs excluded from both counts, remaining-slot draft budgeting (`maxOpenDrafts - openDrafts` without batch overshoot), `wip_capped` conversion of `dispatch_start`, and verifying `dispatch_iterate`/`dispatch_review`/`merge_candidate`/`ask_human` are never suppressed.
  - Run `just check` and `just test`.

## Related

- [Spike T3 Code durable workflow as deterministic orchestrator](/quest/m1/orchestrator/spike-t3-workflow-orchestrator.md) - relies on `quest next` WIP caps so automated dispatch never builds draft piles
- [Add single-PR quest next, retire quest writer, and unify JSON and exit codes](/quest/m1/cli-redesign/next-single-pr-json-and-exit-codes.md) - touches `packages/cli/src/pr/next/`
- [Parallelize pullRequestStatuses, deduplicate quest next sweeps, and batch abandoned hold lookups](/quest/m0/scaling/parallel-pr-status-and-batched-next.md) - touches `gather.ts`
