# [M] File first-milestone quests for red release-gating scheduled runs on main

## Goal

When a scheduled workflow run on `main` fails a release-gating suite, have `quest-land` file a single quest under `quest/<first>/red/<suite>.md` (where `<first>` is the first top-level milestone in `comparePaths` sort order) through its trusted bot PR path, reconciling with existing open quests and updating only when the set of failing tests/causes changes — without waiting on [nightly-batch.md](/quest/m0/ci/nightly-batch.md) or [release-check-target.md](/quest/m0/ci/release-check-target.md).

Non-goals: filing `stable` merge-queue refusals or `nightly-batch` scoped `base..head` range and named-head callback attribution (left in [red-suites.md](/quest/m1/red-suites.md)), auto-deleting quests when a later run passes, turning `<first>` into a universal release gate (`#1394`), or filing signal-only / `weekly` suites outside release-gate membership.

## Plan

Decided 2026-12-13 (maintainer, `/quest-import` of [#1939](https://github.com/kixel-ai/quest/issues/1939), aligned with [moq-dev/moq#11473](https://github.com/moq-dev/moq/pull/11473)): ✅ split a thin `main`-only scheduled-run red-suite filer into `m0` so release-gating scheduled failures are filed automatically without waiting on warm nightly batches or `stable` promotion, keeping `stable` refusals and batch-range attribution in [m1/red-suites.md](/quest/m1/red-suites.md) (rejected: promoting the whole blocked `m1/red-suites.md` unchanged; leaving `red-suites` in `m1`).

- **Package location:** Integrate [scheduled filing](https://github.com/kixel-ai/quest/pull/1989) in `packages/land` per the [watcher split](https://github.com/kixel-ai/quest/pull/1978#issuecomment-7677219460). Run on the merge branch using the watcher’s private checkout and App token, independent of `--fixer` or a generator. Verify filing and deduplication with neither configured.
- **Explicit release-gate membership (not raw workflow name or job count):**
  - Determine whether a failed scheduled workflow/suite on `main` is release-gating for that failed revision using the parsed `quest.toml` task's `releaseGate` field (`packages/core/src/core/manifest.ts`, which already excludes `[setup]` steps, `weekly` tasks, and tasks with `release_gate = false`). File only for failed jobs that map to release-gating `quest.toml` tasks; other scheduled workflows on `main` (such as `release.yml` or `nix-cache.yml`), manual `workflow_dispatch`, and `weekly` runs file nothing. Never file from raw job counts or assume every job in a monolithic `nightly.yml` is release-gating.
- **Filing and deduplication (`quest/<first>/red/<suite>.md`):**
  - Resolve `<first>` via pure `comparePaths` sort order (no hard-coding `m0`, per `#1394`).
  - Create `quest/<first>/red/README.md` from a fixed template when absent, deleted automatically with its last child as `quest check` requires.
  - File one quest per suite (`quest/<first>/red/<suite>.md`) whose Goal is that the suite passes on `main` and whose Plan names the failing jobs/tests, the failing run URL, and the failing `main` SHA.
  - Reconcile across reruns, matrix legs, open filing PRs, and existing open quests in `quest/<first>/`: a repeated failure or another matrix leg with the same failing tests/cause opens nothing, and a new failing test/cause updates the single open quest or pending filing PR instead of opening a second PR.
  - Never auto-delete a quest when a later scheduled run turns green (green runs are evidence only; a PR or maintainer deletes the quest).
  - Persist handled `(suite, run_id, run_attempt)` state in the daemon so a restart or rescan after a maintainer deletes a red-suite quest does not refile that handled attempt, while a later failed run/attempt still files.
  - Fail loud when run history or release-gate membership for the failed revision cannot be read, filing nothing rather than treating unreadable history as green.
- **Verification:**
  - Unit tests against recorded GitHub Actions workflow-run and job payloads covering: red release-gating scheduled run files exactly one `quest/<first>/red/<suite>.md` (with `m0` and a custom first milestone) and creates `README.md`; repeated run or sibling matrix leg with the same failing set opens nothing; new failing test updates the open quest or pending PR; signal-only (`release_gate = false`) and `weekly` suites file nothing; green run deletes nothing; restart/rescan after deleting the quest does not refile the handled attempt while a new failed run does; unreadable run history fails loud.
  - Real-surface check: file one quest from a deliberately red scheduled suite on a scratch repository and confirm the quest PR lands cleanly.
  - `just check` and `just test` pass.

## Closes

- [#1939](https://github.com/kixel-ai/quest/issues/1939)

## Related

- [Layer stable refusals and nightly-batch range attribution onto red-suites](/quest/m1/red-suites.md) - builds `stable` queue refusal filing and `nightly-batch` `base..head` / named-head attribution on top of this watcher
