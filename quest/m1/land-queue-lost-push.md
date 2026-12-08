# [S] Detect and re-push lost queue branch pushes in quest land own queue

## Goal

Detect when `quest land watch`'s own queue pushes a `quest-queue/<base>/<number>` test commit that never produces a GitHub Actions workflow run after a bounded grace period (distinct from a queued or slow run), re-push the queue branch up to a small persisted retry cap without counting against the pick's own attempts, and surface an infrastructure stall rather than waiting out the full `--timeout` and invoking the land fixer.

Non-goals: altering GitHub's native merge queue, shortening the general `--timeout` for runs that exist (including runs queued waiting for a runner), or bypassing required checks.

## Plan

Decided 2026-12-07 (maintainer, `/quest-import` of [kixel-ai/quest#1603](https://github.com/kixel-ai/quest/issues/1603)): ✅ plan in `m1`, complementing [kixel-ai/quest#1591](https://github.com/kixel-ai/quest/pull/1591) (which handles failing runner jobs once a run exists).

Verified on `main`:

- `packages/cli/src/land-queue.ts:546-557` (`status()`) already fetches `runs` on `build.test.commit` filtered to `build.branch`, and `ownPass()` (`land-queue.ts:685-695`) treats any `status.pending.length > 0` identically until `deps.now() - Date.parse(build.started) >= queue.timeout * 60_000` (60 minutes default in `packages/cli/src/land-watch.ts:1081`, configurable via `--timeout`), then drops the pick as `checks_timed_out` and hands it to the fixer.

Implementation notes:

- Persist a small lost-push retry state on `Build` in `queue.json` (in `packages/cli/src/land-queue.ts`) so retries survive watcher restarts without consuming the pick's flaky/attempt budget.
- In the `status.pending.length > 0` path of `ownPass()`, distinguish a truly absent workflow run (`status.runs.length === 0` after a bounded grace period, e.g. 5 minutes after `build.started`, verified against a successful API read rather than an API error, and while the pick's queued head and base still match) from a run that exists and sits queued or in progress (which keeps waiting under `--timeout`).
- When a push produced no workflow run past the grace period and retries remain (e.g. up to 2 or 3 re-pushes): clear the branch and push a fresh test commit (ensuring a distinct push event fires, e.g. fresh merge commit timestamp or delete + re-push) and reset `build.started` so the new run gets a full `--timeout` window (since the dropped push never started a build), while incrementing the persisted lost-push retry counter so total wait stays bounded.
- When retries are exhausted: stop re-pushing, emit a clear log/daemon warning, and update the `quest queue` check run to report that GitHub Actions created no workflow run for the queue branch. Do not drop the pick as `checks_timed_out` to the land fixer.
- Add unit/integration tests in `test/land-queue-1.test.ts` (or a dedicated own-queue test) covering: a delayed run appearing within the grace period, an already-queued run waiting normally under `--timeout`, an API error not triggering false lost-push retries, a truly absent run triggering bounded re-pushes persisted across restart, and exhaustion surfacing the infrastructure message without invoking the fixer.

## Closes

- [#1603](https://github.com/kixel-ai/quest/issues/1603)
