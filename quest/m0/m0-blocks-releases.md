# [M] m0 holds only release blockers

## Goal

The shipped quest guide says what moq already decided: anything in a repository's `quest/m0/` blocks every release (the `main -> stable` promotion, a `release-plz` patch, and a backport) until a PR fixes it or a maintainer deletes its quest to accept it. Work that can only run after a release goes to a later milestone or waits under `## Parked`, so it never holds the release it waits on. kixel-ai/quest's own m0 then holds only what blocks its next release, so the [m0 gate](/quest/m0/ci/m0-gate.md) doesn't freeze quest's releases once `stable` exists.

Non-goals: re-scoping other repositories' m0 (each does it when it adopts `stable`, as the gate's Plan says), or changing what m1 and later milestones mean beyond "after the release blockers".

## Plan

Decided 2026-12-01 (maintainer, `/quest-plan` of the m0 release rule): ✅ plan this before the gate goes live, writing the rule into the shipped guide and re-scoping quest's own m0, which held 57 quests that day, mostly the visibility, metrics, and CI work its README names (rejected: leaving each repository to re-scope on its own, which leaves quest's releases held until someone does). The source is moq's rule in [moq-dev/moq#10141](https://github.com/moq-dev/moq/pull/10141) (its `quest/README.md`, 2026-12-01).

This quest authorizes editing `assets/AGENTS.md` (the guide's Milestones line, today "ordered by priority horizon") and whatever else ships the guide's wording; follow `quest guide prompting`:

- Guide: m0 is the release blockers, which hold every release; m1 onward stay ordered by priority horizon. State that a filed regression or flake ([red suites](/quest/m0/ci/red-suites.md), `quest/m0/flaky/`) lands in m0 and that deleting its quest accepts it, and that post-release work goes later or under `## Parked`. A port onto `stable` is release work, not a blocker: the fix lands on `main` and deletes its m0 quest, and the port's quest goes in a later milestone (usually m1), since an m0 port quest would hold its own backport; a deletion-only PR into `main` removes it once the backport merges. A failure only `stable` has, whose fix `main` already carries, is filed as such a port, and a pending port holds no other release.
- `README.md`'s milestone paragraph ("give the work a delivery horizon"), `docs/getting-started.md`, and the `examples/` trees whose m0 holds feature work: say the same, and move example work out of m0 where it reads as a release blocker, keeping `README.md` examples consistent with `--help` output.
- quest's own tree: list every m0 quest and epic with a recommendation (keep as a blocker of the next release, or move to m1 or later with `quest mv`) and ask the maintainer to settle the moves, since moving a quest out of m0 deprioritizes it. Rewrite `quest/m0/README.md`'s Goal and `quest/README.md` to the new meaning.

Verify with `quest check`, and confirm `quest unblocked` still orders the moved quests as their `Required` links allow (no `Required` link points to a later milestone after the moves).

## Related

- [Hold every PR into stable while main's quest/m0/ holds a quest](/quest/m0/ci/m0-gate.md) - enforces what this writes down
