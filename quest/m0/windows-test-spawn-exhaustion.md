# [S] Stop the full test run exhausting process spawns on Windows

## Goal

A full `just test` on a Windows host runs to its summary: no test fails because the host refused to start a process.

Non-goals: raising timeouts, retrying spawns, or skipping the tests that failed.

## Plan

Found by [kixel-ai/quest#1690](https://github.com/kixel-ai/quest/pull/1690). Its second full `just test` on a Windows host exited 9 with no summary after about 45 minutes. Git reported `Resource temporarily unavailable`, `execFileSync` and `spawn` threw `EUNKNOWN: unknown error, uv_spawn`, and tests that passed in the first run hit the 300 s wall: `test/land-watch.test.ts` "a round is told the most recently seen flaky tests ...", `test/status.test.ts` "carries across clean merges of the base ...", `test/agent.test.ts` "agy starts, resumes ...", and two `test/snapshot.test.ts` "checkout submodule links" cases. Rerun alone on the same head, all of them passed. The first run printed `killed 1 dangling process`.

- Reproduce on native Windows and find what uses up the spawns: processes or handles the suite itself leaves behind, or other work on the host.
- Fix the leak if the suite owns it. If the host is the cause, make the run say so and fail once, rather than as scattered test failures.
- Verification: a full `just test` on native Windows reaches its summary.

## Hosts

- windows - reproduce and verify natively

## Related

- [Fix Windows hang in worktree nested-submodule initialization](/quest/m0/windows-worktree-submodule-hang.md) - other Windows cases at the 300 s wall
