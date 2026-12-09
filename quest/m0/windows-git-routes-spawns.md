# [S] Serve test/git-history.ts's GitHub routes without a git process per request

## Goal

`gitRoutes` in `test/git-history.ts` answers each mocked GitHub request with fresh `git` processes (two per commit read, one per tree or blob, five or more per comparison), so `test/status.test.ts`'s "carries across clean merges of the base, whose diff text changed, read from GitHub's commits" hit `scripts/test.ts`'s 300 s wall timeout in a full Windows `just test` run under load (found in https://github.com/kixel-ai/quest/pull/1692). Serve commits, trees, and blobs from the persistent `git cat-file --batch` reader `gitHistory` already uses, and reachability from its in-memory ancestry, so those reads spawn nothing.

Non-goals: relaxing assertions or raising the 300 s timeout.

## Plan

- Commits, trees, blobs: read through `objects(dir)` (`test/git-history.ts`) and format the JSON GitHub serves, as the routes do now.
- Comparisons: `status`, `ahead_by`, `behind_by`, and `merge_base_commit` from the ancestor sets `gitHistory` computes; keep `git diff` only for the diff media type.
- Measure the test's wall time on native Windows before and after.

## Hosts

- windows - measure the wall-time improvement where the timeout hit
