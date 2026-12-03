# [M] Hold every PR into stable while main's quest/m0/ holds a quest

## Goal

`quest check --release` runs in `stable`'s merge queue on every candidate into `stable` (the `main -> stable` promotion, a `release-plz` bump, and a backport) and fails it while `main`'s `quest/m0/` holds any quest, listing each one, so nothing ships while a release blocker is open. A blocker clears only by a PR: the fix deletes its quest, or a maintainer deletes it to accept the failure and records why. It also fails a candidate whose tree still carries a test skip annotation naming a `/quest/m0/flaky/` or `/quest/m0/broken/` quest, so a quarantined test never ships. Ordinary PRs into `main` stay unblocked. Additionally:

- `quest check --base <ref>` rejects new quest-referencing skip annotations introduced by ordinary PRs unless authored by a trusted authenticated bot identity (the repository's `quest land` watcher / Kixel Quest App identity) or carrying explicit maintainer sign-off—never trusting a user-chosen branch name.
- Automatic flaky test-disable PRs (`quest land`) are restricted strictly to `main`; flakes on `stable` queue candidates never auto-open a disable PR against `stable` and instead surface for a root-cause fix or revert (filed in m0 by [File m0 quests for red suites](/quest/m0/ci/red-suites.md)) so a skipped test can never land on `stable` and trigger publishing or deployment.

Non-goals: auto-skipping deterministically broken tests on `main` (those are fixed or reverted, never skipped), maintainer waiver files or expiry machinery, or a per-repository opt-out.

## Plan

Decided 2026-12-01 (maintainer, `/quest-plan` of the m0 release rule), widening the same day's earlier decision below. moq adopted the rule first ([moq-dev/moq#10141](https://github.com/moq-dev/moq/pull/10141), its `quest/README.md`), planning to enforce it in `kixel.quest release`; the maintainer moved it to `stable`'s merge queue, since the [visibility epic](/quest/m0/visibility/README.md) deletes `release.ts` and keeps the queue on `quest land`:

- ✅ Any quest in `main`'s `quest/m0/` holds every PR into `stable`: promotions, `release-plz` bumps, and backports, in every repository on the `main`/`stable` contract (rejected: promotions only, which kept backports as an escape hatch; only `quest/m0/flaky/` and `quest/m0/broken/`; dropping the gate and keeping the rule a convention). A backported fix lands on `main` first and deletes its quest there, then the backport lands on `stable`. The port's own quest never sits in m0, or it would hold the backport it describes: it is release work and goes in a later milestone (usually m1), and a deletion-only PR into `main` removes it once the backport merges, since `stable`'s lagging `quest/` lacks the file. The same holds for a failure only `stable` has, whose fix `main` already carries: it is a port, not an m0 blocker ([red suites](/quest/m0/ci/red-suites.md) files it so). A pending port holds no other release into `stable`, which ships nothing worse than `stable` already has (decided 2026-12-01, maintainer, from [moq-dev/moq#10173](https://github.com/moq-dev/moq/pull/10173)'s review; rejected: the gate exempting the quest a candidate names, which needs a naming channel a PR could abuse and a step that deletes the quest from `main` after the backport).
- ✅ The rule holds Quest's own releases too, so quest's m0 is re-scoped to release blockers and the shipped guide states the rule first (kixel-ai/quest#1176 did both; [the remaining moves](/quest/m0/m0-blocks-releases.md) wait on claims).

Decided 2026-12-01 (maintainer, `/quest-plan` of the release and nightly CI redesign), still standing:

- ✅ No waiver escape hatch (rejected: a time-boxed waiver config in `quest.toml`).
- ✅ Deterministic nightly failures on `main` are fixed or reverted, never auto-skipped; only confirmed flaky tests on `main` are auto-skipped into `quest/m0/flaky/` by `quest land`.

Implementation notes:

- In `packages/cli` (`quest check`), add `--release`:
  1. Read `quest/m0/` from the tip of the repository's merge branch (`main`, fetched when the check runs), not the candidate's tree: `stable`'s copy of `quest/` lags `main` between promotions and back-syncs, and a backport carries `stable`'s copy. Run it as the queue run's last step so a quest filed while the run's other legs ran still holds the candidate.
  2. Count every quest the loaded tree holds under `quest/m0/` (the whole tree as `quest check` loads it, not `quest unblocked`'s ready subset, so blocked, `Parked`, and `Scheduled` quests count), excluding only the milestone's `quest/m0/README.md`. Bot epics (`quest/m0/flaky/`, [red suites](/quest/m0/ci/red-suites.md)' `quest/m0/red/`) delete their README with their last child, as `quest check` already requires of a non-permanent epic, and their bots recreate it on the next filing. Print each path and title in the failure, capped as the check's output allows, with the line "fix it or delete its quest to accept it".
  3. Scan the candidate's test sources for actual framework skip syntax referencing `/quest/m0/(flaky|broken)/` (anchored to real test-skip directives such as Rust `#[ignore = "..."]`, JS/TS `test.skip(` / `it.skip(` / `describe.skip(` with adjacent comment, Python `@pytest.mark.skip(...)`, Go `t.Skip(...)`) while excluding documentation/prompt directories (`assets/`, `docs/`, `*.md`) and fixture string literals, so this repository's own `assets/land-fix.md` and `test/land-watch.test.ts` never trigger false positives.
  - Fail loud when `main` cannot be fetched or its `quest/` cannot be read; never pass on an unreadable tree.
- In `quest check --base <ref>`: detect newly added framework skip annotations referencing `/quest/m0/(flaky|broken)/` in the diff; permit them ONLY when verified by authenticated identity (e.g. the Kixel Quest App / `moq-bot` PR author or signed watcher commit passed by the trusted queue check) or explicit maintainer opt-in, never by branch name prefix (`quest-land/flaky-*` is author-controlled).
- In `packages/cli/src/land-watch-fix.ts` / `land-watch-flaky.ts`: guard automatic flaky-disable PR creation so it only triggers when the queue base is the repository's `merge` branch (`main`), never `stable`; a repeated flake on `stable` hands back with diagnosis for a fix or revert.
- Wire `quest check --release` into the `release-gate` check for every candidate into `stable`, the `release-plz` bump-only fast path included.
- Each repository adopting `stable` first moves its non-blocking m0 quests to later milestones (part of its rollout, as [moving quest's claimed m0 epics](/quest/m0/m0-blocks-releases.md) finishes for quest), or its first promotion is held.

Tests: unit and CLI tests verifying `quest check --release` passes when `main`'s `quest/m0/` holds only its README; fails, listing each quest, when `main` holds any other quest under `quest/m0/` (top level, in an epic, or a `Parked` or `Scheduled` one); reads `main`'s tree on a backport branch whose own `quest/m0/` is empty, and fails when `main`'s holds a quest; fails loud when `main` is unreadable; fails when a test file retains an orphaned `#[ignore = "flaky: /quest/m0/flaky/foo.md"]` after the quest is deleted; and passes on `kixel-ai/quest`'s own tree once its m0 is empty (with `assets/land-fix.md` and `test/land-watch.test.ts` untouched). Verify `quest check --base` rejects a newly added quest-skip annotation even on a user-pushed `quest-land/flaky-x` branch and allows it only for a verified bot identity or explicit maintainer opt-in, and verify `land-watch` never opens a flaky-disable PR against `stable`.

## Waiting

- Maintainer: How late should the queue check main for new m0 blockers before landing on stable? [Issue 1238](https://github.com/kixel-ai/quest/issues/1238)
  - Serialize the final check and stable landing against main landings (Recommended) - a blocker introduced after the candidate passed can still stop publication.
  - Keep the last CI-step check - avoids cross-branch coordination but leaves a race before landing.

## Required

- [Move quest's claimed m0 epics to m1](/quest/m0/m0-blocks-releases.md) - quest's own m0 is cleared of non-blockers before the gate holds anything

## Related

- [Uniform main/stable promotion and release gate](/quest/m0/ci/release-check-target.md) - runs `quest check --release` on every candidate into `stable`
- [File m0 quests for red suites](/quest/m0/ci/red-suites.md) - files the quests this gate holds releases on
