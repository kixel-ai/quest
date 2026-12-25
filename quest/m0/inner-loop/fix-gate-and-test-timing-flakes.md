# [S] Fix deterministic timing races in gate.test.ts and test.test.ts

## Goal

Eliminate three flaky real-clock timing races in `packages/cli/test/gate.test.ts` and `packages/cli/test/test.test.ts` that fail on busy hosts by replacing real-clock sleeps and deadlines with deterministic event, barrier, and timer synchronization (culprit for the two `gate.test.ts` tests: [kixel-ai/quest#2495](https://github.com/kixel-ai/quest/pull/2495) replaced the tests fixed in [#2516](https://github.com/kixel-ai/quest/pull/2516) with fresh 300 ms races).

Non-goals: raising real-clock timeouts or sleeps as workarounds, splitting test files or adding in-process review transports (owned by [in-process-review-fakes-and-cli-land-test-splits.md](/quest/m0/inner-loop/in-process-review-fakes-and-cli-land-test-splits.md)), or weakening `packages/test-support` CPU budgets.

## Plan

Decided 2026-12-25 (maintainer, `/quest-plan` remaining-issues sweep): ✅ fix all three live timing races together via deterministic event/barrier/spy synchronization without raising sleeps or deadlines (rejected: bumping wall timeouts; leaving them split across ad-hoc reruns). ([#2525](https://github.com/kixel-ai/quest/issues/2525) was already resolved by [#2534](https://github.com/kixel-ai/quest/pull/2534) via the shared `INTERRUPTS` fixture in `packages/cli/test/fixture.ts:299`.)

Implementation:

- **Deadline-from-admission race (`packages/cli/test/gate.test.ts:968`, [#2518](https://github.com/kixel-ai/quest/issues/2518), [#2519](https://github.com/kixel-ai/quest/issues/2519))**:
  - In `in an agent session, an outermost run logs its command and waits, with its deadline from admission`, stop racing a real 300 ms `timeout` against `systemd-run --scope` startup. Pass a long `timeout`, spy on `setTimeout` (or fire the deadline explicitly from the test after admission), and assert that no timer with that delay is armed while waiting for admission and that one is armed once admitted (also removing the real wait).
  - Verify with a slow `systemd-run` wrapper (e.g. 400–500 ms delay) that the test passes deterministically.
- **SIGTERM-ignoring descendant deadline race (`packages/cli/test/gate.test.ts:622`, [#2519](https://github.com/kixel-ai/quest/issues/2519))**:
  - In `at its deadline, stops a descendant that ignores SIGTERM once its grace ends`, stop firing a 300 ms wall-clock deadline before the child prints its PID (which previously left `stdout` empty and vacuously checked `stopped(0)`). Wait until the descendant signals readiness / writes its PID, assert `Number.isInteger(pid) && pid > 0`, and then trigger the deadline from the test so SIGTERM-ignore + grace escalation is genuinely exercised.
- **Shared `bun.lock` interleaving race (`packages/cli/test/test.test.ts:2980`, [#2526](https://github.com/kixel-ai/quest/issues/2526))**:
  - In `a package whose locked packages change while it runs records no pass`, replace timing luck with an explicit barrier/event so `b` mutates the shared `bun.lock` only after sibling `@s/a` (and `c`) have finished recording their passes, and preserve deterministic coverage proving a package whose locked dependencies change mid-run records no reusable pass.
- **Verification**: run the affected `gate.test.ts` and `test.test.ts` cases (including under artificial `systemd-run` startup delay for `#2518`/`#2519`), then `just check` and `just test`.

## Closes

- [#2518](https://github.com/kixel-ai/quest/issues/2518)
- [#2519](https://github.com/kixel-ai/quest/issues/2519)
- [#2526](https://github.com/kixel-ai/quest/issues/2526)

## Related

- [Run review fakes in-process, split CLI and land straggler suites, and trim git hook and clock waits](/quest/m0/inner-loop/in-process-review-fakes-and-cli-land-test-splits.md) - splits `gate.test.ts` and `test.test.ts` and injects `CANCEL_GRACE`
