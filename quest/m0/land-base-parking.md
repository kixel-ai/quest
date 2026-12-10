# [M] Park base-blamed PRs in quest land until the base advances

## Goal

When a land fixer diagnoses a queue failure as `cause: "base"` at a given base SHA, or when 2 consecutive unrelated PRs fail on the same required check signature at the same base SHA, `quest land` parks the affected PRs, skips spawning duplicate fixers for further queued PRs failing that same `(baseSha, failure)` signature, and surfaces the likely culprit commit on `base`, without counting against `REQUEUE_LIMIT` or ending the maintainer's pick. Once the base branch advances past that SHA, `quest land` automatically requeues the parked PRs, while continuing to allow new or base-fixing PRs to enter and land to heal the base.

Non-goals: auto-authoring base-fix PRs, pausing merge-conflict fixes, or adding a time-based expiry timeout that hands parked PRs back while the base has not moved.

## Plan

Decided 2026-12-10 (maintainer, `/quest-plan`):

- ✅ **Base-SHA failure parking with duplicate-fixer suppression:** When a fixer returns `{ action: "requeue", cause: "base" }` for a failure signature at `baseSha`, record `(baseSha, failure)` in watcher state, park that PR instead of requeuing it immediately onto the same broken `baseSha`, and park any subsequent queued PR that drops on the same `(baseSha, failure)` without spawning a fixer. Other queued PRs (including a new PR fixing the broken base) still run normally through the queue (rejected: pausing the entire queue on `baseSha` except PRs carrying `## Caused by` or pushed after the break; parking only the PR whose fixer returned `cause: "base"` while still running duplicate fixers on other PRs).
- ✅ **Hold until base advances, zero requeue-limit cost, no timeout:** Parked PRs stay out of the active queue until `base` moves past `baseSha`, surface the wait via one PR status comment (and `quest queue` check summary in own-queue mode), do not increment `REQUEUE_LIMIT`, preserve the maintainer's pick across restarts, and automatically requeue as soon as `base` advances (rejected: also handing back parked PRs after a fixed timeout such as 24h).

Amended 2026-12-10 (maintainer, `/quest-plan` CI velocity overhaul):

- ✅ **Promoted from `m1` to `m0` and automatic 2-consecutive-PR halt/flag:** Development velocity is priority #1, so this quest moves to `m0`. In addition to fixer-diagnosed `cause: "base"`, if 2 consecutive unrelated PRs fail on the same required check signature at the same `baseSha` (including before a fixer finishes or in `--no-fixer` mode), automatically record `(baseSha, failure)` as broken, park affected PRs, and surface the likely culprit commit on `base` (via the commit range since the last green base build / recent landings, or an automated bisect hint) instead of grinding through 10+ queued PRs against a broken base. Non-matching and base-fix PRs still proceed to heal `base`.

Implementation notes:

1. **Broken-base state & stop rules (`packages/cli/src/land-fixer.ts`, `packages/cli/src/land-watch-fix.ts`):**
   - Prefer marking the PR's existing removal record parked at `baseSha` over a separate state file: `take` already re-reads the PR each pass and ends the pick on close, retarget, writer push, or re-pick, so pruning and restart recovery come with it. Key the broken signature on the failing required jobs the drop records, after confirming the fixer and pre-fixer paths carry them comparably; without comparable evidence, run the fixer.
   - When a fixer finishes with `{ action: "requeue", cause: "base" }`, check whether the current base is still `job.base.sha`. If the base already moved while the fixer ran, requeue normally onto the new base. If the base is still `job.base.sha`, record `(job.base.sha, failure)` as broken, park the PR without calling `requeue` yet, and post one concise comment noting the PR is parked waiting for `<base>` to move past `<sha>`.
   - Exclude parked `cause: "base"` rounds from `REQUEUE_LIMIT` in `stopRule` (`packages/cli/src/land-fixer.ts`) so a broken base never burns a PR's flaky/requeue budget; if the same PR still fails *after* `base` moves and it resumes, normal fixer rounds and stop rules apply.
   - Update `stopRule`'s base branch, its handback reason ("the base may need a fix"), and their docs, since parked rounds no longer reach that handback: the parking comment names the broken base and failing check, so whoever reads the PR learns the base needs a fix.
   - Track recent `failed_checks` drops at `baseSha` keyed by the failing required check signature; if 2 consecutive unrelated PRs drop on the same `(baseSha, failure)` at the same `baseSha` (even before a fixer finishes or in `--no-fixer` mode), automatically record `(baseSha, failure)` as broken, park both PRs (if still at `baseSha`) and subsequent matching drops, and include the likely culprit commit range since the last green base build (or bisect hint) in the parking comment.
   - Before launching a new fixer in `advanceFixes` for a `failed_checks` removal (never for `merge_conflict`), check whether `(removal.failure.plan.base.sha, failure)` matches a known broken base signature while the current base is still at that SHA. If so, park the PR immediately with one comment and no fixer spawn.
2. **Automatic resume & own-queue visibility (`packages/cli/src/land-watch-fix.ts`, `packages/cli/src/land-queue.ts`, `packages/cli/src/land-watch.ts`):**
   - On each watcher pass (both GitHub merge-queue mode and own-queue mode), compare each parked PR's `baseSha` against the current base tip.
   - While still parked in own-queue mode, keep the PR out of `own.start` selection and report its `quest queue` check as waiting for `<base>` to move past `<baseSha>` so queued fix PRs proceed ahead of parked ones without spinning.
   - Once `base` advances past `baseSha`, verify the PR is still open, unheld, on the parked head, and still targeting the same base (dropping its parking record cleanly if its pick ended), then call `requeue` (continuing the standing pick, as `requeuedHeads` tracks) and clear its parking record.
   - Keep restarts idempotent: recording the park before posting the comment and clearing only after `requeue` succeeds (matching the existing `job.requeuing`/`job.requeued` crash-recovery pattern).
3. **Tests & docs (`test/land-fixer.test.ts`, `test/land-queue-*.test.ts`, `test/land-watch.test.ts`, `README.md`):**
   - Add tests covering: `cause: "base"` parks instead of requeuing onto the same SHA; a second PR hitting the same `(baseSha, failure)` parks with zero fixer spawns; a different PR (e.g. a base-fix PR) still builds and lands on that SHA; once `base` advances, parked PRs auto-requeue without incrementing `REQUEUE_LIMIT`; writer pushes/holds/closes drop stale parked entries cleanly; restart recovery preserves parked entries; and if `base` already moved before a `cause: "base"` fixer finished, it requeues immediately.
   - Update `README.md`'s `quest land` documentation concisely to match.

## Related

- [Mistake audit](/quest/m1/mistake-audit.md) - tracks base breakages and queue escapes across repositories
