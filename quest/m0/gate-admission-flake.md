# [S] Gate admission test attributes each admission to its own caller

## Goal

`test/gate.test.ts`'s `concurrent processes never admit past the headroom, and admit every caller` stops flaking: each child reports the admission `admit` granted it, not whichever row its last publish happened to end with. Any duplicate admission the test still finds is fixed in the gate (`packages/cli/src/gate.ts`), not tolerated.

Non-goals: loosening the 12-exit, uniqueness, headroom, or spacing assertions.

## Plan

Decided 2026-12-03 (maintainer, `/quest-import` of [#1340](https://github.com/kixel-ai/quest/issues/1340)): ✅ fix the test's attribution first, then investigate the gate only if returned IDs still collide (rejected: close).

Seen once on Linux (`Expected: 12, Received: 11` at the uniqueness assertion; all 12 callers exited 0), a rerun passed. The fixture's `publish` hook sets `admission = admissions.at(-1)` on every successful publish, so a publish that only does queue maintenance or [cleanup](https://github.com/kixel-ai/quest/blob/646e10c1/packages/cli/src/gate.ts#L883-L899) can report another caller's row. That makes the duplicate a likely test bug, but it isn't proven yet.

- Have each child print what `admit` returns for it (its admission ID), plus its PID and the matching non-queued row from its own successful publish, captured before later pruning can drop it.
- Reproduce before fixing: slow the code under test (for example pin the children to one core with `taskset`, or inject a delay between a child's admission and a later maintenance publish) rather than loading the host.
- If returned IDs are unique, the fix is the fixture alone. If two children are returned the same ID, or the ledger commits one row to two owners, fix the gate's ledger update and name the culprit PR under `## Caused by`.
- Also wait for each child's stdout to drain before parsing, as [#1246](https://github.com/kixel-ai/quest/issues/1246#issuecomment-7338379368) noted.

## Closes

- [#1340](https://github.com/kixel-ai/quest/issues/1340)
