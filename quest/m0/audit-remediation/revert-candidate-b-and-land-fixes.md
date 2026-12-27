# [M] Revert candidate-b parallel bisection and fix quest-land pruning and log-scan bugs

## Goal

Revert [`#2705`](https://github.com/kixel-ai/quest/pull/2705) and [`#2754`](https://github.com/kixel-ai/quest/pull/2754) (`candidate-b` parallel two-half bisection) back to clean serial bisection in `packages/land/src/land-queue.ts` and `.github/actions/queue-run/`, and fix the verified `quest-land` quest-pruning, failing-step log, telemetry-dedup, and tag-alert bugs from [`#2751`](https://github.com/kixel-ai/quest/pull/2751), [`#2766`](https://github.com/kixel-ai/quest/pull/2766), and [`#2574`](https://github.com/kixel-ai/quest/pull/2574).

Non-goals: changing serial batch packing across conflicts (`#2691`), altering `[land.generated]` `on_failure_units` semantics (`#2758`), or modifying `--dependabot` defaults (tracked in [`harden-dependabot-and-move-bot.md`](/quest/m1/audit-remediation/harden-dependabot-and-move-bot.md)).

## Plan

Decided 2026-12-27 (maintainer, `/quest-plan` of December 27 audit): ✅ revert `#2705` + `#2754` back to serial bisection, reclaiming ~600 LOC of fragile dual-slot state in `land-queue.ts` (rejected: rewriting `ownPass()` around a parameterized slot list to patch all 5 dual-slot bugs and the weak ruleset check).

Why:
- `candidate-b` introduced 5 concrete defects on a cold path (failed batches): out-of-order landing + self-invalidated active builds (`land-queue.ts:1966-1983,2084-2095`), `secondary` members omitted from `building` and leaked into `preflight` (`land-queue.ts:2282`), post-status digest capture causing 60s ETag stalls (`1962-1965,2224`), concurrent `git fetch` racing `.git/FETCH_HEAD` (`1100-1102,1123-1125`), and dropped suspects re-added while bypassing `singletons()` (`2036-2046,2265-2272`), plus a ruleset guard (`1773-1774`) that passes on unrelated `deletion`/`non_fast_forward` rules.

Implementation:
- **Revert `candidate-b` (`packages/land/src/land-queue.ts`, `.github/actions/queue-run/`, `.github/workflows/queue.yml`, `docs/merge-queue.md`, `packages/land/test/`):**
  - Remove `secondary`, `candidateBBranch`, `publishPair`, `splitFailed`, `pendingSlot`, and `candidateBProtection` from `land-queue.ts` and remove `candidate-b` triggers/handling from `queue.yml` / `queue-run` / `docs/merge-queue.md`.
  - Keep serial halving bisection in strict pick order and delete the parallel-bisection tests (`#2782` flake disappears with it).
- **Fix bidirectional quest pruning (`packages/cli/src/quest/prune.ts:21-57,74-76`):**
  - When `status.startsWith("R")` renames a quest file (`isQuest(from)`) to a non-quest file (`!isQuest(path)`), record `from` in `deleted` instead of `continue`-ing and leaving dangling links.
  - Bound `deletionMove`'s `git log -1 --full-history --no-renames --diff-filter=D` to `${other}..${tip}` and handle merge commits cleanly so an unrelated older side-branch deletion of `B` cannot misclassify a real move `A -> B` as a deletion of `A`.
- **Fix failing-step log parsing and failure-unit attribution (`packages/land/src/land-watch-flaky.ts:122-133`, `packages/land/src/land-watch.ts:804-805`, `packages/land/src/land-events.ts:34-41`):**
  - In `land-watch-flaky.ts:122-133`, do not initialize `step.failed` from `undefined` to `false` on a passing nested `##[end-action]` so a subsequent non-embedded failure in that same step is never skipped at line 133.
  - In `land-watch.ts:804-805`, scan `failingStepLog(job).log` (not the entire raw job log) for `failedUnits` and `queueFailureUnits`, preventing `continue-on-error` or cleanup output from falsely triggering `[land.generated]` regeneration (`land-recovery.ts:269`).
  - In `land-events.ts:34-41`, match formatted required-workflow job names (`"workflow.yml (Job A)"`) cleanly against `jobs` so duplicate synthetic `"Required checks"` telemetry entries are not emitted.
- **Fix slash-tag URL encoding in `ci-alert.ts` (`scripts/ci-alert.ts:64`):**
  - Encode tag ref path segments individually (`ref.split("/").map(encodeURIComponent).join("/")`, matching `review-trust.ts:525`) so tags containing `/` (e.g. `pkg/v1.0.0`) do not 404 on `git/ref/tags/...`.
- **Verification:**
  - Unit tests covering serial bisection after `candidate-b` removal, quest-to-non-quest rename pruning and bounded `deletionMove`, passing nested action followed by step failure, failing-step-only unit extraction, required-workflow event deduplication, and slash-containing tag alerts.
  - Run `just check` and `just test`.
