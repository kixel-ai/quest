# [S] Land Quest's own PRs through the Kixel Quest queue

## Goal

The Kixel Quest queue lands Quest's own PRs. It builds picked heads squashed onto the current `main`, so a pick that is only behind can land without another base merge or a repeat check of the same tree. An admin can still land an emergency fix if a deploy breaks the queue.

## Plan

Keep the current GitHub merge queue active while validating the replacement. `.github/workflows/queue.yml` already builds pushes to `quest-queue/main/candidate` with main's `queue-build.yml`, the same gate as a merge group's, and reports `Queue` on the candidate's commit. The README documents the admin recovery path. The `main` check verifies the installed lifecycle after landing.

- Have the host configuration add a ruleset on `quest-queue/main/candidate` that lets only the Kixel Quest App and admins write it, since a push there runs main's build on the runner. Nothing waits on the smoke runs for this.
- Show a successful run and a deliberately failing run on a test candidate, pushed by an admin. Push each to `quest-queue/main/candidate` as one commit on `main` titled `<title> (#<number>)`, naming a real PR whose head branch is not a quest's path, since the build reads each pick's head branch and checks its quest at that commit. Verify `Queue` succeeds on the first commit and fails on the second, as a check run from GitHub Actions (integration 15368). The existing merge-group check remains required until this works.
- Stop the host's `quest land watch` for `main` before the ruleset drops `merge_queue`: the watcher runs its own queue on a base without that rule (`ownQueue` in `packages/cli/src/land-watch.ts`), which would compete with Kixel Quest's for the same picks, and nothing builds its `quest-queue/main/<number>` branches.
- Apply main's ruleset through the host configuration. It requires `quest land` alongside `Queue`, drops `merge_queue` (Kixel Quest refuses a base with a rule it does not uphold), gives the Kixel Quest App the bypass, and keeps the admins' pull-request bypass. Keep each migration's existing filename, including when another migration shares its number.
- After the switch, delete the `merge_group` trigger and `queue-pr.yml`, since Kixel Quest requires no check on a pick's head besides the release check, and update CONTRIBUTING.md and the README to describe only Kixel Quest's queue, without the watcher's fixer.
- After the switch, verify that two picks behind main land together without a base merge, that main's tip is the tested candidate, and that a pick with a failing candidate check is dropped. Verify the next enabled deploy leaves the queue serving, or use the documented admin path to land a recovery fix.

## Waiting

- Host configuration: add the `quest-queue/main/candidate` ruleset that lets only the Kixel Quest App and admins write it. Verify `gh api repos/kixel-ai/quest/rules/branches/quest-queue%2Fmain%2Fcandidate` lists it.
- Host configuration: once the candidate-push check is verified, stop the host's `quest land watch` for this repository's `main`, then apply main's ruleset through `repo-settings`. Its `land_ruleset` names moq-bot for `quest land` and the bypass, so it needs a Kixel Quest App variant. Verify `repo-settings check` passes and `gh api repos/kixel-ai/quest/rules/branches/main` shows `quest land` and `Queue`.
