# [M] Close PR policy, landing recovery, and body governance gate bypasses

## Goal

Close all verified landing and governance gate bypasses across `@kixel-ai/quest-core/pr-policy`, `@kixel-ai/quest-core/pr-body`, `packages/land/src/`, `packages/github/src/files.ts`, and `packages/cli/src/pr/`: unverified `retire/quest/*` branch exemption, actor-unverified `manualPick`, partial-facts `queue_tick` evaluation in `land-recovery.ts`, omitted `awaiting_pick` and `landingStopped` gates in `cli_auto_enqueue`, heading-injection in `pr-body.ts`, `quest.toml` rename blind spot in `next/gather.ts`, and `headTreePaths()` slash-branch/truncation flaws.

Non-goals: refactoring the full `land-queue.ts` imperative loop into a pure state machine (tracked in `/quest/m1/land-pure-state-machine-and-model-check.md`), or weakening any human-pick boundary.

## Plan

Decided 2026-12-31 (maintainer, `/quest-plan` after codebase bug hunt): ✅ close every verified policy/recovery/body gate bypass, make `queue_tick` compile-time non-partial, and unify landing-fact gathering across CLI and `quest-land` (rejected: patching only individual callers while keeping `Partial<LandFacts>` and duplicated fact-extraction logic).

- **Close `quest_drop` and `manualPick` trust-boundary bypasses:**
  - In `packages/core/src/pr-policy.ts:392` (`questDropReason`), remove the blind `retirement(branch, "", null).kind === "retirement"` short-circuit; require verified single-quest retirement + merged backport (via `exempt`/`retiring`) instead of trusting any `retire/quest/*` branch name.
  - In `packages/land/src/land.ts:227,529,554` (`QUEUE`, `resolveQueue`), fetch `autoMergeRequest.enabledBy` and verify that either a non-bot writer enabled the pick (matching `landPicked()` in `packages/github/src/signal-gates.ts:85-132`) or the watcher re-armed a recorded carried head whose original pick was verified as human (preserving `docs/merge-queue.md:456-457` carried picks across deterministic merges/regenerations and runner-fault retries) before accepting `manualPick` to skip `agent_rules`, `quest_drop`, `repo_decisions`, and `destructive_migration`. Include `entry.branch` in `ruleKey` (`land.ts:544-552`) so branch renames cannot serve stale `questDrop` cache entries.
- **Make `evaluatePr(..., "queue_tick")` non-partial and fix `land-recovery.ts:requeue()`:**
  - Replace `Partial<LandFacts>` on `queue_tick` in `packages/core/src/pr-policy.ts` with a strict required interface so callers cannot omit `holds`, `afkUnsure`, `reviewDecision`, `destructiveMigration`, `agentRules`, `questDrop`, or `repoDecisions`.
  - In `packages/land/src/land-recovery.ts:570-670` (`requeue`), supply all required policy facts (including `gates.destructiveMigration` already computed on line 599), check `pull.state !== "OPEN"` (not only `MERGED`), enforce `isHeld(pull)` even when `queued(pull, dropped)` is already true (dequeuing held PRs), preserve `entry.manualPick` carry only for watcher-made deterministic merges/regenerations whose original human pick is verified through the recorded carried heads, and persist `removal.requeuing = true` only *after* `requeue()` passes validation and starts enqueueing (not at `land-recovery.ts:525` where transient failures let retries bypass a runner pause).
- **Fix `cli_auto_enqueue` and unify landing-fact gathering:**
  - In `packages/core/src/pr-policy.ts:617-705` (`enqueueBlockers`), enforce `facts.awaitingPick` and active non-manual `landingStopped` reasons (`failed_checks`, `checks_timed_out`, `merge_refused`, `fork_head`, `tree_mismatch`, etc.) strictly when `(stop.head === null || stop.head === facts.head) && stop.rerun === false` (matching `pr-policy.ts:895-901` so repaired heads and reruns are never blocked), ensuring `cli_auto_enqueue` acceptance strictly implies `auto_land` acceptance; align case-insensitive SHA comparison in `LAND_GATES` (`pr-policy.ts:473` vs `522-538`).
  - Extract one shared `readLandingFacts()` helper used by `packages/cli/src/pr/hold.ts`, `packages/cli/src/pr/enqueue.ts`, and `packages/cli/src/pr/next/gather.ts`, fixing `gather.ts:311-319` missing `previous === MANIFEST_FILE` (and truncated rename listings) on `quest.toml` renames and `enqueue.ts:87-91` fetching `${branch}.md` for non-`quest/` branches.
- **Fix `headTreePaths()` and `pr-body.ts` heading-injection:**
  - In `packages/github/src/files.ts:365-393` (`headTreePaths`), encode slash-named base branches segment-by-segment (`base.split("/").map(encodeURIComponent).join("/")`) and fail closed (`return null`) when `diff()` cannot compute full tree paths instead of returning truncated 300-file `listedPaths` that clear `destructiveMigration`.
  - In `packages/core/src/pr-body.ts:548-615,800-852` (`replaceSection`, `bodyWriteProblems`, `validatePrBodyWrite`), reject embedded level-1/2 headings inside section replacements, validate every section whose parsed content changed between `before` and `after`, and guard `## Review` question text against silent rewrites while keeping the same `path:line` citation.
- **Proof & verification:**
  - Expand `packages/core/test/pr-policy-model.test.ts` to include `"awaitingPick"` in `blockerArbitrary`, all `landingStopped` reasons, `"queue_tick"` mode, `repoDecisions`, `retire/quest/*` branches, and non-trivial `body`/`files` combinations.
  - Add `fast-check` property tests for `pr-body.ts` (heading-injection resistance, section round-trip, review-item integrity) and unit tests for `landing-gates.ts`, `signal-gates.ts`, `next-gather.test.ts` (`quest.toml` rename), and slash-branch `headTreePaths()`.
  - Run `just gate`.

## Related

- [Lift land-queue, recovery, and watch into a pure state machine and model check](/quest/m1/land-pure-state-machine-and-model-check.md) - models the full queue/recovery lifecycle on top of these closed policy gates
