# [S] Land Quest's own PRs through the Kixel Quest queue

## Goal

The Kixel Quest queue lands Quest's own PRs. It builds picked heads squashed onto the current `main`, so a pick that is only behind can land without another base merge or a repeat check of the same tree. An admin can still land an emergency fix if a deploy breaks the queue.

## Plan

Keep the current GitHub merge queue active while validating the replacement. `.github/workflows/queue.yml` already builds pushes to `quest-queue/main/candidate` with main's `queue-build.yml`, the same gate as a merge group's, and reports `Queue` on the candidate's commit. The README documents the admin recovery path. The `main` check verifies the installed lifecycle after landing.

- Show a successful run and a deliberately failing run on a test candidate. Push each to `quest-queue/main/candidate` as one commit on `main` titled `<title> (#<number>)`, naming a real PR, since the build reads each pick's head branch. Verify `Queue` succeeds on the first commit and fails on the second, as a check run from GitHub Actions (integration 15368). The existing merge-group check remains required until this works.
- Apply the rulesets through the host configuration. `main`'s requires `quest land` alongside `Queue`, drops `merge_queue` (Kixel Quest refuses a base with a rule it does not uphold), gives the Kixel Quest App the bypass, and keeps the admins' pull-request bypass. A ruleset on `quest-queue/main/candidate` lets only the App write it, since a push there runs main's build on the runner. Keep each migration's existing filename, including when another migration shares its number.
- After the switch, delete the `merge_group` trigger and `queue-pr.yml`, since Kixel Quest requires no check on a pick's head besides the release check, and update CONTRIBUTING.md and the README to describe only Kixel Quest's queue.
- After the switch, verify that two picks behind main land together without a base merge, that main's tip is the tested candidate, and that a pick with a failing candidate check is dropped. Verify the next enabled deploy leaves the queue serving, or use the documented admin path to land a recovery fix.

## Waiting

- Host configuration: once the candidate-push check is verified, apply the rulesets through `repo-settings`. Its `land_ruleset` names moq-bot for `quest land` and the bypass, so it needs a Kixel Quest App variant. Verify `repo-settings check` passes and `gh api repos/kixel-ai/quest/rules/branches/main` shows `quest land` and `Queue`.
