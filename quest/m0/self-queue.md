# [M] Land Quest's own PRs through the Kixel Quest queue

## Goal

The Kixel Quest queue lands Quest's own PRs. It builds picked heads squashed onto the current `main`, so a pick that is only behind can land without another base merge or a repeat check of the same tree. An admin can still land an emergency fix if a deploy breaks the queue.

## Plan

Keep the current GitHub merge queue active while building and validating the replacement. Today `.github/workflows/queue-build.yml` checks `merge_group` candidates and reports `Queue`. The `main` check verifies the installed lifecycle after landing.

- Add a trusted workflow that checks the Kixel Quest queue's pushes to `quest-queue/main/candidate`. Run the existing candidate gate once on the candidate tree and report its check on the candidate SHA. Keep the workflow definition and runner authorization on a trusted ref, and restrict candidate writes to the queue.
- Show a successful run and a deliberately failing run on a test candidate. Verify Kixel Quest reads the exact required check name on the candidate SHA and reacts to its result. The existing merge-group check remains required until this works.
- Apply the ruleset through the host configuration. Require `quest land` alongside the verified candidate check, give the Kixel Quest App the necessary bypass, and keep the admin recovery path. Document that path in the README. Keep each migration's existing filename, including when another migration shares its number.
- After the switch, verify that two picks behind main land together without a base merge, that main's tip is the tested candidate, and that a pick with a failing candidate check is dropped. Verify the next enabled deploy leaves the queue serving, or use the documented admin path to land a recovery fix.

## Waiting

- Host configuration: once the candidate-push check is verified, apply the ruleset through `repo-settings`. Verify `repo-settings check` passes and `gh api repos/kixel-ai/quest/rules/branches/main` shows `quest land` and the verified candidate check.
