# [M] File failed nightly jobs promptly from in-progress runs in quest-land

## Goal

Eliminate multi-hour stale red-suite filings in `quest-land` when a scheduled workflow bundles fast suites (such as `nostd` or `fixtures`) with multi-hour jobs (such as `prove / lean`), by inspecting and filing completed failed jobs promptly from the newest in-progress scheduled run per workflow (and suppressing a late-completing job only on a verified newer green pass for the same `(suite, platform)`), without fail-open path-touch heuristics or automatic retirement of `red/<suite>.md`.

Non-goals: suppressing filing solely because `main` later touched a file in a task's `quest.toml` `paths`, having `quest-land` dispatch and wait on ad-hoc suite reruns, auto-retiring `red/<suite>.md` on a single green nightly, or splitting slow `prove` jobs out of `nightly.yml` (which would break single-workflow promotion in `scripts/nightly/batch.ts:194`).

## Plan

Decided 2027-01-02 (orchestrator, `/quest-import` triage): ✅ inspect and file completed failed jobs promptly from in-progress scheduled runs in `scanRed`, optionally suppressing a late-completing failed job only when a newer completed run already recorded a verified green pass for `(suite, platform)` on an ancestor of `base.sha` (rejected: suppressing filing when `main` touched a task's `quest.toml` `paths`, which is fail-open because an unrelated commit in a broad path silently drops a live failure; having `quest-land` dispatch and wait on ad-hoc reruns, which bloats `packages/land`; auto-retiring `red/<suite>.md` on a single green nightly, which is unsafe for flaky suites per `land-watch-red.ts:375`; splitting `prove / lean` into a separate workflow, which breaks single-workflow promotion in `scripts/nightly/batch.ts:194`).

- **Prompt inspection of in-progress scheduled runs (`packages/land/src/land-watch-red.ts:453-552`, `:865-983`):**
  - Alongside the existing `status=completed` history query (`land-watch-red.ts:464-472`), inspect the newest `in_progress` scheduled run per workflow on `base.ref`, gating GitHub `jobs` polling cleanly (e.g., on `updated_at` changes or a bounded poll interval) so shared REST quota is not drained while slow jobs run.
  - Filter jobs inside `failingSuites` (`land-watch-red.ts:873-931`) to already-completed failed jobs (`status === "completed"` and `FAILED.includes(conclusion)`), leaving queued or in-progress jobs for later passes.
  - Once the run reaches `status=completed`, inspect any remaining newly completed failed jobs without re-filing jobs already processed while the run was in progress.
- **Backward-compatible per-job state in `red.json` (`packages/land/src/land-watch-red.ts:110-137`):**
  - Key handled jobs in `red.json` per job/attempt (or in a companion per-job map alongside `red.handled`) while keeping full backward compatibility with existing on-disk `<run_id>:<attempt>` entries so upgrading a running `quest-land` daemon never re-files already-handled completed runs.
  - Keep `fileSuite` (`land-watch-red.ts:942-983`), `red.automations` (`land-watch-red.ts:512-546`), and `advanceFiled` (`packages/land/src/land-recovery.ts:798-815`) idempotent when multiple jobs in the same run fail hours apart, and preserve fail-loud handling on unreadable run or job history.
- **Fail-closed suppression for late-completing jobs (optional refinement):**
  - Suppress a late-completing failed job only when a newer completed scheduled run on `base.ref` (with `head_sha` a descendant of the failing job's `head_sha` and an ancestor of `base.sha`) already recorded a verified green pass for the same `(suite, platform)`.
  - Never suppress based on `paths` alone or inconclusive runs, and keep filing separate from quest retirement (a green run never auto-deletes `red/<suite>.md`).
- **Tests (`packages/land/test/land-watch-red.test.ts`):**
  - Add unit and state-transition tests covering:
    - Fast job fails while a slow job stays `in_progress` → filed promptly on the next pass;
    - Repeated polls while the run stays `in_progress` with no new completed failures → idempotent, no duplicate filing or redundant log fetches;
    - Slow job fails later in the same run → only the newly failed job is filed and merged cleanly without re-filing the fast job;
    - Daemon restart/upgrade with legacy `<run_id>:<attempt>` entries in `red.json` → idempotent, no re-filing;
    - Late-completing failed job superseded by a verified newer green pass on an ancestor of `base.sha` → suppressed, whereas an unrelated commit touching the suite's `paths` (or an inconclusive run) still files.
- **Verification:**
  - Run `just fast` and `just gate` (including `test-packages` for `@kixel-ai/quest-land`).

## Closes

- [kixel-ai/quest#3159](https://github.com/kixel-ai/quest/issues/3159) - quest-land: avoid filing stale red-suite quests after main already touched the failing task's paths

## Related

- [Connect packages/land pure kernel to QueueState, fix model checks, and prune packages/land/src](/quest/m1/slim-quest/unify-land-kernel-and-prune-land.md) - sibling `packages/land` cleanup quest
- [Evaluate nightly bisect and draft revert ROI after 30 days](/quest/m1/evaluate-nightly-bisect-roi.md) - nightly red-suite automation follow-up
