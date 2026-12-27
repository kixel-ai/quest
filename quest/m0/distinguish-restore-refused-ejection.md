# [S] Distinguish a refused queue restore from a writer moving the PR head

## Goal

Give refused queue branch restorations their own `restore_refused` ejection reason so `quest next` (`triage()`) and `quest pr ready` (`cli_auto_enqueue` / `enqueueBlockers()`) keep a quarantined branch blocked for manual restoration while it points at the unlanded candidate—even when review coverage or required checks pass on that head—while keeping ordinary writer pushes (`head_moved`) unblocked once live gates pass without requiring a queue-only check rerun.

Non-goals: changing ordinary writer-push `head_moved` ejection in `packages/land/src/land.ts:511-512`, moving quarantine state into daemon-local `queue.json` (since `quest next` and `quest pr ready` read forge truth), or editing `packages/cli/assets/` rules, skills, or context files.

## Plan

Decided 2026-12-27 (`/quest-import` of [#2838](https://github.com/kixel-ai/quest/issues/2838)): extend `Reason` directly with `"restore_refused"` and emit it from `quarantine()` rather than reusing `"head_moved"` with daemon-local `queue.json` sub-reason state (`quest next` and `quest pr ready` read forge truth, and Quest is pre-production so `Reason` can be extended directly without shims).

Implementation:

- **Add `restore_refused` to `Reason` (`packages/github/src/land.ts:5-23`):**
  - Add `"restore_refused"` to `export type Reason`. `EJECTED` (`/^<!-- quest land: ([a-z_]+) -->$/m`) already parses it.
- **Emit `restore_refused` from `quarantine()` (`packages/land/src/land-queue.ts:1245-1303`):**
  - Pass `"restore_refused"` instead of `"head_moved"` to `post(...)` at `land-queue.ts:1268` so the ejection comment carries `<!-- quest land: restore_refused -->`.
  - Log `ejected ${number} restore_refused` at `land-queue.ts:1302`.
  - Keep the failed `quest queue` check on `to` (`land-queue.ts:1276-1285`) and the `restore_refused` alert (`land-queue.ts:1287-1297`) unchanged.
  - Leave ordinary writer pushes in `packages/land/src/land.ts:511-512` emitting `"head_moved"`.
- **Keep `stopped.rerun` false for `restore_refused` (`packages/github/src/status.ts:316-337`):**
  - In `pullRequestStatus()`, do not set `stopped.rerun = true` when `stopped.reason === "restore_refused"` (a passing required check on the unlanded candidate `to` never restores the branch).
  - Keep `stoppedHead()` (`status.ts:318`) recording the head at `stopped.at` so `stopped.head` equals `to` until a push moves the branch off `to`.
- **Fail closed on `restore_refused` in `triage()` and `enqueueBlockers()` (`packages/core/src/pr-policy.ts:265-273,535-565,595-770`):**
  - Keep `"head_moved"` in `LIVE_STOPS` (`pr-policy.ts:265-273`) and do **not** add `"restore_refused"` to `LIVE_STOPS`.
  - Add a helper (e.g. `needsRestore({ head, landingStopped: stop })`) that returns `true` when `stop !== null && stop.reason === "restore_refused" && (stop.head === null || stop.head === head)`:
    - Fails closed when `stopped.head === null` (push activity unreadable) or when the branch is still on `to` (`stopped.head === head`).
    - Ignores `stopped.rerun` (defense-in-depth alongside `status.ts`, so even if `stopped.rerun === true` on `to`, the PR stays blocked).
    - Clears only when GitHub push activity proves the branch moved off `to` (`stopped.head !== null && stopped.head !== head`, e.g. restored back to `from` or pushed to a new commit) or a newer queue/auto-merge entry clears `landingStopped`.
  - In `enqueueBlockers()` (`pr-policy.ts:555-560`, `cli_auto_enqueue` / `quest pr ready`), block with `blocker("landing_stopped", ...)` whenever `needsRestore(facts)` is true, so `quest pr ready` never auto-enqueues a quarantined branch still pointing at `to`.
  - In `triage()` (`pr-policy.ts:595-770`, `quest next`), return `ask_human` with `blocker("landing_stopped", detail)` whenever `needsRestore(facts)` is true—even when review coverage counts or `stopped.rerun === true`—and check `needsRestore(facts)` ahead of `faults` / `dispatch_review` (after `head_moved`, `queued`, and `held`) so a quarantined later batch member whose candidate `to` includes earlier picks is not sent to `dispatch_review` or `dispatch_iterate` on the wrong commit. Once the branch moves off `to`, `needsRestore(facts)` becomes false and the PR flows through normal live gates.
- **Docs & tests:**
  - Update `docs/merge-queue.md:472-473` from `` (`head_moved`) `` to `` (`restore_refused`) ``.
  - Update `packages/land/test/land-queue-restore.test.ts:62-80` to assert `<!-- quest land: restore_refused -->` (and verify the quarantined PR stays on `to` while the later batch member rebuilds and lands cleanly).
  - Add unit tests in `packages/core/test/pr-policy.test.ts:164-184`, `packages/cli/test/enqueue.test.ts`, `packages/cli/test/next-decide.test.ts`, and `packages/cli/test/status-landing.test.ts` covering:
    - Ordinary writer push (`head_moved`) stays in `LIVE_STOPS` and proceeds to `merge_candidate` / `cli_auto_enqueue` once live gates pass without a queue-only check rerun.
    - Refused restore (`restore_refused`) on `to` (`stopped.head === head` or `stopped.head === null`) returns `ask_human: landing_stopped` in `triage()` and blocks in `enqueueBlockers()` even when review coverage counts, checks pass, or `stopped.rerun === true` (and even when `to` has missing/stale review or failing checks).
    - `pullRequestStatus()` keeps `stopped.rerun === false` for `restore_refused` when a required check passes after `stopped.at`.
    - Once the branch moves off `to` (`stopped.head !== null && stopped.head !== head`, e.g. restored back to `from`), `restore_refused` clears in both `triage()` and `enqueueBlockers()`.
  - Run `just check` and `just test`.
- **PR `## Caused by` guidance for implementer:**
  - Record culprit PRs verified by blame: [kixel-ai/quest#2569](https://github.com/kixel-ai/quest/pull/2569) (`51cacc4d4`, reused `head_moved` in `quarantine()`) and [kixel-ai/quest#2812](https://github.com/kixel-ai/quest/pull/2812) (`004fa61b7`, added `head_moved` to `LIVE_STOPS`).

## Closes

- https://github.com/kixel-ai/quest/issues/2838

## Related

- [Enforce askFirst, waiting, and review-settlement landing gates](/quest/m0/enforce-landing-gates.md) - sibling landing-gate quest touching `packages/core/src/pr-policy.ts` and `packages/land/src/land-queue.ts`
- [Require verified quest review coverage on all non-exempt PR landings](/quest/m0/require-review-status-on-land.md) - sibling landing-gate quest touching `packages/core/src/pr-policy.ts` and `packages/land/src/land-queue.ts`
- [kixel-ai/quest#2854](https://github.com/kixel-ai/quest/pull/2854) - open PR touching `packages/github/src/land.ts`, `packages/core/src/pr-policy.ts`, and `packages/land/src/land-queue.ts`
- [kixel-ai/quest#2569](https://github.com/kixel-ai/quest/pull/2569) - introduced `quarantine()` reusing `head_moved`
- [kixel-ai/quest#2812](https://github.com/kixel-ai/quest/pull/2812) - added `head_moved` to `LIVE_STOPS`
