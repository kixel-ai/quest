# [M] Replay metric points several times faster

## Goal

Rebuilding the views from the raw store (`views.rebuild`, the admin's `just rebuild` and every test's `expectRebuilt()` replay check) derives a metrics entry's points several times faster, so `test/metrics.test.ts`'s two files-budget tests stop spending most of their time replaying 288,000 points, with the rows each rebuild writes unchanged.

## Plan

Found while removing check waste (2026-11-29): in `test/metrics.test.ts`, "a run near the files budget is stored whole, judged against its history, and shown" takes 57 s on a loaded host, 45 s of it in its `expectRebuilt()`, and of that about 22 s in `views.rebuild` itself (reading the views before and after takes about 1 s each). Its sibling "an attempt whose points fill the files budget is read whole" pays the same way; together they are over a tenth of `bun vitest run`'s CPU.

- Profile `metrics.derive` and the batches it yields (`src/metrics.ts`) under the replay of one large attempt: parsing, statement building, and the SQLite writes into the shadow tables.
- Cut the dominant cost at its root, such as fewer, larger multi-row inserts or binding a batch as one JSON value, keeping every attempt all-or-nothing and the bound on what one batch binds.
- Measure the replay before and after on that test and on a production-sized repository's rebuild, and record both in the PR.

Pick round (2026-11-29, maintainer, the recorded decision): ✅ keep this quest (rejected: dropping it until drop-auto-filers lands).

## Related

- [Run integration tests on an in-process SQLite and Artifacts shim](/quest/m0/fast-check/in-process-tests.md) - cuts the runtime's cost per test, not the replay's own work
