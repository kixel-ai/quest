# [M] Unify PR landability evaluation into one pure policy in core

## Goal

Replace the four diverging PR landability and priority cascades across `next.ts`, `hold.ts`, `idle.ts`, and `packages/land` with one pure `evaluatePr(facts, mode)` state machine in `@kixel-ai/quest-core`, mechanically blocking `--auto` landing when `decisions` is pending and unsettled in `## Decisions`, and eliminating disagreements between `quest next`, `quest pr land`, and `quest-land`.

Non-goals: changing GitHub GraphQL/REST fetchers or altering merge-queue retry/regeneration logic in `packages/land`.

## Plan

Decided 2026-12-24 (maintainer, `/quest-plan`): ✅ unify PR triage, idle reason, manual/auto land preflight, and merge-queue gate checks into one pure `evaluatePr(facts, mode)` function in `packages/core/src/pr-policy.ts`, reusing `PROTECTED` from `packages/core/src/paths.ts` and mechanically blocking `--auto` picks when `decisions === "pending"` is unsettled in `## Decisions` (rejected: keeping separate copies of the gate cascade in `next.ts`, `hold.ts`, `idle.ts`, and `packages/land`).

Implementation:

- **Single pure evaluator (`packages/core/src/pr-policy.ts`)**:
  - Define typed `PrFacts` (open/draft/head/mergeable/queue/autoMerge/holds/abandoned/checks/threads/signals/reviewRecord/securityPass/decisions/askFirst/afkUnsure/causedBy/waits/landingStopped/protectedPaths/repoAutoMerge/branchKind) and `PrBlocker` union.
  - Implement `evaluatePr(facts, mode)` with `mode: "triage" | "manual_land" | "auto_land" | "cli_auto_enqueue" | "queue_tick"` returning `{ action, idleReason, blockers, judge }`.
  - Reuse `protectedHits`/`protectedReason` from `packages/core/src/paths.ts:13-30` instead of duplicating `WORKFLOWS = /^\.github\/(?:workflows|actions)\//` (`packages/cli/src/pr/next.ts:218`).
  - Block `"auto_land"` only when `decisions === "pending"` AND the flagged decisions are unsettled (empty `## Review` or missing settling `Maintainer:`/`Advisor:` entries in `## Decisions`, matching `packages/cli/src/pr/next.ts:489-496` and `packages/cli/assets/AGENTS.md:135,159`), allowing already-settled `decisions: pending` PRs, settled `.github/` edits, bug fixes, and Dependabot PRs to auto-merge under coordinator `quest merge --auto` and allowing `"manual_land"` picks as before; this closes the gap where `quest merge --auto` (`packages/cli/src/commands/pr.ts:278`) currently skips decision checks completely.
  - Reserve `"cli_auto_enqueue"` for unattended CLI enqueue from `quest ready` ([auto-land-clean-and-plan-prs.md](/quest/m0/pr-flow/auto-land-clean-and-plan-prs.md)), adding the stricter `[repo] auto_merge`, clean `ask_first` review attestation, protected-path/`CODEOWNERS`/`quest.toml`/breaking-title/destructive-migration, and quest-tracked / add-only-plan / `quest-park/*` branch-kind gates without tightening coordinator `"auto_land"`.
- **Wire all four consumers onto `evaluatePr`**:
  - `packages/cli/src/pr/next.ts`: delegate `classify()` to `evaluatePr(facts, "triage")`.
  - `packages/cli/src/pr/hold.ts`: delegate `land()`'s policy checks to `evaluatePr(facts, options.auto ? "auto_land" : "manual_land")`, formatting each `PrBlocker` into an actionable `Refusal`.
  - `packages/core/src/idle.ts` / `packages/github/src/{status,files}.ts`: derive `idleReason` from the same priority cascade so `status` and `pr list` stay aligned.
  - `packages/land/src/{land,land-watch,land-recovery,land-queue}.ts`: reuse `evaluatePr(facts, "queue_tick")` for shared body/signal/hold/clearance/protected-review gates instead of re-checking `afkUnsure`, `causedByRefusal`, `isHoldLabel`, `readSignals`, `unreviewedProtected`, and `contributorClearance` ad hoc.
- **Tests**: add exhaustive pure unit and differential tests in `packages/core/test/pr-policy.test.ts` verifying every mode (`triage`, `manual_land`, `auto_land`, `queue_tick`) agrees on blockers, priority order, protected paths, abandoned holds, and `decisions: pending` under `--auto` (blocked when unsettled, allowed once settled by `Maintainer:`/`Advisor:` in `## Decisions`).

## Related

- [Replace PR-body regex scrapers with a typed codec and atomic quest pr mutators](/quest/m1/cli-redesign/pr-body-codec-and-mutators.md) - supplies typed `PrBody` facts
- [Consolidate PR lifecycle under quest pr with session-bound holds](/quest/m1/cli-redesign/pr-lifecycle-and-session-holds.md) - exposes `quest pr land --auto`
- [Add single-PR quest next, retire quest writer, and unify JSON and exit codes](/quest/m1/cli-redesign/next-single-pr-json-and-exit-codes.md) - calls `evaluatePr` on single-PR triage
