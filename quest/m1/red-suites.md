# [S] Layer stable-queue refusals and nightly-batch ranges onto red-suites

## Goal

Extend [main's red-suite watcher](/quest/m0/ci/red-suites-main.md) to read [nightly-batch](/quest/m0/ci/nightly-batch.md)'s scoped `base..head` batch ranges and named-head release-check callbacks, and to file first-milestone (or next-milestone port) quests when a release check fails a candidate in `stable`'s merge queue with direct CI evidence of a base failure or flake.

Non-goals: duplicating the `main`-only scheduled-run watcher ([red-suites-main.md](/quest/m0/ci/red-suites-main.md)), skipping tests, requeueing candidates, or reverting changes automatically; deleting a quest when its suite passes again; gating `stable` releases on open quests; filing `weekly` or other signal-only batch suites outside `release-gate`; or filing failures caused by the candidate itself, which the queue already refuses.

## Plan

Decided 2026-12-04 (maintainer, `/quest-import` of [kixel-ai/quest#1391](https://github.com/kixel-ai/quest/issues/1391), amending the `m0`-by-name and release-gating assumptions below): ✅ Use pure `comparePaths` sort order everywhere with no special-casing of `m0` and drop `quest/m0/ci/m0-gate.md` (`quest check --release`), so neither milestones nor flaky/red-suite quests gate releases into `stable`. File red-suite quests under `<first-milestone>/red/` (the first top-level milestone under `quest/` in sort order, e.g. `m0` when `m0` sorts first), and file port quests in the next milestone after `<first>` (or in `<first>` if no later milestone exists) rather than hard-coding `m0`/`m1` (rejected: hard-coding `quest/m0/`; keeping `quest check --release` to hold `stable` on open quests). Moved to `m1` on 2026-12-10 (maintainer, `/quest-plan` backlog audit) as depth-4 operational automation rather than urgent breakage or build velocity. Amended 2026-12-13 (maintainer, `/quest-import` of [#1939](https://github.com/kixel-ai/quest/issues/1939)): ✅ split the `main`-only scheduled-run watcher out into [m0/ci/red-suites-main.md](/quest/m0/ci/red-suites-main.md) so it ships without waiting on `nightly-batch` or `release-check-target`, leaving `stable` refusal filing and `nightly-batch` range/named-head attribution here.

Decided 2026-12-01 (maintainer, `/quest-plan` of the m0 release rule, from moq's rule in [moq-dev/moq#10141](https://github.com/moq-dev/moq/pull/10141) that a regression or flake a Nightly batch or a release check finds is filed in m0):

- ✅ File both red nightly batch suites and release-check failures on `stable` candidates (rejected: nightly batch suites only, which leaves a flake on `stable` with no record; keeping filing manual).
- ✅ `quest-land` files them through the trusted bot PR path for scheduled suites (rejected: the batch workflow opening the PR itself, which puts write credentials on hosted runners and adds a second filing path; `kixel.quest`, which the [visibility epic](/quest/m0/visibility/README.md) made read-only).
- ✅ A filed quest clears only by a PR: the fix deletes it, or a maintainer deletes it to accept the failure with the decision recorded. A later failure of the same suite adds to the open quest (rejected: deleting the quest automatically once the suite passes, which lets a flake that passes on its next run clear itself).
- ✅ `weekly` suites stay signal-only and file nothing, keeping the 2026-12-01 decision in [Warm nightly batches](/quest/m0/ci/nightly-batch.md). (rejected: filing weekly failures).
- ✅ Decided 2026-12-02 (maintainer, `/quest-import` of [kixel-ai/quest#1211](https://github.com/kixel-ai/quest/issues/1211), aligned with [moq-dev/moq#10188](https://github.com/moq-dev/moq/pull/10188)): use release-check (`release-gate`) membership for both red-suite quest filing and `main -> stable` Promotion PR refresh (see [Warm nightly batches](/quest/m0/ci/nightly-batch.md) and [Uniform main/stable promotion](/quest/m0/ci/release-check-target.md)), and file nothing for signal-only batch suites outside `release-gate`, matching `weekly` (rejected: filing signal-only suites into a configurable path, which would add routing config and bot-filed noise for non-gating suites).

Implementation notes (building on [m0/ci/red-suites-main.md](/quest/m0/ci/red-suites-main.md)'s `quest/<first>/red/` bot filing, deduplication, and run-attempt state):

- **Nightly batches & named-head callbacks:** extend the watcher to read [Warm nightly batches](/quest/m0/ci/nightly-batch.md)'s batch ranges (`base..head` and PRs from the job summary) and named-head release-check batch runs (still excluding arbitrary manual `workflow_dispatch`, `weekly`, and `release_gate = false` tasks), recording the batch range in `quest/<first>/red/<suite>.md`.
- [Stable refusal decision](https://github.com/kixel-ai/quest/pull/1978#issuecomment-7677219460) (2026-12-13). Ignore runner setup faults and timeouts. Rerun only the failing check on the pinned `stable` base tip in CI under the same conditions. Record both SHAs, job links and failing tests. A matching failure proves the base is red. A green base alone cannot prove a flake. File a flake only with direct evidence such as both pass and fail for the same test on the same revision. Never disable a test or requeue a candidate for diagnosis.
- File confirmed flakes in `quest/<first>/red/`. For a reproduced base failure, run that check on the current `main` tip, even if the last nightly passed. File a matching failure in `<first>/red/`, or a passing test as a port quest in the next milestone (`<first>` if none). File nothing for candidate-only failures.
- **Repeats:** keep `red-suites-main.md`'s deduplication while looking up a suite's first-milestone quest and its port quest separately: a failure that files in `<first>` joins only the suite's `<first>` quest or pending filing, and a port only its port quest.
- Report missing history, inconclusive checks, unrelated failures or setup errors on either tip and file nothing for the affected test.

Tests: replay batch and named-head payloads and verify the recorded range. Exercise the same failure on both tips, a fix on `main` after nightly, a proven flake, a green base without flake evidence, and unreadable or incomplete CI. Verify separate port and red filings for one suite and [restart/rescan deduplication](https://github.com/kixel-ai/quest/issues/1238).

## Required

- [Main-only red-suite watcher](/quest/m0/ci/red-suites-main.md) - provides the `quest/<first>/red/` bot filing, deduplication, and attempt tracking this extends
- [Warm, scoped nightly batches](/quest/m0/ci/nightly-batch.md) - defines the batch suites, `base..head` ranges, and named-head callbacks this reads
- [Uniform main/stable promotion and release gate](/quest/m0/ci/release-check-target.md) - creates `stable`'s queue whose refusals this files

## Closes

- [#1211](https://github.com/kixel-ai/quest/issues/1211)
- [#1489](https://github.com/kixel-ai/quest/issues/1489)
