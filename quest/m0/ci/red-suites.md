# [M] File m0 quests for red nightly suites and release checks

## Goal

When a release-gating nightly batch suite fails on `main`, or a release check fails a candidate in `stable`'s merge queue through no fault of the candidate, the `quest land` daemon lands an m0 quest for it through `main`'s queue without anyone filing it, so the [m0 gate](/quest/m0/ci/m0-gate.md) holds the next release until the failure is fixed or a maintainer deletes the quest to accept it. A suite that keeps failing grows its one open quest rather than filing another.

Non-goals: skipping, retrying, or reverting anything automatically; deleting a quest when its suite passes again; filing `weekly` or other signal-only batch suites outside `release-gate`; failures caused by the candidate itself, which the queue already refuses.

## Plan

Decided 2026-12-01 (maintainer, `/quest-plan` of the m0 release rule, from moq's rule in [moq-dev/moq#10141](https://github.com/moq-dev/moq/pull/10141) that a regression or flake a Nightly batch or a release check finds is filed in m0):

- ✅ File both red nightly batch suites and release-check failures on `stable` candidates (rejected: nightly batch suites only, which leaves a flake on `stable` with no record; keeping filing manual).
- ✅ The `quest land` daemon files them, through the PR path and trusted bot identity it already uses for `quest/m0/flaky/` disables (rejected: the batch workflow opening the PR itself, which puts write credentials on hosted runners and adds a second filing path; `kixel.quest`, which the [visibility epic](/quest/m0/visibility/README.md) made read-only).
- ✅ A filed quest clears only by a PR: the fix deletes it, or a maintainer deletes it to accept the failure with the decision recorded. A later failure of the same suite adds to the open quest (rejected: deleting the quest automatically once the suite passes, which lets a flake that passes on its next run clear itself and never hold a release).
- ✅ `weekly` suites stay signal-only and file nothing, keeping the 2026-12-01 decision in [Warm nightly batches](/quest/m0/ci/nightly-batch.md). The recurring `ci` audit works to fit each weekly suite into the nightly (rejected: filing weekly failures in m0, which makes slow nondeterministic suites hold releases).
- ✅ Decided 2026-12-02 (maintainer, `/quest-import` of [kixel-ai/quest#1211](https://github.com/kixel-ai/quest/issues/1211), aligned with [moq-dev/moq#10188](https://github.com/moq-dev/moq/pull/10188)): use release-check (`release-gate`) membership for both `quest/m0/red/` blocker filing and `main -> stable` Promotion PR refresh (see [Warm nightly batches](/quest/m0/ci/nightly-batch.md) and [Uniform main/stable promotion](/quest/m0/ci/release-check-target.md)), and file nothing for signal-only batch suites outside `release-gate`, matching `weekly` (rejected: filing signal-only suites into a configurable non-m0 path, which would add routing config and bot-filed noise for non-gating suites).

Implementation notes:

- File into a bot-maintained `quest/m0/red/` epic, its `README.md` created from a fixed template when absent, as `land-watch-flaky.ts` creates `quest/m0/flaky/README.md`, and deleted with its last child, as `quest check` requires; one child per suite, `quest/m0/red/<suite>.md`, from a fixed template whose Goal is that the suite passes on `main` and whose Plan lists the failing tests, the first failing run, and the batch range (`base..head` and PRs, which the batch writes to its job summary) or the refused `stable` candidate. A quest filed for a red suite stays in m0 until a PR deletes it.
- **Nightly:** read each scheduled batch run's per-suite conclusions on `main` (the suites [Warm nightly batches](/quest/m0/ci/nightly-batch.md) defines), from the same run history the batch reads, filing in `quest/m0/red/` only when the suite is a release-check (`release-gate`) member (excluding `weekly` and any `nightly` task opted out with `release_gate = false` in `manifest.ts`). A red release-gating suite with no open m0 quest under `quest/m0/red/` on `main` and no open m0 filing PR files one.
- **`stable` candidates:** when `stable`'s queue refuses a candidate and the queue fixer's cause is `base` (the suite is red without the candidate) or `flaky`, file under that suite in `quest/m0/red/`, never editing `land-watch-flaky.ts`'s `quest/m0/flaky/` quests, which its own state tracks. One exception: on cause `base`, a failing test that passes on `main`'s current tip is a port of `main`'s fix, not a blocker (run just the failing checks on that tip and decide only on their own verdicts, since a nightly predates fixes landed since and may not have run the check at all; that run follows the fail-loud rule below), so file it as a port quest in a later milestone (usually m1), never in m0, where it would hold its own fix into `stable` ([m0 gate](/quest/m0/ci/m0-gate.md)). A refusal by `quest check --release` (the [m0 gate](/quest/m0/ci/m0-gate.md), whose blockers are already m0 quests), a refusal the fixer pins on the candidate, or a cause of `environment` (runner or infrastructure, which the daemon already reports) files nothing.
- **Repeats:** while a suite's quest is open on `main` or in an open filing PR, add a failure to it only when its set of failing tests changes, so a suite red for days opens no PR per run. A suite's m0 quest and its port quest are looked up separately: a failure that files in m0 joins only the suite's m0 quest or pending m0 filing, and a port only its port quest, so a new regression never lands in a port quest the gate ignores.
- Fail loud when run history, the fixer verdict, or the run of failing checks on `main`'s tip cannot be read, does not finish, or fails before those checks run (such as in dependency setup), filing nothing for it; never treat an unreadable run as green.
- The filing PR touches only `quest/` and is queued as the flaky-disable PRs are.

Tests: against recorded run and fixer payloads, verify a red release-gating nightly suite files exactly one `quest/m0/red/<suite>.md` and creates the epic README when absent; a second red run with the same failing tests opens nothing, and one with a new failing test adds it to the open quest or pending PR; `weekly` and signal-only non-release-gate batch suites file nothing; a green run deletes nothing; a `stable` refusal with cause `base` or `flaky` files under its suite in `quest/m0/red/`, a cause-`base` failure whose test passes on `main`'s tip files a port quest outside m0 (also when `main` fixed it after its latest nightly) while a `flaky` one still files in `quest/m0/red/`, a new failing test in a suite with only an open port quest files in m0, and a refusal by `quest check --release`, cause `environment`, or a candidate-caused failure files nothing; and an unreadable run fails loud. On the real surface, file one quest from a deliberately red suite on a scratch repository and confirm the [m0 gate](/quest/m0/ci/m0-gate.md) then refuses a `stable` candidate.

## Waiting

- Maintainer: Should deleting a red-suite quest accept the already-processed run attempt across daemon restarts? [Issue 1238](https://github.com/kixel-ai/quest/issues/1238)
  - Deduplicate by suite and failed run attempt across restarts (Recommended) - a replay cannot undo acceptance and a later failed attempt can still file.
  - Refile on every rescan without an open quest - simpler but reverses a maintainer’s acceptance.

## Required

- [Warm, scoped nightly batches](/quest/m0/ci/nightly-batch.md) - defines the batch suites and the run history this reads
- [Uniform main/stable promotion and release gate](/quest/m0/ci/release-check-target.md) - creates `stable`'s queue whose refusals this files

## Closes

- [#1211](https://github.com/kixel-ai/quest/issues/1211)

## Related

- [Hold every PR into stable while main's quest/m0/ holds a quest](/quest/m0/ci/m0-gate.md) - holds releases on the quests this files
