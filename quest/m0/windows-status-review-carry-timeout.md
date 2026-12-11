# [S] Keep the review-record carry test under the wall timeout on Windows

## Goal

`test/status.test.ts`'s "the review record > carries across clean merges of the base, whose diff text changed, read from GitHub's commits" finishes well within `scripts/test.ts`'s 300 s wall timeout on native Windows, in a full run on a loaded host, without dropping an assertion or raising the timeout.

## Plan

Found by [kixel-ai/quest#1705](https://github.com/kixel-ai/quest/pull/1705): on base `4a48d41ae17d` the test ran past 300 s in three full `just test` runs on native Windows (306 s, 329 s, and 427 s, its `git commit` child killed), and took 264 s run alone while other suites loaded the host. No other test in the file is near the limit.

- Measure first, alone on an idle Windows host: its wall time and how many processes it spawns. The test body makes only a few dozen `git` calls, so find where the rest of the time goes before changing anything: `gitRoutes` in `test/git-history.ts` spawns one `git` or more per GitHub request it answers, and the test repeats its history reads across its cases.
- Cut what the measurement names, in the fixture when it is the fixture, so the other tests on `gitRoutes` gain too. Record the before and after numbers in the PR.
- Likely cause, per [kixel-ai/quest#1692](https://github.com/kixel-ai/quest/pull/1692): `gitRoutes` answers each mocked request with fresh `git` processes (two per commit read, one per tree or blob, five or more per comparison), and a loaded Windows host spends about 1 s per spawn. If the measurement confirms it, serve commits, trees, and blobs from the persistent `git cat-file --batch` reader `gitHistory` already holds (`objects(dir)`), and `status`, `ahead_by`, `behind_by`, and `merge_base_commit` from its in-memory ancestry (note `gitRoutes` becomes async, compatible with its `fetch` callers), keeping `git diff` only for the diff media type.

## Hosts

- windows - the timeout reproduces only on native Windows

## Related

- [Merge and resolve property tests](https://github.com/kixel-ai/quest/pull/1692) - the same wall timeout, from per-case `git` spawns (finished)
- [Stop the full test run exhausting process spawns on Windows](/quest/m0/windows-test-spawn-exhaustion.md) - reports the same test hitting the 300 s wall under full-suite spawn pressure
