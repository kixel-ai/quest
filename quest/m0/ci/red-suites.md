# [M] File first-milestone quests for red nightly suites and release checks

## Goal

When a release-gating nightly batch suite fails on `main`, or a release check fails a candidate in `stable`'s merge queue through no fault of the candidate, the `quest land` daemon lands a quest in `main`'s first milestone in `comparePaths` sort order (e.g. `quest/m0/red/`) through `main`'s queue without anyone filing it, so the failure is tracked at top priority until a PR fixes it or a maintainer deletes the quest to accept it. A suite that keeps failing grows its one open quest rather than filing another.

Non-goals: skipping, retrying, or reverting anything automatically; deleting a quest when its suite passes again; gating `stable` releases on open quests; filing `weekly` or other signal-only batch suites outside `release-gate`; failures caused by the candidate itself, which the queue already refuses.

## Plan

Decided 2026-12-04 (maintainer, `/quest-import` of [kixel-ai/quest#1391](https://github.com/kixel-ai/quest/issues/1391), amending the `m0`-by-name and release-gating assumptions below): ✅ Use pure `comparePaths` sort order everywhere with no special-casing of `m0` and drop `quest/m0/ci/m0-gate.md` (`quest check --release`), so neither milestones nor flaky/red-suite quests gate releases into `stable`. File red-suite quests under `<first-milestone>/red/` (the first top-level milestone under `quest/` in sort order, e.g. `quest/m0/red/` when `m0` sorts first), and file port quests in the next milestone after `<first>` (or in `<first>` if no later milestone exists) rather than hard-coding `m0`/`m1` (rejected: hard-coding `quest/m0/`; keeping `quest check --release` to hold `stable` on open quests). See [arbitrary sortable milestones](/quest/m1/sortable-milestones.md).

Decided 2026-12-01 (maintainer, `/quest-plan` of the m0 release rule, from moq's rule in [moq-dev/moq#10141](https://github.com/moq-dev/moq/pull/10141) that a regression or flake a Nightly batch or a release check finds is filed in m0):

- ✅ File both red nightly batch suites and release-check failures on `stable` candidates (rejected: nightly batch suites only, which leaves a flake on `stable` with no record; keeping filing manual).
- ✅ The `quest land` daemon files them, through the PR path and trusted bot identity it already uses for `quest/m0/flaky/` disables (rejected: the batch workflow opening the PR itself, which puts write credentials on hosted runners and adds a second filing path; `kixel.quest`, which the [visibility epic](/quest/m0/visibility/README.md) made read-only).
- ✅ A filed quest clears only by a PR: the fix deletes it, or a maintainer deletes it to accept the failure with the decision recorded. A later failure of the same suite adds to the open quest (rejected: deleting the quest automatically once the suite passes, which lets a flake that passes on its next run clear itself).
- ✅ `weekly` suites stay signal-only and file nothing, keeping the 2026-12-01 decision in [Warm nightly batches](/quest/m0/ci/nightly-batch.md). The recurring `ci` audit works to fit each weekly suite into the nightly (rejected: filing weekly failures).
- ✅ Decided 2026-12-02 (maintainer, `/quest-import` of [kixel-ai/quest#1211](https://github.com/kixel-ai/quest/issues/1211), aligned with [moq-dev/moq#10188](https://github.com/moq-dev/moq/pull/10188)): use release-check (`release-gate`) membership for both red-suite quest filing and `main -> stable` Promotion PR refresh (see [Warm nightly batches](/quest/m0/ci/nightly-batch.md) and [Uniform main/stable promotion](/quest/m0/ci/release-check-target.md)), and file nothing for signal-only batch suites outside `release-gate`, matching `weekly` (rejected: filing signal-only suites into a configurable path, which would add routing config and bot-filed noise for non-gating suites).

Implementation notes:

- File into a bot-maintained `quest/<first>/red/` epic (where `<first>` is the first top-level milestone in `comparePaths` sort order, e.g. `m0`), its `README.md` created from a fixed template when absent, as `land-watch-flaky.ts` creates `quest/<first>/flaky/README.md`, and deleted with its last child, as `quest check` requires; one child per suite, `quest/<first>/red/<suite>.md`, from a fixed template whose Goal is that the suite passes on `main` and whose Plan lists the failing tests, the first failing run, and the batch range (`base..head` and PRs, which the batch writes to its job summary) or the refused `stable` candidate. A quest filed for a red suite stays open until a PR deletes it.
- **Nightly:** read each scheduled batch run's per-suite conclusions on `main` (the suites [Warm nightly batches](/quest/m0/ci/nightly-batch.md) defines), from the same run history the batch reads, filing in `quest/<first>/red/` only when the suite is a release-check (`release-gate`) member (excluding `weekly` and any `nightly` task opted out with `release_gate = false` in `manifest.ts`). A red release-gating suite with no open quest under `quest/<first>/red/` on `main` and no open filing PR files one.
- **`stable` candidates:** when `stable`'s queue refuses a candidate and the queue fixer's cause is `base` (the suite is red without the candidate) or `flaky`, file under that suite in `quest/<first>/red/`, never editing `land-watch-flaky.ts`'s `quest/<first>/flaky/` quests, which its own state tracks. One exception: on cause `base`, a failing test that passes on `main`'s current tip is a port of `main`'s fix rather than a `main` failure (run just the failing checks on that tip and decide only on their own verdicts, since a nightly predates fixes landed since and may not have run the check at all; that run follows the fail-loud rule below), so file it as a port quest in the next milestone after `<first>` in sort order (e.g. `m1`, or `<first>` if no later milestone exists). A refusal the fixer pins on the candidate, or a cause of `environment` (runner or infrastructure, which the daemon already reports) files nothing.
- **Repeats:** while a suite's quest is open on `main` or in an open filing PR, add a failure to it only when its set of failing tests changes, so a suite red for days opens no PR per run. A suite's first-milestone quest and its port quest are looked up separately: a failure that files in `<first>` joins only the suite's `<first>` quest or pending filing, and a port only its port quest.
- Fail loud when run history, the fixer verdict, or the run of failing checks on `main`'s tip cannot be read, does not finish, or fails before those checks run (such as in dependency setup), filing nothing for it; never treat an unreadable run as green.
- The filing PR touches only `quest/` and is queued as the flaky-disable PRs are.

Tests: against recorded run and fixer payloads, verify a red release-gating nightly suite files exactly one `quest/<first>/red/<suite>.md` (tested with `m0` and a custom first milestone) and creates the epic README when absent; a second red run with the same failing tests opens nothing, and one with a new failing test adds it to the open quest or pending PR; `weekly` and signal-only non-release-gate batch suites file nothing; a green run deletes nothing; a `stable` refusal with cause `base` or `flaky` files under its suite in `quest/<first>/red/`, a cause-`base` failure whose test passes on `main`'s tip files a port quest in the next milestone after `<first>` (also when `main` fixed it after its latest nightly) while a `flaky` one still files in `quest/<first>/red/`, a new failing test in a suite with only an open port quest files in `<first>`, and a cause `environment` or candidate-caused failure files nothing; and an unreadable run fails loud. On the real surface, file one quest from a deliberately red suite on a scratch repository and verify the quest PR lands cleanly.

Test that a restart or rescan after the maintainer deletes a red-suite quest does not refile the handled suite and run attempt, while a later failed attempt can still file. Reuse the daemon's run-processing state if it can prove both cases. [Retrospective](https://github.com/kixel-ai/quest/issues/1238)

## Required

- [Warm, scoped nightly batches](/quest/m0/ci/nightly-batch.md) - defines the batch suites and the run history this reads
- [Uniform main/stable promotion and release gate](/quest/m0/ci/release-check-target.md) - creates `stable`'s queue whose refusals this files

## Closes

- [#1211](https://github.com/kixel-ai/quest/issues/1211)

## Related

- [Support arbitrary sortable milestone names](/quest/m1/sortable-milestones.md) - generalizes milestone sort order and first-milestone resolution
