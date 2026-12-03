# [S] Gate admission test attributes each admission to its own caller

## Goal

`test/gate.test.ts`'s `concurrent processes never admit past the headroom, and admit every caller` stops flaking: each child reports the admission ID `admit` returned to it, and the duplicate admission the test found is reproduced and fixed at its cause in the gate (`packages/cli/src/gate.ts`) or the test's output handling, not tolerated.

Non-goals: loosening the 12-exit, uniqueness, headroom, or spacing assertions.

## Plan

Decided 2026-12-03 (maintainer, `/quest-import` of [#1340](https://github.com/kixel-ai/quest/issues/1340)): ✅ fix it at its cause, keeping every assertion (rejected: close).

Seen once on Linux (`Expected: 12, Received: 11` at the uniqueness assertion; all 12 callers exited 0), a rerun passed. Admission IDs are `randomUUID()`s, and the fixture's `admissions.at(-1)` already reports the caller's own row: `admit`'s last successful publish is its admission, whose own row it appends last (`gate.ts`'s `admitted`); the queue and clock-step publishes come before it, and the `finally` cleanup publishes nothing once the admission removed the caller's queue place. So two children printing one ID points at the gate's publish or the test's stdout handling, not misattribution in the fixture.

- Reproduce before fixing: slow the code under test (for example pin the children to one core with `taskset`, or inject a delay in `fileHost.publish` between linking a version and re-reading the newest) rather than loading the host.
- Suspects: `fileHost.publish`'s acceptance of a version recreated after a prune or clock step (the `kept` check after `linkSync`), which could count one admission in two ledger histories; and the test parsing `stdout.split("\n")[1]` at `exit` before stdout drains, as [#1246](https://github.com/kixel-ai/quest/issues/1246#issuecomment-7338379368) noted (wait for `close`).
- Have each child also print the ID `admit` returned and its PID as a cross-check, but a test change alone doesn't close this: if neither suspect reproduces under targeted delays, stop and report what was tried rather than landing the diagnostic as the fix.
- A gate fix names its culprit PR under `## Caused by`.

## Closes

- [#1340](https://github.com/kixel-ai/quest/issues/1340)
