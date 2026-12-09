# [XS] Replace started.json file poll with loopback handshake in test/review-windows.test.ts

## Goal

Replace the 15 s `started.json` file poll in `test/review-windows.test.ts` with a loopback readiness handshake matching `test/agent.test.ts`'s `sleeping()` helper, signaling only after spawning the grandchild and recording both PIDs and racing readiness against premature `advise()` exit.

Non-goals: increasing the polling timeout or altering `advise()`'s Windows process-tree termination behavior.

## Plan

`test/review-windows.test.ts` ("advise aborts the whole reviewer process tree and releases its branch lock") polls `started.json` with a 15 s wall-clock `waitFor`, which flakes under Windows host load (the same failure class [kixel-ai/quest#1622](https://github.com/kixel-ai/quest/pull/1622) fixed in `test/agent.test.ts`).

- Bind a loopback TCP server (`127.0.0.1:0`, cleaned up on every exit path) and pass its port to the fake `review fixture.cjs`.
- Have the fake connect back only after spawning its grandchild and atomically writing `started.json` (or send both PIDs over the socket directly), so readiness guarantees the full process tree is ready to abort.
- Race the readiness wait against `running` (`advise()`) settling early with a bounded diagnostic failure so a premature crash fails immediately with `advise()`'s error instead of hanging to the 300 s suite timeout.
- Keep the existing process-tree abort and branch-lock release assertions intact.
- Verification: `bun test test/review-windows.test.ts` and `just check` / `just test` pass cleanly on native Windows.

## Hosts

- windows - `test/review-windows.test.ts` only runs on `win32`

## Closes

- [#1638](https://github.com/kixel-ai/quest/issues/1638)
