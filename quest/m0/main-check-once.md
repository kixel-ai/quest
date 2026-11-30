# [S] Run main's full test suite only where its candidate did not

## Goal

A push to `main` runs `just check --all` only when the queue candidate it fast-forwarded to ran less than every test, so a candidate that already ran the whole suite on the same tree is not tested twice.

## Plan

Found by re-reviewing the earlier change under the `v0.30.0` review ladder (Sol `xhigh`); still present on `main` at `cc27a09`.

- A candidate touching `src/`, `migrations/`, or config routes to every test (`scripts/route.ts` returns `all`, and `scripts/check.ts` runs the suite and the runner end-to-end test). The queue then fast-forwards `main` to that commit, and `.github/workflows/check.yml` runs `--all` again on the same tree, breaking the rule that no job repeats a test another job already ran on the same tree.
- Main's full run exists to catch routing misses, where a candidate ran only the tests its changes route to (commit 790733e). Keep that.
- Agent's recommendation: on a push to `main`, skip `--all` only when a successful full-suite check run is recorded for the pushed commit itself, as a queue candidate that routed to `all` leaves; otherwise run it. Routing the pushed range alone is not enough: an admin's emergency merge past the queue routes to `all` without any candidate having run.
- the earlier change rewrote `check.yml` (no pull request runs); build this on it.
